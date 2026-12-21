/**
 * HARN-92 (harness-evals#681, pass 2): a CRITICAL testing finding on a test file the diff does not touch names an existing test
 * the diff breaks: a blocking defect, fixed in this PR; a missing, weak or flaky test stays a test gap below the floor.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { isBlocking, kindOf, parseHunks, scopeFindings, type ScopedFinding } from '../lib/review-scope';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const HARN_92 = { raised_by: 'testing', ledger_id: 'p2/specialist-batched#1', severity: 'CRITICAL', confidence: 10, path: 'tests/public-export-cli.test.ts', line: 228, category: 'testing', summary: 'the fresh-history refusal breaks three existing CLI history-export tests' };
const GAP = { raised_by: 'testing', severity: 'INFORMATIONAL', confidence: 6, path: 'src/export.ts', line: 12, category: 'testing', summary: 'the fresh-history refusal has no negative-path test' };
const diff = parseHunks('diff --git a/src/export.ts b/src/export.ts\n--- a/src/export.ts\n+++ b/src/export.ts\n@@ -10,0 +11,3 @@\n+a\n+b\n+c\n');
const range = parseHunks('diff --git a/src/export.ts b/src/export.ts\n--- a/src/export.ts\n+++ b/src/export.ts\n@@ -12 +12 @@\n-b\n+b2\n');
const shape = (f: ScopedFinding) => ({ locus: f.locus, kind: f.kind, blocking: f.blocking, scope: f.scope });

// Value: protects=R12's floor: a test the diff breaks blocks, wherever the test file sits; fails_when=the testing category alone
//   makes it kind test-gap, blocking false, scope note (HARN-92 pass 2, where CI then failed on those three tests); why_new=HARN-92;
//   seam=kindOf, isBlocking, scopeFindings; no_claim=whether the reviewer's claim is true (the lead's judgment, Step 9.3)
describe('HARN-92: a CRITICAL testing finding on a test the diff breaks', () => {
  test('is a blocking defect, fixed under frozen on every pass even outside the diff', () => {
    expect(kindOf(HARN_92, {})).toBe('defect');
    expect(isBlocking(HARN_92, kindOf(HARN_92, {}))).toBe(true);
    for (const pass of [1, 2]) expect(shape(scopeFindings([HARN_92], { policy: 'frozen', pass, diffHunks: diff, rangeHunks: range })[0]!)).toEqual({ locus: 'outside', kind: 'defect', blocking: true, scope: 'fix' });
    expect(scopeFindings([{ ...HARN_92, stated: { blocks: 'no' } }], { policy: 'frozen', pass: 2, diffHunks: diff, rangeHunks: range })[0]!.scope).toBe('note');
    expect(kindOf({ ...HARN_92, path: undefined, fingerprint: 'test/a.test.ts:9:testing' }, {})).toBe('defect');
    for (const sevPatch of [{ severity: 'P0' }, { severity: '[CRITICAL]' }, { severity: 'high', severity_tier: 'CRITICAL' }]) {
      const f = { ...HARN_92, ...sevPatch };
      expect(kindOf(f, {}), JSON.stringify(sevPatch)).toBe('defect');
      expect(isBlocking(f, kindOf(f, {})), JSON.stringify(sevPatch)).toBe(true);
    }
    const caused = { ...HARN_92, cause: { path: 'src/export.ts', line: 12 } };
    for (const pass of [1, 2]) expect(shape(scopeFindings([caused], { policy: 'frozen', pass, diffHunks: diff, rangeHunks: range })[0]!)).toMatchObject({ kind: 'defect', blocking: true, scope: 'fix' });
  });
  test('missing, weak, flaky or untested-cell findings stay test gaps below the floor', () => {
    const flaky = { ...HARN_92, path: 'tests/new-export.test.ts', line: 4, summary: 'the new test sleeps 50 ms and races the writer' };
    const inDiff = parseHunks('diff --git a/tests/new-export.test.ts b/tests/new-export.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/tests/new-export.test.ts\n@@ -0,0 +1,9 @@\n+a\n');
    for (const pass of [1, 2]) expect(shape(scopeFindings([flaky], { policy: 'frozen', pass, diffHunks: inDiff, rangeHunks: null })[0]!)).toMatchObject({ locus: 'diff', kind: 'test-gap', blocking: false });
    expect(kindOf(HARN_92)).toBe('test-gap');
    const touched = parseHunks('diff --git a/tests/public-export-cli.test.ts b/tests/public-export-cli.test.ts\n--- a/tests/public-export-cli.test.ts\n+++ b/tests/public-export-cli.test.ts\n@@ -10 +10 @@\n-a\n+b\n');
    const old = { ...HARN_92, line: 90, summary: 'a pre-existing assertion races the writer' };
    for (const pass of [1, 2]) expect(shape(scopeFindings([old], { policy: 'frozen', pass, diffHunks: touched, rangeHunks: null })[0]!)).toEqual({ locus: 'outside', kind: 'test-gap', blocking: false, scope: 'note' });
    expect(shape(scopeFindings([GAP], { policy: 'frozen', pass: 2, diffHunks: diff, rangeHunks: range })[0]!)).toEqual({ locus: 'fix-range', kind: 'test-gap', blocking: false, scope: 'note' });
    expect(kindOf({ ...HARN_92, severity: 'INFORMATIONAL' }, {})).toBe('test-gap');
    expect(kindOf({ ...HARN_92, path: 'src/auth.ts', summary: 'denied path has no test' }, {})).toBe('test-gap');
    expect(kindOf({ category: 'test-gap', severity: 'CRITICAL' })).toBe('test-gap');
  });
});

// Value: protects=the bin path HARN-92 ran: classify --policy frozen --pass 2 counts the broken test as blocking and fix;
//   fails_when=REVIEW_SCOPE prints blocking=0 note=2 for it (HARN-92); why_new=HARN-92; seam=bin/gstack-review-scope classify; no_claim=render
describe('HARN-92 through gstack-review-scope classify', () => {
  test('pass 2 under frozen fixes the broken test and notes the gap', () => {
    const repo = makeFixtureRepo({ prefix: 'review-scope-broken-test-' }); repos.push(repo);
    fs.mkdirSync(path.join(repo.work, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo.work, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo.work, 'src/export.ts'), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    fs.writeFileSync(path.join(repo.work, 'tests/public-export-cli.test.ts'), Array.from({ length: 240 }, (_, i) => `// test ${i + 1}`).join('\n') + '\n');
    repo.git('add', '.'); repo.git('commit', '-qm', 'seed'); repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-qb', 'feat');
    fs.appendFileSync(path.join(repo.work, 'src/export.ts'), 'refuse fresh history\n'); repo.git('commit', '-qam', 'refuse fresh history');
    const passHead = repo.git('rev-parse', 'HEAD');
    fs.appendFileSync(path.join(repo.work, 'src/export.ts'), 'pass 1 fix\n'); repo.git('commit', '-qam', 'fix');
    const f = path.join(repo.root, 'findings.json');
    fs.writeFileSync(f, JSON.stringify([HARN_92, { ...GAP, line: 22 }]));
    const r = runBin(repo, 'gstack-review-scope', ['classify', '--base', 'main', '--pass', '2', '--range-base', passHead, '--policy', 'frozen', '--findings', f, '--json']);
    expect(r.status, r.err).toBe(EXIT.ok);
    expect(r.err.trim()).toBe('REVIEW_SCOPE: policy=frozen pass=2 findings=2 fix=1 defer=0 note=1 blocking=1');
    expect(JSON.parse(r.out).findings.map(shape)).toEqual([
      { locus: 'outside', kind: 'defect', blocking: true, scope: 'fix' },
      { locus: 'fix-range', kind: 'test-gap', blocking: false, scope: 'note' },
    ]);
  }, 60_000);
});
