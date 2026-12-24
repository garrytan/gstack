/** lib/developer-profile-merge.ts: the field rules gstack-brain-sync merges two machines' profiles by (#3763). */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mergeDeveloperProfiles as merge, MIN_EVIDENCE } from '../lib/developer-profile-merge';

const ROOT = path.resolve(import.meta.dir, '..');
const row = (day: number, extra: Record<string, unknown> = {}) => ({ date: `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`, mode: 'builder', project_slug: 'app', ...extra }) as any;
const days = (p: any) => p.sessions.map((s: any) => Number(s.date.slice(8, 10)));

describe('mergeDeveloperProfiles (#3763)', () => {
  test('sessions: additions from both sides, a removal stays removed, the same row once, oldest first', () => {
    const base = { sessions: [row(1), row(2)] };
    const ours = { sessions: [row(1), row(5), row(6)] };
    const theirs = { sessions: [row(1), row(2), { project_slug: 'app', mode: 'builder', date: row(5).date }, row(4)] };
    expect(days(merge(base, ours, theirs))).toEqual([1, 4, 5, 6]);
    expect(days(merge(base, theirs, ours))).toEqual([1, 4, 5, 6]);
  });

  test('without a common base every row of both sides is kept', () => {
    expect(days(merge({}, { sessions: [row(2), row(3)] }, { sessions: [row(1), row(3)] }))).toEqual([1, 2, 3]);
  });

  test('a profile lost and recreated on one machine never removes the other machine\'s sessions or preferences', () => {
    const base = { declared: { autonomy: 0.9 }, sessions: [row(1), row(2)] };
    const kept = { declared: { autonomy: 0.9 }, sessions: [row(1), row(2), row(3)] };
    for (const stub of [{ declared: {}, sessions: [] }, { declared: {}, sessions: [row(4)] }]) {
      for (const m of [merge(base, stub, kept), merge(base, kept, stub)]) {
        expect(days(m)).toEqual([1, 2, 3, ...days(stub)]);
        expect(m.declared).toEqual({ autonomy: 0.9 });
      }
    }
  });

  test('a lost profile is recognized by its declared preferences when no session was logged, and backfilled rows do not hide the loss', () => {
    const set = { identity: { a: 1 }, declared: { autonomy: 0.8, risk_tolerance: 0.2 }, declared_at: '2026-12-01T00:00:00Z' };
    const filled = { ...row(1), mode: 'unknown', backfilled: true };
    const stub = { identity: {}, declared: {} };
    for (const [base, lost] of [
      [{ ...set, sessions: [] }, { ...stub, sessions: [] }],
      [{ ...set, sessions: [filled] }, { ...stub, sessions: [filled] }],
      [{ ...set, sessions: [filled, row(2)] }, { ...stub, sessions: [filled] }],
    ]) {
      const kept = { ...base, derived_at: '2026-12-05T00:00:00Z' };
      for (const m of [merge(base!, lost!, kept), merge(base!, kept, lost!)]) expect(m).toMatchObject({ ...set, sessions: base!.sessions });
    }
    const redeclared = { ...stub, declared: { autonomy: 0.4 }, declared_at: '2026-12-06T00:00:00Z', sessions: [] };
    expect(merge({ ...set, sessions: [] }, redeclared, { ...set, sessions: [row(3)] }).declared).toEqual({ autonomy: 0.4, risk_tolerance: 0.2 });
    expect(merge({ ...set, sessions: [filled] }, redeclared, { ...set, sessions: [filled, row(3)] }).sessions).toEqual([filled, row(3)]);
    const relogged = { ...redeclared, sessions: [row(7)] };
    expect(days(merge({ ...set, sessions: [filled] }, relogged, { ...set, sessions: [filled, row(3)] }))).toEqual([1, 3, 7]);
  });

  test('a backfilled row an earlier merge replaced does not undo a preference only one machine changed', () => {
    const prefs = (autonomy: number, risk_tolerance: number, day: number) => ({ identity: { a: 1 }, declared: { autonomy, risk_tolerance }, declared_at: row(day).date });
    const base = { ...prefs(0.5, 0.5, 1), sessions: [{ ...row(1), mode: 'unknown', backfilled: true }] };
    const merged = { ...prefs(0.9, 0.5, 2), identity: { a: 2 }, sessions: [row(1)] };
    const other = { ...prefs(0.5, 0.1, 3), sessions: base.sessions };
    for (const m of [merge(base, merged, other), merge(base, other, merged)]) {
      expect(m).toEqual({ ...prefs(0.9, 0.1, 3), identity: { a: 2 }, sessions: [row(1)], signals_accumulated: {}, resources_shown: [], topics: [] });
    }
  });

  test('a recreated stub does not replace the other machine\'s derived values', () => {
    const derived = { inferred: { values: { autonomy: 0.7 } }, gap: {}, derived_at: '2026-12-03T00:00:00Z' };
    const base = { sessions: [row(1)], ...derived };
    const stub = { sessions: [], inferred: { values: { autonomy: 0.5 } }, gap: {} };
    for (const m of [merge(base, stub, base), merge(base, base, stub)]) expect(m).toMatchObject(base);
  });

  test('correcting the only earlier session replaces it, once', () => {
    const base = { sessions: [row(1, { assignment: 'tyop', signals: ['a'] })] };
    const ours = { sessions: [row(1, { assignment: 'typo', signals: ['a'] }), row(2, { signals: ['a'] })] };
    const theirs = { sessions: [...base.sessions, row(3, { signals: ['a'] })] };
    for (const m of [merge(base, ours, theirs), merge(base, theirs, ours)] as any[]) {
      expect(m.sessions).toEqual([ours.sessions[0], row(2, { signals: ['a'] }), row(3, { signals: ['a'] })]);
      expect(m.signals_accumulated).toEqual({ a: 3 });
    }
  });

  test('totals are rebuilt from the merged rows, and resources or topics no row holds are kept', () => {
    const base = { sessions: [row(1, { signals: ['a'] })], signals_accumulated: { a: 1 }, resources_shown: ['old'], topics: [] };
    const side = (day: number, r: string) => ({ ...base, sessions: [...base.sessions, row(day, { signals: ['a', r], resources_shown: [r], topics: [r] })], signals_accumulated: { a: 2, [r]: 1 }, resources_shown: ['old', r], topics: [r] });
    const m = merge(base, side(2, 'x'), side(3, 'y')) as any;
    expect(m.signals_accumulated).toEqual({ a: 3, x: 1, y: 1 });
    expect(m.resources_shown.sort()).toEqual(['old', 'x', 'y']);
    expect(m.topics.sort()).toEqual(['x', 'y']);
  });

  test('a backfilled row goes once the other machine\'s logged row covers the run; any other backfilled row stays', () => {
    const filled = { date: '2026-12-02T10:30:00Z', mode: 'unknown', project_slug: 'app', backfilled: true };
    const otherRun = { ...filled, date: '2026-12-04T10:00:00Z' };
    const m = merge({ sessions: [] }, { sessions: [filled, otherRun] }, { sessions: [row(2)] }) as any;
    expect(m.sessions).toEqual([row(2), otherRun]);
    const together = { sessions: [row(2), filled] };
    expect((merge({ sessions: [] }, together, { sessions: [row(3)] }) as any).sessions).toEqual([row(2), filled, row(3)]);
    const notARun = row(2, { mode: 'commitment', kill_date: '2027-01-01' });
    expect((merge({ sessions: [] }, { sessions: [filled] }, { sessions: [notARun] }) as any).sessions).toHaveLength(2);
  });

  test('declared: each side keeps the dimension it changed; the newer declared_at decides one both changed', () => {
    const base = { declared: { autonomy: 0.5, risk_tolerance: 0.5, detail_preference: 0.5 }, declared_at: '2026-12-01T00:00:00Z' };
    const ours = { declared: { autonomy: 0.9, risk_tolerance: 0.5, detail_preference: 0.2 }, declared_at: '2026-12-03T00:00:00Z' };
    const theirs = { declared: { autonomy: 0.5, risk_tolerance: 0.1, detail_preference: 0.8 }, declared_at: '2026-12-02T00:00:00Z' };
    for (const m of [merge(base, ours, theirs), merge(base, theirs, ours)]) {
      expect(m.declared).toEqual({ autonomy: 0.9, risk_tolerance: 0.1, detail_preference: 0.2 });
      expect(m.declared_at).toBe('2026-12-03T00:00:00Z');
    }
  });

  test('the newer derive is kept whole and gap is recomputed against the merged declared, with the evidence floor', () => {
    const derived = (at: string, v: number, n: number) => ({ inferred: { values: { autonomy: v, risk_tolerance: v }, contributing_events: { autonomy: n, risk_tolerance: MIN_EVIDENCE - 1 } }, gap: {}, derived_at: at });
    const base = { declared: { autonomy: 0.5 } };
    const ours = { declared: { autonomy: 0.5, risk_tolerance: 0.1 }, ...derived('2026-12-03T00:00:00Z', 0.7, MIN_EVIDENCE) };
    const theirs = { declared: { autonomy: 0.4 }, ...derived('2026-12-02T00:00:00Z', 0.2, 9) };
    const m = merge(base, ours, theirs) as any;
    expect(m.inferred).toEqual(ours.inferred);
    expect(m.derived_at).toBe(ours.derived_at);
    expect(m.gap).toEqual({ autonomy: 0.3 });
  });

  test('the evidence floor matches --derive', () => {
    expect(fs.readFileSync(path.join(ROOT, 'bin/gstack-developer-profile'), 'utf-8')).toContain(`\nMIN_EVIDENCE=${MIN_EVIDENCE}\n`);
  });

  test('other fields: one side\'s change is taken, two different changes are refused by name', () => {
    expect(merge({ identity: { a: 1 }, x: 1 }, { identity: { a: 1, b: 2 }, x: 1 }, { identity: { a: 3 }, x: 2 })).toMatchObject({ identity: { a: 3, b: 2 }, x: 2 });
    expect(() => merge({ identity: { a: 1 } }, { identity: { a: 2 } }, { identity: { a: 3 } })).toThrow('both machines changed "identity.a"');
    expect(() => merge({}, { schema_version: 1 }, { schema_version: 2 })).toThrow('schema_version 2');
  });

  test('the command treats a base with conflict markers as empty and refuses a side that does not parse', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-merge-'));
    try {
      const file = (name: string, body: string) => { fs.writeFileSync(path.join(dir, name), body); return path.join(dir, name); };
      const cli = (...args: string[]) => spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', path.join(ROOT, 'lib/developer-profile-merge.ts'), ...args], { encoding: 'utf-8', timeout: 30_000 });
      const broken = file('broken', '<<<<<<< HEAD\n{}\n=======\n');
      const [ours, theirs] = [file('ours', JSON.stringify({ sessions: [row(1)] })), file('theirs', JSON.stringify({ sessions: [row(2)] }))];
      expect(days(JSON.parse(cli(broken, ours, theirs).stdout))).toEqual([1, 2]);
      const refused = cli(ours, ours, broken);
      expect([refused.status, refused.stdout, refused.stderr]).toEqual([1, '', 'the remote copy is not a JSON object\n']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
