/**
 * A merge of the base branch between review rounds never puts the commits it brought into a later round's diff (GST-4280,
 * GBRA-108 / garrytan/gbrain#10721): round 2 read `<round-1 head>..HEAD`, so after a clean `git merge origin/master` every
 * reader (the second-model reviewer included) reviewed master's own commits and the scope step filed their findings as
 * blockers in the PR's fix range.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { intersectHunks, locusOf, type HunkMap } from '../lib/review-scope';

const BIN = path.join(import.meta.dir, '..', 'bin');
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** origin/main, a feature commit read by round 1 (R), then (with `merge`) unrelated main commits merged in cleanly, then a small fix. */
function fixture(merge: boolean, revert = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rb-merge-')));
  dirs.push(root);
  const work = path.join(root, 'work');
  const env = { ...process.env, PATH: BIN + path.delimiter + process.env.PATH, GSTACK_STATE_ROOT: path.join(root, 'state'), GSTACK_APPROVALS_MIRROR: '0', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  delete (env as NodeJS.ProcessEnv).GSTACK_APPROVALS_DIR;
  fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
  const sh = (cwd: string, c: string) => { const r = spawnSync('bash', ['-c', c], { cwd, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`); return r.stdout.trim(); };
  sh(root, 'git init -q --bare -b main origin.git && git clone -q origin.git work 2>/dev/null');
  sh(work, "echo '{}' > package.json && mkdir src && echo 'export const a = 1;' > src/a.ts && echo 'export const h = 1;' > src/h.ts && git add -A && git commit -qm base && git push -q origin main");
  sh(work, 'git checkout -qb feat && for i in $(seq 1 20); do echo "export const v$i = $i;" >> src/a.ts; done && echo "export const h = 2;" > src/h.ts && git commit -qam feature');
  const r1 = sh(work, 'git rev-parse HEAD');
  if (merge) {
    sh(root, 'git clone -q origin.git other 2>/dev/null');
    sh(path.join(root, 'other'), 'mkdir -p up && for i in $(seq 1 6); do echo "export const u$i = $i;" > up/u$i.ts; done && git add -A && git commit -qm "main: unrelated work" && git push -q origin main');
    sh(work, 'git fetch -q origin && git merge -q --no-edit origin/main');
  }
  sh(work, revert ? "echo 'export const h = 1;' > src/h.ts && git commit -qam 'round 1 fix: restore h'" : 'echo "export const fixed = true;" >> src/a.ts && git commit -qam "round 1 fix"');
  return { work, env, sh, r1 };
}

const run = (bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string) =>
  spawnSync(path.join(BIN, bin), args, { cwd, env, encoding: 'utf8', input, timeout: 180_000 });

describe('review-scope classify across a merge of the base branch (GST-4280)', () => {
  const findings = (f: ReturnType<typeof fixture>) => JSON.stringify([
    { severity: 'CRITICAL', confidence: 8, category: 'correctness', path: 'up/u1.ts', line: 1, summary: 'main code the PR never touched', fingerprint: 'up/u1.ts:1:correctness' },
    { severity: 'CRITICAL', confidence: 8, category: 'correctness', path: 'src/a.ts', line: 22, summary: 'the fix itself', fingerprint: 'src/a.ts:22:correctness' },
  ]);
  const classify = (f: ReturnType<typeof fixture>, list = findings(f)) => {
    const r = run('gstack-review-scope', ['classify', '--base', 'main', '--pass', '2', '--range-base', f.r1, '--policy', 'frozen', '--findings', '-', '--json'], f.work, f.env, list);
    expect(r.status, r.stderr).toBe(0);
    return (JSON.parse(r.stdout) as { findings: Array<{ path: string; locus: string; scope: string }> }).findings;
  };

  // Value: protects=a finding in code the base merge brought is outside the PR, so it is deferred, never a round-2 blocker;
  //   fails_when=classify reads the range as \`git diff <range-base>\` after the merge moved the merge base, placing main's
  //   up/u1.ts in the fix range (scope=fix); seam=bin/gstack-review-scope classify; no_claim=findings inside the PR
  test('main\'s merged file is outside, the PR\'s own fix stays in the fix range', () => {
    const [main, own] = classify(fixture(true));
    expect(main).toMatchObject({ locus: 'outside', scope: 'defer' });
    expect(own).toMatchObject({ locus: 'fix-range', scope: 'fix' });
  }, 120_000);

  // Value: protects=a round-2 fix that puts a line back to the base's text after an unrelated base merge stays in the fix
  //   range, so a blocking finding on it is fixed, not deferred; fails_when=classify intersects every path with the PR diff,
  //   where the restored line no longer appears; why_new=the read-only final review on #4908; seam=bin/gstack-review-scope
  //   classify; no_claim=paths the base merge itself changed
  test('a fix restoring base text in a file the merge did not touch stays in the fix range', () => {
    const f = fixture(true, true);
    expect(f.sh(f.work, 'git diff --name-only $(git merge-base origin/main HEAD)')).not.toContain('src/h.ts');
    const [restored] = classify(f, JSON.stringify([{ severity: 'CRITICAL', confidence: 8, category: 'correctness', path: 'src/h.ts', line: 1, summary: 'the restore breaks the new caller', fingerprint: 'src/h.ts:1:correctness' }]));
    expect(restored).toMatchObject({ locus: 'fix-range', scope: 'fix' });
  }, 120_000);

  // Value: protects=hold: with no base merge the range read is unchanged; seam=bin/gstack-review-scope classify; no_claim=none
  test('without a merge of the base, the fix line is in the range as before', () => {
    const [, own] = classify(fixture(false));
    expect(own).toMatchObject({ locus: 'fix-range', scope: 'fix' });
  }, 120_000);
});

describe('intersectHunks keeps only lines both diffs touched (GST-4280)', () => {
  // Value: protects=the clipping, whole-file and no-overlap branches the git fixtures above never reach (main's merge there
  //   adds new files only); fails_when=a swapped comparison, a swapped whole branch, or a path kept with no shared line (which
  //   inHunks would read as a match for a line-less finding); seam=lib/review-scope.ts intersectHunks; no_claim=none
  test('clips overlaps, takes the ranged side of a whole file, and drops paths with no shared line', () => {
    expect(intersectHunks({ 'a.ts': [[1, 10], [20, 30]] }, { 'a.ts': [[5, 22]] })).toEqual({ 'a.ts': [[5, 10], [20, 22]] });
    expect(intersectHunks({ 'a.ts': 'whole' }, { 'a.ts': [[3, 4]] })).toEqual({ 'a.ts': [[3, 4]] });
    expect(intersectHunks({ 'a.ts': [[3, 4]] }, { 'a.ts': 'whole' })).toEqual({ 'a.ts': [[3, 4]] });
    expect(intersectHunks({ 'a.ts': 'whole' }, { 'a.ts': 'whole' })).toEqual({ 'a.ts': 'whole' });
    expect(intersectHunks({ 'a.ts': [[7, 7]] }, { 'a.ts': [[7, 7]] })).toEqual({ 'a.ts': [[7, 7]] });
    expect(intersectHunks({ 'up.ts': 'whole', 'a.ts': [[1, 2]] }, { 'a.ts': [[5, 6]] })).toEqual({});
  });

  // Value: protects=a file the base merge brought whose name is an Object.prototype key (constructor, toString) is absent from
  //   the PR's hunks, never an inherited function that crashes classify; fails_when=intersectHunks or inHunks index the maps
  //   without an own-key check; seam=lib/review-scope.ts intersectHunks and locusOf; no_claim=none
  test('a path named like an Object.prototype key is absent, not inherited', () => {
    expect(intersectHunks(JSON.parse('{"constructor":"whole","toString":[[1,2]]}') as HunkMap, {})).toEqual({});
    expect(locusOf({ path: 'constructor', line: 3, severity: 'CRITICAL' }, {}, {})).toBe('outside');
  });
});
