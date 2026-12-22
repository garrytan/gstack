/** What a finding is about: protected spellings, notes nobody named, and the category a ledger keeps through judgment. */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isCatastrophicOrOneWayFinding, statedCategory, topicCategory } from '../lib/finding-category';
import { readVoiceOpenBlockersAt } from '../lib/branch-review-starts';
import { collect, ledgerBlockers, ledgerFindings, readJsonl, recordJudgment, summaryBlockers, type JudgedLine, type MergedLine } from '../lib/review-ledger';
import { summarizeReviewLoop } from '../lib/review-scope';

const note = (o: Record<string, unknown>) => ({ severity: 'HIGH', action: 'noted', blocking: false, ...o });

describe('the category of a finding', () => {
  test('protected categories match with spaces, underscores or hyphens', () => {
    for (const category of ['credentials', 'credential', 'data loss', 'Data_Loss', 'privilege', 'privilege_escalation', 'Permissions', 'authorization', 'SQL injection', 'privacy breach', 'credential-exposure', 'privacy_pii', 'access-control', 'branch-protection', 'branch_protection']) {
      expect(isCatastrophicOrOneWayFinding(note({ category })), category).toBe(true);
    }
    for (const category of ['data-migration', 'performance', 'data loading', 'author']) expect(isCatastrophicOrOneWayFinding(note({ category })), category).toBe(false);
  });

  test('a serious note nobody named blocks; a reviewer\'s name is not a topic', () => {
    for (const severity of ['HIGH', 'P1', 'CRITICAL', 'P0']) for (const action of ['noted', 'skipped', 'kept', 'deferred']) {
      for (const o of [{}, { category: '' }, { category: 'outside-voice' }, { fingerprint: 'src/app.ts:3:adversarial-native' }]) {
        expect(isCatastrophicOrOneWayFinding({ ...note(o), severity, action }), `${severity} ${action} ${JSON.stringify(o)}`).toBe(true);
      }
      expect(isCatastrophicOrOneWayFinding({ ...note({ fingerprint: 'src/app.ts:3:performance:outside-voice' }), severity, action })).toBe(false);
    }
    for (const severity of ['MEDIUM', 'LOW', 'INFORMATIONAL']) expect(isCatastrophicOrOneWayFinding({ ...note({}), severity })).toBe(false);
    expect(isCatastrophicOrOneWayFinding({ severity: 'HIGH', summary: 'no action yet' })).toBe(false);
  });

  test('a protected name wins over an ordinary one', () => {
    expect([topicCategory(['performance', 'privacy']), topicCategory(['red-team', 'performance']), topicCategory(['codex', undefined]), statedCategory({ fingerprint: 'a.ts:1:ux:codex' })])
      .toEqual(['privacy', 'performance', '', 'ux']);
  });

  test('a ledger keeps a protected category through folding, whichever line comes first, and counts that HIGH', () => {
    const line = (n: number, category: string) => JSON.stringify({ severity: 'HIGH', confidence: 9, path: `src/${n}.ts`, line: n, category, summary: `finding ${n}` });
    const judged = (order: number[]): JudgedLine[] => order.map(n => ({ id: `specialist-batched#${n}`, severity: 'HIGH', ...(n === 2 ? { duplicate_of: 'specialist-batched#1' } : {}) }));
    for (const order of [[1, 2, 3], [2, 1, 3]]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcat-'));
      try {
        const at = (f: string) => path.join(dir, f), ledger = at('review-ledger.jsonl'), merged = at('kept.jsonl');
        collect(ledger, 'specialist-batched', [line(1, 'performance'), line(2, 'auth'), line(3, 'performance')].join('\n'), merged);
        fs.writeFileSync(at('judged.jsonl'), judged(order).map(j => JSON.stringify(j)).join('\n'));
        expect(recordJudgment(ledger, readJsonl<MergedLine>(merged), judged(order), at('judged.jsonl'), merged).ok).toBe(true);
        expect(ledgerFindings(ledger).map(f => [f.id, f.category, f.file])).toEqual([['specialist-batched#1', 'auth', 'src/2.ts'], ['specialist-batched#3', 'performance', 'src/3.ts']]);
        expect(ledgerBlockers(ledger)).toEqual([{ id: 'specialist-batched#1', locus: 'src/1.ts:1', protectedFile: 'src/2.ts' }]);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  });

  const base = { severity: 'HIGH', confidence: 9, path: 'src/1.ts', line: 1, category: 'data-migration', summary: 'finding' };
  /** One reader's records collected, then judged when judged lines are given: what the ledger holds and what the summary waits on. */
  function review(records: Array<Record<string, unknown>>, judged?: Array<Record<string, unknown>>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcat-'));
    try {
      const at = (f: string) => path.join(dir, f), ledger = at('review-ledger.jsonl'), merged = at('merged.jsonl');
      collect(ledger, 'specialist-batched', records.map(r => JSON.stringify({ ...base, ...r })).join('\n'), merged);
      if (judged) {
        const lines = judged.map(({ n, ...j }) => ({ id: `specialist-batched#${n}`, ...j })) as unknown as JudgedLine[];
        fs.writeFileSync(at('judged.jsonl'), lines.map(j => JSON.stringify(j)).join('\n'));
        expect(recordJudgment(ledger, readJsonl<MergedLine>(merged), lines, at('judged.jsonl'), merged).ok).toBe(true);
      }
      return { found: ledgerFindings(ledger).map(f => [f.rank, f.category, f.held]), blockers: summaryBlockers(ledger) };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  test('a ledger holds a finding when any record of it would block as a logged note', () => {
    const cases: Array<[Record<string, unknown>, [number, string, boolean]]> = [
      [{ severity: 'INFORMATIONAL', severity_tier: 'HIGH', category: 'data-loss' }, [3, 'data-loss', true]], [{ one_way: true }, [3, 'one-way', true]],
      [{ severity: 'INFORMATIONAL', consequence: 'privacy' }, [3, 'privacy', true]], [{ category: 'xss', specialist: 'security' }, [3, 'security', true]],
      [{ specialist: 'privacy' }, [3, 'privacy', true]], [{ specialist: 'data-loss' }, [3, 'data-loss', true]], [{ category: undefined }, [3, '', true]],
      [{}, [3, 'data-migration', false]], [{ severity: 'INFORMATIONAL', category: 'xss', specialist: 'security' }, [2, 'xss', false]],
      [{ category: 'performance', specialist: 'red-team' }, [3, 'performance', false]], [{ category: 'performance', specialist: 'cross-cutting' }, [3, 'performance', false]],
      [{ severity: 'CRITICAL', category: 'performance', specialist: 'red-team' }, [4, 'security', true]], [{ category: 'gate' }, [3, 'gate', false]],
    ];
    for (const [extra, want] of cases) {
      const r = review([extra]);
      expect(r.found, JSON.stringify(extra)).toEqual([want]);
      expect(r.blockers.map(b => [b.id, b.heldFile, b.unnamed]), JSON.stringify(extra)).toEqual(want[2] ? [['specialist-batched#1', 'src/1.ts', want[1] ? undefined : 3]] : []);
    }
  });

  test('judgment names a finding without lifting what its reviewer\'s record holds', () => {
    const judged: Array<[Record<string, unknown>, Record<string, unknown>, [number, string, boolean]]> = [
      [{ severity: 'CRITICAL', category: 'gate' }, { severity: 'CRITICAL', category: 'correctness' }, [4, 'gate', true]],
      [{ category: 'gate' }, { severity: 'CRITICAL', category: 'correctness', reason: 'the check can be skipped' }, [4, 'gate', true]],
      [{ specialist: 'privacy', category: undefined }, { severity: 'HIGH', category: 'performance' }, [3, 'privacy', true]],
      [{ category: 'cross-cutting', specialist: 'cross-cutting' }, { severity: 'HIGH', category: 'performance' }, [3, 'performance', false]],
      [{ category: undefined }, { severity: 'HIGH', category: 'performance' }, [3, 'performance', false]],
      [{ category: 'performance' }, { severity: 'HIGH', category: 'privacy' }, [3, 'privacy', true]],
    ];
    for (const [record, j, want] of judged) expect(review([record], [{ n: 1, ...j }]).found, JSON.stringify([record, j])).toEqual([want]);
  });

  test('a folded duplicate passes on the rank its tier or irreversible harm gives it, whichever line comes first', () => {
    for (const extra of [{ severity_tier: 'HIGH', category: 'data-loss' }, { one_way: true }]) for (const order of [[1, 2], [2, 1]]) {
      const r = review([{ severity: 'INFORMATIONAL', category: 'copy' }, { severity: 'INFORMATIONAL', path: 'src/2.ts', ...extra }],
        order.map(n => ({ n, severity: 'INFORMATIONAL', ...(n === 2 ? { duplicate_of: 'specialist-batched#1' } : {}) })));
      expect([r.found, r.blockers.map(b => b.heldFile)], JSON.stringify([extra, order])).toEqual([[[3, 'category' in extra ? 'data-loss' : 'one-way', true]], ['src/2.ts']]);
    }
  });
});

describe('a row with no ledger_id', () => {
  const SINCE = '2026-12-22T10:00:00Z', key = (id: string) => `p1/${id}`;
  type Pass = [name: string, reader: string, ...records: Array<Record<string, unknown>>];
  /** The summary of one `review` row over the ledgers these passes collected, each finding at `src/app.ts:3` unless it says otherwise. */
  function count(passes: Pass[], ...findings: Array<Record<string, unknown>>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fcat-'));
    try {
      const all = passes.map(([name, reader, ...records]) => {
        const dir = path.join(root, name), ledger = path.join(dir, 'review-ledger.jsonl');
        fs.mkdirSync(dir);
        collect(ledger, reader, records.map(r => JSON.stringify({ severity: 'CRITICAL', confidence: 9, path: 'src/app.ts', line: 3, summary: 'finding', ...r })).join('\n'), path.join(dir, 'merged.jsonl'));
        return { name, found: ledgerFindings(ledger), held: summaryBlockers(ledger).map(b => ({ ...b, key: `${name}/${b.id}` })) };
      });
      const s = summarizeReviewLoop([{ skill: 'review', via: 'ship', timestamp: '2026-12-22T10:10:00Z', review_scope: 'frozen', pass: 1, status: 'clean', findings: findings.map(f => ({ path: 'src/app.ts', line: 3, ...f })) }], SINCE,
        all.map(l => l.held), all.map(l => ({ name: l.name, started: Date.parse('2026-12-22T10:01:00Z'), fixCheck: l.name === 'fc', ids: l.found.map(f => `${l.name}/${f.id}`), found: l.found })));
      return { unrecorded: s.unrecorded ?? 0, fixed: s.fixed };
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  const COPY = { severity: 'HIGH', category: 'copy', summary: 'the caption has a spelling error' };
  const fix = (o: Record<string, unknown> = {}) => ({ fingerprint: 'src/app.ts:3:copy', category: 'copy', severity: 'CRITICAL', action: 'fixed', ...o });

  test('that fixes a caption does not close the permanent draft loss reported on the same line', () => {
    for (const severity of ['CRITICAL', 'HIGH']) {
      const drafts = { severity, summary: 'saving the form permanently deletes all saved drafts' };
      for (const f of [{ severity: 'HIGH', blocking: true }, { severity: 'CRITICAL' }]) expect(count([['p1', 'specialist-batched', drafts, COPY]], fix(f)), `${severity} ${JSON.stringify(f)}`).toEqual({ unrecorded: 1, fixed: 1 });
      expect(count([['p1', 'specialist-batched', drafts, COPY]], fix({ ledger_id: key('specialist-batched#1') })), severity).toEqual({ unrecorded: 0, fixed: 1 });
    }
  });

  test('closes a finding only when it is the one finding of the run that line holds', () => {
    for (const category of [undefined, 'correctness']) {
      const A = { category }, said = String(category);
      expect(count([['p1', 'specialist-batched', A]], fix()), said).toEqual({ unrecorded: 0, fixed: 1 });
      expect(count([['p1', 'specialist-batched', A, COPY]], fix()), said).toEqual({ unrecorded: 1, fixed: 1 });
      expect(count([['p1', 'specialist-batched', A], ['p1-voices', 'red-team', COPY]], fix()), said).toEqual({ unrecorded: 1, fixed: 1 });
      expect(count([['p1', 'specialist-batched', A], ['p2', 'red-team', COPY]], fix()), said).toEqual({ unrecorded: 1, fixed: 1 });
      expect(count([['p1', 'red-team', COPY], ['p2', 'specialist-batched', A]], fix()), said).toEqual({ unrecorded: 1, fixed: 1 });
      expect(count([['p1', 'specialist-batched', A], ['p2', 'red-team', { ...COPY, line: 4 }]], fix()), said).toEqual({ unrecorded: 0, fixed: 1 });
      expect(count([['p1', 'specialist-batched', A], ['p1-voices', 'red-team', COPY]], fix({ raised_by: 'specialist-batched' })), said).toEqual({ unrecorded: 0, fixed: 1 });
      expect(count([['p1', 'specialist-batched', A, { ...COPY, line: 4 }]], fix()), said).toEqual({ unrecorded: 0, fixed: 1 });
      expect(count([['p1', 'specialist-batched', A, { ...COPY, line: 4 }]], fix({ fingerprint: key('specialist-batched#2') })), said).toEqual({ unrecorded: 1, fixed: 1 });
    }
  });

  test('that fixes a caption does not close a serious finding a fix-check raised on that line', () => {
    const drafts = { summary: 'saving the form permanently deletes all saved drafts' };
    for (const severity of ['CRITICAL', 'HIGH']) {
      const passes: Pass[] = [['p1', 'specialist-batched', COPY], ['fc', 'fix-check', { severity, ...drafts }]];
      expect(count(passes, fix()), severity).toEqual({ unrecorded: 1, fixed: 1 });
      expect(count(passes, fix({ ledger_id: key('specialist-batched#1') }), fix({ severity, ledger_id: 'fc/fix-check#1' })).unrecorded, severity).toBe(0);
    }
  });

  test('closes neither of two passes that raised a finding, and a fix that names each id closes both', () => {
    const drafts = { summary: 'saving the form permanently deletes all saved drafts' }, first = 'p1/specialist-batched#1', again = 'p2/specialist-batched#1';
    for (const severity of ['CRITICAL', 'HIGH']) {
      const twice: Pass[] = [['p1', 'specialist-batched', { severity, ...drafts }], ['p2', 'specialist-batched', { severity, ...drafts }]];
      const named = (id: string) => fix({ fingerprint: 'src/app.ts:3:', category: undefined, severity, ledger_id: id });
      expect(count(twice, fix({ severity })).unrecorded, severity).toBe(2);
      expect(count(twice, named(again)), severity).toEqual({ unrecorded: 1, fixed: 1 });
      expect(count(twice, named(first), named(again)), severity).toEqual({ unrecorded: 0, fixed: 2 });
    }
  });

  test('an unnamed CRITICAL is as hard to close as an unnamed HIGH', () => {
    for (const severity of ['CRITICAL', 'HIGH']) {
      const one: Pass[] = [['p1', 'specialist-batched', { severity }]];
      expect(count(one, fix({ severity })), severity).toEqual({ unrecorded: 0, fixed: 1 });
      for (const f of [{ action: 'noted', blocking: false }, { action: 'deferred', blocking: true }, { action: 'deferred', blocking: false }, { severity: 'INFORMATIONAL' }]) expect(count(one, fix({ severity, ...f })).unrecorded, `${severity} ${JSON.stringify(f)}`).toBeGreaterThan(0);
    }
  });
});

describe('a second opinion\'s open finding at a commit', () => {
  const T = 'a'.repeat(40), FP = 'src/app.ts:3:privacy';
  const row = (skill: string, findings: Array<Record<string, unknown>>, o: Record<string, unknown> = {}) => ({ skill, via: 'ship', pass: 1, timestamp: '2026-12-22T10:10:00Z', commit_full: T, tree: T, status: 'issues_found', completed: true, converged: true, review_binding: { state: 'verified' }, findings, ...o });
  const opened = (id: string | undefined, o: Record<string, unknown> = {}) => ({ ledger_id: id, fingerprint: FP, path: 'src/app.ts', line: 3, severity: 'HIGH', category: 'privacy', action: 'open', blocking: true, ...o });
  const closing = (id: string) => ({ fingerprint: id, severity: 'HIGH', disposition: 'fixed', status: 'verified_closed' });
  const left = (...rows: object[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcat-')), log = path.join(dir, 'log.jsonl');
    fs.writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n'));
    try { return readVoiceOpenBlockersAt(log, { head: T, tree: T }, () => ({ head: T, tree: T })); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const one = 'p1/outside-voice#1', two = 'p1/outside-voice#2';

  test('stays open until its own id is answered, whatever shares its fingerprint', () => {
    const both = row('adversarial-review', [opened(one), opened(two)]);
    expect(left(both, row('review', [closing(one)], { pass: 2 }))).toEqual([FP]);
    expect(left(both, row('review', [closing(one), closing(two)], { pass: 2 }))).toEqual([]);
    expect(left(row('adversarial-review', [opened(one), opened(undefined)]), row('review', [closing(one)], { pass: 2 }))).toEqual([FP]);
    expect(left(both, row('review', [closing(one), closing(two)], { pass: 2 }), row('adversarial-review', [opened(one)], { pass: 2 }))).toEqual([FP]);
  });

  test('closes only through a completed review of that tree, and never when a gate tagged it', () => {
    const held = row('adversarial-review', [opened(one)]);
    for (const o of [{ completed: false }, { review_binding: { state: 'uncaptured' } }, { review_binding: undefined }, { status: 'stopped' }, { tree: 'b'.repeat(40) }]) expect(left(held, row('review', [closing(one)], { pass: 2, ...o })), JSON.stringify(o)).toEqual([FP]);
    expect(left(row('adversarial-review', [opened(one, { gate: 'RH1' })]), row('review', [closing(one)], { pass: 2 }))).toEqual([FP]);
    expect(left(row('adversarial-review', [opened('outside-voice#1')]), row('review', [closing('p1/outside-voice#1')], { pass: 2 }))).toEqual([]);
    expect(left(row('adversarial-review', [opened('outside-voice#1')]), row('review', [{ ...closing(FP), ledger_id: 'outside-voice#1' }], { pass: 2 }))).toEqual([FP]);
  });

  test('a note that only lacked its category closes once a later row with its id names an ordinary one', () => {
    const bare = row('adversarial-review', [opened(one, { fingerprint: one, category: undefined, action: 'noted', blocking: false })]);
    const note = (category: string) => row('review', [{ ledger_id: one, severity: 'HIGH', category, action: 'noted', blocking: false }], { pass: 2 });
    expect([left(bare), left(bare, note('performance')), left(bare, note('privacy')), left(row('adversarial-review', [opened(one)]), note('performance'))]).toEqual([[one], [], [one], [FP]]);
  });
});
