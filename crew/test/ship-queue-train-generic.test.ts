/**
 * Merge trains for any repository (GSTA-157 PR 2): a base policy whose train block declares gates gates every
 * prefix T0..Tk on train-prefix/<nonce>/t<i> refs, classifies each prefix, attributes the first red prefix after a
 * green one, and lands slots through train land (direct at the pin, or update). Unit tests cover the pure pieces;
 * the rest run hermetic fixture repos with a bare origin and the train gh shim, wrapped here for run and job reads,
 * reruns, branch protection and merges. Command gates run through a fake ubi-runner (GSTACK_TRAIN_UBI_RUNNER) with
 * UBI_REAP=0, so nothing here reaches a cloud API.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../../lib/headless-artifacts';
import { CHECK_IDS } from '../../lib/pregate/index';
import { TRAIN_GATES_KEY_VERSION, validatePolicy, type TrainGate } from '../../lib/ship-policy';
import { invalidBaseRedKeys } from '../lib/ship-queue-train-ready';
import { baseRedAdmission, classifyPrefixes, classifyWorkflowRun, commandReservation, concurrencyKeyed, gatedChain, isCurrentAttempt, matchAttemptRun, parseTestRecord, type VerifiedDispatchRun } from '../lib/ship-queue-train-gate';
import { pushMatchesPrefix, workflowFacts } from '../lib/ship-queue-train-init';
import { fixesBaseRedCases } from '../lib/ship-queue-train-cli';
import type { AttemptRecord, TrainRecord, TrainSlot } from '../lib/ship-queue-train-record';
import { BASE_POLICY, cleanup } from '../../test/helpers/restamp-fixture';
import { dispatches, GREEN_GATE, line, nonceOf, openPr, queue, readyReceipt, repoKey, shippedBody, trainFixture, trainJson, TRAIN_POLICY, type TrainFixture } from '../../test/helpers/ship-queue-train-fixture';
import { runBin } from '../../test/helpers/restamp-fixture';

const WORKFLOWS_GATE = { kind: 'workflows', workflows: ['ci.yml'], required_jobs: ['ci.yml/test', 'ci.yml/lint'] };
const GENERIC = { gates: [WORKFLOWS_GATE], land: { merge_method: 'squash', required_checks: ['test'] }, max_size: 5, fill_hours: 3 };
const policyWith = (train: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ ...BASE_POLICY, queue_mode: 'claim-at-open', release_tool: null, release_outputs: [], train, min_gstack_version: TRAIN_GATES_KEY_VERSION, ...extra });
const fixtures: TrainFixture[] = [];
afterEach(() => { while (fixtures.length) cleanup(fixtures.pop()!.repo); });

/** Wrap the train gh shim with what generic trains read: run and job facts (per prefix plan), reruns, protection, merges and green checks by default. */
function wrap(fx: TrainFixture): void {
  const dir = path.join(fx.repo.root, 'gh-generic-wrap');
  fs.mkdirSync(dir, { recursive: true });
  const shim = path.join(fx.repo.root, 'gh-train-shim', 'shim.js');
  fs.writeFileSync(path.join(dir, 'gh'), [
    '#!/usr/bin/env node',
    "const fs=require('fs');const cp=require('child_process');const D=process.env.GENERIC_WRAP_DATA;const a=process.argv.slice(2);",
    "const d=JSON.parse(fs.readFileSync(D,'utf8'));const save=()=>fs.writeFileSync(D,JSON.stringify(d));const out=v=>{d.log.push({cmd:a.slice(0,2).join(' '),args:a});save();console.log(JSON.stringify(v));process.exit(0)};",
    "const g=(...x)=>cp.execFileSync('git',['--git-dir',d.origin,...x],{encoding:'utf8',timeout:30000}).trim();",
    "const rev=r=>{try{return g('rev-parse','--verify','--quiet',r)}catch{return ''}};",
    "const plan=r=>(d.plan||{})[String(r.headBranch).split('/').pop()]||'green';",
    "const red=(r,n)=>plan(r)==='red'||(plan(r)==='flaky'&&n<2);",
    "const run=/^repos\\/[^/]+\\/[^/]+\\/actions\\/runs\\/(\\d+)$/.exec(a[1]||'');",
    "if(a[0]==='api'&&run){const r=d.runs.find(x=>String(x.databaseId)===run[1]);if(!r){console.error('HTTP 404');process.exit(1)}const n=r.run_attempt||1;out({status:r.status,conclusion:r.status!=='completed'?null:red(r,n)?'failure':'success',head_sha:r.headSha,event:r.event,run_attempt:n})}",
    "const jobs=/actions\\/runs\\/(\\d+)\\/attempts\\/(\\d+)\\/jobs/.exec(a[1]||'');",
    "if(a[0]==='api'&&jobs){const r=d.runs.find(x=>String(x.databaseId)===jobs[1]);const n=Number(jobs[2]);const names=d.jobNames||['test','lint'];",
    "  const list=names.map(name=>({name,conclusion:name==='test'&&red(r,n)?'failure':'success'}));out({total_count:list.length,jobs:n>1?list.filter(j=>j.name==='test'):list})}",
    "if(a[0]==='run'&&a[1]==='rerun'){const r=d.runs.find(x=>String(x.databaseId)===a[2]);r.run_attempt=(r.run_attempt||1)+1;d.log.push({cmd:'run rerun',args:a});save();process.exit(0)}",
    "if(a[0]==='api'&&/branches\\/main\\/protection\\/required_status_checks/.test(a[1]||'')){d.log.push({cmd:'api protection',args:a});save();if(!d.protection||d.protection==='404'){console.error(d.protection==='404'?'gh: Not Found (HTTP 404)':'gh: Branch not protected (HTTP 404)');process.exit(1)}console.log(JSON.stringify(d.protection));process.exit(0)}",
    "if(a[0]==='pr'&&a[1]==='list'){out(Object.entries(d.prs).filter(([,p])=>p.state==='OPEN').map(([n,p])=>({number:Number(n),headRefOid:p.headRefOid})))}",
    "if(a[0]==='api'&&/^repos\\/[^/{]+\\/[^/{]+$/.test(a[1]||'')){out(d.repoSettings||{allow_squash_merge:true,allow_merge_commit:true,allow_rebase_merge:false})}",
    "if(a[0]==='pr'&&a[1]==='view'&&d.prs[a[2]]){const p=d.prs[a[2]];const h=rev('refs/heads/'+p.headRefName);if(h)p.headRefOid=h;out(p)}",
    "if(a[0]==='pr'&&a[1]==='merge'){const p=d.prs[a[2]];const want=a[a.indexOf('--match-head-commit')+1];d.log.push({cmd:'pr merge',args:a});if(rev('refs/heads/'+p.headRefName)!==want){save();console.error('Head branch was modified');process.exit(1)}",
    "  const before=rev('main');const tree=g('merge-tree','--write-tree',before,want).split('\\n')[0];g('update-ref','refs/heads/main',g('commit-tree',tree,'-p',before,'-m','squash #'+a[2]));p.state='MERGED';save();process.exit(0)}",
    "if(a[0]==='api'&&/actions\\/runs\\?head_sha=/.test(a[1])){console.log(JSON.stringify({total_count:0,workflow_runs:[]}));process.exit(0)}",
    "const paged=/commits\\/([0-9a-f]+)\\/(check-runs|status)\\?.*page=(\\d+)/.exec(a[1]||'');",
    "if(a[0]==='api'&&paged&&!(d.ci||{})[paged[1]]){const list=paged[2]==='check-runs'?[{name:'test',status:'completed',conclusion:'success',id:1,completed_at:'2026-10-26T00:00:00Z'}]:[];const key=paged[2]==='check-runs'?'check_runs':'statuses';console.log(JSON.stringify(paged[3]==='1'?{total_count:list.length,state:'success',[key]:list}:{total_count:list.length,[key]:[]}));process.exit(0)}",
    "const r=cp.spawnSync('node',[" + JSON.stringify(shim) + ",D,...a],{stdio:'inherit',timeout:120000});process.exit(r.status??1);",
    '',
  ].join('\n'), { mode: 0o755 });
  fx.env.PATH = dir + ':' + fx.env.PATH;
  (fx.env as Record<string, string>).GENERIC_WRAP_DATA = fx.dataFile;
}

/** A fake ubi-runner: runs the remote command locally in --src, logs the forwarded names, reports left=0. */
function fakeUbi(fx: TrainFixture): string {
  const file = path.join(fx.repo.root, 'fake-ubi-runner.sh');
  const log = path.join(fx.repo.root, 'fake-ubi.log');
  fs.writeFileSync(file, [
    '#!/usr/bin/env bash',
    'set -u',
    '[ "$1" = run ] || exit 2; shift',
    'src=""; pass=""',
    'while [ "$#" -gt 0 ]; do case "$1" in --src) src="$2"; shift 2;; --pass) pass="$pass $2"; shift 2;; --) shift; break;; *) exit 2;; esac; done',
    'printf "run size=%s timeout=%s reap=%s pass=%s\\n" "$UBI_SIZE" "$UBI_RUN_TIMEOUT" "${UBI_REAP:-}" "$pass" >> ' + JSON.stringify(log),
    'cd "$src" || exit 2',
    'bash -c "$1"; code=$?',
    'echo "UBICLOUD: left=0"',
    'exit $code',
    '',
  ].join('\n'), { mode: 0o755 });
  Object.assign(fx.env, { GSTACK_TRAIN_UBI_RUNNER: file, UBI_OWNER: 'gsta157test', UBI_REAP: '0' });
  return log;
}

function genericTrain(train: Record<string, unknown> = GENERIC, extra: Record<string, unknown> = {}) {
  const fx = trainFixture(policyWith(train, extra), 'gstack-train-generic-'); fixtures.push(fx); wrap(fx);
  const pins: string[] = [];
  for (const pr of ['1', '2']) {
    const head = openPr(fx, pr, { changelog: false });
    fx.repo.git('push', '-q', 'origin', head + ':refs/heads/pr-' + pr);
    readyReceipt(fx, pr, head);
    pins.push(pr + '@' + head);
  }
  return { fx, pins: pins.join(',') };
}

const slot = (pr: string, extra: Partial<TrainSlot> = {}): TrainSlot => ({ pr, head: pr.repeat(40).slice(0, 40), ready_at: '2026-10-18T08:00:00.000Z', screen: { choice: 'no-screen', policy: null, nonce: null, run: null, merge_sha: null }, ...extra } as TrainSlot);
const P = (outcome: string, red: string[] = []) => ({ outcome: outcome as never, red });

describe('generic train policy', () => {
  const errs = (raw: Record<string, unknown>) => validatePolicy(raw, { gstackVersion: TRAIN_GATES_KEY_VERSION }).map(e => e.path + ': ' + e.message);
  test('gstack\'s own policy file parses unchanged as the gstack-evals kind', () => {
    const own = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '..', '..', '.gstack', 'ship-policy.json'), 'utf8'));
    expect(validatePolicy(own)).toEqual([]);
    expect(own.train.gate_workflow).toBe('evals.yml');
    expect(own.train.gates).toBeUndefined();
  });
  test('history merge-only constrains only a train that declares land: a gstack-evals train without it still validates', () => {
    expect(validatePolicy({ ...TRAIN_POLICY, history: 'merge-only' })).toEqual([]);
    expect(errs(policyWith({ ...GENERIC, land: { merge_method: 'squash' } }, { history: 'merge-only' })).join('\n')).toContain('history merge-only allows only the merge method');
  });
  test('a train with gates validates, and needs min_gstack_version at the gates key version', () => {
    expect(errs(policyWith(GENERIC))).toEqual([]);
    expect(errs(policyWith(GENERIC, { min_gstack_version: '1.91.336.0' })).join('\n')).toContain('gates and land were introduced in gstack ' + TRAIN_GATES_KEY_VERSION);
  });
  test('gate and land shapes are checked strictly', () => {
    const bad = (train: Record<string, unknown>, extra: Record<string, unknown> = {}) => errs(policyWith({ ...GENERIC, ...train }, extra)).join('\n');
    expect(bad({ gate_workflow: 'evals.yml' })).toContain('train.gate_workflow: belongs to the gstack-evals gate');
    expect(bad({ land: undefined })).toMatch(/train\.land/);
    expect(bad({ gates: [{ ...WORKFLOWS_GATE, required_jobs: ['test'] }] })).toMatch(/required_jobs/);
    expect(bad({ gates: [{ ...WORKFLOWS_GATE, required_jobs: ['other.yml/test'] }] })).toMatch(/required_jobs/);
    expect(bad({ gates: [{ kind: 'command', command: 'bun test', timeout_sec: 30, spend_cap_usd: 2 }] })).toMatch(/timeout_sec/);
    expect(bad({ gates: [{ kind: 'command', command: 'bun test', timeout_sec: 600, spend_cap_usd: 101 }] })).toMatch(/spend_cap_usd/);
    expect(bad({ gates: [{ kind: 'command', command: 'bun test', timeout_sec: 600, spend_cap_usd: 2, pass_env: ['UBICLOUD_API_KEY'] }] })).toMatch(/pass_env/);
    expect(bad({ gates: [] })).toContain('train.gates: must be a list of 1-4 gates');
    expect(bad({ max_size: 6 })).toContain('train.max_size');
    expect(bad({ land: { merge_method: 'octopus' } })).toMatch(/merge_method/);
    expect(bad({}, { history: 'merge-only' })).toContain('history merge-only allows only the merge method');
  });
});

describe('prefix verdicts', () => {
  const slots = [slot('1'), slot('2'), slot('3')];
  test('green, attributed, red on main, unattributed, incomplete and pending', () => {
    expect(classifyPrefixes([P('GREEN'), P('GREEN'), P('GREEN'), P('GREEN')], slots)).toEqual({ kind: 'green', landable: 3, culprit: null });
    expect(classifyPrefixes([P('GREEN'), P('GREEN'), P('RED', ['x']), P('RED', ['x'])], slots)).toEqual({ kind: 'attributed', landable: 1, culprit: '2' });
    expect(classifyPrefixes([P('GREEN'), P('RED', ['x']), P('RED', ['x']), P('RED', ['x'])], slots)).toEqual({ kind: 'attributed', landable: 0, culprit: '1' });
    expect(classifyPrefixes([P('RED', ['x']), P('GREEN'), P('GREEN'), P('GREEN')], slots)).toMatchObject({ kind: 'red-on-main', landable: 0 });
    expect(classifyPrefixes([P('GREEN'), P('RED', ['x']), P('GREEN'), P('GREEN')], slots)).toMatchObject({ kind: 'unattributed', landable: 0 });
    expect(classifyPrefixes([P('GREEN'), P('GREEN'), P('INCOMPLETE'), P('RED')], slots)).toMatchObject({ kind: 'incomplete', landable: 0 });
    expect(classifyPrefixes([P('GREEN'), P('PENDING'), P('GREEN'), P('GREEN')], slots)).toEqual({ kind: 'pending' });
  });
  test('FIXES_BASE_RED allows T0 red on exactly its cases and nothing else', () => {
    const fixer = [slot('1', { fixes_base_red: ['ci.yml/test'] }), slot('2', { base_red: { cases: ['ci.yml/test'], fixer: '1', base: 'a'.repeat(40), expires_at: '2026-10-19T00:00:00Z' } })];
    expect(classifyPrefixes([P('RED', ['ci.yml/test']), P('GREEN'), P('GREEN')], fixer)).toMatchObject({ kind: 'green', landable: 2 });
    expect(classifyPrefixes([P('RED', ['ci.yml/test', 'ci.yml/lint']), P('GREEN'), P('GREEN')], fixer)).toMatchObject({ kind: 'red-on-main' });
    expect(classifyPrefixes([P('RED', ['ci.yml/test']), P('RED', ['ci.yml/test']), P('RED', ['ci.yml/test'])], fixer)).toMatchObject({ kind: 'attributed', culprit: '1', landable: 0 });
  });
  test('one workflow run is GREEN only at the prefix head, from the nonce dispatch, with every required job', () => {
    const run = { status: 'completed', conclusion: 'success', head_sha: 'h'.repeat(40), event: 'workflow_dispatch', run_attempt: 1 };
    const jobs = [{ name: 'test', conclusion: 'success' }, { name: 'lint', conclusion: 'success' }];
    const base = { run, head: 'h'.repeat(40), workflow: 'ci.yml', jobs, required: ['test', 'lint'] };
    expect(classifyWorkflowRun(base).outcome).toBe('GREEN');
    expect(classifyWorkflowRun({ ...base, run: { ...run, event: 'push' } }).outcome).toBe('INCOMPLETE');
    expect(classifyWorkflowRun({ ...base, head: 'g'.repeat(40) }).outcome).toBe('INCOMPLETE');
    expect(classifyWorkflowRun({ ...base, jobs: [jobs[0]!] }).detail).toContain('required job ci.yml/lint is missing');
    expect(classifyWorkflowRun({ ...base, jobs: [jobs[0]!, { name: 'lint', conclusion: 'skipped' }] }).outcome).toBe('INCOMPLETE');
    expect(classifyWorkflowRun({ ...base, run: { ...run, conclusion: 'failure' }, jobs: [{ name: 'test', conclusion: 'failure' }, jobs[1]!] })).toMatchObject({ outcome: 'RED', red: ['ci.yml/test'] });
    expect(classifyWorkflowRun({ ...base, record: { executed: 0, failed: [] } }).detail).toContain('no executed test');
    expect(classifyWorkflowRun({ ...base, record: null }).detail).toContain('record artifact is missing');
    expect(classifyWorkflowRun({ ...base, run: { ...run, status: 'in_progress', conclusion: null } }).outcome).toBe('PENDING');
  });
  test('test records: JUnit and JSON, skips not counted', () => {
    const xml = '<testsuite><testcase classname="a" name="ok"/><testcase classname="a" name="bad"><failure/></testcase><testcase name="s"><skipped/></testcase></testsuite>';
    expect(parseTestRecord([{ name: 'r.xml', text: xml }])).toEqual({ executed: 2, failed: ['a.bad'] });
    expect(parseTestRecord([{ name: 'r.json', text: JSON.stringify({ tests: [{ id: 'x', status: 'pass' }, { id: 'y', status: 'fail' }, { id: 'z', status: 'skip' }] }) }])).toEqual({ executed: 2, failed: ['y'] });
    expect(parseTestRecord([{ name: 'r.txt', text: '' }])).toBeNull();
  });
  test('a JUnit case name with XML character references reads as the name a READY declares (#4569)', () => {
    const xml = '<testsuite><testcase classname="cancel.test.ts" name="saves, and the create saves before the cancel writes &gt; it&apos;s &#x2192; done &amp; &#44;"><failure/></testcase></testsuite>';
    expect(parseTestRecord([{ name: 'r.xml', text: xml }])!.failed).toEqual(["cancel.test.ts.saves, and the create saves before the cancel writes > it's \u2192 done & ,"]);
  });
  test('--fixes-base-red-file names cases that hold a comma, one per line; the comma list and the errors are unchanged (#4569)', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-fixes-red-'));
    try {
      const file = path.join(d, 'cases.txt');
      fs.writeFileSync(file, 'a.test.ts > saves, and the create saves before the cancel writes\r\n\n  b.test.ts > other  \n');
      expect(fixesBaseRedCases(['--fixes-base-red-file', file])).toEqual({ cases: ['a.test.ts > saves, and the create saves before the cancel writes', 'b.test.ts > other'] });
      expect(fixesBaseRedCases(['--fixes-base-red', 'a, b'])).toEqual({ cases: ['a', 'b'] });
      expect(fixesBaseRedCases([])).toEqual({ cases: undefined });
      expect(fixesBaseRedCases(['--fixes-base-red', 'a', '--fixes-base-red-file', file])).toEqual({ error: 'pass --fixes-base-red or --fixes-base-red-file, not both' });
      expect('error' in fixesBaseRedCases(['--fixes-base-red-file', path.join(d, 'missing')])).toBe(true);
      fs.writeFileSync(file, '\n');
      expect('error' in fixesBaseRedCases(['--fixes-base-red-file', file])).toBe(true);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
  test('invalidBaseRedKeys rejects bare test names, unknown workflows, unconfigured record keys, empty suffixes, and wrong command indices (#4982)', () => {
    const gates: TrainGate[] = [
      { kind: 'workflows', workflows: ['lint.yml'], required_jobs: ['lint.yml/lint'] },
      { kind: 'workflows', workflows: ['ci.yml'], required_jobs: ['ci.yml/test'], record: 'test-results' },
      { kind: 'command', command: 'bun test', timeout_sec: 60, spend_cap_usd: 1 },
    ];
    expect(invalidBaseRedKeys([
      'lint.yml/lint',
      'lint.yml/extra',
      'ci.yml/test',
      'ci.yml:a.test.ts.suite > saves, then closes',
      'command:2',
    ], gates)).toEqual([]);
    expect(invalidBaseRedKeys([
      'a.test.ts > suite > saves a draft',
      'windows.yml/test',
      'lint.yml:a.test.ts.case',
      'ci.yml/',
      'ci.yml:',
      'ci.yml/   ',
      'ci.yml:   ',
      'command:0',
      'command:1',
      'command:3',
    ], gates)).toEqual([
      'a.test.ts > suite > saves a draft',
      'windows.yml/test',
      'lint.yml:a.test.ts.case',
      'ci.yml/',
      'ci.yml:',
      'ci.yml/   ',
      'ci.yml:   ',
      'command:0',
      'command:1',
      'command:3',
    ]);
  });
  test('gated refs and the command price', () => {
    const prefixes = [0, 1, 2].map(index => ({ index, commit: String(index).repeat(40), tree: 't'.repeat(40) }));
    expect(gatedChain('n1', prefixes as never).map(p => p.ref)).toEqual(['train-prefix/n1/t0', 'train-prefix/n1/t1', 'train-prefix/n1/t2']);
    expect(gatedChain('n1', prefixes as never, [{ commit: 's'.repeat(40), tree: 'u'.repeat(40) }, { commit: 'r'.repeat(40), tree: 'v'.repeat(40) }]).map(p => p.ref)).toEqual(['train-prefix/n1/t0', 'train-prefix/n1/s1', 'train-prefix/n1/s2']);
    expect(commandReservation({ kind: 'command', command: 'x', timeout_sec: 60, spend_cap_usd: 1 })).toBe(0.1);
    expect(commandReservation({ kind: 'command', command: 'x', timeout_sec: 1800, spend_cap_usd: 1 })).toBe(0.34);
  });
});

describe('base-red admission', () => {
  const cond = (fixer: string, expires = '2099-01-01T00:00:00Z') => ({ base_red: { cases: ['ci.yml/test'], fixer, base: 'a'.repeat(40), expires_at: expires } });
  test('the fixer moves to slot 1; its conditional PRs ride behind it', () => {
    const r = baseRedAdmission([slot('5', cond('7')), slot('7', { fixes_base_red: ['ci.yml/test'] })], true, false);
    expect('slots' in r && r.slots.map(s => s.pr)).toEqual(['7', '5']);
  });
  test('refusals: a gstack-evals train, an explicit order away from slot 1, two fixers, no fixer, a conditional fixer, an expired condition', () => {
    const code = (r: ReturnType<typeof baseRedAdmission>) => ('code' in r ? r.code + ' ' + r.message : 'admitted');
    expect(code(baseRedAdmission([slot('7', { fixes_base_red: ['x'] })], false, false))).toMatch(/^QUEUE_TRAIN_BASE_RED .*gstack-evals train gates only its tip/);
    expect(code(baseRedAdmission([slot('5', cond('7')), slot('7', { fixes_base_red: ['x'] })], true, true))).toMatch(/--order seats it at slot 2/);
    expect(code(baseRedAdmission([slot('7', { fixes_base_red: ['x'] }), slot('8', { fixes_base_red: ['y'] })], true, false))).toMatch(/one train carries one fixer/);
    expect(code(baseRedAdmission([slot('1'), slot('5', cond('7'))], true, false))).toMatch(/conditional on fixer #7, which is not in this train/);
    expect(code(baseRedAdmission([slot('7', { fixes_base_red: ['x'], ...cond('7') })], true, false))).toMatch(/a fixer's own head must be green/);
    expect(code(baseRedAdmission([slot('7', { fixes_base_red: ['x'] }), slot('5', cond('7', '2026-01-01T00:00:00Z'))], true, false))).toMatch(/expired/);
    expect(code(baseRedAdmission([slot('7', { fixes_base_red: ['x'] }), slot('5', cond('7', 'not a date'))], true, false))).toMatch(/expired/);
    expect(code(baseRedAdmission([slot('1'), slot('2')], false, false))).toBe('admitted');
  });
});

describe('train init: workflow facts', () => {
  test('push triggers that match train-prefix/ refs, and keyed concurrency', () => {
    expect(pushMatchesPrefix('on:\n  push:\n  pull_request:\n')).toBe(true);
    expect(pushMatchesPrefix('on: [push, pull_request]\n')).toBe(true);
    expect(pushMatchesPrefix('on:\n  push:\n    branches: [main]\n')).toBe(false);
    expect(pushMatchesPrefix("on:\n  push:\n    branches:\n      - '**'\n")).toBe(true);
    expect(pushMatchesPrefix("on:\n  push:\n    branches-ignore: ['train-prefix/**']\n")).toBe(false);
    expect(pushMatchesPrefix('on:\n  pull_request:\n  workflow_dispatch:\n')).toBe(false);
    expect(concurrencyKeyed('concurrency:\n  group: ci-${{ github.ref }}\n')).toBe(true);
    expect(concurrencyKeyed('concurrency: ci\n')).toBe(false);
    expect(concurrencyKeyed('concurrency:\n  group: ci-${{ github.head_ref }}\n')).toBe(false);
    expect(concurrencyKeyed('concurrency:\n  group: ci-${{ github.head_ref || github.run_id }}\n')).toBe(true);
  });
  test('jobs (with matrix names), nonce input and run-name', () => {
    const yaml = [
      'name: CI', 'on:', '  workflow_dispatch:', '    inputs:', "      nonce: { required: false, type: string }",
      "run-name: ${{ inputs.nonce && format('{0} [eval-bg {1}]', github.workflow, inputs.nonce) || github.workflow }}",
      'concurrency:', '  group: ${{ github.workflow }}-${{ github.ref }}',
      'jobs:', '  test:', '    name: unit tests', '    strategy:', '      matrix:', '        os: [a, b]', '  lint:', '    runs-on: x', '',
    ].join('\n');
    const w = workflowFacts('ci.yml', yaml);
    expect(w).toMatchObject({ name: 'CI', nonce: true, runName: true, keyed: true, pushMatchesPrefix: false });
    expect(w.jobs).toEqual([{ id: 'test', name: 'unit tests', matrix: true }, { id: 'lint', name: 'lint', matrix: false }]);
  });
});

describe('generic trains end to end (fixture repos)', () => {
  test('workflows gate: every prefix dispatched by nonce, GREEN, then land direct at each pin (no strict protection)', () => {
    const { fx, pins } = genericTrain();
    const built = queue(fx, ['train', 'build', '--prs', pins]);
    expect(built.status, built.err + built.out).toBe(EXIT.ok);
    const nonce = nonceOf(built.out);
    const t = trainJson(fx, nonce);
    expect(t.gated.map((p: any) => p.ref)).toEqual([0, 1, 2].map(i => 'train-prefix/' + nonce + '/t' + i));
    expect(t.branch).toBe('train-prefix/' + nonce + '/t2');
    const sent = fx.read().log.filter(l => l.cmd === 'workflow run');
    expect(sent.map(l => l.ref)).toEqual(t.gated.map((p: any) => p.ref));
    expect(sent.every(l => (l.workflow as string) === 'ci.yml' && /^gate\./.test((l.inputs as any).nonce))).toBe(true);
    expect(fx.read().log.some(l => l.cmd === 'workflow run' && (l.workflow as string) === 'evals.yml')).toBe(false);
    const verdict = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(verdict.status, verdict.err).toBe(EXIT.ok);
    expect(line(verdict.out, 'VERDICT:')).toBe('VERDICT: GREEN train ' + nonce + ' landable=2/2');
    expect(line(verdict.out, 'NEXT:')).toBe('NEXT: gstack-ship-queue train land --train ' + nonce + ' --pr 1');
    const one = queue(fx, ['train', 'land', '--train', nonce, '--pr', '1', '--no-wait']);
    expect(one.status, one.err + one.out).toBe(EXIT.ok);
    expect(one.out).toMatch(/^MODE: direct /m);
    const origin = (...x: string[]) => fx.repo.git('--git-dir', fx.repo.origin, ...x);
    expect(origin('rev-parse', 'main^{tree}')).toBe(t.gated[1].tree);
    const two = queue(fx, ['train', 'land', '--train', nonce, '--pr', '2', '--no-wait']);
    expect(two.status, two.err + two.out).toBe(EXIT.ok);
    expect(origin('rev-parse', 'main^{tree}')).toBe(t.gated[2].tree);
    expect(trainJson(fx, nonce)).toMatchObject({ state: 'merged', landing: { 1: { mode: 'direct', update: null }, 2: { mode: 'direct' } } });
    const merges = fx.read().log.filter(l => l.cmd === 'pr merge').map(l => (l.args as string[]).join(' '));
    expect(merges[0]).toMatch(/^pr merge 1 --squash --match-head-commit [0-9a-f]{40} --subject Change from #1 \(#1\) --body $/);
  }, 300_000);

  test('strict protection forces update; a rebase method refuses it; a fork head is refused', () => {
    const { fx, pins } = genericTrain();
    fx.write(d => { (d as any).protection = { strict: true, contexts: ['test'] }; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    expect(queue(fx, ['train', 'verdict', '--train', nonce]).status).toBe(EXIT.ok);
    const pushed = queue(fx, ['train', 'land', '--train', nonce, '--pr', '1', '--no-wait']);
    expect(pushed.out, pushed.err).toMatch(/^MODE: update \(branch protection requires branches to be up to date\)/m);
    expect(pushed.out).not.toContain('LABEL: evals-no-debounce');
    const rec = trainJson(fx, nonce);
    expect(rec.landing['1']).toMatchObject({ mode: 'update', update: expect.stringMatching(/^[0-9a-f]{40}$/) });
    const merged = queue(fx, ['train', 'land', '--train', nonce, '--pr', '1', '--no-wait']);
    expect(merged.status, merged.err + merged.out).toBe(EXIT.ok);
    expect(fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'main^{tree}')).toBe(rec.gated[1].tree);

    const hidden = genericTrain();
    hidden.fx.write(d => { (d as any).protection = '404'; });
    const n4 = nonceOf(queue(hidden.fx, ['train', 'build', '--prs', hidden.pins]).out);
    queue(hidden.fx, ['train', 'verdict', '--train', n4]);
    const unreadable = queue(hidden.fx, ['train', 'land', '--train', n4, '--pr', '1', '--no-wait']);
    expect(unreadable.out, unreadable.err).toMatch(/^MODE: update \(branch protection could not be read/m);

    const rebase = genericTrain({ ...GENERIC, land: { merge_method: 'rebase', required_checks: ['test'] } });
    rebase.fx.write(d => { (d as any).protection = { strict: true, contexts: ['test'] }; });
    const n2 = nonceOf(queue(rebase.fx, ['train', 'build', '--prs', rebase.pins]).out);
    queue(rebase.fx, ['train', 'verdict', '--train', n2]);
    const refused = queue(rebase.fx, ['train', 'land', '--train', n2, '--pr', '1', '--no-wait']);
    expect(refused.err).toContain('(QUEUE_TRAIN_LAND_METHOD)');
    expect(rebase.fx.read().log.some(l => l.cmd === 'pr merge')).toBe(false);
    const loose = genericTrain({ ...GENERIC, land: { merge_method: 'rebase', required_checks: ['test'] } });
    const n5 = nonceOf(queue(loose.fx, ['train', 'build', '--prs', loose.pins]).out);
    queue(loose.fx, ['train', 'verdict', '--train', n5]);
    const replay = queue(loose.fx, ['train', 'land', '--train', n5, '--pr', '1', '--no-wait']);
    expect(replay.err, replay.out).toContain('(QUEUE_TRAIN_LAND_METHOD)');
    expect(replay.err).toContain('a rebase replays the pin');
    expect(loose.fx.read().log.some(l => l.cmd === 'pr merge')).toBe(false);

    const fork = genericTrain();
    const n3 = nonceOf(queue(fork.fx, ['train', 'build', '--prs', fork.pins]).out);
    queue(fork.fx, ['train', 'verdict', '--train', n3]);
    fork.fx.write(d => { (d.prs['1'] as any).isCrossRepository = true; });
    expect(queue(fork.fx, ['train', 'land', '--train', n3, '--pr', '1', '--no-wait']).err).toContain('(QUEUE_TRAIN_UNTRUSTED)');
  }, 300_000);

  test('a red prefix after a green one names its slot; the earlier slot may land; the culprit is refused; bisect is refused', () => {
    const { fx, pins } = genericTrain();
    fx.write(d => { (d as any).plan = { t2: 'red' }; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    const first = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(first.status).toBe(EXIT.refused);
    expect(first.err).toContain('(QUEUE_TRAIN_PENDING)');
    expect(fx.read().log.filter(l => l.cmd === 'run rerun')).toHaveLength(1);
    const v = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(v.err).toContain('(QUEUE_TRAIN_RED)');
    expect(line(v.out, 'VERDICT:')).toBe('VERDICT: ATTRIBUTED train ' + nonce + ' landable=1/2 culprit=#2');
    expect(line(v.out, 'PREFIX: T2')).toContain('red=ci.yml/test');
    expect(queue(fx, ['train', 'prune', '--train', nonce]).out).toContain('#1 landable, not merged');
    expect(fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + trainJson(fx, nonce).branch)).toMatch(/^[0-9a-f]{40}$/);
    expect(queue(fx, ['train', 'land', '--train', nonce, '--pr', '2', '--no-wait']).err).toContain('(QUEUE_GATE_MISSING)');
    expect(queue(fx, ['train', 'land', '--train', nonce, '--pr', '1', '--no-wait']).status).toBe(EXIT.ok);
    expect(queue(fx, ['train', 'bisect', '--train', nonce, '--spend-cap', '5']).err).toContain('(QUEUE_TRAIN_REBUILD_REFUSED)');
  }, 300_000);

  test('a red that passes on the one rerun is GREEN with a FLAKY line; T0 red is red on main', () => {
    const { fx, pins } = genericTrain();
    fx.write(d => { (d as any).plan = { t1: 'flaky' }; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    queue(fx, ['train', 'verdict', '--train', nonce]);
    const v = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(v.status, v.err).toBe(EXIT.ok);
    expect(line(v.out, 'FLAKY: T1')).toContain('ci.yml/test');
    expect(trainJson(fx, nonce).verdict).toMatchObject({ kind: 'green', landable: 2 });

    const main = genericTrain();
    main.fx.write(d => { (d as any).plan = { t0: 'red', t1: 'red', t2: 'red' }; });
    const n2 = nonceOf(queue(main.fx, ['train', 'build', '--prs', main.pins]).out);
    queue(main.fx, ['train', 'verdict', '--train', n2]);
    const red = queue(main.fx, ['train', 'verdict', '--train', n2]);
    expect(red.err).toContain('(QUEUE_TRAIN_RED_ON_MAIN)');
    expect(line(red.out, 'NEXT:')).toMatch(/^NEXT: fix forward on main first/);
  }, 300_000);

  test('command gate: a clean checkout on the (fake) VM per prefix, tree checked, UBI_REAP=0 forwarded, culprit named; the spend cap refuses', () => {
    const gate = { kind: 'command', command: 'test ! -f pr-2.txt', timeout_sec: 60, spend_cap_usd: 1, pass_env: ['FIXTURE_TOKEN'] };
    const { fx, pins } = genericTrain({ ...GENERIC, gates: [gate] });
    const log = fakeUbi(fx);
    const built = queue(fx, ['train', 'build', '--prs', pins]);
    expect(built.status, built.err + built.out).toBe(EXIT.ok);
    const ran = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(ran.length).toBe(4);
    expect(ran.every(l => l === 'run size=standard-16 timeout=60 reap=0 pass= FIXTURE_TOKEN')).toBe(true);
    const nonce = nonceOf(built.out);
    const v = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(line(v.out, 'VERDICT:')).toBe('VERDICT: ATTRIBUTED train ' + nonce + ' landable=1/2 culprit=#2');
    expect(line(v.out, 'PREFIX: T2')).toContain('red twice');

    const capped = genericTrain({ ...GENERIC, gates: [{ ...gate, command: 'true', spend_cap_usd: 0.25 }] });
    fakeUbi(capped.fx);
    const refused = queue(capped.fx, ['train', 'build', '--prs', capped.pins]);
    expect(refused.err).toContain('(QUEUE_TRAIN_SPEND_CAP)');
    expect(refused.err).toContain('on T2 reserves $0.10');

    const owner = genericTrain({ ...GENERIC, gates: [gate] });
    fakeUbi(owner.fx);
    const noOwner = queue(owner.fx, ['train', 'build', '--prs', owner.pins], { UBI_OWNER: '' });
    expect(noOwner.err).toContain('UBI_OWNER is not set');
  }, 300_000);

  test('base-red: a conditional READY without its fixer at slot 1 never seats; ready --base-red needs --no-screen', () => {
    const { fx, pins } = genericTrain();
    const head2 = pins.split(',')[1]!.split('@')[1]!;
    const file = path.join(fx.state, 'ship-queue', 'ready', repoKey(fx), '2-' + head2 + '.json');
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...r, base_red: { cases: ['ci.yml/test'], fixer: '9', base: r.base_sha, expires_at: '2026-10-19T00:00:00Z' } }));
    const refused = queue(fx, ['train', 'build', '--prs', pins]);
    expect(refused.err).toContain('(QUEUE_TRAIN_BASE_RED)');
    expect(refused.err).toContain('conditional on fixer #9');
    expect(fx.read().log.some(l => l.cmd === 'workflow run')).toBe(false);

    const evals = trainFixture(undefined, 'gstack-train-generic-'); fixtures.push(evals);
    const usage = queue(evals, ['ready', '--pr', '1', '--base-red', '--fixer', '7']);
    expect(usage.status).toBe(EXIT.usage);
    expect(usage.err).toContain('a base-red READY is --no-screen');
  }, 300_000);
});

const readyFile = (fx: TrainFixture, pr: string, head: string) => path.join(fx.state, 'ship-queue', 'ready', repoKey(fx), pr + '-' + head + '.json');
const patchReady = (fx: TrainFixture, pr: string, head: string, extra: Record<string, unknown>) => {
  const file = readyFile(fx, pr, head);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...extra }));
};
const RECEIPT_RED = (base: string) => ({ cases: ['ci.yml/test'], files: ['test/a.test.ts'], base, lane: 'gsta157', expires_at: '2026-10-19T00:00:00Z' });

describe('base-red READYs and their train', () => {
  test('a fixer READY rejects impossible gate case keys before writing a receipt (#4982)', () => {
    const commandGate = { kind: 'command', command: 'true', timeout_sec: 60, spend_cap_usd: 1 };
    const fx = trainFixture(policyWith({
      ...GENERIC,
      gates: [{ ...WORKFLOWS_GATE, record: 'test-results' }, commandGate],
    }), 'gstack-train-generic-');
    fixtures.push(fx);
    wrap(fx);
    const head = openPr(fx, '7', { changelog: false });
    fx.write(data => { data.ci[head] = [{ status: 'completed', conclusion: 'success' }]; });
    const pregate = path.join(fx.repo.root, 'pregate.json');
    fs.writeFileSync(pregate, JSON.stringify({
      schema_version: 1,
      tree: runBin(fx.repo, 'gstack-wtree', []).out.trim(),
      head,
      verdict: 'pass',
      checks: CHECK_IDS.map(id => ({ id, status: 'pass' })),
    }));
    const file = path.join(fx.repo.root, 'fixes-base-red.txt');
    const args = ['ready', '--pr', '7', '--no-screen', '--pregate', pregate, '--fixes-base-red-file', file];
    const bareCase = 'a.test.ts > suite > saves a draft';
    const otherWorkflow = 'windows.yml/test';
    fs.writeFileSync(file, [bareCase, otherWorkflow, 'command:0'].join('\n') + '\n');

    const rejected = queue(fx, args);
    expect(rejected.status, rejected.err + rejected.out).toBe(EXIT.refused);
    expect(rejected.err).toContain('(QUEUE_TRAIN_BASE_RED)');
    expect(rejected.err).toContain(bareCase);
    expect(rejected.err).toContain(otherWorkflow);
    expect(rejected.err).toContain('command:0');
    expect(rejected.err).toContain('red=');
    expect(rejected.err).toContain('--fixes-base-red-file');
    expect(fs.existsSync(readyFile(fx, '7', head))).toBe(false);

    const gateKeys = ['ci.yml/test', 'ci.yml:a.test.ts.suite > saves, then closes', 'command:1'];
    fs.writeFileSync(file, gateKeys.join('\n') + '\n');
    const accepted = queue(fx, args);
    expect(accepted.status, accepted.err + accepted.out).toBe(EXIT.ok);
    expect(JSON.parse(fs.readFileSync(readyFile(fx, '7', head), 'utf8')).fixes_base_red).toEqual(gateKeys);
    expect(fx.read().log.some(entry => entry.cmd === 'workflow run')).toBe(false);
  }, 300_000);

  test('ready --base-red writes a conditional READY only for a paused receipt at the current base; a gstack-evals train refuses it', () => {
    const fx = trainFixture(policyWith(GENERIC), 'gstack-train-generic-'); fixtures.push(fx); wrap(fx);
    const head = openPr(fx, '5', { changelog: false });
    const base = fx.repo.git('rev-parse', 'origin/main');
    const plain = queue(fx, ['ready', '--pr', '5', '--no-screen', '--base-red', '--fixer', '7']);
    expect(plain.err).toContain('(SHIP_BASE_RED_FIXER)');
    fx.write(d => { (d.prs['5'] as any).body = shippedBody('5', head, { base_red: RECEIPT_RED('f'.repeat(40)) } as never); });
    const moved = queue(fx, ['ready', '--pr', '5', '--no-screen', '--base-red', '--fixer', '7']);
    expect(moved.err).toMatch(/a base move reclassifies, never trusts.*\(SHIP_BASE_RED_FIXER\)/);
    fx.write(d => { (d.prs['5'] as any).body = shippedBody('5', head, { base_red: RECEIPT_RED(base) } as never); });
    const ok = queue(fx, ['ready', '--pr', '5', '--no-screen', '--base-red', '--fixer', '7']);
    expect(ok.status, ok.err + ok.out).toBe(EXIT.ok);
    expect(ok.out).toContain('READY #5 ' + head + ' CONDITIONAL');
    expect(line(ok.out, 'BASE_RED:')).toContain('fixer=#7');
    expect(JSON.parse(fs.readFileSync(readyFile(fx, '5', head), 'utf8')).base_red).toEqual({ cases: ['ci.yml/test'], fixer: '7', base, expires_at: '2026-10-19T00:00:00Z' });

    const evals = trainFixture(undefined, 'gstack-train-generic-'); fixtures.push(evals);
    openPr(evals, '5', { changelog: false });
    expect(queue(evals, ['ready', '--pr', '5', '--no-screen', '--base-red', '--fixer', '7']).err).toContain('(QUEUE_BASE_RED_NO_TRAIN)');
  }, 300_000);

  test('a fixer at slot 1 lets T0 be red on exactly its cases; the conditional slot lands only through an update commit; watch --land lands every landable slot', () => {
    const fx = trainFixture(policyWith(GENERIC), 'gstack-train-generic-'); fixtures.push(fx); wrap(fx);
    const base = fx.repo.git('rev-parse', 'origin/main');
    const h5 = openPr(fx, '5', { changelog: false });
    const h7 = openPr(fx, '7', { changelog: false });
    for (const [pr, h] of [['5', h5], ['7', h7]] as const) { fx.repo.git('push', '-q', 'origin', h + ':refs/heads/pr-' + pr); readyReceipt(fx, pr, h); }
    fx.write(d => { (d.prs['5'] as any).body = shippedBody('5', h5, { base_red: RECEIPT_RED(base) } as never); (d as any).plan = { t0: 'red' }; });
    patchReady(fx, '5', h5, { base_red: { cases: ['ci.yml/test'], fixer: '7', base, expires_at: '2026-10-19T00:00:00Z' } });
    patchReady(fx, '7', h7, { fixes_base_red: ['ci.yml/test'] });
    const built = queue(fx, ['train', 'build', '--prs', '5@' + h5 + ',7@' + h7]);
    expect(built.status, built.err + built.out).toBe(EXIT.ok);
    expect(line(built.out, 'ORDER:')).toMatch(/^ORDER: 1:#7\(unscreened\) 2:#5/);
    expect(line(built.out, 'BASE_RED:')).toContain('fixer #7 at slot 1');
    const nonce = nonceOf(built.out);
    const watched = queue(fx, ['train', 'watch', '--train', nonce, '--land', '--timeout', '120']);
    expect(watched.status, watched.err + watched.out).toBe(EXIT.ok);
    expect(watched.out).toContain('VERDICT: GREEN train ' + nonce + ' landable=2/2');
    expect(watched.out).toMatch(/^MODE: direct /m);
    expect(watched.out).toMatch(/^MODE: update \(a conditional \(base-red\) PR lands only through a commit/m);
    const t = trainJson(fx, nonce);
    expect(t.landing['7'].mode).toBe('direct');
    expect(t.landing['5'].mode).toBe('update');
    expect(t.state).toBe('merged');
    expect(fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'main^{tree}')).toBe(t.gated[2].tree);
  }, 300_000);
});

describe('train init and doctor', () => {
  const CI = (extra: string[] = []) => ['name: CI', 'on:', '  push:', '  pull_request:', ...extra, 'concurrency: ci', 'jobs:', '  test:', '    runs-on: x', '  lint:', '    runs-on: x', ''].join('\n');
  function initFixture(policy: Record<string, unknown>, workflow: string) {
    const fx = trainFixture(policy, 'gstack-train-init-'); fixtures.push(fx); wrap(fx);
    fs.mkdirSync(path.join(fx.repo.work, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(fx.repo.work, '.github', 'workflows', 'ci.yml'), workflow);
    fx.repo.git('add', '-A'); fx.repo.git('commit', '-q', '-m', 'ci'); fx.repo.git('push', '-q', 'origin', 'HEAD:main');
    fx.write(d => { (d as any).protection = { strict: false, contexts: ['test', 'lint', 'deploy/preview'] }; });
    return fx;
  }
  const PLAIN = { ...BASE_POLICY, queue_mode: 'claim-at-open', release_tool: null, release_outputs: [] };

  test('init maps required checks to workflow jobs, prints the block, the snippet and warnings, and writes nothing', () => {
    const fx = initFixture(PLAIN, CI());
    openPr(fx, '1', { changelog: false });
    const before = fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'main');
    const r = queue(fx, ['train', 'init']);
    expect(r.status, r.err + r.out).toBe(EXIT.ok);
    expect(r.out).toContain('"required_jobs": [');
    expect(r.out).toContain('"ci.yml/test"');
    expect(r.out).toContain('"min_gstack_version": "' + TRAIN_GATES_KEY_VERSION + '"');
    expect(line(r.out, 'UNMAPPED:')).toContain('"deploy/preview"');
    expect(r.out).toContain('WARN: ci.yml: a push trigger matches train-prefix/ refs');
    expect(r.out).toContain('WARN: ci.yml: a concurrency group not keyed by ref');
    expect(r.out).toContain('WARN: ci.yml: no workflow_dispatch input named nonce');
    expect(line(r.out, 'LAND_MODE:')).toMatch(/^LAND_MODE: direct /);
    expect(fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'main')).toBe(before);
    fx.write(d => { (d as any).protection = { strict: true, contexts: ['test'] }; });
    expect(line(queue(fx, ['train', 'init']).out, 'LAND_MODE:')).toMatch(/^LAND_MODE: update for every slot \(branch protection requires/);
  }, 300_000);

  test('init prices a command gate for a full train and one rerun; doctor flags a cap below a full train', () => {
    const fx = initFixture(PLAIN, CI());
    const r = queue(fx, ['train', 'init', '--command', 'bun test']);
    expect(r.status, r.err + r.out).toBe(EXIT.ok);
    expect(r.out).toContain('"spend_cap_usd": 3');
    expect(r.out).not.toContain('WARN: --spend-cap');
    expect(queue(fx, ['train', 'init', '--command', 'bun test', '--spend-cap', '1']).out).toContain('WARN: --spend-cap $1 is below $2.38');
    const low = initFixture(policyWith({ ...GENERIC, gates: [{ kind: 'command', command: 'bun test', timeout_sec: 1800, spend_cap_usd: 1 }] }), CI());
    expect(queue(low, ['train', 'doctor']).out).toContain('command gate cap $1 is below $2.04');
  }, 300_000);

  test('init refuses version-bumping PRs without changelog_fragments or stamp-at-merge, and recommends fragments either way', () => {
    const fx = initFixture(PLAIN, CI());
    openPr(fx, '2', { file: 'VERSION', text: '1.2.4.0\n', changelog: false });
    const refused = queue(fx, ['train', 'init']);
    expect(refused.err).toContain('(QUEUE_TRAIN_INIT_REFUSED)');
    expect(line(refused.out, 'VERSION_PRS:')).toContain('#2 bump the version');
    expect(line(refused.out, 'RECOMMEND:')).toContain('changelog_fragments');
    const stamps = initFixture({ ...PLAIN, queue_mode: 'stamp-at-merge', release_tool: 'node gen.js', release_outputs: ['generated/**'] }, CI());
    openPr(stamps, '2', { file: 'VERSION', text: '1.2.4.0\n', changelog: false });
    const ok = queue(stamps, ['train', 'init']);
    expect(ok.status, ok.err + ok.out).toBe(EXIT.ok);
    expect(line(ok.out, 'RECOMMEND:')).toContain('changelog_fragments');
  }, 300_000);

  test('doctor reports every finding on a live block, and none once the workflow follows the snippet and is green on main', () => {
    const fx = initFixture(policyWith(GENERIC), CI());
    const bad = queue(fx, ['train', 'doctor']);
    expect(bad.status).toBe(EXIT.fail);
    expect(bad.err).toContain('(QUEUE_TRAIN_DOCTOR_FINDINGS)');
    for (const f of ['no workflow_dispatch input named nonce', 'run-name does not name', 'not keyed by ref', 'push trigger matches train-prefix/', 'never green on main']) expect(bad.out).toContain(f);
    const good = [
      'name: CI', 'on:', '  push:', '    branches: [main]', '  pull_request:', '  workflow_dispatch:', '    inputs:', "      nonce: { description: 'n', required: false, type: string }",
      "run-name: ${{ inputs.nonce && format('{0} [eval-bg {1}]', github.workflow, inputs.nonce) || github.workflow }}",
      'concurrency:', "  group: ${{ github.workflow }}-${{ github.ref }}", 'jobs:', '  test:', '    runs-on: x', '  lint:', '    runs-on: x', '',
    ].join('\n');
    fs.writeFileSync(path.join(fx.repo.work, '.github', 'workflows', 'ci.yml'), good);
    fx.repo.git('checkout', '-q', 'main'); fx.repo.git('add', '-A'); fx.repo.git('commit', '-q', '-m', 'snippet'); fx.repo.git('push', '-q', 'origin', 'HEAD:main');
    fx.write(d => { d.runs.push({ databaseId: 9, workflow: 'ci.yml', headBranch: 'main', status: 'completed', conclusion: 'success', event: 'push' }); });
    const clean = queue(fx, ['train', 'doctor']);
    expect(clean.status, clean.err + clean.out).toBe(EXIT.ok);
    expect(clean.out).toContain('DOCTOR: no findings');
    void runBin;
  }, 300_000);
});

describe('a workflows gate and a command gate together (round-2 High 3)', () => {
  const mixed = (command: string) => ({ ...GENERIC, gates: [WORKFLOWS_GATE, { kind: 'command', command, timeout_sec: 60, spend_cap_usd: 1 }] });
  const run = (command: string, plan: Record<string, string> = {}) => {
    const { fx, pins } = genericTrain(mixed(command));
    const log = fakeUbi(fx);
    fx.write(d => { (d as any).plan = plan; });
    const built = queue(fx, ['train', 'build', '--prs', pins]);
    expect(built.status, built.err + built.out).toBe(EXIT.ok);
    const nonce = nonceOf(built.out);
    expect(fx.read().log.filter(l => l.cmd === 'workflow run')).toHaveLength(3);
    expect(fs.readFileSync(log, 'utf8').trim().split('\n').every(l => l.includes('reap=0'))).toBe(true);
    queue(fx, ['train', 'verdict', '--train', nonce]);
    return { fx, nonce, v: queue(fx, ['train', 'verdict', '--train', nonce]) };
  };
  test('both gates green on every prefix: GREEN', () => {
    const { fx, nonce, v } = run('true');
    expect(v.status, v.err + v.out).toBe(EXIT.ok);
    expect(line(v.out, 'VERDICT:')).toBe('VERDICT: GREEN train ' + nonce + ' landable=2/2');
    expect(line(v.out, 'PREFIX: T2')).toMatch(/ci\.yml: 2 required job\(s\) green; command: exit 0/);
    expect(trainJson(fx, nonce).verdict.kind).toBe('green');
  }, 300_000);
  test('the command gate red on T2 with the workflows gate green: T2 is red and #2 is the culprit', () => {
    const { nonce, v } = run('test ! -f pr-2.txt');
    expect(v.err).toContain('(QUEUE_TRAIN_RED)');
    expect(line(v.out, 'PREFIX: T2')).toMatch(/^PREFIX: T2 RED .* red=command:1 /);
    expect(line(v.out, 'PREFIX: T1')).toMatch(/^PREFIX: T1 GREEN /);
    expect(line(v.out, 'VERDICT:')).toBe('VERDICT: ATTRIBUTED train ' + nonce + ' landable=1/2 culprit=#2');
  }, 300_000);
  test('the workflows gate red on T2 with the command gate green: T2 is red the same way', () => {
    const { nonce, v } = run('true', { t2: 'red' });
    expect(line(v.out, 'PREFIX: T2')).toMatch(/^PREFIX: T2 RED .* red=ci\.yml\/test /);
    expect(line(v.out, 'VERDICT:')).toBe('VERDICT: ATTRIBUTED train ' + nonce + ' landable=1/2 culprit=#2');
  }, 300_000);
  test('the command gate INCOMPLETE (timed out) with the workflows gate green: never GREEN, nothing landable', () => {
    const { fx, nonce, v } = run('exit 124');
    expect(v.err).toContain('(QUEUE_TRAIN_INCOMPLETE)');
    expect(line(v.out, 'VERDICT:')).toBe('VERDICT: INCOMPLETE train ' + nonce + ' landable=0/2');
    expect(line(v.out, 'PREFIX: T0')).toMatch(/^PREFIX: T0 INCOMPLETE .*command: the command timed out/);
    expect(queue(fx, ['train', 'land', '--train', nonce, '--pr', '1', '--no-wait']).err).toContain('(QUEUE_GATE_MISSING)');
    const again = queue(fx, ['train', 'build', '--prs', trainJson(fx, nonce).slots.map((s: any) => s.pr + '@' + s.head).join(',')]);
    expect(nonceOf(again.out), again.err + again.out).not.toBe('');
    expect(nonceOf(again.out)).not.toBe(nonce);
  }, 300_000);
});

describe('review pass 1 voices: dispatch bound, lease, output tail, post-merge checks', () => {
  test('a workflow dispatch no run ever adopts is sent twice per prefix, then watch stops on QUEUE_TRAIN_DISPATCH_UNKNOWN', () => {
    const { fx, pins } = genericTrain();
    fx.write(d => { d.rules['ci.yml'] = { silent: true } as never; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    const watched = queue(fx, ['train', 'watch', '--train', nonce, '--timeout', '120']);
    expect(watched.err, watched.out).toContain('(QUEUE_TRAIN_DISPATCH_UNKNOWN)');
    expect(watched.err).toContain('was sent twice under nonce');
    const sent = fx.read().log.filter(l => l.cmd === 'workflow run').map(l => (l.inputs as any).nonce);
    expect(sent.length).toBeLessThanOrEqual(6);
    for (const n of new Set(sent)) expect(sent.filter(x => x === n).length).toBeLessThanOrEqual(2);
  }, 300_000);

  test('a held lease refuses build and verdict with nothing sent; a dead holder\'s lease is taken over', () => {
    const { fx, pins } = genericTrain();
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    const lock = path.join(fx.state, 'ship-queue', 'trains', nonce, 'gate.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname() }));
    const before = fx.read().log.length;
    for (const args of [['train', 'verdict', '--train', nonce], ['train', 'build', '--train', nonce]]) {
      const held = queue(fx, args);
      expect(held.err, held.out).toContain('(QUEUE_TRAIN_PENDING)');
      expect(held.err).toContain('holds ' + lock);
    }
    expect(fx.read().log.slice(before).some(l => l.cmd === 'workflow run' || l.cmd === 'run rerun')).toBe(false);
    fs.writeFileSync(lock, JSON.stringify({ pid: spawnSync('true', { timeout: 5000 }).pid, host: os.hostname() }));
    const v = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(v.status, v.err + v.out).toBe(EXIT.ok);
    expect(fs.existsSync(lock)).toBe(false);
  }, 300_000);

  test('a command that prints more than the 1 MB log tail keeps its tree line and is GREEN', () => {
    const gate = { kind: 'command', command: "yes x | head -c 1200000; echo; echo 'UBICLOUD: left=3'", timeout_sec: 60, spend_cap_usd: 1 };
    const { fx, pins } = genericTrain({ ...GENERIC, gates: [gate] });
    fakeUbi(fx);
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    const v = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(line(v.out, 'VERDICT:'), v.err + v.out).toBe('VERDICT: GREEN train ' + nonce + ' landable=2/2');
  }, 300_000);

  test('post_merge_checks: verify --post-merge --checks waits for each named check; watch --land stops after the slot whose named check never ran', () => {
    const { fx, pins } = genericTrain({ ...GENERIC, gates: [{ ...WORKFLOWS_GATE, post_merge_checks: ['deploy'] }] });
    const sha = fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'main');
    const missing = queue(fx, ['verify', '--post-merge', sha, '--checks', 'deploy', '--timeout', '1']);
    expect(missing.err, missing.out).toContain('the post-merge checks the train gate names never ran');
    expect(queue(fx, ['verify', '--post-merge', sha, '--checks', 'test', '--timeout', '1']).status).toBe(EXIT.ok);
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    const watched = queue(fx, ['train', 'watch', '--train', nonce, '--land', '--timeout', '20']);
    expect(watched.out, watched.err).toMatch(/^WATCH: verify --post-merge [0-9a-f]{40} \(QUEUE_TRAIN_PENDING\)/m);
    expect(fx.read().log.filter(l => l.cmd === 'pr merge')).toHaveLength(1);
    const merged = trainJson(fx, nonce).merged;
    expect(merged.map((m: any) => m.pr)).toEqual(['1']);
    const pending = queue(fx, ['train', 'land', '--train', nonce, '--pr', '2', '--no-wait']);
    expect(pending.err, pending.out).toContain('(QUEUE_TRAIN_PENDING)');
    expect(line(pending.out, 'NEXT:')).toContain('--checks "deploy" && gstack-ship-queue train land --train ' + nonce + ' --pr 2');
    fx.write(d => { d.ci[merged[0].sha] = [{ name: 'test', status: 'completed', conclusion: 'success', id: 1, completed_at: '2026-10-26T00:00:00Z' }, { name: 'deploy', status: 'completed', conclusion: 'failure', id: 2, completed_at: '2026-10-26T00:00:00Z' }]; });
    for (const args of [['train', 'land', '--train', nonce, '--pr', '2', '--no-wait'], ['train', 'watch', '--train', nonce, '--land', '--timeout', '20']]) {
      const red = queue(fx, args);
      expect(red.err, red.out).toContain('(QUEUE_POST_MERGE_RED)');
    }
    expect(fx.read().log.filter(l => l.cmd === 'pr merge')).toHaveLength(1);
  }, 300_000);
});

describe('a command run another process still owns (red-team #4)', () => {
  test('verdict and build wait while the owner is alive and read nothing; a dead owner\'s run is reconciled as interrupted', () => {
    const { fx, pins } = genericTrain({ ...GENERIC, gates: [{ kind: 'command', command: 'true', timeout_sec: 60, spend_cap_usd: 1 }] });
    fakeUbi(fx);
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    const file = path.join(fx.state, 'ship-queue', 'trains', nonce, 'attempts', trainJson(fx, nonce).attempts[0] + '.json');
    const own = (pid: number) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), state: 'dispatching', owner: { pid, host: os.hostname() } }));
    own(process.pid);
    for (const args of [['train', 'verdict', '--train', nonce], ['train', 'build', '--train', nonce]]) {
      const held = queue(fx, args);
      expect(held.err, held.out).toContain('(QUEUE_TRAIN_PENDING)');
      expect(held.err).toContain('still running under process ' + process.pid);
    }
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).state).toBe('dispatching');
    own(spawnSync('true', { timeout: 5000 }).pid!);
    const freed = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(freed.err + freed.out).not.toContain('still running under process');
    expect(line(freed.out, 'PREFIX: T0')).toContain('not dispatched');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).state).not.toBe('dispatching');
  }, 300_000);
});

describe('a pin whose own checks are red (round-2 High 2)', () => {
  test('direct is never taken: the slot lands through an update commit whose checks run on the gated tree', () => {
    const { fx, pins } = genericTrain();
    const pin1 = pins.split(',')[0]!.split('@')[1]!;
    fx.write(d => { d.ci[pin1] = [{ name: 'test', status: 'completed', conclusion: 'failure', id: 2, completed_at: '2026-10-26T00:00:00Z' }]; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    expect(queue(fx, ['train', 'verdict', '--train', nonce]).status).toBe(EXIT.ok);
    const pushed = queue(fx, ['train', 'land', '--train', nonce, '--pr', '1', '--no-wait']);
    expect(pushed.out, pushed.err).toMatch(/^MODE: update \(the pin's own checks are not green /m);
    expect(fx.read().log.some(l => l.cmd === 'pr merge')).toBe(false);
    const merged = queue(fx, ['train', 'land', '--train', nonce, '--pr', '1', '--no-wait']);
    expect(merged.status, merged.err + merged.out).toBe(EXIT.ok);
    const t = trainJson(fx, nonce);
    expect(t.landing['1']).toMatchObject({ mode: 'update' });
    const mergeArgs = fx.read().log.find(l => l.cmd === 'pr merge')!.args as string[];
    expect(mergeArgs[mergeArgs.indexOf('--match-head-commit') + 1]).toBe(t.landing['1'].update);
  }, 300_000);
});

// Value: protects=strict binding when reconciling or re-adopting late-indexed dispatch runs (#5011);
//   fails_when=a wrong headSha, wrong branch, wrong event, mismatched nonce, wrong repo URL, or already-claimed run id is adopted, a cancelled duplicate hides a green run, a newer failure is masked, or a superseded absent attempt is re-adopted
describe('matchAttemptRun & isCurrentAttempt (late-indexed dispatch adoption guards)', () => {
  const SLUG = 'garrytan/gstack';
  const HEAD0 = 'a'.repeat(40);
  const HEAD1 = 'b'.repeat(40);
  const OTHER = 'c'.repeat(40);
  const NONCE = 'gate.train-aaaaaaaaaaaa-bbbbbbbbbbbb-112233';
  const REF = 'train-prefix/t-1/t0';
  const train: Pick<TrainRecord, 'head' | 'gated'> = {
    head: HEAD1,
    gated: [
      { index: 0, ref: REF, commit: HEAD0, tree: '1'.repeat(40), outcome: null, red: [], detail: null },
      { index: 1, ref: 'train-prefix/t-1/t1', commit: HEAD1, tree: '2'.repeat(40), outcome: null, red: [], detail: null },
    ],
  };
  const attempt = (over: Partial<AttemptRecord> = {}): AttemptRecord => ({
    schema: 1, kind: 'train-attempt', train: 't-1', id: 'a2', purpose: 'gate', nonce: NONCE, workflow: 'ci.yml', ref: REF,
    inputs: { nonce: NONCE }, state: 'absent', run: null, outcome: null, detail: null, red_cases: [], panels: [],
    infra_eligible: false, cost_usd: null, prefixes: [0], gate: 0, created_at: '2026-12-02T16:30:00Z', updated_at: '2026-12-02T16:30:00Z',
    ...over,
  });
  const run = (over: Partial<VerifiedDispatchRun> = {}): VerifiedDispatchRun => ({
    databaseId: 500, displayTitle: 'CI [eval-bg ' + NONCE + ']', status: 'completed', conclusion: 'success',
    url: 'https://github.com/' + SLUG + '/actions/runs/500', event: 'workflow_dispatch', headSha: HEAD0, headBranch: REF,
    ...over,
  });

  test('adopts only a run matching exact headSha, headBranch, workflow_dispatch event, bracketed nonce, valid repo URL, and unclaimed id', () => {
    const a = attempt();
    expect(matchAttemptRun([run()], train, a, SLUG)?.databaseId).toBe(500);
    expect(matchAttemptRun([run({ headSha: OTHER })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ headSha: '' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ headBranch: 'main' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ headBranch: 'train-prefix/t-1/t1' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ event: 'push' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ event: 'pull_request' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ displayTitle: 'CI [eval-bg ' + NONCE + '-extra]' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ displayTitle: 'CI eval-bg ' + NONCE + ']' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ url: 'https://github.com/other/repo/actions/runs/500' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ url: 'https://github.com/' + SLUG + '/actions/runs/999' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ url: 'https://github.com./other/repo/actions/runs/500' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ url: 'https://user@github.com/' + SLUG + '/actions/runs/500' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ url: 'https://example.invalid/runs/999' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ url: 'http://github.com/garrytan/gstack/actions/runs/500' })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run({ databaseId: 0 })], train, a, SLUG)).toBeNull();
    expect(matchAttemptRun([run()], train, a, SLUG, new Set([500]))).toBeNull();
    const plainTrain = { head: HEAD1, gated: undefined };
    const plainAttempt = attempt({ ref: 'train/t-1', prefixes: [], gate: undefined });
    expect(matchAttemptRun([run({ headSha: HEAD1, headBranch: 'train/t-1' })], plainTrain, plainAttempt, SLUG)?.databaseId).toBe(500);
    expect(matchAttemptRun([run({ headSha: HEAD0, headBranch: 'train/t-1' })], plainTrain, plainAttempt, SLUG)).toBeNull();
  });

  test('duplicate-send tie-breaker prefers a non-cancelled run over a cancelled duplicate, and never hides a newer failure or in-progress run', () => {
    const a = attempt();
    const okOld = run({ databaseId: 501, url: 'https://github.com/' + SLUG + '/actions/runs/501', conclusion: 'success' });
    const cancelNew = run({ databaseId: 502, url: 'https://github.com/' + SLUG + '/actions/runs/502', conclusion: 'cancelled' });
    const failNew = run({ databaseId: 503, url: 'https://github.com/' + SLUG + '/actions/runs/503', conclusion: 'failure' });
    const liveNew = run({ databaseId: 504, url: 'https://github.com/' + SLUG + '/actions/runs/504', status: 'in_progress', conclusion: null });
    expect(matchAttemptRun([cancelNew, okOld], train, a, SLUG)?.databaseId).toBe(501);
    expect(matchAttemptRun([okOld, failNew], train, a, SLUG)?.databaseId).toBe(503);
    expect(matchAttemptRun([okOld, liveNew], train, a, SLUG)?.databaseId).toBe(504);
    expect(matchAttemptRun([cancelNew], train, a, SLUG)?.databaseId).toBe(502);
  });

  test('isCurrentAttempt admits only the newest attempt per dispatch unit so superseded absent attempts are never mutated', () => {
    const a1 = attempt({ id: 'a1', state: 'absent', prefixes: [0], gate: 0 });
    const a2 = attempt({ id: 'a2', state: 'absent', prefixes: [0], gate: 0 });
    const b1 = attempt({ id: 'a3', state: 'absent', prefixes: [1], gate: 0, ref: 'train-prefix/t-1/t1' });
    expect(isCurrentAttempt(train, [a1, a2, b1], a1)).toBe(false);
    expect(isCurrentAttempt(train, [a1, a2, b1], a2)).toBe(true);
    expect(isCurrentAttempt(train, [a1, a2, b1], b1)).toBe(true);
    const plain = { gated: undefined };
    const g1 = attempt({ id: 'a1', purpose: 'gate', state: 'absent', prefixes: [], gate: undefined });
    const g2 = attempt({ id: 'a2', purpose: 'gate', state: 'dispatched', prefixes: [], gate: undefined });
    const r1 = attempt({ id: 'a3', purpose: 'rebuild', state: 'absent', prefixes: [], gate: undefined });
    expect(isCurrentAttempt(plain, [g1, g2], g1)).toBe(false);
    expect(isCurrentAttempt(plain, [g1, g2], g2)).toBe(true);
    expect(isCurrentAttempt(plain, [g1, g2, r1], r1)).toBe(true);
    const bs1 = attempt({ id: 'b1', purpose: 'bisect', state: 'absent', nonce: 'n1', prefixes: [0, 1], gate: undefined });
    const bs2 = attempt({ id: 'b2', purpose: 'bisect', state: 'dispatched', nonce: 'n2', prefixes: [0, 1], gate: undefined });
    const bs3 = attempt({ id: 'b3', purpose: 'bisect', state: 'absent', nonce: 'n3', prefixes: [0], gate: undefined });
    const bs4 = attempt({ id: 'b4', purpose: 'bisect', state: 'dispatched', nonce: 'n4', prefixes: [1], gate: undefined });
    expect(isCurrentAttempt(plain, [bs1, bs2], bs1)).toBe(false);
    expect(isCurrentAttempt(plain, [bs1, bs2], bs2)).toBe(true);
    expect(isCurrentAttempt(plain, [bs1, bs3], bs1)).toBe(false);
    expect(isCurrentAttempt(plain, [bs3, bs4], bs3)).toBe(true);
    expect(isCurrentAttempt(plain, [bs3, bs4], bs4)).toBe(true);
  });
});

// Value: protects=end-to-end recovery of generic and non-generic merge trains when GitHub Actions indexes dispatches late (#5011);
//   fails_when=absent attempts are not re-adopted once runs appear, superseded attempts duplicate adopted runs, a third dispatch is sent, wrong-SHA/wrong-branch/wrong-event runs are adopted, or a gh run list API error fails open
describe('late-indexed dispatch re-adoption (#5011)', () => {
  function failRunList(fx: TrainFixture): { env: Record<string, string> } {
    const dir = path.join(fx.repo.root, 'gh-fail-list');
    fs.mkdirSync(dir, { recursive: true });
    const innerGh = path.join(fx.repo.root, 'gh-generic-wrap', 'gh');
    const fallbackGh = path.join(fx.repo.root, 'gh-train-shim', 'gh');
    const target = fs.existsSync(innerGh) ? innerGh : fallbackGh;
    fs.writeFileSync(path.join(dir, 'gh'), [
      '#!/usr/bin/env bash',
      'if [ "$1" = "run" ] && [ "$2" = "list" ]; then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi',
      'exec ' + JSON.stringify(target) + ' "$@"',
    ].join('\n'), { mode: 0o755 });
    return { env: { PATH: dir + ':' + fx.env.PATH } };
  }

  test('generic train: late-indexed runs (including a cancelled duplicate) are re-adopted once per prefix by status and verdict GREEN with no third send', () => {
    const { fx, pins } = genericTrain();
    fx.write(d => { d.rules['ci.yml'] = { silent: true } as never; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    const watched = queue(fx, ['train', 'watch', '--train', nonce, '--timeout', '120']);
    expect(watched.err, watched.out).toContain('(QUEUE_TRAIN_DISPATCH_UNKNOWN)');

    const sent = dispatches(fx, 'ci.yml');
    expect(sent.length).toBe(6);
    const unique = new Map<string, { ref: string; nonce: string }>();
    for (const l of sent) unique.set(String((l as any).ref), { ref: String((l as any).ref), nonce: String((l as any).inputs.nonce) });
    expect(unique.size).toBe(3);

    fx.write(d => {
      let id = 9000;
      for (const { ref, nonce: n } of unique.values()) {
        const sha = fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'refs/heads/' + ref);
        d.runs.push({
          databaseId: id, workflow: 'ci.yml', headBranch: ref, headSha: sha,
          status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/' + id,
          event: 'workflow_dispatch', displayTitle: 'CI [eval-bg ' + n + ']',
        });
        if (ref.endsWith('/t0')) {
          d.runs.push({
            databaseId: id + 100, workflow: 'ci.yml', headBranch: ref, headSha: sha,
            status: 'completed', conclusion: 'cancelled', url: 'https://example.invalid/runs/' + (id + 100),
            event: 'workflow_dispatch', displayTitle: 'CI [eval-bg ' + n + ']',
          });
        }
        id++;
      }
    });

    const status = queue(fx, ['train', 'status', '--train', nonce]);
    expect(status.status, status.err + status.out).toBe(EXIT.ok);
    expect(status.out.match(/state=dispatched/g)?.length).toBe(3);
    expect(status.out.match(/state=absent/g)?.length).toBe(3);
    const before = dispatches(fx, 'ci.yml').length;
    const verdict = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(verdict.status, verdict.err + verdict.out).toBe(EXIT.ok);
    expect(line(verdict.out, 'VERDICT:')).toBe('VERDICT: GREEN train ' + nonce + ' landable=2/2');
    expect(dispatches(fx, 'ci.yml')).toHaveLength(before);
    // Re-running train status after verdict stays idempotent: superseded a1..a3 stay absent and settled attempts stay completed.
    const afterStatus = queue(fx, ['train', 'status', '--train', nonce]);
    expect(afterStatus.out.match(/state=absent/g)?.length).toBe(3);
    expect(afterStatus.out.match(/state=completed/g)?.length).toBe(3);
  }, 300_000);

  test('generic train: train build --train directly re-adopts late-indexed runs before the 2-send refusal fires, with zero third sends', () => {
    const { fx, pins } = genericTrain();
    fx.write(d => { d.rules['ci.yml'] = { silent: true } as never; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    expect(queue(fx, ['train', 'watch', '--train', nonce, '--timeout', '120']).err).toContain('(QUEUE_TRAIN_DISPATCH_UNKNOWN)');

    const sent = dispatches(fx, 'ci.yml');
    const unique = new Map<string, { ref: string; nonce: string }>();
    for (const l of sent) unique.set(String((l as any).ref), { ref: String((l as any).ref), nonce: String((l as any).inputs.nonce) });
    fx.write(d => {
      let id = 9100;
      for (const { ref, nonce: n } of unique.values()) {
        const sha = fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'refs/heads/' + ref);
        d.runs.push({
          databaseId: id, workflow: 'ci.yml', headBranch: ref, headSha: sha,
          status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/' + id,
          event: 'workflow_dispatch', displayTitle: 'CI [eval-bg ' + n + ']',
        });
        id++;
      }
    });

    const before = dispatches(fx, 'ci.yml').length;
    const rebuilt = queue(fx, ['train', 'build', '--train', nonce]);
    expect(rebuilt.status, rebuilt.err + rebuilt.out).toBe(EXIT.ok);
    expect(dispatches(fx, 'ci.yml')).toHaveLength(before);
    const verdict = queue(fx, ['train', 'verdict', '--train', nonce]);
    expect(verdict.status, verdict.err + verdict.out).toBe(EXIT.ok);
    expect(line(verdict.out, 'VERDICT:')).toBe('VERDICT: GREEN train ' + nonce + ' landable=2/2');
  }, 300_000);

  test('generic train negative controls: wrong headSha, wrong branch, wrong event, and gh run list API errors never adopt or re-dispatch', () => {
    const { fx, pins } = genericTrain();
    fx.write(d => { d.rules['ci.yml'] = { silent: true } as never; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    expect(queue(fx, ['train', 'watch', '--train', nonce, '--timeout', '120']).err).toContain('(QUEUE_TRAIN_DISPATCH_UNKNOWN)');

    const unique = [...new Map(dispatches(fx, 'ci.yml').map(l => [String((l as any).ref), { ref: String((l as any).ref), nonce: String((l as any).inputs.nonce) }])).values()];
    const t0 = unique[0]!;
    const t1 = unique[1]!;
    const t2 = unique[2]!;
    const sha0 = fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'refs/heads/' + t0.ref);
    const sha2 = fx.repo.git('--git-dir', fx.repo.origin, 'rev-parse', 'refs/heads/' + t2.ref);

    fx.write(d => {
      d.runs.push(
        { databaseId: 9200, workflow: 'ci.yml', headBranch: 'main', headSha: sha0, status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9200', event: 'workflow_dispatch', displayTitle: 'CI [eval-bg ' + t0.nonce + ']' },
        { databaseId: 9201, workflow: 'ci.yml', headBranch: t1.ref, headSha: 'f'.repeat(40), status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9201', event: 'workflow_dispatch', displayTitle: 'CI [eval-bg ' + t1.nonce + ']' },
        { databaseId: 9202, workflow: 'ci.yml', headBranch: t2.ref, headSha: sha2, status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9202', event: 'push', displayTitle: 'CI [eval-bg ' + t2.nonce + ']' },
      );
    });

    const effectsBefore = trainJson(fx, nonce).effects.length;
    const status = queue(fx, ['train', 'status', '--train', nonce]);
    expect(status.status, status.err + status.out).toBe(EXIT.ok);
    expect(status.out).not.toContain('state=dispatched');
    expect(trainJson(fx, nonce).effects.length).toBe(effectsBefore);
    expect(queue(fx, ['train', 'build', '--train', nonce]).err).toContain('(QUEUE_TRAIN_DISPATCH_UNKNOWN)');

    const beforeApiErr = dispatches(fx, 'ci.yml').length;
    const failedBuild = queue(fx, ['train', 'build', '--train', nonce], failRunList(fx).env);
    expect(failedBuild.status).toBe(EXIT.refused);
    expect(failedBuild.err).toContain('(QUEUE_TRAIN_DISPATCH_UNKNOWN)');
    expect(failedBuild.err).toContain('cannot list ci.yml runs');
    expect(dispatches(fx, 'ci.yml')).toHaveLength(beforeApiErr);
  }, 300_000);

  test('non-generic train: dispatch-absent rejects wrong headSha and re-adopts late-indexed valid run in both train status and train build without a duplicate dispatch', () => {
    const fxA = trainFixture(TRAIN_POLICY, 'gstack-train-late-a-');
    fixtures.push(fxA);
    const h1 = openPr(fxA, '1');
    const h2 = openPr(fxA, '2');
    readyReceipt(fxA, '1', h1);
    readyReceipt(fxA, '2', h2);
    fxA.write(d => { d.rules['evals.yml'] = { silent: true }; });
    const builtA = queue(fxA, ['train', 'build', '--prs', '1@' + h1 + ',2@' + h2]);
    const nonceA = nonceOf(builtA.out);
    expect(builtA.err).toContain('(QUEUE_TRAIN_DISPATCH_UNKNOWN)');
    expect(queue(fxA, ['train', 'status', '--train', nonceA]).out).toContain('ATTEMPT: a1 gate state=absent');
    expect(trainJson(fxA, nonceA).state).toBe('dispatch-absent');

    const tA = trainJson(fxA, nonceA);
    fxA.write(d => {
      d.runs.push({
        databaseId: 9300, workflow: 'evals.yml', headBranch: tA.branch, headSha: 'e'.repeat(40),
        status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9300',
        event: 'workflow_dispatch', displayTitle: 'E2E Evals [eval-bg ' + nonceA + ']',
      });
    });
    const effectsBeforeA = tA.effects.length;
    const rejected = queue(fxA, ['train', 'status', '--train', nonceA]);
    expect(rejected.out).toContain('ATTEMPT: a1 gate state=absent');
    expect(trainJson(fxA, nonceA).state).toBe('dispatch-absent');
    expect(trainJson(fxA, nonceA).effects.length).toBe(effectsBeforeA);

    fxA.write(d => {
      d.runs.push({
        databaseId: 9301, workflow: 'evals.yml', headBranch: tA.branch, headSha: tA.head,
        status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9301',
        event: 'workflow_dispatch', displayTitle: 'E2E Evals [eval-bg ' + nonceA + ']',
      });
    });
    const adopted = queue(fxA, ['train', 'status', '--train', nonceA]);
    expect(adopted.status, adopted.err + adopted.out).toBe(EXIT.ok);
    expect(adopted.out).toContain('TRAIN: ' + nonceA + ' state=gate-pending');
    expect(adopted.out).toContain('ATTEMPT: a1 gate state=dispatched nonce=' + nonceA + ' run=9301');
    expect(trainJson(fxA, nonceA).state).toBe('gate-pending');
    expect(line(adopted.out, 'NEXT:')).toBe('NEXT: gstack-ship-queue train verdict --train ' + nonceA);

    const fxB = trainFixture(TRAIN_POLICY, 'gstack-train-late-b-');
    fixtures.push(fxB);
    const b1 = openPr(fxB, '1');
    const b2 = openPr(fxB, '2');
    readyReceipt(fxB, '1', b1);
    readyReceipt(fxB, '2', b2);
    fxB.write(d => { d.rules['evals.yml'] = { silent: true }; });
    const nonceB = nonceOf(queue(fxB, ['train', 'build', '--prs', '1@' + b1 + ',2@' + b2]).out);
    expect(queue(fxB, ['train', 'status', '--train', nonceB]).out).toContain('ATTEMPT: a1 gate state=absent');
    const tB = trainJson(fxB, nonceB);
    const beforeErrB = dispatches(fxB, 'evals.yml').length;
    const apiErrB = queue(fxB, ['train', 'build', '--train', nonceB], failRunList(fxB).env);
    expect(apiErrB.err).toContain('(QUEUE_TRAIN_DISPATCH_UNKNOWN)');
    expect(dispatches(fxB, 'evals.yml')).toHaveLength(beforeErrB);
    fxB.write(d => {
      d.rules['evals.yml'] = GREEN_GATE;
      d.runs.push({
        databaseId: 9401, workflow: 'evals.yml', headBranch: tB.branch, headSha: tB.head,
        status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9401',
        event: 'workflow_dispatch', displayTitle: 'E2E Evals [eval-bg ' + nonceB + ']',
      });
    });
    const buildAdopt = queue(fxB, ['train', 'build', '--train', nonceB]);
    expect(buildAdopt.status, buildAdopt.err + buildAdopt.out).toBe(EXIT.ok);
    expect(trainJson(fxB, nonceB).state).toBe('gate-pending');
    expect(dispatches(fxB, 'evals.yml')).toHaveLength(beforeErrB);
    expect(buildAdopt.out).toContain('run 9401');
  }, 300_000);

  test('non-generic train: train status never re-adopts superseded bisect attempts and never lets absent bisect clobber rebuild dispatch-absent', () => {
    const fx = trainFixture(TRAIN_POLICY, 'gstack-train-bisect-late-');
    fixtures.push(fx);
    const h1 = openPr(fx, '1');
    const h2 = openPr(fx, '2');
    readyReceipt(fx, '1', h1);
    readyReceipt(fx, '2', h2);
    fx.write(d => { d.rules['evals.yml'] = { silent: true }; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', '1@' + h1 + ',2@' + h2]).out);
    const dir = path.join(fx.state, 'ship-queue', 'trains', nonce);
    const tPath = path.join(dir, 'train.json');
    const aPath = (id: string) => path.join(dir, 'attempts', id + '.json');
    const readA = (id: string) => JSON.parse(fs.readFileSync(aPath(id), 'utf8'));
    const rec = JSON.parse(fs.readFileSync(tPath, 'utf8'));
    const a1 = readA('a1');
    const now = new Date(Date.now() + 60_000).toISOString();
    rec.state = 'red';
    rec.updated_at = now;
    rec.attempts = ['a1', 'b1', 'b2'];
    fs.writeFileSync(aPath('a1'), JSON.stringify({ ...a1, state: 'completed', outcome: 'RED', run: { id: 9500, url: 'https://example.invalid/runs/9500' }, updated_at: now }, null, 2));
    fs.writeFileSync(aPath('b1'), JSON.stringify({ ...a1, id: 'b1', purpose: 'bisect', nonce: 'bisect-n1', state: 'absent', run: null, outcome: null, prefixes: [0, 1], updated_at: now }, null, 2));
    fs.writeFileSync(aPath('b2'), JSON.stringify({ ...a1, id: 'b2', purpose: 'bisect', nonce: 'bisect-n2', state: 'dispatched', run: { id: 9502, url: 'https://example.invalid/runs/9502' }, outcome: null, prefixes: [0, 1], updated_at: now }, null, 2));
    fs.writeFileSync(tPath, JSON.stringify(rec, null, 2));
    fx.write(d => {
      d.runs.push({
        databaseId: 9501, workflow: 'evals.yml', headBranch: rec.branch, headSha: rec.head,
        status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9501',
        event: 'workflow_dispatch', displayTitle: 'E2E Evals [eval-bg bisect-n1]',
      });
    });
    const inRed = queue(fx, ['train', 'status', '--train', nonce]);
    expect(inRed.status, inRed.err + inRed.out).toBe(EXIT.ok);
    expect(readA('b1').state).toBe('absent');
    expect(readA('b1').run).toBeNull();

    // Now test rebuild in dispatch-absent with a single older absent bisect b1: b1 must NOT be adopted or clobber state to red
    const now2 = new Date(Date.now() + 120_000).toISOString();
    const rec2 = trainJson(fx, nonce);
    rec2.state = 'dispatch-absent';
    rec2.updated_at = now2;
    rec2.attempts = ['a1', 'b1', 'r1'];
    fs.writeFileSync(aPath('r1'), JSON.stringify({ ...a1, id: 'r1', purpose: 'rebuild', nonce: 'rebuild-n1', state: 'absent', run: null, outcome: null, prefixes: [0, 1], updated_at: now2 }, null, 2));
    fs.writeFileSync(tPath, JSON.stringify(rec2, null, 2));
    const rebuildWait = queue(fx, ['train', 'status', '--train', nonce]);
    expect(rebuildWait.status, rebuildWait.err + rebuildWait.out).toBe(EXIT.ok);
    expect(trainJson(fx, nonce).state).toBe('dispatch-absent');
    expect(readA('b1').state).toBe('absent');
    expect(readA('r1').state).toBe('absent');

    // Once rebuild run appears late, r1 IS adopted and state moves cleanly to gate-pending while b1 stays absent
    fx.write(d => {
      d.runs.push({
        databaseId: 9509, workflow: 'evals.yml', headBranch: rec.branch, headSha: rec.head,
        status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9509',
        event: 'workflow_dispatch', displayTitle: 'E2E Evals [eval-bg rebuild-n1]',
      });
    });
    const rebuildAdopted = queue(fx, ['train', 'status', '--train', nonce]);
    expect(rebuildAdopted.status, rebuildAdopted.err + rebuildAdopted.out).toBe(EXIT.ok);
    expect(trainJson(fx, nonce).state).toBe('gate-pending');
    expect(readA('b1').state).toBe('absent');
    expect(readA('r1').run?.id).toBe(9509);
  }, 300_000);

  test('generic train: train status respects held gate.lock (skips mutations without clobbering dispatching/absent attempts) and adopts once lock is released', () => {
    const { fx, pins } = genericTrain();
    fx.write(d => { d.rules['ci.yml'] = { silent: true } as never; });
    const nonce = nonceOf(queue(fx, ['train', 'build', '--prs', pins]).out);
    const dir = path.join(fx.state, 'ship-queue', 'trains', nonce);
    const tPath = path.join(dir, 'train.json');
    const aPath = (id: string) => path.join(dir, 'attempts', id + '.json');
    const readA = (id: string) => JSON.parse(fs.readFileSync(aPath(id), 'utf8'));
    const lockPath = path.join(dir, 'gate.lock');
    const rec = JSON.parse(fs.readFileSync(tPath, 'utf8'));
    const a0Id = rec.attempts[0] as string;
    const a1Id = rec.attempts[1] as string;
    const now = new Date(Date.now() + 60_000).toISOString();
    rec.updated_at = now;
    const a0 = { ...readA(a0Id), state: 'absent', run: null, updated_at: now };
    const a1 = { ...readA(a1Id), state: 'dispatching', run: null, updated_at: now };
    fs.writeFileSync(aPath(a0Id), JSON.stringify(a0, null, 2));
    fs.writeFileSync(aPath(a1Id), JSON.stringify(a1, null, 2));
    fs.writeFileSync(tPath, JSON.stringify(rec, null, 2));
    const p0 = rec.gated.find((p: any) => p.index === a0.prefixes[0]);
    fx.write(d => {
      d.runs.push({
        databaseId: 9601, workflow: 'ci.yml', headBranch: a0.ref, headSha: p0.commit,
        status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/9601',
        event: 'workflow_dispatch', displayTitle: 'CI [eval-bg ' + a0.nonce + ']',
      });
    });

    // Hold gate.lock as a live process on this host
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname() }));
    const mtimeBefore = fs.statSync(tPath).mtimeMs;
    const whileLocked = queue(fx, ['train', 'status', '--train', nonce]);
    expect(whileLocked.status, whileLocked.err + whileLocked.out).toBe(EXIT.ok);
    expect(whileLocked.out).toContain('STATUS: skipped reconciliation for ' + nonce);
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(readA(a0Id).state).toBe('absent');
    expect(readA(a0Id).run).toBeNull();
    expect(readA(a1Id).state).toBe('dispatching');
    expect(fs.statSync(tPath).mtimeMs).toBe(mtimeBefore);

    // Release gate.lock: train status now acquires/releases the lease and adopts the late run
    fs.rmSync(lockPath, { force: true });
    const afterUnlock = queue(fx, ['train', 'status', '--train', nonce]);
    expect(afterUnlock.status, afterUnlock.err + afterUnlock.out).toBe(EXIT.ok);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(readA(a0Id).state).toBe('dispatched');
    expect(readA(a0Id).run?.id).toBe(9601);
  }, 300_000);
});
