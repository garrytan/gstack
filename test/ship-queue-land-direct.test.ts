/**
 * gstack-ship-queue land --pr <n> --pin <sha> (docs/ship-policy.md#land-direct): B1's direct land over real fixture
 * repos (bare origin, lane clone) and a gh shim that answers pr view (with mergeable, mergeStateStatus and the merge
 * commit), check runs and a squash merge against the bare origin. Covers the happy path for an unstamped,
 * fragment-only head, a base that moved but still merges clean, a refusal for each condition, the post-merge tree
 * check, the land note, train build under merge: direct, and the policy key's validation.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { DEFAULT_POLICY, LAND_KEY_VERSION, MERGE_KEY_VERSION, RELEASE_GATE_KEY_VERSION, validatePolicy } from '../lib/ship-policy';
import { stampedFiles } from '../lib/ship-queue-land-direct';
import { LAND_MERGE_COMMIT_PATHS_KEY_VERSION } from '../lib/ship-policy-keys';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { notedReviewOf, seedListedReview, seedRecordedReview } from './helpers/recorded-review-fixture';
import type { ReadyReview } from '../lib/ready-review';
import { shippedBody } from './helpers/ship-queue-train-fixture';
import { persist, repoIdentity } from '../crew/lib/ship-queue-train-record';
import { rewriteStamps, tentativeMentions } from '../lib/restamp';
import { bumpVersion } from '../crew/lib/version-gate-train';
import { openRelease } from '../lib/release-stamp';
import type { MergedRun } from '../lib/land-merged-checks';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { readLock, thisProcess, writeLock, LAND_LOCK_REF } from '../crew/lib/ship-queue-land-lock';
import { flakyGit } from './helpers/flaky-git';
import { runBackstop } from '../crew/scripts/train-backstop';
import { readTrainNotes } from '../crew/scripts/release-cut';
import { gitIn } from '../crew/scripts/train-gate';
import type { GhRunner } from '../crew/scripts/recover-receipts';
import { TRAIN_BLOCK } from './helpers/ship-queue-train-fixture';
import { CHECK_IDS } from '../lib/pregate/index';
import { appliedGateDispositions, gateAcceptance, GATE_SOURCE, gateDispositionDigest, gateDispositionRow, gateDispositionText, type GateDisposition } from '../lib/gate-dispositions';
import { evaluateDispatchGate, readBranchRoundSummary, recordExternalPrHistory, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { holdId, holdsNotIn, withHoldMarkers } from '../lib/owner-hold';
import { liftedHolds, withoutLiftedHold } from '../lib/owner-hold-lift';
import { isHardPermanentStopLock, isTypedStop } from '../lib/review-stop-policy';
import { renderAgentNotes } from '../lib/agent-notes';
import { LASTING_CODES } from './helpers/lasting-stop-codes';
import { receiptRuns } from '../lib/ship-receipt';
import { placeRunEntry } from '../lib/pr-review-history';
import { buildRow, locate, type ApprovalRow, type StoreLocation } from '../lib/approval-record';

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
    "if(a[0]==='pr'&&a[1]==='view'){const p=d.prs[a[2]];if(!p){console.error('no pr');process.exit(1)}",
    "  if(d.mainOnView){g('update-ref','refs/heads/main',d.mainOnView);delete d.mainOnView;save()}",
    "  let head='';try{head=g('rev-parse','refs/heads/'+p.headRefName)}catch{};",
    "  console.log(JSON.stringify({mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',...p,headRefOid:p.headRefOid??head,mergeCommit:p.mergeSha?{oid:p.mergeSha}:null}));process.exit(0)}",
    "if(a[0]==='pr'&&a[1]==='list'&&d.listPrs){if(d.offline){console.error('error connecting to api.github.com');process.exit(1)}",
    "  const h=a[a.indexOf('--head')+1];console.log(JSON.stringify(Object.entries(d.prs).filter(([,p])=>p.headRefName===h&&p.state==='OPEN').map(([n,p])=>({number:+n,isCrossRepository:p.isCrossRepository,body:p.body}))));process.exit(0)}",
    "if(a[0]==='pr'&&a[1]==='edit'&&d.listPrs){if(d.offline){console.error('error connecting to api.github.com');process.exit(1)}",
    "  d.prs[a[2]].body=fs.readFileSync(a[a.indexOf('--body-file')+1],'utf8');save();process.exit(0)}",
    "if(a[0]==='api'&&/actions\\/runs\\?head_sha=/.test(a[1])){console.log(JSON.stringify({total_count:0,workflow_runs:[]}));process.exit(0)}",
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
function markReady(fx: Fx, pr: string, head: string, review: ReadyReview | null = notedReviewOf(head)): void {
  const prior = process.env.GSTACK_STATE_ROOT;
  process.env.GSTACK_STATE_ROOT = path.join(fx.repo.root, 'ready-state');
  try {
    const now = new Date().toISOString();
    persist(fx.repo.work, [{ schema: 1, kind: 'ready', repo_key: repoIdentity(fx.repo.work).key, pr, head, base_sha: fx.repo.git('rev-parse', 'origin/main'), ready_at: now, screen: { choice: 'no-screen', policy: null, nonce: null, run: null, merge_sha: null }, updated_at: now, ...(review ? { review } : {}) }]);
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

/** One reviewed commit on the checked-out branch and an open /ship run, as the machine that did the work has them. `machine` is that machine's state root. */
function authorMachine(fx: Fx, head: string, name = 'author-state', run = 'held-1'): Record<string, string> {
  const machine = { ...fx.env, GSTACK_PROJECT_SLUG: 'held-repo', GSTACK_STATE_ROOT: path.join(fx.repo.root, name), GSTACK_HOME: path.join(fx.repo.root, name), GSTACK_CAPY: '' };
  const file = readBranchRoundSummary(fx.repo.work, { ...process.env, ...fx.repo.env, ...machine }, { base: 'main' })!.review_log;
  const tree = fx.repo.git('rev-parse', head + '^{tree}');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ skill: 'review', via: 'ship', pass: 1, commit: head.slice(0, 7), commit_full: head, tree, status: 'clean', completed: true, timestamp: new Date(Date.now() - 60_000).toISOString(), review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree }, findings: [], issues_found: 0 }) + '\n');
  expect(runBin(fx.repo, 'gstack-ship-preflight', ['--base', 'main', '--run', run], machine).status).toBe(0);
  return { ...machine, HELD_RUN: run };
}
const typeHold = (fx: Fx, machine: Record<string, string>, reason: string, ...more: string[]) =>
  runBin(fx.repo, 'gstack-ship-receipt', ['stop', '--run', machine.HELD_RUN!, '--since', new Date(Date.now() - 3_600_000).toISOString(), '--reason', reason, ...more], machine);
/** GitHub names the PR's head repository as this checkout's push remote does. */
const onGitHub = (fx: Fx, pr: string, owner?: string) => fx.write(d => {
  const [name, own] = fx.repo.origin.replace(/\/$/, '').replace(/\.git$/, '').split('/').reverse();
  d.listPrs = true;
  Object.assign(d.prs[pr], { headRepository: { name }, headRepositoryOwner: { login: owner ?? own } });
});
const docsOnly = (pr: string) => (work: string) => { fs.rmSync(path.join(work, `pr-${pr}.txt`)); fs.mkdirSync(path.join(work, 'docs'), { recursive: true }); fs.writeFileSync(path.join(work, 'docs', 'note.md'), 'a note\n'); };
const stops = (body: string) => receiptRuns(body).filter(r => r.mark === 'stop');

const HOLDS = ['stop_stale_revision: owner rejected this ship', 'stop_evidence_incomplete: customer data exposed', 'stop_risk_escalation: customer data exposed', 'stop_risk_escalation: waiting for the owner', 'stop_stale_revision: launch paused by the board', 'stop_risk_escalation: security incident, freeze this', 'stop_evidence_incomplete: privacy review pending', 'PR_ROUND_CAP: owner hold', 'PR_ROUND_CAP owner said STOP, do not ship', 'PR_ROUND_CAP: security incident, customer data exposed', 'PR_ROUND_CAP: owner rejected this ship', 'owner hold'];

describe('a hold typed on one machine stops every machine', () => {

  test('the marker locks, names the time and a matching id, and never holds the text', () => {
    for (const reason of HOLDS) {
      const hold = { run: 'held-1', head: 'a'.repeat(40), tree: 'b'.repeat(40), at: '2026-01-02T03:04:05.000Z', reason };
      const body = withHoldMarkers('## Summary\n\nwork\n', [hold]);
      const [mark] = stops(body);
      expect(mark!.reason).toBe(`Owner hold, set ${hold.at}. See the machine that set it (${holdId(hold)})`);
      expect(holdId(mark as typeof hold)).toBe(holdId(hold));
      expect(body).not.toContain(reason);
      expect(isHardPermanentStopLock({ ...mark, source: 'stop' })).toBe(true);
      expect(isTypedStop({ source: 'stop', reason })).toBe(true);
      expect(holdsNotIn(body, [hold])).toEqual([]);
    }
    expect(isTypedStop({ source: 'stop', reason: 'PR_ROUND_CAP' })).toBe(false);
  });

  test('the marker goes where every machine reads it, beside no example, and names no private run', () => {
    const hold = { run: 'jam_01ABCDEFGHJKMNPQRSTVWXYZ01', head: 'a'.repeat(40), tree: 'b'.repeat(40), at: '2026-01-02T03:04:05.000Z', reason: 'owner hold' };
    const fence = (o: object) => '```gstack-ship-receipt\n' + JSON.stringify(o) + '\n```';
    const runs = '```gstack-receipt-runs\n{"head":"' + 'c'.repeat(40) + '","run":"example"}\n```';
    for (const notes of [fence({ schema_version: 1, pr: 1 }), fence({ schema_version: 1, pr: 1 }) + '\n\n' + runs, 'nothing yet']) {
      const body = `Say it.\n\n${fence({ example: true })}\n\n${runs}\n\n${renderAgentNotes(notes)}\nAfter.\n`;
      const marked = withHoldMarkers(body, [hold]);
      expect(stops(marked)).toHaveLength(1);
      expect(holdsNotIn(marked, [hold])).toEqual([]);
      expect(withHoldMarkers(marked, [hold])).toBe(marked);
      expect(marked).not.toContain('jam_');
      expect(marked.split('<!--')[0]).toBe(body.split('<!--')[0]);
      expect(marked.endsWith('\nAfter.\n')).toBe(true);
    }
    const old = fence({ schema_version: 1, pr: 1 });
    const opening = `${old}\n\nAgain:\n\n${old}\n\n`;
    for (const body of [opening + renderAgentNotes('nothing yet'), opening + renderAgentNotes(old), `${renderAgentNotes(old)}\n${opening}`]) {
      expect(holdsNotIn(withHoldMarkers(body, [hold]), [hold])).toEqual([]);
    }
  });

  for (const kind of ['code', 'docs'] as const) test(`without --pr, a ${kind} change with a receipt and READY is refused by the machine that lands it`, () => {
    const fx = setup(), pr = '60';
    const pin = openPr(fx, pr, kind === 'docs' ? { edit: docsOnly(pr) } : {});
    onGitHub(fx, pr);
    fx.repo.git('checkout', '-q', 'pr-60');
    const author = authorMachine(fx, pin);
    expect(land(fx, pr, pin, ['--dry-run']).status).toBe(EXIT.ok);
    const held = typeHold(fx, author, 'PR_ROUND_CAP: customer data exposed');
    expect(held.err).toContain('HOLD_SHARED: PR #60 shows owner hold hold-');
    expect(held.status).toBe(EXIT.ok);
    const body = fx.read().prs[pr].body as string;
    expect(body).not.toContain('customer');
    expect(stops(body)).toHaveLength(1);
    const again = runBin(fx.repo, 'gstack-ship-receipt', ['stop', '--run', 'held-1', '--since', new Date(Date.now() - 3_600_000).toISOString(), '--pr', pr], author);
    expect(again.status, again.err).toBe(EXIT.ok);
    const later = fx.read().prs[pr].body as string;
    expect(later).not.toContain('customer');
    expect(new Set(stops(later).map(r => r.reason)).size).toBe(1);
    fx.write(d => { d.prs[pr].body = body; });
    const elsewhere = land(fx, pr, pin);
    expect(elsewhere.err).toContain('stop lock');
    expect(elsewhere.status).toBe(EXIT.refused);
    expect(fx.read().mergeArgs).toBeUndefined();
    expect(runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', pr, '--pin', pin], author).err).toContain('stop lock');
    expect(runBin(fx.repo, 'gstack-ship-receipt', ['hold'], author).status).toBe(EXIT.ok);
    expect(fx.read().prs[pr].body).toBe(body);
  }, 120_000);

  for (const code of LASTING_CODES) test(`a hold typed after ${code} marks the PR and stops the machine that lands it`, () => {
    const fx = setup(), pr = '64';
    const pin = openPr(fx, pr);
    onGitHub(fx, pr);
    fx.repo.git('checkout', '-q', 'pr-64');
    const held = typeHold(fx, authorMachine(fx, pin), `${code}: customer data exposed`);
    expect(held.err).toContain('HOLD_SHARED: PR #64 shows owner hold hold-');
    expect(held.status).toBe(EXIT.ok);
    const body = fx.read().prs[pr].body as string;
    expect(body).not.toContain('customer');
    expect(stops(body)).toHaveLength(1);
    const elsewhere = land(fx, pr, pin);
    expect(elsewhere.err).toContain('stop lock');
    expect(elsewhere.status).toBe(EXIT.refused);
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 120_000);

  /** PR `pr`, READY, on whose branch `other` has just logged a critical; `at` runs a queue command on the machine that would land it. */
  const criticalElsewhere = (pr: string, offline = false) => {
    const fx = setup(), pin = openPr(fx, pr), finding = `pr-${pr}.txt:1:security`;
    onGitHub(fx, pr);
    fx.repo.git('checkout', '-q', `pr-${pr}`);
    const other = authorMachine(fx, pin), lander = { ...fx.env, GSTACK_PROJECT_SLUG: 'held-repo', GSTACK_CAPY: '' };
    expect(land(fx, pr, pin, ['--dry-run']).status).toBe(EXIT.ok);
    if (offline) fx.write(d => { d.offline = true; });
    const started = runBin(fx.repo, 'gstack-review-log', ['--start', 'review'], other);
    const logged = runBin(fx.repo, 'gstack-review-log', ['--finish', started.out.trim(), JSON.stringify({ skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ fingerprint: finding, severity: 'CRITICAL', blocking: true, action: 'open', summary: 'customer data exposed' }] })], other);
    expect(logged.status, logged.err).toBe(EXIT.ok);
    const at = (head: string) => [['ready', '--pr', pr, '--no-screen'], ['verify', '--pr', pr, '--pin', head], ['land', '--pr', pr, '--pin', head, '--base', 'main', '--dry-run']].map(args => runBin(fx.repo, 'gstack-ship-queue', args, lander));
    const marker = () => receiptRuns(fx.read().prs[pr].body).filter(r => r.mark === 'finding');
    const rule = (id: string, machine: Record<string, string>) => runBin(fx.repo, 'gstack-approvals', ['rule', '--finding', id, '--head', pin, '--reason', 'the owner accepts it', '--words', 'ship it', '--by', 'Test Owner', '--owner-ref', 'TEST-1:1'], machine);
    return { fx, pin, finding, other, lander, logged, at, marker, rule };
  };

  test('a critical logged on another machine after READY stops ready, verify --pin and land everywhere, and the PR never says what it is', () => {
    const { fx, pin, finding, other, logged, at, marker, rule } = criticalElsewhere('65');
    expect(logged.err).toContain('FINDING_SHARED: PR #65 shows finding-');
    const [mark] = marker(), body = fx.read().prs['65'].body as string;
    expect(mark!.head).toBe(pin);
    expect(mark!.run).toMatch(/^finding-[a-p]{12}$/);
    for (const secret of ['customer', 'security', 'pr-65.txt:1']) expect(body).not.toContain(secret);
    for (const refused of at(pin)) {
      expect(refused.err + refused.out).toContain(mark!.run!);
      expect(refused.status).toBe(EXIT.refused);
    }
    expect(runBin(fx.repo, 'gstack-ship-receipt', ['hold'], other).status).toBe(EXIT.ok);
    expect(fx.read().prs['65'].body).toBe(body);
    const ruled = rule(finding, other);
    expect(ruled.status, ruled.err).toBe(0);
    expect(runBin(fx.repo, 'gstack-ship-receipt', ['hold'], other).err).toContain(`FINDING_CLOSED_ON_PR: PR #65 no longer shows ${mark!.run}`);
    expect(marker()).toEqual([]);
    expect(land(fx, '65', pin, ['--dry-run']).status).toBe(EXIT.ok);
    expect(fx.read().mergeArgs).toBeUndefined();
  }, 180_000);

  test("the machine that lands can close it without the one that logged it: by the owner's ruling on its id, or by a test", () => {
    const { fx, pin, lander, at, marker, rule } = criticalElsewhere('66');
    const id = marker()[0]!.run!, before = fx.read().prs['66'].body as string;
    const ruled = rule(id, lander);
    expect(ruled.status, ruled.err).toBe(0);
    const landed = at(pin)[2]!;
    expect(landed.status, landed.err).toBe(EXIT.ok);
    expect(marker()).toHaveLength(1);

    const third = { ...lander, GSTACK_STATE_ROOT: path.join(fx.repo.root, 'third'), GSTACK_HOME: path.join(fx.repo.root, 'third') };
    fs.writeFileSync(path.join(fx.repo.work, 'pr-66.txt'), 'fixed\n');
    fs.mkdirSync(path.join(fx.repo.work, 'test'), { recursive: true });
    fs.writeFileSync(path.join(fx.repo.work, 'test', 'row.test.ts'), "import { expect, test } from 'bun:test';\nimport { readFileSync } from 'node:fs';\ntest('the row is private', () => { expect(readFileSync(import.meta.dir + '/../pr-66.txt', 'utf8')).toBe('fixed\\n'); });\n");
    fx.repo.git('add', '-A'); fx.repo.git('commit', '-qm', 'fix'); fx.repo.git('push', '-q', 'origin', 'HEAD:refs/heads/pr-66');
    const fixed = fx.repo.git('rev-parse', 'HEAD');
    fx.write(d => { d.prs['66'].body = placeRunEntry(shippedBody('66', fixed), receiptRuns(before).find(r => r.mark === 'finding')!); });
    markReady(fx, '66', fixed);
    const landing = () => runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '66', '--pin', fixed, '--base', 'main', '--dry-run'], third);
    expect(landing().err).toContain(id);
    const proved = runBin(fx.repo, 'gstack-review-log', ['--fixed', id, '--test', 'test/row.test.ts'], third);
    expect(proved.out, proved.err).toContain(`FINDING_PROVED: ${id}`);
    expect(proved.err).toContain(`FINDING_CLOSED_ON_PR: PR #66 no longer shows ${id}`);
    expect(landing().status).toBe(EXIT.ok);
  }, 240_000);

  test('one ruling on the finding, where it was logged, clears ready, verify --pin and land on a machine that shares the approval record', () => {
    const { fx, pin, finding, other, lander, logged, marker } = criticalElsewhere('68');
    expect(logged.err).toContain('FINDING_SHARED: PR #68');
    const id = marker()[0]!.run!, record = path.join(fx.repo.root, 'approvals');
    fs.mkdirSync(record);
    const shared = { GSTACK_APPROVALS_DIR: record, GSTACK_APPROVALS_MIRROR: '' }, author: Record<string, string> = { ...other, ...shared }, elsewhere: Record<string, string> = { ...lander, ...shared };
    const landing = () => [['ready', '--pr', '68', '--no-screen'], ['verify', '--pr', '68', '--pin', pin], ['land', '--pr', '68', '--pin', pin, '--base', 'main', '--dry-run']].map(args => runBin(fx.repo, 'gstack-ship-queue', args, elsewhere));
    for (const r of landing()) expect([r.status, (r.err + r.out).includes(id)], r.err).toEqual([EXIT.refused, true]);
    const ruled = runBin(fx.repo, 'gstack-approvals', ['rule', '--finding', finding, '--head', pin, '--reason', 'customer rows are synthetic', '--words', 'ship it', '--by', 'Test Owner', '--owner-ref', 'TEST-1:1'], author);
    expect(ruled.status, ruled.err).toBe(0);
    const [ready, ...rest] = landing();
    expect(ready!.err).not.toContain(id);
    expect(ready!.err).toContain('PREGATE: missing');
    for (const r of rest) expect(r.status, r.err).toBe(EXIT.ok);
    expect(runBin(fx.repo, 'gstack-approvals', ['rulings'], elsewhere).out).not.toContain('synthetic');
  }, 240_000);

  /** The PR with an open serious finding, a way to push a later commit that is ready to land, and what the three landing commands say about it. */
  const laterCommits = (n: string, made: Pick<ReturnType<typeof criticalElsewhere>, 'fx' | 'finding' | 'other'> = criticalElsewhere(n)) => {
    const { fx, finding, other } = made;
    const push = (files: Record<string, string>, message: string): string => {
      for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(fx.repo.work, f)), { recursive: true }); fs.writeFileSync(path.join(fx.repo.work, f), text); }
      fx.repo.git('add', '-A'); fx.repo.git('commit', '-qm', message); fx.repo.git('push', '-q', 'origin', `HEAD:refs/heads/pr-${n}`);
      const head = fx.repo.git('rev-parse', 'HEAD');
      fx.write(d => { d.prs[n]!.body = shippedBody(n, head); });
      markReady(fx, n, head);
      return head;
    };
    const steps = (head: string) => {
      const pregate = path.join(fx.repo.root, 'pregate.json');
      fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(), head, verdict: 'pass', checks: FULL_CHECKS }));
      return [['ready', '--pr', n, '--no-screen', '--pregate', pregate], ['verify', '--pr', n, '--pin', head], ['land', '--pr', n, '--pin', head, '--base', 'main', '--dry-run']].map(args => runBin(fx.repo, 'gstack-ship-queue', args, other));
    };
    const passes = (head: string) => { for (const r of steps(head)) expect(r.status, r.err).toBe(EXIT.ok); };
    const refuses = (head: string) => { for (const r of steps(head)) expect([r.status, r.err.includes(finding)], r.err).toEqual([EXIT.refused, true]); };
    return { fx, finding, other, push, passes, refuses };
  };

  for (const from of ['/gstack-ship', '/review'] as const) {
    test(`a critical whose first ${from} row already says verified_closed stops all three commands until its owner rules on it`, () => {
      const made = setup(), pin = openPr(made, '71'), finding = 'pr-71.txt:1:security';
      made.repo.git('checkout', '-q', 'pr-71');
      const { fx, other, push, passes, refuses } = laterCommits('71', { fx: made, finding, other: authorMachine(made, pin) });
      const head = push({ 'notes.txt': 'x\n' }, 'notes'), tree = fx.repo.git('rev-parse', 'HEAD^{tree}'), at = '2026-12-22T12:00:00.000Z';
      passes(head);
      const closed = { fingerprint: finding, severity: 'CRITICAL', blocking: true, status: 'verified_closed', summary: 'customer data exposed', evidence: { revision_sha: head, reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'pr-71.txt:1', verification_receipt: 'read again' } };
      const row = { skill: 'review', ...(from === '/gstack-ship' ? { via: 'ship', pass: 2, review_scope: 'frozen' } : {}), completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, findings: [closed] };
      const log = readBranchRoundSummary(fx.repo.work, { ...process.env, ...fx.repo.env, ...other }, { base: 'main' })!.review_log, before = fs.readFileSync(log, 'utf8');
      if (from === '/gstack-ship') {
        const written = runBin(fx.repo, 'gstack-review-log', [JSON.stringify(row)], other);
        expect([written.status === 0, written.err.includes('REVIEW_ANSWER_UNPROVEN'), fs.readFileSync(log, 'utf8') === before], written.err).toEqual([false, true, true]);
      }
      fs.appendFileSync(log, `${JSON.stringify({ ...row, commit: head.slice(0, 7), commit_full: head, tree, wtree: tree, timestamp: at, review_binding: { state: 'verified', started_at: at, start_wtree: tree, end_wtree: tree } })}\n`);
      refuses(head);
      expect(runBin(fx.repo, 'gstack-approvals', ['rule', '--finding', finding, '--head', head, '--reason', 'the owner accepts it', '--words', 'ship it', '--by', 'Test Owner', '--owner-ref', 'TEST-1:1'], other).status).toBe(0);
      passes(head);
    }, 240_000);
  }

  for (const how of ['a recorded test', 'a ruling that names its test', 'both'] as const) {
    test(`a serious finding closed by ${how} opens again when a later commit takes the fix out`, () => {
      const { fx, finding, other, push, passes, refuses } = laterCommits('69');
      const bug = fx.repo.git('rev-parse', 'HEAD');
      const fixed = push({ 'pr-69.txt': 'fixed\n', 'test/row.test.ts': "import { expect, test } from 'bun:test';\nimport { readFileSync } from 'node:fs';\ntest('the row is private', () => { expect(readFileSync(import.meta.dir + '/../pr-69.txt', 'utf8')).toBe('fixed\\n'); });\n" }, 'fix');
      if (how !== 'a ruling that names its test') expect(runBin(fx.repo, 'gstack-review-log', ['--fixed', finding, '--test', 'test/row.test.ts'], other).out).toContain('FINDING_PROVED');
      if (how !== 'a recorded test') expect(runBin(fx.repo, 'gstack-approvals', ['rule', '--finding', finding, '--head', fixed, '--reason', `fixed at this commit. Test: test/row.test.ts. Failed on: ${bug}. Passed on: ${fixed}. Proof: TEST-1`, '--words', 'the test shows it fixed', '--by', 'Test Owner', '--owner-ref', 'TEST-1:1'], other).status).toBe(0);
      passes(fixed);
      passes(push({ 'other.txt': 'x\n' }, 'another file'));
      refuses(push({ 'pr-69.txt': '69\n' }, 'tidy'));
      passes(push({ 'pr-69.txt': 'fixed\n' }, 'put it back'));
    }, 240_000);
  }

  test('an accepted risk with no test clears all three commands until the file changes, where the policy lists no maintainers', () => {
    const { fx, finding, other, push, passes, refuses } = laterCommits('70');
    const accepted = push({ 'notes.txt': 'x\n' }, 'notes');
    refuses(accepted);
    const ruled = runBin(fx.repo, 'gstack-approvals', ['rule', '--finding', finding, '--head', accepted, '--reason', "accepted by the owner, #1: SHIP IT, THE ROW IS A SAMPLE. Only a made-up row: no access, no credential.", '--words', 'ship it, the row is a sample', '--by', 'Test Owner', '--owner-ref', 'TEST-1:1'], other);
    expect(ruled.status, ruled.err).toBe(0);
    passes(accepted);
    passes(push({ 'notes.txt': 'y\n' }, 'more notes'));
    refuses(push({ 'pr-70.txt': 'more\n' }, 'change the row'));
  }, 240_000);

  test('when GitHub cannot be reached the finding is not shared, and ready on that machine shows the finding later', () => {
    const { fx, pin, other, logged, at, marker } = criticalElsewhere('67', true);
    expect(logged.err).not.toContain('FINDING_SHARED');
    expect(runBin(fx.repo, 'gstack-ship-receipt', ['hold', '--pr', '67'], other).err).toContain('FINDING_NOT_SHARED: ');
    expect(marker()).toEqual([]);
    fx.write(d => { d.offline = false; });
    expect(runBin(fx.repo, 'gstack-ship-queue', ['ready', '--pr', '67', '--no-screen'], other).err).toContain('FINDING_SHARED: PR #67');
    expect(at(pin)[2]!.err).toContain(marker()[0]!.run!);
  }, 180_000);

  test('a PR opened after the hold gets the marker from ready, or from a refused receipt write', () => {
    for (const via of ['ready', 'write'] as const) {
      const fx = setup(), pr = '61';
      const pin = openPr(fx, pr);
      const opened = fx.read().prs[pr];
      fx.write(d => { delete d.prs[pr]; d.listPrs = true; });
      fx.repo.git('checkout', '-q', 'pr-61');
      const author = authorMachine(fx, pin);
      const held = typeHold(fx, author, 'owner hold');
      expect(held.err).toContain('HOLD_LOCAL: this branch has no open PR');
      expect(held.status).toBe(EXIT.ok);
      fx.write(d => { d.prs[pr] = opened; });
      onGitHub(fx, pr);
      const r = via === 'ready' ? runBin(fx.repo, 'gstack-ship-queue', ['ready', '--pr', pr], author) : runBin(fx.repo, 'gstack-ship-receipt', ['write', '--pr', pr], author);
      expect(r.status).not.toBe(EXIT.ok);
      expect(r.err).toContain('HOLD_SHARED: PR #61');
      expect(stops(fx.read().prs[pr].body)).toHaveLength(1);
      expect(land(fx, pr, pin).status).toBe(EXIT.refused);
      expect(fx.read().mergeArgs).toBeUndefined();
    }
  }, 120_000);

  test('when GitHub cannot take the marker, stop says so and exits 1; a fork\'s PR of the same branch name is left alone; text passed with --pr is not marked twice', () => {
    const fx = setup(), pr = '62';
    const pin = openPr(fx, pr);
    onGitHub(fx, pr);
    fx.write(d => { d.prs['63'] = { ...d.prs[pr], body: 'a stranger\'s PR', isCrossRepository: true, headRepositoryOwner: { login: 'stranger' } }; d.offline = true; });
    fx.repo.git('checkout', '-q', 'pr-62');
    const author = authorMachine(fx, pin);
    const held = typeHold(fx, author, 'owner hold');
    expect(held.status).toBe(EXIT.fail);
    expect(held.out).toContain('STOP_RECORD: run=held-1');
    expect(held.err).toContain('HOLD_NOT_SHARED: other machines cannot see the owner hold');
    expect(stops(fx.read().prs[pr].body)).toHaveLength(0);
    fx.write(d => { d.offline = false; });
    expect(runBin(fx.repo, 'gstack-ship-receipt', ['hold'], author).status).toBe(EXIT.ok);
    expect(stops(fx.read().prs[pr].body)).toHaveLength(1);
    expect(fx.read().prs['63'].body).toBe('a stranger\'s PR');

    const second = authorMachine(fx, pin, 'second-state', 'held-2');
    expect(typeHold(fx, second, 'Hold for the launch date', '--pr', pr).status).toBe(EXIT.ok);
    expect(stops(fx.read().prs[pr].body).map(s => s.reason)).toContain('Hold for the launch date');
    expect(runBin(fx.repo, 'gstack-ship-receipt', ['hold', '--pr', pr], second).status).toBe(EXIT.ok);
    expect(stops(fx.read().prs[pr].body)).toHaveLength(2);
  }, 120_000);
});

describe('an owner approval that names a typed hold lifts that hold', () => {
  const approve = (fx: Fx, machine: Record<string, string>, scope: string, more: { by?: string; outcome?: string } = {}) => {
    const r = runBin(fx.repo, 'gstack-approvals', ['add', '--branch', 'pr-70', '--ask', `Lift owner ${scope}?`, '--scope', scope, '--words', more.outcome === 'rejected' ? 'no, keep it on hold' : 'yes, go ahead', '--by', more.by ?? 'Test Owner', '--outcome', more.outcome ?? 'approved'], machine);
    expect(r.status, r.err).toBe(0);
  };
  const check = (fx: Fx, machine: Record<string, string>, pin: string) =>
    unresolvedCapStopAt(fx.repo.work, { ...process.env, ...fx.repo.env, ...machine }, { branch: 'pr-70', requireBranch: true, head: pin, body: fx.read().prs['70'].body, base: 'main' });
  const idIn = (text: string) => /ship_hold (hold-[a-p]{12})/.exec(text)?.[1] ?? '';
  function held() {
    const fx = setup(), pin = openPr(fx, '70');
    onGitHub(fx, '70');
    fx.repo.git('checkout', '-q', 'pr-70');
    const author = authorMachine(fx, pin);
    const lander = { ...author, GSTACK_STATE_ROOT: path.join(fx.repo.root, 'lander-state'), GSTACK_HOME: path.join(fx.repo.root, 'lander-state') };
    for (const machine of [author, lander]) seedListedReview(fx.repo.work, { ...fx.repo.env, ...machine });
    return { fx, pin, author, lander };
  }

  test('land refuses on both machines, says how to clear it, and merges once each has the approval', () => {
    const { fx, pin, author, lander } = held();
    expect(typeHold(fx, author, 'PR_ROUND_CAP: owner hold').status).toBe(EXIT.ok);
    const on = (m: Record<string, string>, ...more: string[]) => runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '70', '--pin', pin, '--base', 'main', ...more], m);
    const first = on(author);
    const id = idIn(first.err);
    expect(first.err).toContain(`gstack-approvals add --branch pr-70 --ask "Lift owner hold ${id}?" --scope "ship_hold ${id}"`);
    expect(idIn(on(lander).err)).toBe(id);
    for (const [scope, more] of [['ship_hold', {}], ['ship_hold hold-000000000000', {}], [`ship_hold ${id}`, { by: 'gstack' }]] as const) {
      approve(fx, lander, scope, more);
      expect(on(lander).status, scope).toBe(EXIT.refused);
    }
    approve(fx, author, `ship_hold ${id}`);
    expect(on(author, '--dry-run').err).toBe('');
    expect(on(lander).status).toBe(EXIT.refused);
    expect(fx.read().mergeArgs).toBeUndefined();
    approve(fx, lander, `ship_hold ${id}`);
    const landed = on(lander);
    expect(landed.err).toBe('');
    expect(landed.status).toBe(EXIT.ok);
    expect(fx.read().prs['70'].state).toBe('MERGED');
  }, 180_000);

  test('an approval is never refused because its hold id looks like a phone number', () => {
    const marker = (id: string) => ({ reason: `Owner hold, set 2026-01-02T03:04:05Z. See the machine that set it (${id})` });
    const digits = 'hold-378840014520', id = holdId(marker(digits));
    const row = (name: string) => buildRow({ ask: `Lift owner hold ${name}?`, words: 'yes, go ahead', by: 'Test Owner', scope: `ship_hold ${name}`, outcome: 'approved' }, 'pr-70');
    expect(row(digits)).toHaveProperty('code', 'APPROVAL_RECORD_SECRET');
    expect(row(id)).not.toHaveProperty('code');
    expect(holdId(marker(id))).toBe(id);
    for (let run = 0; run < 2_000; run++) expect(holdId({ run: `run-${run}`, head: 'a'.repeat(40), at: '2026-01-02T03:04:05Z' })).toMatch(/^hold-[a-p]{12}$/);
  });

  test('every hold text blocks both machines, clears by its own id, and the next hold blocks again', () => {
    const { fx, pin, author, lander } = held();
    const before = [author, lander].map(m => check(fx, m, pin).blocked);
    expect(before).toEqual([false, false]);
    for (const reason of HOLDS) {
      expect(typeHold(fx, author, reason).status, reason).toBe(EXIT.ok);
      const blocked = check(fx, author, pin), elsewhere = check(fx, lander, pin);
      expect([blocked.blocked, elsewhere.blocked], reason).toEqual([true, true]);
      const id = idIn(blocked.blocked ? blocked.reason : '');
      expect(idIn(elsewhere.blocked ? elsewhere.reason : ''), reason).toBe(id);
      approve(fx, author, `ship_hold ${id}`);
      approve(fx, lander, `ship_hold ${id}`);
      expect([check(fx, author, pin), check(fx, lander, pin)].map(c => (c.blocked ? c.reason : '')), reason).toEqual(['', '']);
    }
    expect(evaluateDispatchGate(fx.repo.work, { ...process.env, ...fx.repo.env, ...author }, { kind: 'pass', nextStep: 'full', base: 'main' })?.reason ?? '').not.toMatch(/stop lock|hold-/);
  }, 300_000);

  test('a machine that read the hold from the pull request keeps the hold itself, so its approval still lifts it', () => {
    const { fx, pin, author, lander } = held();
    typeHold(fx, author, 'owner hold');
    const env = { ...process.env, ...fx.repo.env, ...lander };
    const [mark] = stops(fx.read().prs['70'].body);
    for (let i = 0; i < 2; i += 1) expect(recordExternalPrHistory(fx.repo.work, env, { holds: [mark!] })).toEqual({ ok: true });
    const file = readBranchRoundSummary(fx.repo.work, env)!.file, stored = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(stored().stops.map((s: { reason: string }) => s.reason)).toEqual([mark!.reason]);
    expect(stored().external_prior_stop_locked).toBeUndefined();
    fx.write(d => { d.prs['70'].body = shippedBody('70', pin); });
    expect(check(fx, lander, pin).blocked).toBe(true);
    const was = fs.readFileSync(file, 'utf8');
    approve(fx, lander, `ship_hold ${holdId(mark!)}`);
    expect(check(fx, lander, pin).blocked).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(was);
    approve(fx, lander, `ship_hold ${holdId(mark!)}`, { outcome: 'rejected' });
    expect(check(fx, lander, pin).blocked).toBe(true);
  }, 120_000);

  test('lifting takes off the person\'s hold only: gstack\'s own stop, an open finding and a rejected approval stay', () => {
    const at = '2026-01-02T03:04:05.000Z', head = 'a'.repeat(40);
    const hold = (reason: string, more: object = {}) => ({ source: 'stop', run: 'held-1', head, at, reason, explicit_human_stop: true as const, ...more });
    const row = (more: object = {}) => ({ id: 'a-1', scope: `ship_hold ${holdId(hold('x'))}`, outcome: 'approved', by: 'Test Owner', words: 'yes', ask: 'Lift?', recorded_at: '2026-01-02T03:05:00.000Z', ...more });
    const after = (s: ReturnType<typeof hold>, rows = [row()]) => withoutLiftedHold(s, liftedHolds(rows));
    expect(after(hold('owner hold', { unresolved_blockers: ['src/pay.ts:4:loss'] }))).toEqual({ source: 'stop', run: 'held-1', head, at, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/pay.ts:4:loss'] } as never);
    expect(isHardPermanentStopLock(after(hold('stop_critical_defect: data loss')))).toBe(true);
    for (const kept of [{ recorded_at: '2026-01-02T03:04:04.000Z' }, { words_by: 'relay' }, { words: ' ' }, { by: 'gstack' }, { source: 'autoplan:run@gate_rev=1' }, { recorded_at: 'soon' }, { scope: 'ship_hold' }, { outcome: 'pending' }]) {
      expect(isHardPermanentStopLock(after(hold('owner hold'), [row(kept)])), JSON.stringify(kept)).toBe(true);
    }
    const { fx, pin, author } = held();
    typeHold(fx, author, 'owner hold');
    const blocked = check(fx, author, pin);
    approve(fx, author, `ship_hold ${idIn(blocked.blocked ? blocked.reason : '')}`);
    expect(check(fx, author, pin).blocked).toBe(false);
    approve(fx, author, 'ship_hold', { outcome: 'rejected' });
    expect(check(fx, author, pin).blocked).toBe(true);
  }, 120_000);
});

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

  test('the land lock: a lock an interrupted run left for the same PR is taken over; another PR\'s lock refuses, --break-lock cannot break it mid-merge but breaks a stale one; a lock left after the merge is released by the rerun; a dry rerun verifies nothing', () => {
    const fx = setup();
    const hold = (pr: string, journal: string, minutesAgo: number) => {
      const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      expect(writeLock(fx.repo.work, readLock(fx.repo.work).sha, { pr, holder: 'gone:1', started_at: at, phase_at: at, phase: 'merging', journal }).ok).toBe(true);
    };
    const pin = openPr(fx, '88');
    hold('88', 'land-pin:' + '0'.repeat(40), 0);
    const took = land(fx, '88', pin);
    expect(took.err).toBe('');
    expect(took.out).toContain("LOCK: taking over #88's land lock");
    expect(readLock(fx.repo.work).state).toBe('released');

    const other = openPr(fx, '89');
    hold('90', 'land-pin:' + '1'.repeat(40), 0);
    expect(land(fx, '89', other).err).toContain('(QUEUE_LAND_LOCKED)');
    expect(land(fx, '89', other, ['--break-lock']).err).toContain('mid-merge');
    expect(fx.read().prs['89'].state).toBe('OPEN');
    hold('90', 'land-pin:' + '1'.repeat(40), 11);
    const broke = land(fx, '89', other, ['--break-lock']);
    expect(broke.err).toBe('');
    expect(broke.out).toContain("LOCK: broke #90's lock");

    hold('89', 'land-pin:' + other, 0);
    const again = land(fx, '89', other);
    expect(again.err).toBe('');
    expect(again.out).toContain('LOCK: released the land lock an earlier run of this land left');
    expect(readLock(fx.repo.work).state).toBe('released');
    const dry = land(fx, '89', other, ['--dry-run']);
    expect(dry.out).toContain('DRY-RUN: nothing verified');
  }, 120_000);

  test.skipIf(process.platform !== 'linux')('the land lock: another PR\'s lock whose land process has exited is taken over without --break-lock, logged, and the land merges; the lock it writes names its process and expiry', () => {
    const fx = setup();
    const self = thisProcess()!;
    const exited = spawnSync('setsid', ['sh', '-c', 'cat /proc/$$/stat'], { encoding: 'utf8', timeout: 10_000 });
    const f = exited.stdout.slice(exited.stdout.lastIndexOf(')') + 2).split(' ');
    const pid = Number(exited.stdout.split(' ')[0]);
    const at = new Date().toISOString();
    expect(writeLock(fx.repo.work, readLock(fx.repo.work).sha, { pr: '90', holder: `gone:${pid}`, started_at: at, phase_at: at, phase: 'merging', journal: 'land-pin:' + '1'.repeat(40), proc: { ...self, pid, pgid: Number(f[2]), start: Number(f[19]), mark: 'gone' } }).ok).toBe(true);
    const pin = openPr(fx, '89');
    const r = land(fx, '89', pin);
    expect(r.status, r.err).toBe(EXIT.ok);
    expect(r.out).toContain(`LOCK_TAKEOVER: #90's land lock (holder gone:${pid}, phase merging, since ${at}): its land (process ${pid}) and every process it started have exited`);
    expect(fx.read().prs['89'].state).toBe('MERGED');
    expect(readLock(fx.repo.work).state).toBe('released');
    const took = fx.repo.git('log', '--format=%H %s', LAND_LOCK_REF).split('\n').find(l => l.includes('(took over #90'))!.split(' ')[0]!;
    expect(JSON.parse(fx.repo.git('show', `${took}:lock.json`))).toMatchObject({ pr: '89', proc: { boot: self.boot }, took_over: { pr: '90', holder: `gone:${pid}` }, expires_at: expect.any(String) });
  }, 120_000);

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

  test('QUEUE_RECEIPT_MISSING: no /ship receipt in the PR body', () => {
    const fx = setup();
    const pin = openPr(fx, '15', { shipped: false });
    refused(fx, land(fx, '15', pin), 'QUEUE_RECEIPT_MISSING');
  }, 90_000);

  test('QUEUE_RECEIPT_BASE_MISMATCH: a #3570 child retargeted to main while its parent is open lands nothing; a GST-1199 child reviewed against main still lands', () => {
    const fx = setup();
    const { repo } = fx;
    openPr(fx, '17');
    const child = (pr: string, base: string): string => {
      repo.git('checkout', '-q', 'origin/pr-17', '-B', 'pr-' + pr);
      fs.writeFileSync(path.join(repo.work, 'pr-' + pr + '.txt'), pr + '\n');
      fs.writeFileSync(path.join(repo.work, 'changelog.d', 'pr-' + pr + '.md'), '- #' + pr + ' change\n');
      repo.git('add', '-A');
      repo.git('commit', '-q', '-m', 'pr ' + pr);
      repo.git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/pr-' + pr);
      const head = repo.git('rev-parse', 'HEAD');
      fx.write(d => { d.prs[pr] = { state: 'OPEN', baseRefName: 'main', headRefName: 'pr-' + pr, isCrossRepository: false, title: 'PR ' + pr, body: shippedBody(pr, head, { base }) }; });
      markReady(fx, pr, head);
      repo.git('checkout', '-q', '--detach', 'origin/main');
      return head;
    };
    const before = remote(fx, 'main');
    const retargeted = child('171', 'pr-17');
    const r = land(fx, '171', retargeted);
    refused(fx, r, 'QUEUE_RECEIPT_BASE_MISMATCH');
    expect(r.err).toContain("PR #171's ship receipt was reviewed against pr-17, not main");
    expect(remote(fx, 'main')).toBe(before);
    const reviewedOnMain = child('172', 'origin/main');
    const ok = land(fx, '172', reviewedOnMain);
    expect(ok.err).toBe('');
    expect(ok.status).toBe(EXIT.ok);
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

  test('QUEUE_NOT_READY: no READY note at the pin', () => {
    const fx = setup();
    const pin = openPr(fx, '16', { ready: false });
    const r = land(fx, '16', pin);
    refused(fx, r, 'QUEUE_NOT_READY');
    expect(r.err).toContain('gstack-ship-queue ready --pr 16');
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
        persist(fx.repo.work, [{ schema: 1, kind: 'ready', repo_key: repoIdentity(fx.repo.work).key, pr: '26', head: pin, base_sha: fx.repo.git('rev-parse', 'origin/main'), ready_at: now, screen: { choice: 'no-screen', policy: null, nonce: null, run: null, merge_sha: null }, updated_at: now, plan: { line, state: 'exempt', reason: line.replace('Plan: exempt: ', ''), resolver: 1 }, review: notedReviewOf(pin) } as any]);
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
    expect(missing.out + missing.err).toContain('cannot be dispatched, so edit the PR title or body to rerun it');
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

// Value: protects=the authority for an owner gate disposition is the lander's explicit acceptance, re-derived from the approval
//   store at the pin (GSTA-518 audit B1, N5): a row the lane wrote itself, a receipt or PR body that hides or invents one, and an
//   accepted id that names nothing all refuse, and verify --pin agrees with land line for line; fails_when=land trusts the
//   receipt, merges an unaccepted disposition, or verify and land print different GATE_DISPOSITION lines; seam=pinAcceptance
//   (lib/ship-queue-land-direct.ts) over gateAcceptance (lib/gate-dispositions.ts); no_claim=who wrote a well-formed row
describe('land --pin and verify --pin accept owner gate dispositions (GST-2491)', () => {
  const F = 'tests/balance.test.ts:3:gate-integrity', G = '69c7c3432501', REASON = 'fed-careless gate allows 6 of 48 seeds';
  const prep = () => { const fx = setup(); fx.env.GSTACK_APPROVALS_MIRROR = '0'; return fx; };
  const storeEnv = (fx: Fx) => ({ ...process.env, ...fx.repo.env, ...fx.env });
  const record = (fx: Fx, pr: string, head: string) => runBin(fx.repo, 'gstack-approvals', ['gate', '--branch', 'pr-' + pr, '--finding', F, '--gate-id', G, '--head', head, '--reason', REASON, '--words', 'Do it', '--by', 'Founderstar Captain (FOUN-1)'], fx.env);
  const applied = (fx: Fx, pr: string, head: string) => appliedGateDispositions(fx.repo.work, { branch: 'pr-' + pr, pin: head, env: storeEnv(fx) }).applied;
  const bodyWith = (pr: string, head: string, ds: GateDisposition[], lines = ds) => shippedBody(pr, head, ds.length ? { gate_dispositions: ds } : {}) + lines.map(d => `\nGate disposition: ${gateDispositionText(d)}\n`).join('');
  const setBody = (fx: Fx, pr: string, body: string) => fx.write(d => { d.prs[pr].body = body; });
  const verify = (fx: Fx, pr: string, pin: string, extra: string[] = []) => runBin(fx.repo, 'gstack-ship-queue', ['verify', '--pr', pr, '--pin', pin, '--base', 'main', ...extra], fx.env);
  const gateLines = (out: string) => out.split('\n').filter(l => l.startsWith('GATE_DISPOSITION'));
  const why = (err: string) => err.replace(/^gstack-ship-queue (?:land|verify): /m, '');

  test('end to end: the owner records, the unattended review reads CURRENT, ready prints it, land refuses until the lander accepts it, and verify agrees', () => {
    const fx = prep();
    const head = openPr(fx, '41', { ready: false });
    fx.repo.git('checkout', '-q', 'pr-41');
    const lane = { ...fx.env, GSTACK_SESSION_KIND: 'unattended' };
    const start = runBin(fx.repo, 'gstack-review-log', ['--start', 'review'], lane);
    expect(start.status, start.err).toBe(0);
    const row = { skill: 'review', timestamp: '2026-11-11T20:30:13Z', via: 'ship', review_scope: 'frozen', pass: 1, range_base: null, completed: true, converged: true, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
      findings: [{ fingerprint: F, severity: 'CRITICAL', locus: 'diff', kind: 'defect', blocking: true, raised_by: 'core', gate: 'RH-15', gate_id: G, action: 'kept', reason: 'owner approved' }] };
    const logged = runBin(fx.repo, 'gstack-review-log', [JSON.stringify(row), '--finish', start.out.trim()], lane);
    expect(logged.status, logged.err).toBe(0);
    const review = () => runBin(fx.repo, 'gstack-review-read', [], fx.env).out.split('\n---CONFIG---')[0]!.split('\n')
      .flatMap(l => { try { const v = JSON.parse(l); return v?.skill === 'review' ? [v] : []; } catch { return []; } }).at(-1);
    expect([review().review_freshness.status, review().findings[0].action]).toEqual(['UNVERIFIED', 'open']);
    const rec = record(fx, '41', head);
    expect(rec.status, rec.err).toBe(0);
    const id = rec.out.split(' ')[1]!;
    expect([review().review_freshness.status, review().findings[0].action, review().findings[0].disposition]).toEqual(['CURRENT', 'kept', id]);
    const ds = applied(fx, '41', head);
    expect(ds.map(d => d.approval)).toEqual([id]);
    setBody(fx, '41', bodyWith('41', head, ds));
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(), head, verdict: 'pass', checks: FULL_CHECKS }));
    const ready = runBin(fx.repo, 'gstack-ship-queue', ['ready', '--pr', '41', '--pregate', pregate, '--base', 'main'], fx.env);
    expect(ready.status, ready.out + ready.err).toBe(EXIT.ok);
    expect(gateLines(ready.out)).toEqual([`GATE_DISPOSITION: ${gateDispositionText(ds[0]!)}`, expect.stringMatching(new RegExp(`^GATE_DISPOSITIONS: applied=${id} store=`))]);
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    const bare = land(fx, '41', head);
    expect([bare.status, bare.err]).toEqual([EXIT.refused, expect.stringContaining(`disposition ${id} is not accepted`)]);
    expect(bare.err).toContain('(QUEUE_GATE_DISPOSITION)');
    expect(fx.read().mergeArgs).toBeUndefined();
    const checked = verify(fx, '41', head);
    expect([checked.status, why(checked.err)]).toEqual([EXIT.refused, why(bare.err)]);
    expect(gateLines(checked.out)).toEqual(gateLines(bare.out));
    const ok = verify(fx, '41', head, ['--accept-gate-disposition', id]);
    expect(ok.status, ok.out + ok.err).toBe(EXIT.ok);
    expect(ok.out).toContain(`VERIFY_PIN: ok #41 at ${head.slice(0, 12)}`);
    expect(fx.read().mergeArgs).toBeUndefined();
    const landed = land(fx, '41', head, ['--accept-gate-disposition', id]);
    expect(landed.status, landed.out + landed.err).toBe(EXIT.ok);
    expect(landed.out).toContain('MERGED: #41 as ');
    expect(gateLines(landed.out)).toEqual(gateLines(ok.out));
    expect(gateLines(landed.out)[1]).toContain(`accepted=${id}`);
  }, 180_000);

  // Value: protects=a disposition recorded on the /ship machine reaches a lander on another machine through the READY note, still
  //   only by the lander's explicit acceptance, and a note row edited after ready wrote it counts for nothing; fails_when=land on a
  //   machine without the store refuses QUEUE_GATE_DISPOSITION (#4581 needed GSTACK_APPROVALS_DIR pointed at a hand copy), lands an
  //   unaccepted disposition, or trusts an edited note row; seam=ready's note and pinAcceptance; no_claim=a security-class row, which
  //   stays store-only so the public notes ref never carries its words
  test('#4581: land on a machine without the store reads the signed row ready copied into the READY note', () => {
    const fx = prep();
    const head = openPr(fx, '44', { ready: false });
    fx.repo.git('checkout', '-q', 'pr-44');
    const rec = record(fx, '44', head);
    expect(rec.status, rec.err).toBe(0);
    const id = rec.out.split(' ')[1]!;
    const ds = applied(fx, '44', head);
    setBody(fx, '44', bodyWith('44', head, ds));
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(), head, verdict: 'pass', checks: FULL_CHECKS }));
    const ready = runBin(fx.repo, 'gstack-ship-queue', ['ready', '--pr', '44', '--pregate', pregate, '--base', 'main'], fx.env);
    expect(ready.status, ready.out + ready.err).toBe(EXIT.ok);
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    const elsewhere = { ...fx.env, GSTACK_STATE_ROOT: path.join(fx.repo.root, 'lander-state') };
    const landAt = (env: Record<string, string>, extra: string[] = []) => runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '44', '--pin', head, '--base', 'main', ...extra], env);
    expect(appliedGateDispositions(fx.repo.work, { branch: 'pr-44', pin: head, env: { ...storeEnv(fx), GSTACK_STATE_ROOT: elsewhere.GSTACK_STATE_ROOT } }).applied).toEqual([]);
    const bare = landAt(elsewhere);
    expect([bare.status, bare.err]).toEqual([EXIT.refused, expect.stringContaining(`disposition ${id} is not accepted`)]);
    expect(gateLines(bare.out)[0]).toBe(`GATE_DISPOSITION: ${gateDispositionText(ds[0]!)}`);
    expect(gateLines(bare.out)[1]).toContain('ready_note_rows=1');
    const landed = landAt(elsewhere, ['--accept-gate-disposition', id]);
    expect(landed.status, landed.out + landed.err).toBe(EXIT.ok);
    expect(landed.out).toContain('MERGED: #44 as ');
  }, 180_000);

  test('#4581: an edited READY note row counts for nothing, so land elsewhere still refuses', () => {
    const fx = prep();
    const head = openPr(fx, '45', { ready: false });
    const rec = record(fx, '45', head);
    expect(rec.status, rec.err).toBe(0);
    const loc = locate({ cwd: fx.repo.work, env: storeEnv(fx), branch: 'pr-45' }) as StoreLocation;
    const row = JSON.parse(fs.readFileSync(loc.file, 'utf8').trim().split('\n').at(-1)!) as ApprovalRow;
    const edited = { ...row, ask: row.ask.replace(REASON, 'the gate is fine') };
    const env = { ...storeEnv(fx), GSTACK_STATE_ROOT: path.join(fx.repo.root, 'lander-state') };
    expect(appliedGateDispositions(fx.repo.work, { branch: 'pr-45', pin: head, env, noted: [edited] }).applied).toEqual([]);
    expect(appliedGateDispositions(fx.repo.work, { branch: 'pr-45', pin: head, env, noted: [row] }).applied.map(d => d.approval)).toEqual([row.id]);
    const other = appliedGateDispositions(fx.repo.work, { branch: 'pr-46', pin: head, env, noted: [row] }).applied;
    expect(other).toEqual([]);
  }, 120_000);

  test('#4581: a newer store row for the same finding wins over an older READY note row', () => {
    const fx = prep();
    const head = openPr(fx, '47', { ready: false });
    expect(record(fx, '47', head).status).toBe(0);
    const loc = locate({ cwd: fx.repo.work, env: storeEnv(fx), branch: 'pr-47' }) as StoreLocation;
    const older = JSON.parse(fs.readFileSync(loc.file, 'utf8').trim().split('\n').at(-1)!) as ApprovalRow;
    const again = runBin(fx.repo, 'gstack-approvals', ['gate', '--branch', 'pr-47', '--finding', F, '--gate-id', G, '--head', head, '--reason', 'owner re-ruled after ready', '--words', 'Do it', '--by', 'Founderstar Captain (FOUN-1)'], fx.env);
    expect(again.status, again.err).toBe(0);
    const newer = JSON.parse(fs.readFileSync(loc.file, 'utf8').trim().split('\n').at(-1)!) as ApprovalRow;
    expect(newer.id).not.toBe(older.id);
    expect(appliedGateDispositions(fx.repo.work, { branch: 'pr-47', pin: head, env: storeEnv(fx), noted: [older] }).applied.map(d => d.approval)).toEqual([newer.id]);
  }, 120_000);

  test('a row the lane appends to the store by hand, digest and all, still needs the lander: land refuses and prints it, a wrong id refuses, and the accepted id lands', () => {
    const fx = prep();
    const head = openPr(fx, '42');
    const loc = locate({ cwd: fx.repo.work, env: storeEnv(fx), branch: 'pr-42' }) as StoreLocation;
    const forged = buildRow({ ...gateDispositionRow(F, G, head, 'the lane says the owner agreed'), words: 'Do it', by: 'Owner', source: GATE_SOURCE }, 'pr-42') as ApprovalRow;
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    fs.appendFileSync(loc.file, JSON.stringify({ ...forged, digest: gateDispositionDigest(forged as unknown as Record<string, unknown>) }) + '\n');
    const ds = applied(fx, '42', head);
    expect(ds.map(d => d.approval)).toEqual([forged.id]);
    setBody(fx, '42', bodyWith('42', head, ds));
    const line = `GATE_DISPOSITION: ${gateDispositionText(ds[0]!)}`;
    const bare = land(fx, '42', head);
    expect([bare.status, gateLines(bare.out)[0], bare.err]).toEqual([EXIT.refused, line, expect.stringContaining(`disposition ${forged.id} is not accepted`)]);
    const wrong = land(fx, '42', head, ['--accept-gate-disposition', forged.id, '--accept-gate-disposition', 'a-000000000000']);
    expect([wrong.status, wrong.err]).toEqual([EXIT.refused, expect.stringContaining('--accept-gate-disposition a-000000000000 names no disposition the store applies')]);
    expect(verify(fx, '42', head, ['--accept-gate-disposition', 'a-000000000000']).status).toBe(EXIT.refused);
    expect(land(fx, '42', head, ['--accept-gate-disposition', 'undefined']).status).toBe(EXIT.usage);
    const landed = land(fx, '42', head, ['--accept-gate-disposition', forged.id]);
    expect(landed.status, landed.out + landed.err).toBe(EXIT.ok);
    expect(gateLines(landed.out)[0]).toBe(line);
  }, 120_000);

  test('the receipt omitting a disposition, the body dropping its line, and the receipt listing one the store lacks refuse land and verify alike', () => {
    const fx = prep();
    const head = openPr(fx, '43');
    const rec = record(fx, '43', head);
    expect(rec.status, rec.err).toBe(0);
    const id = rec.out.split(' ')[1]!;
    const ds = applied(fx, '43', head);
    const invented = { ...ds[0]!, approval: 'a-111111111111' };
    for (const [body, problem] of [
      [bodyWith('43', head, [], ds), 'the receipt has no gate_dispositions field'],
      [shippedBody('43', head, { gate_dispositions: [] }) + `\nGate disposition: ${gateDispositionText(ds[0]!)}\n`, `the receipt omits applied disposition ${id}`],
      [bodyWith('43', head, ds, []), 'the PR body lacks the line "Gate disposition: '],
      [bodyWith('43', head, [...ds, invented]), 'the receipt lists disposition a-111111111111, which the store'],
    ] as const) {
      setBody(fx, '43', body);
      const l = land(fx, '43', head, ['--accept-gate-disposition', id, '--dry-run']);
      const v = verify(fx, '43', head, ['--accept-gate-disposition', id]);
      expect([l.status, l.err]).toEqual([EXIT.refused, expect.stringContaining(problem)]);
      expect([v.status, why(v.err), gateLines(v.out)]).toEqual([EXIT.refused, why(l.err), gateLines(l.out)]);
    }
    setBody(fx, '43', bodyWith('43', head, ds));
    expect(verify(fx, '43', head, ['--accept-gate-disposition', id]).status).toBe(EXIT.ok);
  }, 120_000);

  // Value: protects=a merger that reads another state root, or a store that lost the row after the receipt was written, never lands a
  //   PR whose review an owner disposition cleared with zero accepted ids (the ab73c3f audit's B1); fails_when=a receipt id the store
  //   lacks, or a field-less receipt beside a row, reads as nothing to accept; seam=gateAcceptance via land and verify
  test('another state root at merge, a row removed after the receipt, or a field-less receipt beside a row refuses; an explicit [] with an empty store lands', () => {
    const fx = prep();
    const head = openPr(fx, '44');
    const rec = record(fx, '44', head);
    expect(rec.status, rec.err).toBe(0);
    const id = rec.out.split(' ')[1]!;
    const ds = applied(fx, '44', head);
    setBody(fx, '44', bodyWith('44', head, ds));
    const other = { ...fx.env, GSTACK_STATE_ROOT: path.join(fx.repo.root, 'merger-state'), GSTACK_HOME: path.join(fx.repo.root, 'merger-state') };
    const elsewhere = runBin(fx.repo, 'gstack-ship-queue', ['verify', '--pr', '44', '--pin', head, '--base', 'main', '--accept-gate-disposition', id], other);
    expect([elsewhere.status, elsewhere.err]).toEqual([EXIT.refused, expect.stringContaining('may read another GSTACK_STATE_ROOT or approvals mirror')]);
    const landElsewhere = runBin(fx.repo, 'gstack-ship-queue', ['land', '--pr', '44', '--pin', head, '--base', 'main', '--dry-run', '--accept-gate-disposition', id], other);
    expect([landElsewhere.status, why(landElsewhere.err)]).toEqual([EXIT.refused, why(elsewhere.err)]);
    const store = (locate({ cwd: fx.repo.work, env: storeEnv(fx), branch: 'pr-44' }) as StoreLocation).file;
    const kept = fs.readFileSync(store, 'utf8');
    fs.rmSync(store);
    const removed = land(fx, '44', head, ['--dry-run', '--accept-gate-disposition', id]);
    expect([removed.status, removed.err]).toEqual([EXIT.refused, expect.stringContaining(`the receipt lists disposition ${id}, which the store at`)]);
    expect(verify(fx, '44', head, ['--accept-gate-disposition', id]).status).toBe(EXIT.refused);
    fs.writeFileSync(store, kept);
    setBody(fx, '44', shippedBody('44', head) + `\nGate disposition: ${gateDispositionText(ds[0]!)}\n`);
    const fieldless = land(fx, '44', head, ['--dry-run', '--accept-gate-disposition', id]);
    expect([fieldless.status, fieldless.err]).toEqual([EXIT.refused, expect.stringContaining('the receipt has no gate_dispositions field')]);
    expect(verify(fx, '44', head, ['--accept-gate-disposition', id]).status).toBe(EXIT.refused);
    const pin = openPr(fx, '45');
    setBody(fx, '45', shippedBody('45', pin, { gate_dispositions: [] }));
    expect(verify(fx, '45', pin).status).toBe(EXIT.ok);
    const landed = land(fx, '45', pin);
    expect(landed.status, landed.out + landed.err).toBe(EXIT.ok);
    expect(gateLines(landed.out)).toEqual([]);
  }, 180_000);

  test('a git error while deriving the dispositions refuses instead of reading as not applied (N1)', () => {
    const fx = prep();
    const head = openPr(fx, '46');
    expect(record(fx, '46', head).status).toBe(0);
    const r = gateAcceptance({ cwd: fx.repo.work, branch: 'pr-46', pin: 'f'.repeat(40), body: '', receipt: { gate_dispositions: [] } as any, env: storeEnv(fx) });
    expect(r.failure?.message).toContain(`the pin ${'f'.repeat(12)} is not a commit in this clone`);
    expect(r.failure).toMatchObject({ code: 'QUEUE_GATE_DISPOSITION', message: expect.stringContaining('cannot be derived') });
  }, 60_000);

  // Value: protects=a row whose head a rewrite and gc removed never strands land, verify or ready (the 0a9a0c4 review's blocker),
  //   while a shallow clone, which cannot prove ancestry, refuses; fails_when=git's exit 128 on the missing head refuses for good,
  //   or a shallow clone reads an unprovable row as not applied; seam=appliedGateDispositions via ready, verify and land
  test('a row whose head a rewrite and gc removed is not applied: ready, verify and land proceed; a shallow clone refuses and says to deepen it', () => {
    const fx = prep();
    const old = openPr(fx, '47', { ready: false });
    expect(record(fx, '47', old).status).toBe(0);
    fx.repo.git('checkout', '-q', 'pr-47');
    fx.repo.git('commit', '-q', '--amend', '-m', 'pr 47 rewritten');
    fx.repo.git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/pr-47');
    const head = fx.repo.git('rev-parse', 'HEAD');
    for (const dir of [['-C', fx.repo.work], ['--git-dir', fx.repo.origin]]) {
      fx.repo.git(...dir, 'reflog', 'expire', '--expire=now', '--all');
      fx.repo.git(...dir, 'gc', '-q', '--prune=now');
    }
    expect([spawnCheck(fx.repo.work, old), spawnCheck(fx.repo.origin, old), spawnCheck(fx.repo.work, head)]).toEqual([false, false, true]);
    expect(applied(fx, '47', head)).toEqual([]);
    setBody(fx, '47', shippedBody('47', head, { gate_dispositions: [] }));
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(), head, verdict: 'pass', checks: FULL_CHECKS }));
    const ready = runBin(fx.repo, 'gstack-ship-queue', ['ready', '--pr', '47', '--pregate', pregate, '--base', 'main'], fx.env);
    expect(ready.status, ready.out + ready.err).toBe(EXIT.ok);
    expect(gateLines(ready.out)).toEqual([]);
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    const ok = verify(fx, '47', head);
    expect(ok.status, ok.out + ok.err).toBe(EXIT.ok);
    const landed = land(fx, '47', head);
    expect(landed.status, landed.out + landed.err).toBe(EXIT.ok);
    expect(landed.out).toContain('MERGED: #47 as ');
    const shallow = path.join(fx.repo.root, 'shallow');
    fx.repo.git('clone', '-q', '--depth', '1', '--branch', 'pr-47', 'file://' + fx.repo.origin, shallow);
    fx.repo.git('-C', shallow, 'config', 'remote.origin.url', fx.repo.git('config', 'remote.origin.url'));
    const r = gateAcceptance({ cwd: shallow, branch: 'pr-47', pin: head, body: '', receipt: { gate_dispositions: [] } as any, env: storeEnv(fx) });
    expect([r.failure?.code, r.failure?.message]).toEqual(['QUEUE_GATE_DISPOSITION', expect.stringContaining('this clone is shallow')]);
    expect(r.failure?.message).toContain('deepen the clone (git fetch --unshallow)');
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

describe('the review a READY note records (lib/ready-review.ts)', () => {
  const queue = (fx: Fx, args: string[], state: string) => {
    const env = { ...fx.env, GSTACK_STATE_ROOT: path.join(fx.repo.root, state) };
    seedListedReview(fx.repo.work, { ...fx.repo.env, ...env });
    return runBin(fx.repo, 'gstack-ship-queue', [...args, '--base', 'main'], env);
  };
  const ready = (fx: Fx, pr: string, state = 'lane') => {
    fx.repo.git('checkout', '-q', 'pr-' + pr);
    const head = fx.repo.git('rev-parse', 'HEAD');
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(), head, verdict: 'pass', checks: FULL_CHECKS }));
    const r = queue(fx, ['ready', '--pr', pr, '--pregate', pregate], state);
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    return r;
  };
  const review = (fx: Fx, pr: string, blockers = 0) => {
    fx.repo.git('checkout', '-q', 'pr-' + pr);
    seedRecordedReview({ work: fx.repo.work, env: { ...fx.repo.env, GSTACK_STATE_ROOT: path.join(fx.repo.root, 'lane') }, root: fx.repo.root, blockers });
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
  };
  const note = (fx: Fx) => {
    const notes = (...a: string[]) => fx.repo.git('--git-dir', fx.repo.origin, 'notes', '--ref=refs/notes/gstack-trains', ...a);
    return notes('list').split('\n').map(l => notes('show', l.split(' ')[1]!)).find(t => JSON.parse(t).kind === 'ready')!;
  };
  const body = (fx: Fx, pr: string, text: string) => fx.write(d => { d.prs[pr].body = text; });
  const lander = (fx: Fx, pr: string, pin: string) => [queue(fx, ['verify', '--pr', pr, '--pin', pin], 'lander'), queue(fx, ['land', '--pr', pr, '--pin', pin], 'lander')];

  test('ready records the reviewers it read here, and a count typed into the pull request afterwards cannot land', () => {
    const fx = setup();
    fx.repo.reviewed = false;
    const pin = openPr(fx, '61', { ready: false });
    for (const r of lander(fx, '61', pin)) expect([r.status, r.err]).toEqual([EXIT.refused, expect.stringContaining('no READY note for #61')]);
    const none = ready(fx, '61');
    expect([none.status, none.err]).toEqual([EXIT.refused, expect.stringContaining('this machine has no record of that review')]);
    expect(none.err).toContain('run gstack-ship-queue ready --pr 61 again on the machine that holds this pull request\'s review files');
    review(fx, '61');
    const ok = ready(fx, '61');
    expect(ok.status, ok.err).toBe(EXIT.ok);
    expect(ok.out).toContain('READY_REVIEW: reviewed passes=1 blocking_found=0 fix_checks=0 ledgers_read=1 readers=1');
    const text = note(fx);
    expect(JSON.parse(text).review).toEqual({
      state: 'reviewed', head: pin, tree: fx.repo.git('rev-parse', `${pin}^{tree}`), passes: 1, ledgers_read: 1,
      readers: [{ role: 'adversarial-native', tree: fx.repo.git('rev-parse', `${pin}^{tree}`), reply_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      ledger_sha256: [expect.stringMatching(/^[0-9a-f]{64}$/)],
    });
    for (const secret of [fx.repo.root, fs.realpathSync(fx.repo.root), os.hostname(), 'NO FINDINGS']) expect(text).not.toContain(secret);
    body(fx, '61', shippedBody('61', pin, { review_loop: { passes: 3, blocking_found: 0, deferred: 0, scope: 'frozen', ledgers_read: 3 } }));
    for (const r of lander(fx, '61', pin)) {
      expect([r.status, r.err]).toEqual([EXIT.refused, expect.stringContaining('counts passes=3 blocking_found=0 fix_checks=0 ledgers_read=3, more than the READY note recorded: passes=1')]);
    }
    const typed = ready(fx, '61');
    expect([typed.status, typed.err]).toEqual([EXIT.refused, expect.stringContaining('rewrite the receipt with gstack-ship-receipt write')]);
    expect(fx.read().mergeArgs).toBeUndefined();
    body(fx, '61', shippedBody('61', pin));
    const elsewhere = ready(fx, '61', 'lander');
    expect(elsewhere.status, elsewhere.err).toBe(EXIT.ok);
    expect(JSON.parse(note(fx)).review).toEqual(JSON.parse(text).review);
    for (const r of lander(fx, '61', pin)) expect(r.status, r.err).toBe(EXIT.ok);
    expect(fx.read().mergeArgs).toBeDefined();
  }, 240_000);

  test('ready refuses a recorded review of other code or with an open critical finding, whatever the receipt counts', () => {
    const fx = setup();
    fx.repo.reviewed = false;
    openPr(fx, '62', { ready: false });
    review(fx, '62', 1);
    const open = ready(fx, '62');
    expect([open.status, open.err]).toEqual([EXIT.refused, expect.stringMatching(/left 1 blocking finding open that nothing has closed at \w+: worker\.ts:1:p1\/adversarial-native#1\./)]);
    openPr(fx, '63', { ready: false, edit: work => fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 1;\n') });
    review(fx, '63');
    fx.repo.git('checkout', '-q', 'pr-63');
    fs.writeFileSync(path.join(fx.repo.work, 'worker.ts'), 'export const size = 2;\n');
    fx.repo.git('commit', '-qam', 'change after the review');
    fx.repo.git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/pr-63');
    body(fx, '63', shippedBody('63', fx.repo.git('rev-parse', 'HEAD')));
    const moved = ready(fx, '63');
    expect([moved.status, moved.err]).toEqual([EXIT.refused, expect.stringContaining('REVIEW_TREE_MISMATCH')]);
  }, 180_000);

  test('a note an older gstack wrote refuses with the way out, and rerunning ready lands it', () => {
    const fx = setup();
    const pin = openPr(fx, '64', { ready: false });
    markReady(fx, '64', pin, null);
    for (const r of lander(fx, '64', pin)) {
      expect([r.status, r.err]).toEqual([EXIT.refused, expect.stringContaining('does not say whether reviewers ran; an older gstack wrote it')]);
      expect(r.err).toContain('on the machine that reviewed the pull request, from its checkout, run gstack-ship-queue ready --pr 64 --no-screen with this same gstack build');
    }
    expect(fx.read().mergeArgs).toBeUndefined();
    expect(ready(fx, '64').status).toBe(EXIT.ok);
    for (const r of lander(fx, '64', pin)) expect(r.status, r.err).toBe(EXIT.ok);
  }, 180_000);

  test('a receipt an older gstack wrote without naming its reviewer run lands on what ready reads here, and never without a review', () => {
    const fx = setup();
    fx.repo.reviewed = false;
    const pin = openPr(fx, '66', { ready: false, edit: work => fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 1;\n') });
    const loop = { passes: 1, blocking_found: 0, deferred: 0, scope: 'frozen' };
    body(fx, '66', shippedBody('66', pin, { review_loop: loop }));
    const none = ready(fx, '66');
    expect([none.status, none.err]).toEqual([EXIT.refused, expect.stringContaining('REVIEW_SUBSTANTIVE_MISSING: the receipt records no reviewer run')]);
    markReady(fx, '66', pin, null);
    for (const r of lander(fx, '66', pin)) expect([r.status, r.err]).toEqual([EXIT.refused, expect.stringContaining('does not say whether reviewers ran')]);
    review(fx, '66');
    const ok = ready(fx, '66');
    expect(ok.status, ok.err).toBe(EXIT.ok);
    expect(ok.out).toContain('READY_REVIEW: reviewed passes=1 blocking_found=0 fix_checks=0 ledgers_read=1 readers=1');
    for (const r of lander(fx, '66', pin)) expect(r.status, r.err).toBe(EXIT.ok);
  }, 240_000);

  test('a docs-only pull request nobody reviewed is noted as not required, never as reviewed, and lands', () => {
    const fx = setup();
    fx.repo.reviewed = false;
    const pin = openPr(fx, '65', { ready: false, edit: work => { fs.rmSync(path.join(work, 'pr-65.txt')); fs.writeFileSync(path.join(work, 'GUIDE.md'), '# Guide\n\nRun the worker from the project folder.\n'); } });
    body(fx, '65', shippedBody('65', pin, { review_loop: undefined }));
    const ok = ready(fx, '65');
    expect(ok.status, ok.err).toBe(EXIT.ok);
    expect(ok.out).toContain('READY_REVIEW: not_required\n');
    expect(JSON.parse(note(fx)).review).toEqual({ state: 'not_required', head: pin, tree: fx.repo.git('rev-parse', `${pin}^{tree}`) });
    body(fx, '65', shippedBody('65', pin));
    expect(lander(fx, '65', pin).map(r => [r.status, r.err.includes('counts reviewers, but the READY note recorded not_required')])).toEqual([[EXIT.refused, true], [EXIT.refused, true]]);
    body(fx, '65', shippedBody('65', pin, { review_loop: undefined }));
    for (const r of lander(fx, '65', pin)) expect(r.status, r.err).toBe(EXIT.ok);
  }, 180_000);
});

describe('a rejected ship_hold approval stops every machine until the owner approves', () => {
  const answer = (fx: Fx, machine: Record<string, string>, pr: string, outcome: 'approved' | 'rejected', scope = 'ship_hold') =>
    runBin(fx.repo, 'gstack-approvals', ['add', '--branch', `pr-${pr}`, '--ask', `May this ship (${scope})?`, '--scope', scope, '--words', outcome === 'rejected' ? 'No, customer data is exposed' : 'Yes, ship it now', '--by', 'Test Owner', '--outcome', outcome], machine);
  const machines = (fx: Fx) => {
    const at = (name: string) => ({ ...fx.env, GSTACK_PROJECT_SLUG: 'held-repo', GSTACK_STATE_ROOT: path.join(fx.repo.root, name), GSTACK_HOME: path.join(fx.repo.root, name), GSTACK_CAPY: '' });
    return { author: at('author-state'), lander: at('lander-state') };
  };
  const onLander = (fx: Fx, lander: Record<string, string>, pr: string, pin: string, ...more: string[]) => runBin(fx.repo, 'gstack-ship-queue', [...more, '--pr', pr, '--pin', pin, '--base', 'main'], lander);

  for (const kind of ['code', 'docs'] as const) test(`a ${kind} change with a receipt and READY is refused by the machine that lands it, and lands once the owner approves where the rejection was recorded`, () => {
    const fx = setup(), pr = '80';
    const pin = openPr(fx, pr, kind === 'docs' ? { edit: docsOnly(pr) } : {});
    onGitHub(fx, pr);
    fx.repo.git('checkout', '-q', 'main');
    const { author, lander } = machines(fx), before = fx.read().prs[pr].body as string;
    expect(onLander(fx, lander, pr, pin, 'land', '--dry-run').err).toBe('');
    const no = answer(fx, author, pr, 'rejected');
    expect(no.out).toContain('APPROVAL_RECORDED:');
    expect(no.err).toContain(`HOLD_SHARED: PR #${pr} shows owner hold hold-`);
    expect(no.status).toBe(EXIT.ok);
    const body = fx.read().prs[pr].body as string;
    expect(body).not.toContain('customer data');
    expect(stops(body)).toHaveLength(1);
    for (const cmd of [['verify'], ['land', '--dry-run'], ['land']]) {
      const r = onLander(fx, lander, pr, pin, ...cmd);
      expect(r.err, cmd.join(' ')).toContain('the owner lifts hold-');
      expect(r.status, cmd.join(' ')).toBe(EXIT.refused);
    }
    const env = { ...process.env, ...fx.repo.env, ...lander };
    fx.repo.git('checkout', '-q', `pr-${pr}`);
    expect(recordExternalPrHistory(fx.repo.work, env, { holds: stops(body) })).toEqual({ ok: true });
    fx.repo.git('checkout', '-q', 'main');
    expect(runBin(fx.repo, 'gstack-ship-receipt', ['hold', '--branch', `pr-${pr}`], lander).status).toBe(EXIT.ok);
    expect(fx.read().prs[pr].body).toBe(body);
    expect(fx.read().mergeArgs).toBeUndefined();
    const yes = answer(fx, author, pr, 'approved');
    expect(yes.err).toContain(`HOLD_CLEARED: PR #${pr} no longer shows the hold the owner approved`);
    expect(yes.status).toBe(EXIT.ok);
    expect(stops(fx.read().prs[pr].body)).toHaveLength(0);
    expect((fx.read().prs[pr].body as string).replace(/\n{3,}/g, '\n\n').trim()).toBe(before.trim());
    const landed = onLander(fx, lander, pr, pin, 'land');
    expect(landed.err).toBe('');
    expect(fx.read().prs[pr].state).toBe('MERGED');
  }, 180_000);

  test('a PR opened after the rejection gets the marker from ready, or from a refused receipt write', () => {
    for (const via of ['ready', 'write'] as const) {
      const fx = setup(), pr = '81', pin = openPr(fx, pr), opened = fx.read().prs[pr];
      fx.write(d => { delete d.prs[pr]; d.listPrs = true; });
      fx.repo.git('checkout', '-q', `pr-${pr}`);
      const { author, lander } = machines(fx);
      const no = answer(fx, author, pr, 'rejected');
      expect(no.err).toContain('HOLD_LOCAL: this branch has no open PR');
      expect(no.status).toBe(EXIT.ok);
      fx.write(d => { d.prs[pr] = opened; });
      onGitHub(fx, pr);
      const r = via === 'ready' ? runBin(fx.repo, 'gstack-ship-queue', ['ready', '--pr', pr], author) : runBin(fx.repo, 'gstack-ship-receipt', ['write', '--pr', pr], author);
      expect(r.status).not.toBe(EXIT.ok);
      expect(stops(fx.read().prs[pr].body)).toHaveLength(1);
      expect(onLander(fx, lander, pr, pin, 'land').status).toBe(EXIT.refused);
      expect(fx.read().mergeArgs).toBeUndefined();
    }
  }, 180_000);

  test('when GitHub cannot be reached the answer is saved, says other machines are out of date; other holds stay when a rejection clears', () => {
    const fx = setup(), pr = '82', pin = openPr(fx, pr);
    onGitHub(fx, pr);
    fx.repo.git('checkout', '-q', `pr-${pr}`);
    const { author, lander } = machines(fx), offline = (on: boolean) => fx.write(d => { d.offline = on; });
    const share = () => runBin(fx.repo, 'gstack-ship-receipt', ['hold'], author);
    offline(true);
    expect(answer(fx, author, pr, 'approved', 'deploy window').status).toBe(EXIT.ok);
    const no = answer(fx, author, pr, 'rejected');
    expect(no.out).toContain('APPROVAL_RECORDED:');
    expect(no.err).toContain('HOLD_NOT_SHARED: other machines cannot see the owner hold');
    expect(no.status).toBe(EXIT.ok);
    offline(false);
    expect(share().status).toBe(EXIT.ok);
    const typed = { run: 'held-1', head: pin, tree: fx.repo.git('rev-parse', `${pin}^{tree}`), at: '2026-01-02T03:04:05.000Z', reason: 'owner hold' };
    fx.write(d => { d.prs[pr].body = withHoldMarkers(d.prs[pr].body, [typed]); });
    expect(stops(fx.read().prs[pr].body)).toHaveLength(2);
    offline(true);
    const yes = answer(fx, author, pr, 'approved');
    expect(yes.err).toContain('HOLD_NOT_CLEARED: other machines may still see an owner hold the owner has approved');
    expect(yes.status).toBe(EXIT.ok);
    offline(false);
    expect(share().err).toContain('HOLD_CLEARED:');
    expect(stops(fx.read().prs[pr].body).map(s => holdId(s as typeof typed))).toEqual([holdId(typed)]);
    expect(onLander(fx, lander, pr, pin, 'land').status).toBe(EXIT.refused);
    answer(fx, author, pr, 'rejected', 'merge_hold');
    expect(stops(fx.read().prs[pr].body)).toHaveLength(2);
  }, 180_000);
});
