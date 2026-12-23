/**
 * gstack-ship-release (GSTA-167 PR 4): /ship Step 12 (version), Steps 15-16 (finish) and
 * Step 17 (push). These are the checks those steps used to spell out as shell blocks,
 * moved into the bin; each STOP is a place the prose leaves the decision to the agent.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { finishPlanLine } from '../lib/plan-record';
import { RESULT_CODES } from '../lib/result-codes';
import { BUMP_NEVER_KEY_VERSION } from '../lib/ship-policy';
import { placeRunEntry } from '../lib/pr-review-history';
import { readRunRecord } from '../lib/ship-run-record';
import { createGlabShim, installGhSpy, installGlabSpy, installSshAliasShim } from './helpers/glab-shim';
import { lineOf, PREFLIGHT, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(60_000);
const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => { const f = shipFixture(...a); fixtures.push(f); return f; };
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });
const LANE = 'tests=printf " 3 pass\\n 0 fail\\nRan 3 tests across 1 file. [5.00ms]\\n"';
const read = (f: ShipFx, p: string) => fs.readFileSync(path.join(f.work, p), 'utf8');
const wtree = (f: ShipFx) => f.run(path.join(path.dirname(RELEASE), 'gstack-wtree'), []).stdout.trim();
const snapshot = (f: ShipFx, name = 'post') => {
  const out = path.join(f.root, `${name}.json`);
  expect(f.run(path.join(path.dirname(RELEASE), 'gstack-docs-candidate'), ['snapshot', '--out', out, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'README.md']).status).toBe(0);
  return out;
};

describe('version (Step 12)', () => {
  // Value: protects=FRESH never picks a level itself (unless the policy pins patch), and a chosen level writes VERSION, the manifest and the CHANGELOG heading through gstack-version-bump; fails_when=the bin guesses a level, or hand-writes versions;
  //   why_new=moved from Step 12 items 1-5; seam=gstack-version-bump, gstack-next-version; no_claim=the queue's live host read
  test('FRESH stops for BUMP_LEVEL; --bump micro writes VERSION, package.json and moves [Unreleased]', () => {
    const f = fx();
    const ask = f.run(RELEASE, ['version', '--base', 'main']);
    expect(ask.status).toBe(3);
    expect(ask.stdout).toMatch(/^STOP: BUMP_LEVEL needed \(FRESH, /m);
    expect(read(f, 'VERSION')).toBe('1.0.0.0\n');
    const w = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--why', 'one line']);
    expect(w.status).toBe(0);
    expect(lineOf(w.stdout, 'VERSION')).toMatch(/^VERSION: 1\.0\.0\.0 -> 1\.0\.0\.1 level=micro state=FRESH /);
    expect(read(f, 'VERSION')).toBe('1.0.0.1\n');
    expect(JSON.parse(read(f, 'package.json')).version).toBe('1.0.0');
    expect(read(f, 'CHANGELOG.md')).toContain('1.0.0.1');
    expect(w.stdout).toContain('NEXT: Step 13');
  });

  // Value: protects=ALREADY_BUMPED keeps its version without a write, DRIFT_UNEXPECTED stops, stamp-at-merge skips, and an explicit version must be above base; fails_when=a re-run double-bumps, a manual manifest edit is overwritten, or a stamp-at-merge repo gets a version;
  //   why_new=moved from Step 12's state dispatch; seam=gstack-version-bump classify, gstack-ship-policy; no_claim=the rebump question's answer
  test('ALREADY_BUMPED keeps, DRIFT_UNEXPECTED stops, stamp-at-merge skips, a version at or below base stops', () => {
    const bumped = fx({}, { VERSION: '1.0.1.0\n', 'package.json': '{"name":"fx","version":"1.0.1"}\n' });
    const kept = bumped.run(RELEASE, ['version', '--base', 'main']);
    expect(lineOf(kept.stdout, 'VERSION')).toMatch(/^VERSION: 1\.0\.0\.0 -> 1\.0\.1\.0 level=patch state=ALREADY_BUMPED .*\(kept, no write\)$/);
    expect(read(bumped, 'VERSION')).toBe('1.0.1.0\n');
    const drift = fx({}, { 'package.json': '{"name":"fx","version":"9.0.0"}\n' });
    const d = drift.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']);
    expect(d.status).toBe(3);
    expect(d.stdout).toContain('STOP: package.json disagrees with VERSION');
    const stamp = fx({ '.gstack/ship-policy.json': '{"queue_mode":"stamp-at-merge"}\n' });
    const s = stamp.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']);
    expect(s.status).toBe(0);
    expect(lineOf(s.stdout, 'VERSION')).toContain('skipped (policy: queue_mode stamp-at-merge');
    expect(read(stamp, 'VERSION')).toBe('1.0.0.0\n');
    const low = fx();
    expect(low.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--version', '0.9.0.0']).stdout).toContain('STOP: 0.9.0.0 is not above the base version 1.0.0.0');
  });
});

describe('version (Step 12): keeping VERSION and waiting for the bump answer (GST-380)', () => {
  const UNATTENDED = { GSTACK_SESSION_KIND: 'unattended' };
  const untouched = (f: ShipFx) => {
    expect(read(f, 'VERSION')).toBe('1.0.0.0\n');
    expect(JSON.parse(read(f, 'package.json')).version).toBe('1.0.0');
    expect(read(f, 'CHANGELOG.md')).toContain('## [Unreleased]');
    expect(f.git('status', '--porcelain').stdout).toBe('');
  };

  // Value: protects=a repo whose unit PRs never change VERSION can pass Step 12 with --keep-current or --version <current> on a FRESH branch, and nothing is written or claimed; fails_when=FRESH demands a level before it reads those flags (gstack-evals#85: BUMP_LEVEL needed for all three flags);
  //   why_new=GST-380; seam=gstack-version-bump classify; no_claim=the queue's live host read
  test('FRESH under bump ask: --keep-current and --version <current> keep VERSION with no write', () => {
    for (const args of [['--keep-current'], ['--version', '1.0.0.0']]) {
      const f = fx();
      const r = f.run(RELEASE, ['version', '--base', 'main', ...args]);
      expect([r.status, lineOf(r.stdout, 'VERSION')]).toEqual([0, expect.stringMatching(/^VERSION: 1\.0\.0\.0 kept \(FRESH, /)]);
      expect(r.stdout).toContain('NEXT: Step 13');
      untouched(f);
    }
    const g = fx();
    const incomplete = g.run(RELEASE, ['version', '--base', 'main', '--accept-incomplete']);
    expect([incomplete.status, incomplete.stdout.includes('--keep-current')]).toEqual([3, true]);
    untouched(g);
  });

  // Value: protects=in a session no person answers (unattended, spawned, OpenClaw, headless) a bump under bump ask waits for the owner's words before anything is written; fails_when=the bin writes VERSION on a --bump the agent took as the recommended option (gstack-evals#89 wrote 0.0.2 before anyone was asked);
  //   why_new=GST-380; seam=gstack-session-kind's classification, gstack-version-bump write; no_claim=that the words came from the owner
  test('an unattended --bump under bump ask stops with BUMP_ANSWER_REQUIRED and writes nothing until --answer', () => {
    const sessions: Record<string, string>[] = [UNATTENDED, { GSTACK_SESSION_KIND: 'spawned' }, { OPENCLAW_SESSION: '1' }, { GSTACK_HEADLESS: '1' }];
    for (const env of sessions) {
      const f = fx();
      const r = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--why', 'small'], env);
      expect([r.status, /^STOP: BUMP_ANSWER_REQUIRED/m.test(r.stdout), r.stdout.includes('--keep-current')]).toEqual([3, true, true]);
      untouched(f);
    }
    const f = fx();
    expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--answer', '--why', 'x'], UNATTENDED).status).toBe(2);
    for (const bad of [' ', 'a\nb', 'x'.repeat(201)]) expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--answer', bad], UNATTENDED).status).toBe(2);
    untouched(f);
    const ok = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--answer', 'micro is fine'], UNATTENDED);
    expect([ok.status, read(f, 'VERSION')]).toEqual([0, '1.0.0.1\n']);
    const rebump = f.run(RELEASE, ['version', '--base', 'main', '--version', '2.0.0.0'], UNATTENDED);
    expect([rebump.status, rebump.stdout.includes('BUMP_ANSWER_REQUIRED'), rebump.stdout.includes('Ask: --version 2.0.0.0 (recommended), keep 1.0.0.1'), read(f, 'VERSION')]).toEqual([3, true, true, '1.0.0.1\n']);
    expect(f.run(RELEASE, ['version', '--base', 'main', '--version', '1.0.0.0'], UNATTENDED).stdout).toContain('STOP: 1.0.0.0 is not above the base version 1.0.0.0');
    const rewritten = f.run(RELEASE, ['version', '--base', 'main', '--version', '2.0.0.0', '--answer', 'go to 2.0.0.0'], UNATTENDED);
    expect([rewritten.status, read(f, 'VERSION')]).toEqual([0, '2.0.0.0\n']);
    const both = fx().run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--version', '1.0.0.5'], UNATTENDED);
    expect([both.status, both.stdout.includes('Ask: --bump micro --version 1.0.0.5 (recommended)')]).toEqual([3, true]);
    const patch = fx({ '.gstack/ship-policy.json': '{"bump":"patch"}\n' });
    expect([patch.run(RELEASE, ['version', '--base', 'main'], UNATTENDED).status, read(patch, 'VERSION')]).toEqual([0, '1.0.1.0\n']);
  });

  // Value: protects=bump never keeps VERSION with no flag and no question, refuses a bump or a different --version, and stops on a branch that moved VERSION; fails_when=a never repo gets a write, a question, or a silently kept bump;
  //   why_new=GST-380 added bump never; seam=gstack-ship-policy show-effective, gstack-version-bump classify; no_claim=the release process's own bump
  test('bump never keeps VERSION with no flag, refuses a bump, and stops on a bumped branch', () => {
    const policy = { '.gstack/ship-policy.json': JSON.stringify({ bump: 'never', min_gstack_version: BUMP_NEVER_KEY_VERSION }) + '\n' };
    const f = fx(policy);
    const kept = f.run(RELEASE, ['version', '--base', 'main'], UNATTENDED);
    expect([kept.status, lineOf(kept.stdout, 'VERSION')]).toEqual([0, 'VERSION: 1.0.0.0 kept (policy: bump never; no write)']);
    for (const args of [['--bump', 'micro', '--answer', 'yes'], ['--version', '1.0.0.1']]) {
      const r = f.run(RELEASE, ['version', '--base', 'main', ...args]);
      expect([r.status, r.stdout.includes('STOP: policy bump never: unit PRs keep VERSION at 1.0.0.0')]).toEqual([3, true]);
    }
    untouched(f);
    const bumped = fx(policy, { VERSION: '1.0.0.1\n' });
    const moved = bumped.run(RELEASE, ['version', '--base', 'main']);
    expect([moved.status, moved.stdout.includes('STOP: VERSION moved from 1.0.0.0 to 1.0.0.1 but the policy says bump never')]).toEqual([3, true]);
    const stale = fx(policy, { VERSION: '1.0.0.1\n', 'package.json': '{"name":"fx","version":"0.9.0"}\n' });
    const drift = stale.run(RELEASE, ['version', '--base', 'main']);
    expect([drift.status, drift.stdout.includes('but the policy says bump never'), drift.stdout.includes('REPAIR:')]).toEqual([3, true, false]);
  });

  // Value: protects=a --bump beside --keep-current or --version <current> is a contradiction the bin names instead of picking one; fails_when=it silently keeps or silently bumps;
  //   why_new=GST-380 review F8 (flag precedence); seam=none; no_claim=-
  test('--bump or --version <other> with --keep-current or --version <current> stops and writes nothing', () => {
    const f = fx();
    for (const args of [['--keep-current'], ['--version', '1.0.0.0']]) {
      const r = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', ...args]);
      expect([r.status, r.stdout.includes('STOP: --bump micro moves VERSION and')]).toEqual([3, true]);
    }
    const keepAndMove = f.run(RELEASE, ['version', '--base', 'main', '--keep-current', '--version', '1.0.0.5']);
    expect([keepAndMove.status, keepAndMove.stdout.includes('STOP: --version 1.0.0.5 moves VERSION and --keep-current keeps it')]).toEqual([3, true]);
    untouched(f);
  });
});

describe('finish (Steps 15-16)', () => {
  // Value: protects=finish commits only release metadata with the trailer, then checks the reviewed-tree route, docs freshness, each lane receipt and the pregate; fails_when=it commits feature files, skips a stage, or pushes;
  //   why_new=moved from Steps 15-16; seam=gstack-wtree, gstack-docs-candidate compare, gstack-evidence, gstack-pregate; no_claim=the stage 5 report
  test('commits release metadata with the trailer and clears stages 2-4 and the pregate; feature files stop it', () => {
    const f = fx();
    const reviewed = wtree(f);
    expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']).status).toBe(0);
    const post = snapshot(f);
    f.write({ 'src/c.ts': 'export const c = 3;\n' });
    const feature = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE]);
    expect(feature.status).toBe(3);
    expect(feature.stdout).toContain('STOP: uncommitted changes outside release metadata: src/c.ts');
    fs.rmSync(path.join(f.work, 'src/c.ts'));
    const ok = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE, '--trailer', 'Co-Authored-By: Fixture Bot <bot@example.com>']);
    expect(ok.stdout).toMatch(/^COMMIT: [0-9a-f]{12} chore: bump version and changelog \(v1\.0\.0\.1\)/m);
    expect(f.git('log', '-1', '--format=%B').stdout).toContain('Co-Authored-By: Fixture Bot <bot@example.com>');
    expect(lineOf(ok.stdout, 'ROUTE')).toMatch(/behavior=0 docs=0 metadata=\d+/);
    expect(lineOf(ok.stdout, 'DOCS')).toContain('fresh');
    expect(ok.stdout).toMatch(/^(LANE: tests pass|EVIDENCE: FRESH label=tests)/m);
    expect(lineOf(ok.stdout, 'PREGATE')).not.toBe('');
    expect(ok.stdout).toContain('NEXT: Step 16 stage 5');
    expect(ok.status).toBe(0);
    expect(f.git('ls-remote', '--heads', 'origin', 'feat').stdout).toBe('');
  });

  // Value: protects=finish verifies the pregate against the base it ships to, so a record taken against another base reruns instead of passing;
  //   fails_when=finish runs gstack-pregate verify with no base and a record cleared under a stacked base passes after a retarget (GST-3493);
  //   why_new=GST-3493; seam=gstack-pregate verify --base; no_claim=the rerun's own verdict
  test('finish reruns the pregate when its record was taken against another base', () => {
    const f = fx();
    const reviewed = wtree(f);
    expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']).status).toBe(0);
    const args = ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', snapshot(f), '--lane', LANE];
    expect(f.run(RELEASE, args).status).toBe(0);
    expect(lineOf(f.run(RELEASE, args).stdout, 'PREGATE')).toBe('PREGATE: verify ok on the stamped tree');
    const out = path.join(f.work, '.gstack/tmp/pregate.json');
    const record = JSON.parse(fs.readFileSync(out, 'utf8'));
    fs.writeFileSync(out, JSON.stringify({ ...record, base: record.base.replace(/^origin\/main@/, 'origin/stack@') }));
    expect(lineOf(f.run(RELEASE, args).stdout, 'PREGATE')).toMatch(/\(rerun on the stamped tree\)$/);
  });

  // Value: protects=finish --plan resolves the brief's Plan line before any stage: require + Plan: required stops with no commit; a resolvable line prints PLAN: first; fails_when=finishPlan runs after the stages, its stop is dropped, or the line is not first; why_new=plan-record.test.ts covers the helper only; seam=none; no_claim=approved-row resolution (exempt line used)
  test('finish --plan: under GSTACK_PLAN_RECORD=require "Plan: required" stops before any stage; a resolvable line under warn prints PLAN: first', () => {
    const f = fx();
    const reviewed = wtree(f);
    expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']).status).toBe(0);
    const post = snapshot(f);
    const args = ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE];
    const head = f.git('rev-parse', 'HEAD').stdout.trim();
    const stop = f.run(RELEASE, [...args, '--plan', 'Plan: required'], { GSTACK_PLAN_RECORD: 'require' });
    expect(stop.status).toBe(3);
    expect(stop.stdout).toMatch(/^PLAN: refused .*\(PLAN_NOT_APPROVED\)/m);
    expect(stop.stdout).toMatch(/^STOP: .*\(PLAN_NOT_APPROVED\); fix: /m);
    expect(stop.stdout).not.toContain('COMMIT:');
    expect(f.git('rev-parse', 'HEAD').stdout.trim()).toBe(head);
    const ok = f.run(RELEASE, [...args, '--plan', 'exempt: bug fix'], { GSTACK_PLAN_RECORD: 'warn' });
    expect(ok.stdout.split('\n')[0]).toBe('PLAN: exempt bug fix');
    expect(ok.stdout).toMatch(/^COMMIT: /m);
    expect(ok.status).toBe(0);
    expect(finishPlanLine(f.work, f.git('branch', '--show-current').stdout.trim(), f.git('rev-parse', 'HEAD').stdout.trim())).toBe('Plan: exempt: bug fix');
  });

  // Value: protects=under changelog_fragments the branch's own fragment is release metadata: version writes nothing and names it in NEXT, finish commits it as the release commit and the route counts it as metadata, and another fragment is still a feature file; fails_when=finish stops on changelog.d/<slug>.md or routes it to re-review (/ship #3648 fix-check 4, CRITICAL);
  //   why_new=releasePaths predates changelog_fragments (#3654); seam=gstack-ship-policy show-effective, gstack-wtree; no_claim=the merge step's fold
  test('under changelog_fragments the branch fragment is release metadata and Step 12 names it', () => {
    const f = fx({ '.gstack/ship-policy.json': '{"changelog_fragments":{"dir":"changelog.d"},"min_gstack_version":"1.91.336.0"}\n', 'changelog.d/README.md': 'Fragments.\n' });
    const reviewed = wtree(f);
    const v = f.run(RELEASE, ['version', '--base', 'main']);
    expect(v.status).toBe(0);
    expect(lineOf(v.stdout, 'VERSION')).toContain('skipped (policy: changelog_fragments');
    expect(v.stdout).toContain('NEXT: Step 13: write the entry as changelog.d/feat.md');
    expect(read(f, 'VERSION')).toBe('1.0.0.0\n');
    const post = snapshot(f);
    const args = ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE];
    f.write({ 'changelog.d/other.md': 'Not this branch.\n' });
    expect(f.run(RELEASE, args).stdout).toContain('STOP: uncommitted changes outside release metadata: changelog.d/other.md');
    fs.rmSync(path.join(f.work, 'changelog.d/other.md'));
    f.write({ 'changelog.d/feat.md': 'One entry.\n' });
    const ok = f.run(RELEASE, args);
    expect(ok.stdout).toMatch(/^COMMIT: [0-9a-f]{12} chore: changelog and TODOS \(changelog\.d\/feat\.md\)/m);
    expect(lineOf(ok.stdout, 'ROUTE')).toMatch(/behavior=0 docs=0 metadata=1/);
    expect(ok.status).toBe(0);
  });

  // Value: protects=a behavior change after review inserts the re-review route, an authored doc change needs --docs-rechecked, stale docs and failing or absent lanes stop; fails_when=any of these continues to push;
  //   why_new=moved from Step 16 stages 2-4; seam=same; no_claim=the repair itself
  test('behavior after review, unrechecked docs, stale docs, a failing lane and no lanes each stop', () => {
    const f = fx();
    const reviewed = wtree(f);
    const post = snapshot(f);
    f.write({ 'src/a.ts': 'export const a = 9;\n' }); f.commit('late fix');
    const behavior = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE]);
    expect(behavior.stdout).toContain('STOP: behavior, tests or build inputs changed since review (src/a.ts): insert 5–11.5 → 12–14 → 16');
    const g = fx();
    const reviewed2 = wtree(g);
    g.write({ 'docs/guide.md': '# guide\n' }); g.commit('docs');
    const post2 = snapshot(g, 'post2');
    const docs = g.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed2, '--docs-post', post2, '--lane', LANE]);
    expect(docs.stdout).toContain('STOP: authored docs changed since review (docs/guide.md)');
    g.write({ 'README.md': '# changed after the audit\n' }); g.commit('readme');
    const stale = g.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed2, '--docs-post', post2, '--lane', LANE, '--docs-rechecked']);
    expect(lineOf(stale.stdout, 'DOCS')).toBe('DOCS: stale (README.md)');
    expect(stale.stdout).toContain('STOP: documentation inputs changed since the accepted audit');
    const h = fx();
    const reviewed3 = wtree(h);
    const post3 = snapshot(h, 'post3');
    const failing = h.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed3, '--docs-post', post3, '--lane', 'tests=exit 1']);
    expect(failing.status).toBe(3);
    expect(failing.stdout).toContain('STOP: lane tests failed or ran zero tests');
    expect(h.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed3, '--docs-post', post3]).stdout).toContain("STOP: no test lanes: require Step 5's explicit untested-scope approval");
    expect(h.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed3]).status).toBe(2);
  });

  // Value: protects=a dependency or script edit to package.json, and any lockfile edit, after review takes the re-review route; a version-only bump stays release metadata; fails_when=finish treats package.json or bun.lock as metadata whatever changed in them (/ship #3648 pass-1 security, CRITICAL);
  //   why_new=releasePaths exempted the manifests and lockfiles by name; seam=gstack-wtree, git; no_claim=the re-review itself
  test('a script or dependency edit to package.json, or a bun.lock edit, after review stops finish', () => {
    for (const [file, text] of [['package.json', '{"name":"fx","version":"1.0.0","scripts":{"test":"exit 0"}}\n'], ['bun.lock', '{"lockfileVersion":1}\n']]) {
      const f = fx();
      const reviewed = wtree(f);
      const post = snapshot(f);
      f.write({ [file]: text }); f.commit(`late ${file}`);
      const r = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE]);
      expect([r.status, r.stdout.includes(`STOP: behavior, tests or build inputs changed since review (${file})`)]).toEqual([3, true]);
    }
    const g = fx();
    const reviewed = wtree(g);
    const built = g.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', snapshot(g), '--lane', LANE, '--build', `printf '{"name":"fx","version":"1.0.0","scripts":{"postinstall":"x"}}\\n' > package.json`]);
    expect([built.status, built.stdout.includes('STOP: behavior, tests or build inputs changed since review (package.json)')]).toEqual([3, true]);
  });

  // Value: protects=finish rejects the removed --review-loop-exception flag in all CLI forms without contradictory /gstack-ship restart prose and keeps post-review behavior edits failing closed with exit 3;
  //   fails_when=--review-loop-exception bypasses finish, prints stale restart advice, or stops failing closed on post-review edits; seam=lib/ship-release.ts finishStages, gstack-wtree
  test('finish refuses --review-loop-exception without restart advice and still fails closed on post-review edits', () => {
    const f = fx();
    const reviewed = wtree(f);
    const post = snapshot(f);
    for (const extra of [['--review-loop-exception'], ['--review-loop-exception', 'grant-1'], ['--review-loop-exception=grant-1']]) {
      const refused = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE, ...extra]);
      expect(refused.status, refused.stdout + refused.stderr).toBe(3);
      expect(refused.stdout).toContain('STOP: --review-loop-exception was removed with fix-check grants');
      expect(refused.stdout).toContain("route it to the lane's Captain to rule as a note or park (docs/ship-policy.md#ruled-edits)");
      expect(refused.stdout).not.toContain('keep it and run /gstack-ship again');
      expect(refused.stdout).not.toContain('run /gstack-ship again');
    }
    f.write({ 'src/a.ts': 'export const a = 42;\n' }); f.commit('post-review behavior edit');
    const postEdit = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE]);
    expect(postEdit.status, postEdit.stdout + postEdit.stderr).toBe(3);
    expect(postEdit.stdout).toContain('STOP: behavior, tests or build inputs changed since review (src/a.ts): insert 5–11.5 → 12–14 → 16');
    const postEditWithFlag = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE, '--review-loop-exception=grant-1']);
    expect(postEditWithFlag.status, postEditWithFlag.stdout + postEditWithFlag.stderr).toBe(3);
    expect(postEditWithFlag.stdout).toContain('STOP: --review-loop-exception was removed with fix-check grants');
    expect(postEditWithFlag.stdout).not.toContain('run /gstack-ship again');
  });
});

describe('push (Step 17)', () => {
  // Value: protects=push refuses a branch other than Step 1's saved one, waits for the one-time guard offer, refuses open gate findings on a ready PR without approval, then pushes once and reports already_pushed after; fails_when=it pushes past an unanswered offer or a ready PR with open gate findings, or pushes twice;
  //   why_new=moved from Step 17's idempotency block; seam=gstack-config, gh, git ls-remote, gstack-pregate sealed; no_claim=the guard block's hook install
  test('an unanswered guard offer stops; open gate findings on a ready PR stop; then it pushes once', () => {
    const f = fx();
    expect(f.run(RELEASE, ['push']).status).toBe(2);
    const moved = f.run(RELEASE, ['push', '--branch', 'other']);
    expect(moved.status).toBe(3);
    expect(moved.stdout).toContain('STOP: HEAD is on feat, not the branch Step 1 saved (other)');
    const unanswered = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(unanswered.status).toBe(3);
    expect(unanswered.stdout).toContain("STOP: Step 17's one-time pre-push guard offer is unanswered");
    fs.mkdirSync(f.state, { recursive: true });
    fs.writeFileSync(path.join(f.state, '.redact-prepush-prompted'), '');
    f.gh('echo 12');
    const gate = f.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '2']);
    expect(gate.status).toBe(3);
    expect(gate.stdout).toContain('STOP: 2 open gate finding(s) and ready PR #12');
    const pushed = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(pushed.status).toBe(0);
    expect(lineOf(pushed.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=feat head=[0-9a-f]{40}$/);
    expect(lineOf(f.run(RELEASE, ['push', '--branch', 'feat']).stdout, 'PUSH')).toMatch(/^PUSH: already_pushed remote=origin ref=feat head=[0-9a-f]{40}$/);
  });

  // Value: protects=unattended sessions fail closed on gstack-ship-release push across all three pre-push hook states (disabled unprompted, disabled prompted, enabled) with unchanged bare origin; fails_when=an unattended push reaches origin or defers the interactive pre-push offer;
  //   why_new=reconciles gstack-ship-release push with UNATTENDED_SHIP no-push contract; seam=git ls-remote against isolated bare origin; no_claim=hosted GitHub remotes
  test('unattended, push refuses across all three pre-push hook configurations with unchanged bare origin', () => {
    for (const cfg of ['disabled-unprompted', 'disabled-prompted', 'enabled'] as const) {
      const f = fx();
      if (cfg === 'disabled-prompted') f.markPrompted();
      if (cfg === 'enabled') { fs.mkdirSync(f.state, { recursive: true }); fs.writeFileSync(path.join(f.state, 'config.yaml'), 'redact_prepush_hook: true\n'); }
      const before = f.git('ls-remote', '--heads', f.origin).stdout.trim();
      const r = f.run(RELEASE, ['push', '--branch', 'feat'], { GSTACK_SESSION_KIND: 'unattended' });
      expect(r.status, `${cfg}: ${r.stdout}${r.stderr}`).toBe(3);
      expect(r.stdout).toContain('STOP: UNATTENDED_SHIP: no push, no new PR');
      expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
      expect(f.git('ls-remote', '--heads', f.origin).stdout.trim()).toBe(before);
      expect(fs.existsSync(path.join(f.work, '.git', 'hooks', 'pre-push'))).toBe(false);
    }
  });

  // Value: protects=a rejected push stops with the merge-and-reverify route and never force-pushes; fails_when=the bin retries with force or reports success;
  //   why_new=moved from Step 17's failure rules; seam=git push; no_claim=the merge
  test('a non-fast-forward push stops with the merge route', () => {
    const f = fx();
    fs.mkdirSync(f.state, { recursive: true });
    fs.writeFileSync(path.join(f.state, '.redact-prepush-prompted'), '');
    expect(f.run(RELEASE, ['push', '--branch', 'feat']).status).toBe(0);
    f.git('reset', '-q', '--hard', 'HEAD~1');
    f.write({ 'src/z.ts': 'export const z = 1;\n' }); f.commit('diverge');
    const r = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('STOP: non-fast-forward');
    expect(r.stdout).toContain('never force-push');
  });

  // Value: protects=a push the remote refuses (GitHub's GH007 email privacy block, a protected branch) stops with the remote's own reason and what to change, never the fetch-and-merge route, and keeps PUSH_REJECTED;
  //   fails_when=any output holding "rejected" is read as a non-fast-forward and sends the user into a merge and a rerun of Steps 5-16 (#4738); seam=git push against a bare origin whose pre-receive hook declines; no_claim=GitHub's exact wording beyond the GH007 code
  test('a remote refusal stops with its reason, and GH007 says to use the no-reply email, not to merge (#4738)', () => {
    const f = fx();
    f.markPrompted();
    const hook = path.join(f.origin, 'hooks', 'pre-receive');
    const decline = (lines: string[]) => fs.writeFileSync(hook, `#!/bin/sh\n${lines.map(l => `echo '${l}' >&2`).join('\n')}\nexit 1\n`, { mode: 0o755 });
    decline(['error: GH007: Your push would publish a private email address.', 'You can make your email public or disable this protection by visiting:', 'https://github.com/settings/emails']);
    const gh007 = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(gh007.status, gh007.stdout + gh007.stderr).toBe(3);
    expect(gh007.stdout).toContain('GH007');
    expect(gh007.stdout).toContain('user.email');
    expect(gh007.stdout).toContain('noreply');
    expect(gh007.stdout).not.toContain('non-fast-forward');
    expect(gh007.stdout).not.toContain('merge the remote');
    expect(lineOf(gh007.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REJECTED');
    f.git('branch', '-m', 'fix-non-fast-forward-GH007');
    decline(['Trace: 0123abcd', 'error: GH006: Protected branch update failed for refs/heads/fix-non-fast-forward-GH007.']);
    const protectedBranch = f.run(RELEASE, ['push', '--branch', 'fix-non-fast-forward-GH007']);
    expect(protectedBranch.status).toBe(3);
    expect(protectedBranch.stdout).toContain('the remote refused the push (GH006: Protected branch update failed');
    expect(protectedBranch.stdout).not.toContain('merge the remote');
    expect(protectedBranch.stdout).not.toContain('noreply');
    expect(lineOf(protectedBranch.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REJECTED');
    const token = `ghp_${'a'.repeat(36)}`;
    decline([`error: GH013: Push cannot contain secrets: ${token}`]);
    const secret = f.run(RELEASE, ['push', '--branch', 'fix-non-fast-forward-GH007']);
    expect(secret.stdout).toContain('the remote refused the push (GH013: Push cannot contain secrets');
    expect(secret.stdout).not.toContain(token);
    decline(['nope']);
    const plain = f.run(RELEASE, ['push', '--branch', 'fix-non-fast-forward-GH007']);
    expect(plain.stdout).toContain('the remote refused the push (pre-receive hook declined)');
    expect(lineOf(plain.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REJECTED');
    expect(f.git('ls-remote', '--heads', 'origin').stdout.trim()).not.toContain('fix-non-fast-forward');
  });

  // Value: protects=a never-pushed branch whose name breaks the repo's plain-words policy warns and still pushes, and a plain name pushes with no warning; fails_when=wording stops the push or the warning is lost;
  //   why_new=plain public record (docs/ship-policy.md#plain-titles); seam=.gstack/plain-titles.json, git ls-remote; no_claim=branches already on origin
  test('a never-pushed branch name with a tracker code or coined term in its front warns and pushes; a plain name pushes without one', () => {
    const f = fx();
    f.markPrompted();
    f.write({ '.gstack/plain-titles.json': JSON.stringify({ codes: ['\\bGST-\\d+\\b'], terms: ['pregate'], allow: [], since: '2026-11-08', exempt_branch_prefixes: ['release/'] }) });
    f.commit('policy');
    f.git('branch', '-m', 'gst-1825-pregate-fix');
    const r = f.run(RELEASE, ['push', '--branch', 'gst-1825-pregate-fix']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lineOf(r.stdout, 'BRANCH')).toContain('BRANCH: warning "gst-1825", "pregate" not plain words');
    expect(lineOf(r.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=gst-1825-pregate-fix head=[0-9a-f]{40}$/);
    f.git('branch', '-m', 'faster-checks-gst-1825');
    const ok = f.run(RELEASE, ['push', '--branch', 'faster-checks-gst-1825']);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(ok.stdout).not.toContain('BRANCH: warning');
    expect(lineOf(ok.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=faster-checks-gst-1825 head=[0-9a-f]{40}$/);
  });

  // Value: protects=a credential in a branch name never reaches origin or the terminal, whether or not the wording policy flags the name; fails_when=the name is pushed or its value is printed, or an issue list that looks like a phone number stops the push;
  //   why_new=a pushed ref is public and no other scan reads its name; seam=git push against the fixture's bare origin; no_claim=a plain git push outside gstack
  test('a branch name holding a token is refused, beside flagged wording and alone, without printing it', () => {
    const f = fx();
    f.markPrompted();
    f.write({ '.gstack/plain-titles.json': JSON.stringify({ codes: [], terms: ['pregate'], allow: [], since: '2026-11-08', exempt_branch_prefixes: ['release/'] }) });
    f.commit('policy');
    const aws = 'AKIA' + '1234567890ABCDEF';
    const gh = 'ghp_' + 'a1B2c3D4e5'.repeat(4).slice(0, 36);
    const google = 'AIza' + 'Sy1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'.slice(0, 35);
    const jwt = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiI0MiJ9', 'dBjftJeZ4CVPmB92K27u'].join('.');
    for (const [name, value, rule] of [[`fix/pregate-${aws}`, aws, 'aws.access_key'], [`pregate_${aws}_fix`, aws, 'aws.access_key'], [`fix/faster-${gh}`, gh, 'github.pat'], [`fix/maps-${google}`, google, 'google.api_key'], [`pregate-${jwt}`, jwt, 'jwt']] as const) {
      f.git('branch', '-m', name);
      for (const saved of [name, 'another-branch']) {
        const r = f.run(RELEASE, ['push', '--branch', saved]);
        expect(r.status, r.stdout.replaceAll(value, '<token>')).toBe(3);
        expect(r.stdout.includes(value) || r.stderr.includes(value)).toBe(false);
        expect(r.stdout).toContain(`the branch name holds a secret (${rule})`);
        expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
      }
      expect(f.git('ls-remote', '--heads', 'origin').stdout.includes(value)).toBe(false);
    }
    f.git('branch', '-m', 'rebuild-5272-5273-5274');
    const listed = f.run(RELEASE, ['push', '--branch', 'rebuild-5272-5273-5274']);
    expect(listed.status, listed.stdout + listed.stderr).toBe(0);
    expect(lineOf(listed.stdout, 'BRANCH')).toContain('may hold private data (pii.phone.e164)');
  });

  // Value: protects=a credential in a commit subject or body never reaches origin or the terminal, and the refusal names the commit and how to reword it; fails_when=the commit is pushed, its value is printed, or a tool's own trailer stops or warns on a normal push;
  //   why_new=no diff scan reads commit messages; seam=git push against the fixture's bare origin; no_claim=annotated tag messages
  test('a commit message holding a secret is refused until reworded; trailers push quietly and a phone-like number warns', () => {
    const f = fx();
    f.markPrompted();
    const aws = 'AKIA' + '1234567890ABCDEF';
    const google = 'AIza' + 'Sy1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'.slice(0, 35);
    const branch = f.git('branch', '--show-current').stdout.trim();
    const start = f.git('rev-parse', 'HEAD').stdout.trim();
    const add = (file: string, message: string) => { f.write({ [file]: 'x\n' }); f.commit(message); return f.git('rev-parse', 'HEAD').stdout.trim(); };
    const refused = (value: string, where: string, how: string) => {
      const r = f.run(RELEASE, ['push', '--branch', branch]);
      expect(r.status, r.stdout.replaceAll(value, '<secret>')).toBe(3);
      expect(r.stdout.includes(value) || r.stderr.includes(value)).toBe(false);
      expect(r.stdout).toContain(`a commit message holds a secret, and a pushed message is public: ${where}; ${how}`);
      expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
      expect(f.git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).stdout).toBe('');
    };
    const subject = add('one.txt', `Use ${aws} for uploads`);
    refused(aws, `${subject.slice(0, 12)} line 1 (aws.access_key)`, 'reword it with git commit --amend');
    add('two.txt', 'A plain later commit');
    refused(aws, `${subject.slice(0, 12)} line 1 (aws.access_key)`, `reword it with git rebase -i --rebase-merges ${subject.slice(0, 12)}^`);
    f.git('reset', '-q', '--hard', start);
    const body = add('three.txt', `Load the map\n\nThe key is ${google}`);
    refused(google, `${body.slice(0, 12)} line 3 (google.api_key)`, 'reword it with git commit --amend');
    f.git('reset', '-q', '--hard', start);
    add('four.txt', ['Fix the upload', '', 'Review-Finding: bin/gstack-capy-session:208:cross-cutting', 'Claude-Session: https://claude.ai/code/session_01Wb6Wntntmwau19fSuSbuaL', 'Co-authored-by: Jane Roe <jane.roe@' + 'acmewidgets.io>'].join('\n'));
    const quiet = f.run(RELEASE, ['push', '--branch', branch]);
    expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
    expect(quiet.stdout).not.toContain('COMMITS:');
    expect(f.git('rev-parse', '--abbrev-ref', '@{upstream}').stdout.trim()).toBe(`origin/${branch}`);
    const numbered = add('five.txt', 'Rebuild 5272-5273-5274');
    const warned = f.run(RELEASE, ['push', '--branch', branch]);
    expect(warned.status, warned.stdout + warned.stderr).toBe(0);
    expect(lineOf(warned.stdout, 'COMMITS')).toContain(`may hold private data, and a pushed message is public: ${numbered.slice(0, 12)} line 1 (pii.phone.e164)`);
  });

  // Value: protects=the push sends exactly the commit whose message was scanned; fails_when=git is given the branch name, so a commit or amend made meanwhile goes out unread;
  //   why_new=the scan and the push are separate git calls; seam=a commit made by a git shim during ls-remote; no_claim=a tree change before the guards run
  test.skipIf(process.platform === 'win32')('a commit made while the messages are scanned is not pushed', () => {
    const f = fx();
    f.markPrompted();
    const scanned = f.git('rev-parse', 'HEAD').stdout.trim();
    const real = Bun.which('git')!;
    fs.writeFileSync(path.join(f.stubDir, 'git'), `#!/bin/sh\ncase "$*" in *"ls-remote --heads --tags"*) "${real}" commit -q --allow-empty -m "Slipped in" ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const r = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(f.git('log', '-1', '--format=%s').stdout.trim()).toBe('Slipped in');
    expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout.split(/\s/)[0]).toBe(scanned);
    expect(lineOf(r.stdout, 'PUSH')).toBe(`PUSH: pushed remote=origin ref=feat head=${scanned}`);
  });

  // Value: protects=a push never deletes the branch it was asked to push; fails_when=an unreadable HEAD leaves the hash empty, which git reads as a request to delete;
  //   why_new=the push names a hash, and ":refs/heads/x" means delete; seam=a git shim whose rev-parse fails after the guards; no_claim=other corrupt repositories
  test.skipIf(process.platform === 'win32')('an unreadable HEAD refuses the push and the remote branch survives', () => {
    const f = fx();
    f.markPrompted();
    f.git('push', '-q', 'origin', 'feat');
    const before = f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout;
    f.write({ 'more.txt': 'x\n' });
    f.commit('More');
    const real = Bun.which('git')!;
    fs.writeFileSync(path.join(f.stubDir, 'git'), `#!/bin/sh\ncase "$*" in "rev-parse HEAD"|"rev-parse --verify HEAD^{commit}") exit 128 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const r = f.run(RELEASE, ['push', '--branch', 'feat']);
    fs.rmSync(path.join(f.stubDir, 'git'));
    expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout).toBe(before);
    expect(r.status, r.stdout + r.stderr).toBe(3);
    expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
    expect(r.stdout).toContain('git could not name the commit at HEAD');
  });
});

describe('push: one stable PUSH line outside tools can match (GST-3053)', () => {
  // Value: protects=every push run ends with exactly one PUSH: line, pushed or already_pushed with remote, branch and full head, or failed with a registered reason code, so a probe or report can tell that /ship pushed without seeing a git push call;
  //   fails_when=a push prints no line, two lines, a short sha, or a reason code with no troubleshooting row; why_new=harness-evals#487 graded 48 real /ship pushes as no push; seam=git push and ls-remote against the fixture's bare origin; no_claim=hosted remotes
  const pushLines = (out: string) => out.split('\n').filter(l => l.startsWith('PUSH: '));
  const last = (out: string) => out.trimEnd().split('\n').pop();
  const remoteHead = (f: ShipFx) => f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout.split(/\s/)[0];
  const failed = (out: string, code: string) => {
    expect(Object.keys(RESULT_CODES)).toContain(code);
    expect(pushLines(out)).toEqual([`PUSH: failed reason=${code}`]);
    expect(last(out)).toBe(`PUSH: failed reason=${code}`);
  };

  test('a push ends with PUSH: pushed naming the remote, the branch and the full head', () => {
    const f = fx(); f.markPrompted();
    const head = f.git('rev-parse', 'HEAD').stdout.trim();
    const r = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(pushLines(r.stdout)).toEqual([`PUSH: pushed remote=origin ref=feat head=${head}`]);
    expect(last(r.stdout)).toBe(`PUSH: pushed remote=origin ref=feat head=${head}`);
    expect(remoteHead(f)).toBe(head);
  });

  test('a rerun at the pushed head ends with PUSH: already_pushed and pushes nothing new', () => {
    const f = fx(); f.markPrompted();
    const head = f.git('rev-parse', 'HEAD').stdout.trim();
    expect(f.run(RELEASE, ['push', '--branch', 'feat']).status).toBe(0);
    const again = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(pushLines(again.stdout)).toEqual([`PUSH: already_pushed remote=origin ref=feat head=${head}`]);
    expect(last(again.stdout)).toBe(`PUSH: already_pushed remote=origin ref=feat head=${head}`);
    expect(remoteHead(f)).toBe(head);
  });

  test('a refused, rejected or failed push ends with PUSH: failed and its reason code, with the exit status unchanged', () => {
    const f = fx(); f.markPrompted();
    const usage = f.run(RELEASE, ['push']);
    expect(usage.status).toBe(2);
    failed(usage.stderr, 'PUSH_REFUSED');
    const moved = f.run(RELEASE, ['push', '--branch', 'other']);
    expect(moved.status).toBe(3);
    failed(moved.stdout, 'PUSH_REFUSED');
    expect(remoteHead(f)).toBe('');
    fs.writeFileSync(path.join(f.work, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const hooked = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(hooked.status).toBe(3);
    expect(hooked.stdout).toContain('STOP: push failed');
    failed(hooked.stdout, 'PUSH_GIT_FAILED');
    expect(remoteHead(f)).toBe('');
    fs.rmSync(path.join(f.work, '.git', 'hooks', 'pre-push'));
    expect(f.run(RELEASE, ['push', '--branch', 'feat']).status).toBe(0);
    f.git('reset', '-q', '--hard', 'HEAD~1');
    f.write({ 'src/z.ts': 'export const z = 1;\n' }); f.commit('diverge');
    const rejected = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(rejected.status).toBe(3);
    expect(rejected.stdout).toContain('STOP: non-fast-forward');
    failed(rejected.stdout, 'PUSH_REJECTED');
  });
});

describe('gstack-ship-release push: branch names', () => {
  // Value: protects=push's open-PR lookup passes the branch to gh as one argv item; fails_when=a branch named with $(...) runs a command before the push guards;
  //   why_new=GSTA-167 /ship review of #3633 (security, CRITICAL); seam=gh; no_claim=gh's own handling of the name
  test('a branch name with shell syntax is never executed by the gate lookup', () => {
    const f = fx();
    const name = 'x$(touch${IFS}PWNED)';
    expect(f.git('checkout', '-qb', name).status).toBe(0);
    fs.mkdirSync(f.state, { recursive: true });
    fs.writeFileSync(path.join(f.state, '.redact-prepush-prompted'), '');
    f.gh('echo 12');
    f.run(RELEASE, ['push', '--branch', name, '--gate-open', '1']);
    expect(fs.existsSync(path.join(f.work, 'PWNED'))).toBe(false);
  });
});

describe('GST-1031: a non-behavioral harness re-pin after review is release metadata', () => {
  // Value: protects=a scripts/harness-pins/<path>.json edit after review that only records changed harness files as non-behavioral at the same
  //   version routes as metadata, so a clean round 2 is not sent back through 5-11.5, while a version bump, a pattern change or an entry
  //   without its reason stays behavior; fails_when=the re-pin stops finish, or a bump or bare re-pin routes as metadata;
  //   why_new=GSTA-150 GST-1027 (icm_01M6ERWWBZ3VWXZY07F2W5ZSFB); seam=route; no_claim=that the recorded reason is true
  const PIN = 'scripts/harness-pins/test/helpers/x.ts.json';
  const pin = (version: number, entry: Record<string, unknown>, patterns = ['test/helpers/x.ts']) => ({
    'scripts/harness-version.json': JSON.stringify({ version, patterns }) + '\n',
    [PIN]: JSON.stringify(entry) + '\n',
  });
  const finish = (after: Record<string, string>) => {
    const f = fx();
    f.write(pin(6, { blob: 'a'.repeat(40), since: 6 })); f.commit('pin');
    const reviewed = wtree(f);
    const post = snapshot(f);
    f.write(after); f.commit('re-pin');
    return f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE]).stdout;
  };
  test('a non-behavioral re-pin is metadata; a bump, a pattern change or an entry without its reason is behavior', () => {
    const repin = finish(pin(6, { blob: 'b'.repeat(40), since: 6, nonBehavioral: 'comment-only edit: no verdict can change' }));
    expect(lineOf(repin, 'ROUTE')).toMatch(/behavior=0 docs=0 metadata=1/);
    expect(repin).not.toContain('STOP: behavior');
    expect(finish(pin(7, { blob: 'b'.repeat(40), since: 7 }))).toContain(`STOP: behavior, tests or build inputs changed since review (${PIN},scripts/harness-version.json)`);
    expect(finish(pin(6, { blob: 'b'.repeat(40), since: 6 }))).toContain(`STOP: behavior, tests or build inputs changed since review (${PIN})`);
    expect(finish(pin(6, { blob: 'b'.repeat(40), since: 6, nonBehavioral: 'comment-only edit: no verdict can change' }, ['test/helpers/**']))).toContain(`STOP: behavior, tests or build inputs changed since review (${PIN},scripts/harness-version.json)`);
  });
  test('the manifest regaining a files table is behavior', () => {
    const f = { 'scripts/harness-version.json': JSON.stringify({ version: 6, patterns: ['test/helpers/x.ts'], files: {} }) + '\n' };
    expect(finish(f)).toContain('STOP: behavior, tests or build inputs changed since review (scripts/harness-version.json)');
  });
});

describe('GSTA-167 part 4a: the post-review route stays path-only', () => {
  // Value: protects=F1/F2, a data file edited after review sends the ship back through review even when no code names it,
  //   because the route never applies the data rule; fails_when=a JSON edit after review takes the docs-rechecked route; seam=classifyPath
  test('a JSON edited after review is a behavior change, not docs', () => {
    const f = fx();
    const reviewed = wtree(f);
    const post = snapshot(f);
    f.write({ 'wiki/post/data.json': '{"a": 1}\n' }); f.commit('late data');
    const r = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', LANE]);
    expect(r.stdout).toContain('STOP: behavior, tests or build inputs changed since review (wiki/post/data.json)');
  });
});

describe('push: the pre-push housekeeping guards (GST-1138)', () => {
  // Value: protects=push runs gstack-pregate --stage guards before every push and stops on a failing guard with its fix, pushing nothing;
  //   a pass recorded at HEAD's exact tree is reused instead of rerun; fails_when=a housekeeping red reaches CI, a failed guard still pushes,
  //   or a guard reruns on a tree it already passed; why_new=gbrain 64 of 93 red heads were housekeeping (FOUN-64), #3908's context-budget red;
  //   seam=gstack-pregate --stage guards; no_claim=CI's own verdict
  const policy = (command: string) => JSON.stringify({ guards: [{ id: 'housekeeping', when: ['src/**'], command, fix: 'regenerate the golden' }] }) + '\n';
  const ready = (f: ShipFx) => { fs.mkdirSync(f.state, { recursive: true }); fs.writeFileSync(path.join(f.state, '.redact-prepush-prompted'), ''); };
  const pushedHead = (f: ShipFx) => f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout.trim();

  test('a failing guard stops the push with its fix and nothing is pushed', () => {
    const f = fx({ '.gstack/pregate.json': policy('echo golden is stale; exit 4') });
    ready(f);
    const r = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(r.status).toBe(3);
    expect(lineOf(r.stdout, 'GUARDS')).toMatch(/^GUARDS: fail .*housekeeping/);
    expect(r.stdout).toContain('STOP: the pre-push guards did not pass');
    expect(r.stdout).toContain('regenerate the golden');
    expect(pushedHead(f)).toBe('');
  });

  test('a passing guard pushes; the next push at the same tree reuses the pass instead of rerunning it', () => {
    const f = fx({ '.gstack/pregate.json': policy('echo ran >> ../guard-runs') });
    ready(f);
    const first = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(lineOf(first.stdout, 'GUARDS')).toMatch(/^GUARDS: pass .*1 guard\(s\) passed: housekeeping/);
    expect(lineOf(first.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
    const again = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(lineOf(again.stdout, 'GUARDS')).toMatch(/^GUARDS: pass \(reused from pregate-guards\.json at tree [0-9a-f]{12}: /);
    expect(fs.readFileSync(path.join(f.root, 'guard-runs'), 'utf8')).toBe('ran\n');
    f.write({ 'src/c.ts': 'export const c = 3;\n' }); f.commit('more');
    expect(lineOf(f.run(RELEASE, ['push', '--branch', 'feat']).stdout, 'GUARDS')).not.toContain('reused');
    expect(fs.readFileSync(path.join(f.root, 'guard-runs'), 'utf8')).toBe('ran\nran\n');
  });

  test('an uncommitted or untracked file the guards saw stops the push: the verdict must describe the pushed tree', () => {
    const f = fx({ '.gstack/pregate.json': policy('test -f src/needed.ts') });
    ready(f);
    f.write({ 'src/needed.ts': 'export const n = 1;\n' });
    const r = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(r.status).toBe(3);
    expect(lineOf(r.stdout, 'GUARDS')).toContain('not certified');
    expect(r.stdout).toContain('STOP: the working tree differs from HEAD');
    expect(pushedHead(f)).toBe('');
  });

  test('a base that exists on origin but is not fetched, a mistyped --base, a dangling origin/HEAD and an unreadable policy stop the push', () => {
    const f = fx({ '.gstack/pregate.json': policy('exit 4') });
    ready(f);
    f.git('update-ref', '-d', 'refs/remotes/origin/main');
    const unfetched = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(unfetched.status).toBe(3);
    expect(lineOf(unfetched.stdout, 'GUARDS')).toMatch(/^GUARDS: refused POLICY_SOURCE_UNAVAILABLE/);
    expect(unfetched.stdout).toContain('STOP: the pre-push guards could not run');
    f.git('fetch', '-q', 'origin', 'main:refs/remotes/origin/main');
    const typo = f.run(RELEASE, ['push', '--branch', 'feat', '--base', 'mian']);
    expect(typo.status).toBe(3);
    expect(lineOf(typo.stdout, 'GUARDS')).toMatch(/^GUARDS: refused /);
    f.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/retired-default');
    const dangling = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(dangling.status).toBe(3);
    expect(lineOf(dangling.stdout, 'GUARDS')).toMatch(/^GUARDS: refused /);
    expect(pushedHead(f)).toBe('');
    const broken = fx({ '.gstack/pregate.json': '{not json\n' });
    ready(broken);
    const refused = broken.run(RELEASE, ['push', '--branch', 'feat']);
    expect(refused.status).toBe(3);
    expect(lineOf(refused.stdout, 'GUARDS')).toMatch(/^GUARDS: refused /);
  });

  test("finish's preflight record is reused only at HEAD's tree with passing regen and guards rows", () => {
    const f = fx({ '.gstack/pregate.json': policy('echo ran >> ../guard-runs') });
    ready(f);
    const tree = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    const record = (at: string, guards: string) => JSON.stringify({ tree: at, checks: [{ id: 'regen', status: 'pass' }, { id: 'guards', status: guards }] });
    const finishRecord = path.join(f.work, '.git', 'gstack', 'pregate-finish-preflight.json');
    fs.mkdirSync(path.dirname(finishRecord), { recursive: true });
    const runs = () => (fs.existsSync(path.join(f.root, 'guard-runs')) ? fs.readFileSync(path.join(f.root, 'guard-runs'), 'utf8') : '');
    for (const [at, guards] of [[tree, 'fail'], ['0'.repeat(40), 'pass']]) {
      fs.rmSync(path.join(f.work, '.git', 'gstack', 'pregate-guards.json'), { force: true });
      fs.writeFileSync(finishRecord, record(at, guards));
      fs.rmSync(path.join(f.root, 'guard-runs'), { force: true });
      expect(lineOf(f.run(RELEASE, ['push', '--branch', 'feat']).stdout, 'GUARDS')).not.toContain('reused');
      expect(runs()).toBe('ran\n');
      f.git('push', '-q', 'origin', '--delete', 'feat');
    }
    fs.rmSync(path.join(f.work, '.git', 'gstack', 'pregate-guards.json'), { force: true });
    fs.writeFileSync(finishRecord, record(tree, 'pass'));
    fs.rmSync(path.join(f.root, 'guard-runs'), { force: true });
    const reused = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(lineOf(reused.stdout, 'GUARDS')).toMatch(/^GUARDS: pass \(reused from pregate-finish-preflight\.json at tree /);
    expect(runs()).toBe('');
    expect(lineOf(reused.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
  });
});

describe('gstack-ship-release: GitLab host routing and strict glab contract', () => {
  const readyPrompted = (f: ShipFx) => {
    fs.mkdirSync(f.state, { recursive: true });
    fs.writeFileSync(path.join(f.state, '.redact-prepush-prompted'), '');
  };

  // Value: protects=push --gate-open routes GitLab origins to strict `glab mr list --source-branch <branch> --output json` (0 gh calls), allows draft/work_in_progress MRs, stops on ready MRs unless --gate-open-approved, fails closed on glab errors/malformed JSON/missing iid, and never executes shell metacharacters in branch names;
  //   fails_when=GitLab push calls gh, passes GitHub-only flags (--state/--head/--json) to glab, allows a ready MR through without approval, or treats invalid JSON as no open MR;
  //   seam=lib/ship-release.ts pushOnce, lib/ship-bin-common.ts openReadyReviewNumber, lib/git-host.ts
  test('push --gate-open on GitLab allows draft/WIP MRs, stops on ready MRs, fails closed on bad output, and makes zero gh calls', () => {
    const fDraft = fx();
    readyPrompted(fDraft);
    fDraft.setOriginUrl('https://gitlab.com/acme/sub/app.git');
    const draftShim = createGlabShim(fDraft.stubDir, {
      mrs: [{ iid: 7, title: 'Draft: wip', draft: true, source_branch: 'feat', state: 'opened' }],
    });
    const draftRes = fDraft.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '2']);
    expect(draftRes.status, draftRes.stdout + draftRes.stderr).toBe(0);
    expect(lineOf(draftRes.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=feat head=/);
    expect(draftShim.ghCalls()).toEqual([]);
    expect(draftShim.glabCalls()).toEqual([['mr', 'list', '--source-branch', 'feat', '--per-page', '100', '--output', 'json']]);

    // The lookup lists origin's merge requests only, so a push to another remote stops until the user approves
    fDraft.git('remote', 'add', 'fork', path.join(fDraft.root, 'nowhere'));
    fDraft.git('config', 'branch.feat.pushRemote', 'fork');
    const elsewhere = fDraft.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '2']);
    expect(elsewhere.stdout).toContain('covers only branches pushed to origin, not fork');
    expect(lineOf(elsewhere.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');

    // Legacy GitLab work_in_progress: true is also treated as draft
    const fWip = fx();
    readyPrompted(fWip);
    fWip.setOriginUrl('https://gitlab.com/acme/sub/app.git');
    const wipShim = createGlabShim(fWip.stubDir, {
      mrs: [{ iid: 8, title: 'WIP: old gitlab', work_in_progress: true, source_branch: 'feat', state: 'opened' }],
    });
    const wipRes = fWip.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(wipRes.status, wipRes.stdout + wipRes.stderr).toBe(0);
    expect(wipShim.ghCalls()).toEqual([]);

    // Ready MR stops without --gate-open-approved, proceeds with --gate-open-approved
    const fReady = fx();
    readyPrompted(fReady);
    fReady.setOriginUrl('https://gitlab.com/acme/sub/app.git');
    const readyShim = createGlabShim(fReady.stubDir, {
      mrs: [
        { iid: 7, title: 'Draft: other', draft: true, source_branch: 'feat', state: 'opened' },
        { iid: 14, title: 'Ready MR', draft: false, source_branch: 'feat', state: 'opened' },
      ],
    });
    const blocked = fReady.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '2']);
    expect(blocked.status).toBe(3);
    expect(blocked.stdout).toContain('STOP: 2 open gate finding(s) and ready MR !14');
    expect(lineOf(blocked.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
    const approved = fReady.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '2', '--gate-open-approved']);
    expect(approved.status, approved.stdout + approved.stderr).toBe(0);
    expect(readyShim.ghCalls()).toEqual([]);
    expect(readyShim.glabCalls()).toEqual([
      ['mr', 'list', '--source-branch', 'feat', '--per-page', '100', '--output', 'json'],
      ['mr', 'list', '--source-branch', 'feat', '--per-page', '100', '--output', 'json'],
    ]);

    // Userless SCP remote (SSH-config alias like gitlab.com:acme/sub/app.git) is recognized as hosted GitLab
    const fScp = fx();
    readyPrompted(fScp);
    fScp.setOriginUrl('gitlab.com:acme/sub/app.git');
    const scpShim = createGlabShim(fScp.stubDir, {
      mrs: [{ iid: 19, title: 'SCP Ready MR', draft: false, source_branch: 'feat', state: 'opened' }],
    });
    const scpRes = fScp.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(scpRes.status).toBe(3);
    expect(scpRes.stdout).toContain('STOP: 1 open gate finding(s) and ready MR !19');
    expect(scpShim.ghCalls()).toEqual([]);

    // Third-party fork MR with same branch name is ignored when origin project id matches only the main project
    const fFork = fx();
    readyPrompted(fFork);
    fFork.setOriginUrl('https://gitlab.com/acme/sub/app.git');
    const forkMrShim = createGlabShim(fFork.stubDir, {
      repo: { id: 100, path_with_namespace: 'acme/sub/app', web_url: 'https://gitlab.com/acme/sub/app' },
      mrs: [{ iid: 55, title: 'Unrelated fork MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: 999, target_project_id: 100 }],
    });
    const forkMrRes = fFork.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(forkMrRes.status, forkMrRes.stdout + forkMrRes.stderr).toBe(0);
    expect(forkMrShim.ghCalls()).toEqual([]);

    // Fork checkout ignores upstream's own MR (source_project_id === target_project_id === 100) and deleted-fork MR (source_project_id: null)
    const fUpstreamOwn = fx();
    readyPrompted(fUpstreamOwn);
    fUpstreamOwn.setOriginUrl('https://gitlab.com/me/app.git');
    const upstreamOwnShim = createGlabShim(fUpstreamOwn.stubDir, {
      repo: { id: 100, path_with_namespace: 'acme/app', web_url: 'https://gitlab.com/acme/app' },
      reposByTarget: {
        'https://gitlab.com/me/app': { id: 200, path_with_namespace: 'me/app', web_url: 'https://gitlab.com/me/app' },
      },
      mrs: [
        { iid: 88, title: 'Upstream own MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: 100, target_project_id: 100 },
        { iid: 89, title: 'Deleted fork MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: null, target_project_id: 100 },
      ],
    });
    const upstreamOwnRes = fUpstreamOwn.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1'], { GITLAB_REPO: 'acme/app' });
    expect(upstreamOwnRes.status, upstreamOwnRes.stdout + upstreamOwnRes.stderr).toBe(0);
    expect(upstreamOwnShim.ghCalls()).toEqual([]);
    expect(upstreamOwnShim.glabCalls()).toContainEqual(['repo', 'view', 'https://gitlab.com/me/app', '--output', 'json']);

    // SSH fork checkout (git@gitlab.com:me/app.git) passes an explicit origin target to glab repo view (not defaulting to upstream) and stops on fork's own MR
    const fSshFork = fx();
    readyPrompted(fSshFork);
    fSshFork.setOriginUrl('git@gitlab.com:me/app.git');
    const sshForkShim = createGlabShim(fSshFork.stubDir, {
      repo: { id: 100, path_with_namespace: 'acme/app', web_url: 'https://gitlab.com/acme/app' },
      reposByTarget: {
        'https://gitlab.com/me/app': { id: 200, path_with_namespace: 'me/app', web_url: 'https://gitlab.com/me/app' },
      },
      mrs: [
        { iid: 88, title: 'Upstream own MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: 100, target_project_id: 100 },
        { iid: 77, title: 'Fork-to-upstream MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: 200, target_project_id: 100 },
      ],
    });
    const sshForkRes = fSshFork.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1'], { GITLAB_REPO: 'acme/app' });
    expect(sshForkRes.status).toBe(3);
    expect(sshForkRes.stdout).toContain('STOP: 1 open gate finding(s) and ready MR !77');
    expect(sshForkShim.ghCalls()).toEqual([]);
    expect(sshForkShim.glabCalls()).toContainEqual(['repo', 'view', 'https://gitlab.com/me/app', '--output', 'json']);

    // Alt-SSH GitLab origin (git@altssh.gitlab.com:me/app.git) strips altssh. prefix to query the HTTPS API host
    const fAltSsh = fx();
    readyPrompted(fAltSsh);
    fAltSsh.setOriginUrl('git@altssh.gitlab.com:me/app.git');
    const altSshShim = createGlabShim(fAltSsh.stubDir, {
      repo: { id: 100, path_with_namespace: 'acme/app', web_url: 'https://gitlab.com/acme/app' },
      reposByTarget: {
        'https://gitlab.com/me/app': { id: 200, path_with_namespace: 'me/app', web_url: 'https://gitlab.com/me/app' },
      },
      mrs: [{ iid: 78, title: 'Alt-SSH Fork MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: 200, target_project_id: 100 }],
    });
    const altSshRes = fAltSsh.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(altSshRes.status).toBe(3);
    expect(altSshRes.stdout).toContain('STOP: 1 open gate finding(s) and ready MR !78');
    expect(altSshShim.ghCalls()).toEqual([]);
    expect(altSshShim.glabCalls()).toContainEqual(['repo', 'view', 'https://gitlab.com/me/app', '--output', 'json']);

    // Fork-only checkout with NO upstream remote / GITLAB_REPO queries forked_from_project when origin's MR list is empty
    const fForkOnly = fx();
    readyPrompted(fForkOnly);
    fForkOnly.setOriginUrl('https://gitlab.com/me/app.git');
    const forkOnlyShim = createGlabShim(fForkOnly.stubDir, {
      reposByTarget: {
        'https://gitlab.com/me/app': {
          id: 200,
          path_with_namespace: 'me/app',
          web_url: 'https://gitlab.com/me/app',
          forked_from_project: { id: 100, path_with_namespace: 'acme/app', web_url: 'https://gitlab.com/acme/app' },
        },
      },
      mrs: [],
      mrsByRepo: {
        'https://gitlab.com/acme/app': [
          { iid: 88, title: 'Upstream own MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: 100, target_project_id: 100 },
          { iid: 91, title: 'Fork-to-parent MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: 200, target_project_id: 100 },
        ],
      },
    });
    const forkOnlyRes = fForkOnly.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(forkOnlyRes.status).toBe(3);
    expect(forkOnlyRes.stdout).toContain('STOP: 1 open gate finding(s) and ready MR !91');
    expect(forkOnlyShim.ghCalls()).toEqual([]);
    expect(forkOnlyShim.glabCalls()).toContainEqual(['mr', 'list', '--repo', 'https://gitlab.com/acme/app', '--source-branch', 'feat', '--per-page', '100', '--output', 'json']);

    // Non-fork checkout with empty MR list checks origin project (no forked_from_project) and proceeds without error
    const fNonForkEmpty = fx();
    readyPrompted(fNonForkEmpty);
    fNonForkEmpty.setOriginUrl('https://gitlab.com/acme/app.git');
    const nonForkEmptyShim = createGlabShim(fNonForkEmpty.stubDir, {
      reposByTarget: {
        'https://gitlab.com/acme/app': { id: 100, path_with_namespace: 'acme/app', web_url: 'https://gitlab.com/acme/app' },
      },
      mrs: [],
    });
    const nonForkEmptyRes = fNonForkEmpty.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(nonForkEmptyRes.status, nonForkEmptyRes.stdout + nonForkEmptyRes.stderr).toBe(0);
    expect(nonForkEmptyShim.ghCalls()).toEqual([]);

    // SSH-config alias fork checkout (git@gitlab-work:me/app.git -> gitlab.com via ssh -G) passes resolved host to glab repo view
    const fSshAliasFork = fx();
    readyPrompted(fSshAliasFork);
    fSshAliasFork.setOriginUrl('git@gitlab-work:me/app.git');
    const sshAliasForkShim = createGlabShim(fSshAliasFork.stubDir, {
      repo: { id: 100, path_with_namespace: 'acme/app', web_url: 'https://gitlab.com/acme/app' },
      reposByTarget: {
        'https://gitlab.com/me/app': { id: 200, path_with_namespace: 'me/app', web_url: 'https://gitlab.com/me/app' },
      },
      mrs: [{ iid: 79, title: 'Alias Fork MR', draft: false, source_branch: 'feat', state: 'opened', source_project_id: 200, target_project_id: 100 }],
    });
    installSshAliasShim(fSshAliasFork.stubDir, { 'gitlab-work': 'gitlab.com' });
    const sshAliasForkRes = fSshAliasFork.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(sshAliasForkRes.status).toBe(3);
    expect(sshAliasForkRes.stdout).toContain('STOP: 1 open gate finding(s) and ready MR !79');
    expect(sshAliasForkShim.ghCalls()).toEqual([]);
    expect(sshAliasForkShim.glabCalls()).toContainEqual(['repo', 'view', 'https://gitlab.com/me/app', '--output', 'json']);

    // SSH alias remote on GitHub does NOT pass alias as --repo host and preserves fork-to-upstream default resolution
    const fAlias = fx();
    readyPrompted(fAlias);
    fAlias.setOriginUrl('git@github.com-work:me/app.git');
    const ghLog = path.join(fAlias.stubDir, 'gh-alias-args.log');
    fs.writeFileSync(
      path.join(fAlias.stubDir, 'gh'),
      `#!/usr/bin/env bash
printf '%s\n' "$*" >> "${ghLog}"
printf '12\n'
`,
      { mode: 0o755 },
    );
    const aliasRes = fAlias.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(aliasRes.status).toBe(3);
    expect(aliasRes.stdout).toContain('STOP: 1 open gate finding(s) and ready PR #12');
    const ghArgsSeen = fs.readFileSync(ghLog, 'utf8');
    expect(ghArgsSeen).not.toContain('--repo');
    expect(ghArgsSeen).not.toContain('github.com-work');

    // Bare SSH alias without 'github' in alias name (git@work:me/app.git) resolves via local ssh -G (zero gh repo view probe) and finds ready PR
    const fBare = fx();
    readyPrompted(fBare);
    fBare.setOriginUrl('git@work:me/app.git');
    installSshAliasShim(fBare.stubDir, { work: 'github.com' });
    const bareGhLog = path.join(fBare.stubDir, 'gh-bare-args.log');
    fs.writeFileSync(
      path.join(fBare.stubDir, 'gh'),
      `#!/usr/bin/env bash
printf '%s\n' "$*" >> "${bareGhLog}"
printf '18\n'
`,
      { mode: 0o755 },
    );
    const bareRes = fBare.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
    expect(bareRes.status).toBe(3);
    expect(bareRes.stdout).toContain('STOP: 1 open gate finding(s) and ready PR #18');
    expect(fs.readFileSync(bareGhLog, 'utf8')).not.toContain('repo view');

    // Fail closed on glab failure, invalid JSON, non-array JSON, invalid/null state, missing iid, non-boolean draft, and full 100-item page
    const fullDraftPage = Array.from({ length: 100 }, (_, i) => ({ iid: i + 1, draft: true, source_branch: 'feat', state: 'opened' }));
    for (const [label, cfg] of [
      ['cli error', { fail: { 'mr list': '401 Unauthorized' } }],
      ['invalid json', { rawOutput: { 'mr list': 'not-json' } }],
      ['non-array json', { rawOutput: { 'mr list': '{"iid":1}' } }],
      ['null state', { rawOutput: { 'mr list': JSON.stringify([{ iid: 14, draft: false, source_branch: 'feat', state: null }]) } }],
      ['bogus state', { rawOutput: { 'mr list': JSON.stringify([{ iid: 14, draft: false, source_branch: 'feat', state: 'unknown' }]) } }],
      ['missing iid', { mrs: [{ title: 'No iid', draft: false, source_branch: 'feat', state: 'opened' }] }],
      ['bad draft type', { mrs: [{ iid: 9, draft: 'false', source_branch: 'feat', state: 'opened' }] }],
      ['truncated 100-item page', { mrs: fullDraftPage }],
    ] as const) {
      const fBad = fx();
      readyPrompted(fBad);
      fBad.setOriginUrl('https://gitlab.com/acme/sub/app.git');
      const badShim = createGlabShim(fBad.stubDir, cfg);
      const r = fBad.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1']);
      expect(r.status, label).toBe(3);
      expect(r.stdout, label).toContain('open-MR lookup failed');
      expect(lineOf(r.stdout, 'PUSH'), label).toBe('PUSH: failed reason=PUSH_REFUSED');
      expect(badShim.ghCalls(), label).toEqual([]);
    }

    // Shell metacharacters in branch name on GitLab are passed as argv, never executed
    const fShell = fx();
    readyPrompted(fShell);
    fShell.setOriginUrl('https://gitlab.com/acme/sub/app.git');
    const nasty = 'x$(touch${IFS}PWNED)';
    expect(fShell.git('checkout', '-qb', nasty).status).toBe(0);
    const shellShim = createGlabShim(fShell.stubDir, {
      mrs: [{ iid: 21, draft: false, source_branch: nasty, state: 'opened' }],
    });
    const shellRes = fShell.run(RELEASE, ['push', '--branch', nasty, '--gate-open', '1']);
    expect(shellRes.status).toBe(3);
    expect(fs.existsSync(path.join(fShell.work, 'PWNED'))).toBe(false);
    expect(shellShim.ghCalls()).toEqual([]);
    expect(shellShim.glabCalls()).toEqual([['mr', 'list', '--source-branch', nasty, '--per-page', '100', '--output', 'json']]);
  });

  test('push --host validation, custom domain routing, and GitHub control (0 glab calls)', () => {
    const f = fx();
    readyPrompted(f);
    expect(f.run(RELEASE, ['push', '--branch', 'feat', '--host', 'bitbucket']).status).toBe(2);
    expect(f.run(RELEASE, ['version', '--base', 'main', '--host', 'gitlab']).status).toBe(2);

    // GitHub origin whose repo name contains "gitlab" still calls gh (0 glab calls)
    f.setOriginUrl('https://github.com/acme/gitlab-tools.git');
    f.gh('echo 12');
    const glabSpy = installGlabSpy(f.stubDir);
    const ghGate = f.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '2']);
    expect(ghGate.status).toBe(3);
    expect(ghGate.stdout).toContain('STOP: 2 open gate finding(s) and ready PR #12');
    expect(glabSpy.calls()).toEqual([]);

    // Custom domain fails closed without --host with 0 gh and 0 glab calls, routes to glab with --host gitlab (0 gh calls)
    const fCustom = fx();
    readyPrompted(fCustom);
    fCustom.setOriginUrl('https://code.corp.example/team/app.git');
    const emptyGhCfg = path.join(fCustom.root, 'empty-gh-cfg');
    const emptyGlabCfg = path.join(fCustom.root, 'empty-glab-cfg');
    fs.mkdirSync(emptyGhCfg, { recursive: true });
    fs.mkdirSync(emptyGlabCfg, { recursive: true });
    const isolated = { GH_HOST: '', GITLAB_HOST: '', GH_CONFIG_DIR: emptyGhCfg, GLAB_CONFIG_DIR: emptyGlabCfg };
    const zeroGhSpy = installGhSpy(fCustom.stubDir);
    const zeroGlabSpy = installGlabSpy(fCustom.stubDir);
    const unknown = fCustom.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1'], isolated);
    expect(unknown.status).toBe(3);
    expect(unknown.stdout).toContain('cannot tell whether code.corp.example is GitHub or GitLab');
    expect(zeroGhSpy.calls()).toEqual([]);
    expect(zeroGlabSpy.calls()).toEqual([]);

    const explicitShim = createGlabShim(fCustom.stubDir, {
      mrs: [{ iid: 31, draft: false, source_branch: 'feat', state: 'opened' }],
    });
    const byFlag = fCustom.run(RELEASE, ['push', '--branch', 'feat', '--gate-open', '1', '--host', 'gitlab'], isolated);
    expect(byFlag.status).toBe(3);
    expect(byFlag.stdout).toContain('STOP: 1 open gate finding(s) and ready MR !31');
    expect(explicitShim.ghCalls()).toEqual([]);
  });

  // Value: protects=finish removes or retains the active /ship run record on GitLab by reading the open MR description through strict `glab mr list --source-branch <branch> --output json` with zero gh calls, keeping the record on unrelated runs, CLI failures, or malformed JSON;
  //   fails_when=finish calls gh on a GitLab repo or drops a run record when glab fails or returns corrupt JSON;
  //   seam=lib/ship-release.ts finish, lib/ship-bin-common.ts openReviewBody
  test('finish checks open MR description via glab for run-record cleanup with zero gh calls', () => {
    const f = fx({ '.gstack/pregate.json': JSON.stringify({ dependencies: { '**': [] } }) + '\n' });
    expect(f.run(PREFLIGHT, ['--base', 'main', '--run', 'run-gl-1']).status).toBe(0);
    expect(readRunRecord(f.work)).toMatchObject({ kind: 'record', record: { run: 'run-gl-1' } });
    f.setOriginUrl('https://gitlab.com/acme/sub/app.git');
    const reviewed = wtree(f);
    const post = snapshot(f);
    const runFinish = (glabCfg: Parameters<typeof createGlabShim>[1]) => {
      const shim = createGlabShim(f.stubDir, glabCfg);
      const r = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--no-lanes-approved']);
      return { shim, r };
    };

    // MR description names a different run -> record kept, 0 gh calls
    const otherBody = placeRunEntry('Fixes widget.\n', { head: 'b'.repeat(40), run: 'run-other', review_loop: { passes: 1, blocking_found: 0, deferred: 0 } });
    const keptOther = runFinish({ mrs: [{ iid: 41, description: otherBody, source_branch: 'feat', state: 'opened' }] });
    expect(keptOther.r.status, keptOther.r.stdout + keptOther.r.stderr).toBe(0);
    expect(keptOther.r.stdout).toContain('RUN_RECORD: kept');
    expect(readRunRecord(f.work)).toMatchObject({ kind: 'record', record: { run: 'run-gl-1' } });
    expect(keptOther.shim.ghCalls()).toEqual([]);
    expect(keptOther.shim.glabCalls()).toEqual([['mr', 'list', '--source-branch', 'feat', '--per-page', '100', '--output', 'json']]);

    // Missing description, null state, or multiple ambiguous open MRs -> record kept (fail closed), 0 gh calls
    const keptMissingDesc = runFinish({ mrs: [{ iid: 42, source_branch: 'feat', state: 'opened' }] });
    expect(keptMissingDesc.r.status, keptMissingDesc.r.stdout + keptMissingDesc.r.stderr).toBe(0);
    expect(keptMissingDesc.r.stdout).toContain('RUN_RECORD: kept');
    expect(readRunRecord(f.work)).toMatchObject({ kind: 'record', record: { run: 'run-gl-1' } });
    expect(keptMissingDesc.shim.ghCalls()).toEqual([]);

    const keptNullState = runFinish({ mrs: [{ iid: 42, description: '', source_branch: 'feat', state: null }] });
    expect(keptNullState.r.status, keptNullState.r.stdout + keptNullState.r.stderr).toBe(0);
    expect(keptNullState.r.stdout).toContain('RUN_RECORD: kept');
    expect(readRunRecord(f.work)).toMatchObject({ kind: 'record', record: { run: 'run-gl-1' } });
    expect(keptNullState.shim.ghCalls()).toEqual([]);

    const keptAmbiguous = runFinish({
      mrs: [
        { iid: 43, description: '', source_branch: 'feat', state: 'opened' },
        { iid: 44, description: '', source_branch: 'feat', state: 'opened' },
      ],
    });
    expect(keptAmbiguous.r.status, keptAmbiguous.r.stdout + keptAmbiguous.r.stderr).toBe(0);
    expect(keptAmbiguous.r.stdout).toContain('RUN_RECORD: kept');
    expect(readRunRecord(f.work)).toMatchObject({ kind: 'record', record: { run: 'run-gl-1' } });
    expect(keptAmbiguous.shim.ghCalls()).toEqual([]);

    // glab mr list error -> record kept (fail closed), 0 gh calls
    const keptErr = runFinish({ fail: { 'mr list': '500 Internal Server Error' } });
    expect(keptErr.r.status, keptErr.r.stdout + keptErr.r.stderr).toBe(0);
    expect(keptErr.r.stdout).toContain('RUN_RECORD: kept (glab mr list failed');
    expect(readRunRecord(f.work)).toMatchObject({ kind: 'record', record: { run: 'run-gl-1' } });
    expect(keptErr.shim.ghCalls()).toEqual([]);

    // malformed JSON -> record kept (fail closed), 0 gh calls
    const keptBadJson = runFinish({ rawOutput: { 'mr list': '{not-an-array}' } });
    expect(keptBadJson.r.status, keptBadJson.r.stdout + keptBadJson.r.stderr).toBe(0);
    expect(keptBadJson.r.stdout).toContain('RUN_RECORD: kept (glab mr list returned');
    expect(readRunRecord(f.work)).toMatchObject({ kind: 'record', record: { run: 'run-gl-1' } });
    expect(keptBadJson.shim.ghCalls()).toEqual([]);

    // Fork-only checkout with empty origin MR list queries forked_from_project and keeps run record when parent MR names another run
    f.setOriginUrl('https://gitlab.com/me/app.git');
    const forkFinishKept = runFinish({
      reposByTarget: {
        'https://gitlab.com/me/app': {
          id: 200,
          path_with_namespace: 'me/app',
          web_url: 'https://gitlab.com/me/app',
          forked_from_project: { id: 100, path_with_namespace: 'acme/app', web_url: 'https://gitlab.com/acme/app' },
        },
      },
      mrs: [],
      mrsByRepo: {
        'https://gitlab.com/acme/app': [
          { iid: 92, description: otherBody, source_branch: 'feat', state: 'opened', source_project_id: 200, target_project_id: 100 },
        ],
      },
    });
    expect(forkFinishKept.r.status, forkFinishKept.r.stdout + forkFinishKept.r.stderr).toBe(0);
    expect(forkFinishKept.r.stdout).toContain('RUN_RECORD: kept');
    expect(readRunRecord(f.work)).toMatchObject({ kind: 'record', record: { run: 'run-gl-1' } });
    expect(forkFinishKept.shim.ghCalls()).toEqual([]);
    f.setOriginUrl('https://gitlab.com/acme/sub/app.git');

    // MR description names our run -> record removed, 0 gh calls
    const ownBody = placeRunEntry('Fixes widget.\n', { head: 'a'.repeat(40), run: 'run-gl-1', review_loop: { passes: 1, blocking_found: 0, deferred: 0 } });
    const matched = runFinish({ mrs: [{ iid: 40, description: ownBody, source_branch: 'feat', state: 'opened' }] });
    expect(matched.r.status, matched.r.stdout + matched.r.stderr).toBe(0);
    expect(readRunRecord(f.work).kind).toBe('none');
    expect(matched.shim.ghCalls()).toEqual([]);
    expect(matched.shim.glabCalls()).toEqual([['mr', 'list', '--source-branch', 'feat', '--per-page', '100', '--output', 'json']]);
  });
});
