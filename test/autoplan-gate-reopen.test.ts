/**
 * GSKI-1 (GST-4240): a --full /autoplan gate relayed while review rounds are left asks the owner twice.
 * Round 1's gate recommends plan changes; answering it reopens Round 2, which can find new High issues
 * and force a second owner gate. The gate now says so (GATE_WILL_REOPEN_REVIEW, gate_cost.will_reopen_review),
 * gstack-owner-brief render --captain refuses to relay it (CAPTAIN_BRIEF_WILL_REOPEN) unless --allow-reopen,
 * and the pre-owner path, revise at gate_pending so Round 2 runs first, ends at a round-cap gate that relays cleanly.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gateCost, willReopenLine } from '../lib/autoplan-gate-cost';
import type { GateList } from '../lib/gate-list';
import { ROOT } from './helpers/autoplan-run-fixture';
import { capyRunner, phaseVia, readRunJson, writePlan } from './helpers/autoplan-capy';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'autoplan-gate-reopen-'));
const r = capyRunner();
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); r.cleanup(); });

const keep = { key: 'a', text: 'keep your direction', changes_plan: false };
const change = { key: 'b', text: 'accept the change', changes_plan: true };
const list = (recommended: 'a' | 'b'): GateList => ({
  schema_version: 1, run: 'r', gate_rev: 1, items: [
    { id: 'uc1', title: 'challenge', options: [keep, change], recommended, kind: 'approval', phase: 'ceo' },
    { id: 'p1', title: 'Plan approval', options: [{ key: 'a', text: 'approve as-is' }], recommended: 'a', kind: 'approval' },
  ],
});
const base = { phase_order: ['ceo', 'eng'], outside_enabled: true, spend_cap_usd: null, scope_flags: { ui: false, dx: false }, max_rounds: 2, history: [] as Array<Record<string, unknown>> };
const reopened = [{ event: 'reopened', phase: 'ceo' }, { event: 'reopened', phase: 'eng' }];

describe('GATE_WILL_REOPEN_REVIEW: whether relaying this gate now means a second owner ask', () => {
  test('yes on a round-1 gate whose rec reopens phases with rounds left; no when lean, at the cap, uncapped, or rec reopens nothing', () => {
    const yes = gateCost(path.join(TMP, 'none'), list('b'), base);
    expect(yes.will_reopen).toEqual(['ceo', 'eng']);
    const line = willReopenLine(yes, '/runs/r1');
    expect(line).toStartWith('GATE_WILL_REOPEN_REVIEW: yes (rec reopens ceo,eng with review rounds left: ceo=1/2 eng=1/2)');
    expect(line).toContain('gstack-autoplan revise --out /runs/r1 --plan <draft 2>');
    expect(line).toContain('--allow-reopen');
    expect(line).toContain('reopened=none');
    const no = (run: Partial<typeof base> & { lean?: unknown }, l = list('b')) => gateCost(path.join(TMP, 'none'), l, { ...base, ...run });
    expect(no({}, list('a')).will_reopen).toEqual([]);
    expect(willReopenLine(no({}, list('a')), '/o')).toBe('GATE_WILL_REOPEN_REVIEW: no (rec reopens nothing)');
    expect(willReopenLine(no({ history: reopened }), '/o')).toBe('GATE_WILL_REOPEN_REVIEW: no (every phase rec reopens is at its round cap)');
    expect(willReopenLine(no({ max_rounds: 1 }), '/o')).toBe('GATE_WILL_REOPEN_REVIEW: no (every phase rec reopens is at its round cap)');
    expect(willReopenLine(no({ lean: { kind: 'feature' }, max_rounds: 1, phase_order: ['eng'] }), '/o')).toBe('GATE_WILL_REOPEN_REVIEW: no (lean run: accepted changes apply without re-review)');
    expect(willReopenLine(no({ max_rounds: null as unknown as number }), '/o')).toBe('GATE_WILL_REOPEN_REVIEW: no (uncapped run: no round cap to finish first)');
    // a phase revise might add (Design, DX) never ran, so it has no round to finish first
    const unpinned = no({ scope_flags: {} as typeof base.scope_flags, history: reopened });
    expect(unpinned.reopens).toEqual(['ceo', 'design', 'dx', 'eng']);
    expect(unpinned.will_reopen).toEqual([]);
    // a round the cap cannot fund would stop the run incomplete, so the gate relays as it is
    const broke = path.join(TMP, 'broke'); fs.mkdirSync(broke, { recursive: true });
    fs.writeFileSync(path.join(broke, 'spend.json'), JSON.stringify({ schema_version: 1, cap_usd: 21, spent_usd: 20, reserved: [], released: [], settled: [{ attempt: 'a1', usd: 20, reserved_usd: 5, at: 't' }] }));
    const unfunded = gateCost(broke, list('b'), { ...base, spend_cap_usd: 21 });
    expect(unfunded.will_reopen).toEqual([]);
    expect(willReopenLine(unfunded, '/o')).toBe('GATE_WILL_REOPEN_REVIEW: no (not enough spend headroom for another round (1.00 < 20.00): relay now, or raise the cap with gstack-autoplan budget and revise first)');
    expect(gateCost(broke, list('b'), { ...base, spend_cap_usd: 21, outside_enabled: false }).will_reopen).toEqual([]);
    // a round grant raises the cap, so a phase at max_rounds with a grant has a round left
    expect(no({ history: reopened, round_grants: { eng: 1 } } as Partial<typeof base>).will_reopen).toEqual(['eng']);
  });
});

const PLAN = "# Retry backoff for the webhook worker\n\n## ELI5\n\nA failed webhook now waits longer before each retry, so the partner stops dropping them.\n\n## Before → after\n\nBefore: a failed webhook retries every second until it is dropped. After: retries back off from 500 ms to 30 s.\n\n## Why it matters\n\nBursty retries hit the partner's rate limit and drop about 2% of deliveries.\n\n## What caused this work\n\nIssue #41: \"webhooks vanish under load\".\n\n## Big decisions\n\n1. Exponential backoff with jitter rather than a fixed delay. Would flip if the partner publishes a retry-after header.\n\n## Implementation plan\n\nAdd exponential backoff to the webhook worker's retry loop in lib/worker.ts: base 500 ms, factor 2, cap 30 s, jitter 10%.\nPersist the attempt count on the job row so a restarted worker resumes the schedule. Tests cover the cap, the jitter bounds and the resume path.\n\n## Review record\n";
const brief = (out: string, extra: string[] = []) => spawnSync('bun', [path.join(ROOT, 'bin', 'gstack-owner-brief'), 'render', '--captain', '--out', out, ...extra], { cwd: ROOT, env: r.env, encoding: 'utf8', timeout: 120_000 });
/** Both voices raise the same High scope challenge in CEO, so the gate recommends the plan change and rec reopens review. */
const challenge = (id: string) => ({ id, severity: 'High', title: 'Retries need a dead-letter queue', file: 'lib/worker.ts', line: 1, user_challenge: true, changes: 'scope', fix: 'add a dead-letter queue after 8 attempts' });

function roundOneGate(name: string): { out: string; plan: string; gateOut: string } {
  const dir = path.join(r.host.base, name);
  const plan = writePlan(dir, PLAN);
  const out = path.join(dir, 'run');
  expect(r.ap(['next', '--out', out, '--plan', plan, '--no-ui', '--no-dx']).status).toBe(0);
  phaseVia(r, out, 'ceo', { native: [challenge('F1')], outside: [challenge('O1')] });
  const eng = phaseVia(r, out, 'eng', { native: [], outside: [] });
  expect(readRunJson(out).status).toBe('gate_pending');
  return { out, plan, gateOut: eng.outside.stdout + eng.next.stdout };
}

describe('the round-1 gate of a --full run', () => {
  test('prints GATE_WILL_REOPEN_REVIEW: yes and gate_cost.will_reopen_review; render --captain refuses with CAPTAIN_BRIEF_WILL_REOPEN unless --allow-reopen', () => {
    const { out, gateOut } = roundOneGate('round1');
    expect(gateOut).toMatch(/^GATE_WILL_REOPEN_REVIEW: yes \(rec reopens [a-z,]+ with review rounds left: /m);
    expect(gateOut).not.toContain('RELAY:');
    const again = r.ap(['next', '--out', out, '--json']);
    expect(again.status, again.stderr).toBe(0);
    const payload = JSON.parse(again.stdout.trim().split('\n').filter(l => l.startsWith('{')).pop()!);
    expect(payload.gate_cost).toMatchObject({ will_reopen_review: true });
    expect(payload.gate_cost.will_reopen_phases.length).toBeGreaterThan(0);

    const refused = brief(out);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('(CAPTAIN_BRIEF_WILL_REOPEN)');
    expect(refused.stdout).not.toContain('**Decision needed:**');
    expect(fs.existsSync(path.join(out, 'captain-brief.md'))).toBe(false);
    expect(brief(out, ['--write']).status).toBe(1);
    expect(fs.existsSync(path.join(out, 'captain-brief.md'))).toBe(false);
    const json = JSON.parse(brief(out, ['--json']).stdout);
    expect(json).toMatchObject({ refused: 'CAPTAIN_BRIEF_WILL_REOPEN', brief: null });
    expect(json.will_reopen.length).toBeGreaterThan(0);

    const allowed = brief(out, ['--allow-reopen']);
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(allowed.stdout).toStartWith('**Decision needed:**');
    expect(allowed.stderr).toContain('(CAPTAIN_BRIEF_WILL_REOPEN)');
  });

  test('pre-owner revise at gate_pending runs Round 2 first; its round-cap gate relays without --allow-reopen', () => {
    const { out, plan } = roundOneGate('preowner');
    const v2 = path.join(path.dirname(plan), 'plan-v2.md');
    fs.writeFileSync(v2, PLAN.replace('cap 30 s, jitter 10%.', 'cap 30 s, jitter 10%. After 8 attempts the job moves to a dead-letter table an operator can replay.'));
    const rev = r.ap(['revise', '--out', out, '--plan', v2]);
    expect(rev.status, rev.stderr + rev.stdout).toBe(0);
    expect(rev.stdout).toMatch(/^REVISED: plan=[0-9a-f]{12} reopened=ceo,eng$/m);
    let last = '';
    for (const phase of readRunJson(out).phase_order as string[]) {
      if (readRunJson(out).status === 'gate_pending') break;
      const step = phaseVia(r, out, phase, { native: [challenge('F2')], outside: [challenge('O2')] });
      last = step.outside.stdout + step.next.stdout;
    }
    const run = readRunJson(out);
    expect(run.status).toBe('gate_pending');
    expect(run.gate_rev).toBe(2);
    expect(run.history.filter((h: any) => h.event === 'reopened').length).toBeGreaterThan(0);
    expect(last).toMatch(/^GATE_WILL_REOPEN_REVIEW: no \(every phase rec reopens is at its round cap\)$/m);
    expect(last).toContain(`RELAY: gstack-owner-brief render --captain --out ${out} `);
    const again = r.ap(['next', '--out', out, '--json']);
    const cost = JSON.parse(again.stdout.trim().split('\n').filter(l => l.startsWith('{')).pop()!).gate_cost;
    expect(cost.rec_reopens.length).toBeGreaterThan(0);
    expect(cost).toMatchObject({ will_reopen_review: false, will_reopen_phases: [] });
    const ok = brief(out);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stderr).not.toContain('CAPTAIN_BRIEF_WILL_REOPEN');
    expect(ok.stdout).toStartWith('**Decision needed:**');
  });
  test('a round-1 High finding draft 2 does not fold in stays on the gate after the pre-owner revise, even when round 2 is silent on it', () => {
    const dir = path.join(r.host.base, 'carry-high');
    const plan = writePlan(dir, PLAN);
    const out = path.join(dir, 'run');
    expect(r.ap(['next', '--out', out, '--plan', plan, '--no-ui', '--no-dx']).status).toBe(0);
    const lost = { severity: 'High', title: 'Attempt counter resets on every deploy', file: 'lib/worker.ts', line: 7, fix: 'persist the counter before the retry sleeps' };
    phaseVia(r, out, 'ceo', { native: [challenge('F1')], outside: [challenge('O1')] });
    phaseVia(r, out, 'eng', { native: [{ id: 'E1', ...lost }], outside: [] });
    const title = (rev: number) => (JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8')) as GateList).items.filter(i => i.item_class === 'finding' && i.title.includes(lost.title)).map(i => ({ rev, title: i.title }));
    expect(title(1).length).toBe(1);
    const v2 = path.join(dir, 'plan-v2.md');
    fs.writeFileSync(v2, PLAN.replace('cap 30 s, jitter 10%.', 'cap 30 s, jitter 10%. After 8 attempts the job moves to a dead-letter table.'));
    expect(r.ap(['revise', '--out', out, '--plan', v2]).stdout).toMatch(/reopened=ceo,eng/);
    phaseVia(r, out, 'ceo', { native: [], outside: [] });
    phaseVia(r, out, 'eng', { native: [], outside: [] });
    expect(readRunJson(out)).toMatchObject({ status: 'gate_pending', gate_rev: 2 });
    expect(title(2).length).toBe(1);
  });

  test('round 2 repeating the High finding, or marking it resolved, puts it on the gate at most once', () => {
    const dir = path.join(r.host.base, 'carry-repeat');
    const plan = writePlan(dir, PLAN);
    const out = path.join(dir, 'run');
    expect(r.ap(['next', '--out', out, '--plan', plan, '--no-ui', '--no-dx']).status).toBe(0);
    const lost = { severity: 'High', title: 'Attempt counter resets on every deploy', file: 'lib/worker.ts', line: 7, fix: 'persist the counter before the retry sleeps' };
    phaseVia(r, out, 'ceo', { native: [challenge('F1')], outside: [challenge('O1')] });
    phaseVia(r, out, 'eng', { native: [{ id: 'E1', ...lost }], outside: [] });
    const v2 = path.join(dir, 'plan-v2.md');
    fs.writeFileSync(v2, PLAN.replace('cap 30 s, jitter 10%.', 'cap 30 s, jitter 10%. After 8 attempts the job moves to a dead-letter table.'));
    expect(r.ap(['revise', '--out', out, '--plan', v2]).status).toBe(0);
    phaseVia(r, out, 'ceo', { native: [], outside: [] });
    phaseVia(r, out, 'eng', { native: [{ id: 'E2', ...lost }], outside: [] });
    const items = (JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8')) as GateList).items.filter(i => i.item_class === 'finding' && i.title.includes(lost.title));
    expect(items.length).toBe(1);
  });
});
