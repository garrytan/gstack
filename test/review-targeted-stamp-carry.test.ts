/**
 * GST-1689 (GBRA-345, gbrain #8727): gstack-ship-receipt write and gstack-review-plan classify the change after a targeted
 * read with one classifier (docsChangeSince). A /ship restamp (VERSION, manifests, CHANGELOG re-heading, stamp_patterns lines)
 * plus a plain docs-audit edit carries the record at write; a code change or a docs edit that adds a numeric claim drops it. The
 * plan asks for a named fix after any of them.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { targetedBriefSha, TARGETED_RULES } from '../lib/review-targeted';
import { BASE_POLICY, cleanup, makeFixtureRepo, mergeMain, restamp, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(180_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const commit = (repo: FixtureRepo, files: Record<string, string>, msg: string) => {
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo.work, f)), { recursive: true }); fs.writeFileSync(path.join(repo.work, f), t); }
  repo.git('add', '-A'); repo.git('commit', '-q', '-m', msg);
  return repo.git('rev-parse', 'HEAD');
};

/**
 * A money-class branch with an [Unreleased] CHANGELOG entry and a stamp_patterns line in a code file, with an earlier
 * targeted reader's record: the commit it read, the record and the targeted patch-id.
 */
function readBranch(): { repo: FixtureRepo; read: string; record: string; ran: string } {
  const repo = makeFixtureRepo({ prefix: 'gst1689-', policy: { ...BASE_POLICY, stamp_paths: ['docs/**/*.md', 'src/meta.ts'], stamp_patterns: ["CHARGE_SINCE = '{version}'"] } });
  repos.push(repo);
  repo.git('checkout', '-q', '-b', 'feat');
  const changelog = fs.readFileSync(path.join(repo.work, 'CHANGELOG.md'), 'utf8').replace('# Changelog\n', '# Changelog\n\n## [Unreleased]\n\n- Adds a per-run spend cap.\n');
  const read = commit(repo, { 'src/charge.ts': 'export const spend_cap_usd = 5;\n', 'src/meta.ts': "export const CHARGE_SINCE = '1.2.4.0';\n", 'CHANGELOG.md': changelog }, 'charge');
  const record = path.join(repo.root, 'targeted.json');
  fs.writeFileSync(record, JSON.stringify({ classes: ['money'], rules: TARGETED_RULES, brief_sha: targetedBriefSha(), status: 'done', findings: 0, raised_by: 'targeted', head: repo.git('rev-parse', 'HEAD') }));
  const plan = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).out);
  return { repo, read, record, ran: plan.targeted.targeted_patch_id };
}

/** /ship Step 12's restamp to 1.2.5.0, committed: VERSION, manifests, the CHANGELOG re-heading and the stamp_patterns line. */
function restampTo(repo: FixtureRepo, version = '1.2.5.0'): void {
  const r = restamp(repo, ['--version', version]);
  expect(r.status, r.err).toBe(EXIT.ok);
  repo.git('add', '-A'); repo.git('commit', '-q', '-m', `restamp ${version}`);
  expect(fs.readFileSync(path.join(repo.work, 'src', 'meta.ts'), 'utf8')).toBe(`export const CHARGE_SINCE = '${version}';\n`);
}

const write = (repo: FixtureRepo, record: string) => runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${record}`, '--json']);
/** The plan after a clean round 2, with the documented recovery flags: the commit the reader read and its targeted patch-id. */
const planAfter = (repo: FixtureRepo, read: string, ran: string) => runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', read, '--targeted-ran', ran]);
const dispatches = (out: string) => out.split('\n').filter(l => l.startsWith('DISPATCH: '));
const refusesUnread = (p: ReturnType<typeof planAfter>) => {
  expect([p.status, p.err]).toEqual([EXIT.refused, expect.stringContaining('(review_required_no_readers)')]);
  expect(dispatches(p.out)).toEqual([]);
};

describe('GST-1689: the receipt decides what carries an older targeted record', () => {
  // Value: protects=a restamp (VERSION, package.json, lockfile, CHANGELOG re-heading, a stamp_patterns line in a code file) plus a
  //   plain docs-audit edit after a clean targeted read carries the record at write (GBRA-345: write refused); fails_when=write refuses the record or the plan
  //   prints NEXT: done with the delta unread; seam=gstack-ship-receipt write --review-targeted and gstack-review-plan --range-base --targeted-ran;
  //   no_claim=what the reader finds
  test('restamp plus a plain docs-audit edit: write binds the record and the plan refuses to finish until the step names its fix', () => {
    const { repo, read, record, ran } = readBranch();
    restampTo(repo);
    commit(repo, { 'docs/run-order.md': '# Run order\n\nRead the overview first, then the walkthrough.\n' }, 'Step 14.5 docs audit');
    const w = write(repo, record);
    expect(w.status, w.err).toBe(EXIT.ok);
    expect(JSON.parse(w.out).review_targeted).toMatchObject({ classes: ['money'], status: 'done' });
    refusesUnread(planAfter(repo, read, ran));
  });

  // Value: protects=a restamp alone after the read is release stamps, which carry the record;
  //   fails_when=an empty docs remainder stops counting as plain; seam=gstack-ship-receipt write
  test('restamp alone: write binds the record and the plan refuses to finish until the step names its fix', () => {
    const { repo, read, record, ran } = readBranch();
    restampTo(repo);
    const w = write(repo, record);
    expect(w.status, w.err).toBe(EXIT.ok);
    expect(JSON.parse(w.out).review_targeted).toMatchObject({ classes: ['money'], status: 'done' });
    refusesUnread(planAfter(repo, read, ran));
  });

  // Value: protects=a slot restamp after a base merge brought a sibling release whose CHANGELOG entry has a numeric line still
  //   carries the record: main's released section is not the PR's docs change; fails_when=the CHANGELOG is classified against the
  //   pre-merge read, so write refuses; seam=gstack-ship-receipt write and gstack-review-plan
  test('base merge with a sibling release, then restamp: write binds the record and the plan refuses to finish until the step names its fix', () => {
    const { repo, read, record, ran } = readBranch();
    repo.git('checkout', '-q', 'main');
    const cl = fs.readFileSync(path.join(repo.work, 'CHANGELOG.md'), 'utf8').replace('# Changelog\n', '# Changelog\n\n## [1.2.5.0] - 2026-10-20\n\n- Cuts startup time by 40%.\n');
    commit(repo, { 'CHANGELOG.md': cl, VERSION: '1.2.5.0\n' }, 'sibling release');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feat');
    mergeMain(repo);
    restampTo(repo, '1.2.6.0');
    const w = write(repo, record);
    expect(w.status, w.err).toBe(EXIT.ok);
    expect(JSON.parse(w.out).review_targeted).toMatchObject({ classes: ['money'], status: 'done' });
    refusesUnread(planAfter(repo, read, ran));
  });

  // Value: protects=a one-line code change after the read still drops the record, release stamps beside it or not; fails_when=the
  //   stamp carry swallows a code edit; seam=gstack-ship-receipt write --review-targeted and the plan's skip reason
  test('restamp plus a one-line code change: write refuses and the plan refuses to finish without a review', () => {
    const { repo, read, record, ran } = readBranch();
    restampTo(repo);
    commit(repo, { 'src/charge.ts': 'export const spend_cap_usd = 50;\n' }, 'code after the read');
    const w = write(repo, record);
    expect(w.status).toBe(EXIT.fail);
    expect(w.err).toContain(`the targeted reader read ${read.slice(0, 12)}`);
    const p = planAfter(repo, read, ran);
    expect([p.status, p.err]).toEqual([EXIT.refused, expect.stringContaining('(review_required_no_readers)')]);
    expect(dispatches(p.out)).toEqual([]);
  });

  // Value: protects=on a money-class PR a docs edit that adds a numeric claim still drops the record as strictly as before, and the
  //   plan refuses rather than printing done; fails_when=the stamp carry lets a
  //   claim through, or the plan and the receipt disagree; seam=gstack-ship-receipt write --review-targeted and gstack-review-plan
  test('restamp plus a docs edit with a numeric claim on a money-class PR: write refuses and the plan refuses to finish without a review', () => {
    const { repo, read, record, ran } = readBranch();
    restampTo(repo);
    commit(repo, { 'docs/run-order.md': '# Run order\n\nEach run now finishes 40% faster.\n' }, 'docs claim');
    const w = write(repo, record);
    expect(w.status).toBe(EXIT.fail);
    expect(w.err).toContain(`the targeted reader read ${read.slice(0, 12)}`);
    refusesUnread(planAfter(repo, read, ran));
  });
});
