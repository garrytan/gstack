/**
 * gstack-release-gate (crew/lib/release-gate.ts, docs/ship-policy.md#release-gate):
 * the full paid gate on main's head at most once per cadence and only when main
 * moved, a release record in refs/notes/gstack-trains, a bisect of a red gate's
 * cases over the commits since the last green gate, and the hold release-cut
 * reads. GitHub is a fake gh (dispatch, run list, run view, artifact download);
 * git, the notes ref and origin are real (a bare origin on disk).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import {
  CLOCK_SKEW_MARGIN_MS, DISPATCH_CONFIRMATION_WINDOW_MS, MAX_RELEASE_ATTEMPTS, MAX_RUN_PAGES, MIN_INDEXING_DELAY_MS, OPEN_GATE_CADENCES, RELEASE_NOTES_BATCH_MAX_OIDS, RELEASE_TRIAL_RESERVATION_USD, RUNS_PER_PAGE,
  activeHold, bisectGate, classifyRun, findRunByNonce, gateStatus, listUnstampedFragments, loadReleaseGate, loadReleaseGatePolicy, narrow, parseReport, planPrefixes, releaseRecords, runGate, verifyReleaseStampCommit,
  type GateEnv, type Run,
} from '../lib/release-gate';
import { BACKSTOP_CHECK, FLOOR_HOURS, REQUIRED_CHECK, cutRelease, planRelease, type Gh as CutGh } from '../scripts/release-cut';
import { ciRest } from '../../test/helpers/ci-attempts-fixture';
import { RELEASE_GATE_SCHEDULE_HOURS, releaseGateErrors, type ReleaseGatePolicy } from '../../lib/release-gate-policy';
import { RELEASE_GATE_KEY_VERSION, validatePolicy } from '../../lib/ship-policy';
import { NOTES_REF, fetchNotes, forgetNotes, noteName, persist, repoIdentity, type PrefixResult, type ReleaseRecord } from '../lib/ship-queue-train-record';
import { gitIn, type Git } from '../scripts/train-gate';

const ROOT = path.resolve(import.meta.dir, '..', '..');
const GATE: ReleaseGatePolicy = { cadence_hours: 8, gate_workflow: 'evals.yml', branch: 'main', stable_ref: 'stable', check_name: 'main-backstop', on_red: 'hold-release', bisect_spend_cap_usd: 40 };
const roots: string[] = [];
const savedStateRoot = process.env.GSTACK_STATE_ROOT;
afterEach(() => { if (savedStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = savedStateRoot; });
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
const GIT_FAST_CFG = ['-c', 'core.autocrlf=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
const git = (cwd: string, ...args: string[]) => execFileSync('git', [...GIT_FAST_CFG, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...ID } }).trim();

function disableRepoNoise(repoDir: string): void {
  const cfgPath = path.join(repoDir, '.git', 'config');
  const cfg = fs.readFileSync(cfgPath, 'utf8');
  if (!cfg.includes('autocrlf = false')) {
    fs.writeFileSync(cfgPath, cfg + '\n[core]\n\tautocrlf = false\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n');
  }
}

function retargetOrigin(repoDir: string, fromOrigin: string, toOrigin: string): void {
  const cfgPath = path.join(repoDir, '.git', 'config');
  const prev = fs.readFileSync(cfgPath, 'utf8');
  const escFrom = fromOrigin.replace(/\\/g, '\\\\');
  const escTo = toOrigin.replace(/\\/g, '\\\\');
  const slashFrom = fromOrigin.replace(/\\/g, '/');
  const slashTo = toOrigin.replace(/\\/g, '/');
  let next = prev;
  if (escFrom !== fromOrigin && prev.includes(escFrom)) next = prev.replaceAll(escFrom, escTo);
  else if (prev.includes(fromOrigin)) next = prev.replaceAll(fromOrigin, toOrigin);
  else if (slashFrom !== fromOrigin && prev.includes(slashFrom)) next = prev.replaceAll(slashFrom, slashTo);
  if (next === prev) git(repoDir, 'remote', 'set-url', 'origin', toOrigin);
  else fs.writeFileSync(cfgPath, next);
}

let fixtureTemplate: { dir: string; origin: string; base: string; c: string[] } | null = null;
function getFixtureTemplate() {
  if (fixtureTemplate) return fixtureTemplate;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-tpl-'));
  roots.push(dir);
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const work = path.join(dir, 'work');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'remote', 'add', 'origin', origin);
  const seedCommit = (name: string) => { fs.writeFileSync(path.join(seed, 'VERSION'), name + '\n'); git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', name); return git(seed, 'rev-parse', 'HEAD'); };
  const base = seedCommit('base');
  git(seed, 'push', '-q', 'origin', 'main:stable');
  const c = [1, 2, 3, 4, 5].map(i => seedCommit('c' + i));
  git(seed, 'push', '-q', 'origin', 'main');
  git(dir, 'clone', '-q', origin, work);
  disableRepoNoise(seed);
  disableRepoNoise(work);
  fixtureTemplate = { dir, origin, base, c };
  return fixtureTemplate;
}

/** origin with base (also stable) and c1..c5 on main, and work cloned from it; the state root is the fixture's own. */
function fixture() {
  const tpl = getFixtureTemplate();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-'));
  roots.push(root);
  fs.cpSync(tpl.dir, root, { recursive: true });
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const work = path.join(root, 'work');
  retargetOrigin(seed, tpl.origin, origin);
  retargetOrigin(work, tpl.origin, origin);
  const commit = (name: string) => { fs.writeFileSync(path.join(seed, 'VERSION'), name + '\n'); git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', name); git(seed, 'push', '-q', 'origin', 'main'); return git(seed, 'rev-parse', 'HEAD'); };
  process.env.GSTACK_STATE_ROOT = path.join(root, 'state');
  return { root, origin, seed, work, base: tpl.base, c: [...tpl.c], commit };
}

interface Outcome { conclusion: string; artifacts: Record<string, Record<string, string>>; status?: string }
/** A fake gh: each dispatch becomes a completed run whose outcome the test decides; run list, run view and artifact download read it back. */
function fakeGh(onDispatch: (inputs: Record<string, string>, ref: string) => Outcome) {
  const runs: Run[] = [];
  const artifacts = new Map<number, Record<string, Record<string, string>>>();
  const dispatches: Array<{ ref: string; inputs: Record<string, string> }> = [];
  const gh = (args: string[]) => {
    const ok = (out: unknown) => ({ status: 0, stdout: typeof out === 'string' ? out : JSON.stringify(out), stderr: '' });
    if (args[0] === 'workflow' && args[1] === 'run') {
      const ref = args[args.indexOf('--ref') + 1]!;
      const inputs = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-f' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));
      dispatches.push({ ref, inputs });
      const id = 1000 + runs.length;
      const o = onDispatch(inputs, ref);
      runs.push({ id, status: o.status ?? 'completed', conclusion: o.conclusion, head_sha: inputs.expected_sha!, display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/' + id, run_attempt: 1 });
      artifacts.set(id, o.artifacts);
      return ok('');
    }
    if (args[0] === 'api' && args.some(a => /\/actions\/workflows\/[^/]+\/runs$/.test(a))) return ok({ workflow_runs: [...runs].reverse() });
    const view = args[0] === 'api' ? /actions\/runs\/(\d+)$/.exec(args[1] ?? '') : null;
    if (view) return ok(runs.find(r => r.id === Number(view[1])));
    if (args[0] === 'run' && args[1] === 'download') {
      const files = artifacts.get(Number(args[2]))?.[args[args.indexOf('-n') + 1]!];
      if (!files) return { status: 1, stdout: '', stderr: 'no artifact matches any of the names or patterns provided' };
      const dir = args[args.indexOf('-D') + 1]!;
      for (const [name, text] of Object.entries(files)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), text); }
      return ok('');
    }
    return { status: 1, stdout: '', stderr: 'unexpected gh ' + args.join(' ') };
  };
  return { gh, runs, dispatches, artifacts };
}

const report = (verdict: 'GREEN' | 'RED', failed: string[] = [], cost = '37.40') => ({ 'report-verdict-a1': { 'report.txt': [
  '[test:paid] report: 17/17 slices, 85 planned shards, tier=gate, attempt 1',
  ...(failed.length ? ['FAILED cases:', ...failed.map(l => '  ✗ ' + l)] : []),
  '[test:paid] VERDICT ' + verdict + ' — lane gate/full census, attempt 1',
  '  wall 41m02s · cost $' + cost + ' known + 4 of 139 trial(s) cost unknown',
].join('\n') } });
const green = (flaky: string[] = []): Outcome => ({ conclusion: 'success', artifacts: { ...report('GREEN'), ...(flaky.length ? { 'flake-records-a1': { 'flake-records.jsonl': flaky.map(c => JSON.stringify({ schema: 1, kind: 'gate-flake', case: c })).join('\n') } } : {}) } });

function envFor(f: { work: string }, gh: (args: string[]) => { status: number; stdout: string; stderr: string }, shiftHours = 0): GateEnv {
  return { repo: 'o/r', repoRoot: f.work, remote: 'origin', gh, git: gitIn(f.work), now: () => Date.now() + shiftHours * 3_600_000, sleep: () => {}, random: () => 'abc123', pollMs: 1, deadline: Date.now() + 3_600_000 };
}
const records = (f: { work: string }) => {
  git(f.work, 'fetch', '-q', 'origin', '+' + NOTES_REF + ':' + NOTES_REF);
  const r = releaseRecords(gitIn(f.work), repoIdentity(f.work).key);
  expect(r.ok, r.ok ? '' : r.error).toBe(true);
  return r.ok ? r.records : [];
};

describe('release gate: run', () => {
  // Value: protects=a gate only when main moved: the first run dispatches the full gate once on main's head (evals_all, expected_sha, a backstop nonce),
  // records GREEN with its run, cost and rule-16 flaky cases in origin's notes and prints the RELEASE green line without moving stable; a second run on
  // the same head, and a head equal to stable, skip without dispatching; fails_when=the gate dispatches again on an unchanged main (a $37 repeat), a
  // green gate moves stable, or the record never reaches origin; why_new=new module; seam=fake gh; no_claim=a live gate run (the PR's one live proof)
  test('green: one dispatch on the moved head, a GREEN release record on origin, stable untouched; an unchanged main skips', () => {
    const f = fixture();
    const fake = fakeGh(() => green(['judge-x']));
    const head = f.c[4]!;
    const out = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: false });
    expect(out.action, out.lines.join('\n')).toBe('gated');
    expect(fake.dispatches).toHaveLength(1);
    expect(fake.dispatches[0]!.ref).toBe('main');
    expect(fake.dispatches[0]!.inputs).toMatchObject({ evals_all: 'true', expected_sha: head });
    expect(fake.dispatches[0]!.inputs.nonce).toMatch(/^gate\.backstop-/);
    expect(out.lines).toContain('RELEASE: green sha=' + head + ' stable=' + f.base + ' run=1000 cost=37.40');
    expect(out.lines.some(l => l.includes('flaky (failed once, passed its one rule-16 rerun in run 1000): judge-x'))).toBe(true);
    const [rec] = records(f);
    expect(rec).toMatchObject({ kind: 'release', sha: head, verdict: 'GREEN', flaky: ['judge-x'], cost_usd: 37.4, since: f.base, attempts: 1, run: { id: 1000 } });
    expect(git(f.seed, 'ls-remote', 'origin', 'refs/heads/stable').split('\t')[0]).toBe(f.base);

    const again = runGate(envFor(f, fake.gh, 9), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(again.action).toBe('skipped');
    expect(again.lines[0]).toContain('main has not moved since the last gate: GREEN run 1000');
    git(f.seed, 'push', '-q', '-f', 'origin', 'main:stable');
    const atStable = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(atStable.lines[0]).toContain('main has not moved since stable');
    expect(fake.dispatches).toHaveLength(1);
  });

  // Value: protects=without a release_gate block nothing runs; --dry-run names the head, the base and the pending count and writes and dispatches
  // nothing; the cadence holds a moved main until cadence_hours minus the grace pass, and --ignore-cadence gates now; fails_when=an inert policy spends,
  // a dry run writes a record, or the schedule gates more often than the policy says; why_new=new module; seam=fake gh and a shifted clock;
  // no_claim=GitHub's cron timing
  test('inert, dry run and cadence: nothing is spent until the policy and the clock allow it', () => {
    const f = fixture();
    const fake = fakeGh(() => green());
    expect(runGate(envFor(f, fake.gh), { gate: null, label: 'origin/main@x', dryRun: false, ignoreCadence: false }).action).toBe('inert');
    const dry = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: true, ignoreCadence: false });
    expect(dry.action).toBe('dry-run');
    expect(dry.lines[0]).toBe('RELEASE: gate sha=' + f.c[4] + ' since=' + f.base.slice(0, 12) + ' (stable) pending=5 stable=' + f.base.slice(0, 12));
    expect(fake.dispatches).toHaveLength(0);
    expect(spawnSync('git', ['ls-remote', 'origin', NOTES_REF], { cwd: f.work, encoding: 'utf8', timeout: 30_000 }).stdout).toBe('');

    expect(runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: false }).action).toBe('gated');
    const next = f.commit('c6');
    const early = runGate(envFor(f, fake.gh, 2), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: false });
    expect(early.action).toBe('skipped');
    expect(early.lines[0]).toMatch(/the last gate was dispatched 2\.0 h ago on [0-9a-f]{12}; cadence 8 h/);
    const due = runGate(envFor(f, fake.gh, 7.5), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: false });
    expect(due.action, due.lines.join('\n')).toBe('gated');
    expect(fake.dispatches.map(d => d.inputs.expected_sha)).toEqual([f.c[4], next]);
    expect(records(f).find(r => r.sha === next)?.since).toBe(f.c[4]);
  });

  // Value: protects=an INCOMPLETE census (only INFRA reds) is recorded as such, re-dispatched once by the next run (EVAL_POLICY.infraRedispatch), then
  // skipped with its run named, and never treated as green or red; fails_when=an infra-only failure holds the release like a red, is retried without
  // end, or is never retried; why_new=new module; seam=fake gh; no_claim=a real runner loss
  test('incomplete: recorded, re-dispatched once, then skipped with the run named', () => {
    const f = fixture();
    const fake = fakeGh(() => ({ conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  INFRA']) }));
    const env = envFor(f, fake.gh);
    const first = runGate(env, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(first.action).toBe('failed');
    expect(first.lines.at(-1)).toContain('RELEASE: incomplete sha=' + f.c[4] + ' run=1000');
    expect(first.lines.at(-1)).toContain('the next run re-dispatches it once');
    expect(runGate(env, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true }).action).toBe('failed');
    const third = runGate(env, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(third.action).toBe('skipped');
    expect(third.lines[0]).toContain('incomplete ' + MAX_RELEASE_ATTEMPTS + ' times');
    expect(fake.dispatches).toHaveLength(MAX_RELEASE_ATTEMPTS);
    expect(activeHold(records(f), () => true)).toBeNull();
  });

  // Value: protects=a successful gate run whose report-verdict artifact is missing records INCOMPLETE, prints no green line and publishes no gated
  // action, so a lost artifact never reads as a green main; fails_when=run success alone records GREEN (GST-1263); why_new=reader note on #3917;
  // seam=fake gh; no_claim=a real artifact upload failure
  test('a successful run with no report artifact is incomplete, never gated', () => {
    const f = fixture();
    const fake = fakeGh(() => ({ conclusion: 'success', artifacts: {} }));
    const out = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(out.action, out.lines.join('\n')).toBe('failed');
    expect(out.lines.some(l => l.startsWith('RELEASE: green'))).toBe(false);
    expect(records(f)[0]).toMatchObject({ sha: f.c[4], verdict: 'INCOMPLETE' });
  });

  // Value: protects=a gate run still going at the budget stays PENDING with its run, and the next run finishes that verdict on the old commit before
  // gating main's new head, so a red verdict still records RED and holds release-cut after main moved; the new head is gated on the run after;
  // fails_when=main moving orphans a PENDING record and its red verdict never becomes a hold; why_new=review finding (red-team, l1-p1); seam=fake gh;
  // no_claim=a real six-hour run
  test('an unfinished gate is finished on its own commit after main moves, then the new head is gated', () => {
    const f = fixture();
    let dispatched = 0;
    const fake = fakeGh(() => (dispatched++ === 0 ? { conclusion: 'failure', status: 'in_progress', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT']) } : green()));
    const gate = { ...GATE, bisect_spend_cap_usd: 0 };
    const first = runGate({ ...envFor(f, fake.gh), deadline: 0 }, { gate, label: 'test', dryRun: false, ignoreCadence: true });
    expect(first.action).toBe('failed');
    expect(records(f)[0]).toMatchObject({ sha: f.c[4], verdict: 'PENDING', run: { id: 1000 } });
    const next = f.commit('c6');
    fake.runs[0]!.status = 'completed';
    const dry = runGate(envFor(f, fake.gh), { gate, label: 'test', dryRun: true, ignoreCadence: true });
    expect(dry.lines[0]).toContain('would finish the open gate on ' + f.c[4]!.slice(0, 12));
    const second = runGate(envFor(f, fake.gh), { gate, label: 'test', dryRun: false, ignoreCadence: true });
    expect(second.action, second.lines.join('\n')).toBe('held');
    expect(second.sha).toBe(f.c[4]);
    expect(second.lines[0]).toContain('finishing the open gate on ' + f.c[4]!.slice(0, 12));
    expect(fake.dispatches).toHaveLength(1);
    expect(activeHold(records(f), () => true)?.sha).toBe(f.c[4]);
    const third = runGate(envFor(f, fake.gh), { gate, label: 'test', dryRun: false, ignoreCadence: true });
    expect(third.action, third.lines.join('\n')).toBe('gated');
    expect(third.sha).toBe(next);
    expect(fake.dispatches).toHaveLength(2);
    expect(fake.dispatches[1]!.inputs.expected_sha).toBe(next);
  });

  // Value: protects=no paid dispatch follows a record that did not reach origin's notes (a fresh checkout reads only origin, so the next run would
  // dispatch the same $37 gate again); fails_when=a notes push failure repeats the full gate every cadence; why_new=review finding (targeted money,
  // l1-p2); seam=fake gh and a pre-receive hook on the bare origin; no_claim=a real ruleset
  test('a record that cannot reach origin dispatches nothing', () => {
    const f = fixture();
    const hook = path.join(f.origin, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/notes/*) exit 1;; esac; done\nexit 0\n', { mode: 0o755 });
    const fake = fakeGh(() => green());
    const out = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(out.action).toBe('failed');
    expect(out.lines.at(-1)).toContain('nothing dispatched');
    expect(fake.dispatches).toHaveLength(0);
  });

  // Value: protects=failed git notes list or cat-file blob after a successful fetch refuses runGate, bisectGate, and gateStatus with zero dispatches
  // and nonzero CLI exit rather than returning [] and dropping an active RED release hold, while missing/empty refs and unrelated notes still pass;
  // fails_when=notes list or cat-file error silently returns [] and dispatches a duplicate gate or reports HOLD: none;
  // why_new=existing tests only exercised readable notes and pre-receive push failures; seam=wrapped Git runner and CLI git PATH shim; no_claim=real git object corruption
  test('failed git notes list or cat-file blob after a successful fetch refuses with zero dispatch; empty refs and unrelated notes still pass', () => {
    const f = fixture();
    const seedFake = fakeGh(() => ({ conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT']) }));
    const seeded = runGate(envFor(f, seedFake.gh), { gate: { ...GATE, bisect_spend_cap_usd: 0 }, label: 'test', dryRun: false, ignoreCadence: true });
    expect(seeded.action).toBe('held');
    git(f.seed, 'fetch', '-q', 'origin', '+' + NOTES_REF + ':' + NOTES_REF);
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', 'plain text note', f.c[0]!);
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify({ kind: 'unrelated', ok: true }), f.c[1]!);
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    f.commit('c6');

    const key = repoIdentity(f.work).key;
    const baseGit = gitIn(f.work);
    const control = records(f);
    expect(control).toHaveLength(1);
    expect(control[0]).toMatchObject({ sha: f.c[4], verdict: 'RED' });

    const noteLines = git(f.work, 'notes', '--ref=' + NOTES_REF, 'list').split('\n').filter(Boolean);
    const redBlob = noteLines.map(l => l.split(' ')[0]!).find(b => git(f.work, 'cat-file', 'blob', b).includes('"kind":"release"'))!;
    expect(redBlob).toMatch(/^[0-9a-f]{40}$/);

    const failList: Git = (args, opts) => (args[0] === 'notes' && args.includes('list') ? { ok: false, out: 'fatal: corrupt notes tree' } : baseGit(args, opts));
    expect(releaseRecords(failList, key)).toEqual({ ok: false, error: 'cannot list ' + NOTES_REF + ': fatal: corrupt notes tree' });
    const fakeAfter = fakeGh(() => green());
    const listEnv: GateEnv = { ...envFor(f, fakeAfter.gh), git: failList };
    const runList = runGate(listEnv, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(runList.action).toBe('failed');
    expect(runList.sha).toBeNull();
    expect(runList.lines[0]).toContain('cannot read refs/notes/gstack-trains (cannot list ' + NOTES_REF + ': fatal: corrupt notes tree); nothing dispatched');
    expect(bisectGate(listEnv, { gate: GATE, label: 'test', dryRun: false }).action).toBe('failed');
    const statusList = gateStatus(listEnv, { gate: GATE, label: 'test' });
    expect(statusList.action).toBe('failed');
    expect(statusList.lines.some(l => l.startsWith('HOLD: none'))).toBe(false);
    expect(fakeAfter.dispatches).toHaveLength(0);

    const failCat: Git = (args, opts) => {
      if (args[0] === 'cat-file' && args.includes('--batch')) {
        const oids = (opts?.input ?? '').split('\n').filter(Boolean);
        const chunks = oids.map(oid => {
          if (oid === redBlob) return Buffer.from(oid + ' missing\n', 'utf8');
          const one = baseGit(['cat-file', '--batch'], { input: oid + '\n', raw: true });
          return one.buf ?? Buffer.from(one.out, 'utf8');
        });
        return { ok: true, out: '', buf: Buffer.concat(chunks) };
      }
      return baseGit(args, opts);
    };
    expect(releaseRecords(failCat, key)).toEqual({ ok: false, error: 'cannot read note ' + redBlob.slice(0, 12) + ' in ' + NOTES_REF + ': missing object' });
    const failBatchExit: Git = (args, opts) => (args[0] === 'cat-file' && args.includes('--batch') ? { ok: false, out: 'fatal: missing blob object' } : baseGit(args, opts));
    expect(releaseRecords(failBatchExit, key)).toEqual({ ok: false, error: 'cannot read notes in ' + NOTES_REF + ': fatal: missing blob object' });
    const catEnv: GateEnv = { ...envFor(f, fakeAfter.gh), git: failCat };
    const runCat = runGate(catEnv, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(runCat.action).toBe('failed');
    expect(runCat.sha).toBeNull();
    expect(runCat.lines[0]).toContain('cannot read note ' + redBlob.slice(0, 12));
    expect(runCat.lines[0]).toContain('nothing dispatched');
    expect(bisectGate(catEnv, { gate: GATE, label: 'test', dryRun: false }).action).toBe('failed');
    const statusCat = gateStatus(catEnv, { gate: GATE, label: 'test' });
    expect(statusCat.action).toBe('failed');
    expect(statusCat.lines.some(l => l.startsWith('HOLD: none'))).toBe(false);
    expect(fakeAfter.dispatches).toHaveLength(0);
    expect(git(f.seed, 'ls-remote', 'origin', 'refs/heads/stable').split('\t')[0]).toBe(f.base);

    if (process.platform !== 'win32') {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8', timeout: 10_000 }).trim();
      const origPath = (process.env.PATH ?? '').replace(/'/g, "'\\''");
      const shim = path.join(f.root, 'shim-gate-notes-err');
      fs.mkdirSync(shim);
      const policyFile = path.join(f.root, 'policy.json');
      fs.writeFileSync(policyFile, JSON.stringify({ min_gstack_version: RELEASE_GATE_KEY_VERSION, release_gate: GATE }));
      const runBin = (gitBody: string, cmd: string[]) => {
        fs.writeFileSync(path.join(shim, 'git'), '#!/usr/bin/env bash\n' + gitBody + "\nPATH='" + origPath + "' exec \"" + realGit + '" "$@"\n', { mode: 0o755 });
        return spawnSync('bun', [...bunIsolationArgs(), path.join(ROOT, 'crew/bin/gstack-release-gate'), ...cmd, '--repo', 'o/r', '--policy', policyFile],
          { cwd: f.work, encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: shim + path.delimiter + process.env.PATH } });
      };
      const cliList = runBin('if [ "$1" = "notes" ] && [ "$3" = "list" ]; then echo "fatal: corrupt notes tree" >&2; exit 128; fi', ['status']);
      expect(cliList.status, cliList.stdout + cliList.stderr).toBe(1);
      expect(cliList.stdout).toContain('cannot list ' + NOTES_REF);
      const cliCat = runBin('if [ "$1" = "cat-file" ] && [ "$2" = "--batch" ]; then echo "fatal: missing blob object" >&2; exit 128; fi', ['run', '--ignore-cadence']);
      expect(cliCat.status, cliCat.stdout + cliCat.stderr).toBe(1);
      expect(cliCat.stdout).toContain('cannot read notes in ' + NOTES_REF);
      expect(cliCat.stdout).toContain('nothing dispatched');
    }

    // Benign controls: missing notes ref, empty notes ref, and unrelated/non-JSON notes still pass cleanly.
    const g = fixture();
    const gKey = repoIdentity(g.work).key;
    expect(releaseRecords(gitIn(g.work), gKey)).toEqual({ ok: true, records: [] });
    const missingStatus = gateStatus(envFor(g, fakeAfter.gh), { gate: GATE, label: 'test' });
    expect(missingStatus.action).toBe('skipped');
    expect(missingStatus.lines.some(l => l === 'HOLD: none')).toBe(true);

    git(g.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', 'temp', g.c[0]!);
    git(g.seed, 'notes', '--ref=' + NOTES_REF, 'remove', g.c[0]!);
    git(g.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    const emptyStatus = gateStatus(envFor(g, fakeAfter.gh), { gate: GATE, label: 'test' });
    expect(emptyStatus.action).toBe('skipped');
    expect(releaseRecords(gitIn(g.work), gKey)).toEqual({ ok: true, records: [] });

    git(g.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', 'not json', g.c[0]!);
    git(g.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify({ kind: 'other', x: 1 }), g.c[1]!);
    git(g.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    const unrelatedStatus = gateStatus(envFor(g, fakeAfter.gh), { gate: GATE, label: 'test' });
    expect(unrelatedStatus.action).toBe('skipped');
    expect(releaseRecords(gitIn(g.work), gKey)).toEqual({ ok: true, records: [] });
  }, 30_000);

  // Value: protects=an open gate is finished even after release-cut moved stable onto its commit, and an open gate older than OPEN_GATE_CADENCES
  // cadences stops holding up main's head; fails_when=an open record on stable's commit skips forever, or an unresolvable run blocks every later gate;
  // why_new=review findings (state-machines and red-team, l1-p2); seam=fake gh; no_claim=a real deleted run
  test('an open gate on the commit stable moved to is still finished; a stale open gate no longer blocks the head', () => {
    const f = fixture();
    let dispatched = 0;
    const fake = fakeGh(() => (dispatched++ === 0 ? { conclusion: 'success', status: 'in_progress', artifacts: report('GREEN') } : green()));
    expect(runGate({ ...envFor(f, fake.gh), deadline: 0 }, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true }).action).toBe('failed');
    git(f.seed, 'push', '-q', '-f', 'origin', f.c[4] + ':refs/heads/stable');
    f.commit('c6');
    fake.runs[0]!.status = 'completed';
    const finished = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(finished.action, finished.lines.join('\n')).toBe('gated');
    expect(finished.sha).toBe(f.c[4]);

    const g = fixture();
    const fake2 = fakeGh(() => ({ conclusion: 'success', status: 'in_progress', artifacts: report('GREEN') }));
    expect(runGate({ ...envFor(g, fake2.gh), deadline: 0 }, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true }).action).toBe('failed');
    const head = g.commit('c6');
    const late = runGate({ ...envFor(g, fake2.gh, OPEN_GATE_CADENCES * GATE.cadence_hours + 1), deadline: 0 }, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(late.lines.some(l => l.includes('finishing the open gate'))).toBe(false);
    expect(fake2.dispatches.at(-1)!.inputs.expected_sha).toBe(head);
  });
});

describe('release gate: pre-persisted nonce reconciliation', () => {
  const rejectNotesHook = (origin: string) => {
    const hook = path.join(origin, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/notes/*) exit 1;; esac; done\nexit 0\n', { mode: 0o755 });
    return hook;
  };

  /** Parse -f key=value pairs from gh api args. */
  const apiParams = (args: string[]) => Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-f' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));

  /** Build a paginated fake gh supporting page, per_page, created>=ISO filtering, and injected page errors. */
  function paginatedGh(opts: {
    runs: Run[];
    artifacts?: Map<number, Record<string, Record<string, string>>>;
    onDispatch?: (inputs: Record<string, string>, ref: string) => { fail?: string; run?: Run; artifacts?: Record<string, Record<string, string>> };
    failPage?: (page: number) => string | null;
  }) {
    const artifacts = opts.artifacts ?? new Map<number, Record<string, Record<string, string>>>();
    const dispatches: Array<{ ref: string; inputs: Record<string, string> }> = [];
    const queries: Array<{ page: number; perPage: number; created?: string }> = [];
    const gh = (args: string[]) => {
      const ok = (out: unknown) => ({ status: 0, stdout: typeof out === 'string' ? out : JSON.stringify(out), stderr: '' });
      if (args[0] === 'workflow' && args[1] === 'run') {
        const ref = args[args.indexOf('--ref') + 1]!;
        const inputs = apiParams(args);
        dispatches.push({ ref, inputs });
        const res = opts.onDispatch?.(inputs, ref);
        if (res?.run) {
          opts.runs.unshift(res.run);
          if (res.artifacts) artifacts.set(res.run.id, res.artifacts);
        }
        if (res?.fail) return { status: 1, stdout: '', stderr: res.fail };
        return ok('');
      }
      if (args[0] === 'api' && args.some(a => /\/actions\/workflows\/[^/]+\/runs$/.test(a))) {
        const p = apiParams(args);
        const page = Number(p.page ?? '1');
        const perPage = Number(p.per_page ?? String(RUNS_PER_PAGE));
        queries.push({ page, perPage, created: p.created });
        const err = opts.failPage?.(page);
        if (err) return { status: 1, stdout: '', stderr: err };
        let list = [...opts.runs];
        if (p.created?.startsWith('>=')) {
          const floor = Date.parse(p.created.slice(2));
          list = list.filter(r => !r.created_at || Date.parse(r.created_at) >= floor);
        }
        const slice = list.slice((page - 1) * perPage, page * perPage);
        return ok({ total_count: list.length, workflow_runs: slice });
      }
      const view = args[0] === 'api' ? /actions\/runs\/(\d+)$/.exec(args[1] ?? '') : null;
      if (view) {
        const hit = opts.runs.find(r => r.id === Number(view[1]));
        return hit ? ok(hit) : { status: 1, stdout: '', stderr: 'HTTP 404 Not Found' };
      }
      if (args[0] === 'run' && args[1] === 'download') {
        const files = artifacts.get(Number(args[2]))?.[args[args.indexOf('-n') + 1]!];
        if (!files) return { status: 1, stdout: '', stderr: 'no artifact matches any of the names or patterns provided' };
        const dir = args[args.indexOf('-D') + 1]!;
        for (const [name, text] of Object.entries(files)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), text); }
        return ok('');
      }
      return { status: 1, stdout: '', stderr: 'unexpected gh ' + args.join(' ') };
    };
    return { gh, dispatches, queries, artifacts };
  }

  const seedPending = (f: ReturnType<typeof fixture>, sha: string, overrides: Partial<ReleaseRecord> = {}): ReleaseRecord => {
    const ts = overrides.created_at ?? '2026-12-12T12:00:00.000Z';
    const rec: ReleaseRecord = {
      schema: 1, kind: 'release', repo_key: repoIdentity(f.work).key, sha, tree: git(f.work, 'rev-parse', sha + '^{tree}'),
      branch: 'main', stable: f.base, since: f.base, nonce: 'gate.backstop-' + sha.slice(0, 12) + '-' + sha.slice(0, 12) + '-seed01',
      attempts: 1, run: null, dispatched_at: null, incomplete_reason: null, verdict: 'PENDING',
      red_cases: [], flaky: [], cost_usd: null, detail: 'dispatching', bisect: null, created_at: ts, updated_at: ts,
      ...overrides,
    };
    expect(persist(f.work, [rec], { remote: 'origin' }).pushed).toBe(true);
    return rec;
  };

  // Value: protects=an accepted dispatch whose post-dispatch notes push fails stops immediately printing its nonce and reconciles across 2 resumes
  // with 0 extra dispatches; a fresh checkout (which only sees origin's pre-dispatch note without dispatched_at) also finds the run across result
  // pages and finishes it with 0 extra dispatches; fails_when=a failed post-dispatch save falls through or triggers a duplicate $37 dispatch on resume
  test('acceptance + failed post-dispatch push stops printing nonce; 2 resumes and a fresh-checkout resume across pages do 0 extra dispatches', () => {
    const f = fixture();
    const head = f.c[4]!;
    let clock = Date.parse('2026-12-12T12:00:00.000Z');
    let hookPath: string | null = null;
    const runs: Run[] = [];
    const server = paginatedGh({
      runs,
      onDispatch: (inputs) => {
        // Pre-dispatch save already reached origin; now break origin notes push so post-dispatch save fails.
        hookPath = rejectNotesHook(f.origin);
        return {
          run: {
            id: 2001, status: 'in_progress', conclusion: null, head_sha: head, event: 'workflow_dispatch',
            display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/2001',
            run_attempt: 1, created_at: new Date(clock).toISOString(),
          },
          artifacts: green().artifacts,
        };
      },
    });
    const mkEnv = (repoRoot: string, deadline = clock + 3_600_000): GateEnv => ({
      repo: 'o/r', repoRoot, remote: 'origin', gh: server.gh, git: gitIn(repoRoot),
      now: () => clock, sleep: ms => { clock += ms; }, random: () => 'abc123', pollMs: 1, deadline,
    });

    // Run 1: pre-dispatch save succeeds, dispatch accepted, post-dispatch save fails -> stops & prints nonce.
    const first = runGate(mkEnv(f.work), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(first.action, first.lines.join('\n')).toBe('failed');
    expect(server.dispatches).toHaveLength(1);
    const nonce = server.dispatches[0]!.inputs.nonce!;
    expect(first.lines.some(l => l.includes('post-dispatch record save failed') && l.includes(nonce))).toBe(true);

    // Restore origin notes push.
    if (hookPath) fs.rmSync(hookPath);

    // Resume 1 (same checkout, run still in_progress at deadline): 0 extra dispatches; pushes dispatched_at + run id.
    const resume1 = runGate(mkEnv(f.work, 0), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(resume1.action, resume1.lines.join('\n')).toBe('failed');
    expect(server.dispatches).toHaveLength(1);
    expect(records(f)[0]).toMatchObject({ sha: head, verdict: 'PENDING', run: { id: 2001 }, nonce });

    // Resume 2 (same checkout, run completed GREEN): 0 extra dispatches; records GREEN.
    runs[0]!.status = 'completed';
    runs[0]!.conclusion = 'success';
    const resume2 = runGate(mkEnv(f.work), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(resume2.action, resume2.lines.join('\n')).toBe('gated');
    expect(server.dispatches).toHaveLength(1);
    expect(records(f)[0]).toMatchObject({ sha: head, verdict: 'GREEN', run: { id: 2001 }, nonce });

    // Fresh-checkout resume after acceptance + failed post-dispatch push, with the run pushed onto page 2 (>100 runs).
    const g = fixture();
    const gHead = g.c[4]!;
    let gClock = Date.parse('2026-12-12T14:00:00.000Z');
    let gHook: string | null = null;
    const gRuns: Run[] = [];
    const gServer = paginatedGh({
      runs: gRuns,
      onDispatch: (inputs) => {
        gHook = rejectNotesHook(g.origin);
        return {
          run: {
            id: 3001, status: 'completed', conclusion: 'success', head_sha: gHead, event: 'workflow_dispatch',
            display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/3001',
            run_attempt: 1, created_at: new Date(gClock).toISOString(),
          },
          artifacts: green().artifacts,
        };
      },
    });
    const gEnv = (repoRoot: string): GateEnv => ({
      repo: 'o/r', repoRoot, remote: 'origin', gh: gServer.gh, git: gitIn(repoRoot),
      now: () => gClock, sleep: ms => { gClock += ms; }, random: () => 'def456', pollMs: 1, deadline: gClock + 3_600_000,
    });
    const gFirst = runGate(gEnv(g.work), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(gFirst.action).toBe('failed');
    expect(gServer.dispatches).toHaveLength(1);
    if (gHook) fs.rmSync(gHook);

    // Put 105 newer unrelated runs ahead of run 3001 so it sits on page 2.
    for (let i = 0; i < 105; i++) {
      gRuns.unshift({
        id: 4000 + i, status: 'completed', conclusion: 'success', head_sha: gHead, event: 'workflow_dispatch',
        display_title: 'E2E Evals [eval-bg pr.screen-unrelated-' + i + ']', created_at: new Date(gClock + 1000).toISOString(),
      });
    }

    // Fresh checkout cloned from origin sees ONLY the pre-dispatch PENDING note (dispatched_at: null, run: null).
    const freshWork = path.join(g.root, 'fresh-work');
    git(g.root, 'clone', '-q', g.origin, freshWork);
    process.env.GSTACK_STATE_ROOT = path.join(g.root, 'fresh-state');
    gClock += MIN_INDEXING_DELAY_MS + 5_000;
    const freshOut = runGate(gEnv(freshWork), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(freshOut.action, freshOut.lines.join('\n')).toBe('gated');
    expect(gServer.dispatches).toHaveLength(1);
    expect(gServer.queries.some(q => q.page === 2)).toBe(true);
    expect(records(g)[0]).toMatchObject({ sha: gHead, verdict: 'GREEN', run: { id: 3001 } });
  });

  // Value: protects=a stranded PENDING record with run: null is reconciled across head moves: if its run exists on GitHub (even RED) it is adopted
  // and recorded before gating the new head; if complete negative confirms it never dispatched, it is closed without wasting $37 on stale expected_sha
  // and the new head is gated; fails_when=head moving ignores PENDING with run: null or dispatches a stale commit
  test('stranded PENDING (run: null) is reconciled across head moves: existing RED run is adopted; never-dispatched PENDING closes and gates new head', () => {
    const f = fixture();
    const oldHead = f.c[4]!;
    const t0 = Date.parse('2026-12-12T12:00:00.000Z');
    const pendingRec = seedPending(f, oldHead, { created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() });
    const newHead = f.commit('c6');

    let clock = t0 + MIN_INDEXING_DELAY_MS + 10_000;
    const runs: Run[] = [{
      id: 5001, status: 'completed', conclusion: 'failure', head_sha: oldHead, event: 'workflow_dispatch',
      display_title: 'E2E Evals [eval-bg ' + pendingRec.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/5001',
      run_attempt: 1, created_at: new Date(t0 + 2_000).toISOString(),
    }];
    const artifacts = new Map<number, Record<string, Record<string, string>>>([[5001, report('RED', ['case-a  rule  FAIL  VERDICT'])]]);
    const server = paginatedGh({
      runs, artifacts,
      onDispatch: (inputs) => ({
        run: {
          id: 5002, status: 'completed', conclusion: 'success', head_sha: inputs.expected_sha!, event: 'workflow_dispatch',
          display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/5002',
          run_attempt: 1, created_at: new Date(clock).toISOString(),
        },
        artifacts: green().artifacts,
      }),
    });
    const env: GateEnv = {
      repo: 'o/r', repoRoot: f.work, remote: 'origin', gh: server.gh, git: gitIn(f.work),
      now: () => clock, sleep: ms => { clock += ms; }, random: () => 'aaa111', pollMs: 1, deadline: clock + 3_600_000,
    };
    const gate = { ...GATE, bisect_spend_cap_usd: 0 };
    const first = runGate(env, { gate, label: 'test', dryRun: false, ignoreCadence: true });
    expect(first.action, first.lines.join('\n')).toBe('held');
    expect(first.sha).toBe(oldHead);
    expect(server.dispatches).toHaveLength(0);
    expect(activeHold(records(f), () => true)?.sha).toBe(oldHead);

    // Next run gates the new head and lifts the hold.
    const second = runGate(env, { gate, label: 'test', dryRun: false, ignoreCadence: true });
    expect(second.action, second.lines.join('\n')).toBe('gated');
    expect(second.sha).toBe(newHead);
    expect(server.dispatches).toHaveLength(1);
    expect(server.dispatches[0]!.inputs.expected_sha).toBe(newHead);

    // Subcase 2: stranded PENDING (run: null, no dispatched_at) that never dispatched before main moved closes and gates newHead directly.
    const g = fixture();
    const gOld = g.c[4]!;
    seedPending(g, gOld, { created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() });
    const gNew = g.commit('c6');
    let gClock = t0 + MIN_INDEXING_DELAY_MS + 10_000;
    const gRuns: Run[] = [];
    const gServer = paginatedGh({
      runs: gRuns,
      onDispatch: (inputs) => ({
        run: {
          id: 5100, status: 'completed', conclusion: 'success', head_sha: inputs.expected_sha!, event: 'workflow_dispatch',
          display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/5100',
          run_attempt: 1, created_at: new Date(gClock).toISOString(),
        },
        artifacts: green().artifacts,
      }),
    });
    const gEnv: GateEnv = {
      repo: 'o/r', repoRoot: g.work, remote: 'origin', gh: gServer.gh, git: gitIn(g.work),
      now: () => gClock, sleep: ms => { gClock += ms; }, random: () => 'bbb222', pollMs: 1, deadline: gClock + 3_600_000,
    };
    const closedAndGated = runGate(gEnv, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: false });
    expect(closedAndGated.action, closedAndGated.lines.join('\n')).toBe('gated');
    expect(closedAndGated.sha).toBe(gNew);
    expect(gServer.dispatches).toHaveLength(1);
    expect(gServer.dispatches[0]!.inputs.expected_sha).toBe(gNew);
    expect(records(g).find(r => r.sha === gOld)).toMatchObject({ verdict: 'INCOMPLETE', incomplete_reason: null, run: null });
  });

  // Value: protects=past DISPATCH_CONFIRMATION_WINDOW_MS a missing dispatched run records INCOMPLETE (dispatch_unconfirmed) excluded from automatic
  // re-dispatch (attempts < 2) with its own detail string (not 'incomplete 2 times'), while continuing to follow the saved nonce so a late verdict
  // (on the same head or after main moves) is recorded with 0 extra dispatches; fails_when=confirmation timeout triggers auto re-dispatch or drops a late verdict
  test('past confirmation window records INCOMPLETE (dispatch_unconfirmed), skips auto re-dispatch, and records late verdicts on same head and across head moves', () => {
    const f = fixture();
    const head = f.c[4]!;
    let clock = Date.parse('2026-12-12T12:00:00.000Z');
    const runs: Run[] = [];
    const artifacts = new Map<number, Record<string, Record<string, string>>>();
    const server = paginatedGh({
      runs, artifacts,
      onDispatch: () => ({}), // Dispatch accepted, but run does not appear yet.
    });
    const env = (deadline = clock + 3_600_000): GateEnv => ({
      repo: 'o/r', repoRoot: f.work, remote: 'origin', gh: server.gh, git: gitIn(f.work),
      now: () => clock, sleep: ms => { clock += ms; }, random: () => 'unc001', pollMs: 1, deadline,
    });

    // Run 1: dispatches once, waits past DISPATCH_CONFIRMATION_WINDOW_MS -> INCOMPLETE (dispatch_unconfirmed).
    const first = runGate(env(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(first.action, first.lines.join('\n')).toBe('failed');
    expect(server.dispatches).toHaveLength(1);
    const nonce = server.dispatches[0]!.inputs.nonce!;
    expect(clock).toBeGreaterThanOrEqual(Date.parse('2026-12-12T12:00:00.000Z') + DISPATCH_CONFIRMATION_WINDOW_MS);
    expect(records(f)[0]).toMatchObject({ sha: head, verdict: 'INCOMPLETE', incomplete_reason: 'dispatch_unconfirmed', attempts: 1, run: null, nonce });
    const st = gateStatus(env(), { gate: GATE, label: 'test' });
    expect(st.lines.find(l => l.startsWith('LAST_GATE:'))).toContain('reason=dispatch_unconfirmed');

    // Run 2 (still absent): attempts === 1 (< 2), but excluded from auto re-dispatch with its own detail string (not 'incomplete 2 times').
    clock += 5 * 60_000;
    const second = runGate(env(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(second.action, second.lines.join('\n')).toBe('skipped');
    expect(server.dispatches).toHaveLength(1);
    expect(second.lines[0]).toContain('dispatch unconfirmed for nonce ' + nonce);
    expect(second.lines[0]).not.toContain('incomplete 2 times');

    // Run 3 (late run appears and completed GREEN): follows saved nonce and records GREEN with 0 extra dispatches.
    clock += 10 * 60_000;
    runs.push({
      id: 6001, status: 'completed', conclusion: 'success', head_sha: head, event: 'workflow_dispatch',
      display_title: 'E2E Evals [eval-bg ' + nonce + ']', html_url: 'https://github.com/o/r/actions/runs/6001',
      run_attempt: 1, created_at: new Date(Date.parse('2026-12-12T12:18:00.000Z')).toISOString(),
    });
    artifacts.set(6001, green().artifacts);
    const third = runGate(env(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(third.action, third.lines.join('\n')).toBe('gated');
    expect(server.dispatches).toHaveLength(1);
    expect(records(f)[0]).toMatchObject({ sha: head, verdict: 'GREEN', incomplete_reason: null, run: { id: 6001 } });

    // Late RED verdict after dispatch_unconfirmed when main has already moved to a newer commit.
    const g = fixture();
    const gOld = g.c[4]!;
    const t0 = Date.parse('2026-12-12T12:00:00.000Z');
    const unconfRec = seedPending(g, gOld, {
      verdict: 'INCOMPLETE', incomplete_reason: 'dispatch_unconfirmed', dispatched_at: new Date(t0).toISOString(),
      detail: 'dispatch_unconfirmed: no run appeared', created_at: new Date(t0).toISOString(), updated_at: new Date(t0 + DISPATCH_CONFIRMATION_WINDOW_MS).toISOString(),
    });
    g.commit('c6');
    const gClock = t0 + 30 * 60_000;
    const gRuns: Run[] = [{
      id: 6002, status: 'completed', conclusion: 'failure', head_sha: gOld, event: 'workflow_dispatch',
      display_title: 'E2E Evals [eval-bg ' + unconfRec.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/6002',
      run_attempt: 1, created_at: new Date(t0 + 18 * 60_000).toISOString(),
    }];
    const gArtifacts = new Map<number, Record<string, Record<string, string>>>([[6002, report('RED', ['case-a  rule  FAIL  VERDICT'])]]);
    const gServer = paginatedGh({ runs: gRuns, artifacts: gArtifacts });
    const gEnv: GateEnv = {
      repo: 'o/r', repoRoot: g.work, remote: 'origin', gh: gServer.gh, git: gitIn(g.work),
      now: () => gClock, sleep: () => {}, random: () => 'unc002', pollMs: 1, deadline: gClock + 3_600_000,
    };
    const lateRed = runGate(gEnv, { gate: { ...GATE, bisect_spend_cap_usd: 0 }, label: 'test', dryRun: false, ignoreCadence: true });
    expect(lateRed.action, lateRed.lines.join('\n')).toBe('held');
    expect(lateRed.sha).toBe(gOld);
    expect(gServer.dispatches).toHaveLength(0);
    expect(activeHold(records(g), () => true)?.sha).toBe(gOld);
  });

  // Value: protects=clock skew (120s margin), minimum indexing delay, API search error vs complete empty negative result, and uncertain dispatch error
  // reconciliation: a skewed run 90s before created_at is found; a PENDING without dispatched_at never dispatches before MIN_INDEXING_DELAY_MS or on
  // any API/pagination error, and dispatches the pre-persisted nonce once only on a complete negative result; fails_when=clock skew hides a run,
  // an API error is treated as zero matches, or dispatch happens before the indexing delay elapses
  test('clock skew (120s margin), minimum indexing delay, API search error vs complete negative result, and uncertain dispatch error', () => {
    // 1. Clock skew: GitHub timestamps the run 90s earlier than local created_at (within CLOCK_SKEW_MARGIN_MS = 120s).
    const f = fixture();
    const head = f.c[4]!;
    const t0 = Date.parse('2026-12-12T12:00:00.000Z');
    const rec = seedPending(f, head, { created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() });
    const skewedAt = new Date(t0 - 90_000).toISOString();
    const skewRuns: Run[] = [{
      id: 7001, status: 'completed', conclusion: 'success', head_sha: head, event: 'workflow_dispatch',
      display_title: 'E2E Evals [eval-bg ' + rec.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/7001',
      run_attempt: 1, created_at: skewedAt,
    }];
    const skewArtifacts = new Map<number, Record<string, Record<string, string>>>([[7001, green().artifacts]]);
    const skewServer = paginatedGh({ runs: skewRuns, artifacts: skewArtifacts });
    const skewClock = t0 + MIN_INDEXING_DELAY_MS + 5_000;
    const skewEnv: GateEnv = {
      repo: 'o/r', repoRoot: f.work, remote: 'origin', gh: skewServer.gh, git: gitIn(f.work),
      now: () => skewClock, sleep: () => {}, random: () => 'skw001', pollMs: 1, deadline: skewClock + 3_600_000,
    };
    const skewOut = runGate(skewEnv, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(skewOut.action, skewOut.lines.join('\n')).toBe('gated');
    expect(skewServer.dispatches).toHaveLength(0);
    expect(skewServer.queries[0]!.created).toBe('>=' + new Date(t0 - CLOCK_SKEW_MARGIN_MS).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    expect(records(f)[0]).toMatchObject({ sha: head, verdict: 'GREEN', run: { id: 7001 } });

    // 2. Minimum indexing delay + API search error (page 1 error & page 2 partial error) vs complete negative result.
    const g = fixture();
    const gHead = g.c[4]!;
    const gRec = seedPending(g, gHead, { created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() });
    let gClock = t0 + 10_000; // Only 10s after created_at (< MIN_INDEXING_DELAY_MS = 60s).
    const gRuns: Run[] = Array.from({ length: 110 }, (_, i) => ({
      id: 8000 + i, status: 'completed', conclusion: 'success', head_sha: gHead, event: 'workflow_dispatch',
      display_title: 'E2E Evals [eval-bg pr.screen-noise-' + i + ']', created_at: new Date(t0 + 1000).toISOString(),
    }));
    let failOnPage: number | null = null;
    const gServer = paginatedGh({
      runs: gRuns,
      failPage: (p) => (failOnPage === p ? 'HTTP 502 Bad Gateway' : null),
      onDispatch: (inputs) => ({
        run: {
          id: 8999, status: 'completed', conclusion: 'success', head_sha: gHead, event: 'workflow_dispatch',
          display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/8999',
          run_attempt: 1, created_at: new Date(gClock).toISOString(),
        },
        artifacts: green().artifacts,
      }),
    });
    const gEnv = (deadline: number): GateEnv => ({
      repo: 'o/r', repoRoot: g.work, remote: 'origin', gh: gServer.gh, git: gitIn(g.work),
      now: () => gClock, sleep: ms => { gClock += ms; }, random: () => 'err001', pollMs: 1, deadline,
    });

    // 2a. Before MIN_INDEXING_DELAY_MS with deadline < indexingReadyAt: refuses to dispatch.
    const tooEarly = runGate(gEnv(t0 + 20_000), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(tooEarly.action).toBe('failed');
    expect(tooEarly.lines.at(-1)).toContain('minimum indexing delay');
    expect(gServer.dispatches).toHaveLength(0);

    // 2a-ii. Before MIN_INDEXING_DELAY_MS with enough budget: waits through the delay and adopts a run that indexes during it (0 dispatches).
    const delayedFixture = fixture();
    const delayedHead = delayedFixture.c[4]!;
    const delayedRec = seedPending(delayedFixture, delayedHead, { created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() });
    let delayedClock = t0 + 10_000;
    const delayedRuns: Run[] = [];
    const delayedArtifacts = new Map<number, Record<string, Record<string, string>>>([[8500, green().artifacts]]);
    const delayedServer = paginatedGh({ runs: delayedRuns, artifacts: delayedArtifacts });
    const delayedEnv: GateEnv = {
      repo: 'o/r', repoRoot: delayedFixture.work, remote: 'origin', gh: delayedServer.gh, git: gitIn(delayedFixture.work),
      now: () => delayedClock,
      sleep: ms => {
        delayedClock += ms;
        if (delayedClock >= t0 + 35_000 && delayedRuns.length === 0) {
          delayedRuns.push({
            id: 8500, status: 'completed', conclusion: 'success', head_sha: delayedHead, event: 'workflow_dispatch',
            display_title: 'E2E Evals [eval-bg ' + delayedRec.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/8500',
            run_attempt: 1, created_at: new Date(t0 + 35_000).toISOString(),
          });
        }
      },
      random: () => 'dly001', pollMs: 1, deadline: t0 + 300_000,
    };
    const delayedOut = runGate(delayedEnv, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(delayedOut.action, delayedOut.lines.join('\n')).toBe('gated');
    expect(delayedClock).toBeGreaterThanOrEqual(t0 + MIN_INDEXING_DELAY_MS);
    expect(delayedServer.dispatches).toHaveLength(0);
    expect(records(delayedFixture)[0]).toMatchObject({ sha: delayedHead, verdict: 'GREEN', run: { id: 8500 } });

    // Advance past MIN_INDEXING_DELAY_MS.
    gClock = t0 + MIN_INDEXING_DELAY_MS + 5_000;

    // 2b. Page 1 API error -> does NOT treat as absent, 0 dispatches.
    failOnPage = 1;
    expect(findRunByNonce(gEnv(gClock + 60_000), GATE.gate_workflow, gRec.nonce, t0)).toMatchObject({ status: 'error' });
    const errPage1 = runGate(gEnv(gClock + 60_000), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(errPage1.action).toBe('failed');
    expect(gServer.dispatches).toHaveLength(0);

    // 2c. Page 1 succeeds (100 runs), page 2 returns HTTP 502 -> partial listing is an error, 0 dispatches.
    failOnPage = 2;
    expect(findRunByNonce(gEnv(gClock + 60_000), GATE.gate_workflow, gRec.nonce, t0)).toMatchObject({ status: 'error' });
    const errPage2 = runGate(gEnv(gClock + 60_000), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(errPage2.action).toBe('failed');
    expect(gServer.dispatches).toHaveLength(0);

    // 2d. All pages succeed (110 unrelated runs, 0 matches) -> complete negative -> dispatches SAME pre-persisted nonce once!
    failOnPage = null;
    expect(findRunByNonce(gEnv(gClock + 60_000), GATE.gate_workflow, gRec.nonce, t0)).toEqual({ status: 'absent' });
    const recovered = runGate(gEnv(gClock + 3_600_000), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(recovered.action, recovered.lines.join('\n')).toBe('gated');
    expect(gServer.dispatches).toHaveLength(1);
    expect(gServer.dispatches[0]!.inputs.nonce).toBe(gRec.nonce);
    expect(records(g)[0]).toMatchObject({ sha: gHead, verdict: 'GREEN', attempts: 2, run: { id: 8999 }, nonce: gRec.nonce });

    // 3. Uncertain gh workflow run error (502 after GitHub actually accepted): kept PENDING without dispatched_at; next run adopts with 0 duplicates.
    const h = fixture();
    const hHead = h.c[4]!;
    let hClock = t0;
    const hRuns: Run[] = [];
    const hServer = paginatedGh({
      runs: hRuns,
      onDispatch: (inputs) => ({
        fail: 'HTTP 502 Bad Gateway',
        run: {
          id: 9001, status: 'completed', conclusion: 'success', head_sha: hHead, event: 'workflow_dispatch',
          display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/9001',
          run_attempt: 1, created_at: new Date(hClock).toISOString(),
        },
        artifacts: green().artifacts,
      }),
    });
    const hEnv = (): GateEnv => ({
      repo: 'o/r', repoRoot: h.work, remote: 'origin', gh: hServer.gh, git: gitIn(h.work),
      now: () => hClock, sleep: ms => { hClock += ms; }, random: () => 'unc502', pollMs: 1, deadline: hClock + 3_600_000,
    });
    const hFirst = runGate(hEnv(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(hFirst.action).toBe('failed');
    expect(hServer.dispatches).toHaveLength(1);
    expect(records(h)[0]).toMatchObject({ sha: hHead, verdict: 'PENDING', dispatched_at: null, run: null });
    hClock += MIN_INDEXING_DELAY_MS + 5_000;
    const hSecond = runGate(hEnv(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(hSecond.action, hSecond.lines.join('\n')).toBe('gated');
    expect(hServer.dispatches).toHaveLength(1);
    expect(records(h)[0]).toMatchObject({ sha: hHead, verdict: 'GREEN', run: { id: 9001 } });
  }, 30_000);

  // Value: protects=truncated workflow_runs listings (GitHub's 1,000-result filtered cap or early empty page with total_count > fetched),
  // persistent dispatch failure capping at MAX_RELEASE_ATTEMPTS, and anchored bisect round searches; fails_when=a truncated listing reads
  // as authoritative absent and launches a duplicate $37 gate, a permanent HTTP 422 dispatch loops forever, or bisect polls unanchored
  test('truncated 1,000-result listing fails closed, persistent 422 dispatch caps at MAX_RELEASE_ATTEMPTS, and bisect anchors its run search', () => {
    const t0 = Date.parse('2026-12-12T12:00:00.000Z');

    // 1. Truncated listing: 10 full pages of 100 unrelated runs with total_count=1500, and early empty page while total_count > fetched.
    const f = fixture();
    const head = f.c[4]!;
    const rec = seedPending(f, head, { created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() });
    const dispatches: string[] = [];
    const makePagedGh = (mode: 'cap' | 'early-empty' | 'exact-1000' | 'under-cap-950' | 'exact-200' | 'stalled' | 'shifted-dup' | 'stale-low-total'): GateEnv['gh'] => (args) => {
      if (args[0] === 'workflow' && args[1] === 'run') { dispatches.push(args.join(' ')); return { status: 0, stdout: '', stderr: '' }; }
      if (args[0] === 'api' && args.some(a => a.includes('/actions/workflows/'))) {
        const page = Number(args.find(a => a.startsWith('page='))?.slice('page='.length) ?? '1');
        const makePage = (p: number, count = RUNS_PER_PAGE) => Array.from({ length: count }, (_, i) => ({
          id: p * 1000 + i, status: 'completed', conclusion: 'success', head_sha: head, event: 'workflow_dispatch',
          display_title: 'E2E Evals [eval-bg noise-' + p + '-' + i + ']', created_at: new Date(t0 + 1000).toISOString(),
        }));
        if (mode === 'early-empty') {
          return { status: 0, stdout: JSON.stringify({ total_count: 1500, workflow_runs: page === 1 ? makePage(1) : [] }), stderr: '' };
        }
        if (mode === 'stalled') {
          // Repeated page 1 on page 2 with total_count=200 must fail closed (never count duplicate rows as 200).
          return { status: 0, stdout: JSON.stringify({ total_count: 200, workflow_runs: makePage(1) }), stderr: '' };
        }
        if (mode === 'shifted-dup') {
          // Page 1 returns ids 1000..1099 (total_count=150); page 2 repeats id 1099 plus 50 new ids (total_count=151).
          if (page === 1) return { status: 0, stdout: JSON.stringify({ total_count: 150, workflow_runs: makePage(1) }), stderr: '' };
          const dup = makePage(1, 1)[0]!;
          return { status: 0, stdout: JSON.stringify({ total_count: 151, workflow_runs: [dup, ...makePage(2, 50)] }), stderr: '' };
        }
        if (mode === 'stale-low-total') {
          // Page 1 reports stale total_count=100 on a full page, but target run sits on page 2.
          if (page === 1) return { status: 0, stdout: JSON.stringify({ total_count: 100, workflow_runs: makePage(1) }), stderr: '' };
          return {
            status: 0,
            stdout: JSON.stringify({
              total_count: 101,
              workflow_runs: [{
                id: 99999, status: 'completed', conclusion: 'success', head_sha: head, event: 'workflow_dispatch',
                display_title: 'E2E Evals [eval-bg ' + rec.nonce + ']', created_at: new Date(t0 + 1000).toISOString(),
              }],
            }),
            stderr: '',
          };
        }
        if (mode === 'under-cap-950') {
          const runs = page <= 9 ? makePage(page) : page === 10 ? makePage(10, 50) : [];
          return { status: 0, stdout: JSON.stringify({ total_count: 950, workflow_runs: runs }), stderr: '' };
        }
        if (mode === 'exact-200') {
          const runs = page <= 2 ? makePage(page) : [];
          return { status: 0, stdout: JSON.stringify({ total_count: 200, workflow_runs: runs }), stderr: '' };
        }
        const total = mode === 'cap' ? 1500 : MAX_RUN_PAGES * RUNS_PER_PAGE;
        const runs = page <= MAX_RUN_PAGES ? makePage(page) : [];
        return { status: 0, stdout: JSON.stringify({ total_count: total, workflow_runs: runs }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected gh call: ' + args.join(' ') };
    };
    const tClock = t0 + MIN_INDEXING_DELAY_MS + 5_000;
    const mkEnv = (gh: GateEnv['gh']): GateEnv => ({
      repo: 'o/r', repoRoot: f.work, remote: 'origin', gh, git: gitIn(f.work),
      now: () => tClock, sleep: () => {}, random: () => 'trc001', pollMs: 1, deadline: tClock + 60_000,
    });
    expect(findRunByNonce(mkEnv(makePagedGh('cap')), GATE.gate_workflow, rec.nonce, t0)).toMatchObject({ status: 'error' });
    expect(findRunByNonce(mkEnv(makePagedGh('exact-1000')), GATE.gate_workflow, rec.nonce, t0)).toMatchObject({ status: 'error' });
    expect(findRunByNonce(mkEnv(makePagedGh('early-empty')), GATE.gate_workflow, rec.nonce, t0)).toMatchObject({ status: 'error' });
    expect(findRunByNonce(mkEnv(makePagedGh('stalled')), GATE.gate_workflow, rec.nonce, t0)).toMatchObject({ status: 'error' });
    expect(findRunByNonce(mkEnv(makePagedGh('shifted-dup')), GATE.gate_workflow, rec.nonce, t0)).toMatchObject({ status: 'error' });
    expect(findRunByNonce(mkEnv(makePagedGh('stale-low-total')), GATE.gate_workflow, rec.nonce, t0)).toMatchObject({ status: 'found', run: { id: 99999 } });
    expect(findRunByNonce(mkEnv(makePagedGh('under-cap-950')), GATE.gate_workflow, rec.nonce, t0)).toEqual({ status: 'absent' });
    expect(findRunByNonce(mkEnv(makePagedGh('exact-200')), GATE.gate_workflow, rec.nonce, t0)).toEqual({ status: 'absent' });
    const blockedCap = runGate(mkEnv(makePagedGh('cap')), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(blockedCap.action).toBe('failed');
    const blockedStalled = runGate(mkEnv(makePagedGh('stalled')), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(blockedStalled.action).toBe('failed');
    const blockedShifted = runGate(mkEnv(makePagedGh('shifted-dup')), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(blockedShifted.action).toBe('failed');
    expect(dispatches).toHaveLength(0);

    // 2. Persistent dispatch failure (HTTP 422 on every call) stops after MAX_RELEASE_ATTEMPTS and asks operator to diagnose.
    const g = fixture();
    const gHead = g.c[4]!;
    let gClock = t0;
    const gServer = paginatedGh({
      runs: [],
      onDispatch: () => ({ fail: 'HTTP 422 Unprocessable Entity' }),
    });
    const gEnv = (): GateEnv => ({
      repo: 'o/r', repoRoot: g.work, remote: 'origin', gh: gServer.gh, git: gitIn(g.work),
      now: () => gClock, sleep: ms => { gClock += ms; }, random: () => 'err422', pollMs: 1, deadline: gClock + 60_000,
    });
    // Attempt 1: dispatches once, fails 422 -> stays PENDING (attempts: 1).
    const r1 = runGate(gEnv(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(r1.action).toBe('failed');
    expect(gServer.dispatches).toHaveLength(1);
    expect(records(g)[0]).toMatchObject({ sha: gHead, verdict: 'PENDING', attempts: 1, dispatched_at: null });
    // Attempt 2 (after MIN_INDEXING_DELAY_MS): reconciles absent, bumps attempts to 2, dispatches once, fails 422 -> stays PENDING (attempts: 2).
    gClock += MIN_INDEXING_DELAY_MS + 5_000;
    const r2 = runGate(gEnv(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(r2.action).toBe('failed');
    expect(gServer.dispatches).toHaveLength(2);
    expect(records(g)[0]).toMatchObject({ sha: gHead, verdict: 'PENDING', attempts: MAX_RELEASE_ATTEMPTS, dispatched_at: null });
    // Attempt 3 (after MIN_INDEXING_DELAY_MS): reconciles absent, sees attempts >= MAX_RELEASE_ATTEMPTS -> records INCOMPLETE, 0 new dispatches.
    gClock += MIN_INDEXING_DELAY_MS + 5_000;
    const r3 = runGate(gEnv(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(r3.action).toBe('failed');
    expect(gServer.dispatches).toHaveLength(MAX_RELEASE_ATTEMPTS);
    expect(r3.lines.at(-1)).toContain('diagnose');
    expect(records(g)[0]).toMatchObject({ sha: gHead, verdict: 'INCOMPLETE', attempts: MAX_RELEASE_ATTEMPTS });
    // Attempt 4: skips with 'diagnose' and 0 new dispatches.
    gClock += MIN_INDEXING_DELAY_MS + 5_000;
    const r4 = runGate(gEnv(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(r4.action).toBe('skipped');
    expect(gServer.dispatches).toHaveLength(MAX_RELEASE_ATTEMPTS);
    expect(r4.lines[0]).toContain('diagnose');

    // 3. Bisect round follow() passes created=>= anchor (round.created_at minus CLOCK_SKEW_MARGIN_MS), strictly distinct from recordAnchorMs.
    const h = fixture();
    const hHead = h.c[4]!;
    const gateT = t0 + 60_000;
    const bisectT = gateT + 3 * 3_600_000;
    let hClock = gateT;
    const hRuns: Run[] = [];
    const hArtifacts = new Map<number, Record<string, Record<string, string>>>();
    const hServer = paginatedGh({
      runs: hRuns,
      artifacts: hArtifacts,
      onDispatch: (inputs) => {
        if (inputs.cases) {
          const prefixSha = (inputs.prefix_shas ?? '').split(',')[0]!;
          const runId = 9500 + hServer.dispatches.length;
          return {
            run: {
              id: runId, status: 'completed', conclusion: 'success', head_sha: hHead, event: 'workflow_dispatch',
              display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/' + runId,
              run_attempt: 1, created_at: new Date(hClock).toISOString(),
            },
            artifacts: {
              ['gstack-train-record-bisect-' + prefixSha.slice(0, 12)]: {
                'bisect-prefix.json': JSON.stringify({
                  kind: 'train-bisect-prefix', nonce: inputs.nonce, prefix_sha: prefixSha, checked_out_sha: prefixSha,
                  panels: [{ case: 'case-a', status: 'PASS', red_class: null, cost_usd: 1.5 }],
                }),
              },
            },
          };
        }
        // Advance clock by 3 hours once the RED gate completes so the bisect round gets a distinct created_at.
        hClock = bisectT;
        return {
          run: {
            id: 9400, status: 'completed', conclusion: 'failure', head_sha: hHead, event: 'workflow_dispatch',
            display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/9400',
            run_attempt: 1, created_at: new Date(gateT).toISOString(),
          },
          artifacts: report('RED', ['case-a  rule  FAIL  VERDICT']),
        };
      },
    });
    const hEnv: GateEnv = {
      repo: 'o/r', repoRoot: h.work, remote: 'origin', gh: hServer.gh, git: gitIn(h.work),
      now: () => hClock, sleep: () => {}, random: () => 'bis001', pollMs: 1, deadline: bisectT + 3_600_000,
    };
    const hRes = runGate(hEnv, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(hRes.action, hRes.lines.join('\n')).toBe('held');
    const gateCreated = '>=' + new Date(gateT - CLOCK_SKEW_MARGIN_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const bisectCreated = '>=' + new Date(bisectT - CLOCK_SKEW_MARGIN_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
    expect(bisectCreated).not.toBe(gateCreated);
    expect(hServer.queries.some(q => q.created === gateCreated)).toBe(true);
    expect(hServer.queries.some(q => q.created === bisectCreated)).toBe(true);

    // 4. Concurrent CLI invocations racing to claim the same retry (or initial pending note): CAS rejects the second writer with 0 dispatches.
    const rc = fixture();
    const rcHead = rc.c[4]!;
    const rcPending = seedPending(rc, rcHead, { created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() });
    const workB = path.join(rc.root, 'work-b');
    expect(gitIn(rc.root)(['clone', '-q', rc.origin, workB]).ok).toBe(true);
    let raced = false;
    const rcDispatches: string[] = [];
    const raceGh: GateEnv['gh'] = (args) => {
      if (args[0] === 'workflow' && args[1] === 'run') {
        rcDispatches.push(args.join(' '));
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'api' && args.some(a => a.includes('/actions/workflows/'))) {
        if (!raced) {
          // Simulate writer A winning the retry claim on origin while writer B is reconciling.
          raced = true;
          const won: ReleaseRecord = { ...rcPending, attempts: 2, updated_at: new Date(t0 + MIN_INDEXING_DELAY_MS + 1000).toISOString(), detail: 'claimed by writer A' };
          expect(persist(rc.work, [won]).pushed).toBe(true);
        }
        return { status: 0, stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected gh call: ' + args.join(' ') };
    };
    const rcClock = t0 + MIN_INDEXING_DELAY_MS + 5_000;
    const raceEnv: GateEnv = {
      repo: 'o/r', repoRoot: workB, remote: 'origin', gh: raceGh, git: gitIn(workB),
      now: () => rcClock, sleep: () => {}, random: () => 'cas001', pollMs: 1, deadline: rcClock + 60_000,
    };
    const raceOut = runGate(raceEnv, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(raceOut.action, raceOut.lines.join('\n')).toBe('failed');
    expect(raceOut.lines.at(-1)).toContain('already claimed this retry');
    expect(rcDispatches).toHaveLength(0);
    // Origin still preserves writer A's record without clobbering it.
    expect(records(rc)[0]).toMatchObject({ sha: rcHead, attempts: 2, detail: 'claimed by writer A' });
    expect(gitIn(workB)(['for-each-ref', 'refs/notes/gstack-claim*']).out).toBe('');
  }, 30_000);

  // Value: protects=failed exclusive claim never leaks unpushed attempts onto local NOTES_REF or drops unrelated unpushed local notes,
  // and a delayed follower saving a stale PENDING snapshot never overwrites a completed RED verdict on origin; fails_when=a failed retry
  // claim burns attempt 2 locally, drops unrelated local notes, leaks temp refs, or erases an active RED release hold
  test('failed exclusive claim preserves local notes without burning attempt 2, and stale PENDING never overwrites RED', () => {
    const t0 = Date.parse('2026-12-12T12:00:00.000Z');

    // 1. Failed retry claim: leaves local NOTES_REF untouched (keeps attempts: 1 + unrelated unpushed local note), leaks 0 temp refs, and retries cleanly once origin recovers.
    const f = fixture();
    const head = f.c[4]!;
    const rec = seedPending(f, head, { created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() });
    const localOnly: ReleaseRecord = {
      ...rec, sha: f.c[2]!, tree: gitIn(f.work)(['rev-parse', f.c[2]! + '^{tree}']).out,
      nonce: 'local-only-unpushed', verdict: 'GREEN', detail: 'local only',
    };
    expect(persist(f.work, [localOnly], { push: false }).pushed).toBe(false);
    const hook = rejectNotesHook(f.origin);
    let clock = t0 + MIN_INDEXING_DELAY_MS + 5_000;
    const runs: Run[] = [];
    const server = paginatedGh({
      runs,
      onDispatch: (inputs) => ({
        run: {
          id: 9701, status: 'completed', conclusion: 'success', head_sha: head, event: 'workflow_dispatch',
          display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/9701',
          run_attempt: 1, created_at: new Date(clock).toISOString(),
        },
        artifacts: green().artifacts,
      }),
    });
    const mkEnv = (): GateEnv => ({
      repo: 'o/r', repoRoot: f.work, remote: 'origin', gh: server.gh, git: gitIn(f.work),
      now: () => clock, sleep: ms => { clock += ms; }, random: () => 'prv001', pollMs: 1, deadline: clock + 3_600_000,
    });
    const failedClaim = runGate(mkEnv(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(failedClaim.action).toBe('failed');
    expect(server.dispatches).toHaveLength(0);
    expect(gitIn(f.work)(['for-each-ref', 'refs/notes/gstack-claim*']).out).toBe('');
    // Local NOTES_REF still has attempts: 1 (not leaked 2) and still holds localOnly!
    const localAfterFail = releaseRecords(gitIn(f.work), repoIdentity(f.work).key);
    expect(localAfterFail.ok).toBe(true);
    if (localAfterFail.ok) {
      expect(localAfterFail.records.find(r => r.sha === head)).toMatchObject({ verdict: 'PENDING', attempts: 1 });
      expect(localAfterFail.records.find(r => r.sha === f.c[2]!)).toMatchObject({ nonce: 'local-only-unpushed', verdict: 'GREEN' });
    }
    // Once origin recovers, retry attempt 2 actually dispatches and finishes GREEN, keeping localOnly intact on local NOTES_REF.
    fs.rmSync(hook);
    const recovered = runGate(mkEnv(), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(recovered.action, recovered.lines.join('\n')).toBe('gated');
    expect(server.dispatches).toHaveLength(1);
    // Check local NOTES_REF before records(f) force-fetches origin over NOTES_REF: both the claimed GREEN record and localOnly remain.
    const localAfterWin = releaseRecords(gitIn(f.work), repoIdentity(f.work).key);
    expect(localAfterWin.ok).toBe(true);
    if (localAfterWin.ok) {
      expect(localAfterWin.records.find(r => r.sha === head)).toMatchObject({ verdict: 'GREEN', attempts: 2, run: { id: 9701 } });
      expect(localAfterWin.records.find(r => r.sha === f.c[2]!)).toMatchObject({ nonce: 'local-only-unpushed', verdict: 'GREEN' });
    }
    expect(records(f).find(r => r.sha === head)).toMatchObject({ verdict: 'GREEN', attempts: 2, run: { id: 9701 } });
    expect(gitIn(f.work)(['for-each-ref', 'refs/notes/gstack-claim*']).out).toBe('');

    // 2. Stale PENDING follower hitting deadline after another follower recorded RED on origin must NOT overwrite RED or drop the hold.
    const g = fixture();
    const gHead = g.c[4]!;
    const gPending = seedPending(g, gHead, {
      dispatched_at: new Date(t0).toISOString(),
      run: { id: 9800, url: 'https://github.com/o/r/actions/runs/9800' },
      created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString(),
    });
    const workB = path.join(g.root, 'work-b');
    expect(gitIn(g.root)(['clone', '-q', g.origin, workB]).ok).toBe(true);
    let wroteRed = false;
    const staleGh: GateEnv['gh'] = (args) => {
      if (args[0] === 'api' && args[1]?.includes('/actions/runs/9800')) {
        if (!wroteRed) {
          wroteRed = true;
          const redRec: ReleaseRecord = {
            ...gPending, verdict: 'RED', red_cases: ['case-a'], detail: '1 red case',
            updated_at: new Date(t0 + 60_000).toISOString(),
          };
          expect(persist(g.work, [redRec]).pushed).toBe(true);
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            id: 9800, status: 'in_progress', conclusion: null, head_sha: gHead, event: 'workflow_dispatch',
            display_title: 'E2E Evals [eval-bg ' + gPending.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/9800',
            run_attempt: 1, created_at: new Date(t0).toISOString(),
          }),
          stderr: '',
        };
      }
      return { status: 1, stdout: '', stderr: 'unexpected gh call: ' + args.join(' ') };
    };
    const gClock = t0 + 120_000;
    const staleEnv: GateEnv = {
      repo: 'o/r', repoRoot: workB, remote: 'origin', gh: staleGh, git: gitIn(workB),
      now: () => gClock, sleep: () => {}, random: () => 'stl001', pollMs: 1, deadline: 0,
    };
    const staleOut = runGate(staleEnv, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(staleOut.action).toBe('failed');
    expect(records(g).find(r => r.sha === gHead)).toMatchObject({ verdict: 'RED', red_cases: ['case-a'] });
    expect(activeHold(records(g), () => true)?.sha).toBe(gHead);
    expect(gitIn(workB)(['for-each-ref', 'refs/notes/gstack-claim*']).out).toBe('');
  }, 30_000);
});

describe('release gate: red, bisect and the hold', () => {
  // Value: protects=a red gate records RED (the hold release-cut reads), bisects only its red verdict cases on release-gate/<id> with prefixes between
  // stable and the red head, narrows round by round to the first red commit after a green one, deletes the bisect branch, and prints first_bad; a later
  // green gate on a newer commit lifts the hold; fails_when=a red gate moves or leaves stable releasable, the bisect blames the wrong commit, tests the
  // known-red head again, leaks its branch, or a green gate on an older commit lifts the hold; why_new=new module; seam=fake gh; no_claim=a live bisect
  test('red: RED record, a bisect that names first_bad, the branch cleaned up, and the hold until a later green', () => {
    const f = fixture();
    const order = [f.base, ...f.c];
    const fake = fakeGh((inputs) => {
      if (!inputs.prefix_shas) return { conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT', 'case-z  rule  FAIL  INFRA']) };
      const files: Record<string, Record<string, string>> = {};
      for (const sha of inputs.prefix_shas.split(',')) {
        const red = order.indexOf(sha) >= 3;
        files['gstack-release-record-bisect-' + sha.slice(0, 12)] = { 'bisect-prefix.json': JSON.stringify({ schema: 1, kind: 'train-bisect-prefix', nonce: inputs.nonce, prefix_sha: sha, checked_out_sha: sha,
          panels: [{ case: 'case-a', kind: 'rule', status: red ? 'FAIL' : 'PASS', red_class: red ? 'VERDICT' : null, cost_usd: 1.25 }] }) };
      }
      return { conclusion: 'success', artifacts: files };
    });
    const out = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(out.action, out.lines.join('\n')).toBe('held');
    expect(out.lines).toContain('RELEASE: red sha=' + f.c[4] + ' first_bad=' + f.c[2] + ' run=1000');
    expect(fake.dispatches).toHaveLength(2);
    const bisect = fake.dispatches[1]!;
    expect(bisect.ref).toMatch(/^release-gate\/abc123-[0-9a-f]{12}$/);
    expect(bisect.inputs).toMatchObject({ cases: 'case-a', prefix_shas: f.c.slice(0, 4).join(','), expected_sha: f.c[4] });
    expect(bisect.inputs.nonce).toMatch(/^gate\.bisect-/);
    expect(git(f.seed, 'ls-remote', 'origin', 'refs/heads/release-gate/*')).toBe('');
    const recs = records(f);
    expect(recs[0]).toMatchObject({ verdict: 'RED', red_cases: ['case-a'], bisect: { state: 'found', first_bad: f.c[2], good: f.c[1], bad: f.c[2], spent_usd: 5 } });
    expect(git(f.seed, 'ls-remote', 'origin', 'refs/heads/stable').split('\t')[0]).toBe(f.base);
    const isAncestor = (a: string, b: string) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: f.work, timeout: 30_000 }).status === 0;
    expect(activeHold(recs, isAncestor)?.sha).toBe(f.c[4]);
    const status = gateStatus(envFor(f, fake.gh), { gate: GATE, label: 'test' });
    expect(status.action).toBe('held');
    expect(status.lines.find(l => l.startsWith('HOLD:'))).toContain('red on ' + f.c[4]);
    const older: ReleaseRecord = { ...recs[0]!, sha: f.c[1]!, verdict: 'GREEN', bisect: null };
    expect(activeHold([...recs, older], isAncestor)?.sha).toBe(f.c[4]);
    const later: ReleaseRecord = { ...recs[0]!, sha: f.commit('fix'), verdict: 'GREEN', bisect: null };
    git(f.work, 'fetch', '-q', 'origin');
    expect(activeHold([later, ...recs], isAncestor)).toBeNull();
  });

  // Value: protects=the bisect spends within its cap: a 0 cap records no bisect and first_bad unknown, a small cap tests only the prefixes it covers
  // and stops capped, and bisect --spend-cap resumes a capped one; fails_when=a bisect dispatches past its cap or a capped bisect cannot be resumed;
  // why_new=new module; seam=fake gh; no_claim=real case prices
  test('bisect spend: a zero cap skips it, a small cap stops capped, and bisect --spend-cap resumes', () => {
    const f = fixture();
    const fake = fakeGh((inputs) => (inputs.prefix_shas ? { conclusion: 'success', artifacts: {} } : { conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT', 'case-b  judge  FAIL']) }));
    const none = runGate(envFor(f, fake.gh), { gate: { ...GATE, bisect_spend_cap_usd: 0 }, label: 'test', dryRun: false, ignoreCadence: true });
    expect(none.lines).toContain('RELEASE: red sha=' + f.c[4] + ' first_bad=unknown run=1000');
    expect(none.lines.some(l => l.includes('bisect unknown: bisect_spend_cap_usd is 0'))).toBe(true);
    expect(fake.dispatches).toHaveLength(1);

    const g = fixture();
    const fake2 = fakeGh((inputs) => (inputs.prefix_shas ? { conclusion: 'success', artifacts: {} } : { conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT', 'case-b  judge  FAIL']) }));
    const capped = runGate(envFor(g, fake2.gh), { gate: { ...GATE, bisect_spend_cap_usd: 2 }, label: 'test', dryRun: false, ignoreCadence: true });
    expect(capped.lines.some(l => l.includes('bisect capped: the next round needs $6.00 a prefix'))).toBe(true);
    expect(fake2.dispatches).toHaveLength(1);
    const plan = bisectGate(envFor(g, fake2.gh), { gate: GATE, label: 'test', spendCap: 30, dryRun: true });
    expect(plan.lines.some(l => l.startsWith('RELEASE: bisect round 1: 2 case(s) on 4 of 4 commit(s)'))).toBe(true);
    expect(fake2.dispatches).toHaveLength(1);
  });
});

describe('release gate: the bisect cap with unknown costs', () => {
  // Value: protects=a bisect whose prefix records report cost_usd null (what crew/scripts/train-gate.ts writes today) books
  // RELEASE_TRIAL_RESERVATION_USD per case and prefix, so a later round sees the spend and the bisect stops capped within its cap; fails_when=null
  // costs count as $0 and every round reserves the whole cap again (about 4x the cap over MAX_BISECT_ROUNDS); why_new=review finding (targeted
  // money, l1 fix-check); seam=fake gh; no_claim=real case prices
  test('null prefix costs are charged at the reservation, and the bisect ends capped within its cap', () => {
    const f = fixture();
    const order = [f.base, ...f.c, ...[6, 7, 8, 9, 10, 11, 12].map(i => f.commit('c' + i))];
    const fake = fakeGh((inputs) => {
      if (!inputs.prefix_shas) return { conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT']) };
      const files: Record<string, Record<string, string>> = {};
      for (const sha of inputs.prefix_shas.split(',')) {
        const red = order.indexOf(sha) >= 7;
        files['gstack-release-record-bisect-' + sha.slice(0, 12)] = { 'bisect-prefix.json': JSON.stringify({ schema: 1, kind: 'train-bisect-prefix', nonce: inputs.nonce, prefix_sha: sha, checked_out_sha: sha,
          panels: [{ case: 'case-a', kind: 'rule', status: red ? 'FAIL' : 'PASS', red_class: red ? 'VERDICT' : null, cost_usd: null }] }) };
      }
      return { conclusion: 'success', artifacts: files };
    });
    const out = runGate(envFor(f, fake.gh), { gate: { ...GATE, bisect_spend_cap_usd: 4 }, label: 'test', dryRun: false, ignoreCadence: true });
    expect(out.action, out.lines.join('\n')).toBe('held');
    const bisect = records(f)[0]!.bisect!;
    expect(bisect).toMatchObject({ state: 'capped', spent_usd: 1.5 });
    expect(bisect.spent_usd).toBeLessThanOrEqual(4);
    expect(fake.dispatches).toHaveLength(2);
    expect(fake.dispatches[1]!.inputs.prefix_shas!.split(',')).toHaveLength(1);
  });
  // Value: protects=a red prefix runs its case twice (one trial plus its one rule-16 rerun in crew/scripts/train-gate.ts runBisectPrefix),
  // so each prefix reserves both trials and books the trials it ran, and the bisect ends capped at or under its dollar cap;
  // fails_when=a round reserves one trial a prefix, dispatches more prefixes than the cap pays for once they rerun, and books
  // half of what ran; why_new=GSTA-36 condition before adoption (l1 fix-check open note); seam=fake gh; no_claim=real case prices
  test('a red case and its rule-16 rerun count against the cap: the bisect ends capped at or under bisect_spend_cap_usd', () => {
    const f = fixture();
    [6, 7, 8, 9, 10, 11, 12].forEach(i => f.commit('c' + i));
    const fake = fakeGh((inputs) => {
      if (!inputs.prefix_shas) return { conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT']) };
      const files: Record<string, Record<string, string>> = {};
      for (const sha of inputs.prefix_shas.split(',')) {
        files['gstack-release-record-bisect-' + sha.slice(0, 12)] = { 'bisect-prefix.json': JSON.stringify({ schema: 1, kind: 'train-bisect-prefix', nonce: inputs.nonce, prefix_sha: sha, checked_out_sha: sha,
          panels: [{ case: 'case-a', kind: 'rule', status: 'FAIL', red_class: 'VERDICT', cost_usd: null }] }) };
      }
      return { conclusion: 'success', artifacts: files };
    });
    const cap = 4;
    const out = runGate(envFor(f, fake.gh), { gate: { ...GATE, bisect_spend_cap_usd: cap }, label: 'test', dryRun: false, ignoreCadence: true });
    expect(out.action, out.lines.join('\n')).toBe('held');
    const bisect = records(f)[0]!.bisect!;
    const prefixesRun = fake.dispatches.slice(1).reduce((n, d) => n + d.inputs.prefix_shas!.split(',').length, 0);
    const trialsRun = prefixesRun * 2;
    expect(bisect.state).toBe('capped');
    expect(bisect.spent_usd).toBe(trialsRun * RELEASE_TRIAL_RESERVATION_USD);
    expect(trialsRun * RELEASE_TRIAL_RESERVATION_USD).toBeLessThanOrEqual(cap);
    expect(prefixesRun).toBeGreaterThan(0);
  });
  // Value: protects=a running release bisect never spends past the current policy cap: a scheduled resume takes the current policy cap, so
  // lowering bisect_spend_cap_usd (to 0 here) stops further rounds, and a one-off bisect --spend-cap applies to that invocation only and is not
  // stored as a floor; fails_when=the stored cap only rises (Math.max), so a lowered policy keeps dispatching and a one-off raise keeps
  // spending on every later scheduled run; why_new=GSTA-36 condition before adoption (targeted reader at 598467d); seam=fake gh; no_claim=real case prices
  test('lowering the cap mid-bisect stops further spend, and a one-off --spend-cap is not stored', () => {
    const f = fixture();
    [6, 7, 8, 9, 10, 11, 12].forEach(i => f.commit('c' + i));
    let roundStatus = 'in_progress';
    const fake = fakeGh((inputs) => {
      if (!inputs.prefix_shas) return { conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT']) };
      const files: Record<string, Record<string, string>> = {};
      for (const sha of inputs.prefix_shas.split(',')) {
        files['gstack-release-record-bisect-' + sha.slice(0, 12)] = { 'bisect-prefix.json': JSON.stringify({ schema: 1, kind: 'train-bisect-prefix', nonce: inputs.nonce, prefix_sha: sha, checked_out_sha: sha,
          panels: [{ case: 'case-a', kind: 'rule', status: 'PASS', red_class: null, cost_usd: null }] }) };
      }
      return { conclusion: roundStatus === 'in_progress' ? '' : 'success', status: roundStatus, artifacts: files };
    });
    const env = envFor(f, fake.gh);
    runGate({ ...env, deadline: 0 }, { gate: { ...GATE, bisect_spend_cap_usd: 7 }, label: 'test', dryRun: false, ignoreCadence: true });
    expect(fake.dispatches).toHaveLength(2);
    expect(records(f)[0]!.bisect!.state).toBe('running');
    Object.assign(fake.runs[1]!, { status: 'completed', conclusion: 'success' });
    roundStatus = 'completed';

    const lowered = bisectGate(env, { gate: { ...GATE, bisect_spend_cap_usd: 0 }, label: 'test', dryRun: false });
    const afterLower = records(f)[0]!.bisect!;
    expect(fake.dispatches, lowered.lines.join('\n')).toHaveLength(2);
    expect(afterLower.state).toBe('capped');
    expect(afterLower.spend_cap).toBe(0);

    const oneOff = bisectGate(env, { gate: { ...GATE, bisect_spend_cap_usd: 0 }, label: 'test', spendCap: 40, dryRun: false });
    expect(fake.dispatches.length, oneOff.lines.join('\n')).toBeGreaterThan(2);
    expect(records(f)[0]!.bisect!.spend_cap).toBe(0);
  });
  test('a bisect capped under a lower cap resumes once bisect runs under a raised policy cap above what it spent', () => {
    const f = fixture();
    [6, 7, 8, 9, 10, 11, 12].forEach(i => f.commit('c' + i));
    const fake = fakeGh((inputs) => {
      if (!inputs.prefix_shas) return { conclusion: 'failure', artifacts: report('RED', ['case-a  rule  FAIL  VERDICT']) };
      const files: Record<string, Record<string, string>> = {};
      for (const sha of inputs.prefix_shas.split(',')) {
        files['gstack-release-record-bisect-' + sha.slice(0, 12)] = { 'bisect-prefix.json': JSON.stringify({ schema: 1, kind: 'train-bisect-prefix', nonce: inputs.nonce, prefix_sha: sha, checked_out_sha: sha,
          panels: [{ case: 'case-a', kind: 'rule', status: 'FAIL', red_class: 'VERDICT', cost_usd: null }] }) };
      }
      return { conclusion: 'success', artifacts: files };
    });
    const env = envFor(f, fake.gh);
    runGate(env, { gate: { ...GATE, bisect_spend_cap_usd: 4 }, label: 'test', dryRun: false, ignoreCadence: true });
    expect(records(f)[0]!.bisect!).toMatchObject({ state: 'capped', spent_usd: 3 });
    expect(fake.dispatches).toHaveLength(2);
    const raised = bisectGate(env, { gate: { ...GATE, bisect_spend_cap_usd: 80 }, label: 'test', dryRun: false });
    expect(fake.dispatches.length, raised.lines.join('\n')).toBe(3);
    expect(records(f)[0]!.bisect!.spend_cap).toBe(80);
  });
});

describe('release gate: verdict, range and policy units', () => {
  test('parseReport and classifyRun: verdict reds bisect, other classes keep a red incomplete, success is green, and a contradiction is incomplete', () => {
    const r = parseReport(report('RED', ['case-a  rule  FAIL  VERDICT', 'judge one  judge  FAIL', 'case-z  rule  FAIL  INFRA'])['report-verdict-a1']['report.txt']);
    expect(r).toEqual({ verdict: 'RED', red: ['case-a', 'judge one'], other: ['case-z'], cost: 37.4 });
    expect(classifyRun({ status: 'completed', conclusion: 'failure' }, r)).toMatchObject({ verdict: 'RED', red: ['case-a', 'judge one'] });
    expect(classifyRun({ status: 'completed', conclusion: 'failure' }, { ...r, red: [] }).verdict).toBe('INCOMPLETE');
    expect(classifyRun({ status: 'completed', conclusion: 'cancelled' }, null).verdict).toBe('INCOMPLETE');
    expect(classifyRun({ status: 'completed', conclusion: 'success' }, { ...r, verdict: 'GREEN' }).verdict).toBe('GREEN');
    expect(classifyRun({ status: 'completed', conclusion: 'success' }, r).verdict).toBe('INCOMPLETE');
    expect(classifyRun({ status: 'in_progress', conclusion: null }, null).verdict).toBe('PENDING');
  });

  // Value: protects=green needs the run's success and a report that says GREEN; a missing or verdict-less report on a successful run is INCOMPLETE;
  // fails_when=a lost or truncated report-verdict artifact records GREEN (GST-1263); why_new=reader note on #3917; seam=none; no_claim=report-verdict's writer
  test('classifyRun: a successful run without a GREEN report is incomplete', () => {
    expect(classifyRun({ status: 'completed', conclusion: 'success' }, null)).toMatchObject({ verdict: 'INCOMPLETE', detail: 'the run concluded success but its report artifact is missing' });
    expect(classifyRun({ status: 'completed', conclusion: 'success' }, { verdict: 'NONE', red: [], other: [], cost: null }).verdict).toBe('INCOMPLETE');
  });

  test('planPrefixes spreads at most MAX_PREFIXES over the interior; narrow moves good and bad and refuses a non-monotone or missing result', () => {
    const shas = Array.from({ length: 20 }, (_, i) => String(i).padStart(40, '0'));
    expect(planPrefixes(shas.slice(0, 3))).toEqual(shas.slice(0, 3));
    const picked = planPrefixes(shas, 7);
    expect(picked).toHaveLength(7);
    expect(new Set(picked).size).toBe(7);
    expect(picked[0]).not.toBe(shas[0]);
    const t = (rs: string[]) => rs.map((r, i): { sha: string; results: Record<string, PrefixResult> } => ({ sha: shas[i]!, results: r === '?' ? {} : { a: r === 'R' ? 'red' : 'green' } }));
    expect(narrow({ good: 'g', bad: 'b' }, t(['G', 'G', 'R']), ['a'])).toEqual({ good: shas[1], bad: shas[2] });
    expect(narrow({ good: 'g', bad: 'b' }, t(['G', 'G']), ['a'])).toEqual({ good: shas[1], bad: 'b' });
    expect(narrow({ good: 'g', bad: 'b' }, t(['R', 'R']), ['a'])).toEqual({ good: 'g', bad: shas[0] });
    expect(narrow({ good: 'g', bad: 'b' }, t(['G', 'R', 'G']), ['a'])).toEqual({ unknown: 'a is not monotone over the tested commits (GRG)' });
    expect(narrow({ good: 'g', bad: 'b' }, t(['G', '?']), ['a'])).toHaveProperty('unknown');
  });

  // Value: protects=the release_gate key is read only with min_gstack_version at its introducing version, validates every field (cadence at least the
  // workflow schedule, a workflow file, branch names, hold-release), and --policy runs the same validation; fails_when=an older gstack reads the block
  // silently, a bad field passes, or the command-line policy skips validation; why_new=new key; seam=none; no_claim=the json adoption (a follow-up PR)
  test('policy: the release_gate key needs its min_gstack_version and every field; --policy is validated the same way', () => {
    const raw = { release_gate: GATE };
    expect(validatePolicy(raw).map(e => e.path)).toEqual(['release_gate']);
    expect(validatePolicy({ ...raw, min_gstack_version: RELEASE_GATE_KEY_VERSION })).toEqual([]);
    expect(releaseGateErrors({ ...GATE, cadence_hours: RELEASE_GATE_SCHEDULE_HOURS - 1, on_red: 'freeze', stable_ref: 'main', extra: 1 }).map(e => e.path).sort())
      .toEqual(['release_gate.cadence_hours', 'release_gate.extra', 'release_gate.on_red', 'release_gate.stable_ref']);
    expect(releaseGateErrors({ cadence_hours: 8 }).filter(e => e.message.startsWith('missing'))).toHaveLength(6);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-policy-'));
    roots.push(dir);
    const good = path.join(dir, 'good.json');
    fs.writeFileSync(good, JSON.stringify({ ...raw, min_gstack_version: RELEASE_GATE_KEY_VERSION }));
    expect(loadReleaseGate(ROOT, { policyFile: good })).toEqual({ gate: GATE, label: good });
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify(raw));
    expect((loadReleaseGate(ROOT, { policyFile: bad }) as { error: string }).error).toContain('release_gate introduced in gstack ' + RELEASE_GATE_KEY_VERSION);
  });

  test('crew/bin/gstack-release-gate: usage exits 2; an inert policy file exits 0 without touching GitHub', () => {
    const bin = path.join(ROOT, 'crew/bin/gstack-release-gate');
    const usage = spawnSync('bun', [...bunIsolationArgs(), bin, 'frobnicate'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(usage.status).toBe(2);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-bin-'));
    roots.push(dir);
    const inert = path.join(dir, 'policy.json');
    fs.writeFileSync(inert, '{}');
    const r = spawnSync('bun', [...bunIsolationArgs(), bin, 'run', '--repo', 'o/r', '--policy', inert], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('RELEASE: inert (' + inert + ' declares no release_gate block; the per-push main backstop gates main)');
  });
});

describe('release gate: unconditional open-gate reconciliation, positive stamp pinning, tested-sha validation, and 3-phase concurrent-merge fixture', () => {
  let stampedTemplate: { dir: string; origin: string; s0: string } | null = null;
  function getStampedTemplate() {
    if (stampedTemplate) return stampedTemplate;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-stamped-tpl-'));
    roots.push(dir);
    const origin = path.join(dir, 'origin.git');
    const seed = path.join(dir, 'seed');
    const work = path.join(dir, 'work');
    git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
    fs.mkdirSync(seed);
    git(seed, 'init', '-q', '-b', 'main');
    git(seed, 'remote', 'add', 'origin', origin);

    const policyRaw = {
      min_gstack_version: '1.109.1.0',
      bump: 'patch',
      merge: 'direct',
      changelog: 'CHANGELOG.md',
      changelog_fragments: { dir: 'changelog.d', required_checks: ['free-tests'] },
      release_tool: null,
      release_outputs: [],
      release_gate: GATE,
    };
    fs.mkdirSync(path.join(seed, '.gstack'), { recursive: true });
    fs.mkdirSync(path.join(seed, 'changelog.d'), { recursive: true });
    fs.mkdirSync(path.join(seed, 'src'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.gstack/ship-policy.json'), JSON.stringify(policyRaw, null, 2) + '\n');
    fs.writeFileSync(path.join(seed, 'VERSION'), '1.0.0.0\n');
    fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2) + '\n');
    fs.writeFileSync(path.join(seed, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0.0] - 2026-12-01\n\n- **Initial release.** Baseline build.\n');
    fs.writeFileSync(path.join(seed, 'changelog.d/README.md'), '# Changelog fragments\n');
    fs.writeFileSync(path.join(seed, 'src/base.ts'), 'export const base = 0;\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'release 1.0.0.0');
    const s0 = git(seed, 'rev-parse', 'HEAD');
    git(seed, 'tag', '-a', 'v1.0.0.0', s0, '-m', 'r v1.0.0.0');
    git(seed, 'push', '-q', 'origin', 'main', 'main:stable', 'refs/tags/v1.0.0.0');

    git(dir, 'clone', '-q', origin, work);
    disableRepoNoise(seed);
    disableRepoNoise(work);
    stampedTemplate = { dir, origin, s0 };
    return stampedTemplate;
  }

  /** Realistic repository with changelog_fragments + release_gate policy, VERSION, package.json, CHANGELOG.md, and stamp helpers. */
  function stampedFixture() {
    const tpl = getStampedTemplate();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-stamped-'));
    roots.push(root);
    fs.cpSync(tpl.dir, root, { recursive: true });
    const origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    const work = path.join(root, 'work');
    retargetOrigin(seed, tpl.origin, origin);
    retargetOrigin(work, tpl.origin, origin);
    const s0 = tpl.s0;
    process.env.GSTACK_STATE_ROOT = path.join(root, 'state');

    const commitFiles = (message: string, files: Record<string, string | null>) => {
      for (const [rel, body] of Object.entries(files)) {
        const full = path.join(seed, rel);
        if (body === null) fs.rmSync(full, { force: true });
        else { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, body); }
      }
      git(seed, 'add', '-A');
      git(seed, 'commit', '-q', '-m', message);
      git(seed, 'push', '-q', 'origin', 'main');
      return git(seed, 'rev-parse', 'HEAD');
    };

    const stampRelease = (version: string, entries: string[], deleteFragments: string[], message = 'release ' + version) => {
      const npmVer = version.split('.').slice(0, 3).join('.');
      const prevChangelog = fs.readFileSync(path.join(seed, 'CHANGELOG.md'), 'utf8');
      const section = '## [' + version + '] - 2026-12-14\n\n' + entries.join('\n\n') + '\n';
      const nextChangelog = prevChangelog.replace('# Changelog\n\n', '# Changelog\n\n' + section + '\n');
      const updates: Record<string, string | null> = {
        VERSION: version + '\n',
        'package.json': JSON.stringify({ name: 'demo', version: npmVer }, null, 2) + '\n',
        'CHANGELOG.md': nextChangelog,
      };
      for (const frag of deleteFragments) updates[frag] = null;
      return commitFiles(message, updates);
    };

    return { root, origin, seed, work, s0, commitFiles, stampRelease };
  }

  test('open-gate reconciliation runs unconditionally before new work even when --sha is passed; --skip-open-gates opts out', () => {
    const f = fixture();
    let dispatched = 0;
    const fake = fakeGh(() => (dispatched++ === 0 ? { conclusion: 'success', status: 'in_progress', artifacts: report('GREEN') } : green()));
    // Start an open PENDING gate on c[3] (pinned), then advance main to c[4].
    const start = runGate({ ...envFor(f, fake.gh), deadline: 0 }, { gate: GATE, label: 'test', sha: f.c[3], dryRun: false, ignoreCadence: true });
    expect(start.action).toBe('failed');
    expect(records(f).find(r => r.sha === f.c[3])).toMatchObject({ verdict: 'PENDING', run: { id: 1000 } });

    // Dry run with explicit --sha c[4] still prioritizes finishing the open gate on c[3].
    const dryWithSha = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', sha: f.c[4], dryRun: true, ignoreCadence: true });
    expect(dryWithSha.action).toBe('dry-run');
    expect(dryWithSha.sha).toBe(f.c[3]);
    expect(dryWithSha.lines[0]).toContain('would finish the open gate on ' + f.c[3]!.slice(0, 12));

    // Live run with explicit --sha c[4] reconciles c[3] FIRST and does ZERO duplicate dispatch.
    fake.runs[0]!.status = 'completed';
    const reconciled = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', sha: f.c[4], dryRun: false, ignoreCadence: true });
    expect(reconciled.action, reconciled.lines.join('\n')).toBe('gated');
    expect(reconciled.sha).toBe(f.c[3]);
    expect(fake.dispatches).toHaveLength(1);

    // Explicit --skip-open-gates escape hatch allows targeting c[4] even while another open PENDING gate exists.
    const g = fixture();
    let gDisp = 0;
    const gFake = fakeGh(() => (gDisp++ === 0 ? { conclusion: 'success', status: 'in_progress', artifacts: report('GREEN') } : green()));
    expect(runGate({ ...envFor(g, gFake.gh), deadline: 0 }, { gate: GATE, label: 'test', sha: g.c[3], dryRun: false, ignoreCadence: true }).action).toBe('failed');
    const bypassed = runGate(envFor(g, gFake.gh), { gate: GATE, label: 'test', sha: g.c[4], skipOpenGates: true, dryRun: false, ignoreCadence: true });
    expect(bypassed.action, bypassed.lines.join('\n')).toBe('gated');
    expect(bypassed.sha).toBe(g.c[4]);
    expect(gFake.dispatches).toHaveLength(2);
    expect(gFake.dispatches[1]!.inputs.expected_sha).toBe(g.c[4]);
  }, 30_000);

  test('positive release-stamp selection skips unstamped, empty-dir non-stamp, and rogue commits and refuses invalid --sha fail-closed', () => {
    const f = stampedFixture();
    const fake = fakeGh(() => green());

    // Negative control 1: unstamped feature commit with changelog.d/feat-1.md -> skip fail-closed, 0 dispatches.
    const f1 = f.commitFiles('add feature 1 (#101)', {
      'src/feat1.ts': 'export const feat1 = 1;\n',
      'changelog.d/feat-1.md': '---\nbump: patch\n---\n- **Added feature 1.** Works.\n',
    });
    const r1 = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(r1.action, r1.lines.join('\n')).toBe('skipped');
    expect(r1.sha).toBeNull();
    expect(fake.dispatches).toHaveLength(0);

    // Explicit --sha on unstamped commit fails closed with 0 dispatches.
    const badExplicit = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', sha: f1, dryRun: false, ignoreCadence: true });
    expect(badExplicit.action).toBe('failed');
    expect(badExplicit.sha).toBeNull();
    expect(badExplicit.lines.join('\n')).toContain('not a valid release-stamp commit');
    expect(fake.dispatches).toHaveLength(0);

    // Negative control 2: rogue commit that folds the fragment AND bumps VERSION AND sneaks in a code file -> rejected by classifyRelease!
    const rogue = f.commitFiles('rogue stamp with code edit', {
      VERSION: '1.0.1.0\n',
      'package.json': JSON.stringify({ name: 'demo', version: '1.0.1' }, null, 2) + '\n',
      'CHANGELOG.md': '# Changelog\n\n## [1.0.1.0] - 2026-12-14\n\n- **Added feature 1.** Works.\n\n## [1.0.0.0] - 2026-12-01\n\n- **Initial release.** Baseline build.\n',
      'changelog.d/feat-1.md': null,
      'src/sneak.ts': 'export const sneak = true;\n',
    });
    const rRogue = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(rRogue.action, rRogue.lines.join('\n')).toBe('skipped');
    expect(rRogue.sha).toBeNull();
    expect(fake.dispatches).toHaveLength(0);

    // Negative control 3: clean commit with EMPTY changelog.d/ (0 fragments) and unchanged VERSION -> NOT selected!
    const emptyChore = f.commitFiles('docs chore with empty changelog.d', { 'README.md': '# Demo\n' });
    expect(listUnstampedFragments(gitIn(f.seed), emptyChore, 'changelog.d')).toEqual({ ok: true, files: [] });
    const rEmpty = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(rEmpty.action, rEmpty.lines.join('\n')).toBe('skipped');
    expect(rEmpty.sha).toBeNull();
    expect(fake.dispatches).toHaveLength(0);
    expect(rogue).toBeTruthy();

    // Positive control: land a new fragment F2, then canonical release stamp S (1.0.2.0), then unstamped U1 on top -> selects exact S!
    f.commitFiles('add feature 2 (#102)', {
      'src/feat2.ts': 'export const feat2 = 2;\n',
      'changelog.d/feat-2.md': '---\nbump: patch\n---\n- **Added feature 2.** Cleanly stamped.\n',
    });
    const stamped = f.stampRelease('1.0.2.0', ['- **Added feature 2.** Cleanly stamped.'], ['changelog.d/feat-2.md']);
    const loaded = loadReleaseGatePolicy(f.seed, { base: 'main' });
    expect('error' in loaded).toBe(false);
    if ('error' in loaded) return;
    expect(verifyReleaseStampCommit({ ...envFor(f, fake.gh), repoRoot: f.seed, git: gitIn(f.seed) }, loaded.policy, stamped)).toEqual({
      ok: true, version: '1.0.2.0', fragments: ['changelog.d/feat-2.md'],
    });
    const unnormalizedPolicy = { ...loaded.policy, changelog_fragments: { ...loaded.policy.changelog_fragments!, dir: './changelog.d/' } };
    expect(verifyReleaseStampCommit({ ...envFor(f, fake.gh), repoRoot: f.seed, git: gitIn(f.seed) }, unnormalizedPolicy, stamped)).toEqual({
      ok: true, version: '1.0.2.0', fragments: ['changelog.d/feat-2.md'],
    });
    f.commitFiles('unstamped follow-up (#103)', {
      'src/u1.ts': 'export const u1 = 1;\n',
      'changelog.d/u1.md': '---\nbump: patch\n---\n- **Unstamped follow-up.** Waits for next release.\n',
    });

    const gated = runGate(envFor(f, fake.gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(gated.action, gated.lines.join('\n')).toBe('gated');
    expect(gated.sha).toBe(stamped);
    expect(fake.dispatches).toHaveLength(1);
    expect(fake.dispatches[0]!.inputs.expected_sha).toBe(stamped);

    // Subsequent run after S is GREEN (with only unstamped commits above S) skips with 0 extra dispatches.
    const afterGreen = runGate(envFor(f, fake.gh, 9), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(afterGreen.action, afterGreen.lines.join('\n')).toBe('skipped');
    expect(afterGreen.sha).toBeNull();
    expect(fake.dispatches).toHaveLength(1);
  }, 30_000);

  test('tested-sha.txt validation fails closed on mismatch while accepting run.head_sha on moved main when tested-sha.txt matches rec.sha', () => {
    const f = stampedFixture();
    f.commitFiles('add feature (#201)', {
      'src/feat.ts': 'export const x = 1;\n',
      'changelog.d/feat.md': '---\nbump: patch\n---\n- **Added feature.** Ready.\n',
    });
    const stamped = f.stampRelease('1.0.1.0', ['- **Added feature.** Ready.'], ['changelog.d/feat.md']);
    const movedMain = f.commitFiles('concurrent merge on main (#202)', {
      'src/u1.ts': 'export const u = 1;\n',
      'changelog.d/u1.md': '---\nbump: patch\n---\n- **Concurrent merge.** Unstamped.\n',
    });

    // Attempt 1: GitHub reports run.head_sha = movedMain AND report artifact says tested-sha.txt = movedMain (wrong revision) -> INCOMPLETE!
    // Attempt 2: GitHub reports run.head_sha = movedMain AND report artifact says tested-sha.txt = stamped (exact pinned revision) -> GREEN!
    let attempt = 0;
    const runs: Run[] = [];
    const artifacts = new Map<number, Record<string, Record<string, string>>>();
    const dispatches: Array<{ ref: string; inputs: Record<string, string> }> = [];
    const gh = (args: string[]) => {
      const ok = (out: unknown) => ({ status: 0, stdout: typeof out === 'string' ? out : JSON.stringify(out), stderr: '' });
      if (args[0] === 'workflow' && args[1] === 'run') {
        const ref = args[args.indexOf('--ref') + 1]!;
        const inputs = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-f' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));
        dispatches.push({ ref, inputs });
        const id = 2000 + (++attempt);
        const tested = attempt === 1 ? movedMain : stamped;
        runs.push({ id, status: 'completed', conclusion: 'success', head_sha: movedMain, display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/' + id, run_attempt: 1 });
        artifacts.set(id, { 'report-verdict-a1': { 'report.txt': report('GREEN')['report-verdict-a1']['report.txt'], 'tested-sha.txt': tested + '\n' } });
        return ok('');
      }
      if (args[0] === 'api' && args.some(a => /\/actions\/workflows\/[^/]+\/runs$/.test(a))) return ok({ workflow_runs: [...runs].reverse() });
      const view = args[0] === 'api' ? /actions\/runs\/(\d+)$/.exec(args[1] ?? '') : null;
      if (view) return ok(runs.find(r => r.id === Number(view[1])));
      if (args[0] === 'run' && args[1] === 'download') {
        const files = artifacts.get(Number(args[2]))?.[args[args.indexOf('-n') + 1]!];
        if (!files) return { status: 1, stdout: '', stderr: 'not found' };
        const dir = args[args.indexOf('-D') + 1]!;
        for (const [name, text] of Object.entries(files)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), text); }
        return ok('');
      }
      return { status: 1, stdout: '', stderr: 'unexpected gh' };
    };

    const first = runGate(envFor(f, gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(first.action, first.lines.join('\n')).toBe('failed');
    expect(first.sha).toBe(stamped);
    expect(records(f)[0]).toMatchObject({ sha: stamped, verdict: 'INCOMPLETE', attempts: 1 });
    expect(records(f)[0]!.detail).toContain('tested ' + movedMain.slice(0, 12) + ' instead of expected ' + stamped.slice(0, 12));

    const second = runGate(envFor(f, gh, 9), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(second.action, second.lines.join('\n')).toBe('gated');
    expect(second.sha).toBe(stamped);
    expect(records(f)[0]).toMatchObject({ sha: stamped, verdict: 'GREEN', attempts: 2, run: { id: 2002 } });
    expect(dispatches.map(d => d.inputs.expected_sha)).toEqual([stamped, stamped]);
  }, 30_000);

  test('3-phase concurrent-merge regression (U1 before dispatch, U2 during PENDING, U3 before INCOMPLETE retry) gates and cuts exact S with zero U1..U3 leakage', () => {
    const f = stampedFixture();
    f.commitFiles('add core fix (#301)', {
      'src/core-fix.ts': 'export const fixed = true;\n',
      'changelog.d/core-fix.md': '---\nbump: patch\n---\n- **Fixed core path.** Included in v1.0.1.0.\n',
    });
    const stamped = f.stampRelease('1.0.1.0', ['- **Fixed core path.** Included in v1.0.1.0.'], ['changelog.d/core-fix.md']);

    // Phase (a): U1 lands on main BEFORE release-gate dispatches.
    const u1 = f.commitFiles('concurrent merge U1 (#302)', {
      'src/u1.ts': 'export const u1 = "unlisted-1";\n',
      'changelog.d/u1.md': '---\nbump: patch\n---\n- **Concurrent change U1.** Must not enter v1.0.1.0.\n',
    });

    let currentMainTip = u1;
    let attempt = 0;
    const runs: Run[] = [];
    const artifacts = new Map<number, Record<string, Record<string, string>>>();
    const dispatches: Array<{ ref: string; inputs: Record<string, string> }> = [];
    const gateGh = (args: string[]) => {
      const ok = (out: unknown) => ({ status: 0, stdout: typeof out === 'string' ? out : JSON.stringify(out), stderr: '' });
      if (args[0] === 'workflow' && args[1] === 'run') {
        const ref = args[args.indexOf('--ref') + 1]!;
        const inputs = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-f' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));
        dispatches.push({ ref, inputs });
        const id = 3000 + (++attempt);
        const isFirst = attempt === 1;
        runs.push({
          id,
          status: isFirst ? 'in_progress' : 'completed',
          conclusion: isFirst ? null : 'success',
          head_sha: currentMainTip,
          display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']',
          html_url: 'https://github.com/o/r/actions/runs/' + id,
          run_attempt: 1,
        });
        artifacts.set(id, isFirst
          ? { 'report-verdict-a1': { 'report.txt': '[test:paid] VERDICT RED — infra outage\n  ✗ case-a  rule  FAIL  INFRA\n', 'tested-sha.txt': inputs.expected_sha + '\n' } }
          : { 'report-verdict-a1': { 'report.txt': report('GREEN')['report-verdict-a1']['report.txt'], 'tested-sha.txt': inputs.expected_sha + '\n' } });
        return ok('');
      }
      if (args[0] === 'api' && args.some(a => /\/actions\/workflows\/[^/]+\/runs$/.test(a))) return ok({ workflow_runs: [...runs].reverse() });
      const view = args[0] === 'api' ? /actions\/runs\/(\d+)$/.exec(args[1] ?? '') : null;
      if (view) return ok(runs.find(r => r.id === Number(view[1])));
      if (args[0] === 'run' && args[1] === 'download') {
        const files = artifacts.get(Number(args[2]))?.[args[args.indexOf('-n') + 1]!];
        if (!files) return { status: 1, stdout: '', stderr: 'not found' };
        const dir = args[args.indexOf('-D') + 1]!;
        for (const [name, text] of Object.entries(files)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), text); }
        return ok('');
      }
      return { status: 1, stdout: '', stderr: 'unexpected gh ' + args.join(' ') };
    };

    const phaseA = runGate({ ...envFor(f, gateGh), deadline: 0 }, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(phaseA.action, phaseA.lines.join('\n')).toBe('failed');
    expect(phaseA.sha).toBe(stamped);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({ ref: 'main', inputs: { evals_all: 'true', expected_sha: stamped } });
    expect(records(f)).toHaveLength(1);
    expect(records(f)[0]).toMatchObject({ sha: stamped, verdict: 'PENDING', attempts: 1, run: { id: 3001 } });

    // Phase (b): U2 lands on main WHILE S is PENDING.
    const u2 = f.commitFiles('concurrent merge U2 (#303)', {
      'src/u2.ts': 'export const u2 = "unlisted-2";\n',
      'changelog.d/u2.md': '---\nbump: patch\n---\n- **Concurrent change U2.** Must not enter v1.0.1.0.\n',
    });
    currentMainTip = u2;

    // Resuming while still in_progress (even with explicit --sha U2!) reconciles S with ZERO duplicate dispatch.
    const midPending = runGate({ ...envFor(f, gateGh, 1), deadline: 0 }, { gate: GATE, label: 'test', sha: u2, dryRun: false, ignoreCadence: true });
    expect(midPending.action).toBe('failed');
    expect(midPending.sha).toBe(stamped);
    expect(dispatches).toHaveLength(1);

    // Attempt 1 concludes INCOMPLETE (INFRA failure) -> reconciles exact S with 0 new dispatches.
    runs[0]!.status = 'completed';
    runs[0]!.conclusion = 'failure';
    const phaseB = runGate(envFor(f, gateGh, 2), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(phaseB.action, phaseB.lines.join('\n')).toBe('failed');
    expect(phaseB.sha).toBe(stamped);
    expect(dispatches).toHaveLength(1);
    expect(records(f)).toHaveLength(1);
    expect(records(f)[0]).toMatchObject({ sha: stamped, verdict: 'INCOMPLETE', attempts: 1, run: { id: 3001 } });

    // Phase (c): U3 lands on main BEFORE S retries after INCOMPLETE.
    const u3 = f.commitFiles('concurrent merge U3 (#304)', {
      'src/u3.ts': 'export const u3 = "unlisted-3";\n',
      'changelog.d/u3.md': '---\nbump: patch\n---\n- **Concurrent change U3.** Must not enter v1.0.1.0.\n',
    });
    currentMainTip = u3;

    const phaseC = runGate(envFor(f, gateGh, 11), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: false });
    expect(phaseC.action, phaseC.lines.join('\n')).toBe('gated');
    expect(phaseC.sha).toBe(stamped);
    // Exactly one logical gate record (attempts=2, GREEN on S), 2 total dispatches (attempt 1 + 1 retry), zero dispatches for U1..U3.
    expect(dispatches).toHaveLength(2);
    expect(dispatches.map(d => d.inputs.expected_sha)).toEqual([stamped, stamped]);
    expect(records(f)).toHaveLength(1);
    expect(records(f)[0]).toMatchObject({ sha: stamped, verdict: 'GREEN', attempts: 2, run: { id: 3002 } });

    // End-to-end release-cut proof with origin/main at U3: even if U1..U3 also had green checks,
    // release-cut rejects U1..U3 fail-closed, cuts exact S, and leaves zero U1..U3 files in tag or stable.
    git(f.work, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*');
    git(f.work, 'fetch', '-q', '--tags', 'origin');
    const released = new Set<string>(['v1.0.0.0']);
    const cutGh: CutGh = (args) => {
      const api = args[0] === 'api' ? args[args.length - 1]! : '';
      const m = /commits\/([0-9a-f]+)\/|head_sha=([0-9a-f]+)/.exec(api);
      const sha = m?.[1] ?? m?.[2];
      const checks = sha === stamped
        ? [{ name: REQUIRED_CHECK, status: 'completed', conclusion: 'success' }]
        : [{ name: REQUIRED_CHECK, status: 'completed', conclusion: 'success' }, { name: BACKSTOP_CHECK, status: 'completed', conclusion: 'success' }];
      const rest = sha && ciRest(args, { check_runs: checks, workflow_runs: [] });
      if (rest) return rest;
      if (args[0] === 'release' && args[1] === 'list') return { status: 0, stdout: JSON.stringify([...released].map(tagName => ({ tagName }))), stderr: '' };
      if (args[0] === 'release' && args[1] === 'view') return released.has(args[2]!) ? { status: 0, stdout: '{}', stderr: '' } : { status: 1, stdout: '', stderr: 'not found' };
      if (args[0] === 'release' && args[1] === 'create') { released.add(args[2]!); return { status: 0, stdout: 'https://github.com/o/r/releases/tag/' + args[2], stderr: '' }; }
      return { status: 1, stdout: '', stderr: 'unexpected cut gh ' + args.join(' ') };
    };
    const planned = planRelease({ repo: 'o/r', git: gitIn(f.work), gh: cutGh, now: () => Date.now() + (FLOOR_HOURS + 1) * 3_600_000 });
    expect(planned.ok, JSON.stringify(planned)).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.sha).toBe(stamped);
    expect(planned.plan.version).toBe('1.0.1.0');
    expect(planned.plan.via).toContain('release gate run 3002');
    expect(planned.plan.skipped.some(s => s.includes(u3.slice(0, 12)) && s.includes('unstamped changelog.d'))).toBe(true);
    expect(planned.plan.skipped.some(s => s.includes(u2.slice(0, 12)) && s.includes('unstamped changelog.d'))).toBe(true);
    expect(planned.plan.skipped.some(s => s.includes(u1.slice(0, 12)) && s.includes('unstamped changelog.d'))).toBe(true);

    const cut = cutRelease(planned.plan, { repo: 'o/r', git: gitIn(f.work), gh: cutGh });
    expect(cut.ok, cut.lines.join('\n')).toBe(true);
    expect(git(f.seed, 'ls-remote', 'origin', 'refs/heads/stable').split('\t')[0]).toBe(stamped);
    expect(git(f.seed, 'ls-remote', 'origin', 'refs/tags/v1.0.1.0^{}').split('\t')[0]).toBe(stamped);
    // Verify core-fix.ts IS in v1.0.1.0 and zero U1..U3 files leaked into the release tag or stable.
    expect(gitIn(f.work)(['cat-file', '-e', 'refs/tags/v1.0.1.0:src/core-fix.ts']).ok).toBe(true);
    expect(gitIn(f.work)(['cat-file', '-e', 'refs/tags/v1.0.1.0:src/u1.ts']).ok).toBe(false);
    expect(gitIn(f.work)(['cat-file', '-e', 'refs/tags/v1.0.1.0:src/u2.ts']).ok).toBe(false);
    expect(gitIn(f.work)(['cat-file', '-e', 'refs/tags/v1.0.1.0:src/u3.ts']).ok).toBe(false);
  }, 30_000);

  test('fails closed on missing/malformed tested-sha.txt with moved head_sha, ls-remote failure, ./ path normalization, and --sha behind stable', () => {
    const f = stampedFixture();
    f.commitFiles('add feat 1 (#401)', {
      'src/f1.ts': 'export const f1 = 1;\n',
      'changelog.d/f1.md': '---\nbump: patch\n---\n- **Feat 1.** Ready.\n',
    });
    const s1 = f.stampRelease('1.0.1.0', ['- **Feat 1.** Ready.'], ['changelog.d/f1.md']);
    // Advance stable to s1, then land feat 2 + s2 + movedMain.
    git(f.seed, 'push', '-q', 'origin', s1 + ':refs/heads/stable');
    f.commitFiles('add feat 2 (#402)', {
      'src/f2.ts': 'export const f2 = 2;\n',
      'changelog.d/f2.md': '---\nbump: patch\n---\n- **Feat 2.** Ready.\n',
    });
    const s2 = f.stampRelease('1.0.2.0', ['- **Feat 2.** Ready.'], ['changelog.d/f2.md']);
    const movedMain = f.commitFiles('unstamped follow-up (#403)', {
      'src/u1.ts': 'export const u1 = 1;\n',
      'changelog.d/u1.md': '---\nbump: patch\n---\n- **Unstamped.** Later.\n',
    });

    // 1. Path normalization: ./changelog.d detects fragments and verifies stamps via normalized changelogDir; invalid paths fail closed.
    expect(listUnstampedFragments(gitIn(f.seed), movedMain, './changelog.d')).toEqual({ ok: true, files: ['changelog.d/u1.md'] });
    expect(listUnstampedFragments(gitIn(f.seed), movedMain, './changelog.d/')).toEqual({ ok: true, files: ['changelog.d/u1.md'] });
    expect(listUnstampedFragments(gitIn(f.seed), movedMain, '../escape').ok).toBe(false);
    expect(listUnstampedFragments(gitIn(f.seed), movedMain, '/etc').ok).toBe(false);
    expect(listUnstampedFragments(gitIn(f.seed), movedMain, ':(glob)changelog.d').ok).toBe(false);
    const loadedPol = loadReleaseGatePolicy(f.seed, { base: 'main' });
    expect('error' in loadedPol).toBe(false);
    if (!('error' in loadedPol)) {
      const envSeed = { ...envFor(f, fakeGh(() => green()).gh), repoRoot: f.seed, git: gitIn(f.seed) };
      const dotSlashPol = { ...loadedPol.policy, changelog_fragments: { ...loadedPol.policy.changelog_fragments, dir: './changelog.d/' } };
      expect(verifyReleaseStampCommit(envSeed, dotSlashPol, s1)).toMatchObject({ ok: true, version: '1.0.1.0' });
      const badDirPol = { ...loadedPol.policy, changelog_fragments: { ...loadedPol.policy.changelog_fragments, dir: '../escape' } };
      expect(verifyReleaseStampCommit(envSeed, badDirPol, s1)).toMatchObject({ ok: false, fatal: true });
    }

    // 2. ls-remote failure for stable_ref fails closed instead of silently clearing c.stable.
    const baseEnv = envFor(f, fakeGh(() => green()).gh);
    const brokenLsRemote = runGate({
      ...baseEnv,
      git: (args, opts) => (args[0] === 'ls-remote' && args.includes('refs/heads/stable') ? { ok: false, out: 'fatal: network timeout' } : baseEnv.git(args, opts)),
    }, { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(brokenLsRemote.action).toBe('failed');
    expect(brokenLsRemote.lines.join('\n')).toContain('cannot resolve stable');

    // 3. Explicit --sha behind stable (f.s0) is refused fail-closed with 0 dispatches.
    const behindFake = fakeGh(() => green());
    const behind = runGate(envFor(f, behindFake.gh), { gate: GATE, label: 'test', sha: f.s0, dryRun: false, ignoreCadence: true });
    expect(behind.action).toBe('failed');
    expect(behind.sha).toBeNull();
    expect(behind.lines.join('\n')).toContain('already behind stable');
    expect(behindFake.dispatches).toHaveLength(0);

    // 4. Missing tested-sha.txt when run.head_sha !== rec.sha -> INCOMPLETE; malformed tested-sha.txt -> INCOMPLETE.
    let attempt = 0;
    const runs: Run[] = [];
    const artifacts = new Map<number, Record<string, Record<string, string>>>();
    const gh = (args: string[]) => {
      const ok = (out: unknown) => ({ status: 0, stdout: typeof out === 'string' ? out : JSON.stringify(out), stderr: '' });
      if (args[0] === 'workflow' && args[1] === 'run') {
        const inputs = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-f' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));
        const id = 4000 + (++attempt);
        runs.push({ id, status: 'completed', conclusion: 'success', head_sha: movedMain, display_title: 'E2E Evals [eval-bg ' + inputs.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/' + id, run_attempt: 1 });
        if (attempt === 1) {
          artifacts.set(id, { 'report-verdict-a1': { 'report.txt': report('GREEN')['report-verdict-a1']['report.txt'] } });
        } else {
          artifacts.set(id, { 'report-verdict-a1': { 'report.txt': report('GREEN')['report-verdict-a1']['report.txt'], 'tested-sha.txt': 'not-a-sha\n' } });
        }
        return ok('');
      }
      if (args[0] === 'api' && args.some(a => /\/actions\/workflows\/[^/]+\/runs$/.test(a))) return ok({ workflow_runs: [...runs].reverse() });
      const view = args[0] === 'api' ? /actions\/runs\/(\d+)$/.exec(args[1] ?? '') : null;
      if (view) return ok(runs.find(r => r.id === Number(view[1])));
      if (args[0] === 'run' && args[1] === 'download') {
        const files = artifacts.get(Number(args[2]))?.[args[args.indexOf('-n') + 1]!];
        if (!files) return { status: 1, stdout: '', stderr: 'not found' };
        const dir = args[args.indexOf('-D') + 1]!;
        for (const [name, text] of Object.entries(files)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), text); }
        return ok('');
      }
      return { status: 1, stdout: '', stderr: 'unexpected gh' };
    };
    const missingAttestation = runGate(envFor(f, gh), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(missingAttestation.action).toBe('failed');
    expect(records(f)[0]).toMatchObject({ sha: s2, verdict: 'INCOMPLETE', attempts: 1 });
    expect(records(f)[0]!.detail).toContain('omitted tested-sha.txt');

    const malformedAttestation = runGate(envFor(f, gh, 9), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(malformedAttestation.action).toBe('failed');
    expect(records(f)[0]).toMatchObject({ sha: s2, verdict: 'INCOMPLETE', attempts: 2 });
    expect(records(f)[0]!.detail).toContain('tested not-a-sha instead of expected');
  }, 30_000);

  const T0 = Date.now();
  function makeRecord(work: string, sha: string, stable: string | null, overrides: Partial<ReleaseRecord> = {}): ReleaseRecord {
    git(work, 'fetch', '-q', 'origin', 'main');
    const iso = new Date(T0).toISOString();
    return {
      schema: 1,
      kind: 'release',
      repo_key: repoIdentity(work).key,
      sha,
      tree: git(work, 'rev-parse', sha + '^{tree}'),
      branch: 'main',
      stable,
      since: stable,
      nonce: 'gate.backstop-' + sha.slice(0, 8),
      attempts: 1,
      run: null,
      dispatched_at: null,
      incomplete_reason: null,
      verdict: 'PENDING',
      red_cases: [],
      flaky: [],
      cost_usd: null,
      detail: 'pending',
      bisect: null,
      created_at: iso,
      updated_at: iso,
      ...overrides,
    };
  }
  function writeNote(f: { work: string }, rec: ReleaseRecord) {
    git(f.work, 'fetch', '-q', 'origin', 'main');
    expect(persist(f.work, [rec], { remote: 'origin' }).pushed).toBe(true);
  }

  test('rollout switchover ignores pre-PR unstamped GREEN floor and verifyReleaseStampCommit handles release_tool cleanly and fails closed on tool crashes', () => {
    const f = stampedFixture();
    f.commitFiles('add feat 1 (#501)', {
      'src/f1.ts': 'export const f1 = 1;\n',
      'changelog.d/f1.md': '---\nbump: patch\n---\n- **Feat 1.** Ready.\n',
    });
    const stamped = f.stampRelease('1.0.1.0', ['- **Feat 1.** Ready.'], ['changelog.d/f1.md']);
    const unstampedTop = f.commitFiles('unstamped commit above stamp (#502)', {
      'src/u1.ts': 'export const u1 = 1;\n',
      'changelog.d/u1.md': '---\nbump: patch\n---\n- **Unstamped top.** Later.\n',
    });

    // Seed a legacy pre-PR GREEN record on unstampedTop (newer than stamped).
    const fake = fakeGh(() => green());
    const legacyGreen = makeRecord(f.work, unstampedTop, f.s0, {
      verdict: 'GREEN',
      run: { id: 800, url: 'https://github.com/o/r/actions/runs/800' },
      dispatched_at: new Date(T0).toISOString(),
    });
    writeNote(f, legacyGreen);

    // Switchover: unstamped GREEN does NOT hide uncut stamp below it -> runGate selects and gates stamped!
    const res = runGate(envFor(f, fake.gh, 9), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(res.action, res.lines.join('\n')).toBe('gated');
    expect(res.sha).toBe(stamped);
    expect(fake.dispatches[0]!.inputs.expected_sha).toBe(stamped);

    // Non-null release_tool + release_outputs: valid stamp passes; crashing release_tool propagates fatal=true -> action=failed (not skipped).
    const loaded = loadReleaseGatePolicy(f.seed, { base: 'main' });
    expect('error' in loaded).toBe(false);
    if ('error' in loaded) return;
    const withOkTool = { ...loaded.policy, release_tool: 'true', release_outputs: ['generated.txt'] };
    expect(verifyReleaseStampCommit({ ...envFor(f, fake.gh), repoRoot: f.seed, git: gitIn(f.seed) }, withOkTool, stamped)).toMatchObject({ ok: true, version: '1.0.1.0' });

    // Stamp a commit that modifies generated.txt with a failing release_tool -> fatal: true -> runGate fails closed (never silently skips!).
    f.commitFiles('add feat 2 (#503)', {
      'src/f2.ts': 'export const f2 = 2;\n',
      'generated.txt': 'v1.0.1.0\n',
      'changelog.d/f2.md': '---\nbump: patch\n---\n- **Feat 2.** Tool output.\n',
    });
    const s2 = f.commitFiles('chore: release 1.0.2.0', {
      VERSION: '1.0.2.0\n',
      'package.json': JSON.stringify({ name: 'demo', version: '1.0.2' }, null, 2) + '\n',
      'CHANGELOG.md': '# Changelog\n\n## [1.0.2.0] - 2026-12-14\n\n- **Feat 2.** Tool output.\n\n- **Unstamped top.** Later.\n\n## [1.0.1.0] - 2026-12-14\n\n- **Feat 1.** Ready.\n\n## [1.0.0.0] - 2026-12-01\n\n- **Initial release.** Baseline build.\n',
      'generated.txt': 'v1.0.2.0\n',
      'changelog.d/f2.md': null,
      'changelog.d/u1.md': null,
    });
    const withWorkingTool = { ...loaded.policy, release_tool: 'printf "v%s\n" "$GSTACK_RESTAMP_VERSION" > generated.txt', release_outputs: ['generated.txt'] };
    expect(verifyReleaseStampCommit({ ...envFor(f, fake.gh), repoRoot: f.seed, git: gitIn(f.seed) }, withWorkingTool, s2)).toMatchObject({ ok: true, version: '1.0.2.0' });
    const withBrokenTool = { ...loaded.policy, release_tool: 'echo boom >&2; exit 42', release_outputs: ['generated.txt'] };
    const brokenCheck = verifyReleaseStampCommit({ ...envFor(f, fake.gh), repoRoot: f.seed, git: gitIn(f.seed) }, withBrokenTool, s2);
    expect(brokenCheck.ok).toBe(false);
    if (!brokenCheck.ok) expect(brokenCheck.fatal).toBe(true);
    const failClosed = runGate(envFor(f, fake.gh, 18), { gate: GATE, label: 'test', policy: withBrokenTool, dryRun: false, ignoreCadence: true });
    expect(failClosed.action).toBe('failed');
    expect(failClosed.lines.join('\n')).toContain('release_tool');
  }, 30_000);

  test('state-machine matrix: pending_unconfirmed_pre_dispatch across --sha, --dry-run, and --skip-open-gates', () => {
    const f = stampedFixture();
    f.commitFiles('feat 1 (#601)', { 'src/f1.ts': 'export const a = 1;\n', 'changelog.d/f1.md': '---\nbump: patch\n---\n- **F1.** Ready.\n' });
    const s1 = f.stampRelease('1.0.1.0', ['- **F1.** Ready.'], ['changelog.d/f1.md']);
    const u1 = f.commitFiles('feat 2 (#602)', { 'src/f2.ts': 'export const b = 2;\n', 'changelog.d/f2.md': '---\nbump: patch\n---\n- **F2.** Unstamped.\n' });
    const s2 = f.stampRelease('1.0.2.0', ['- **F2.** Unstamped.'], ['changelog.d/f2.md']);
    const fake = fakeGh(() => green());
    writeNote(f, makeRecord(f.work, s1, f.s0, { verdict: 'PENDING', run: null, dispatched_at: null, created_at: new Date(T0).toISOString(), updated_at: new Date(T0).toISOString() }));

    // dry_run leaves PENDING untouched with 0 dispatches.
    const dry = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', dryRun: true, ignoreCadence: true });
    expect(dry.action).toBe('dry-run');
    expect(dry.sha).toBe(s1);
    expect(fake.dispatches).toHaveLength(0);
    expect(records(f).find(r => r.sha === s1)?.verdict).toBe('PENDING');

    // reconcile_with_sha with refused unstamped --sha u1 fails closed WITHOUT closing s1's PENDING record.
    const refused = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', sha: u1, dryRun: false, ignoreCadence: true });
    expect(refused.action).toBe('failed');
    expect(records(f).find(r => r.sha === s1)?.verdict).toBe('PENDING');
    expect(fake.dispatches).toHaveLength(0);

    // skip_open_gates leaves s1 PENDING and gates s2 directly.
    const skipped = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', sha: s2, skipOpenGates: true, dryRun: false, ignoreCadence: true });
    expect(skipped.action).toBe('gated');
    expect(skipped.sha).toBe(s2);
    expect(records(f).find(r => r.sha === s1)?.verdict).toBe('PENDING');
    expect(records(f).find(r => r.sha === s2)?.verdict).toBe('GREEN');

    // reconcile_with_sha with valid newer --sha closes absent pre-dispatch PENDING and gates new target.
    const g = fixture();
    const gFake = fakeGh(() => green());
    writeNote(g, makeRecord(g.work, g.c[3]!, g.base, { verdict: 'PENDING', run: null, dispatched_at: null, created_at: new Date(T0).toISOString(), updated_at: new Date(T0).toISOString() }));
    const moved = runGate(envFor(g, gFake.gh, 1), { gate: GATE, label: 'test', sha: g.c[4], dryRun: false, ignoreCadence: true });
    expect(moved.action, moved.lines.join('\n')).toBe('gated');
    expect(moved.sha).toBe(g.c[4]);
    expect(records(g).find(r => r.sha === g.c[3])?.verdict).toBe('INCOMPLETE');
    expect(records(g).find(r => r.sha === g.c[4])?.verdict).toBe('GREEN');
  }, 30_000);

  test('state-machine matrix: red_bisect_running across reconcile_default, --sha, --dry-run, and --skip-open-gates', () => {
    const f = fixture();
    const fake = fakeGh(() => green());
    const runningBisect = {
      state: 'running' as const, cases: ['case-a'], good: f.base, bad: f.c[3]!, first_bad: null,
      spend_cap: 40, spent_usd: 0, detail: 'in progress', rounds: [],
    };
    writeNote(f, makeRecord(f.work, f.c[3]!, f.base, {
      verdict: 'RED', red_cases: ['case-a'], run: { id: 910, url: 'https://github.com/o/r/actions/runs/910' },
      dispatched_at: new Date(T0).toISOString(), bisect: runningBisect,
    }));

    // dry_run targeting same commit c[3] returns dry-run (not skipped) and writes nothing.
    const drySame = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', sha: f.c[3], dryRun: true, ignoreCadence: true });
    expect(drySame.action).toBe('dry-run');
    expect(drySame.sha).toBe(f.c[3]);
    expect(drySame.lines.join('\n')).toContain('would resume bisect');

    // dry_run targeting newer commit c[4] returns dry-run naming open gate c[3].
    const dryMoved = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', dryRun: true, ignoreCadence: true });
    expect(dryMoved.action).toBe('dry-run');
    expect(dryMoved.sha).toBe(f.c[3]);

    // skip_open_gates bypasses running bisect on c[3] and gates c[4] directly.
    const bypassed = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', sha: f.c[4], skipOpenGates: true, dryRun: false, ignoreCadence: true });
    expect(bypassed.action).toBe('gated');
    expect(bypassed.sha).toBe(f.c[4]);
    expect(records(f).find(r => r.sha === f.c[3])?.bisect?.state).toBe('running');

    // reconcile_with_sha without skipOpenGates resumes bisect on c[3] first (even with --sha c[4]).
    const resumed = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', sha: f.c[4], dryRun: false, ignoreCadence: true });
    expect(resumed.sha).toBe(f.c[3]);
    expect(records(f).find(r => r.sha === f.c[3])?.bisect?.state).not.toBe('running');

    // reconcile_default (no --sha) resumes running bisect on c[3] before gating moved main.
    const g = fixture();
    const gFake = fakeGh(() => green());
    writeNote(g, makeRecord(g.work, g.c[3]!, g.base, {
      verdict: 'RED', red_cases: ['case-a'], run: { id: 911, url: 'https://github.com/o/r/actions/runs/911' },
      dispatched_at: new Date(T0).toISOString(),
      bisect: { ...runningBisect, good: g.base, bad: g.c[3]! },
    }));
    const resumedDefault = runGate(envFor(g, gFake.gh, 1), { gate: GATE, label: 'test', dryRun: false, ignoreCadence: true });
    expect(resumedDefault.sha).toBe(g.c[3]);
    expect(records(g).find(r => r.sha === g.c[3])?.bisect?.state).not.toBe('running');
  }, 30_000);

  test('state-machine matrix: incomplete_dispatch_unconfirmed across --sha, --dry-run, and --skip-open-gates', () => {
    const f = fixture();
    const fake = fakeGh(() => green());
    const unconfirmed = makeRecord(f.work, f.c[3]!, f.base, {
      verdict: 'INCOMPLETE', incomplete_reason: 'dispatch_unconfirmed', detail: 'dispatch confirmation timed out',
      run: null, dispatched_at: new Date(T0).toISOString(),
    });
    writeNote(f, unconfirmed);

    // dry_run with --sha c[3] reports late-run check without dispatching.
    const dry = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', sha: f.c[3], dryRun: true, ignoreCadence: true });
    expect(dry.action).toBe('dry-run');
    expect(dry.sha).toBe(f.c[3]);
    expect(fake.dispatches).toHaveLength(0);

    // Make a late run available BEFORE calling skipOpenGates so skipOpenGates proves it ignores late-run adoption.
    const lateRun: Run = { id: 920, status: 'completed', conclusion: 'success', head_sha: f.c[3]!, display_title: 'E2E Evals [eval-bg ' + unconfirmed.nonce + ']', html_url: 'https://github.com/o/r/actions/runs/920', run_attempt: 1 };
    fake.runs.push(lateRun);
    fake.artifacts.set(920, report('GREEN'));

    // skip_open_gates skips late-run adoption on c[3] and gates c[4] directly.
    const skipped = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', sha: f.c[4], skipOpenGates: true, dryRun: false, ignoreCadence: true });
    expect(skipped.action).toBe('gated');
    expect(skipped.sha).toBe(f.c[4]);
    expect(records(f).find(r => r.sha === f.c[3])).toMatchObject({ verdict: 'INCOMPLETE', incomplete_reason: 'dispatch_unconfirmed' });
    expect(records(f).find(r => r.sha === f.c[4])?.verdict).toBe('GREEN');

    // reconcile_with_sha adopts the late run on c[3] even when --sha c[4] is passed.
    const adopted = runGate(envFor(f, fake.gh, 1), { gate: GATE, label: 'test', sha: f.c[4], dryRun: false, ignoreCadence: true });
    expect(adopted.action, adopted.lines.join('\n')).toBe('gated');
    expect(adopted.sha).toBe(f.c[3]);
    expect(records(f).find(r => r.sha === f.c[3])?.verdict).toBe('GREEN');
  }, 30_000);
});

describe('releaseRecords: batched cat-file framing, invocation count, parity, and partial-clone hydration', () => {
  const hex = (s: string) => createHash('sha1').update(s).digest('hex');
  const frameBlob = (oid: string, body: string | Buffer, type = 'blob') => {
    const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    return Buffer.concat([Buffer.from(`${oid} ${type} ${payload.length}\n`, 'utf8'), payload, Buffer.from('\n', 'utf8')]);
  };
  const makeRec = (repoKey: string, idx: number, extra: Partial<ReleaseRecord> = {}): ReleaseRecord => ({
    schema: 1,
    kind: 'release',
    repo_key: repoKey,
    sha: hex('commit-' + idx),
    tree: hex('tree-' + idx),
    branch: 'main',
    stable: hex('base'),
    since: hex('base'),
    nonce: 'gate.backstop-' + idx,
    attempts: 1,
    run: { id: 1000 + idx, url: 'https://github.com/o/r/actions/runs/' + (1000 + idx) },
    verdict: 'GREEN',
    red_cases: [],
    flaky: [],
    cost_usd: 12.5,
    detail: 'ok',
    bisect: null,
    created_at: new Date(Date.UTC(2026, 11, 1) + idx * 60_000).toISOString(),
    updated_at: new Date(Date.UTC(2026, 11, 1) + idx * 60_000).toISOString(),
    ...extra,
  });

  // Value: protects=releaseRecords reads 3,087 notes in a single git cat-file --batch call instead of 3,087 per-note subprocesses, and chunks above RELEASE_NOTES_BATCH_MAX_OIDS to bound memory;
  // fails_when=releaseRecords regresses to per-blob git cat-file spawns or exceeds chunk caps; why_new=deterministic invocation-count regression guard; seam=stubbed Git runner; no_claim=wall-clock timing
  test('stubbed invocation count: 3,087 note entries execute in exactly 1 cat-file --batch call (and chunk cleanly above cap)', () => {
    const repoKey = 'repo-key-batch';
    const total = 3_087;
    const oids: string[] = [];
    const bodies = new Map<string, string>();
    const listLines: string[] = [];
    for (let i = 0; i < total; i++) {
      const blob = hex('blob-' + i);
      const target = hex('target-' + i);
      oids.push(blob);
      listLines.push(`${blob} ${target}`);
      if (i === 17 || i === 1_500 || i === 3_086) {
        bodies.set(blob, JSON.stringify(makeRec(repoKey, i)));
      } else {
        bodies.set(blob, JSON.stringify({ schema: 1, kind: 'ready', repo_key: repoKey, pr: String(i) }));
      }
    }

    const calls: string[][] = [];
    const stubGit: Git = (args, opts) => {
      calls.push(args);
      if (args[0] === 'notes' && args.includes('list')) return { ok: true, out: listLines.join('\n') };
      if (args[0] === 'cat-file' && args.includes('--batch')) {
        const req = (opts?.input ?? '').split('\n').filter(Boolean);
        return { ok: true, out: '', buf: Buffer.concat(req.map(id => frameBlob(id, bodies.get(id)!))) };
      }
      throw new Error('unexpected git call: ' + args.join(' '));
    };

    const res = releaseRecords(stubGit, repoKey);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const catCalls = calls.filter(a => a[0] === 'cat-file');
    expect(catCalls).toHaveLength(1);
    expect(catCalls[0]).toEqual(['cat-file', '--batch', '--buffer']);
    expect(calls.filter(a => a[0] === 'cat-file' && a[1] === 'blob')).toHaveLength(0);
    expect(res.records.map(r => r.sha)).toEqual([hex('commit-3086'), hex('commit-1500'), hex('commit-17')]);

    // Above RELEASE_NOTES_BATCH_MAX_OIDS, chunking bounds memory into ceil(N / cap) calls.
    const overCap = RELEASE_NOTES_BATCH_MAX_OIDS + 5;
    const overLines: string[] = [];
    const overBodies = new Map<string, string>();
    for (let i = 0; i < overCap; i++) {
      const blob = hex('over-blob-' + i);
      overLines.push(`${blob} ${hex('over-target-' + i)}`);
      overBodies.set(blob, i === overCap - 1 ? JSON.stringify(makeRec(repoKey, 9999)) : '{}');
    }
    const overCalls: string[][] = [];
    const overGit: Git = (args, opts) => {
      overCalls.push(args);
      if (args[0] === 'notes' && args.includes('list')) return { ok: true, out: overLines.join('\n') };
      if (args[0] === 'cat-file' && args.includes('--batch')) {
        const req = (opts?.input ?? '').split('\n').filter(Boolean);
        return { ok: true, out: '', buf: Buffer.concat(req.map(id => frameBlob(id, overBodies.get(id)!))) };
      }
      throw new Error('unexpected git call: ' + args.join(' '));
    };
    const overRes = releaseRecords(overGit, repoKey);
    expect(overRes.ok).toBe(true);
    if (!overRes.ok) return;
    expect(overCalls.filter(a => a[0] === 'cat-file')).toHaveLength(2);
    expect(overRes.records).toHaveLength(1);
    expect(overRes.records[0]!.sha).toBe(hex('commit-9999'));
  });

  // Value: protects=byte-exact framing handles empty blobs, repeated OIDs, UTF-8 multibyte text, embedded newlines/fake batch headers, and malformed JSON with exact parity against sequential cat-file blob reads;
  // fails_when=UTF-16 string slicing corrupts multibyte payloads, fake headers desync framing, or repeated/empty/malformed blobs diverge from sequential reads;
  // why_new=cat-file --batch introduces framing complexity not present in per-blob reads; seam=real git bare origin + clone; no_claim=network promisor latency
  test('parity proof against sequential cat-file blob on real git notes: empty, repeated, multibyte UTF-8, embedded newlines, fake headers, and malformed JSON', () => {
    const f = fixture();
    const key = repoIdentity(f.work).key;
    const addRawNote = (targetLabel: string, rawBody: string) => {
      const targetOid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: f.seed, input: targetLabel, encoding: 'utf8', timeout: 30_000 }).trim();
      const blobOid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: f.seed, input: rawBody, encoding: 'utf8', timeout: 30_000 }).trim();
      // Attach exact raw blob via git notes add -C (preserves empty blobs and raw trailing newlines without stripspace).
      git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-C', blobOid, targetOid);
      return blobOid;
    };

    const recNormal = makeRec(key, 1, { detail: 'normal note' });
    const recMultibyte = makeRec(key, 2, { detail: 'café — 日本語 ✓ 🚀 multibyte', flaky: ['case-é-日本語'] });
    const recEmbedded = makeRec(key, 3, { detail: `line1\n${hex('fake')} blob 12\n{"kind":"release"}\nline2` });
    const recRepeated = makeRec(key, 4, { detail: 'repeated blob payload' });
    const recOtherRepo = makeRec('different-repo-key', 5, { detail: 'wrong repo' });

    addRawNote('t-empty', '');
    addRawNote('t-malformed', '{"kind":"release",');
    addRawNote('t-raw-fake-header', `${hex('fake2')} blob 5\nhello\n`);
    addRawNote('t-normal', JSON.stringify(recNormal));
    addRawNote('t-multibyte', JSON.stringify(recMultibyte) + '\n');
    addRawNote('t-embedded', JSON.stringify(recEmbedded, null, 2));
    const repBlob1 = addRawNote('t-repeat-a', JSON.stringify(recRepeated));
    const repBlob2 = addRawNote('t-repeat-b', JSON.stringify(recRepeated));
    expect(repBlob1).toBe(repBlob2);
    addRawNote('t-other-repo', JSON.stringify(recOtherRepo));
    addRawNote('t-other-kind', JSON.stringify({ schema: 1, kind: 'ready', repo_key: key, pr: '42' }));
    git(f.seed, 'push', '-q', 'origin', NOTES_REF);
    git(f.work, 'fetch', '-q', 'origin', '+' + NOTES_REF + ':' + NOTES_REF);

    // Reference sequential per-note reader (the exact legacy behavior).
    const listed = git(f.work, 'notes', '--ref=' + NOTES_REF, 'list');
    const expected: ReleaseRecord[] = [];
    for (const line of listed.split('\n')) {
      const blob = line.trim().split(/\s+/)[0];
      if (!blob) continue;
      const body = execFileSync('git', ['cat-file', 'blob', blob], { cwd: f.work, encoding: 'utf8', timeout: 30_000 });
      try {
        const r = JSON.parse(body) as ReleaseRecord;
        if (r?.kind === 'release' && r.repo_key === key && /^[0-9a-f]{40}$/.test(r.sha)) expected.push(r);
      } catch { continue; }
    }
    expected.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''));

    const actual = releaseRecords(gitIn(f.work), key);
    expect(actual.ok, actual.ok ? '' : actual.error).toBe(true);
    if (!actual.ok) return;
    expect(actual.records).toEqual(expected);
    expect(actual.records).toHaveLength(5);
    expect(actual.records.find(r => r.sha === recMultibyte.sha)?.detail).toBe('café — 日本語 ✓ 🚀 multibyte');
    expect(actual.records.find(r => r.sha === recEmbedded.sha)?.detail).toBe(recEmbedded.detail);
    // Repeated OIDs emit distinct cloned objects, not aliased references.
    const reps = actual.records.filter(r => r.sha === recRepeated.sha);
    expect(reps).toHaveLength(2);
    expect(reps[0]).not.toBe(reps[1]);
  }, 30_000);

  // Value: protects=every protocol anomaly in git cat-file --batch fails closed instead of returning partial or corrupted records;
  // fails_when=identity mismatch, non-blob object, bad size, truncation, missing terminator, trailing bytes, or bad list OID passes silently;
  // why_new=strict framing checks are essential to keep release holds fail-closed; seam=stubbed Git runner; no_claim=git binary bugs
  test('fail-closed protocol verification rejects missing, wrong-oid, wrong-type, bad-size, truncated, unterminated, trailing-bytes, and invalid-oid inputs', () => {
    const repoKey = 'repo-fail-closed';
    const b1 = hex('b1');
    const b2 = hex('b2');
    const valid1 = frameBlob(b1, JSON.stringify(makeRec(repoKey, 1)));
    const valid2 = frameBlob(b2, JSON.stringify(makeRec(repoKey, 2)));
    const runWith = (listOut: string, batchBuf: Buffer) => {
      const g: Git = (args) => {
        if (args[0] === 'notes' && args.includes('list')) return { ok: true, out: listOut };
        if (args[0] === 'cat-file' && args.includes('--batch')) return { ok: true, out: '', buf: batchBuf };
        throw new Error('unexpected: ' + args.join(' '));
      };
      return releaseRecords(g, repoKey);
    };
    const twoList = `${b1} ${hex('t1')}\n${b2} ${hex('t2')}`;

    expect(runWith(`not-an-oid ${hex('t1')}`, Buffer.alloc(0))).toMatchObject({ ok: false, error: expect.stringContaining('invalid object id') });
    expect(runWith(twoList, Buffer.concat([valid1, Buffer.from(`${b2} missing\n`)]))).toMatchObject({ ok: false, error: expect.stringContaining('missing object') });
    expect(runWith(twoList, Buffer.concat([valid2, valid1]))).toMatchObject({ ok: false, error: expect.stringContaining('unexpected object') });
    expect(runWith(twoList, Buffer.concat([valid1, frameBlob(b2, 'tree-data', 'tree')]))).toMatchObject({ ok: false, error: expect.stringContaining('expected blob, got tree') });
    expect(runWith(twoList, Buffer.from(`${b1} blob -5\n`))).toMatchObject({ ok: false, error: expect.stringContaining('invalid blob size') });
    expect(runWith(twoList, Buffer.from(`${b1} blob 999999999999999999999\n`))).toMatchObject({ ok: false, error: expect.stringContaining('invalid blob size') });
    expect(runWith(twoList, Buffer.from(`${b1} blob 10\nshort`))).toMatchObject({ ok: false, error: expect.stringContaining('truncated blob body') });
    expect(runWith(twoList, Buffer.from(`${b1} blob 2\nabX`))).toMatchObject({ ok: false, error: expect.stringContaining('missing record terminator') });
    expect(runWith(twoList, valid1)).toMatchObject({ ok: false, error: expect.stringContaining('truncated batch output') });
    expect(runWith(twoList, Buffer.from(`${b1} blob 0`))).toMatchObject({ ok: false, error: expect.stringContaining('truncated batch header') });
    expect(runWith(twoList, Buffer.from(`${b1} badheader\n`))).toMatchObject({ ok: false, error: expect.stringContaining('malformed batch header') });
    expect(runWith(twoList, Buffer.concat([valid1, valid2, Buffer.from('extra')]))).toMatchObject({ ok: false, error: expect.stringContaining('unexpected trailing bytes') });
  });

  // Value: protects=fetchNotes hydrates note blobs in bulk on partial clones (filter: blob:none) both on fresh clones and when NOTES_REMOTE_REF was previously fetched without blobs;
  // fails_when=fetchNotes inherits remote.origin.partialclonefilter=blob:none and forces per-blob promisor fetches during releaseRecords;
  // why_new=actions/checkout in release-gate.yml uses filter: blob:none; seam=local bare origin with uploadpack.allowFilter=true; no_claim=GitHub HTTPS latency
  test('fetchNotes hydrates note blobs in bulk on --filter=blob:none partial clones (fresh and pre-fetched) without clobbering partialclonefilter', () => {
    const f = fixture();
    git(f.origin, 'config', 'uploadpack.allowFilter', 'true');
    git(f.origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const key = repoIdentity(f.work).key;
    for (let i = 0; i < 6; i++) {
      const target = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: f.seed, input: 'partial-note-' + i, encoding: 'utf8', timeout: 30_000 }).trim();
      git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify(makeRec(key, i)), target);
    }
    git(f.seed, 'push', '-q', 'origin', NOTES_REF);

    // Path A: fresh --filter=blob:none partial clone -> fetchNotes hydrates all blobs in one --no-filter fetch.
    const originUrl = pathToFileURL(f.origin).href;
    const partialA = path.join(f.root, 'partial-a');
    git(f.root, 'clone', '-q', '--filter=blob:none', originUrl, partialA);
    const fetchedA = fetchNotes(partialA, 'origin');
    expect(fetchedA.ok, fetchedA.detail).toBe(true);
    const missingA = git(partialA, 'rev-list', '--objects', '--missing=print', '--no-object-names', '-1', NOTES_REF).split('\n').filter(l => l.startsWith('?'));
    expect(missingA).toEqual([]);
    expect(git(partialA, 'config', '--get', 'remote.origin.partialclonefilter')).toBe('blob:none');
    const recsA = releaseRecords(gitIn(partialA), key);
    expect(recsA.ok, recsA.ok ? '' : recsA.error).toBe(true);
    if (recsA.ok) expect(recsA.records).toHaveLength(6);

    // Path B: pre-existing partial clone whose remote notes ref was already fetched with blob:none -> fetchNotes detects missing blobs and refetches in bulk.
    const partialB = path.join(f.root, 'partial-b');
    git(f.root, 'clone', '-q', '--filter=blob:none', originUrl, partialB);
    git(partialB, 'fetch', '--no-tags', '-q', 'origin', '+' + NOTES_REF + ':refs/notes/gstack-trains-origin');
    const beforeB = git(partialB, 'rev-list', '--objects', '--missing=print', '--no-object-names', '-1', 'refs/notes/gstack-trains-origin').split('\n').filter(l => l.startsWith('?'));
    expect(beforeB.length).toBeGreaterThan(0);
    const fetchedB = fetchNotes(partialB, 'origin');
    expect(fetchedB.ok, fetchedB.detail).toBe(true);
    const afterB = git(partialB, 'rev-list', '--objects', '--missing=print', '--no-object-names', '-1', NOTES_REF).split('\n').filter(l => l.startsWith('?'));
    expect(afterB).toEqual([]);
    expect(git(partialB, 'config', '--get', 'remote.origin.partialclonefilter')).toBe('blob:none');
    const recsB = releaseRecords(gitIn(partialB), key);
    expect(recsB.ok, recsB.ok ? '' : recsB.error).toBe(true);
    if (recsB.ok) expect(recsB.records).toHaveLength(6);
  }, 30_000);

  // Value: protects=releaseRecords recovers from ENOBUFS on oversized multi-OID chunks by splitting in half and retries a single oversized blob at 256 MiB while still failing closed on unrecoverable errors;
  // fails_when=aggregate batch payloads >64 MiB permanently brick releaseRecords or non-overflow git errors silently retry;
  // why_new=ENOBUFS chunk splitting and single-OID 256 MiB fallback protect shared refs/notes/gstack-trains with large non-release notes; seam=stubbed Git runner; no_claim=real 64 MiB allocation
  test('adaptive ENOBUFS recovery splits oversized chunks, retries single oversized blobs at 256 MiB, and fails closed on non-overflow errors', () => {
    const repoKey = 'repo-enobufs';
    const count = 6;
    const listLines: string[] = [];
    const bodies = new Map<string, string>();
    for (let i = 0; i < count; i++) {
      const blob = hex('ov-blob-' + i);
      listLines.push(`${blob} ${hex('ov-target-' + i)}`);
      bodies.set(blob, JSON.stringify(makeRec(repoKey, i)));
    }
    const batchSizes: number[] = [];
    const stubOverflow: Git = (args, opts) => {
      if (args[0] === 'notes' && args.includes('list')) return { ok: true, out: listLines.join('\n') };
      if (args[0] === 'cat-file' && args.includes('--batch')) {
        const req = (opts?.input ?? '').split('\n').filter(Boolean);
        batchSizes.push(req.length);
        if (req.length > 2) return { ok: false, out: 'git: the output may be cut off (ENOBUFS, exit SIGTERM) (SPAWN_OUTPUT_INCOMPLETE)', enobufs: true };
        return { ok: true, out: '', buf: Buffer.concat(req.map(id => frameBlob(id, bodies.get(id)!))) };
      }
      throw new Error('unexpected git call: ' + args.join(' '));
    };
    const res = releaseRecords(stubOverflow, repoKey);
    expect(res.ok, res.ok ? '' : res.error).toBe(true);
    if (!res.ok) return;
    expect(res.records).toHaveLength(count);
    // 6 -> ENOBUFS -> splits into 3 (ENOBUFS -> 1 + 2) and 3 (ENOBUFS -> 1 + 2).
    expect(batchSizes).toEqual([6, 3, 1, 2, 3, 1, 2]);

    // Single oversized blob >64 MiB retries once at 256 MiB; exceeding 256 MiB still fails closed.
    const bigBlob = hex('big-blob');
    const bigRec = makeRec(repoKey, 99);
    const maxBuffers: Array<number | undefined> = [];
    const stubSingleOk: Git = (args, opts) => {
      if (args[0] === 'notes' && args.includes('list')) return { ok: true, out: `${bigBlob} ${hex('big-target')}` };
      if (args[0] === 'cat-file' && args.includes('--batch')) {
        maxBuffers.push(opts?.maxBuffer);
        if ((opts?.maxBuffer ?? 64 * 1024 * 1024) < 256 * 1024 * 1024) {
          return { ok: false, out: 'ENOBUFS (SPAWN_OUTPUT_INCOMPLETE)', enobufs: true };
        }
        return { ok: true, out: '', buf: frameBlob(bigBlob, JSON.stringify(bigRec)) };
      }
      throw new Error('unexpected: ' + args.join(' '));
    };
    const singleOk = releaseRecords(stubSingleOk, repoKey);
    expect(singleOk.ok).toBe(true);
    expect(maxBuffers).toEqual([undefined, 256 * 1024 * 1024]);

    const stubSingleFail: Git = (args) => {
      if (args[0] === 'notes' && args.includes('list')) return { ok: true, out: `${bigBlob} ${hex('big-target')}` };
      return { ok: false, out: 'ENOBUFS (SPAWN_OUTPUT_INCOMPLETE)', enobufs: true };
    };
    expect(releaseRecords(stubSingleFail, repoKey)).toMatchObject({ ok: false, error: expect.stringContaining('ENOBUFS') });

    // Non-overflow errors never split or retry.
    let errCalls = 0;
    const stubFatal: Git = (args) => {
      if (args[0] === 'notes' && args.includes('list')) return { ok: true, out: listLines.join('\n') };
      errCalls++;
      return { ok: false, out: 'fatal: corrupt object database' };
    };
    expect(releaseRecords(stubFatal, repoKey)).toMatchObject({ ok: false, error: expect.stringContaining('corrupt object database') });
    expect(errCalls).toBe(1);

    // Real spawnSync ENOBUFS verification: gitIn raw mode flags enobufs=true and releaseRecords splits and recovers.
    const fReal = fixture();
    const keyReal = repoIdentity(fReal.work).key;
    const rA = makeRec(keyReal, 10, { detail: 'a'.repeat(500) });
    const rB = makeRec(keyReal, 11, { detail: 'b'.repeat(500) });
    expect(persist(fReal.seed, [rA, rB], { remote: 'origin' }).pushed).toBe(true);
    expect(fetchNotes(fReal.work, 'origin').ok).toBe(true);
    const realGitRunner = gitIn(fReal.work);
    const listedReal = realGitRunner(['notes', `--ref=${NOTES_REF}`, 'list']).out.split('\n').map(l => l.trim().split(/\s+/)[0]).filter(Boolean) as string[];
    const directEnobufs = realGitRunner(['cat-file', '--batch', '--buffer'], { input: listedReal.join('\n') + '\n', raw: true, maxBuffer: 256 });
    expect(directEnobufs.ok).toBe(false);
    expect(directEnobufs.enobufs).toBe(true);
    // Wrap real gitIn with a 1024-byte raw cap (fits 1 note ~850 bytes, overflows 2 notes ~1700 bytes).
    const cappedRealGit: Git = (args, opts) => realGitRunner(args, opts?.raw && opts.maxBuffer === undefined ? { ...opts, maxBuffer: 1024 } : opts);
    const recoveredReal = releaseRecords(cappedRealGit, keyReal);
    expect(recoveredReal.ok, recoveredReal.ok ? '' : recoveredReal.error).toBe(true);
    if (recoveredReal.ok) expect(recoveredReal.records.map(r => r.sha).sort()).toEqual([rA.sha, rB.sha].sort());
  }, 30_000);

  // Value: protects=fetchNotes refreshes fetched after --refetch so concurrent pushes to origin are merged and forgetNotes cannot destroy them, and fails closed when rev-list or --refetch fails;
  // fails_when=stale fetched OID skips merging C2 and allows forgetNotes --force-with-lease to overwrite C2, or hydration errors return ok: true;
  // why_new=catches concurrent-advance data loss and both new hydration error branches; seam=real partial clone + narrow PATH git shim; no_claim=Windows bash shim (POSIX-only)
  test.skipIf(process.platform === 'win32')('fetchNotes refreshes fetched after --refetch on concurrent advance (protecting forgetNotes) and fails closed on hydration errors', () => {
    const f = fixture();
    git(f.origin, 'config', 'uploadpack.allowFilter', 'true');
    git(f.origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const originUrl = pathToFileURL(f.origin).href;
    const key = repoIdentity(f.work).key;
    const rec1 = makeRec(key, 1);
    const rec2 = makeRec(key, 2);
    expect(persist(f.seed, [rec1], { remote: 'origin' }).pushed).toBe(true);

    // Seed partial clone with blobless C1 in both NOTES_REMOTE_REF and NOTES_REF.
    const partial = path.join(f.root, 'partial-race');
    git(f.root, 'clone', '-q', '--filter=blob:none', originUrl, partial);
    git(partial, 'fetch', '--no-tags', '-q', 'origin', '+' + NOTES_REF + ':refs/notes/gstack-trains-origin');
    const c1 = git(partial, 'rev-parse', 'refs/notes/gstack-trains-origin');
    git(partial, 'update-ref', NOTES_REF, c1);

    // Resolve the real git binary outside any PATH wrapper, and restore PATH inside each shim to avoid recursion.
    const execPathGit = path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8', timeout: 10_000 }).trim(), 'git');
    const realGit = fs.existsSync(execPathGit) ? execPathGit : execFileSync('which', ['git'], { encoding: 'utf8', timeout: 10_000 }).trim();
    const marker = path.join(f.root, 'advanced.flag');
    const shimDir = path.join(f.root, 'git-shim');
    fs.mkdirSync(shimDir, { recursive: true });
    const shim = path.join(shimDir, 'git');
    const pushScript = path.join(f.root, 'push-rec2.sh');
    // Pre-write rec2 on seed (unpushed) so the shim just runs git push when --refetch fires.
    expect(persist(f.seed, [rec2], { push: false }).pushed).toBe(false);
    const prevPath = process.env.PATH ?? '';
    const qPrevPath = prevPath.replace(/'/g, "'\\''");
    fs.writeFileSync(pushScript, `#!/usr/bin/env bash\nset -e\nPATH='${qPrevPath}' "${realGit}" -C "${f.seed}" push -q origin "${NOTES_REF}:${NOTES_REF}"\n`, { mode: 0o755 });
    try {
      // 1. Concurrent push between initial fetch and --refetch: fetchNotes must merge C2, and forgetNotes(rec1) must preserve rec2 on origin.
      fs.writeFileSync(shim, `#!/usr/bin/env bash
for a in "$@"; do
  if [ "$a" = "--refetch" ] && [ ! -f "${marker}" ]; then
    touch "${marker}"
    PATH='${qPrevPath}' "${pushScript}"
    break
  fi
done
PATH='${qPrevPath}' exec "${realGit}" "$@"
`, { mode: 0o755 });
      process.env.PATH = `${shimDir}:${prevPath}`;
      const fetched = fetchNotes(partial, 'origin');
      expect(fetched.ok, fetched.detail).toBe(true);
      const recsAfter = releaseRecords(gitIn(partial), key);
      expect(recsAfter.ok).toBe(true);
      if (recsAfter.ok) expect(recsAfter.records.map(r => r.sha).sort()).toEqual([rec1.sha, rec2.sha].sort());
      // Remove rec1 via forgetNotes; rec2 MUST survive on origin.
      const forgotten = forgetNotes(partial, [noteName(rec1)], 'origin');
      expect(forgotten.pushed, forgotten.detail).toBe(true);
      process.env.PATH = prevPath;
      const verifyDir = path.join(f.root, 'verify-after-forget');
      git(f.root, 'clone', '-q', originUrl, verifyDir);
      expect(fetchNotes(verifyDir, 'origin').ok).toBe(true);
      const onOrigin = releaseRecords(gitIn(verifyDir), key);
      expect(onOrigin.ok).toBe(true);
      if (onOrigin.ok) expect(onOrigin.records.map(r => r.sha)).toEqual([rec2.sha]);

      // 2. Negative path: rev-list --missing=print failure fails closed without advancing NOTES_REF.
      const partialFailRev = path.join(f.root, 'partial-fail-rev');
      git(f.root, 'clone', '-q', '--filter=blob:none', originUrl, partialFailRev);
      git(partialFailRev, 'fetch', '--no-tags', '-q', 'origin', '+' + NOTES_REF + ':refs/notes/gstack-trains-origin');
      fs.writeFileSync(shim, `#!/usr/bin/env bash
if [ "$1" = "rev-list" ]; then echo "fatal: simulated rev-list failure" >&2; exit 128; fi
PATH='${qPrevPath}' exec "${realGit}" "$@"
`, { mode: 0o755 });
      process.env.PATH = `${shimDir}:${prevPath}`;
      const revFail = fetchNotes(partialFailRev, 'origin');
      expect(revFail.ok).toBe(false);
      expect(revFail.detail).toContain('rev-list');
      process.env.PATH = prevPath;
      expect(gitIn(partialFailRev)(['rev-parse', '--verify', '--quiet', NOTES_REF]).ok).toBe(false);

      // 3. Negative path: fetch --refetch failure fails closed without advancing NOTES_REF.
      fs.writeFileSync(shim, `#!/usr/bin/env bash
for a in "$@"; do
  if [ "$a" = "--refetch" ]; then echo "fatal: simulated refetch failure" >&2; exit 128; fi
done
PATH='${qPrevPath}' exec "${realGit}" "$@"
`, { mode: 0o755 });
      process.env.PATH = `${shimDir}:${prevPath}`;
      const rfFail = fetchNotes(partialFailRev, 'origin');
      expect(rfFail.ok).toBe(false);
      expect(rfFail.detail).toContain('--refetch');
      process.env.PATH = prevPath;
      expect(gitIn(partialFailRev)(['rev-parse', '--verify', '--quiet', NOTES_REF]).ok).toBe(false);
    } finally {
      process.env.PATH = prevPath;
    }
  }, 30_000);
});
