/**
 * Over-ceiling reader diffs reviewed in slices (GST-4019, docs/review-policy.md#review-ceiling): planSlices' packing, the pass
 * manifest's R#i/k readers and their briefs, the coverage verify recomputes, and the refusals that stay.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { REVIEW_DIFF_MAX_BYTES, type DiffUnit } from '../lib/review-exclude';
import { SLICE_CAP, planSlices } from '../lib/review-slices';
import { cleanup, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

describe('planSlices', () => {
  const u = (p: string | string[], bytes: number): DiffUnit => ({ paths: Array.isArray(p) ? p : [p], bytes });
  const covered = (plan: ReturnType<typeof planSlices>) => (plan.ok ? plan.slices.flatMap(s => s.paths).sort() : []);

  test('a 5 MB diff across 3 folders plans one slice per folder, every file in exactly one slice', () => {
    const units = ['alpha', 'beta', 'gamma'].flatMap(d => Array.from({ length: 10 }, (_, k) => u(`${d}/m${k}.ts`, 170_000)));
    const plan = planSlices(units);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.slices.length).toBeLessThanOrEqual(SLICE_CAP);
    expect(plan.slices.map(s => [...new Set(s.paths.map(p => p.split('/')[0]))])).toEqual([['alpha'], ['beta'], ['gamma']]);
    expect(covered(plan)).toEqual(units.flatMap(x => x.paths).sort());
    for (const s of plan.slices) expect(s.bytes).toBeLessThanOrEqual(REVIEW_DIFF_MAX_BYTES);
  });

  test('a folder over the ceiling splits by its subfolders first, then its files in path order', () => {
    const units = [...['a', 'b', 'c'].flatMap(s => Array.from({ length: 4 }, (_, k) => u(`big/${s}/f${k}.json`, 400_000))), u('big/z.md', 300_000), u('lib/x.ts', 100_000)];
    const plan = planSlices(units);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.slices.map(s => s.paths)).toEqual([
      [...[0, 1, 2, 3].map(k => `big/a/f${k}.json`)],
      [...[0, 1, 2, 3].map(k => `big/b/f${k}.json`)],
      [...[0, 1, 2, 3].map(k => `big/c/f${k}.json`), 'big/z.md', 'lib/x.ts'],
    ]);
    expect(planSlices([...units].reverse())).toEqual(plan);
  });

  test('both sides of a rename, and a file beside the folder that replaces it, always share a slice', () => {
    const plan = planSlices([u(['old/x.ts', 'new/x.ts'], 1_500_000), u('new/y.ts', 900_000), u('old/z.ts', 900_000), u('p', 1_000_000), u('p/q.ts', 900_000)]);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const home = (p: string) => plan.slices.findIndex(s => s.paths.includes(p));
    expect(home('old/x.ts')).toBe(home('new/x.ts'));
    expect(home('p')).toBe(home('p/q.ts'));
  });

  test('one file over the ceiling refuses and names the file; a diff needing 9 slices refuses with its count', () => {
    expect(planSlices([u('src/a.ts', 10), u('big/huge.ts', 2_100_000)])).toEqual({ ok: false, reason: 'file', file: 'big/huge.ts', bytes: 2_100_000 });
    expect(planSlices(Array.from({ length: 9 }, (_, k) => u(`d${k}/f.json`, 1_100_000)))).toEqual({ ok: false, reason: 'cap', needed: 9, cap: SLICE_CAP });
    expect(planSlices(Array.from({ length: 8 }, (_, k) => u(`d${k}/f.json`, 1_100_000))).ok).toBe(true);
  });
});
