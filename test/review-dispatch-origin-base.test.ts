/**
 * gstack-review-dispatch pass takes its readers' DIFF_BASE from origin/<base> (GST-716, GSTA-226): with a local <base>
 * that lags origin/<base>, the plan scored the origin diff while every brief named the stale local merge base, so the
 * readers reviewed upstream commits the branch only inherited.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverOpenPrHistory, makeLazyOutsideDiff } from '../lib/branch-review-starts';

const DISPATCH = path.join(import.meta.dir, '..', 'bin', 'gstack-review-dispatch');
const BIN = path.dirname(DISPATCH);
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-origin-')));
  dirs.push(root);
  const work = path.join(root, 'work');
  const env = { ...process.env, PATH: BIN + path.delimiter + process.env.PATH, GSTACK_STATE_ROOT: path.join(root, 'state'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig') };
  fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n');
  const sh = (cwd: string, c: string) => { const r = spawnSync('bash', ['-c', c], { cwd, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`); return r.stdout.trim(); };
  sh(root, 'git init -q --bare -b main origin.git && git clone -q origin.git work && git clone -q origin.git other 2>/dev/null || true');
  sh(work, "echo '{}' > package.json && mkdir src && echo 'export const a = 1;' > src/a.ts && git add -A && git commit -qm base && git push -q origin main");
  sh(root, 'rm -rf other && git clone -q origin.git other');
  sh(path.join(root, 'other'), 'mkdir -p up && for i in $(seq 1 12); do echo "export const u$i = $i;" > up/u$i.ts; done && git add -A && git commit -qm upstream && git push -q origin main');
  sh(work, 'git fetch -q origin && git checkout -qb feat origin/main && for i in $(seq 1 60); do echo "export const v$i = $i;" >> src/a.ts; done && git commit -qam feat');
  return { work, env, sh };
}

describe('pass reads DIFF_BASE from origin/<base> (GST-716)', () => {
  // Value: protects=a stale local <base> never widens what the readers review past what the plan scored;
  //   fails_when=pass sets the manifest diff_base from `git merge-base <base> HEAD` on the local ref while origin/<base> is ahead;
  //   why_new=GSTA-226 paid ~12,400 credits for readers reviewing 78 upstream files; seam=gstack-review-dispatch pass; no_claim=--diff-base overrides
  test('local main behind origin/main: the manifest and every brief name the origin merge base', () => {
    const { work, env, sh } = fixture();
    const originBase = sh(work, 'git merge-base origin/main HEAD');
    expect(originBase).not.toBe(sh(work, 'git merge-base main HEAD'));
    const out = path.join(work, '.state-run');
    const r = spawnSync(DISPATCH, ['pass', '--base', 'main', '--out', out, '--pass', 'origin-p1'], { cwd: work, env, encoding: 'utf8', timeout: 180_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as { diff_base: string };
    expect(m.diff_base).toBe(originBase);
    const briefs = fs.readdirSync(path.join(out, 'briefs')).filter(f => f.endsWith('.prompt.md')).map(f => fs.readFileSync(path.join(out, 'briefs', f), 'utf8'));
    expect(briefs.length).toBeGreaterThan(0);
    for (const b of briefs) expect(b).toContain(originBase);
  }, 240_000);

  test('render skips resolveBaseBranch for fix-check without --base and non-commit --diff-base', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-lazy-base-')));
    dirs.push(root);
    const work = path.join(root, 'work');
    const fakeBin = path.join(root, 'fake-bin');
    const ghLog = path.join(root, 'gh-calls.log');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'gh'), `#!/bin/sh\necho "$*" >> "${ghLog}"\nexit 1\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n');
    const env = {
      ...process.env,
      PATH: fakeBin + path.delimiter + BIN + path.delimiter + process.env.PATH,
      GSTACK_STATE_ROOT: path.join(root, 'state'),
      GSTACK_OFFLINE: '',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    };
    const sh = (cwd: string, c: string) => {
      const r = spawnSync('bash', ['-c', c], { cwd, env, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`);
      return r.stdout.trim();
    };
    // Use a non-main/master branch as origin/HEAD so eager resolveBaseBranch would emit
    // noDefaultBaseLine ("origin/HEAD names the checked-out branch feat") AND invoke gh pr view.
    sh(root, 'git init -q --bare -b feat origin.git && git clone -q origin.git work');
    sh(work, "echo '{}' > package.json && mkdir src && echo 'export const a = 1;' > src/a.ts && git add -A && git commit -qm base && git push -q origin feat && git remote set-head origin feat");

    const fixList = path.join(root, 'fixes.md');
    const hunks = path.join(root, 'hunks.diff');
    const tests = path.join(root, 'tests.txt');
    const callers = path.join(root, 'callers.txt');
    fs.writeFileSync(fixList, '- fix 1\n');
    fs.writeFileSync(hunks, 'diff --git a/src/a.ts b/src/a.ts\n');
    fs.writeFileSync(tests, '1 pass\n');
    fs.writeFileSync(callers, 'none\n');

    const fixCheck = spawnSync(DISPATCH, ['render', '--role', 'fix-check', '--out', path.join(root, 'out-fix'), '--fix-list', fixList, '--hunks', hunks, '--tests', tests, '--callers', callers], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(fixCheck.status, fixCheck.stdout + fixCheck.stderr).toBe(0);
    expect(fixCheck.stderr).not.toContain('origin/HEAD names the checked-out branch');
    expect(fs.existsSync(ghLog)).toBe(false);

    const nonCommit = spawnSync(DISPATCH, ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', '0000000000000000000000000000000000000000', '--out', path.join(root, 'out-spec')], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(nonCommit.status, nonCommit.stdout + nonCommit.stderr).toBe(0);
    expect(nonCommit.stderr).not.toContain('origin/HEAD names the checked-out branch');
    expect(fs.existsSync(ghLog)).toBe(false);
  });

  test('makeLazyOutsideDiff resolves non-main default branch offline, fails closed on origin/ and found.skipped, and supports local-only repos', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-lazy-outside-')));
    dirs.push(root);
    const work = path.join(root, 'work');
    const localOnly = path.join(root, 'local-only');
    const skippedWork = path.join(root, 'skipped-work');
    const fakeBin = path.join(root, 'fake-bin');
    const ghLog = path.join(root, 'gh-calls.log');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'gh'), `#!/bin/sh\necho "$*" >> "${ghLog}"\nexit 1\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n');
    const env = {
      ...process.env,
      PATH: fakeBin + path.delimiter + process.env.PATH,
      GSTACK_OFFLINE: '',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    };
    const sh = (cwd: string, c: string) => {
      const r = spawnSync('bash', ['-c', c], { cwd, env, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`);
      return r.stdout.trim();
    };
    sh(root, 'git init -q --bare -b master origin.git && git clone -q origin.git work');
    sh(work, "mkdir src && echo 'export const a = 1;' > src/untouched.ts && git add -A && git commit -qm base && git push -q origin master && git remote set-head origin master");
    sh(work, "git checkout -qb feat origin/master && echo 'export const b = 2;' > src/in-diff.ts && git add -A && git commit -qm feat");

    const checker = makeLazyOutsideDiff(work, undefined, env);
    expect(checker).toBeDefined();
    expect(checker!('src/in-diff.ts')).toBe(false);
    expect(checker!('src/untouched.ts')).toBe(true);
    expect(fs.existsSync(ghLog)).toBe(false);

    // Explicit origin/main must fail closed when refs/remotes/origin/main is absent even if local refs/heads/main exists,
    // while omitted base in a local-only repo without a skipped origin/HEAD falls back to local main.
    fs.mkdirSync(localOnly, { recursive: true });
    sh(localOnly, "git init -q -b main && mkdir src && echo 'export const a = 1;' > src/untouched.ts && git add -A && git commit -qm base");
    sh(localOnly, "git checkout -qb feat && echo 'export const b = 2;' > src/in-diff.ts && git add -A && git commit -qm feat");
    const originOnly = makeLazyOutsideDiff(localOnly, 'origin/main', env);
    expect(originOnly).toBeDefined();
    expect(originOnly!('src/untouched.ts')).toBe(false);
    const localFallback = makeLazyOutsideDiff(localOnly, undefined, env);
    expect(localFallback).toBeDefined();
    expect(localFallback!('src/in-diff.ts')).toBe(false);
    expect(localFallback!('src/untouched.ts')).toBe(true);
    expect(fs.existsSync(ghLog)).toBe(false);

    // When origin/HEAD names the checked-out branch (found.skipped) and neither origin/main nor origin/master exists,
    // omitted base must fail closed even when a local refs/heads/main branch exists.
    sh(root, 'git init -q --bare -b feat skipped-origin.git && git clone -q skipped-origin.git skipped-work');
    sh(skippedWork, "mkdir src && echo 'export const a = 1;' > src/untouched.ts && git add -A && git commit -qm base && git branch main && echo 'export const b = 2;' > src/in-diff.ts && git add -A && git commit -qm feat && git push -q origin feat && git remote set-head origin feat");
    const skippedChecker = makeLazyOutsideDiff(skippedWork, undefined, env);
    expect(skippedChecker).toBeDefined();
    expect(skippedChecker!('src/untouched.ts')).toBe(false);
    expect(fs.existsSync(ghLog)).toBe(false);
  });

  test('hydrated render preserves origin/ and found.skipped fail-closed outside-diff blocker retention', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-hydrate-base-')));
    dirs.push(root);
    const work = path.join(root, 'work');
    const state = path.join(root, 'state');
    fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n');
    const env = {
      ...process.env,
      PATH: BIN + path.delimiter + process.env.PATH,
      GSTACK_STATE_ROOT: state,
      GSTACK_HOME: state,
      GSTACK_OFFLINE: '1',
      GSTACK_OBJECTIVE_MAX_COST_USD: '5',
      GSTACK_OBJECTIVE_LIST_COST_USD: '10',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    };
    const sh = (cwd: string, c: string) => {
      const r = spawnSync('bash', ['-c', c], { cwd, env, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`);
      return r.stdout.trim();
    };
    // Repo with origin/HEAD -> origin/feat (skipped), NO origin/main, and local refs/heads/main.
    sh(root, 'git init -q --bare -b feat origin.git && git clone -q origin.git work');
    sh(work, "echo '{}' > package.json && mkdir src && echo 'export const a = 1;' > src/untouched.ts && git add -A && git commit -qm base && git branch main");
    const c1 = sh(work, 'git rev-parse HEAD');
    sh(work, "echo 'export const b = 2;' > src/in-diff.ts && git add -A && git commit -qm feat && git push -q origin feat && git remote set-head origin feat");
    const head = sh(work, 'git rev-parse HEAD');
    const tree = sh(work, 'git rev-parse HEAD^{tree}');

    const slugRes = spawnSync(path.join(BIN, 'gstack-slug'), ['--get', 'REPO_SLUG'], { cwd: work, env, encoding: 'utf8', timeout: 30_000 });
    expect(slugRes.status, slugRes.stderr).toBe(0);
    const slug = slugRes.stdout.trim();
    const projDir = path.join(state, 'projects', slug);
    fs.mkdirSync(projDir, { recursive: true });
    const deferredFinding = {
      id: 'f1',
      fingerprint: 'src/untouched.ts:1:security',
      path: 'src/untouched.ts',
      line: 1,
      category: 'security',
      severity: 'CRITICAL',
      blocking: true,
      action: 'deferred',
      status: 'deferred',
      disposition: 'deferred',
      locus: 'outside',
      scope: 'defer',
      reason: 'outside diff',
      summary: 'pre-existing untouched issue',
    };
    const row1 = { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', critical: 1, completed: true, converged: false, commit: c1.slice(0, 7), commit_full: c1, tree: sh(work, `git rev-parse ${c1}^{tree}`), wtree: sh(work, `git rev-parse ${c1}^{tree}`), timestamp: '2026-12-17T00:00:01Z', findings: [deferredFinding] };
    const row2 = { skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'issues_open', critical: 1, completed: true, converged: false, commit: head.slice(0, 7), commit_full: head, tree, wtree: tree, timestamp: '2026-12-17T00:00:02Z', findings: [deferredFinding] };
    fs.writeFileSync(path.join(projDir, 'feat-reviews.jsonl'), [JSON.stringify(row1), JSON.stringify(row2)].join('\n') + '\n');

    const fixList = path.join(root, 'fixes.md');
    const hunks = path.join(root, 'hunks.diff');
    const tests = path.join(root, 'tests.txt');
    const callers = path.join(root, 'callers.txt');
    fs.writeFileSync(fixList, '- fix 1\n');
    fs.writeFileSync(hunks, 'diff --git a/src/in-diff.ts b/src/in-diff.ts\n');
    fs.writeFileSync(tests, '1 pass\n');
    fs.writeFileSync(callers, 'none\n');

    // At the reached cost ceiling, hydrated fix-check with explicit --base origin/main must fail closed (exit 3) and retain the blocker.
    const rFix = spawnSync(DISPATCH, ['render', '--role', 'fix-check', '--base', 'origin/main', '--out', path.join(root, 'out-fix-origin'), '--fix-list', fixList, '--hunks', hunks, '--tests', tests, '--callers', callers], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rFix.status, rFix.stdout + rFix.stderr).toBe(3);
    expect(rFix.stdout).toContain('UNRESOLVED_BLOCKERS: src/untouched.ts:1:security');
    expect(rFix.stdout).not.toContain('REVIEW_EVIDENCE: valid');

    // Hydrated specialist with omitted --base on skipped origin/HEAD must also fail closed (exit 3) and retain the blocker.
    const rSpec = spawnSync(DISPATCH, ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', c1, '--out', path.join(root, 'out-spec-skipped')], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rSpec.status, rSpec.stdout + rSpec.stderr).toBe(3);
    expect(rSpec.stdout).toContain('UNRESOLVED_BLOCKERS: src/untouched.ts:1:security');
    expect(rSpec.stdout).not.toContain('REVIEW_EVIDENCE: valid');
  });

  test('hydrated render without --base uses online PR base (not offline origin/main) for outside-diff blocker verification', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-render-pr-base-')));
    dirs.push(root);
    fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n');
    const work = path.join(root, 'work');
    const state = path.join(root, 'state');
    const fakeBin = path.join(root, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    // Fake gh returning PR baseRefName = "release" for `gh pr view` (empty for `gh pr list`).
    const fakeGh = path.join(fakeBin, 'gh');
    fs.writeFileSync(fakeGh, [
      '#!/usr/bin/env bash',
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo "release"; exit 0; fi',
      'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then echo "[]"; exit 0; fi',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: root,
      GSTACK_HOME: state,
      GSTACK_STATE_ROOT: state,
      GSTACK_OFFLINE: '0',
      GSTACK_OBJECTIVE_MAX_COST_USD: '5',
      GSTACK_OBJECTIVE_LIST_COST_USD: '10',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    };
    const sh = (cwd: string, c: string) => {
      const r = spawnSync('bash', ['-c', c], { cwd, env, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`);
      return r.stdout.trim();
    };
    // Repo with origin/release AND origin/main, plus origin/HEAD pointing at feature branch (skipped).
    // Feature branches from main: src/main-only.ts changed relative to release, unchanged relative to main.
    sh(root, 'git init -q --bare -b release origin.git && git clone -q origin.git work');
    sh(work, "echo '{}' > package.json && mkdir src && echo 'export const base = 1;' > src/base.ts && git add -A && git commit -qm release-base && git push -q origin release");
    sh(work, "git checkout -q -b main && echo 'export const fromMain = 1;' > src/main-only.ts && git add -A && git commit -qm main-commit && git push -q origin main");
    const c1 = sh(work, 'git rev-parse HEAD');
    sh(work, "git checkout -q -b feat && echo 'export const feat = 1;' > src/feat.ts && git add -A && git commit -qm feat-commit && git push -q origin feat && git remote set-head origin feat");
    const head = sh(work, 'git rev-parse HEAD');
    const tree = sh(work, 'git rev-parse HEAD^{tree}');

    const slugRes = spawnSync(path.join(BIN, 'gstack-slug'), ['--get', 'REPO_SLUG'], { cwd: work, env, encoding: 'utf8', timeout: 30_000 });
    expect(slugRes.status, slugRes.stderr).toBe(0);
    const slug = slugRes.stdout.trim();
    const projDir = path.join(state, 'projects', slug);
    fs.mkdirSync(projDir, { recursive: true });
    // Deferred CRITICAL on src/main-only.ts: INSIDE the diff vs origin/release, OUTSIDE vs origin/main.
    const deferredInReleaseDiff = {
      id: 'f1',
      fingerprint: 'src/main-only.ts:1:security',
      path: 'src/main-only.ts',
      line: 1,
      category: 'security',
      severity: 'CRITICAL',
      blocking: true,
      action: 'deferred',
      status: 'deferred',
      disposition: 'deferred',
      locus: 'outside',
      scope: 'defer',
      reason: 'claimed outside diff',
      summary: 'blocker on file changed between release and main',
    };
    const row1 = { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', critical: 1, completed: true, converged: false, commit: c1.slice(0, 7), commit_full: c1, tree: sh(work, `git rev-parse ${c1}^{tree}`), wtree: sh(work, `git rev-parse ${c1}^{tree}`), timestamp: '2026-12-17T00:00:01Z', findings: [deferredInReleaseDiff] };
    const row2 = { skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'issues_open', critical: 1, completed: true, converged: false, commit: head.slice(0, 7), commit_full: head, tree, wtree: tree, timestamp: '2026-12-17T00:00:02Z', findings: [deferredInReleaseDiff] };
    fs.writeFileSync(path.join(projDir, 'feat-reviews.jsonl'), [JSON.stringify(row1), JSON.stringify(row2)].join('\n') + '\n');

    const readLatestStopBlockers = () => {
      const roundsDir = path.join(projDir, 'review-rounds');
      const files = fs.readdirSync(roundsDir).filter(f => f.endsWith('.json'));
      expect(files.length).toBeGreaterThan(0);
      const ledger = JSON.parse(fs.readFileSync(path.join(roundsDir, files[0]!), 'utf8'));
      return ledger.stops.at(-1)?.unresolved_blockers ?? [];
    };

    // Allowed standalone render (under the cost ceiling, no prior rows) must succeed past the dispatch gate (exit 0).
    fs.rmSync(path.join(projDir, 'feat-reviews.jsonl'), { force: true });
    const underCeiling = { ...env, GSTACK_OBJECTIVE_LIST_COST_USD: '1' };
    const rAllowed = spawnSync(DISPATCH, ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', c1, '--out', path.join(root, 'out-allowed')], {
      cwd: work, env: underCeiling, encoding: 'utf8', timeout: 30_000,
    });
    expect(rAllowed.status, rAllowed.stdout + rAllowed.stderr).toBe(0);
    expect(rAllowed.stdout).toContain('BRIEF:');

    // Without --base, render resolves PR base "release" via gh -> verifies against origin/release -> retains blocker (exit 3)
    // and persists the PR-base blocker into the cap-refusal stop.
    fs.writeFileSync(path.join(projDir, 'feat-reviews.jsonl'), [JSON.stringify(row1), JSON.stringify(row2)].join('\n') + '\n');
    const rPresent = spawnSync(DISPATCH, ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', c1, '--out', path.join(root, 'out-release-present')], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rPresent.status, rPresent.stdout + rPresent.stderr).toBe(3);
    expect(rPresent.stdout).toContain('UNRESOLVED_BLOCKERS: src/main-only.ts:1:security');
    expect(readLatestStopBlockers()).toContain('src/main-only.ts:1:security');

    // Positive control: clear persisted review-rounds between sub-cases; a deferred CRITICAL on src/base.ts (untouched
    // relative to origin/release) IS verified outside when refs/remotes/origin/release exists (proving origin/release
    // was resolved, not accidentally failing closed).
    fs.rmSync(path.join(projDir, 'review-rounds'), { recursive: true, force: true });
    const deferredOutsideRelease = { ...deferredInReleaseDiff, fingerprint: 'src/base.ts:1:security', path: 'src/base.ts' };
    const row1Base = { ...row1, findings: [deferredOutsideRelease] };
    const row2Base = { ...row2, findings: [deferredOutsideRelease] };
    fs.writeFileSync(path.join(projDir, 'feat-reviews.jsonl'), [JSON.stringify(row1Base), JSON.stringify(row2Base)].join('\n') + '\n');
    const rOutside = spawnSync(DISPATCH, ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', c1, '--out', path.join(root, 'out-release-outside')], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rOutside.status, rOutside.stdout + rOutside.stderr).toBe(3);
    expect(rOutside.stdout).toContain('UNRESOLVED_BLOCKERS: none');
    expect(readLatestStopBlockers()).toEqual([]);

    // Negative control: clear persisted review-rounds; once refs/remotes/origin/release is absent locally (even though
    // local refs/heads/release and refs/remotes/origin/main still exist), carrying remote-qualified origin/release MUST
    // fail closed and persist src/base.ts:1:security instead of falling back to origin/main or local release.
    fs.rmSync(path.join(projDir, 'review-rounds'), { recursive: true, force: true });
    sh(work, 'git update-ref -d refs/remotes/origin/release');
    const rMissing = spawnSync(DISPATCH, ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', c1, '--out', path.join(root, 'out-release-missing')], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rMissing.status, rMissing.stdout + rMissing.stderr).toBe(3);
    expect(rMissing.stdout).toContain('UNRESOLVED_BLOCKERS: src/base.ts:1:security');
    expect(readLatestStopBlockers()).toContain('src/base.ts:1:security');

    // Restore origin/release to test offline skipped-origin/HEAD fail-closed in makeLazyOutsideDiff,
    // plus non-hydrated fix-check and targeted render without --base against online PR base "release".
    sh(work, 'git fetch -q origin release:refs/remotes/origin/release');
    // Offline makeLazyOutsideDiff must NOT trust origin/main when origin/HEAD was skipped for another branch (feat).
    const lazySkippedWithMain = makeLazyOutsideDiff(work, undefined, env);
    expect(lazySkippedWithMain).toBeDefined();
    expect(lazySkippedWithMain!('src/main-only.ts')).toBe(false);
    expect(lazySkippedWithMain!('src/base.ts')).toBe(false);

    // Offline fix-check without --base when origin/HEAD -> origin/feat is skipped and origin/main exists:
    // defaultBaseBranch returns fallback:true so getRenderBase() keeps summaryBase:null and fails closed.
    const fixList = path.join(root, 'fixes-release.md');
    const hunks = path.join(root, 'hunks-release.diff');
    const tests = path.join(root, 'tests-release.txt');
    const callers = path.join(root, 'callers-release.txt');
    fs.writeFileSync(fixList, '- fix 1\n');
    fs.writeFileSync(hunks, 'diff --git a/src/feat.ts b/src/feat.ts\n');
    fs.writeFileSync(tests, '1 pass\n');
    fs.writeFileSync(callers, 'none\n');
    const offlineEnv = { ...env, GSTACK_OFFLINE: '1' };
    fs.rmSync(path.join(projDir, 'review-rounds'), { recursive: true, force: true });
    fs.writeFileSync(path.join(projDir, 'feat-reviews.jsonl'), [JSON.stringify(row1), JSON.stringify(row2)].join('\n') + '\n');
    const rFixOffline = spawnSync(DISPATCH, ['render', '--role', 'fix-check', '--out', path.join(root, 'out-fix-offline'), '--fix-list', fixList, '--hunks', hunks, '--tests', tests, '--callers', callers], {
      cwd: work, env: offlineEnv, encoding: 'utf8', timeout: 30_000,
    });
    expect(rFixOffline.status, rFixOffline.stdout + rFixOffline.stderr).toBe(3);
    expect(rFixOffline.stdout).toContain('UNRESOLVED_BLOCKERS: src/main-only.ts:1:security');
    expect(rFixOffline.stdout).not.toContain('REVIEW_EVIDENCE: valid');
    expect(readLatestStopBlockers()).toContain('src/main-only.ts:1:security');

    // Delete refs/remotes/origin/HEAD so offline makeLazyOutsideDiff would trust origin/main, proving non-hydrated
    // fix-check, targeted, adversarial-native --classes, and outside-voice genuinely resolve online PR base "release".
    sh(work, 'git symbolic-ref -d refs/remotes/origin/HEAD');
    const mbRelease = sh(work, 'git merge-base origin/release HEAD');

    // Non-hydrated fix-check without --base (negative + positive controls):
    fs.rmSync(path.join(projDir, 'review-rounds'), { recursive: true, force: true });
    fs.writeFileSync(path.join(projDir, 'feat-reviews.jsonl'), [JSON.stringify(row1), JSON.stringify(row2)].join('\n') + '\n');
    const rFixNoHead = spawnSync(DISPATCH, ['render', '--role', 'fix-check', '--out', path.join(root, 'out-fix-nohead'), '--fix-list', fixList, '--hunks', hunks, '--tests', tests, '--callers', callers], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rFixNoHead.status, rFixNoHead.stdout + rFixNoHead.stderr).toBe(3);
    expect(rFixNoHead.stdout).toContain('UNRESOLVED_BLOCKERS: src/main-only.ts:1:security');
    expect(readLatestStopBlockers()).toContain('src/main-only.ts:1:security');

    // Targeted render without --base at the reached cost ceiling refuses with exit 3:
    const rTargetedNoHead = spawnSync(DISPATCH, ['render', '--role', 'targeted', '--classes', 'auth', '--diff-base', mbRelease, '--out', path.join(root, 'out-targeted-nohead')], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rTargetedNoHead.status, rTargetedNoHead.stdout + rTargetedNoHead.stderr).toBe(3);
    expect(rTargetedNoHead.stdout).toContain('UNRESOLVED_BLOCKERS: src/main-only.ts:1:security');

    // Merged adversarial-native --classes and outside-voice with non-commit --diff-base also resolve online PR base:
    fs.rmSync(path.join(projDir, 'review-rounds'), { recursive: true, force: true });
    const rAdvClasses = spawnSync(DISPATCH, ['render', '--role', 'adversarial-native', '--classes', 'auth', '--diff-base', '0000000000000000000000000000000000000000', '--out', path.join(root, 'out-adv-nohead')], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rAdvClasses.status, rAdvClasses.stdout + rAdvClasses.stderr).toBe(3);
    expect(rAdvClasses.stdout).toContain('UNRESOLVED_BLOCKERS: src/main-only.ts:1:security');

    fs.rmSync(path.join(projDir, 'review-rounds'), { recursive: true, force: true });
    const rOutsideVoice = spawnSync(DISPATCH, ['render', '--role', 'outside-voice', '--diff-base', '0000000000000000000000000000000000000000', '--out', path.join(root, 'out-ov-nohead')], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rOutsideVoice.status, rOutsideVoice.stdout + rOutsideVoice.stderr).toBe(3);
    expect(rOutsideVoice.stdout).toContain('UNRESOLVED_BLOCKERS: src/main-only.ts:1:security');

    // Positive control on fix-check without origin/HEAD: src/base.ts (outside origin/release) clears to none.
    fs.rmSync(path.join(projDir, 'review-rounds'), { recursive: true, force: true });
    fs.writeFileSync(path.join(projDir, 'feat-reviews.jsonl'), [JSON.stringify(row1Base), JSON.stringify(row2Base)].join('\n') + '\n');
    const rFixPos = spawnSync(DISPATCH, ['render', '--role', 'fix-check', '--out', path.join(root, 'out-fix-pos'), '--fix-list', fixList, '--hunks', hunks, '--tests', tests, '--callers', callers], {
      cwd: work, env, encoding: 'utf8', timeout: 30_000,
    });
    expect(rFixPos.status, rFixPos.stdout + rFixPos.stderr).toBe(3);
    expect(rFixPos.stdout).toContain('UNRESOLVED_BLOCKERS: none');
    expect(readLatestStopBlockers()).toEqual([]);
  });

  test('discoverOpenPrHistory handles origin/ prefix on checked-out base and fails closed without refs/remotes/origin/<base>', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-discover-origin-')));
    dirs.push(root);
    fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n');
    const work = path.join(root, 'work');
    const state = path.join(root, 'state');
    const fakeBin = path.join(root, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: root,
      GSTACK_HOME: state,
      GSTACK_STATE_ROOT: state,
      GSTACK_OFFLINE: '0',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    };
    const sh = (cwd: string, c: string) => {
      const r = spawnSync('bash', ['-c', c], { cwd, env, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`);
      return r.stdout.trim();
    };
    sh(root, 'git init -q -b main work');
    sh(work, "git remote add origin https://github.com/octo/demo.git && echo 'a' > a.txt && git add -A && git commit -qm base");
    const cMain = sh(work, 'git rev-parse HEAD');
    sh(work, "git checkout -q -b feat && echo 'b' > b.txt && git add -A && git commit -qm feat");
    // Also create a local branch literally named origin/main (NOT refs/remotes/origin/main) to prove
    // refs/remotes/ qualification refuses local-ref spoofing.
    sh(work, `git branch origin/main ${cMain}`);
    const validBody = `<!-- gstack:agent-notes -->\n\`\`\`gstack-receipt-runs\n{"head":"${cMain}","mark":"stop","reason":"PR_ROUND_CAP","explicit_human_stop":true}\n\`\`\`\n`;
    const ghPayload = JSON.stringify([{ number: 42, state: 'CLOSED', body: validBody }]);
    const payloadFile = path.join(root, 'gh-closed.json');
    fs.writeFileSync(payloadFile, ghPayload);
    fs.writeFileSync(path.join(fakeBin, 'gh'), [
      '#!/usr/bin/env bash',
      `cat "${payloadFile}"`,
      '',
    ].join('\n'), { mode: 0o755 });

    // On branch feat with base="origin/main" and NO refs/remotes/origin/main (only local refs/heads/main and
    // local refs/heads/origin/main), discoverOpenPrHistory must fail closed and retain the closed PR stop lock.
    const onFeatOrigin = discoverOpenPrHistory(work, 'origin/main', env);
    expect(onFeatOrigin).not.toBeNull();
    expect(onFeatOrigin?.hasStopLock).toBe(true);
    expect(onFeatOrigin?.prBody).toContain(cMain);

    // Positive control 1: with bare base="main", local refs/heads/main filters the historical closed PR out.
    const onFeatLocal = discoverOpenPrHistory(work, 'main', env);
    expect(onFeatLocal?.prBody).toBeUndefined();
    expect(onFeatLocal?.hasStopLock).toBe(false);

    // Positive control 2: once refs/remotes/origin/main exists, base="origin/main" filters the historical closed PR out.
    sh(work, `git update-ref refs/remotes/origin/main ${cMain}`);
    const onFeatRemoteExists = discoverOpenPrHistory(work, 'origin/main', env);
    expect(onFeatRemoteExists?.prBody).toBeUndefined();
    expect(onFeatRemoteExists?.hasStopLock).toBe(false);

    // Control 3: on branch main itself, base="origin/main" strips origin/ for branch comparison and returns null.
    sh(work, 'git checkout -q main');
    const onMainOrigin = discoverOpenPrHistory(work, 'origin/main', env);
    expect(onMainOrigin).toBeNull();
  });
});
