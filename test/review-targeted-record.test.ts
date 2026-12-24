/**
 * GST-986 (GST-966 part 2): the targeted reader's record from verify to the receipt.
 * verify records what the reader did and the commit it read; write binds that record only to a receipt whose product patch
 * is the one the reader read; write and carry accept a receipt with no record, since no targeted reader runs; a finding in an
 * older record still counts. Cases come from gstack-evals#140, C5-36/C6-36 item 5 and GSTA-234's outside-voice fixture on #3859.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { TARGETED_RULES, targetedBriefSha } from '../lib/review-targeted';
import { extractReceipt, placeReceipt } from '../lib/ship-receipt';
import { receiptDepthAtHead, targetedClassesSince } from '../lib/ship-receipt-depth';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { LISTED_REVIEW } from './helpers/recorded-review-fixture';

setDefaultTimeout(180_000);
const ROOT = path.resolve(import.meta.dir, '..');
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

function moneyBranch(): { repo: FixtureRepo; base: string; head: string } {
  const repo = makeFixtureRepo({ prefix: 'gst986-' });
  repos.push(repo);
  repo.git('checkout', '-q', '-b', 'feat');
  fs.mkdirSync(path.join(repo.work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo.work, 'src', 'charge.ts'), 'export const spend_cap_usd = 5;\n');
  repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'charge');
  return { repo, base: repo.git('merge-base', 'origin/main', 'HEAD'), head: repo.git('rev-parse', 'HEAD') };
}
const commit = (repo: FixtureRepo, file: string, text: string, msg: string) => {
  fs.mkdirSync(path.dirname(path.join(repo.work, file)), { recursive: true });
  fs.writeFileSync(path.join(repo.work, file), text);
  repo.git('add', '-A'); repo.git('commit', '-q', '-m', msg);
  return repo.git('rev-parse', 'HEAD');
};

describe('write and carry never wait for a targeted record (item 4, #3854)', () => {

  // Value: protects=a versioned receipt with no targeted record carries like a covered or legacy one; fails_when=carry waits for a
  //   reader gstack no longer runs; seam=gstack-ship-receipt carry
  test('carry: a versioned receipt with no targeted record, a covered one and a legacy one all carry', () => {
    const { repo, head } = moneyBranch();
    const saved = { HOME: process.env.HOME, GSTACK_HOME: process.env.GSTACK_HOME, GSTACK_STATE_DIR: process.env.GSTACK_STATE_DIR };
    Object.assign(process.env, { HOME: repo.home, GSTACK_HOME: repo.home, GSTACK_STATE_DIR: repo.home });
    let depth: ReturnType<typeof receiptDepthAtHead>;
    try { depth = receiptDepthAtHead(repo.work, 'main', path.join(ROOT, 'bin'), head); } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    const versioned = { schema_version: 1, pr: 5, head, base: 'main', reviews: [LISTED_REVIEW], gstack_version: '1.92.75.0', review_depth: depth };
    const covered = { ...versioned, review_targeted: { classes: ['money'], rules: TARGETED_RULES, brief_sha: targetedBriefSha(), product_patch_id: 'p', status: 'done', findings: 0, raised_by: 'targeted' } };
    commit(repo, 'test/charge.test.ts', 'test("cap", () => {});\n', 'test only');
    let n = 0;
    const carry = (receipt: object) => {
      const body = path.join(repo.root, `body-${++n}.md`);
      fs.writeFileSync(body, placeReceipt('## Summary\n\nProse.\n', receipt as any));
      return { ...runBin(repo, 'gstack-ship-receipt', ['carry', '--body', body], { GSTACK_STATE_ROOT: path.join(repo.root, 'state') }), body };
    };
    const uncovered = carry(versioned);
    expect(uncovered.status, uncovered.err).toBe(EXIT.ok);
    expect(uncovered.out).toContain('CARRY: carried from');
    expect(extractReceipt(fs.readFileSync(uncovered.body, 'utf8')).receipt!.head).toBe(repo.git('rev-parse', 'HEAD'));
    const ok = carry(covered);
    expect(ok.status, ok.err).toBe(EXIT.ok);
    expect(ok.out).toContain('CARRY: carried from');
    const legacy = carry({ schema_version: 1, pr: 5, head, base: 'main', reviews: [LISTED_REVIEW] });
    expect(legacy.status, legacy.err).toBe(EXIT.ok);
  });
});

describe('a main merge after the read keeps the record when the PR\'s own change is unchanged (GST-1593, harness-evals #293)', () => {
  const mainCommit = (repo: FixtureRepo, files: Record<string, string>, msg: string) => {
    repo.git('checkout', '-q', 'main');
    for (const [file, text] of Object.entries(files)) commit(repo, file, text, msg);
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feat');
    repo.git('fetch', '-q', 'origin');
  };
  const classesSince = (repo: FixtureRepo, read: string) => {
    const saved = Object.fromEntries(Object.keys(repo.env).map(k => [k, process.env[k]]));
    Object.assign(process.env, repo.env);
    try { return targetedClassesSince(repo.work, read, repo.git('rev-parse', 'HEAD'), 'main'); } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };
  const block = (cond: string, cap: boolean) => [`  if (${cond}) {`, '    a();', '    b();', '    c();', ...(cap ? ['    const spend_cap_usd = 5000;'] : []), '    d();', '    e();', '    f();', '  }'];
  const charge = (one: boolean, two: boolean, header = '// charge') => [header, 'export function charge(amount: number) {', ...block('amount > 0', one), ...block('amount < 0', two), '}', ''].join('\n');

  // Value: protects=with no main merge, a branch commit after the read that moves the PR's money line to another block with the
  //   same context and function header still voids the record (position-free hunks compared equal); fails_when=a path whose
  //   base content did not move is judged by its line-number-free hunks; seam=targetedClassesSince
  test('no main merge: a branch edit that relocates the PR\'s money hunk to an identical context is refused', () => {
    const repo = makeFixtureRepo({ prefix: 'gst1593-relocate-' });
    repos.push(repo);
    commit(repo, 'src/charge.ts', charge(false, false), 'main: charge');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    const read = commit(repo, 'src/charge.ts', charge(true, false), 'cap in the first block');
    commit(repo, 'src/charge.ts', charge(false, true), 'move the cap to the second block after the read');
    expect(classesSince(repo, read)).toContain('money');
  });

  // Value: protects=a main merge that also changed the PR's file replays cleanly (the record binds) yet a later relocation of the
  //   PR's money hunk to an identical context still voids it; fails_when=position-free hunks decide a path whose base moved, or the
  //   replay over-refuses a clean main change; seam=targetedClassesSince
  test('a main merge to the PR\'s own file binds; relocating the money hunk after it is refused', () => {
    const repo = makeFixtureRepo({ prefix: 'gst1593-relocate-merge-' });
    repos.push(repo);
    commit(repo, 'src/charge.ts', charge(false, false), 'main: charge');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    const read = commit(repo, 'src/charge.ts', charge(true, false), 'cap in the first block');
    mainCommit(repo, { 'src/charge.ts': charge(false, false, '// charge: amounts in cents') }, 'main: header');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    expect(classesSince(repo, read)).toEqual([]);
    commit(repo, 'src/charge.ts', charge(false, true, '// charge: amounts in cents'), 'move the cap to the second block after the merge');
    expect(classesSince(repo, read)).toContain('money');
  });

  // Value: protects=a CI skip marker in a branch commit after the read stays gate class (RH-14) though the scan reads a built
  //   commit; fails_when=the built commit drops the branch's messages; seam=targetedClassesSince
  test('a branch commit after the read whose message skips CI is refused', () => {
    const { repo, head } = moneyBranch();
    commit(repo, 'test/charge.test.ts', 'import { test } from "bun:test";\ntest("cap", () => {});\n', '[skip ci] add a cap case');
    expect(classesSince(repo, head)).toContain('gate');
  });

  // Value: protects=a CI skip marker on a side-branch commit merged with --no-ff after the read stays gate class; fails_when=the
  //   built commit carries only first-parent messages; seam=targetedClassesSince
  test('a side-branch commit whose message skips CI, merged with --no-ff after the read, is refused', () => {
    const { repo, head } = moneyBranch();
    repo.git('checkout', '-q', '-b', 'side');
    commit(repo, 'test/charge.test.ts', 'import { test } from "bun:test";\ntest("cap", () => {});\n', '[skip ci] add a cap case');
    repo.git('checkout', '-q', 'feat');
    repo.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    expect(classesSince(repo, head)).toContain('gate');
  });

  // Value: protects=a mode-only change after the read, on a file a main merge also changed, still voids the record; fails_when=the
  //   replay compares blob bytes and ignores the mode; seam=targetedClassesSince
  test('after a main merge to the PR\'s own file, a mode-only change is refused', () => {
    const repo = makeFixtureRepo({ prefix: 'gst1593-mode-' });
    repos.push(repo);
    commit(repo, 'src/charge.ts', charge(false, false), 'main: charge');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    const read = commit(repo, 'src/charge.ts', charge(true, false), 'cap in the first block');
    mainCommit(repo, { 'src/charge.ts': charge(false, false, '// charge: amounts in cents') }, 'main: header');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    repo.git('update-index', '--chmod=+x', 'src/charge.ts');
    repo.git('commit', '-q', '-m', 'make charge executable');
    expect(classesSince(repo, read)).toContain('money');
  });
});
