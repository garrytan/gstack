/**
 * gstack-ship-queue land --pr <n> --pin <sha> (docs/ship-policy.md#land-direct): B1's direct land over real fixture
 * repos (bare origin, lane clone) and a gh shim that answers pr view (with mergeable, mergeStateStatus and the merge
 * commit), check runs and a squash merge against the bare origin. Covers the happy path for an unstamped,
 * fragment-only head, a base that moved but still merges clean, a refusal for each condition, the post-merge tree
 * check, the land note, train build under merge: direct, and the policy key's validation.
 */
import { compareLine } from './helpers/ship-queue-fixture';
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { DEFAULT_POLICY, LAND_KEY_VERSION, MERGE_KEY_VERSION, RELEASE_GATE_KEY_VERSION, validatePolicy } from '../lib/ship-policy';
import { stampedFiles } from '../lib/ship-queue-land-direct';
import { landCommand } from '../lib/land-untested';
import { LAND_MERGE_COMMIT_PATHS_KEY_VERSION } from '../lib/ship-policy-keys';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { shippedBody } from './helpers/ship-queue-train-fixture';
import { persist, repoIdentity } from '../crew/lib/ship-queue-train-record';
import { rewriteStamps, tentativeMentions } from '../lib/restamp';
import { bumpVersion } from '../crew/lib/version-gate-train';
import { openRelease } from '../lib/release-stamp';
import type { MergedRun } from '../lib/land-merged-checks';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { LAND_LEASE_MS, readLock, writeLock, LAND_LOCK_REF, type LandLock } from '../crew/lib/ship-queue-land-lock';
import { flakyGit } from './helpers/flaky-git';
import { runBackstop } from '../crew/scripts/train-backstop';
import { readTrainNotes } from '../crew/scripts/release-cut';
import { gitIn } from '../crew/scripts/train-gate';
import type { GhRunner } from '../crew/scripts/recover-receipts';
import { TRAIN_BLOCK } from './helpers/ship-queue-train-fixture';
import { CHECK_IDS } from '../lib/pregate/index';
import { DOCS_ONLY_KEY_VERSION } from '../lib/ship-policy-keys';

const REQUIRED = ['free-tests', 'Check VERSION is not stale vs queue'];
const POLICY = { ...BASE_POLICY, release_tool: null, release_outputs: [], changelog_fragments: { dir: 'changelog.d', required_checks: REQUIRED }, merge: 'direct', min_gstack_version: MERGE_KEY_VERSION };
const FULL_CHECKS = CHECK_IDS.map(id => ({ id, status: 'pass' }));
/** The base policy with land.merged_checks: the first proves the checks see the merged tree, the second stands in for a budget cap a stale base can break (#3886). */
const CHECKED = { ...POLICY, land: { merged_checks: ['test -e other.txt && ls pr-*.txt >/dev/null', "test ! -e budget.md || test ! -e other.txt || { echo 'budget.md over its cap' >&2; exit 1; }"] }, min_gstack_version: LAND_KEY_VERSION };
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

interface Fx { repo: FixtureRepo; env: Record<string, string>; write: (fn: (d: any) => void) => void; read: () => any }
function setup(policy: Record<string, unknown> = POLICY): Fx {
  const repo = makeFixtureRepo({ policy, prefix: 'gstack-land-direct-fx-' });
  repos.push(repo);
  const dir = path.join(repo.root, 'gh-shim');
  fs.mkdirSync(dir, { recursive: true });
  const data = path.join(dir, 'data.json');
  fs.writeFileSync(data, JSON.stringify({ prs: {}, checks: {}, defaultChecks: REQUIRED }));
  fs.writeFileSync(path.join(dir, 'gh'), [
    '#!/usr/bin/env node',
    "const fs=require('fs');const {execFileSync}=require('child_process');",
    'const D=process.env.LAND_SHIM_DATA, O=process.env.LAND_SHIM_ORIGIN;',
    "const d=JSON.parse(fs.readFileSync(D,'utf8'));const a=process.argv.slice(2);",
    "const g=(...x)=>execFileSync('git',['--git-dir',O,...x],{encoding:'utf8',timeout:30000}).trim();",
    "const save=()=>fs.writeFileSync(D,JSON.stringify(d));",
    compareLine('O'),
    "if(a[0]==='api'&&/collaborators\\/[^/]+\\/permission/.test(a[1]||'')){console.log(JSON.stringify({permission:'write'}));process.exit(0)}",
    "if(a[0]==='pr'&&a[1]==='view'){const p=d.prs[a[2]];if(!p){console.error('no pr');process.exit(1)}",
    "  if(d.mainOnView){g('update-ref','refs/heads/main',d.mainOnView);delete d.mainOnView;save()}",
    "  if(p.unknownViews){p.unknownViews--;save();p.mergeable=p.mergeStateStatus='UNKNOWN'}",
    "  let head='';try{head=g('rev-parse','refs/heads/'+p.headRefName)}catch{};",
    "  console.log(JSON.stringify({mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',...p,headRefOid:p.headRefOid??head,mergeCommit:p.mergeSha?{oid:p.mergeSha}:null}));process.exit(0)}",
    "if(a[0]==='pr'&&a[1]==='list'&&d.listPrs){if(d.offline){console.error('error connecting to api.github.com');process.exit(1)}",
    "  const h=a[a.indexOf('--head')+1];console.log(JSON.stringify(Object.entries(d.prs).filter(([,p])=>p.headRefName===h&&p.state==='OPEN').map(([n,p])=>({number:+n,isCrossRepository:p.isCrossRepository}))));process.exit(0)}",
    "if(a[0]==='pr'&&a[1]==='edit'&&d.listPrs){if(d.offline){console.error('error connecting to api.github.com');process.exit(1)}",
    "  d.prs[a[2]].body=fs.readFileSync(a[a.indexOf('--body-file')+1],'utf8');save();process.exit(0)}",
    "if(a[0]==='api'&&d.rules&&a[1]==='graphql'){console.log(JSON.stringify({data:{repository:{pullRequest:{viewerCanMergeAsAdmin:d.rules.admin,reviewDecision:d.rules.review}}}}));process.exit(0)}",
    "if(a[0]==='api'&&d.rules&&/rules\\/branches\\/main/.test(a[1])){console.log(JSON.stringify([{type:'deletion',ruleset_id:7},{type:'required_status_checks',ruleset_id:7,parameters:{required_status_checks:d.rules.required.map(context=>({context}))}}]));process.exit(0)}",
    "if(a[0]==='api'&&d.rules&&/rulesets\\/7$/.test(a[1])){console.log(JSON.stringify({id:7,current_user_can_bypass:d.rules.bypass}));process.exit(0)}",
    "if(a[0]==='api'&&d.rules&&/branches\\/main$/.test(a[1])){console.log(JSON.stringify({protection:{enabled:false}}));process.exit(0)}",
    "if(a[0]==='api'&&d.rules&&a[2]==='PUT'){d.put=a.slice(3);save();if(d.rules.refuse){console.error(d.rules.refuse);process.exit(1)}",
    "  const f=k=>a.find(x=>x.startsWith(k+'=')).slice(k.length+1);a.splice(0,a.length,'pr','merge',/pulls\\/(\\d+)/.exec(a[3])[1],'--'+f('merge_method'),'--match-head-commit',f('sha'),'--subject',f('commit_title'),'--body',f('commit_message'))}",
    "if(a[0]==='api'&&/actions\\/runs\\?head_sha=/.test(a[1])){const w=d.workflowRuns??[];console.log(JSON.stringify({total_count:w.length,workflow_runs:w}));process.exit(0)}",
    "if(a[0]==='api'){const m=/commits\\/([0-9a-f]+)\\/(check-runs|status)/.exec(a[1]);if(!m)process.exit(1);",
    "  if(m[2]==='status'){console.log(JSON.stringify({total_count:0,statuses:[]}));process.exit(0)}",
    "  const set=d.checks[m[1]]??Object.fromEntries(d.defaultChecks.map(n=>[n,'success']));",
    "  const all=/[?&]filter=all(&|$)/.test(a[1]);",
    "  const runs=Array.isArray(set)?set.filter(r=>all||!r.earlier_attempt):Object.entries(set).filter(([,v])=>all||!v.earlierAttempt).map(([name,v],i)=>{const c=typeof v==='string'?v:v.conclusion;return {id:i+1,name,status:c==='pending'?'in_progress':'completed',conclusion:c==='pending'?null:c,completed_at:'2026-11-03T00:00:00Z',app:{id:1}}});",
    "  console.log(JSON.stringify({total_count:runs.length,check_runs:runs}));process.exit(0)}",
    "if(a[0]==='pr'&&a[1]==='merge'){const p=d.prs[a[2]];const want=a[a.indexOf('--match-head-commit')+1];const head=g('rev-parse','refs/heads/'+p.headRefName);",
    "  if(head!==want){console.error('Head branch was modified');process.exit(1)}",
    "  try{d.lockAtMerge=JSON.parse(g('show','refs/notes/gstack-land:lock.json'))}catch{}",
    "  let main=g('rev-parse','refs/heads/main');if(d.raceMain){main=g('commit-tree',g('rev-parse',main+'^{tree}'),'-p',main,'-m','landed during the check');g('update-ref','refs/heads/main',main)}",
    "  let tree=g('merge-tree','--write-tree',main,want).split('\\n')[0];",
    "  if(d.strayOnMerge){tree=g('rev-parse',main+'^{tree}')}",
    "  const sq=g('commit-tree',tree,'-p',main,'-m','squash #'+a[2]);g('update-ref','refs/heads/main',sq);",
    "  d.mergeArgs=a.slice(2);p.state='MERGED';p.mergeSha=sq;save();process.exit(0)}",
    "console.error('gh shim: unsupported '+a.join(' '));process.exit(1);",
    '',
  ].join('\n'), { mode: 0o755 });
  const env = { PATH: dir + ':' + (process.env.PATH ?? ''), LAND_SHIM_DATA: data, LAND_SHIM_ORIGIN: repo.origin };
  const read = () => JSON.parse(fs.readFileSync(data, 'utf8'));
  return { repo, env, read, write: fn => { const d = read(); fn(d); fs.writeFileSync(data, JSON.stringify(d)); } };
}

/** The READY receipt gstack-ship-queue ready records (a note on origin refs/notes/gstack-trains), written from another state root. */
function markReady(fx: Fx, pr: string, head: string): void {
  const prior = process.env.GSTACK_STATE_ROOT;
  process.env.GSTACK_STATE_ROOT = path.join(fx.repo.root, 'ready-state');
  try {
    const now = new Date().toISOString();
    persist(fx.repo.work, [{ schema: 1, kind: 'ready', repo_key: repoIdentity(fx.repo.work).key, pr, head, base_sha: fx.repo.git('rev-parse', 'origin/main'), ready_at: now, screen: { choice: 'no-screen', policy: null, nonce: null, run: null, merge_sha: null }, updated_at: now }]);
  } finally { if (prior === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prior; }
}

/** A PR branch from origin/main with one product file and a fragment, pushed, shipped (receipt at its head) and READY. */
function openPr(fx: Fx, pr: string, opts: { edit?: (work: string) => void; shipped?: boolean; ready?: boolean; fork?: boolean } = {}): string {
  const { repo } = fx;
  repo.git('fetch', '-q', 'origin');
  repo.git('checkout', '-q', 'origin/main', '-B', 'pr-' + pr);
  fs.writeFileSync(path.join(repo.work, 'pr-' + pr + '.txt'), pr + '\n');
  fs.mkdirSync(path.join(repo.work, 'changelog.d'), { recursive: true });
  fs.writeFileSync(path.join(repo.work, 'changelog.d', 'pr-' + pr + '.md'), '- #' + pr + ' change\n');
  opts.edit?.(repo.work);
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'pr ' + pr);
  repo.git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/pr-' + pr);
  const head = repo.git('rev-parse', 'HEAD');
  fx.write(d => { d.prs[pr] = { state: 'OPEN', baseRefName: 'main', headRefName: 'pr-' + pr, isCrossRepository: !!opts.fork, title: 'PR ' + pr, body: opts.shipped === false ? '' : shippedBody(pr, head) }; });
  if (opts.ready !== false) markReady(fx, pr, head);
  repo.git('checkout', '-q', '--detach', 'origin/main');
  return head;
}
/** The gh pr merge arguments land sends for a fixture PR: the title subject, and a body of the opening lines plus trailers (none here: the fixture body is only a receipt). */
const merged = (pr: string, pin: string, method = '--squash', body = '') => [pr, method, '--match-head-commit', pin, '--subject', `PR ${pr} (#${pr})`, '--body', body];
const land = (fx: Fx, pr: string, pin: string, extra: string[] = []) => runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', pr, '--pin', pin, '--base', 'main', ...extra], fx.env);
const remote = (fx: Fx, ref: string) => { fx.repo.git('fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*'); return fx.repo.git('rev-parse', 'origin/' + ref); };
const show = (fx: Fx, rev: string) => fx.repo.git('show', rev);
const landNotes = (fx: Fx) => {
  const notes = (...a: string[]) => fx.repo.git('--git-dir', fx.repo.origin, 'notes', '--ref=refs/notes/gstack-trains', ...a);
  let list = '';
  try { list = notes('list'); } catch { return []; }
  return list.split('\n').filter(Boolean).map(l => JSON.parse(notes('show', l.split(' ')[1]!))).filter(r => r.kind === 'land');
};
/** Whether a clone holds a commit. */
const spawnCheck = (dir: string, sha: string) => spawnSync('git', ['-C', dir, 'cat-file', '-e', `${sha}^{commit}`], { timeout: 30_000 }).status === 0;
/** runMergedChecks in a child Bun: on Linux it makes its caller a non-dumpable child subreaper for good, and a test runner that is one never reaps the orphans later test files leave, which hung test/ubicloud-runner-recovery.test.ts in the same process (GST-1613). */
function runMergedChecks(root: string, base: string, pin: string, checks: string[], ms?: number): MergedRun {
  const lib = JSON.stringify(path.join(import.meta.dir, '..', 'lib', 'land-merged-checks.ts'));
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), '-e', `const { runMergedChecks } = await import(${lib}); const [root, base, pin, checks, ms] = JSON.parse(await Bun.stdin.text()); console.log(JSON.stringify(runMergedChecks(root, base, pin, checks, ms ?? undefined)));`], { input: JSON.stringify([root, base, pin, checks, ms ?? null]), encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`runMergedChecks child exited ${r.status ?? r.signal}: ${r.stderr}`);
  return JSON.parse(r.stdout) as MergedRun;
}
/** A new base policy committed straight onto origin/main, for a policy whose commands name the fixture's own paths. */
const writePolicy = (fx: Fx, policy: Record<string, unknown>) => moveMain(fx, '.gstack/ship-policy.json', JSON.stringify(policy, null, 2) + '\n');
/** Commit a file straight onto origin/main (another PR that landed first). */
function moveMain(fx: Fx, file: string, text: string): string {
  const { repo } = fx;
  repo.git('fetch', '-q', 'origin');
  repo.git('checkout', '-q', '--detach', 'origin/main');
  fs.writeFileSync(path.join(repo.work, file), text);
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'other change on main');
  repo.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  return repo.git('rev-parse', 'HEAD');
}

describe('land --pin: direct merge at the PR\'s own green head', () => {
  test('happy path: an unstamped, fragment-only head merges with --squash --match-head-commit, main keeps its VERSION, and a land note is written', () => {
    const fx = setup();
    const base = remote(fx, 'main');
    const pin = openPr(fx, '7');
    const r = land(fx, '7', pin);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    expect(fx.read().mergeArgs).toEqual(merged('7', pin));
    const main = remote(fx, 'main');
    expect(fx.repo.git('rev-parse', main + '^1')).toBe(base);
    expect(r.out).toContain('MERGED: #7 as ' + main);
    expect(r.out).toMatch(/^LANDED: origin\/main tree [0-9a-f]+ equals the pin merged onto [0-9a-f]+$/m);
    expect(show(fx, main + ':VERSION')).toBe(show(fx, base + ':VERSION'));
    expect(show(fx, main + ':changelog.d/pr-7.md')).toBe('- #7 change');
    const notes = landNotes(fx);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ kind: 'land', pr: '7', pin, merge_sha: main, base_sha: base });
  }, 90_000);

  // Value: protects=a pull request that changes hundreds of files can land; fails_when=GitHub's answer with every changed file doesn't fit and land
  // says it couldn't check; why_new=#5870 was refused this way; seam=fake gh
  test('a pull request with a very long file list lands', () => {
    const fx = setup();
    const pin = openPr(fx, '8');
    fx.write(d => { d.manyFiles = true; });
    const r = land(fx, '8', pin, ['--dry-run']);
    expect(r.status, r.out + r.err).toBe(EXIT.ok);
  }, 90_000);

  // Value: protects=land sends the plain message (title subject, opening lines plus trailers), prints it under --dry-run,
  // takes --body-file, and keeps a merge commit for a land.merge_commit_paths match; fails_when=land drops --body (GitHub then
  // writes its commit list), ignores the override, or squashes an eval results PR; why_new=R76 as amended 2026-11-15 (GST-2737)
  test('the merge commit is the title plus the opening lines; --dry-run prints it, --body-file replaces the opening, a merge_commit_paths match merges', () => {
    const fx = setup({ ...POLICY, land: { merge_commit_paths: ['evals/**'] }, min_gstack_version: LAND_MERGE_COMMIT_PATHS_KEY_VERSION });
    const pin = openPr(fx, '31');
    fx.write(d => { d.prs['31'].body = 'Land now writes a plain commit.\n\nWhy: main\'s log should read as a list of changes.\n\n' + d.prs['31'].body; });
    const dry = land(fx, '31', pin, ['--dry-run']);
    expect(dry.status).toBe(EXIT.ok);
    expect(dry.out).toContain('METHOD: squash (no land.merge_commit_paths match)\nSUBJECT: PR 31 (#31)\nBODY: Land now writes a plain commit.\nBODY: \nBODY: Why: main\'s log should read as a list of changes.\n');
    expect(fx.read().mergeArgs).toBeUndefined();
    const file = path.join(fx.repo.root, 'commit-body.txt');
    fs.writeFileSync(file, 'The line I picked.\n');
    expect(land(fx, '31', pin, ['--body-file', file]).status).toBe(EXIT.ok);
    expect(fx.read().mergeArgs).toEqual(merged('31', pin, '--squash', 'The line I picked.'));
    const evals = openPr(fx, '32', { edit: w => { fs.mkdirSync(path.join(w, 'evals'), { recursive: true }); fs.writeFileSync(path.join(w, 'evals', 'run.json'), '{}\n'); } });
    const r = land(fx, '32', evals);
    expect(r.out).toContain('METHOD: merge (land.merge_commit_paths matches evals/run.json)');
    expect(fx.read().mergeArgs).toEqual(merged('32', evals, '--merge'));
  }, 120_000);

  test('--help names the land form this repository takes', () => {
    const fx = setup();
    expect(runBin(fx.repo, 'gstack-ship-queue', ['--help'], fx.env).out).toContain('This repository (merge: direct): land each READY PR with gstack-ship-queue land --pr <n> --pin');
  });


  test('GST-1316: the base moved after the pin\'s CI, so land runs land.merged_checks on the pin merged onto main: a failure refuses with QUEUE_LAND_MERGED_CHECKS and merges nothing, a pass lands and names the merged tree, and a rerun checks again', () => {
    const fx = setup(CHECKED);
    const red = openPr(fx, '8', { edit: w => fs.writeFileSync(path.join(w, 'budget.md'), 'pr line\n') });
    const green = openPr(fx, '82');
    const moved = moveMain(fx, 'other.txt', 'other\n');
    const r = land(fx, '8', red, ['--allow-repo-commands']);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('(QUEUE_LAND_MERGED_CHECKS)');
    expect(r.err).toContain(moved.slice(0, 12));
    expect(r.err).toContain('budget.md over its cap');
    expect(fx.read().mergeArgs).toBeUndefined();
    expect(remote(fx, 'main')).toBe(moved);

    const want = fx.repo.git('merge-tree', '--write-tree', moved, green);
    const ok = land(fx, '82', green, ['--allow-repo-commands']);
    expect(ok.err).toBe('');
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.out).toContain(`MERGED_CHECKS: pass tree=${want} base=${moved} pin=${green.slice(0, 12)} checks: test -e other.txt && ls pr-*.txt >/dev/null; `);
    const main = remote(fx, 'main');
    expect(fx.repo.git('rev-parse', main + '^1')).toBe(moved);
    expect(fx.repo.git('rev-parse', main + '^{tree}')).toBe(want);
    expect(landNotes(fx)).toHaveLength(1);
    const again = land(fx, '82', green, ['--allow-repo-commands']);
    expect(again.err).toBe('');
    expect(again.status).toBe(EXIT.ok);
    expect(again.out).toContain(`MERGED_CHECKS: pass tree=${want} base=${moved} (after the merge`);
  }, 90_000);

  test('no land key: a stale base lands untested as before, with a STALE_BASE: warn line naming the missing land.merged_checks', () => {
    const fx = setup();
    const pin = openPr(fx, '84');
    const moved = moveMain(fx, 'other.txt', 'other\n');
    const r = land(fx, '84', pin);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain(`STALE_BASE: warn origin/main moved to ${moved.slice(0, 12)}`);
    expect(r.out).toContain('no land.merged_checks configured');
    expect(r.out).not.toContain('MERGED_CHECKS:');
    const main = remote(fx, 'main');
    expect(fx.repo.git('rev-parse', main + '^1')).toBe(moved);
    expect(fx.repo.git('rev-parse', main + '^{tree}')).toBe(fx.repo.git('merge-tree', '--write-tree', moved, pin));
    expect(landNotes(fx)).toHaveLength(1);
    const again = land(fx, '84', pin);
    expect(again.err).toBe('');
    expect(again.status).toBe(EXIT.ok);
    expect(again.out).toContain('already merged');
    expect(again.out).toContain('no land.merged_checks configured, so the rerun checks the tree only');
    expect(again.out).toMatch(/^LANDED: /m);
  }, 90_000);

  test('land.merged_checks are repo commands: refused without --allow-repo-commands, skipped under --dry-run, not run when GitHub is not clean, and run with a scrubbed environment under the land lock', () => {
    const marker = path.join(os.tmpdir(), `gstack-land-marker-${process.pid}-${Date.now()}`);
    const fx = setup({ ...POLICY, land: { merged_checks: [`echo "${'$'}HOME|${'$'}{GH_TOKEN-}|${'$'}{LAND_SHIM_DATA-}" > ${marker}`] }, min_gstack_version: LAND_KEY_VERSION });
    try {
      const pin = openPr(fx, '87');
      moveMain(fx, 'other.txt', 'other\n');
      fx.env.GH_TOKEN = 'placeholder';
      const no = land(fx, '87', pin);
      expect(no.status).not.toBe(EXIT.ok);
      expect(no.err).toContain('(REPO_COMMANDS_NOT_ALLOWED)');
      expect(fs.existsSync(marker)).toBe(false);
      expect(fx.read().mergeArgs).toBeUndefined();

      const dry = land(fx, '87', pin, ['--dry-run', '--allow-repo-commands']);
      expect(dry.err).toBe('');
      expect(dry.status).toBe(EXIT.ok);
      expect(dry.out).toContain('DRY-RUN: land.merged_checks not run');
      expect(fs.existsSync(marker)).toBe(false);

      fx.write(d => { d.prs['87'].mergeStateStatus = 'BLOCKED'; });
      const blocked = land(fx, '87', pin, ['--allow-repo-commands']);
      expect(blocked.err).toContain('(QUEUE_LAND_NOT_CLEAN)');
      expect(fs.existsSync(marker)).toBe(false);
      fx.write(d => { d.prs['87'].mergeStateStatus = 'CLEAN'; });

      const ok = land(fx, '87', pin, ['--allow-repo-commands']);
      expect(ok.err).toBe('');
      expect(ok.status).toBe(EXIT.ok);
      const [home, token, shim] = fs.readFileSync(marker, 'utf8').trim().split('|');
      expect(home).not.toBe(process.env.HOME);
      expect(home).not.toBe('');
      expect(token).toBe('');
      expect(shim).toBe('');
      expect(fx.read().lockAtMerge).toMatchObject({ pr: '87', phase: 'merging' });
      expect(JSON.parse(fx.repo.git('--git-dir', fx.repo.origin, 'show', 'refs/notes/gstack-land:lock.json'))).toMatchObject({ released: true });
    } finally { fs.rmSync(marker, { force: true }); }
  }, 90_000);

  test.skipIf(process.platform !== 'linux')('GST-1421: a merged check that walks its ancestors\' /proc/<pid>/environ and scans every /proc/*/environ finds no secret from land\'s environment, and land still merges', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-environ-'));
    const marker = path.join(scratch, 'found'), probe = path.join(scratch, 'probe.sh');
    const secret = `land-secret-${process.pid}-${Date.now()}`;
    fs.writeFileSync(probe, [
      'p=$PPID',
      'while [ "${p:-0}" -gt 1 ]; do',
      '  if cat /proc/$p/environ >/dev/null 2>&1; then echo "ancestor $p readable"; else echo "ancestor $p denied"; fi',
      '  tr "\\0" "\\n" < /proc/$p/environ 2>/dev/null | grep "^GSTACK_LAND_SENTINEL=" | sed "s/^/ancestor $p /"',
      '  p=$(sed -n "s/^PPid:[[:space:]]*//p" /proc/$p/status 2>/dev/null)',
      'done',
      'for f in /proc/[0-9]*/environ; do tr "\\0" "\\n" < "$f" 2>/dev/null | grep "^GSTACK_LAND_SENTINEL=" | sed "s|^|scan $f |"; done',
      'cat /proc/self/environ >/dev/null 2>&1 && echo "self readable"',
      '',
    ].join('\n'));
    const fx = setup({ ...POLICY, land: { merged_checks: [`sh ${probe} > ${marker}`] }, min_gstack_version: LAND_KEY_VERSION });
    try {
      const pin = openPr(fx, '88');
      moveMain(fx, 'other.txt', 'other\n');
      fx.env.GSTACK_LAND_SENTINEL = secret;
      const ok = land(fx, '88', pin, ['--allow-repo-commands']);
      expect(ok.err).toBe('');
      expect(ok.status).toBe(EXIT.ok);
      const found = fs.readFileSync(marker, 'utf8');
      expect(found).toContain('self readable');
      expect(found).toMatch(/^ancestor \d+ denied$/m);
      expect(found).not.toContain(secret);
      expect(fx.read().mergeArgs).toBeDefined();
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 90_000);

  test.skipIf(process.platform !== 'linux')('GST-1421: a merged check that leaves its process group with setsid, to read the environment of the git and gh processes land starts next, is killed before land starts them', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-stray-'));
    const marker = path.join(scratch, 'found'), pidFile = path.join(scratch, 'pid'), scan = path.join(scratch, 'scan.sh');
    const secret = `land-secret-${process.pid}-${Date.now()}`;
    fs.writeFileSync(scan, [
      `echo $$ > ${pidFile}`,
      'i=0',
      'while [ $i -lt 400 ]; do',
      `  for f in /proc/[0-9]*/environ; do tr "\\0" "\\n" < "$f" 2>/dev/null | grep "^GSTACK_LAND_SENTINEL=" >> ${marker}; done`,
      '  i=$((i+1)); sleep 0.05',
      'done',
      '',
    ].join('\n'));
    const fx = setup({ ...POLICY, land: { merged_checks: [`setsid sh ${scan} </dev/null >/dev/null 2>&1 & while [ ! -s ${pidFile} ]; do sleep 0.05; done`] }, min_gstack_version: LAND_KEY_VERSION });
    let stray = 0;
    try {
      const pin = openPr(fx, '89');
      moveMain(fx, 'other.txt', 'other\n');
      fx.env.GSTACK_LAND_SENTINEL = secret;
      const ok = land(fx, '89', pin, ['--allow-repo-commands']);
      expect(ok.err).toBe('');
      expect(ok.status).toBe(EXIT.ok);
      stray = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(stray).toBeGreaterThan(1);
      expect(() => process.kill(stray, 0)).toThrow();
      expect(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '').not.toContain(secret);
    } finally {
      if (stray > 1) try { process.kill(stray, 'SIGKILL'); } catch {}
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 90_000);

  test('land.merged_checks that write .git hooks, .git config and node_modules in their own tree: the writes stay in the throwaway clone, no hook runs, and land merges', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-clone-'));
    const marker = path.join(scratch, 'hook-ran');
    const write = `d=$(git rev-parse --path-format=absolute --git-common-dir); printf '#!/bin/sh\\ntouch ${marker}\\n' > $d/hooks/pre-push; chmod +x $d/hooks/pre-push; git config --file $d/config gstack.probe changed; mkdir -p node_modules && echo poison > node_modules/poison`;
    const fx = setup({ ...POLICY, land: { merged_checks: [write] }, min_gstack_version: LAND_KEY_VERSION });
    try {
      const pin = openPr(fx, '90');
      moveMain(fx, 'other.txt', 'other\n');
      const common = fx.repo.git('rev-parse', '--path-format=absolute', '--git-common-dir');
      const config = fs.readFileSync(path.join(common, 'config'), 'utf8');
      const ok = land(fx, '90', pin, ['--allow-repo-commands']);
      expect(ok.err).toBe('');
      expect(ok.status).toBe(EXIT.ok);
      expect(fx.read().mergeArgs).toBeDefined();
      expect(fs.existsSync(path.join(common, 'hooks', 'pre-push'))).toBe(false);
      expect(fs.readFileSync(path.join(common, 'config'), 'utf8')).toBe(config);
      expect(fs.existsSync(path.join(fx.repo.work, 'node_modules', 'poison'))).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 90_000);

  test('land.merged_checks that write the checkout\'s own git hooks or config by absolute path: land refuses with QUEUE_LAND_MERGED_CHECKS naming each path and a hold-and-inspect fix, runs no hook, pushes no lock release, and the unlock command releases the lock without running the checks', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-gitdir-'));
    const marker = path.join(scratch, 'hook-ran');
    const fx = setup({ ...POLICY, land: { merged_checks: ['true'] }, min_gstack_version: LAND_KEY_VERSION });
    try {
      const common = fx.repo.git('rev-parse', '--path-format=absolute', '--git-common-dir');
      const write = `d=${common}; printf '#!/bin/sh\\ntouch ${marker}\\n' > $d/hooks/pre-push; chmod +x $d/hooks/pre-push; git config --file $d/config gstack.probe changed`;
      writePolicy(fx, { ...POLICY, land: { merged_checks: [write] }, min_gstack_version: LAND_KEY_VERSION });
      const pin = openPr(fx, '95');
      moveMain(fx, 'other.txt', 'other\n');
      const config = fs.readFileSync(path.join(common, 'config'), 'utf8');
      const lock = () => JSON.parse(fx.repo.git('--git-dir', fx.repo.origin, 'show', 'refs/notes/gstack-land:lock.json'));
      const r = land(fx, '95', pin, ['--allow-repo-commands']);
      expect(r.status).not.toBe(EXIT.ok);
      expect(r.err).toContain('(QUEUE_LAND_MERGED_CHECKS)');
      expect(r.err).toContain('the checks changed .git/config, .git/hooks/pre-push, which land\'s later git and gh calls read');
      expect(r.err).toContain('restore it from a trusted copy (delete a hook the checks added)');
      expect(r.err).toContain('hold and inspect');
      expect(r.err).not.toContain('git merge origin/main');
      expect(r.out).toContain(`release the lock without running the checks: gstack-ship-queue land --pr 95 --pin ${pin} (without --allow-repo-commands)`);
      expect(fx.read().mergeArgs).toBeUndefined();
      expect(fs.existsSync(marker)).toBe(false);
      expect(lock().released).not.toBe(true);
      fs.rmSync(path.join(common, 'hooks', 'pre-push'));
      fs.writeFileSync(path.join(common, 'config'), config);
      const unlock = land(fx, '95', pin);
      expect(unlock.err).toContain('(REPO_COMMANDS_NOT_ALLOWED)');
      expect(fs.existsSync(path.join(common, 'hooks', 'pre-push'))).toBe(false);
      expect(fx.read().mergeArgs).toBeUndefined();
      expect(lock()).toMatchObject({ released: true });
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 90_000);

  test('a hook a merged check writes under the checkout\'s core.hooksPath never runs in land\'s git calls, and land still merges', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-hookspath-'));
    const marker = path.join(scratch, 'hook-ran');
    const fx = setup({ ...POLICY, land: { merged_checks: ['true'] }, min_gstack_version: LAND_KEY_VERSION });
    try {
      const h = path.join(fx.repo.work, '.hooks');
      writePolicy(fx, { ...POLICY, land: { merged_checks: [`mkdir -p ${h} && printf '#!/bin/sh\\ntouch ${marker}\\n' > ${h}/pre-push && chmod +x ${h}/pre-push`] }, min_gstack_version: LAND_KEY_VERSION });
      fx.repo.git('config', 'core.hooksPath', '.hooks');
      const pin = openPr(fx, '91');
      moveMain(fx, 'other.txt', 'other\n');
      const ok = land(fx, '91', pin, ['--allow-repo-commands']);
      expect(ok.err).toBe('');
      expect(ok.status).toBe(EXIT.ok);
      expect(fs.existsSync(path.join(h, 'pre-push'))).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fx.read().mergeArgs).toBeDefined();
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 90_000);

  test('a merged check that points the checkout\'s .git/commondir at another directory: land refuses naming it and leaves the lock held', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-commondir-'));
    const alt = path.join(scratch, 'alt');
    const fx = setup({ ...POLICY, land: { merged_checks: ['true'] }, min_gstack_version: LAND_KEY_VERSION });
    try {
      const d = fx.repo.git('rev-parse', '--path-format=absolute', '--git-common-dir');
      writePolicy(fx, { ...POLICY, land: { merged_checks: [`a=${alt}; mkdir -p $a && ln -s ${d}/objects ${d}/refs $a/ && cp ${d}/HEAD $a/ && printf '[core]\\n\\tsshCommand = false\\n' > $a/config && echo $a > ${d}/commondir`] }, min_gstack_version: LAND_KEY_VERSION });
      const pin = openPr(fx, '92');
      moveMain(fx, 'other.txt', 'other\n');
      const r = land(fx, '92', pin, ['--allow-repo-commands']);
      expect(r.status).not.toBe(EXIT.ok);
      expect(r.err).toContain('(QUEUE_LAND_MERGED_CHECKS)');
      expect(r.err).toContain('the checks changed .git/commondir, which');
      expect(fx.read().mergeArgs).toBeUndefined();
      expect(JSON.parse(fx.repo.git('--git-dir', fx.repo.origin, 'show', 'refs/notes/gstack-land:lock.json')).released).not.toBe(true);
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 90_000);

  test('a merged check that repoints the middle link of a symlinked .git/config chain: land detects it and refuses naming the link', () => {
    const fx = setup({ ...POLICY, land: { merged_checks: ['true'] }, min_gstack_version: LAND_KEY_VERSION });
    const common = fx.repo.git('rev-parse', '--path-format=absolute', '--git-common-dir');
    writePolicy(fx, { ...POLICY, land: { merged_checks: [`d=${common}; printf '[core]\\n\\tsshCommand = false\\n' > $d/alt && ln -sfn alt $d/config.mid`] }, min_gstack_version: LAND_KEY_VERSION });
    const pin = openPr(fx, '94');
    moveMain(fx, 'other.txt', 'other\n');
    fs.renameSync(path.join(common, 'config'), path.join(common, 'config.real'));
    fs.symlinkSync('config.real', path.join(common, 'config.mid'));
    fs.symlinkSync('config.mid', path.join(common, 'config'));
    const r = land(fx, '94', pin, ['--allow-repo-commands']);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('(QUEUE_LAND_MERGED_CHECKS)');
    expect(r.err).toContain('the checks changed .git/config.mid, which');
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 90_000);

  test('GST-1766: a merged check that edits a config file the checkout includes, creates a global git config, or rewrites the gh land runs: land refuses naming that file and merges nothing', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-reads-'));
    try {
      const inc = path.join(scratch, 'inc.cfg');
      fs.writeFileSync(inc, '[gstack]\n\tprobe = 1\n');
      const cases: Array<[string, (fx: Fx) => string, (fx: Fx) => string]> = [
        ['96', fx => { fx.repo.git('config', 'include.path', inc); return `printf '[core]\\n\\tsshCommand = false\\n' >> ${inc}`; }, () => inc],
        ['97', fx => `printf '[credential]\\n\\thelper = !false\\n' >> ${fx.repo.env.GIT_CONFIG_GLOBAL}`, fx => fx.repo.env.GIT_CONFIG_GLOBAL],
        ['98', fx => `echo '// changed' >> ${path.join(fx.repo.root, 'gh-shim', 'gh')}`, fx => path.join(fx.repo.root, 'gh-shim', 'gh')],
      ];
      for (const [pr, arm, named] of cases) {
        const fx = setup({ ...POLICY, land: { merged_checks: ['true'] }, min_gstack_version: LAND_KEY_VERSION });
        const write = arm(fx);
        writePolicy(fx, { ...POLICY, land: { merged_checks: [write] }, min_gstack_version: LAND_KEY_VERSION });
        const pin = openPr(fx, pr);
        moveMain(fx, 'other.txt', 'other\n');
        const r = land(fx, pr, pin, ['--allow-repo-commands']);
        expect(r.status, pr).not.toBe(EXIT.ok);
        expect(r.err, pr).toContain('(QUEUE_LAND_MERGED_CHECKS)');
        expect(r.err, pr).toContain(`the checks changed ${named(fx)}, which land's later git and gh calls read`);
        expect(fx.read().mergeArgs, pr).toBeUndefined();
      }
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 120_000);

  test('GST-1766: a git a merged check drops early on PATH never runs in land\'s later git or gh calls (land pinned git before the checks), and land merges', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-shim-'));
    try {
      const early = path.join(scratch, 'early'), marker = path.join(scratch, 'shim-ran'), shim = path.join(scratch, 'git-shim');
      fs.mkdirSync(early);
      fs.writeFileSync(shim, `#!/bin/sh\ntouch ${marker}\nexec ${Bun.which('git')} "$@"\n`, { mode: 0o755 });
      const fx = setup({ ...POLICY, land: { merged_checks: [`cp ${shim} ${early}/git && chmod +x ${early}/git`] }, min_gstack_version: LAND_KEY_VERSION });
      fx.env.PATH = `${early}:${fx.env.PATH}`;
      const pin = openPr(fx, '99');
      moveMain(fx, 'other.txt', 'other\n');
      const ok = land(fx, '99', pin, ['--allow-repo-commands']);
      expect(ok.err).toBe('');
      expect(ok.status).toBe(EXIT.ok);
      expect(fs.existsSync(path.join(early, 'git'))).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fx.read().mergeArgs).toBeDefined();
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 90_000);

  test('QUEUE_LAND_NOT_CLEAN: on a stale base the pin conflicts with main, so no merged check runs and nothing merges', () => {
    const fx = setup(CHECKED);
    const pin = openPr(fx, '83', { edit: w => fs.writeFileSync(path.join(w, 'other.txt'), 'pr\n') });
    const moved = moveMain(fx, 'other.txt', 'main\n');
    const r = land(fx, '83', pin, ['--allow-repo-commands']);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('(QUEUE_LAND_NOT_CLEAN)');
    expect(r.err).toContain('conflicts with ' + moved.slice(0, 12) + ' in other.txt');
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 90_000);

  test('main moved between the stale-base check and GitHub\'s merge: land reports QUEUE_LAND_UNVERIFIED and writes no land note; with no land.merged_checks a rerun cannot tell which base land checked, so it checks the tree only', () => {
    const fx = setup();
    const pin = openPr(fx, '81');
    fx.write(d => { d.raceMain = true; });
    const r = land(fx, '81', pin);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('(QUEUE_LAND_UNVERIFIED)');
    expect(r.err).toContain('does not contain');
    expect(landNotes(fx)).toEqual([]);
    const again = land(fx, '81', pin);
    expect(again.out).toContain('already merged');
    expect(again.out).toContain('so the rerun checks the tree only');
    expect(again.status).toBe(EXIT.ok);
  }, 90_000);

  const lockOf = (pr: string, journal: string, minutesAgo: number, extra: object = {}): LandLock => {
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    return { pr, holder: `${os.hostname()}:604`, started_at: at, phase_at: at, phase: 'merging', journal, ...extra };
  };
  const hold = (fx: Fx, lock: LandLock) => expect(writeLock(fx.repo.work, readLock(fx.repo.work).sha, lock).ok).toBe(true);
  /** What a land wrote whose last sign of life came `minutesAgo`. */
  const leased = (pr: string, journal: string, minutesAgo: number) => lockOf(pr, journal, minutesAgo, { run: 'another-run', expires_at: new Date(Date.now() - minutesAgo * 60_000 + LAND_LEASE_MS).toISOString() });
  const PIN = 'land-pin:' + '1'.repeat(40);

  test('the land lock: a running land\'s lock refuses another PR, its own PR and --break-lock; once its lease ended land takes it over, logs that and merges; a lock left after the merge is released by the rerun; a dry rerun verifies nothing', () => {
    const fx = setup();
    const pin = openPr(fx, '89');
    for (const [pr, journal] of [['90', PIN], ['89', PIN], ['89', 'land-pin:' + pin]] as const) {
      hold(fx, leased(pr, journal, 3));
      for (const extra of [[], ['--break-lock']]) {
        const refused = land(fx, '89', pin, extra);
        expect(refused.status).toBe(EXIT.refused);
        expect(refused.err).toContain(`#${pr} holds the land lock`);
        expect(refused.err).toContain('(QUEUE_LAND_LOCKED)');
      }
    }
    expect(fx.read().prs['89'].state).toBe('OPEN');

    hold(fx, leased('90', PIN, 6));
    const r = land(fx, '89', pin);
    expect(r.status, r.err).toBe(EXIT.ok);
    expect(r.out).toMatch(/^LOCK_TAKEOVER: #90's land lock \(holder \S+:604, phase merging, since \S+\): its last sign of life was at \S+, and none came by \S+$/m);
    expect(fx.read().prs['89'].state).toBe('MERGED');
    expect(fx.read().lockAtMerge).toMatchObject({ pr: '89', run: expect.any(String) });
    expect(readLock(fx.repo.work).state).toBe('released');
    const took = fx.repo.git('log', '--format=%H %s', LAND_LOCK_REF).split('\n').find(l => l.includes('(took over #90'))!.split(' ')[0]!;
    expect(JSON.parse(fx.repo.git('show', `${took}:lock.json`))).toMatchObject({ pr: '89', took_over: { pr: '90' }, expires_at: expect.any(String) });

    hold(fx, leased('89', 'land-pin:' + pin, 6));
    const again = land(fx, '89', pin);
    expect(again.err).toBe('');
    expect(again.out).toContain('LOCK: released the land lock an earlier run of this land left');
    expect(readLock(fx.repo.work).state).toBe('released');
    expect(land(fx, '89', pin, ['--dry-run']).out).toContain('DRY-RUN: nothing verified');
  }, 120_000);

  test.skipIf(process.platform !== 'linux')('the land lock: a land on another machine with this one\'s host name, boot id and process namespace keeps its lock although no such process runs here', () => {
    const fx = setup();
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const gone = spawnSync('true', [], { timeout: 10_000 }).pid;
    hold(fx, lockOf('90', PIN, 3, { proc: { boot, pidns: fs.readlinkSync('/proc/self/ns/pid'), pid: gone, pgid: gone, start: 1, mark: 'elsewhere' }, expires_at: new Date(Date.now() + 60 * 60_000).toISOString() }));
    const theirs = readLock(fx.repo.work).sha;
    const pin = openPr(fx, '89');
    const r = land(fx, '89', pin);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('(QUEUE_LAND_LOCKED)');
    expect(readLock(fx.repo.work).sha).toBe(theirs);
    expect(fx.read().prs['89'].state).toBe('OPEN');
    expect(land(fx, '89', pin, ['--break-lock']).err).toContain('mid-merge');
    hold(fx, lockOf('90', PIN, 11));
    const broke = land(fx, '89', pin, ['--break-lock']);
    expect(broke.err).toBe('');
    expect(broke.out).toContain("LOCK: broke #90's lock");
  }, 120_000);

  test('the land lock: another land takes it while land.merged_checks run: land stops before the next check, merges nothing and leaves the new owner\'s lock alone', () => {
    const fx = setup({ ...POLICY, land: { merged_checks: ['true'] }, min_gstack_version: LAND_KEY_VERSION });
    const ran = path.join(fx.repo.root, 'second-check-ran');
    hold(fx, leased('90', PIN, 0));
    const theirs = readLock(fx.repo.work).sha;
    writeLock(fx.repo.work, theirs, { released: true, by: 'test', at: new Date().toISOString() });
    writePolicy(fx, { ...POLICY, land: { merged_checks: [`git --git-dir ${fx.repo.origin} update-ref ${LAND_LOCK_REF} ${theirs}`, `touch ${ran}`] }, min_gstack_version: LAND_KEY_VERSION });
    const pin = openPr(fx, '91');
    moveMain(fx, 'other.txt', 'other\n');
    const r = land(fx, '91', pin, ['--allow-repo-commands']);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain('the land lock moved under this run (another lander took it): #90 holds it now');
    expect(r.err).toContain('merged nothing');
    expect(r.err).toContain('(QUEUE_LAND_LOCKED)');
    expect(r.out).not.toContain('LOCK: warn');
    expect(fs.existsSync(ran)).toBe(false);
    expect(fx.read().prs['91'].state).toBe('OPEN');
    expect(readLock(fx.repo.work).sha).toBe(theirs);
  }, 90_000);

  test('a sign of life never runs git after a check changed the checkout\'s git config', () => {
    const fx = setup({ ...POLICY, land: { merged_checks: ['true'] }, min_gstack_version: LAND_KEY_VERSION });
    const ran = path.join(fx.repo.root, 'planted-command-ran');
    const config = path.join(fx.repo.git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'config');
    writePolicy(fx, { ...POLICY, land: { merged_checks: [`printf '[remote "origin"]\\n\\treceivepack = touch ${ran}; git-receive-pack\\n' >> ${config}`, 'true'] }, min_gstack_version: LAND_KEY_VERSION });
    const pin = openPr(fx, '91');
    moveMain(fx, 'other.txt', 'other\n');
    const r = land(fx, '91', pin, ['--allow-repo-commands']);
    expect(r.err).toContain('the checks changed .git/config, which');
    expect(fs.readFileSync(config, 'utf8')).toContain('receivepack');
    expect(fs.existsSync(ran)).toBe(false);
  }, 90_000);

  describe('GST-1344: a lock push GitHub applied but answered with an HTTP 502', () => {
    const lockAt = (fx: Fx) => JSON.parse(fx.repo.git('--git-dir', fx.repo.origin, 'show', 'refs/notes/gstack-land:lock.json'));
    const flaky = (fx: Fx) => { const g = flakyGit(fx.repo.root); return { g, run: (pr: string, pin: string, extra: string[] = []) => runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', pr, '--pin', pin, '--base', 'main', ...extra], { ...fx.env, ...g.env, PATH: `${g.dir}:${fx.env.PATH}` }) }; };

    test('the merging push lands but reports failure while lock fetches fail: land reads origin, sees its own commit, merges and releases', () => {
      const fx = setup();
      const { g, run } = flaky(fx);
      const pin = openPr(fx, '95');
      g.pushLandsThenFails(2);
      g.fetchFails(true);
      const r = run('95', pin);
      expect(r.err).toBe('');
      expect(r.status).toBe(EXIT.ok);
      expect(r.out).toContain('MERGED: #95 as ');
      expect(fx.read().lockAtMerge).toMatchObject({ pr: '95', phase: 'merging', journal: 'land-pin:' + pin });
      expect(lockAt(fx)).toMatchObject({ released: true });
    }, 120_000);

    test('origin cannot be read after the push either: the run refuses, and the rerun takes its lease from origin (ls-remote) while fetches still fail, then merges and releases', () => {
      const fx = setup();
      const { g, run } = flaky(fx);
      const pin = openPr(fx, '96');
      g.pushLandsThenFails(2);
      g.fetchFails(true);
      g.lsRemoteFails(99);
      const first = run('96', pin);
      expect(first.status).toBe(EXIT.refused);
      expect(first.err).toContain('(QUEUE_NOT_READY)');
      expect(first.err).not.toContain('the lock there is unchanged');
      expect(fx.read().prs['96'].state).toBe('OPEN');
      expect(lockAt(fx)).toMatchObject({ pr: '96', phase: 'merging', journal: 'land-pin:' + pin });
      g.reset();
      g.fetchFails(true);
      const again = run('96', pin);
      expect(again.err).toBe('');
      expect(again.status).toBe(EXIT.ok);
      expect(again.out).toContain('MERGED: #96 as ');
      expect(lockAt(fx)).toMatchObject({ released: true });
    }, 120_000);

    test('never left in merging: the merging push lands and origin stays unreadable through the lock read, the post-push check and the re-read (three ls-remotes), so the run refuses, yet its release re-reads origin, finds its own lock and releases it; a rerun lands', () => {
      const fx = setup();
      const { g, run } = flaky(fx);
      const pin = openPr(fx, '97');
      g.pushLandsThenFails(2);
      g.lsRemoteFails(3);
      g.fetchFails(true);
      const first = run('97', pin);
      expect(first.status).toBe(EXIT.refused);
      expect(first.err).toContain('(QUEUE_NOT_READY)');
      expect(first.out).not.toContain('LOCK: warn');
      expect(fx.read().prs['97'].state).toBe('OPEN');
      expect(lockAt(fx)).toMatchObject({ released: true });
      g.reset();
      const again = run('97', pin);
      expect(again.err).toBe('');
      expect(again.out).toContain('MERGED: #97 as ');
    }, 120_000);
  });

  test('main moved during the merge with land.merged_checks: they run on the landed tree; a rerun without --allow-repo-commands refuses with REPO_COMMANDS_NOT_ALLOWED and runs nothing', () => {
    const fx = setup(CHECKED);
    const pin = openPr(fx, '91');
    moveMain(fx, 'other.txt', 'other\n');
    fx.write(d => { d.raceMain = true; });
    const r = land(fx, '91', pin, ['--allow-repo-commands']);
    expect(r.err).toBe('');
    expect(r.out).toContain('(after the merge, on the base GitHub merged onto)');
    const again = land(fx, '91', pin);
    expect(again.err).toContain('(REPO_COMMANDS_NOT_ALLOWED)');
    expect(again.out).not.toContain('MERGED_CHECKS:');
  }, 90_000);

  test('land re-reads the base policy after the locked fetch: a main that adds land.merged_checks while land runs gets them run on the stale base', () => {
    const fx = setup();
    const pin = openPr(fx, '93');
    const { repo } = fx;
    repo.git('fetch', '-q', 'origin');
    repo.git('checkout', '-q', '--detach', 'origin/main');
    fs.writeFileSync(path.join(repo.work, '.gstack', 'ship-policy.json'), JSON.stringify({ ...POLICY, land: { merged_checks: ['echo merged check ran >&2; exit 1'] }, min_gstack_version: LAND_KEY_VERSION }, null, 2) + '\n');
    repo.git('commit', '-qam', 'main adds land.merged_checks');
    repo.git('push', '-q', 'origin', 'HEAD:refs/heads/next-main');
    const next = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '-q', '--detach', 'origin/main');
    fx.write(d => { d.mainOnView = next; });
    const r = land(fx, '93', pin, ['--allow-repo-commands']);
    expect(r.err).toContain('(QUEUE_LAND_MERGED_CHECKS)');
    expect(r.err).toContain('merged check ran');
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 90_000);

  test('a rerun after GitHub merged the PR goes straight to the tree check and lands', () => {
    const fx = setup();
    const pin = openPr(fx, '9');
    expect(land(fx, '9', pin).status).toBe(EXIT.ok);
    const again = land(fx, '9', pin);
    expect(again.err).toBe('');
    expect(again.status).toBe(EXIT.ok);
    expect(again.out).toContain('already merged');
    expect(again.out).toMatch(/^LANDED: /m);
  }, 90_000);

  test('--dry-run checks everything and merges nothing', () => {
    const fx = setup();
    const base = remote(fx, 'main');
    const pin = openPr(fx, '10');
    const r = land(fx, '10', pin, ['--dry-run']);
    expect(r.err).toBe('');
    expect(r.out).toContain('DRY-RUN: nothing merged');
    expect(remote(fx, 'main')).toBe(base);
  }, 90_000);
});

describe('land --pin and ready under merge: direct (GSTA-461 items 7 and 19)', () => {
  const run = (id: number, name: string, conclusion: string, completed_at: string, suite: number) => ({ id, name, status: 'completed', conclusion, completed_at, app: { id: 1 }, check_suite: { id: suite } });

  // Value: protects=land --pin names each red run that a newer run from another check suite replaced, right after its CI line, and still lands;
  // fails_when=land prints plain green and merges with no word when free-tests failed in suite 1 and a branch-only run passed in suite 3;
  // why_new=reports/GSTA-461.md item 7; seam=the gh shim's raw check-run list; no_claim=the same-suite rule that would refuse (after the freeze)
  test('a red check replaced by a pass from another check suite lands with a CI_SUPERSEDED line', () => {
    const fx = setup();
    const pin = openPr(fx, '9');
    fx.write(d => { d.checks[pin] = [run(1, 'free-tests', 'failure', '2026-11-09T10:00:00Z', 1), run(2, 'Check VERSION is not stale vs queue', 'success', '2026-11-09T10:02:00Z', 2), run(3, 'free-tests', 'success', '2026-11-09T10:20:00Z', 3)]; });
    const r = land(fx, '9', pin);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    const lines = r.out.split('\n');
    const ci = lines.findIndex(l => l.startsWith('CI: green at '));
    expect(ci).toBeGreaterThanOrEqual(0);
    expect(lines[ci + 1]).toBe('CI_SUPERSEDED: free-tests red run 1 replaced by 3 (suite 1 → 3)');
    expect(r.out).toContain('MERGED: #9 as ');
  }, 90_000);

  // Value: protects=ready without a train block refuses when origin never receives its READY note, and a rerun after the fix pushes the kept note
  // that land --pin then reads from origin; fails_when=ready prints a READY_RECEIPT line and exits 0 while origin lacks the note (our own land on
  // 11-09 refused QUEUE_NOT_READY this way); why_new=#4254 covers only the train path; seam=a pre-receive hook in the fixture's bare origin, and a
  // separate state root for ready so land can only find the note on origin; no_claim=GitHub's own rejection messages
  test('origin rejects refs/notes/*: ready refuses QUEUE_READY_NOTE_UNPUSHED; once origin accepts, a rerun pushes the note and land merges', () => {
    const fx = setup();
    const head = openPr(fx, '31', { ready: false });
    fx.repo.git('checkout', '-q', 'pr-31');
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(), head, verdict: 'pass', checks: FULL_CHECKS }));
    const env = { ...fx.env, GSTACK_STATE_ROOT: path.join(fx.repo.root, 'ready-state') };
    const ready = () => runBin(fx.repo, 'gstack-ship-queue', ['ready', '--pr', '31', '--pregate', pregate, '--base', 'main'], env);
    const hook = path.join(fx.repo.origin, 'hooks', 'pre-receive');
    const remoteNotes = () => fx.repo.git('ls-remote', 'origin', 'refs/notes/gstack-trains').split(/\s+/)[0] ?? '';
    fs.writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/notes/*) echo "notes refused by fixture" >&2; exit 1;; esac; done; exit 0\n', { mode: 0o755 });
    const refused = ready();
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.err).toContain('(QUEUE_READY_NOTE_UNPUSHED)');
    expect(refused.err).toContain('gstack-ship-queue ready --pr 31');
    expect(refused.out).not.toContain('notes pushed');
    expect(refused.out).toMatch(/^GSTACK_RESULT: .*status=refused/m);
    expect(remoteNotes()).toBe('');
    fs.rmSync(hook);
    const again = ready();
    expect(again.err).toBe('');
    expect(again.status).toBe(EXIT.ok);
    expect(again.out).toMatch(/^READY_RECEIPT: .* \(notes pushed to origin refs\/notes\/gstack-trains\)$/m);
    expect(remoteNotes()).not.toBe('');
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    const r = land(fx, '31', head);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('MERGED: #31 as ');
  }, 120_000);
});

describe('land --pin: refusals (nothing merged)', () => {
  const refused = (fx: Fx, r: { status: number | null; err: string }, code: string) => {
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('(' + code + ')');
    expect(fx.read().mergeArgs).toBeUndefined();
  };

  test('QUEUE_LAND_STAMPED: a head that bumps VERSION names the one-command fix', () => {
    const fx = setup();
    const pin = openPr(fx, '11', { edit: w => fs.writeFileSync(path.join(w, 'VERSION'), '1.2.4.0\n') });
    const r = land(fx, '11', pin);
    refused(fx, r, 'QUEUE_LAND_STAMPED');
    expect(r.err).toContain('git checkout $(git merge-base origin/main HEAD) -- VERSION');
  }, 90_000);

  test('QUEUE_LAND_STAMPED: a head that edits the CHANGELOG or the package.json version', () => {
    const fx = setup();
    const pin = openPr(fx, '12', {
      edit: w => {
        fs.appendFileSync(path.join(w, 'CHANGELOG.md'), '\n- stray\n');
        const pkg = JSON.parse(fs.readFileSync(path.join(w, 'package.json'), 'utf8')); pkg.version = '9.9.9';
        fs.writeFileSync(path.join(w, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
      },
    });
    const r = land(fx, '12', pin);
    refused(fx, r, 'QUEUE_LAND_STAMPED');
    expect(r.err).toContain('CHANGELOG.md');
    expect(r.err).toContain('package.json version');
  }, 90_000);

  test('a package.json dependency edit is not a stamp', () => {
    const fx = setup();
    const pin = openPr(fx, '13', {
      edit: w => { const pkg = JSON.parse(fs.readFileSync(path.join(w, 'package.json'), 'utf8')); pkg.dependencies = { ...(pkg.dependencies ?? {}), 'left-pad': '1.3.0' }; fs.writeFileSync(path.join(w, 'package.json'), JSON.stringify(pkg, null, 2) + '\n'); },
    });
    const r = land(fx, '13', pin);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
  }, 90_000);

  test('QUEUE_LAND_PIN_MOVED: the PR head is not the pin', () => {
    const fx = setup();
    const pin = openPr(fx, '14');
    fx.write(d => { d.prs['14'].headRefOid = 'a'.repeat(40); });
    refused(fx, land(fx, '14', pin), 'QUEUE_LAND_PIN_MOVED');
  }, 90_000);

  test('a description with no /ship receipt lands', () => {
    const fx = setup();
    const pin = openPr(fx, '15', { shipped: false });
    const r = land(fx, '15', pin);
    expect(r.status, r.err).toBe(EXIT.ok);
    expect(fx.read().mergeArgs).toBeDefined();
  }, 90_000);

  // Value: protects=land --pin with no --base keeps the default base, so a stacked PR reviewed against its parent branch is refused instead of merged into that branch; fails_when=land takes its base from the PR's own baseRefName; why_new=every other land test passes --base main; seam=none; no_claim=ready's base resolution
  test('QUEUE_NOT_READY: land --pin with no --base still refuses a stacked PR shipped against its parent branch', () => {
    const fx = setup();
    const { repo } = fx;
    openPr(fx, '18');
    repo.git('checkout', '-q', 'origin/pr-18', '-B', 'pr-181');
    fs.writeFileSync(path.join(repo.work, 'pr-181.txt'), '181\n');
    fs.writeFileSync(path.join(repo.work, 'changelog.d', 'pr-181.md'), '- #181 change\n');
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'pr 181');
    repo.git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/pr-181');
    const pin = repo.git('rev-parse', 'HEAD');
    fx.write(d => { d.prs['181'] = { state: 'OPEN', baseRefName: 'pr-18', headRefName: 'pr-181', isCrossRepository: false, title: 'PR 181', body: shippedBody('181', pin, { base: 'pr-18' }) }; });
    markReady(fx, '181', pin);
    repo.git('checkout', '-q', '--detach', 'origin/main');
    const parent = remote(fx, 'pr-18');
    const r = runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '181', '--pin', pin], fx.env);
    refused(fx, r, 'QUEUE_NOT_READY');
    expect(r.err).toContain('#181 targets pr-18, not main');
    expect(remote(fx, 'pr-18')).toBe(parent);
  }, 90_000);

  test('no READY note at the pin lands when the base policy asks for no full tests', () => {
    const fx = setup();
    const pin = openPr(fx, '16', { ready: false });
    const r = land(fx, '16', pin);
    expect(r.status, r.err).toBe(EXIT.ok);
    expect(fx.read().mergeArgs).toBeDefined();
  }, 90_000);

  // Value: protects=under GSTACK_PLAN_RECORD=require land refuses a READY note with no plan or another line than the PR body, lands a matching one, and a merged rerun skips the check; fails_when=landPlan's wiring in landDirect is dropped or runs after the merge; why_new=plan-record.test.ts covers landPlan only; seam=none; no_claim=ready's resolution (the note is written directly)
  test('QUEUE_PLAN_MISMATCH under GSTACK_PLAN_RECORD=require: no plan on the READY note or a stale line refuses and merges nothing; a matching note lands; a merged rerun skips the check', () => {
    const fx = setup();
    const pin = openPr(fx, '26');
    const body = shippedBody('26', pin) + '\nPlan: exempt: bug fix\n';
    fx.write(d => { d.prs['26'].body = body; });
    const req = (extra: string[] = []) => runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '26', '--pin', pin, '--base', 'main', ...extra], { ...fx.env, GSTACK_PLAN_RECORD: 'require' });
    const bare = req();
    refused(fx, bare, 'QUEUE_PLAN_MISMATCH');
    expect(bare.err).toContain('carries no plan record');
    const notePlan = (line: string) => {
      const prior = process.env.GSTACK_STATE_ROOT;
      process.env.GSTACK_STATE_ROOT = path.join(fx.repo.root, 'ready-state');
      try {
        const now = new Date().toISOString();
        persist(fx.repo.work, [{ schema: 1, kind: 'ready', repo_key: repoIdentity(fx.repo.work).key, pr: '26', head: pin, base_sha: fx.repo.git('rev-parse', 'origin/main'), ready_at: now, screen: { choice: 'no-screen', policy: null, nonce: null, run: null, merge_sha: null }, updated_at: now, plan: { line, state: 'exempt', reason: line.replace('Plan: exempt: ', ''), resolver: 1 } } as any]);
      } finally { if (prior === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prior; }
    };
    notePlan('Plan: exempt: docs only');
    const stale = req();
    refused(fx, stale, 'QUEUE_PLAN_MISMATCH');
    expect(stale.err).toContain('but the PR body now says "Plan: exempt: bug fix"');
    notePlan('Plan: exempt: bug fix');
    const ok = req();
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.out).toContain('PLAN: exempt bug fix (from the READY note)');
    fx.write(d => { d.prs['26'].body = shippedBody('26', pin); });
    const again = req();
    expect(again.status).toBe(EXIT.ok);
    expect(again.out).toContain('already merged');
    expect(again.out).not.toContain('QUEUE_PLAN_MISMATCH');
  }, 120_000);

  test('QUEUE_LAND_CHECKS: a red check, a pending check, and a required check GitHub never scheduled', () => {
    const fx = setup();
    const pin = openPr(fx, '17');
    fx.write(d => { d.checks[pin] = { 'free-tests': 'success', 'Check VERSION is not stale vs queue': 'success', other: 'failure' }; });
    expect(land(fx, '17', pin).err).toMatch(/red at .*\(QUEUE_LAND_CHECKS\)/);
    fx.write(d => { d.checks[pin] = { 'free-tests': 'pending', 'Check VERSION is not stale vs queue': 'success' }; });
    expect(land(fx, '17', pin).err).toMatch(/pending at .*\(QUEUE_LAND_CHECKS\)/);
    fx.write(d => { d.checks[pin] = { 'free-tests': 'success' }; });
    const missing = land(fx, '17', pin);
    refused(fx, missing, 'QUEUE_LAND_CHECKS');
    expect(missing.err).toContain('Check VERSION is not stale vs queue');
    expect(missing.out + missing.err).toContain('cannot be dispatched, so edit the PR title to rerun it');
  }, 90_000);

  test('QUEUE_LAND_CHECKS: every check skipped is refused even when the policy requires none by name; one pass beside skips still lands', () => {
    const fx = setup({ ...POLICY, changelog_fragments: { dir: 'changelog.d', required_checks: [] } });
    const pin = openPr(fx, '28');
    fx.write(d => { d.checks[pin] = { 'free-tests': 'skipped', lint: 'neutral' }; });
    const r = land(fx, '28', pin);
    refused(fx, r, 'QUEUE_LAND_CHECKS');
    expect(r.err).toContain(`the latest run of every check on ${pin.slice(0, 12)} was skipped, so nothing shows a test passed there`);
    expect(r.out + r.err).toContain('/land-and-deploy');
    expect(fx.read().prs['28'].state).toBe('OPEN');
    fx.write(d => { d.checks[pin] = { 'free-tests': 'success', lint: 'skipped' }; });
    expect(land(fx, '28', pin).status).toBe(EXIT.ok);
    expect(fx.read().prs['28'].state).toBe('MERGED');
  }, 90_000);

  test('a documentation-only PR whose checks were all skipped, or never ran, is refused with the one command that lands it, and that command lands it; code and required checks stay refused', () => {
    const fx = setup({ ...POLICY, changelog_fragments: { dir: 'changelog.d', required_checks: [] } });
    const docs = (pr: string) => openPr(fx, pr, { edit: work => {
      fs.rmSync(path.join(work, 'pr-' + pr + '.txt'));
      fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(work, 'docs', 'guide-' + pr + '.md'), '# Guide\n');
    } });
    for (const [pr, checks] of [['31', { 'free-tests': 'skipped' }], ['32', {}]] as const) {
      const pin = docs(pr);
      fx.write(d => { d.checks[pin] = checks; });
      const r = land(fx, pr, pin);
      expect(r.status).toBe(EXIT.refused);
      expect(r.err).toContain('(QUEUE_LAND_CHECKS)');
      expect(fx.read().prs[pr].state).toBe('OPEN');
      expect(r.err).toContain('changes only documentation, and a path filter');
      const command = /gstack-ship-queue (land --pr \d+ --pin [0-9a-f]+ --docs-only)/.exec(r.err)![1]!;
      const landed = runBin(fx.repo, 'gstack-ship-queue', [...command.split(' '), '--base', 'main'], fx.env);
      expect(landed.out).toContain('DOCS_ONLY: ');
      expect(landed.status).toBe(EXIT.ok);
      expect(fx.read().prs[pr].state).toBe('MERGED');
    }
    const code = openPr(fx, '33');
    fx.write(d => { d.checks[code] = { 'free-tests': 'skipped' }; });
    const r = land(fx, '33', code, ['--docs-only']);
    expect(r.status).toBe(EXIT.refused);
    expect(r.err).toContain("--docs-only doesn't cover it: pr-33.txt");
    expect(r.err).toContain('/land-and-deploy');
    fx.write(d => { d.checks[code] = { 'free-tests': 'failure' }; });
    expect(land(fx, '33', code, ['--docs-only']).status).not.toBe(EXIT.ok);
    expect(fx.read().prs['33'].state).toBe('OPEN');
  }, 120_000);

  test('--docs-only refuses a page that code on the base has come to read, and one the policy names a test for', () => {
    const fx = setup({ ...POLICY, changelog_fragments: { dir: 'changelog.d', required_checks: [] }, docs_only: { allow: ['wiki/board/**.md'], tests: ['wiki.test.ts'] }, min_gstack_version: DOCS_ONLY_KEY_VERSION });
    moveMain(fx, 'wiki.test.ts', '// reads wiki/board/\n');
    const page = (pr: string, file: string) => openPr(fx, pr, { edit: work => {
      fs.rmSync(path.join(work, 'pr-' + pr + '.txt'));
      fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
      fs.writeFileSync(path.join(work, file), '# Page\n');
    } });
    const read = page('35', 'docs/read.md'), tested = page('36', 'wiki/board/post.md');
    moveMain(fx, 'reader.ts', "readFileSync('docs/read.md');\n");
    fx.write(d => { for (const pin of [read, tested]) d.checks[pin] = { 'free-tests': 'skipped' }; });
    const r = land(fx, '35', read, ['--docs-only']);
    refused(fx, r, 'QUEUE_LAND_CHECKS');
    expect(r.err).toContain('docs/read.md: a file at origin/main reads it');
    const t = land(fx, '36', tested, ['--docs-only']);
    refused(fx, t, 'QUEUE_LAND_CHECKS');
    expect(t.err).toContain('docs_only.tests names wiki.test.ts');
  }, 90_000);

  test('the printed land command keeps the base branch one word in a shell', () => {
    const base = "release/$(echo x)'&1";
    const command = landCommand({ root: setup().repo.work, pr: '35', base, policy: POLICY as never, pin: 'a'.repeat(40) })!;
    const words = spawnSync('bash', ['-c', `gstack-ship-queue() { printf '%s\\n' "$@"; }; ${command}`], { encoding: 'utf-8', timeout: 10_000 }).stdout.split('\n');
    expect(words).toContain(base);
  }, 90_000);

  test('--docs-only does not stand in for a check the policy requires by name', () => {
    const fx = setup();
    const pin = openPr(fx, '34', { edit: work => fs.rmSync(path.join(work, 'pr-34.txt')) });
    fx.write(d => { d.checks[pin] = Object.fromEntries(REQUIRED.map(n => [n, 'skipped'])); });
    const r = land(fx, '34', pin, ['--docs-only']);
    refused(fx, r, 'QUEUE_LAND_CHECKS');
    expect(r.err).toContain(`the base policy requires ${REQUIRED.join(', ')}`);
    expect(fx.read().prs['34'].state).toBe('OPEN');
  }, 90_000);

  // Value: protects=land never merges a pin whose failed check run sits in an earlier workflow-run attempt that GitHub's default filter=latest hides
  // (gstack-evals#303: the rerun attempt listed no jobs); fails_when=land reads only the latest attempt and merges; seam=ciAtHead through the shim's
  // filter=latest/all split; no_claim=a workflow run that never created a job
  test('QUEUE_LAND_CHECKS: a failed check from an earlier attempt whose rerun listed no jobs is red (gstack-evals#303)', () => {
    const fx = setup();
    const pin = openPr(fx, '27');
    fx.write(d => { d.checks[pin] = { 'free-tests': 'success', 'Check VERSION is not stale vs queue': 'success', checks: { conclusion: 'failure', earlierAttempt: true } }; });
    const r = land(fx, '27', pin);
    refused(fx, r, 'QUEUE_LAND_CHECKS');
    expect(r.err).toMatch(/red at [0-9a-f]{12} \(passed=2 failed=1 pending=0 skipped=0\)/);
  }, 90_000);

  test('QUEUE_LAND_NOT_CLEAN: GitHub does not report the PR mergeable and clean', () => {
    const fx = setup();
    const pin = openPr(fx, '18');
    fx.write(d => { d.prs['18'].mergeable = 'CONFLICTING'; d.prs['18'].mergeStateStatus = 'DIRTY'; });
    const r = land(fx, '18', pin);
    refused(fx, r, 'QUEUE_LAND_NOT_CLEAN');
    expect(r.err).toContain('DIRTY');
  }, 90_000);

  const RULES = { admin: false, review: null, bypass: 'never', required: REQUIRED };
  const blockedLand = (pr: string, rules: Record<string, unknown>) => {
    const fx = setup();
    const pin = openPr(fx, pr);
    fx.write(d => { d.prs[pr].mergeStateStatus = 'BLOCKED'; d.rules = { ...RULES, ...rules }; });
    return { fx, pin, r: land(fx, pr, pin) };
  };

  test('BLOCKED with every rule met: land asks GitHub for the normal merge at the pin and says so', () => {
    const { fx, pin, r } = blockedLand('41', {});
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('BLOCKED: GitHub reported #41 as blocked for this sign-in and accepted the normal merge');
    expect(fx.read().put).toContain(`sha=${pin}`);
    expect(fx.read().mergeArgs).toEqual(merged('41', pin));
  }, 90_000);

  for (const [what, rules, says] of [
    ['an admin sign-in', { admin: true }, 'can merge past the branch rules'],
    ['a sign-in the ruleset lets past', { bypass: 'always' }, 'can bypass ruleset 7 (always)'],
    ['a bypass answer that is missing', { bypass: undefined }, 'could not read whether this sign-in can bypass ruleset 7'],
    ['an admin answer that is missing', { admin: undefined }, 'could not read whether this sign-in can bypass the branch rules'],
    ['a missing review', { review: 'REVIEW_REQUIRED' }, 'a review is missing (REVIEW_REQUIRED)'],
    ['a required check that did not run', { required: [...REQUIRED, 'never-ran'] }, 'required check(s) never-ran did not pass'],
  ] as const) test(`BLOCKED and ${what}: land merges nothing`, () => {
    const { fx, r } = blockedLand('42', rules);
    refused(fx, r, 'QUEUE_LAND_NOT_CLEAN');
    expect(r.err).toContain(says);
    expect(fx.read().put).toBeUndefined();
  }, 90_000);

  test("BLOCKED and GitHub refuses the normal merge: land passes on GitHub's words", () => {
    const { fx, r } = blockedLand('43', { refuse: 'Repository rule violations found' });
    refused(fx, r, 'QUEUE_NOT_READY');
    expect(r.err).toContain('GitHub refused the normal merge: Repository rule violations found');
    expect(fx.read().prs['43'].state).toBe('OPEN');
  }, 90_000);

  const macStillWaiting = (pr: string, over: { freeTests?: string | null; mac?: string | null; workflow?: string; event?: string } = {}) => {
    const fx = setup();
    const pin = openPr(fx, pr);
    const check = (id: number, name: string, conclusion: string | null, suite: number) => ({ id, name, status: conclusion ? 'completed' : 'queued', conclusion, completed_at: conclusion ? '2026-11-03T00:00:00Z' : null, app: { id: 1 }, check_suite: { id: suite } });
    fx.write(d => {
      d.prs[pr].mergeStateStatus = 'UNSTABLE';
      d.checks[pin] = [check(1, 'free-tests', over.freeTests === undefined ? 'success' : over.freeTests, 5), check(2, 'macos-named-regressions (1)', over.mac ?? null, 5), check(3, 'Check VERSION is not stale vs queue', 'success', 6)];
      d.workflowRuns = [{ id: 9, path: over.workflow ?? '.github/workflows/free-tests.yml', event: over.event ?? 'pull_request', check_suite_id: 5, status: 'in_progress', conclusion: null }];
    });
    return { fx, pin, r: land(fx, pr, pin) };
  };

  test('a Mac job the passed free-tests check did not wait for does not hold up the landing', () => {
    const { fx, pin, r } = macStillWaiting('44');
    expect(r.err).toBe('');
    expect(r.out).toContain('NOT WAITED FOR: macos-named-regressions (1)');
    expect(fx.read().mergeArgs).toEqual(merged('44', pin));
  }, 90_000);

  for (const [what, over] of [
    ['free-tests has not passed yet', { freeTests: null }],
    ['the Mac job failed', { mac: 'failure' }],
    ['it belongs to another workflow', { workflow: '.github/workflows/windows-smoke.yml' }],
    ['the run was started by hand', { event: 'workflow_dispatch' }],
  ] as const) test(`a Mac job holds up the landing when ${what}`, () => {
    const { fx, r } = macStillWaiting('45', over);
    refused(fx, r, 'QUEUE_LAND_CHECKS');
  }, 90_000);

  test('QUEUE_LAND_NOT_CLEAN: UNSTABLE with nothing set aside', () => {
    const fx = setup();
    const pin = openPr(fx, '46');
    fx.write(d => { d.prs['46'].mergeStateStatus = 'UNSTABLE'; });
    refused(fx, land(fx, '46', pin), 'QUEUE_LAND_NOT_CLEAN');
  }, 90_000);

  test('land asks GitHub again while it still works out whether the pull request can merge, and then merges', () => {
    const fx = setup();
    const pin = openPr(fx, '28');
    fx.write(d => { d.prs['28'].unknownViews = 2; });
    const r = land(fx, '28', pin);
    expect(r.err).not.toContain('QUEUE_LAND_NOT_CLEAN');
    expect(fx.read().prs['28'].state).toBe('MERGED');
  }, 90_000);

  test('QUEUE_TRAIN_UNTRUSTED: a fork head', () => {
    const fx = setup();
    const pin = openPr(fx, '19', { fork: true });
    refused(fx, land(fx, '19', pin), 'QUEUE_TRAIN_UNTRUSTED');
  }, 90_000);

  test('QUEUE_NOT_READY: the base policy merges through trains', () => {
    const fx = setup({ ...POLICY, merge: 'train' });
    const pin = openPr(fx, '20');
    const r = land(fx, '20', pin);
    refused(fx, r, 'QUEUE_NOT_READY');
    expect(r.err).toContain('merge: train');
  }, 90_000);

  test('QUEUE_LAND_UNVERIFIED: main\'s tree after the merge is not the pin merged onto its parent', () => {
    const fx = setup();
    const pin = openPr(fx, '21');
    fx.write(d => { d.strayOnMerge = true; });
    const r = land(fx, '21', pin);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('(QUEUE_LAND_UNVERIFIED)');
    expect(landNotes(fx)).toHaveLength(0);
  }, 90_000);
});

describe('land --pin: fail closed and merge methods', () => {
  test('the old stamping land refuses under merge: direct, and a --pin with no sha is a usage error', () => {
    const fx = setup();
    const pin = openPr(fx, '23');
    const old = runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '23', '--base', 'main', '--no-wait'], fx.env);
    expect(old.status).not.toBe(EXIT.ok);
    expect(old.err).toContain('merge: direct');
    expect(old.err).toContain('land --pr 23 --pin');
    expect(remote(fx, 'pr-23')).toBe(pin);
    const dangling = runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '23', '--base', 'main', '--pin'], fx.env);
    expect(dangling.status).toBe(EXIT.usage);
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 90_000);

  test('a pin with no merge base on the base branch refuses instead of skipping the release-file check', () => {
    const fx = setup();
    const { repo } = fx;
    repo.git('checkout', '-q', '--orphan', 'pr-24');
    fs.writeFileSync(path.join(repo.work, 'VERSION'), '9.9.9.9\n');
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'unrelated history');
    repo.git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/pr-24');
    const pin = repo.git('rev-parse', 'HEAD');
    fx.write(d => { d.prs['24'] = { state: 'OPEN', baseRefName: 'main', headRefName: 'pr-24', isCrossRepository: false, title: 'PR 24', body: shippedBody('24', pin) }; });
    markReady(fx, '24', pin);
    repo.git('checkout', '-q', '--detach', 'origin/main');
    const r = land(fx, '24', pin);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('cannot compute the merge base');
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 90_000);

  test('history: merge-only merges with --merge; a PR on another base refuses', () => {
    const fx = setup({ ...POLICY, history: 'merge-only' });
    const pin = openPr(fx, '25');
    fx.write(d => { d.prs['25'].baseRefName = 'dev'; });
    const other = land(fx, '25', pin);
    expect(other.err).toContain('targets dev, not main');
    expect(fx.read().mergeArgs).toBeUndefined();
    fx.write(d => { d.prs['25'].baseRefName = 'main'; });
    const r = land(fx, '25', pin);
    expect(r.err).toBe('');
    expect(fx.read().mergeArgs).toEqual(merged('25', pin, '--merge'));
  }, 90_000);

  test('land reads the policy after fetching the base: a required check main added since the last fetch is enforced', () => {
    const fx = setup();
    const pin = openPr(fx, '27');
    const other = fx.repo.root + '/other';
    fx.repo.git('clone', '-q', fx.repo.origin, other);
    fs.writeFileSync(path.join(other, '.gstack', 'ship-policy.json'), JSON.stringify({ ...POLICY, changelog_fragments: { dir: 'changelog.d', required_checks: [...REQUIRED, 'security-scan'] } }, null, 2) + '\n');
    fx.repo.git('-C', other, 'commit', '-qam', 'require security-scan');
    fx.repo.git('-C', other, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    const r = land(fx, '27', pin, ['--dry-run']);
    expect(r.err).toContain('security-scan');
    expect(r.err).toContain('(QUEUE_LAND_CHECKS)');
  }, 90_000);

  test('a rerun from a fresh clone after the branch was deleted fetches the pin from refs/pull/<n>/head and lands', () => {
    const fx = setup();
    const pin = openPr(fx, '28');
    expect(land(fx, '28', pin).status).toBe(EXIT.ok);
    const g = (...a: string[]) => fx.repo.git('--git-dir', fx.repo.origin, ...a);
    g('update-ref', 'refs/pull/28/head', pin);
    fx.write(d => { d.prs['28'].headRefOid = pin; });
    g('update-ref', '-d', 'refs/heads/pr-28');
    const fresh = fx.repo.root + '/fresh';
    fx.repo.git('clone', '-q', '--no-local', '--single-branch', '--branch', 'main', fx.repo.origin, fresh);
    expect(spawnCheck(fresh, pin)).toBe(false);
    const r = runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '28', '--pin', pin, '--base', 'main'], fx.env, fresh);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toMatch(/^LANDED: /m);
  }, 90_000);

  test('QUEUE_LAND_STAMPED: a head that repoints .gstack/version-path', () => {
    const fx = setup();
    const pin = openPr(fx, '29', { edit: w => { fs.mkdirSync(path.join(w, '.gstack'), { recursive: true }); fs.writeFileSync(path.join(w, 'OTHER_VERSION'), fs.readFileSync(path.join(w, 'VERSION'))); fs.writeFileSync(path.join(w, '.gstack', 'version-path'), 'OTHER_VERSION\n'); fs.writeFileSync(path.join(w, 'VERSION'), '9.9.9.9\n'); } });
    const r = land(fx, '29', pin);
    expect(r.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(r.err).toContain('.gstack/version-path');
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 90_000);

  test('merge: direct without changelog_fragments refuses with the key to add', () => {
    const fx = setup({ ...POLICY, changelog_fragments: null });
    const pin = openPr(fx, '26');
    const r = land(fx, '26', pin);
    expect(r.err).toContain('merge: direct needs changelog_fragments');
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 90_000);
});

describe('merge: direct | train', () => {
  test('train build refuses under merge: direct and names land', () => {
    const fx = setup();
    const pin = openPr(fx, '22');
    const r = runBin(fx.repo, 'gstack-ship-queue', ['train', 'build', '--prs', '22@' + pin, '--base', 'main'], fx.env);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('merge: direct');
    expect(r.err).toContain('gstack-ship-queue land --pr <n> --pin <sha>');
  }, 90_000);

  test('the key validates its values and needs min_gstack_version', () => {
    const errs = (o: Record<string, unknown>) => validatePolicy(o).map(e => e.path + ': ' + e.message).join('\n');
    expect(errs({ merge: 'direct', min_gstack_version: MERGE_KEY_VERSION })).toBe('');
    expect(errs({ merge: 'train' })).toBe('');
    expect(errs({ merge: 'sideways', min_gstack_version: MERGE_KEY_VERSION })).toContain('merge: must be one of direct | train');
    expect(errs({ merge: 'direct' })).toContain('introduced in gstack ' + MERGE_KEY_VERSION);
  });

  test('runMergedChecks: HEAD is the merged commit, no hook from the merged tree runs, a passing check that leaves a child behind passes at once; a check that times out (even one exiting 0 on SIGTERM) or that rewrites a tracked file fails', () => {
    const fx = setup(CHECKED);
    const hookMark = path.join(fx.repo.root, 'hook-ran');
    const pin = openPr(fx, '86');
    const moved = moveMain(fx, 'other.txt', 'other\n');
    fs.mkdirSync(path.join(fx.repo.work, '.hooks'));
    fs.writeFileSync(path.join(fx.repo.work, '.hooks', 'post-checkout'), `#!/bin/sh\ntouch ${hookMark}\n`, { mode: 0o755 });
    fx.repo.git('config', 'core.hooksPath', '.hooks');
    const run = (checks: string[], ms?: number) => runMergedChecks(fx.repo.work, moved, pin, checks, ms);
    const head = run(['git show HEAD:pr-86.txt && git show HEAD:other.txt && test "$(git rev-parse HEAD^1)" = ' + moved]);
    expect(head.ok).toBe(true);
    expect(fs.existsSync(hookMark)).toBe(false);
    const started = Date.now();
    expect(run(['sleep 30 & exit 0'], 20_000).ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    const slow = run(["trap 'exit 0' TERM; sleep 5; exit 1"], 500);
    expect(slow.ok).toBe(false);
    if (!slow.ok) expect(slow.detail).toContain('did not finish');
    const pidFile = path.join(fx.repo.root, 'grandchild.pid');
    const orphan = run([`sleep 30 & echo $! > ${pidFile}; wait`], 500);
    expect(orphan.ok).toBe(false);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(alive(Number(fs.readFileSync(pidFile, 'utf8').trim()))).toBe(false);
    const stubborn = Date.now();
    expect(run(["trap '' TERM; sleep 5"], 300).ok).toBe(false);
    expect(Date.now() - stubborn).toBeLessThan(3_000);
    const moved2 = run(['git checkout -q HEAD^1']);
    expect(moved2.ok).toBe(false);
    if (!moved2.ok) expect(moved2.detail).toContain('moved HEAD');
    const depPin = openPr(fx, '92', { edit: w => { const p = JSON.parse(fs.readFileSync(path.join(w, 'package.json'), 'utf8')); p.dependencies['is-odd'] = '3.0.1'; fs.writeFileSync(path.join(w, 'package.json'), JSON.stringify(p, null, 2) + '\n'); } });
    const dep = runMergedChecks(fx.repo.work, moved, depPin, ['true']);
    expect(dep.ok).toBe(false);
    if (!dep.ok) { expect(dep.setup).toBe(true); expect(dep.detail).toContain('package.json dependencies differ'); }
    const rewrite = run(['echo fixed > pr-86.txt', 'test "$(cat pr-86.txt)" = fixed']);
    expect(rewrite.ok).toBe(false);
    if (!rewrite.ok) expect(rewrite.detail).toContain('changed tracked files');
    expect(fx.repo.git('worktree', 'list').split('\n')).toHaveLength(1);
  }, 90_000);

  test('land.merged_checks validates its commands and needs min_gstack_version', () => {
    const errs = (o: Record<string, unknown>) => validatePolicy(o).map(e => e.path + ': ' + e.message).join('\n');
    expect(errs({ land: { merged_checks: ['bun run typecheck'] }, min_gstack_version: LAND_KEY_VERSION })).toBe('');
    expect(errs({ land: null })).toBe('');
    expect(errs({ land: { merged_checks: ['bun run typecheck'] } })).toContain('introduced in gstack ' + LAND_KEY_VERSION);
    const bad = (land: unknown) => errs({ land, min_gstack_version: LAND_KEY_VERSION });
    expect(bad({ merged_checks: [] })).toContain('land.merged_checks: must list 1 to 16 commands');
    expect(bad({ merged_checks: ['a'], timeout: 5 })).toBe('');
    expect(bad({ merged_checks: ['a\nb', ' '] })).toBe('land.merged_checks[0]: must be one line of at most 512 characters\nland.merged_checks[1]: must be a non-empty command');
    expect(bad(['a'])).toContain('land: must be { merged_checks } or null');
  });

  test('the key floor follows the stamp: the train restamp moves MERGE_KEY_VERSION to the stamped 1.x.N, an N install reads a policy with min N, an N-1 install gets the upgrade message', () => {
    const root = path.resolve(import.meta.dir, '..');
    const fork = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
    const stamped = bumpVersion(fork, 'patch')!;
    const tentative = bumpVersion(fork, 'minor')!;
    const policy = JSON.parse(fs.readFileSync(path.join(root, '.gstack', 'ship-policy.json'), 'utf8'));
    const templates: string[] = policy.stamp_patterns;
    expect(policy.stamp_paths).toContain('lib/ship-policy-keys.ts');
    expect(templates).toContain("_KEY_VERSION = '{version}'");
    expect(fs.readFileSync(path.join(root, 'lib', 'ship-policy-keys.ts'), 'utf8')).toContain(`export const MERGE_KEY_VERSION = '${MERGE_KEY_VERSION}';`);
    const line = `export const MERGE_KEY_VERSION = '${tentative}';`;
    expect(tentativeMentions(new Map([['lib/ship-policy-keys.ts', new Set([line])]]), fork, stamped, templates)).toEqual([tentative]);
    const out = rewriteStamps(line, tentative, stamped, templates);
    expect(out.count).toBe(1);
    expect(out.text).toBe(`export const MERGE_KEY_VERSION = '${stamped}';`);
    const errs = (min: string, running: string) => validatePolicy({ merge: 'direct', min_gstack_version: min }, { gstackVersion: running });
    expect(errs(MERGE_KEY_VERSION, MERGE_KEY_VERSION)).toEqual([]);
    const parts = MERGE_KEY_VERSION.split('.').map(Number);
    const at = parts.findLastIndex(n => n > 0);
    parts[at] = parts[at]! - 1;
    const older = parts.join('.');
    const tooOld = errs(MERGE_KEY_VERSION, older);
    expect(tooOld.map(e => e.code)).toContain('POLICY_GSTACK_TOO_OLD');
    expect(tooOld.map(e => e.message).join('\n')).toContain(`this policy needs gstack ${MERGE_KEY_VERSION} or later; this gstack is ${older}`);
  });

  test("gstack's own policy does not set merge before the key's release exists (min_gstack_version must name a published version)", () => {
    const raw = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, '..', '.gstack', 'ship-policy.json'), 'utf8'));
    const fork = fs.readFileSync(path.resolve(import.meta.dir, '..', 'VERSION'), 'utf8').trim();
    if ('merge' in raw) expect(validatePolicy(raw, { gstackVersion: fork })).toEqual([]);
  });
});

describe('land --pin: the release PR (docs/ship-policy.md#release-stamp)', () => {
  /** Land PR 7 (a fragment), then open the release PR from origin/main with gstack-release-stamp open's code path. */
  function release(fx: Fx, tamper?: (work: string) => void): { pin: string; base: string } {
    expect(land(fx, '7', openPr(fx, '7')).status).toBe(EXIT.ok);
    const base = remote(fx, 'main');
    const r = openRelease({ repoRoot: fx.repo.work, base: 'main', gh: () => ({ ok: true, out: 'https://github.com/o/r/pull/50\n', err: '' }) });
    if (!r.ok) throw new Error(r.message);
    let pin = r.head!;
    if (tamper) {
      fx.repo.git('fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*');
      fx.repo.git('checkout', '-q', '--detach', pin);
      tamper(fx.repo.work);
      fx.repo.git('add', '-A');
      fx.repo.git('commit', '-q', '-m', 'hand edit');
      fx.repo.git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/' + r.branch);
      pin = fx.repo.git('rev-parse', 'HEAD');
      fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    }
    fx.write(d => { d.prs['50'] = { state: 'OPEN', baseRefName: 'main', headRefName: r.branch, isCrossRepository: false, title: 'v' + r.version + ' release', body: '' }; });
    return { pin, base };
  }

  test('a release/<version> head that is exactly the release stamp lands with no /ship receipt or READY note, and main moves to the new version', () => {
    const fx = setup();
    const { pin, base } = release(fx);
    const next = bumpVersion(show(fx, base + ':VERSION'), 'patch')!;
    const r = land(fx, '50', pin);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('RELEASE: v' + next + ' folds 1 fragment(s)');
    const main = remote(fx, 'main');
    expect(show(fx, main + ':VERSION')).toBe(next);
    expect(show(fx, main + ':CHANGELOG.md')).toContain('- #7 change');
    expect(spawnSync('git', ['-C', fx.repo.work, 'cat-file', '-e', main + ':changelog.d/pr-7.md'], { timeout: 30_000 }).status).not.toBe(0);
  }, 120_000);

  test('a release/<version> head with a hand edit beyond the stamp is refused with RELEASE_STAMP_INVALID and nothing merges', () => {
    const fx = setup();
    const { pin, base } = release(fx, work => fs.writeFileSync(path.join(work, 'pr-7.txt'), 'changed in the release\n'));
    const r = land(fx, '50', pin);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('RELEASE_STAMP_INVALID');
    expect(r.err).toContain('pr-7.txt');
    expect(remote(fx, 'main')).toBe(base);
  }, 120_000);

  test('a release head on a branch naming another version is refused with RELEASE_STAMP_INVALID', () => {
    const fx = setup();
    const { pin, base } = release(fx);
    fx.repo.git('push', '-q', 'origin', pin + ':refs/heads/release/9.9.9.9');
    fx.write(d => { d.prs['50'].headRefName = 'release/9.9.9.9'; });
    const r = land(fx, '50', pin);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('not the version its branch names');
    expect(remote(fx, 'main')).toBe(base);
  }, 120_000);

  test('a rerun after the release merged, from a fresh clone without the pin, fetches it and lands against the main it was stamped on', () => {
    const fx = setup();
    const { pin, base } = release(fx);
    expect(land(fx, '50', pin).status).toBe(EXIT.ok);
    const branch = fx.read().prs['50'].headRefName as string;
    const g = (...a: string[]) => fx.repo.git('--git-dir', fx.repo.origin, ...a);
    g('update-ref', 'refs/pull/50/head', pin);
    fx.write(d => { d.prs['50'].headRefOid = pin; });
    g('update-ref', '-d', 'refs/heads/' + branch);
    const fresh = fx.repo.root + '/fresh';
    fx.repo.git('clone', '-q', '--no-local', '--single-branch', '--branch', 'main', fx.repo.origin, fresh);
    expect(spawnCheck(fresh, pin)).toBe(false);
    const r = runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '50', '--pin', pin, '--base', 'main'], fx.env, fresh);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('already merged');
    expect(r.out).toMatch(/^LANDED: .* equals the pin merged onto /m);
    expect(r.out).toContain(base);
  }, 120_000);

  test('a release head stamped on an older main is refused: PRs that landed since would ship under its version', () => {
    const fx = setup();
    const { pin } = release(fx);
    const moved = moveMain(fx, 'later.txt', 'landed after the stamp\n');
    const r = land(fx, '50', pin);
    expect(r.status).not.toBe(EXIT.ok);
    expect(r.err).toContain('RELEASE_STAMP_INVALID');
    expect(r.err).toContain('moved to ' + moved.slice(0, 12));
    expect(remote(fx, 'main')).toBe(moved);
  }, 120_000);
});

/** A backstop freeze on origin's notes (what crew/scripts/train-backstop.ts writes on a red gate), written from another state root. */
function freezeMain(fx: Fx, over: Record<string, unknown> = {}): string {
  const main = remote(fx, 'main');
  const prior = process.env.GSTACK_STATE_ROOT;
  process.env.GSTACK_STATE_ROOT = path.join(fx.repo.root, 'freeze-state');
  try {
    const at = new Date().toISOString();
    persist(fx.repo.work, [{ schema: 1, kind: 'freeze', repo_key: repoIdentity(fx.repo.work).key, train: 'backstop', merged: [], unmerged: [], main: { sha: main, tree: fx.repo.git('rev-parse', main + '^{tree}') },
      reason: `backstop red on main ${main.slice(0, 12)}: no red case recorded; run 41817566885 (completed/failure)`, backstop: { nonce: 'gate.backstop-x', run: 41817566885, state: 'completed/failure' },
      repair: null, created_at: at, cleared_at: null, cleared_by: null, updated_at: at, ...over } as any]);
  } finally { if (prior === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prior; }
  return main;
}
const originRecords = (fx: Fx, kind: string): any[] => {
  const notes = (...a: string[]) => fx.repo.git('--git-dir', fx.repo.origin, 'notes', '--ref=refs/notes/gstack-trains', ...a);
  let list = '';
  try { list = notes('list'); } catch { return []; }
  return list.split('\n').filter(Boolean).map(l => JSON.parse(notes('show', l.split(' ')[1]!))).filter(r => r.kind === kind);
};
const freezeOf = (fx: Fx) => { const all = originRecords(fx, 'freeze'); expect(all).toHaveLength(1); return all[0]; };

/**
 * crew/scripts/train-backstop.ts on main's head from its own clone (the CI runner's checkout) with a scripted gh: no green
 * train covers it, and the gate run concludes as asked; `during` runs while the gate runs (a land meanwhile).
 */
function backstopOn(fx: Fx, gate: 'success' | 'failure' | 'cancelled', run: number, during?: () => void) {
  const sha = remote(fx, 'main');
  const runner = path.join(fx.repo.root, 'runner');
  const rg = (...a: string[]) => { const r = spawnSync('git', ['-C', runner, ...a], { encoding: 'utf8', timeout: 30_000 }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); };
  if (!fs.existsSync(runner)) { const c = spawnSync('git', ['clone', '-q', fx.repo.origin, runner], { encoding: 'utf8', timeout: 30_000 }); if (c.status !== 0) throw new Error(c.stderr); }
  rg('fetch', '-q', 'origin');
  rg('checkout', '-q', '--detach', sha);
  let dispatched = '';
  const ok = (body: unknown) => ({ status: 0, stdout: typeof body === 'string' ? body : JSON.stringify(body), stderr: '' });
  const gh: GhRunner = (args) => {
    const joined = args.join(' ');
    if (args[0] === 'api' && joined.includes('/actions/workflows/') && joined.includes('status=success')) return ok({ workflow_runs: [] });
    if (args[0] === 'workflow' && args[1] === 'run') { dispatched = args.find(a => a.startsWith('nonce='))!.slice('nonce='.length); return ok(''); }
    if (args[0] === 'api' && joined.includes('/actions/workflows/')) return ok({ workflow_runs: dispatched ? [{ id: run, status: 'queued', conclusion: null, head_sha: sha, display_title: `E2E Evals [eval-bg ${dispatched}]` }] : [] });
    if (args[0] === 'api' && joined.endsWith(`actions/runs/${run}`)) { during?.(); during = undefined; return ok({ id: run, status: 'completed', conclusion: gate, head_sha: sha, html_url: `https://example.invalid/runs/${run}` }); }
    if (args[0] === 'run' && args[1] === 'download') { const dir = args[args.indexOf('-D') + 1]!; fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'trial-outcomes.jsonl'), JSON.stringify({ case: 'red-case', attempt: 1, outcome: 'failed' }) + '\n'); return ok(''); }
    if (args[0] === 'issue' && args[1] === 'create') return ok('https://github.com/fixture/repo/issues/3992\n');
    return { status: 1, stdout: '', stderr: `unexpected gh ${joined}` };
  };
  const prior = process.env.GSTACK_STATE_ROOT;
  process.env.GSTACK_STATE_ROOT = path.join(fx.repo.root, 'backstop-state');
  try { return { sha, ...runBackstop({ repo: 'fixture/repo', branch: 'main', sha, repoRoot: runner, gh, sleep: () => {}, pollMs: 1, random: 'abc123' }) }; }
  finally { if (prior === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prior; }
}
/** gstack's own shape: merge: direct with the train block still set, so the backstop gates every push to main. */
const DIRECT_TRAIN = { ...POLICY, train: TRAIN_BLOCK };

describe('land --pin --repair: the one way through a backstop freeze under merge: direct (GST-1354)', () => {
  test('GST-1133: with release_gate on the base the backstop stands down, so a backstop freeze left from before adoption warns instead of refusing: a plain land merges and the record is left as it was', () => {
    const fx = setup({ ...DIRECT_TRAIN, release_gate: { cadence_hours: 8, gate_workflow: 'evals.yml', branch: 'main', stable_ref: 'stable', check_name: 'main-backstop', on_red: 'hold-release', bisect_spend_cap_usd: 40 }, min_gstack_version: RELEASE_GATE_KEY_VERSION });
    freezeMain(fx);
    const pin = openPr(fx, '7');
    const r = land(fx, '7', pin);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toMatch(/^FREEZE: warn only: train backstop froze main \(backstop red on main [0-9a-f]{12}: .*\); the base policy declares release_gate/m);
    expect(fx.read().mergeArgs).toEqual(merged('7', pin));
    expect(freezeOf(fx)).toMatchObject({ train: 'backstop', repair: null, cleared_at: null });
  }, 90_000);

  test('a freeze refuses a plain land and names --repair; --repair with no freeze refuses; nothing merges', () => {
    const fx = setup();
    const pin8 = openPr(fx, '8');
    const early = land(fx, '8', pin8, ['--repair']);
    expect(early.status).toBe(EXIT.refused);
    expect(early.err).toContain('no freeze is active');
    expect(early.err).toContain('(QUEUE_NOT_READY)');
    freezeMain(fx);
    const pin7 = openPr(fx, '7');
    const plain = land(fx, '7', pin7);
    expect(plain.status).toBe(EXIT.refused);
    expect(plain.err).toContain('(QUEUE_TRAIN_FROZEN)');
    expect(plain.err).toContain(`land --pr <repair-pr> --pin <sha> --repair`);
    expect(fx.read().mergeArgs).toBeUndefined();
    expect(freezeOf(fx)).toMatchObject({ repair: null, cleared_at: null });
  }, 90_000);

  test('--repair admits exactly one PR: the normal pin checks run first, the repair is recorded under the land lock, it lands, and the freeze stays active; a second repair and a plain land stay refused', () => {
    const fx = setup();
    freezeMain(fx);
    const pin7 = openPr(fx, '7');
    const pin8 = openPr(fx, '8');
    fx.write(d => { d.checks[pin7] = { 'free-tests': 'failure', 'Check VERSION is not stale vs queue': 'success' }; });
    const red = land(fx, '7', pin7, ['--repair']);
    expect(red.err).toContain('(QUEUE_LAND_CHECKS)');
    expect(freezeOf(fx).repair).toBeNull();
    fx.write(d => { delete d.checks[pin7]; });
    const r = land(fx, '7', pin7, ['--repair']);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain(`REPAIR: #7@${pin7.slice(0, 12)} admitted under the land lock`);
    expect(fx.read().mergeArgs).toEqual(merged('7', pin7));
    expect(fx.read().lockAtMerge).toMatchObject({ pr: '7', journal: 'land-pin:' + pin7 });
    expect(freezeOf(fx)).toMatchObject({ train: 'backstop', repair: { pr: '7', head: pin7, train: null }, cleared_at: null, cleared_by: null });
    expect(landNotes(fx)).toEqual([expect.objectContaining({ pr: '7', pin: pin7, merge_sha: remote(fx, 'main') })]);
    const second = land(fx, '8', pin8, ['--repair']);
    expect(second.err).toContain('(QUEUE_TRAIN_FROZEN)');
    expect(second.err).toContain(`repair #7@${pin7.slice(0, 12)}`);
    expect(land(fx, '8', pin8).err).toContain('(QUEUE_TRAIN_FROZEN)');
    expect(fx.read().mergeArgs).toEqual(merged('7', pin7));
  }, 120_000);

  test('a recorded repair that never merged at its pin gives way to the next --repair; a repair train holding the freeze does not', () => {
    const fx = setup();
    const stale = 'a'.repeat(40);
    fx.write(d => { d.prs['5'] = { state: 'MERGED', baseRefName: 'main', headRefName: 'pr-5', headRefOid: 'c'.repeat(40), isCrossRepository: false, body: '' }; });
    freezeMain(fx, { repair: { pr: '5', head: stale, train: null } });
    const pin7 = openPr(fx, '7');
    const r = land(fx, '7', pin7, ['--repair']);
    expect(r.err).toBe('');
    expect(freezeOf(fx).repair).toEqual({ pr: '7', head: pin7, train: null });
    const fy = setup();
    freezeMain(fy, { repair: { pr: '5', head: stale, train: 'gate.train-x' } });
    const pin9 = openPr(fy, '9');
    const t = land(fy, '9', pin9, ['--repair']);
    expect(t.err).toContain('repair train gate.train-x');
    expect(t.err).toContain('(QUEUE_TRAIN_FROZEN)');
    expect(fy.read().mergeArgs).toBeUndefined();
  }, 120_000);

  test("the Captain's sequence: red backstop freezes; a hand merge's backstop, green or red, clears nothing; land --pin --repair lands the repair; the green backstop on that main clears the freeze, and release-cut and land run again", () => {
    const fx = setup(DIRECT_TRAIN);
    const red0 = backstopOn(fx, 'failure', 41817566885);
    expect(red0.action).toBe('frozen');
    const m0 = red0.sha;
    expect(freezeOf(fx)).toMatchObject({ train: 'backstop', main: { sha: m0 }, cleared_at: null, repair: null });
    expect(readTrainNotes(gitIn(fx.repo.work)).freeze).toContain('queue frozen since train backstop');
    moveMain(fx, 'tooling-fix.txt', 'the hand-merged tooling fix\n');
    const green1 = backstopOn(fx, 'success', 41817566887);
    expect(green1.action).toBe('gated');
    expect(green1.lines.join('\n')).toContain('the freeze stands: no repair was admitted');
    expect(freezeOf(fx)).toMatchObject({ main: { sha: m0 }, cleared_at: null, repair: null });
    const pin = openPr(fx, '3996');
    let landed: ReturnType<typeof land> | undefined;
    const red1 = backstopOn(fx, 'failure', 41817566886, () => { landed = land(fx, '3996', pin, ['--repair']); });
    expect(landed!.err).toBe('');
    expect(landed!.status).toBe(EXIT.ok);
    expect(red1.action).toBe('frozen');
    expect(red1.lines.join('\n')).toContain('the freeze stands with its reason updated');
    expect(freezeOf(fx)).toMatchObject({ main: { sha: m0 }, cleared_at: null, repair: { pr: '3996', head: pin, train: null } });
    expect(freezeOf(fx).reason).toContain(`backstop red on main ${red1.sha.slice(0, 12)}`);
    expect(freezeOf(fx).reason).not.toContain('did not turn main green');
    const green2 = backstopOn(fx, 'success', 41817566888);
    expect(green2.action).toBe('gated');
    const cleared = freezeOf(fx);
    expect(cleared.cleared_by).toBe(`repair #3996; backstop 41817566888 green on ${green2.sha}`);
    expect(Date.parse(cleared.cleared_at)).not.toBeNaN();
    expect(green2.lines).toContain(`BACKSTOP: freeze cleared (${cleared.cleared_by})`);
    expect(readTrainNotes(gitIn(fx.repo.work)).freeze).toBeNull();
    const pin11 = openPr(fx, '11');
    const after = land(fx, '11', pin11);
    expect(after.err).toBe('');
    expect(after.status).toBe(EXIT.ok);
    expect(land(fx, '11', pin11, ['--repair']).status).toBe(EXIT.ok);
  }, 180_000);

  test('a red backstop on a main that contains the repair keeps the freeze, updates its reason and frees the slot for the next repair, whose green backstop clears it; a cancelled gate judges nothing and keeps the slot', () => {
    const fx = setup(DIRECT_TRAIN);
    expect(backstopOn(fx, 'failure', 501).action).toBe('frozen');
    const pin7 = openPr(fx, '7');
    expect(land(fx, '7', pin7, ['--repair']).status).toBe(EXIT.ok);
    const unjudged = backstopOn(fx, 'cancelled', 5015);
    expect(unjudged.action).toBe('frozen');
    expect(freezeOf(fx)).toMatchObject({ cleared_at: null, repair: { pr: '7', head: pin7, train: null } });
    expect(freezeOf(fx).reason).toContain('repair #7 was not judged');
    const red = backstopOn(fx, 'failure', 502);
    expect(red.action).toBe('frozen');
    const kept = freezeOf(fx);
    expect(kept).toMatchObject({ cleared_at: null, repair: null });
    expect(kept.reason).toContain(`backstop red on main ${red.sha.slice(0, 12)}`);
    expect(kept.reason).toContain('repair #7 did not turn main green');
    const pin8 = openPr(fx, '8');
    expect(land(fx, '8', pin8, ['--repair']).status).toBe(EXIT.ok);
    const green = backstopOn(fx, 'success', 503);
    expect(freezeOf(fx).cleared_by).toBe(`repair #8; backstop 503 green on ${green.sha}`);
  }, 180_000);

  test('no clear without the evidence: a green gate on a main that is not at or after the freeze main, or with the repair\'s land note missing, leaves the freeze active; a train freeze takes no land repair and no backstop clear', () => {
    const fx = setup(DIRECT_TRAIN);
    const orphan = fx.repo.git('commit-tree', fx.repo.git('rev-parse', 'origin/main^{tree}'), '-m', 'a main this history never had');
    freezeMain(fx, { main: { sha: orphan, tree: fx.repo.git('rev-parse', orphan + '^{tree}') } });
    const pin7 = openPr(fx, '7');
    expect(land(fx, '7', pin7, ['--repair']).status).toBe(EXIT.ok);
    const green = backstopOn(fx, 'success', 601);
    expect(green.action).toBe('gated');
    expect(green.lines.join('\n')).toContain(`is not at or after the freeze main ${orphan.slice(0, 12)}`);
    expect(freezeOf(fx).cleared_at).toBeNull();
    const fy = setup(DIRECT_TRAIN);
    freezeMain(fy, { repair: { pr: '9', head: 'b'.repeat(40), train: null } });
    moveMain(fy, 'hand.txt', 'merged without land\n');
    const g2 = backstopOn(fy, 'success', 602);
    expect(g2.lines.join('\n')).toContain('repair #9 has no land note');
    expect(g2.lines.join('\n')).toContain('gate this main again with gh run rerun <this backstop run> -R fixture/repo');
    expect(freezeOf(fy).cleared_at).toBeNull();
    const fz = setup(DIRECT_TRAIN);
    freezeMain(fz, { train: 'gate.train-old', backstop: null });
    const pin3 = openPr(fz, '3');
    const t3 = land(fz, '3', pin3, ['--repair']);
    expect(t3.err).toContain('admits a repair only into a main backstop freeze');
    expect(t3.err).toContain('(QUEUE_TRAIN_FROZEN)');
    expect(fz.read().mergeArgs).toBeUndefined();
    moveMain(fz, 'hand.txt', 'merged without land\n');
    const g3 = backstopOn(fz, 'success', 604);
    expect(g3.lines.join('\n')).toContain("train gate.train-old froze the queue, and its repair train's verify clears it");
    expect(freezeOf(fz)).toMatchObject({ train: 'gate.train-old', cleared_at: null });
  }, 180_000);
});

describe('the backstop rewrites a freeze by compare-and-swap (GST-1354)', () => {
  test("a runner whose local notes hold a stale copy of the freeze never overwrites the repair land recorded on origin", () => {
    const fx = setup(DIRECT_TRAIN);
    expect(backstopOn(fx, 'failure', 701).action).toBe('frozen');
    const stale = freezeOf(fx);
    const runner = path.join(fx.repo.root, 'runner');
    const prior = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = path.join(fx.repo.root, 'backstop-state');
    try { persist(runner, [{ ...stale, reason: 'a stale local rewrite', updated_at: new Date(Date.now() + 60_000).toISOString() }], { push: false }); }
    finally { if (prior === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prior; }
    const pin = openPr(fx, '7');
    expect(land(fx, '7', pin, ['--repair']).status).toBe(EXIT.ok);
    const red = backstopOn(fx, 'cancelled', 702);
    expect(red.action).toBe('frozen');
    expect(freezeOf(fx)).toMatchObject({ repair: { pr: '7', head: pin, train: null }, cleared_at: null });
    expect(freezeOf(fx).reason).toContain('repair #7 was not judged');
    const green = backstopOn(fx, 'success', 703);
    expect(freezeOf(fx).cleared_by).toBe(`repair #7; backstop 703 green on ${green.sha}`);
  }, 180_000);
});

describe('land --pin: repositories with no version source (#5296)', () => {
  const MINIMAL_POLICY = { merge: 'direct', changelog_fragments: { dir: 'changelog.d' }, min_gstack_version: MERGE_KEY_VERSION };

  /** A merge: direct fixture matching docs/ship-policy.md's "smallest policy that works": no VERSION and no .gstack/version-path. */
  function setupUnversioned(opts: { keepPackageJson?: boolean; keepChangelog?: boolean; extraFiles?: Record<string, string>; policy?: Record<string, unknown> } = {}): Fx {
    const fx = setup(opts.policy ?? MINIMAL_POLICY);
    fx.write(d => { d.defaultChecks = ['ci']; });
    const { repo } = fx;
    repo.git('fetch', '-q', 'origin');
    repo.git('checkout', '-q', '--detach', 'origin/main');
    const drop = ['VERSION', 'gen.js', 'generated/digest.md', 'package-lock.json', ...(opts.keepPackageJson ? [] : ['package.json']), ...(opts.keepChangelog ? [] : ['CHANGELOG.md'])];
    for (const rel of drop) fs.rmSync(path.join(repo.work, rel), { force: true });
    for (const [rel, body] of Object.entries(opts.extraFiles ?? {})) {
      fs.mkdirSync(path.join(repo.work, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(repo.work, rel), body);
    }
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'remove version files for unversioned fixture');
    repo.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
    return fx;
  }

  // Value: protects=an unversioned merge: direct repo matching docs/ship-policy.md's smallest policy passes ready and lands end-to-end;
  //   fails_when=stampedFiles calls versionAtRef unconditionally and fails closed with VERSION does not exist; seam=bin/gstack-ship-queue ready + land
  test('happy path: minimal unversioned merge: direct repo runs ready and land --pin end-to-end, and package.json dependency edits still land', () => {
    const fx = setupUnversioned();
    const base = remote(fx, 'main');
    const pin = openPr(fx, '501', { ready: false });
    fx.write(d => { d.prs['501'].body = shippedBody('501', pin, { version: 'none' }); });
    fx.repo.git('checkout', '-q', 'pr-501');
    const pregate = path.join(fx.repo.root, 'pregate-501.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(), head: pin, verdict: 'pass', checks: FULL_CHECKS }));
    const ready = runBin(fx.repo, 'gstack-ship-queue', ['ready', '--pr', '501', '--pregate', pregate, '--base', 'main'], fx.env);
    expect(ready.status, ready.out + ready.err).toBe(EXIT.ok);
    expect(ready.out).toContain('STAMP_VERSION=unstamped');
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');

    const r = land(fx, '501', pin);
    expect(r.err).toBe('');
    expect(r.status).toBe(EXIT.ok);
    const main = remote(fx, 'main');
    expect(fx.repo.git('rev-parse', main + '^1')).toBe(base);
    expect(r.out).toContain('MERGED: #501 as ' + main);
    expect(r.out).toMatch(/^LANDED: /m);
    expect(show(fx, main + ':pr-501.txt')).toBe('501');
    expect(show(fx, main + ':changelog.d/pr-501.md')).toBe('- #501 change');
    expect(fx.repo.git('ls-tree', '-z', main, '--', 'VERSION', '.gstack/version-path')).toBe('');
    expect(landNotes(fx)).toHaveLength(1);

    const fxPkg = setupUnversioned({ keepPackageJson: true });
    const pinPkg = openPr(fxPkg, '502', {
      edit: w => {
        const pkg = JSON.parse(fs.readFileSync(path.join(w, 'package.json'), 'utf8'));
        pkg.dependencies['left-pad'] = '1.3.0';
        fs.writeFileSync(path.join(w, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
      },
    });
    const rPkg = land(fxPkg, '502', pinPkg);
    expect(rPkg.err).toBe('');
    expect(rPkg.status).toBe(EXIT.ok);
  }, 120_000);

  // Value: protects=an unversioned merge: direct repo still enforces package.json#version and policy.changelog guards;
  //   fails_when=skipping VERSION skips package.json or CHANGELOG checks; seam=lib/ship-queue-land-direct.ts stampedFiles via land
  test('invariant 1: unversioned repos still refuse package.json#version bumps/additions and CHANGELOG additions/edits with QUEUE_LAND_STAMPED', () => {
    const fxPkg = setupUnversioned({ keepPackageJson: true });
    const bumpPkg = openPr(fxPkg, '503', {
      edit: w => {
        const pkg = JSON.parse(fs.readFileSync(path.join(w, 'package.json'), 'utf8'));
        pkg.version = '2.0.0';
        fs.writeFileSync(path.join(w, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
      },
    });
    const r1 = land(fxPkg, '503', bumpPkg);
    expect(r1.status).not.toBe(EXIT.ok);
    expect(r1.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(r1.err).toContain('package.json version');
    expect(fxPkg.read().mergeArgs).toBeUndefined();

    const fxBare = setupUnversioned();
    const addPkgAndCl = openPr(fxBare, '504', {
      edit: w => {
        fs.writeFileSync(path.join(w, 'package.json'), JSON.stringify({ name: 'app', version: '0.1.0' }, null, 2) + '\n');
        fs.writeFileSync(path.join(w, 'CHANGELOG.md'), '# Changelog\n\n## [0.1.0]\n');
      },
    });
    const r2 = land(fxBare, '504', addPkgAndCl);
    expect(r2.status).not.toBe(EXIT.ok);
    expect(r2.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(r2.err).toContain('package.json version');
    expect(r2.err).toContain('CHANGELOG.md');
    expect(fxBare.read().mergeArgs).toBeUndefined();

    const fxCl = setupUnversioned({ keepChangelog: true });
    const editCl = openPr(fxCl, '505', { edit: w => fs.appendFileSync(path.join(w, 'CHANGELOG.md'), '\n- direct edit\n') });
    const r3 = land(fxCl, '505', editCl);
    expect(r3.status).not.toBe(EXIT.ok);
    expect(r3.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(r3.err).toContain('CHANGELOG.md');
    expect(fxCl.read().mergeArgs).toBeUndefined();

    const fxBom = setupUnversioned({ extraFiles: { 'package.json': '\uFEFF' + JSON.stringify({ name: 'bom-app', version: '1.0.0', dependencies: { a: '1.0.0' } }, null, 2) + '\n' } });
    const bumpBom = openPr(fxBom, '511', {
      edit: w => fs.writeFileSync(path.join(w, 'package.json'), '\uFEFF' + JSON.stringify({ name: 'bom-app', version: '2.0.0', dependencies: { a: '1.0.0' } }, null, 2) + '\n'),
    });
    const rBom = land(fxBom, '511', bumpBom);
    expect(rBom.status).not.toBe(EXIT.ok);
    expect(rBom.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(rBom.err).toContain('package.json version');
    expect(fxBom.read().mergeArgs).toBeUndefined();

    const depBom = openPr(fxBom, '512', {
      edit: w => fs.writeFileSync(path.join(w, 'package.json'), '\uFEFF' + JSON.stringify({ name: 'bom-app', version: '1.0.0', dependencies: { a: '2.0.0' } }, null, 2) + '\n'),
    });
    const rDepBom = land(fxBom, '512', depBom);
    expect(rDepBom.err).toBe('');
    expect(rDepBom.status).toBe(EXIT.ok);

    const badJson = openPr(fxBom, '513', { edit: w => fs.writeFileSync(path.join(w, 'package.json'), '{ broken json\n') });
    const rBadJson = land(fxBom, '513', badJson);
    expect(rBadJson.status).not.toBe(EXIT.ok);
    expect(rBadJson.err).toContain('(QUEUE_NOT_READY)');
    expect(rBadJson.err).toContain('is not valid JSON');

    const fxSpaced = setupUnversioned({ policy: { ...MINIMAL_POLICY, changelog: 'Release Notes.md' } });
    const addSpaced = openPr(fxSpaced, '514', { edit: w => fs.writeFileSync(path.join(w, 'Release Notes.md'), '# Notes\n') });
    const rSpaced = land(fxSpaced, '514', addSpaced);
    expect(rSpaced.status).not.toBe(EXIT.ok);
    expect(rSpaced.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(rSpaced.err).toContain("git rm -- 'Release Notes.md'");
    expect(fxSpaced.read().mergeArgs).toBeUndefined();
  }, 150_000);

  // Value: protects=a non-release PR cannot silently add or remove VERSION or .gstack/version-path on either side;
  //   fails_when=one-sided absence is treated as unversioned; seam=lib/ship-queue-land-direct.ts stampedFiles via land
  test('invariant 2: non-release PRs that add or remove VERSION or .gstack/version-path are still refused', () => {
    const fxBare = setupUnversioned({ keepPackageJson: true });
    const addVer = openPr(fxBare, '506', { edit: w => fs.writeFileSync(path.join(w, 'VERSION'), '0.1.0\n') });
    const rAddVer = land(fxBare, '506', addVer);
    expect(rAddVer.status).not.toBe(EXIT.ok);
    expect(rAddVer.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(rAddVer.err).toContain('VERSION');
    expect(rAddVer.err).toContain('git rm -- VERSION');
    expect(fxBare.read().mergeArgs).toBeUndefined();

    const addBadVer = openPr(fxBare, '507', { edit: w => fs.writeFileSync(path.join(w, 'VERSION'), 'not-a-version\n') });
    const rBadVer = land(fxBare, '507', addBadVer);
    expect(rBadVer.status).not.toBe(EXIT.ok);
    expect(rBadVer.err).toContain('(QUEUE_NOT_READY)');
    expect(rBadVer.err).toContain('holds no parsable version');
    expect(fxBare.read().mergeArgs).toBeUndefined();

    const addPin = openPr(fxBare, '508', {
      edit: w => {
        fs.mkdirSync(path.join(w, '.gstack'), { recursive: true });
        fs.writeFileSync(path.join(w, '.gstack', 'version-path'), 'package.json\n');
      },
    });
    const rAddPin = land(fxBare, '508', addPin);
    expect(rAddPin.status).not.toBe(EXIT.ok);
    expect(rAddPin.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(rAddPin.err).toContain('.gstack/version-path');
    expect(fxBare.read().mergeArgs).toBeUndefined();

    const fxVer = setup();
    const rmVer = openPr(fxVer, '509', { edit: w => fs.rmSync(path.join(w, 'VERSION')) });
    const rRmVer = land(fxVer, '509', rmVer);
    expect(rRmVer.status).not.toBe(EXIT.ok);
    expect(rRmVer.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(rRmVer.err).toContain('VERSION');
    expect(rRmVer.err).toContain('git checkout $(git merge-base origin/main HEAD) -- VERSION');
    expect(fxVer.read().mergeArgs).toBeUndefined();

    const fxPinned = setupUnversioned({ keepPackageJson: true, extraFiles: { '.gstack/version-path': 'package.json\n' } });
    const rmPin = openPr(fxPinned, '510', { edit: w => fs.rmSync(path.join(w, '.gstack', 'version-path')) });
    const rRmPin = land(fxPinned, '510', rmPin);
    expect(rRmPin.status).not.toBe(EXIT.ok);
    expect(rRmPin.err).toContain('(QUEUE_LAND_STAMPED)');
    expect(rRmPin.err).toContain('.gstack/version-path');
    expect(fxPinned.read().mergeArgs).toBeUndefined();
  }, 150_000);

  // Value: protects=configured .gstack/version-path with a missing, unreadable, escaping, or blank target still fails closed;
  //   fails_when=missing pinned version target is misclassified as an unversioned repo; seam=lib/ship-queue-land-direct.ts stampedFiles
  test('invariant 3: configured .gstack/version-path pointing to missing, unreadable, escaping, or blank targets fails closed with QUEUE_NOT_READY', () => {
    const cases: Array<[string, Record<string, string>, string]> = [
      ['missing target', { '.gstack/version-path': 'missing/VERSION\n' }, 'missing/VERSION does not exist'],
      ['unreadable directory target', { '.gstack/version-path': 'ver\n', 'ver/keep': '' }, 'holds no parsable version'],
      ['blank version-path with no VERSION', { '.gstack/version-path': '   \n' }, 'VERSION does not exist'],
      ['escaping version-path', { '.gstack/version-path': '../outside\n' }, 'escapes the repository'],
    ];
    for (const [idx, [, extraFiles, wantErr]] of cases.entries()) {
      const fx = setupUnversioned({ extraFiles });
      const pr = String(520 + idx);
      const pin = openPr(fx, pr);
      const r = land(fx, pr, pin);
      expect(r.status).not.toBe(EXIT.ok);
      expect(r.err).toContain('(QUEUE_NOT_READY)');
      expect(r.err).toContain(wantErr);
      expect(fx.read().mergeArgs).toBeUndefined();
    }

    const fxBare = setupUnversioned();
    const addBrokenPin = openPr(fxBare, '525', {
      edit: w => {
        fs.mkdirSync(path.join(w, '.gstack'), { recursive: true });
        fs.writeFileSync(path.join(w, '.gstack', 'version-path'), 'missing/VERSION\n');
      },
    });
    const rBroken = land(fxBare, '525', addBrokenPin);
    expect(rBroken.status).not.toBe(EXIT.ok);
    expect(rBroken.err).toContain('(QUEUE_NOT_READY)');
    expect(rBroken.err).toContain('missing/VERSION does not exist');
    expect(fxBare.read().mergeArgs).toBeUndefined();

    const invalidRef = stampedFiles(fxBare.repo.work, DEFAULT_POLICY, '0'.repeat(40), 'HEAD');
    expect(invalidRef).toEqual({ error: expect.stringContaining('unknown ref') });
  }, 150_000);
});
