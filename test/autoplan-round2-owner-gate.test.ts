/**
 * GST-4217 (GBRA-928, R82): a round-2 gate after the owner approved round 1. Two failures forced a second owner gate
 * the owner had already answered with "Do it":
 * (a) a reviewer's ordering or packaging proposal against agent-written plan text was a `uc` item, so the relaying
 *     Captain could not settle it in its own words (`--words-by`), although it only rearranges the approved plan;
 * (b) a quote the owner had already decided on gate_rev 1 came back as a fresh `uc` item because a round-2 reviewer
 *     flagged it again (`narrows_quote`) with a new finding id.
 * Now (a) is a `d` item once the owner approved an earlier revision, and (b) carries the owner's earlier answer while the
 * quote, its line and the plan's cuts are unchanged and the owner's latest answer kept the plan as it is. Negative
 * controls: a scope proposal stays the owner's; an ordering proposal after an approval in an agent's own words stays the
 * owner's; any new cut, a line that now leaves it for later, or an earlier "build it" answer asks the owner again; a
 * changed cut, or one the owner asked to put back, on a first version asks again. Runs on the simulated Capy host.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ownerApprovedEarlier, ownerSettled, proposalItem } from '../lib/autoplan-gate-items';
import { recHash } from '../lib/gate-list';
import type { DecisionRow } from '../lib/headless-artifacts';
import { capyRunner, phaseVia, readJsonl, readRunJson, writePlan } from './helpers/autoplan-capy';

setDefaultTimeout(60_000);
const r = capyRunner();
afterAll(() => r.cleanup());
let n = 0;
const NONE = { native: [], outside: [] };
const QUOTE = 'keep the retry schedule visible to the on-call engineer';
const DAY_ONE = `### Day one

| action | frequency | source | feature | route | first build | check |
|---|---|---|---|---|---|---|
| sees a failed delivery retried | daily | owner words 1 | Retry loop | worker log | build 1 | a failed delivery is retried with backoff |

`;
const plan = (o: { line?: string; cut?: string; backoff?: string; dayOne?: boolean; firstCut?: string } = {}) => `# Retry backoff for the webhook worker

## Implementation plan

${o.dayOne ? DAY_ONE : ''}
### Owner's words

- Garry, 2026-11-29 13:23Z: "make the worker survive a flaky receiver" → does it
- Garry, 2026-11-29 13:30Z: "${QUOTE}" → ${o.line ?? 'does it'}

### What it won't do yet

- ${o.firstCut ?? 'No dead-letter queue for jobs that exhaust their retries'}
${o.cut ? `- ${o.cut}\n` : ''}
Add exponential backoff to the webhook worker's retry loop in lib/worker.ts: base 500 ms, factor 2, cap ${o.backoff ?? '30 s'}, jitter 10%.
Persist the attempt count on the job row so a restarted worker resumes the schedule. Tests cover the cap, the jitter bounds and the resume path.

## Review record
`;
const gateOf = (out: string) => JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
const itemOf = (out: string, title: RegExp) => gateOf(out).items.find((i: any) => title.test(i.title));
const decisions = (out: string) => readJsonl(path.join(out, 'decisions.jsonl'));
const SCOPE = { id: 'S1', severity: 'Medium', title: 'Cap the backoff at 60 s for slow receivers', user_challenge: true, changes: 'scope', fix: 'raise the cap to 60 s' };
const NARROW1 = { id: 'Q1', severity: 'Medium', title: 'The schedule is stored but never shown to on-call', narrows_quote: 2, fix: 'print the next retry time in the job view' };
const ORDER = { id: 'R2O', severity: 'High', title: 'Ship the resume path before the jitter change', user_challenge: true, changes: 'ordering', fix: 'land resume first, then jitter' };
const SCOPE2 = { id: 'R2S', severity: 'Medium', title: 'Add a per-receiver retry budget', user_challenge: true, changes: 'scope', fix: 'a per-receiver budget' };
const NARROW2 = { id: 'R2Q', severity: 'High', title: 'On-call still cannot see when the next retry fires', narrows_quote: 2, fix: 'show the next retry time' };
const CAPTAIN = ['--by', 'agent:GBRA-108', '--words-by', 'agent:GBRA-108', '--owner-reply', 'Captain ruling: tightening inside the approved plan'];

/**
 * Gate 1: the scope proposal (take it) and the quote item (the owner leaves it out), answered in the owner's words, or
 * in the Captain's own words when the gate has no `uc` item; then revised so CEO and Eng run round 2 with `round2`.
 */
function roundTwo(round2: unknown[], o: { v1?: Parameters<typeof plan>[0]; v2?: Parameters<typeof plan>[0]; captainApproved?: boolean; buildQuote?: boolean; putBackCut?: boolean } = {}) {
  const dir = path.join(r.host.base, `round2-${++n}`);
  const out = path.join(dir, 'run');
  expect(r.ap(['next', '--out', out, '--plan', writePlan(dir, plan(o.v1)), '--no-ui', '--no-dx']).status).toBe(0);
  phaseVia(r, out, 'ceo', { native: o.captainApproved ? [{ id: 'H1', severity: 'High', title: 'Jitter bounds are untested', fix: 'add a jitter bounds test' }] : [SCOPE, NARROW1], outside: [] });
  expect(phaseVia(r, out, 'eng', NONE).outside.stdout).toContain('status=gate_pending');
  const g1 = gateOf(out);
  const quote = g1.items.find((i: any) => i.item_class === 'owner_choice');
  const scope = g1.items.find((i: any) => i.item_class === 'proposal');
  const cut = g1.items.find((i: any) => i.item_class === 'cut');
  const reply = o.captainApproved || o.buildQuote ? 'rec' : `rec except ${quote.id}b${o.putBackCut ? ` ${cut.id}b` : ''}`;
  const who = o.captainApproved ? CAPTAIN : ['--by', 'agent:GBRA-928', '--owner-reply', reply];
  const ans = r.ap(['answer', '--out', out, '--gate-rev', '1', '--reply', reply, '--rec-hash', recHash(g1), ...who]);
  expect(ans.status, ans.stderr).toBe(0);
  const v2 = path.join(dir, 'plan-v2.md');
  fs.writeFileSync(v2, plan({ backoff: '60 s', ...o.v1, ...o.v2 }));
  const incorporates = o.captainApproved ? g1.items.find((i: any) => i.item_class === 'finding').id : o.buildQuote ? `${scope.id},${quote.id}` : o.putBackCut ? `${scope.id},${cut.id}` : scope.id;
  const rev = r.ap(['revise', '--out', out, '--plan', v2, '--incorporates', incorporates]);
  expect(rev.status, rev.stderr).toBe(0);
  phaseVia(r, out, 'ceo', { native: round2, outside: [] });
  const eng = phaseVia(r, out, 'eng', NONE).outside;
  expect(eng.status, eng.stderr).toBe(0);
  expect(readRunJson(out).gate_rev).toBe(2);
  return { out, quote1: quote };
}

describe('round 2 after the owner approved round 1 (GBRA-928)', () => {
  test('an ordering proposal is a d item the Captain settles in its own words; a scope proposal still needs the owner', () => {
    const { out } = roundTwo([ORDER, SCOPE2]);
    const order = itemOf(out, /Ship the resume path/), scope = itemOf(out, /per-receiver retry budget/);
    expect(order).toMatchObject({ item_class: 'proposal', kind: 'auto', changes: 'ordering', recommended: 'a' });
    expect(order.id).toMatch(/^d\d+$/);
    expect(scope).toMatchObject({ item_class: 'proposal', kind: 'approval', changes: 'scope' });
    expect(scope.id).toMatch(/^uc\d+$/);
    const before = fs.readFileSync(path.join(out, 'decisions.jsonl'), 'utf8');
    const all = r.ap(['answer', '--out', out, '--gate-rev', '2', '--reply', 'rec', '--rec-hash', recHash(gateOf(out)), ...CAPTAIN]);
    expect(all.status).toBe(3);
    expect(all.stderr).toContain(`${scope.id} is a user challenge only the owner can settle`);
    expect(all.stderr).not.toContain(`${order.id} is`);
    expect(all.stderr).toContain('(OWNER_REPLY_REQUIRED)');
    expect(fs.readFileSync(path.join(out, 'decisions.jsonl'), 'utf8')).toBe(before);
    const own = r.ap(['answer', '--out', out, '--gate-rev', '2', '--reply', `${order.id}a`, ...CAPTAIN]);
    expect(own.status, own.stderr).toBe(0);
    expect(own.stdout).toContain(`GATE_PENDING: ${scope.id}`);
    expect(decisions(out).find(d => d.gate_rev === 2 && d.label === order.id.toUpperCase())).toMatchObject({ chosen: 'a', words_by: 'agent:GBRA-108' });
  });

  test('an ordering proposal stays the owner\'s when the earlier approval was in an agent\'s own words', () => {
    const { out } = roundTwo([ORDER], { captainApproved: true });
    const order = itemOf(out, /Ship the resume path/);
    expect(order).toMatchObject({ item_class: 'proposal', kind: 'approval' });
    expect(order.id).toMatch(/^uc\d+$/);
  });

  test('a quote the owner decided on gate_rev 1, flagged again by a round-2 reviewer, carries the owner\'s answer', () => {
    const { out, quote1 } = roundTwo([NARROW2]);
    const quote = gateOf(out).items.find((i: any) => i.item_class === 'owner_choice');
    expect(quote.title).toContain(QUOTE);
    expect(quote.carried).toMatchObject({ chosen: 'b', gate_rev: 1 });
    const first = decisions(out).find(d => d.gate_rev === 1 && d.label === quote1.id.toUpperCase()).id;
    expect(decisions(out).find(d => d.gate_rev === 2 && d.label === quote.id.toUpperCase())).toMatchObject({ chosen: 'b', carried_from: first });
    // Nothing else is new, so the owner's gate_rev 1 words answer gate_rev 2 as a whole (lib/autoplan-carry.ts).
    expect(readRunJson(out).status).toBe('complete');
    expect(decisions(out).find(d => d.gate_rev === 2 && d.label === 'P1')).toMatchObject({ carried_gate_rev: 1 });
  });

  test('beside an ordering proposal, the Captain settles the round-2 gate in its own words without asking about the quote again', () => {
    const { out } = roundTwo([ORDER, NARROW2]);
    const quote = gateOf(out).items.find((i: any) => i.item_class === 'owner_choice');
    expect(quote.carried).toMatchObject({ chosen: 'b', gate_rev: 1 });
    expect(gateOf(out).items.filter((i: any) => i.kind === 'approval' && i.id !== 'p1' && !i.carried)).toEqual([]);
    const res = r.ap(['answer', '--out', out, '--gate-rev', '2', '--reply', 'rec', '--rec-hash', recHash(gateOf(out)), ...CAPTAIN]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/^APPLY: .*Ship the resume path/m);
    expect(decisions(out).find(d => d.gate_rev === 2 && d.label === quote.id.toUpperCase())).toMatchObject({ chosen: 'b', carried_from: expect.any(String) });
  });

  test('a quote the owner asked to build comes back to the owner when a round-2 reviewer says it still falls short', () => {
    const { out } = roundTwo([NARROW2], { buildQuote: true });
    const quote = gateOf(out).items.find((i: any) => i.item_class === 'owner_choice');
    expect(quote.title).toContain(QUOTE);
    expect(quote.carried).toBeUndefined();
    const res = r.ap(['answer', '--out', out, '--gate-rev', '2', '--reply', 'rec', '--rec-hash', recHash(gateOf(out)), ...CAPTAIN]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain(`${quote.id} is a user challenge only the owner can settle`);
  });

  test('on a first version, a cut the owner kept carries while its text is unchanged and asks again once it changes', () => {
    const same = roundTwo([ORDER, NARROW2], { v1: { dayOne: true } });
    const cut = gateOf(same.out).items.find((i: any) => i.item_class === 'cut');
    expect(cut.origin).toMatch(/\|basis=/);
    expect(cut.carried).toMatchObject({ chosen: 'a', gate_rev: 1 });
    expect(decisions(same.out).find(d => d.gate_rev === 2 && d.label === cut.id.toUpperCase())).toMatchObject({ chosen: 'a', carried_from: expect.any(String) });
    const changed = roundTwo([ORDER, NARROW2], { v1: { dayOne: true }, v2: { firstCut: 'No dead-letter queue and no retry metrics' } });
    const cut2 = gateOf(changed.out).items.find((i: any) => i.item_class === 'cut');
    expect(cut2.title).toContain('no retry metrics');
    expect(cut2.carried).toBeUndefined();
  });

  test('on a first version, a cut the owner asked to put back comes back to the owner when the revision still lists it', () => {
    const { out } = roundTwo([ORDER, NARROW2], { v1: { dayOne: true }, putBackCut: true });
    const cut = gateOf(out).items.find((i: any) => i.item_class === 'cut');
    expect(cut.title).toContain('No dead-letter queue');
    expect(cut.carried).toBeUndefined();
    const res = r.ap(['answer', '--out', out, '--gate-rev', '2', '--reply', 'rec', '--rec-hash', recHash(gateOf(out)), ...CAPTAIN]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain(`${cut.id} is a user challenge only the owner can settle`);
  });

  for (const [what, v2] of [['a new cut drops the quote', { cut: 'No retry schedule shown to the on-call engineer' }], ['its line now leaves it for later', { line: 'choice; size: one day' }], ['the revision adds any other cut', { cut: 'Do not expose delivery-attempt timing anywhere' }]] as const) {
    test(`the quote asks the owner again when ${what}`, () => {
      const { out } = roundTwo([NARROW2], { v2 });
      const quote = gateOf(out).items.find((i: any) => i.item_class === 'owner_choice');
      expect(quote.title).toContain(QUOTE);
      expect(quote.carried).toBeUndefined();
      const res = r.ap(['answer', '--out', out, '--gate-rev', '2', '--reply', 'rec', '--rec-hash', recHash(gateOf(out)), ...CAPTAIN]);
      expect(res.status).toBe(3);
      expect(res.stderr).toContain(`${quote.id} is a user challenge only the owner can settle`);
    });
  }
});

describe('whose earlier answer settles an owner-page item', () => {
  const row = (o: Partial<DecisionRow> & { id: string }): DecisionRow => ({ schema_version: 1, run: 'r', title: 't', options: ['a', 'b'], recommended: 'a', kind: 'approval', status: 'approved', gate_rev: 1, chosen: 'a', ...o } as DecisionRow);
  const cut = (basis: string, ids = '') => `owner|cut: no android build ${ids}|0000|1111|basis=${basis}`;
  const item = (origin: string) => ({ origin, options: [{ key: 'a', text: 'keep the cut', changes_plan: false }, { key: 'b', text: 'put it back', changes_plan: true }] });

  test('the owner\'s answer that kept the same cut settles it; a put-it-back answer, an agent\'s own words, another basis or a later revision do not', () => {
    const owner = row({ id: 'r-uc3', origin: cut('aaaa'), owner_reply: 'Do it', answered_by: 'agent:GBRA-928' });
    expect(ownerSettled([owner], 2, item(cut('aaaa', '+R2-native-4')))?.id).toBe('r-uc3');
    expect(ownerSettled([owner], 2, item(cut('bbbb')))).toBeUndefined();
    expect(ownerSettled([owner], 1, item(cut('aaaa')))).toBeUndefined();
    expect(ownerSettled([row({ id: 'r-uc3', origin: cut('aaaa'), answer_words: 'rec', words_by: 'agent:GBRA-108' } as Partial<DecisionRow> & { id: string })], 2, item(cut('aaaa')))).toBeUndefined();
    expect(ownerSettled([row({ id: 'r-uc3', origin: cut('aaaa'), answered_by: 'human' })], 2, item(cut('aaaa')))?.id).toBe('r-uc3');
    expect(ownerSettled([row({ id: 'r-uc3', origin: cut('aaaa'), answered_by: 'human', status: 'pending', chosen: null })], 2, item(cut('aaaa')))).toBeUndefined();
    expect(ownerSettled([owner], 2, item('ceo|F1|2026-11-29|sha|0000'))).toBeUndefined();
    expect(ownerSettled([row({ id: 'r-uc3', origin: cut('aaaa'), owner_reply: 'Do it', chosen: 'b' })], 2, item(cut('aaaa')))).toBeUndefined();
  });

  test('the owner\'s latest answer to the key wins over an older one on the same basis', () => {
    const kept = row({ id: 'r-uc3', origin: cut('aaaa'), owner_reply: 'Do it' });
    const putBack = row({ id: 'r-r2-uc3', gate_rev: 2, origin: cut('bbbb'), owner_reply: 'put it back', chosen: 'b' });
    expect(ownerSettled([kept, putBack], 3, item(cut('aaaa')))).toBeUndefined();
    expect(ownerSettled([kept, row({ id: 'r-r2-uc3', gate_rev: 2, origin: cut('bbbb'), words_by: 'agent:GBRA-108', chosen: 'b' } as Partial<DecisionRow> & { id: string })], 3, item(cut('aaaa')))?.id).toBe('r-uc3');
  });

  test('an item carried forward counts as the owner answer it came from', () => {
    const first = row({ id: 'r-uc3', origin: cut('aaaa'), owner_reply: 'Do it' });
    const carried = row({ id: 'r-r2-uc2', gate_rev: 2, origin: cut('aaaa'), carried_from: 'r-uc3' });
    expect(ownerSettled([first, carried], 3, item(cut('aaaa')))?.id).toBe('r-r2-uc2');
    expect(ownerSettled([carried], 3, item(cut('aaaa')))).toBeUndefined();
  });

  test('only an earlier plan approval in the owner\'s words counts as approved', () => {
    const p1 = (o: Partial<DecisionRow>) => row({ id: 'r-p1', label: 'P1', chosen: 'b', ...o });
    expect(ownerApprovedEarlier([p1({ owner_reply: 'Do it' })], 2)).toBe(true);
    expect(ownerApprovedEarlier([p1({ owner_reply: 'Do it' })], 1)).toBe(false);
    expect(ownerApprovedEarlier([p1({ owner_reply: 'Do it', chosen: 'd' })], 2)).toBe(false);
    expect(ownerApprovedEarlier([p1({ answer_words: 'rec', words_by: 'agent:GBRA-108' } as Partial<DecisionRow>)], 2)).toBe(false);
  });

  test('a paired proposal is the agent\'s only when both reviewers name an ordering or packaging change', () => {
    const ctx = { noRereview: false } as Parameters<typeof proposalItem>[0];
    const rows = (b?: string) => [{ ...ORDER, voice: 'native' }, { ...ORDER, id: 'R2O2', voice: 'outside', changes: b }] as unknown as Parameters<typeof proposalItem>[2];
    expect(proposalItem(ctx, 'ceo', rows('packaging'), { approved: true })).toMatchObject({ idKind: 'd', kind: 'auto' });
    expect(proposalItem(ctx, 'ceo', rows(undefined), { approved: true })).toMatchObject({ idKind: 'uc', kind: 'approval' });
    expect(proposalItem(ctx, 'ceo', rows('packaging'), { approved: false })).toMatchObject({ idKind: 'uc', kind: 'approval' });
  });

  test('a later rerun answer or an unfinished gate takes the approval back', () => {
    const p1 = (o: Partial<DecisionRow>) => row({ id: `r-p1-${o.gate_rev ?? 1}`, label: 'P1', chosen: 'b', owner_reply: 'Do it', ...o });
    expect(ownerApprovedEarlier([p1({}), p1({ gate_rev: 2, chosen: 'd' })], 3)).toBe(false);
    expect(ownerApprovedEarlier([p1({ chosen: 'd' }), p1({ gate_rev: 2 })], 3)).toBe(true);
    expect(ownerApprovedEarlier([p1({ chosen: 'a' }), row({ id: 'r-uc1', label: 'UC1', status: 'pending', chosen: null })], 2)).toBe(false);
  });
});
