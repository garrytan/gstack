/**
 * release-cut (free): the stable release picks the newest green commit on
 * main's first-parent history, tags it v<VERSION>, fast-forwards stable and
 * publishes notes from the CHANGELOG headlines; a hotfix --ref promotes a
 * named main commit; stable never moves backwards; a frozen queue, a pending
 * check run or a red one keeps a commit out; a cut that stopped half-way is
 * finished by the next run (crew/docs/release-cut.md).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { PR303, PR303_RERUN_PASSED, ciRest, ciShimCases, type CiAtCommit } from '../../test/helpers/ci-attempts-fixture';
import { gitFixtureTemplate, rebindGitDir } from '../../test/helpers/git-fixture-template';
import {
  BACKSTOP_CHECK, CUT_WORKFLOW, FLOOR_HOURS, NEVER_GATING_WORKFLOWS, NOTES_CAP, NOTES_REF, REQUIRED_CHECK, RETIRED_NEVER_GATING_WORKFLOWS, SCHEDULED_GRACE_HOURS, changelogEntries, compareVersions, cutRelease, describePlan, floorStatus,
  gateVerdict, gitIn, planDaily, planRelease, readTrainNotes, releaseName, releaseNotes, sanitizeReason, stableMovedAt, verifyRegression, verifySecurity, type Gh, type Git, type TrainEvidence,
} from '../scripts/release-cut';
import { changeLine, changeSources, changesIn, type NotesSources } from '../scripts/release-notes';
import { BENCHMARK, waiverFromTag } from '../lib/release-benchmark';
import { incidentChecks, incidentCommand, incidentGateCount, incidentSpan, previewIncident, publicationRecord, type Candidate } from '../lib/incident-20261213';
import { repoIdentity } from '../lib/ship-queue-train-record';

const bases: string[] = [];
// A cut made a moment ago clears the 72-hour floor at this clock.
const pastFloor = () => Date.now() + (FLOOR_HOURS + 1) * 3_600_000;
// The CLI reads GITHUB_EVENT_NAME (schedule grace) and GITHUB_ACTIONS (annotations); a test sets them itself, never inherits the runner's.
function cliEnv(shim: string, extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, PATH: shim + path.delimiter + process.env.PATH };
  for (const k of ['GITHUB_EVENT_NAME', 'GITHUB_ACTIONS', 'GITHUB_STEP_SUMMARY']) delete env[k];
  return { ...env, ...extra };
}
afterEach(() => { for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } }).trim();
}

type CheckRun = { name: string; status: string; conclusion: string | null };
interface State { checks: Record<string, CheckRun[]>; released: Set<string>; createFails?: string; calls: string[][]; api?: Record<string, unknown> }

const GREEN: CheckRun[] = [{ name: REQUIRED_CHECK, status: 'completed', conclusion: 'success' }, { name: BACKSTOP_CHECK, status: 'completed', conclusion: 'success' }, { name: 'typecheck', status: 'completed', conclusion: 'success' }];
const backstop = (status: string, conclusion: string | null): CheckRun[] => [...GREEN.filter(c => c.name !== BACKSTOP_CHECK), { name: BACKSTOP_CHECK, status, conclusion }];

function fakeGh(state: State): Gh {
  return (args) => {
    state.calls.push(args);
    const api = args[0] === 'api' ? args[args.length - 1]! : '';
    if (api && state.api && api in state.api) return { status: 0, stdout: JSON.stringify(state.api[api]), stderr: '' };
    const m = /commits\/([0-9a-f]+)\/|head_sha=([0-9a-f]+)/.exec(api);
    const sha = m?.[1] ?? m?.[2];
    const listed = sha ? state.api?.['repos/o/r/actions/runs?head_sha=' + sha + '&per_page=100'] as Array<{ workflow_runs?: Array<Record<string, unknown>> }> | undefined : undefined;
    const rest = sha && ciRest(args, { check_runs: state.checks[sha] ?? GREEN, workflow_runs: listed?.flatMap(p => p.workflow_runs ?? []) });
    if (rest) return rest;
    if (api && state.api && api in state.api) return { status: 0, stdout: JSON.stringify(state.api[api]), stderr: '' };
    if (api) return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    if (args[0] === 'release' && args[1] === 'view') return state.released.has(args[2]!) ? { status: 0, stdout: '{}', stderr: '' } : { status: 1, stdout: '', stderr: 'release not found' };
    if (args[0] === 'release' && args[1] === 'create') {
      if (state.createFails === args[2]) return { status: 1, stdout: '', stderr: 'HTTP 502 Bad Gateway' };
      state.released.add(args[2]!); return { status: 0, stdout: 'https://github.com/o/r/releases/tag/' + args[2], stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected gh ' + args.join(' ') };
  };
}

/** Commits a release (VERSION, a CHANGELOG headline, optional files) in seed and pushes it to origin. */
function releaser(seed: string, shas: Record<string, string>) {
  let changelog = fs.existsSync(path.join(seed, 'CHANGELOG.md')) ? fs.readFileSync(path.join(seed, 'CHANGELOG.md'), 'utf8') : '# Changelog\n';
  return (version: string, headline: string, o: { message?: string; files?: Record<string, string> } = {}) => {
    changelog = changelog.replace('# Changelog\n', '# Changelog\n\n## [' + version + '] - 2026-10-2' + version.slice(-1) + '\n\n**' + headline + '**\n\n### Fixed\n- a thing\n');
    fs.writeFileSync(path.join(seed, 'VERSION'), version + '\n');
    fs.writeFileSync(path.join(seed, 'CHANGELOG.md'), changelog);
    for (const [file, text] of Object.entries(o.files ?? {})) fs.writeFileSync(path.join(seed, file), text);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', o.message ?? 'v' + version);
    git(seed, 'push', '-q', 'origin', 'main');
    shas[version] = git(seed, 'rev-parse', 'HEAD');
    return shas[version]!;
  };
}

/** origin with releases 1.0.0..1.0.3 pushed from seed, and work cloned from it; built once for this file, copied per test. */
const template = gitFixtureTemplate({
  prefix: 'gstack-release-cut-',
  build: (base) => {
    const origin = path.join(base, 'origin.git');
    const seed = path.join(base, 'seed');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { timeout: 30_000 });
    fs.mkdirSync(seed);
    git(seed, 'init', '-q', '-b', 'main');
    git(seed, 'remote', 'add', 'origin', origin);
    const shas: Record<string, string> = {};
    const release = releaser(seed, shas);
    release('1.0.0', 'First one.');
    release('1.0.1', 'Second: the updater no longer skips.');
    release('1.0.2', 'Third fixes Windows.');
    release('1.0.3', 'Fourth trims the preamble.');
    execFileSync('git', ['clone', '-q', origin, path.join(base, 'work')], { timeout: 30_000 });
    return shas;
  },
  rebind: (copy, tpl) => { for (const repo of ['seed', 'work']) rebindGitDir(path.join(copy, repo, '.git'), tpl, copy); },
});
afterAll(() => template.dispose());

function fixture() {
  const { root: base, meta } = template.copy();
  bases.push(base);
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const work = path.join(base, 'work');
  const shas: Record<string, string> = { ...meta };
  const release = releaser(seed, shas);
  const refresh = () => { git(work, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*'); git(work, 'fetch', '-q', '--tags', 'origin'); };
  const state: State = { checks: {}, released: new Set(), calls: [] };
  return { base, origin, seed, work, shas, release, refresh, state, gh: fakeGh(state), git: gitIn(work), repo: 'o/r' };
}

describe('release-cut: planning', () => {
  test('the newest green first-parent commit wins; a pending backstop or a red check keeps a commit out and is named', () => {
    const f = fixture();
    f.state.checks[f.shas['1.0.3']!] = backstop('in_progress', null);
    f.state.checks[f.shas['1.0.2']!] = [...GREEN, { name: 'windows-free-tests', status: 'completed', conclusion: 'failure' }];
    const r = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.plan.sha).toBe(f.shas['1.0.1']);
    expect(r.plan.version).toBe('1.0.1');
    expect(r.plan.tag).toBe('v1.0.1');
    expect(r.plan.prevStable).toBeNull();
    expect(r.plan.skipped).toEqual([
      f.shas['1.0.3']!.slice(0, 12) + ': ' + BACKSTOP_CHECK + ' is still running',
      f.shas['1.0.2']!.slice(0, 12) + ': red check runs: windows-free-tests',
    ]);
    expect(r.plan.notes).toContain('First tagged release: the 2 versions;');
    expect(r.plan.notes).toContain('- Second: the updater no longer skips.');
    expect(r.plan.notes).toContain('- First one.');
    expect(r.plan.notes).not.toContain('Third fixes Windows.');
    expect(r.plan.notes).not.toContain('see CHANGELOG');
    const lines = describePlan(r.plan, true);
    expect(lines.some(l => l.startsWith('DRY_RUN:'))).toBe(true);
    expect(lines).toContain('  git push --force-with-lease=refs/heads/stable: origin ' + f.shas['1.0.1'] + ':refs/heads/stable');
  });

  test('a missing free-tests run, a running free-tests run, no backstop check run and a superseded (neutral) backstop are not green', () => {
    const f = fixture();
    const head = f.shas['1.0.3']!;
    f.state.checks[head] = [{ name: 'typecheck', status: 'completed', conclusion: 'success' }];
    f.state.checks[f.shas['1.0.2']!] = [{ name: REQUIRED_CHECK, status: 'in_progress', conclusion: null }];
    f.state.checks[f.shas['1.0.1']!] = GREEN.filter(c => c.name !== BACKSTOP_CHECK);
    const r = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.sha).toBe(f.shas['1.0.0']);
    expect(r.plan.skipped.map(s => s.split(': ')[1])).toEqual(['no free-tests check run', 'free-tests is still running', 'no ' + BACKSTOP_CHECK + ' check run']);
    // A push main moved past before the backstop gated it (train-backstop.ts
    // 'superseded', exit 0) publishes a neutral check run: never green.
    f.state.checks[f.shas['1.0.1']!] = backstop('completed', 'neutral');
    const neutral = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(neutral.ok).toBe(true);
    if (neutral.ok) { expect(neutral.plan.sha).toBe(f.shas['1.0.0']); expect(neutral.plan.skipped[2]).toBe(f.shas['1.0.1']!.slice(0, 12) + ': ' + BACKSTOP_CHECK + ' concluded neutral'); }
  });

  test('no green commit in the window is NO_GREEN_COMMIT with every skip named; an empty window is NOTHING_NEW', () => {
    const f = fixture();
    for (const sha of Object.values(f.shas)) f.state.checks[sha] = backstop('completed', 'failure');
    const r = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('NO_GREEN_COMMIT');
    expect(r.skipped).toHaveLength(4);
    expect(r.skipped![0]).toContain(BACKSTOP_CHECK + ' concluded failure');
    const stale = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: () => Date.now() + 30 * 86_400_000 });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe('NOTHING_NEW');
  });

  // Value: protects=gateVerdict names a failed free-tests run and an unreadable check-runs API as not green, holds a commit with any check run still going as
  // pending, and merges paginated check pages; fails_when=a required-check failure is treated as red-list noise, a gh error reads as green or pending, a queued
  // unrelated check run is read as green, or only the first page of check runs is read; why_new=the planning tests cover missing, running and red runs only,
  // never a failed required run, a gh error, an unrelated running check or a second page; seam=none; no_claim=GitHub's real check-runs payload shape (a fake gh answers; unit only)
  test('gateVerdict: a failed free-tests run, an unreadable check-runs API, an unrelated running check and a paginated check list', () => {
    const checks = (runs: unknown[]): Gh => (args) => {
      if (args.includes('--slurp')) return { status: 0, stdout: JSON.stringify(runs), stderr: '' };
      return ciRest(args, { check_runs: (runs as Array<{ check_runs: Array<Record<string, unknown>> }>).flatMap(p => p.check_runs) }) ?? { status: 1, stdout: '', stderr: 'unexpected gh ' + args.join(' ') };
    };
    const failed = checks([{ check_runs: [{ name: REQUIRED_CHECK, status: 'completed', conclusion: 'failure' }] }]);
    expect(gateVerdict(failed, 'o/r', 'a'.repeat(40))).toEqual({ green: false, why: REQUIRED_CHECK + ' concluded failure', pending: false });
    const unreadable: Gh = () => ({ status: 1, stdout: '', stderr: 'HTTP 403' });
    expect(gateVerdict(unreadable, 'o/r', 'a'.repeat(40))).toEqual({ green: false, why: 'cannot read its check runs', pending: false });
    const garbled: Gh = () => ({ status: 0, stdout: 'not json', stderr: '' });
    expect(gateVerdict(garbled, 'o/r', 'a'.repeat(40))).toEqual({ green: false, why: 'cannot read its check runs', pending: false });
    const queued = checks([{ check_runs: [...GREEN, { name: 'slices-report', status: 'queued', conclusion: null }] }]);
    expect(gateVerdict(queued, 'o/r', 'a'.repeat(40))).toEqual({ green: false, why: 'check runs still going: slices-report', pending: true });
    const paged = checks([{ check_runs: [{ name: 'typecheck', status: 'completed', conclusion: 'success' }, { name: BACKSTOP_CHECK, status: 'completed', conclusion: 'success' }] }, { check_runs: [{ name: REQUIRED_CHECK, status: 'completed', conclusion: 'success' }] }]);
    expect(gateVerdict(paged, 'o/r', 'a'.repeat(40))).toEqual({ green: true, via: BACKSTOP_CHECK });
    const pagedRed = checks([{ check_runs: GREEN }, { check_runs: [{ name: 'windows-free-tests', status: 'completed', conclusion: 'timed_out' }] }]);
    expect(gateVerdict(pagedRed, 'o/r', 'a'.repeat(40))).toEqual({ green: false, why: 'red check runs: windows-free-tests', pending: false });
    const cancelled = checks([{ check_runs: [...GREEN, { name: 'quality', status: 'completed', conclusion: 'cancelled' }, { name: 'docs', status: 'completed', conclusion: 'skipped' }] }]);
    expect(gateVerdict(cancelled, 'o/r', 'a'.repeat(40))).toEqual({ green: false, why: 'red check runs: quality', pending: false });
    const skipped = checks([{ check_runs: [...GREEN, { name: 'docs', status: 'completed', conclusion: 'skipped' }] }]);
    expect(gateVerdict(skipped, 'o/r', 'a'.repeat(40))).toEqual({ green: true, via: BACKSTOP_CHECK });
  });

  // Value: protects=the release cut counts a failed check whose rerun attempt created no jobs and a workflow run that failed before any job, as the merge
  // queue does, while a rerun that passed stays releasable; fails_when=gateVerdict reads only GitHub's default (latest-attempt) check-runs list and calls a
  // main commit carrying gstack-evals#303's failures releasable; seam=lib/ci-head-checks.ts (ciAtHead) in gateVerdict, through ciRest's filter=latest/all
  // split; no_claim=GitHub's attempt grouping (the fixture is #4235's recording)
  test('gateVerdict: a failed check hidden behind a rerun attempt with no jobs, and a workflow run that failed with no jobs, are red (gstack-evals#303, GST-2252)', () => {
    const at = (data: CiAtCommit): Gh => args => ciRest(args, { ...data, check_runs: [...GREEN, ...data.check_runs] }) ?? { status: 1, stdout: '', stderr: 'unexpected gh ' + args.join(' ') };
    expect(gateVerdict(at(PR303), 'o/r', 'a'.repeat(40))).toEqual({ green: false, why: 'red check runs: checks, sealed (run 42671854799, no jobs)', pending: false });
    expect(gateVerdict(at(PR303_RERUN_PASSED), 'o/r', 'a'.repeat(40))).toEqual({ green: true, via: BACKSTOP_CHECK });
  });

  test('an active freeze in refs/notes/gstack-trains refuses the cut; a cleared one does not', () => {
    const f = fixture();
    const freeze = { schema: 1, kind: 'freeze', repo_key: 'k', train: 'abc', reason: 'backstop red on 2 cases', created_at: 'x', cleared_at: null };
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-m', JSON.stringify(freeze), 'HEAD');
    git(f.seed, 'push', '-q', 'origin', NOTES_REF);
    const frozen = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(frozen.ok).toBe(false);
    if (!frozen.ok) { expect(frozen.code).toBe('REFUSED'); expect(frozen.message).toContain('queue frozen since train abc: backstop red on 2 cases'); }
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify({ ...freeze, cleared_at: 'y' }), 'HEAD');
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    expect(planRelease({ repo: f.repo, git: f.git, gh: f.gh }).ok).toBe(true);
  });

  // Value: protects=one read of the trains notes ref feeds both gates: a fetch failure other than a missing ref refuses the plan with its message, a
  // missing ref is no freeze and no evidence, a blob that is not JSON, is JSON that is not an object (null, an array, a string, a number), carries a
  // malformed merged[] or a non-string nonce, or is a train without a nonce is skipped while a freeze and a train in the same
  // ref are both read (the freeze still wins over the evidence); fails_when=a fetch error is read as "no notes" and a frozen or ungated main is
  // released, an unparsable note aborts the read, or evidence from a later note is lost once a freeze is seen; why_new=the freeze test covers one
  // readable freeze record only and the evidence tests never mix record kinds or break the fetch; seam=none; no_claim=a real origin outage
  test('readTrainNotes: a fetch error refuses, a missing ref holds nothing, junk notes are skipped, and a freeze beside train evidence still refuses', () => {
    const f = fixture();
    const head = f.shas['1.0.3']!;
    const failing: Git = (args) => (args[0] === 'fetch' ? { ok: false, out: 'fatal: unable to access the remote: Could not resolve host' } : f.git(args));
    const broken = planRelease({ repo: f.repo, git: failing, gh: f.gh });
    expect(broken).toEqual({ ok: false, code: 'REFUSED', message: 'cannot fetch ' + NOTES_REF + ': fatal: unable to access the remote: Could not resolve host' });
    const absent = readTrainNotes(f.git);
    expect([absent.error, absent.freeze, absent.evidence.bySha.size, absent.evidence.byTree.size]).toEqual([null, null, 0, 0]);

    const add = (record: string, on: string) => git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', record, on);
    add('not json {', f.shas['1.0.0']!);
    for (const junk of ['null', '[]', '"train"', '7', JSON.stringify({ kind: 'train', nonce: 'bad1', state: 'green', merged: 'x' }), JSON.stringify({ kind: 'train', nonce: 'bad2', state: 'green', merged: [null, 'y', { sha: 3, tree: ['t'] }, { sha: '', tree: '' }] }), JSON.stringify({ kind: 'train', nonce: 9, state: 'green', merged: [{ sha: f.shas['1.0.0'] }] })]) {
      add(junk, f.shas['1.0.0']!);
      git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
      const read = readTrainNotes(f.git);
      expect([junk, read.error, read.freeze, read.evidence.bySha.size, read.evidence.byTree.size]).toEqual([junk, null, null, 0, 0]);
    }
    add(JSON.stringify({ schema: 1, kind: 'train', state: 'merged', merged: [{ sha: f.shas['1.0.1'], tree: 't1' }] }), f.shas['1.0.1']!);
    add(JSON.stringify({ schema: 1, kind: 'train', nonce: 'ok1', state: 'green', merged: [{ pr: '2' }, { sha: f.shas['1.0.2'] }, { tree: 'tree-only' }] }), f.shas['1.0.2']!);
    add(JSON.stringify({ schema: 1, kind: 'freeze', train: 'ok1', reason: 'backstop red', cleared_at: null }), head);
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    const mixed = readTrainNotes(f.git);
    expect(mixed.error).toBeNull();
    expect(mixed.freeze).toBe('queue frozen since train ok1: backstop red');
    expect([...mixed.evidence.bySha]).toEqual([[f.shas['1.0.2']!, 'ok1']]);
    expect([...mixed.evidence.byTree]).toEqual([['tree-only', 'ok1']]);
    f.state.checks[f.shas['1.0.2']!] = backstop('completed', 'neutral');
    const frozen = planRelease({ repo: f.repo, ref: f.shas['1.0.2'], git: f.git, gh: f.gh });
    expect(frozen).toEqual({ ok: false, code: 'REFUSED', message: 'queue frozen since train ok1: backstop red' });
    add(JSON.stringify({ schema: 1, kind: 'freeze', train: 'ok1', reason: 'backstop red', cleared_at: 'y' }), head);
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    const thawed = planRelease({ repo: f.repo, ref: f.shas['1.0.2'], git: f.git, gh: f.gh });
    expect(thawed.ok, JSON.stringify(thawed)).toBe(true);
    if (thawed.ok) expect(thawed.plan.via).toBe('train ok1');
  });

  // Value: protects=failed git notes list or cat-file blob after a successful fetch refuses the release cut (nonzero in CLI, zero release advancement)
  // instead of returning empty records and silently dropping an active RED release hold, while empty refs and unrelated notes still pass;
  // fails_when=notes list error or cat-file blob error falls through as no freeze and admits a commit via main-backstop;
  // why_new=the existing readTrainNotes test breaks fetch only and tests junk JSON blobs whose cat-file succeeded; seam=wrapped Git runner and CLI git/gh PATH shims; no_claim=real git object corruption
  test('readTrainNotes: failed git notes list or cat-file blob after a successful fetch refuses the cut; empty refs and unrelated notes still pass', () => {
    const f = fixture();
    const redRecord = { schema: 1, kind: 'release', repo_key: 'k', sha: f.shas['1.0.2']!, verdict: 'RED', run: { id: 41, url: 'u' }, red_cases: ['case-a'], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify(redRecord), f.shas['1.0.2']!);
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify({ kind: 'unrelated', note: 'hello' }), f.shas['1.0.1']!);
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    const redBlob = git(f.seed, 'notes', '--ref=' + NOTES_REF, 'list', f.shas['1.0.2']!);

    const baseline = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(baseline.ok).toBe(false);
    if (!baseline.ok) { expect(baseline.code).toBe('REFUSED'); expect(baseline.message).toContain('release gate red on ' + f.shas['1.0.2']!.slice(0, 12)); }

    let listFetches = 0;
    const failList: Git = (args) => {
      if (args[0] === 'fetch') { const r = f.git(args); if (r.ok) listFetches++; return r; }
      if (args[0] === 'notes' && args.includes('list')) return { ok: false, out: 'fatal: corrupt notes tree' };
      return f.git(args);
    };
    const listedErr = readTrainNotes(failList);
    expect(listFetches).toBe(1);
    expect(listedErr.ok).toBe(false);
    expect(listedErr.freeze).toBeNull();
    expect(listedErr.error).toBe('cannot list ' + NOTES_REF + ': fatal: corrupt notes tree');
    const refusedList = planRelease({ repo: f.repo, git: failList, gh: f.gh });
    expect(refusedList).toEqual({ ok: false, code: 'REFUSED', message: 'cannot list ' + NOTES_REF + ': fatal: corrupt notes tree' });
    expect(git(f.origin, 'for-each-ref', 'refs/heads/stable')).toBe('');
    expect(f.state.calls.some(c => c[0] === 'release' && c[1] === 'create')).toBe(false);

    let catFetches = 0;
    const failCat: Git = (args) => {
      if (args[0] === 'fetch') { const r = f.git(args); if (r.ok) catFetches++; return r; }
      if (args[0] === 'cat-file' && args[1] === 'blob' && args[2] === redBlob) return { ok: false, out: 'fatal: missing blob object ' + redBlob };
      return f.git(args);
    };
    const catErr = readTrainNotes(failCat);
    expect(catFetches).toBe(1);
    expect(catErr.ok).toBe(false);
    expect(catErr.freeze).toBeNull();
    expect(catErr.error).toContain('cannot read note ' + redBlob.slice(0, 12) + ' in ' + NOTES_REF + ': fatal: missing blob object');
    const refusedCat = planRelease({ repo: f.repo, git: failCat, gh: f.gh });
    expect(refusedCat.ok).toBe(false);
    if (!refusedCat.ok) { expect(refusedCat.code).toBe('REFUSED'); expect(refusedCat.message).toContain('cannot read note ' + redBlob.slice(0, 12)); }
    expect(git(f.origin, 'for-each-ref', 'refs/heads/stable')).toBe('');
    expect(f.state.calls.some(c => c[0] === 'release' && c[1] === 'create')).toBe(false);

    if (process.platform !== 'win32') {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8', timeout: 10_000 }).trim();
      const origPath = (process.env.PATH ?? '').replace(/'/g, "'\\''");
      const shim = path.join(f.base, 'shim-notes-err');
      fs.mkdirSync(shim);
      fs.writeFileSync(path.join(shim, 'gh'), '#!/usr/bin/env bash\ncase "$*" in\n' + ciShimCases(GREEN) + '  *) exit 1 ;;\nesac\n', { mode: 0o755 });
      const runCli = (gitBody: string, ...args: string[]) => {
        fs.writeFileSync(path.join(shim, 'git'), '#!/usr/bin/env bash\n' + gitBody + "\nPATH='" + origPath + "' exec \"" + realGit + '" "$@"\n', { mode: 0o755 });
        return spawnSync(process.execPath, [...bunIsolationArgs(), 'run', path.join(path.resolve(import.meta.dir, '..', '..'), 'crew', 'scripts', 'release-cut.ts'), '--repo', f.repo, ...args],
          { cwd: f.work, encoding: 'utf8', timeout: 60_000, env: cliEnv(shim) });
      };
      const cliList = runCli('if [ "$1" = "notes" ] && [ "$3" = "list" ]; then echo "fatal: corrupt notes tree" >&2; exit 128; fi');
      expect(cliList.status, cliList.stdout + cliList.stderr).toBe(1);
      expect(cliList.stdout.split('\n')[0]).toBe('REFUSED: cannot list ' + NOTES_REF + ': fatal: corrupt notes tree');
      const cliListDry = runCli('if [ "$1" = "notes" ] && [ "$3" = "list" ]; then echo "fatal: corrupt notes tree" >&2; exit 128; fi', '--dry-run');
      expect(cliListDry.status, cliListDry.stdout + cliListDry.stderr).toBe(1);
      const cliCat = runCli('if [ "$1" = "cat-file" ] && [ "$2" = "blob" ] && [ "$3" = "' + redBlob + '" ]; then echo "fatal: missing blob object" >&2; exit 128; fi');
      expect(cliCat.status, cliCat.stdout + cliCat.stderr).toBe(1);
      expect(cliCat.stdout.split('\n')[0]).toContain('REFUSED: cannot read note ' + redBlob.slice(0, 12));
      expect(git(f.origin, 'for-each-ref', 'refs/heads/stable')).toBe('');
      expect(git(f.origin, 'for-each-ref', 'refs/tags')).toBe('');
    }

    // Benign controls: an existing empty notes ref (fetch ok, notes list ok + empty) and unrelated/non-JSON notes still pass.
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'remove', f.shas['1.0.2']!);
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'remove', f.shas['1.0.1']!);
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    const emptyRead = readTrainNotes(f.git);
    expect([emptyRead.ok, emptyRead.error, emptyRead.freeze]).toEqual([true, null, null]);
    expect(planRelease({ repo: f.repo, git: f.git, gh: f.gh }).ok).toBe(true);

    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', 'plain text note', f.shas['1.0.0']!);
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify({ kind: 'unrelated', value: 1 }), f.shas['1.0.1']!);
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    const unrelatedRead = readTrainNotes(f.git);
    expect([unrelatedRead.ok, unrelatedRead.error, unrelatedRead.freeze]).toEqual([true, null, null]);
    expect(planRelease({ repo: f.repo, git: f.git, gh: f.gh }).ok).toBe(true);
  }, 30_000);

  test('GST-1133: a backstop freeze left from before release_gate stands until a GREEN release gate on a commit that contains its main; a train freeze ignores the gate', () => {
    const f = fixture();
    const add = (record: unknown, on: string) => { git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify(record), on); git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF); };
    const freeze = { schema: 1, kind: 'freeze', train: 'backstop', reason: 'backstop red', main: { sha: f.shas['1.0.1'] }, cleared_at: null };
    add(freeze, f.shas['1.0.1']!);
    add({ schema: 1, kind: 'release', sha: f.shas['1.0.0'], verdict: 'GREEN', run: { id: 1 } }, f.shas['1.0.0']!);
    expect(readTrainNotes(f.git).freeze).toBe('queue frozen since train backstop: backstop red');
    add({ schema: 1, kind: 'release', sha: f.shas['1.0.2'], verdict: 'GREEN', run: { id: 2 } }, f.shas['1.0.2']!);
    expect(readTrainNotes(f.git).freeze).toBeNull();
    add({ ...freeze, train: 'ok1' }, f.shas['1.0.1']!);
    expect(readTrainNotes(f.git).freeze).toBe('queue frozen since train ok1: backstop red');
  });
});

describe('release-cut: the release gate holds and gates (crew/lib/release-gate.ts records)', () => {
  const release = (sha: string, verdict: string, run: number) => ({ schema: 1, kind: 'release', repo_key: 'k', sha, verdict, run: { id: run, url: 'u' }, red_cases: verdict === 'RED' ? ['case-a'] : [], created_at: 'x', updated_at: 'x' });
  const note = (f: ReturnType<typeof fixture>, record: unknown, on: string) => {
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify(record), on);
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
  };

  // Value: protects=a red release record is the freeze: every cut is refused while no green gate sits on a later commit that contains the red one,
  // even when every check run is green, and an incomplete gate or a green gate on an older commit does not lift it; fails_when=release-cut releases a
  // commit while the newest release gate is red, a green record anywhere clears the hold, or an INCOMPLETE gate clears it; why_new=the freeze tests know
  // only the train freeze record; seam=none; no_claim=real refs/notes/gstack-trains content (fixture records shaped like ReleaseRecord)
  test('a red release record refuses the cut; only a green gate on a later commit lifts it', () => {
    const f = fixture();
    note(f, release(f.shas['1.0.2']!, 'RED', 41), f.shas['1.0.2']!);
    note(f, release(f.shas['1.0.1']!, 'GREEN', 40), f.shas['1.0.1']!);
    const held = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(held.ok).toBe(false);
    if (!held.ok) { expect(held.code).toBe('REFUSED'); expect(held.message).toContain('release gate red on ' + f.shas['1.0.2']!.slice(0, 12)); }
    note(f, release(f.shas['1.0.3']!, 'INCOMPLETE', 42), f.shas['1.0.3']!);
    expect(planRelease({ repo: f.repo, git: f.git, gh: f.gh }).ok).toBe(false);
    note(f, release(f.shas['1.0.3']!, 'GREEN', 43), f.shas['1.0.3']!);
    const lifted = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(lifted.ok, JSON.stringify(lifted)).toBe(true);
    if (lifted.ok) expect(lifted.plan.sha).toBe(f.shas['1.0.3']);
  });

  // Value: protects=a green release record gates its commit when the main-backstop check run is absent or neutral (the check publish failed or was
  // superseded), and the CANDIDATE line names the gate run; a red check run still keeps the commit out; fails_when=a commit the release gate passed is
  // never released without the check, or release evidence overrides a red check run; why_new=train records were the only notes evidence; seam=none;
  // no_claim=a live gate run
  test('a green release record gates a commit whose main-backstop check never ran; a red check run still wins', () => {
    const f = fixture();
    const head = f.shas['1.0.3']!;
    f.state.checks[head] = GREEN.filter(c => c.name !== BACKSTOP_CHECK);
    note(f, release(head, 'GREEN', 77), head);
    const gated = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(gated.ok, JSON.stringify(gated)).toBe(true);
    if (gated.ok) { expect(gated.plan.sha).toBe(head); expect(gated.plan.via).toBe('release gate run 77'); }
    f.state.checks[head] = [...GREEN.filter(c => c.name !== BACKSTOP_CHECK), { name: 'quality', status: 'completed', conclusion: 'failure' }];
    const red = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    if (red.ok) expect(red.plan.sha).not.toBe(head);
  });
});

describe('release-cut: the cut sets aside its own check runs (GST-2463)', () => {
  const OWN_JOB = 70001;
  const ownRun = (status: string, conclusion: string | null, id = OWN_JOB) => ({ id, name: 'Cut the release', status, conclusion }) as CheckRun;
  const workflowRuns = (sha: string, runs: Array<{ id: number; path: string; jobs: number[] }>) => Object.assign(
    { ['repos/o/r/actions/runs?head_sha=' + sha + '&per_page=100']: [{ total_count: runs.length, workflow_runs: runs.map(({ id, path }) => ({ id, path, check_suite_id: id })) }] },
    ...runs.map(r => ({ ['repos/o/r/actions/runs/' + r.id + '/jobs?filter=all&per_page=100']: [{ total_count: r.jobs.length, jobs: r.jobs.map(id => ({ id })) }] })));
  const ownWorkflow = { id: 9001, path: CUT_WORKFLOW, jobs: [OWN_JOB] };
  const unbacked = GREEN.filter(c => c.name !== BACKSTOP_CHECK);
  const gatedBy = (sha: string, run: string): TrainEvidence => ({ bySha: new Map(), byTree: new Map(), release: new Map([[sha, run]]) });
  const sha = 'c'.repeat(40);
  const ghFor = (checks: CheckRun[], api: Record<string, unknown> = workflowRuns(sha, [ownWorkflow, { id: 555, path: '.github/workflows/evals.yml', jobs: [70555] }])) =>
    fakeGh({ checks: { [sha]: checks }, released: new Set(), calls: [], api });

  // Value: protects=the stable cut's own check run (in progress while it runs, red once it fails) never keeps a commit gated by a GREEN release record out
  // of the cut, while a red or running check run from any other workflow, a running required check, a missing gate, a same-named job of another
  // workflow and a check run another workflow created through the API (which GitHub may file under the cut's check suite) still do, and an unreadable
  // workflow-runs API sets nothing aside; fails_when=the cut skips main's head because its own job is still running, a failed cut poisons the commit,
  // or the exclusion is keyed on the display name or the check suite; why_new=gateVerdict judged every check run on the commit, including the cut's
  // own (run 43076123863 on 19ed2ac5); seam=gh is faked with the check-runs, actions/runs and jobs payload shapes; no_claim=a live workflow run
  test('gateVerdict: the cut\'s own running or failed check run is set aside; every other not-green signal still refuses', () => {
    const evidence = gatedBy(sha, '43072520821');
    for (const own of [ownRun('in_progress', null), ownRun('queued', null), ownRun('completed', 'failure')]) {
      expect(gateVerdict(ghFor([...unbacked, own]), 'o/r', sha, { evidence })).toEqual({ green: true, via: 'release gate run 43072520821' });
    }
    expect(gateVerdict(ghFor([...unbacked, ownRun('completed', 'failure'), { name: 'quality', status: 'completed', conclusion: 'failure' }]), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: quality', pending: false });
    expect(gateVerdict(ghFor([...unbacked, ownRun('completed', 'failure', 70555)]), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: Cut the release', pending: false });
    expect(gateVerdict(ghFor([...unbacked, ownRun('in_progress', null, 80002)]), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'check runs still going: Cut the release', pending: true });
    expect(gateVerdict(ghFor([...unbacked, ownRun('completed', 'failure'), { id: 80001, name: BACKSTOP_CHECK, status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' }, check_suite: { id: 9001 } } as CheckRun]), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: ' + BACKSTOP_CHECK, pending: false });
    expect(gateVerdict(ghFor([{ name: REQUIRED_CHECK, status: 'in_progress', conclusion: null }, ownRun('in_progress', null)]), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: REQUIRED_CHECK + ' is still running', pending: true });
    expect(gateVerdict(ghFor([...unbacked, ownRun('completed', 'failure')]), 'o/r', sha))
      .toEqual({ green: false, why: 'no ' + BACKSTOP_CHECK + ' check run', pending: false });
    expect(gateVerdict(ghFor([...unbacked, ownRun('completed', 'failure')], {}), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: Cut the release', pending: false });
  });

  // Value: protects=the every-attempt read (lib/ci-head-checks.ts) sets the cut's own runs aside by job id and workflow run id, the way the default list
  // does, so a failed attempt of the cut's own job or a cut run that failed with no jobs never keeps a gated commit out, while another workflow's jobless
  // failure still does; fails_when=headCheckRows rows skip GST-2463's exclusion and the cut deadlocks on its own "Cut the release" run (GST-2252 after
  // #4297); seam=gh is faked with check-runs (filter=latest/all), actions/runs and jobs payloads; no_claim=a live workflow run
  test('gateVerdict: the every-attempt read sets the cut\'s own earlier attempt and its jobless run aside by id, never by name (GST-2252, GST-2463)', () => {
    const evidence = gatedBy(sha, '43072520821');
    const wf = (id: number, path: string, conclusion: string) => ({ id, path, check_suite_id: id, workflow_id: id, name: path, status: 'completed', conclusion, created_at: '2026-11-11T00:00:00Z' });
    const api = (runs: Array<Record<string, unknown>>, jobs: Record<number, number[]>) => Object.assign(
      { ['repos/o/r/actions/runs?head_sha=' + sha + '&per_page=100']: [{ total_count: runs.length, workflow_runs: runs }] },
      ...Object.entries(jobs).map(([id, ids]) => ({ ['repos/o/r/actions/runs/' + id + '/jobs?filter=all&per_page=100']: [{ total_count: ids.length, jobs: ids.map(j => ({ id: j })) }] })));
    const earlier = { ...ownRun('completed', 'failure'), earlier_attempt: true } as CheckRun;
    expect(gateVerdict(ghFor([...unbacked, earlier], api([wf(9001, CUT_WORKFLOW, 'success')], { 9001: [OWN_JOB] })), 'o/r', sha, { evidence }))
      .toEqual({ green: true, via: 'release gate run 43072520821' });
    expect(gateVerdict(ghFor(unbacked, api([wf(9001, CUT_WORKFLOW, 'failure')], { 9001: [] })), 'o/r', sha, { evidence }))
      .toEqual({ green: true, via: 'release gate run 43072520821' });
    expect(gateVerdict(ghFor(unbacked, api([wf(9001, CUT_WORKFLOW, 'failure'), wf(555, '.github/workflows/evals.yml', 'failure')], { 9001: [] })), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: .github/workflows/evals.yml (run 555, no jobs)', pending: false });
    expect(gateVerdict(ghFor([...unbacked, { ...earlier, id: 70555 } as CheckRun], api([wf(9001, CUT_WORKFLOW, 'success')], { 9001: [OWN_JOB] })), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: Cut the release', pending: false });
  });

  // Value: protects=check runs from the never-gating Windows nightly (timed out, cancelled, failed or still running) never keep a gated commit out of the
  // cut, while a red required check, a red or running check run from any other workflow, a same-named job outside the nightly and a missing gate still
  // refuse; fails_when=the nightly's shard 4 timeout holds stable (0326b144 behind a GREEN release gate, 6 nights), or the exclusion is keyed on the check
  // name and swallows another workflow's red run; why_new=only the cut's own workflow was set aside; seam=gh is faked with the check-runs, actions/runs
  // and jobs payload shapes; no_claim=a live workflow run
  test('gateVerdict: the never-gating Windows nightly\'s red or running check runs are set aside; every other not-green signal still refuses (GST-2815)', () => {
    const evidence = gatedBy(sha, '43668645294');
    const nightly = { id: 9100, path: '.github/workflows/windows-free-tests.yml', jobs: [71004, 71007] };
    expect(NEVER_GATING_WORKFLOWS).toContain(nightly.path);
    const api = workflowRuns(sha, [ownWorkflow, nightly, { id: 555, path: '.github/workflows/evals.yml', jobs: [70555] }]);
    const shard = (status: string, conclusion: string | null, id = 71004) => ({ id, name: 'windows-free-shard (4)', status, conclusion }) as CheckRun;
    const aggregate = { id: 71007, name: 'windows-free-tests', status: 'completed', conclusion: 'failure' } as CheckRun;
    const gated = { green: true, via: 'release gate run 43668645294' } as const;
    for (const red of [shard('completed', 'timed_out'), shard('completed', 'cancelled'), shard('completed', 'failure')]) {
      expect(gateVerdict(ghFor([...unbacked, red, aggregate], api), 'o/r', sha, { evidence })).toEqual(gated);
    }
    expect(gateVerdict(ghFor([...unbacked, shard('in_progress', null), { ...aggregate, status: 'queued', conclusion: null }], api), 'o/r', sha, { evidence })).toEqual(gated);
    expect(gateVerdict(ghFor([...GREEN, shard('completed', 'timed_out')], api), 'o/r', sha)).toEqual({ green: true, via: BACKSTOP_CHECK });
    expect(gateVerdict(ghFor([{ name: REQUIRED_CHECK, status: 'completed', conclusion: 'failure' }, shard('completed', 'timed_out')], api), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: REQUIRED_CHECK + ' concluded failure', pending: false });
    expect(gateVerdict(ghFor([...unbacked, shard('completed', 'timed_out'), { id: 70555, name: 'quality', status: 'completed', conclusion: 'failure' } as CheckRun], api), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: quality', pending: false });
    expect(gateVerdict(ghFor([...unbacked, shard('completed', 'timed_out', 80004)], api), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: windows-free-shard (4)', pending: false });
    expect(gateVerdict(ghFor([...unbacked, shard('in_progress', null), { name: 'slices-report', status: 'queued', conclusion: null }], api), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'check runs still going: slices-report', pending: true });
    expect(gateVerdict(ghFor([...unbacked, shard('completed', 'timed_out')], api), 'o/r', sha))
      .toEqual({ green: false, why: 'no ' + BACKSTOP_CHECK + ' check run', pending: false });
    expect(gateVerdict(ghFor([...unbacked, shard('completed', 'timed_out')], {}), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: windows-free-shard (4)', pending: false });
  });

  // Value: protects=a red or running check run from the weekly report-only mutation report (or the other never-gating workflows) never keeps a gated
  // commit out of the cut, while a red free-tests, a red main-backstop and a same-named job outside those workflows still refuse; fails_when=the
  // mutation report's failure on 778934c0 (run 46115058363) holds the v1.104.2.0 daily cut, or the exclusion is keyed on the check name;
  // why_new=only the Windows nightly was set aside; seam=gh is faked with the check-runs, actions/runs and jobs payload shapes; no_claim=a live workflow run
  test('gateVerdict: the report-only mutation report\'s red check run is set aside; red free-tests and main-backstop still refuse (GST-4095)', () => {
    const evidence = gatedBy(sha, '46088945889');
    const mutation = { id: 9200, path: '.github/workflows/mutation-report.yml', jobs: [72001] };
    expect(NEVER_GATING_WORKFLOWS).toContain(mutation.path);
    const api = workflowRuns(sha, [ownWorkflow, mutation, { id: 555, path: '.github/workflows/evals.yml', jobs: [70555] }]);
    const report = (status: string, conclusion: string | null, id = 72001) => ({ id, name: 'Mutation report', status, conclusion }) as CheckRun;
    for (const run of [report('completed', 'failure'), report('completed', 'timed_out'), report('in_progress', null)]) {
      expect(gateVerdict(ghFor([...unbacked, run], api), 'o/r', sha, { evidence })).toEqual({ green: true, via: 'release gate run 46088945889' });
      expect(gateVerdict(ghFor([...GREEN, run], api), 'o/r', sha)).toEqual({ green: true, via: BACKSTOP_CHECK });
    }
    expect(gateVerdict(ghFor([{ name: REQUIRED_CHECK, status: 'completed', conclusion: 'failure' }, ...unbacked.filter(c => c.name !== REQUIRED_CHECK), report('completed', 'failure')], api), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: REQUIRED_CHECK + ' concluded failure', pending: false });
    expect(gateVerdict(ghFor([...unbacked, { name: BACKSTOP_CHECK, status: 'completed', conclusion: 'failure' }, report('completed', 'failure')], api), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: ' + BACKSTOP_CHECK, pending: false });
    expect(gateVerdict(ghFor([...unbacked, report('completed', 'failure', 70555)], api), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: Mutation report', pending: false });
    expect(gateVerdict(ghFor([...unbacked, report('completed', 'failure')], {}), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: Mutation report', pending: false });
  });

  // Value: protects=only a workflow that cannot gate is set aside: every NEVER_GATING_WORKFLOWS entry exists, never runs on pull requests or pushes, and
  // says in its own header that it does not block; fails_when=a typo'd path silently sets nothing aside, or a gating workflow is added to the list;
  // why_new=the list had no wiring check and missed mutation-report.yml (GST-4095); seam=the workflow files themselves; no_claim=GitHub's required checks
  test('every never-gating workflow exists, has no pull_request or push trigger, and its header says it never blocks', () => {
    const root = path.resolve(import.meta.dir, '../..');
    expect(NEVER_GATING_WORKFLOWS).toEqual(expect.arrayContaining(['.github/workflows/windows-free-tests.yml', '.github/workflows/mutation-report.yml']));
    for (const wf of NEVER_GATING_WORKFLOWS) {
      const text = fs.readFileSync(path.join(root, wf), 'utf-8');
      const on = /^on:\n((?:[ #].*\n|\n)*)/m.exec(text)?.[1] ?? '';
      expect(on).toMatch(/^  [a-z_]+:/m);
      expect(on).not.toMatch(/^  (pull_request|pull_request_target|push|merge_group):/m);
      const header = text.slice(0, text.search(/^on:/m)).split('\n').filter(l => l.startsWith('#')).join(' ');
      expect(header).toMatch(/never blocks|not a PR gate|report-only|DETECTION ONLY|NON-BLOCKING|no verdict/);
    }
    expect(RETIRED_NEVER_GATING_WORKFLOWS).toContain('.github/workflows/trunk-flaky-tests.yml');
    for (const wf of RETIRED_NEVER_GATING_WORKFLOWS) {
      expect(NEVER_GATING_WORKFLOWS).not.toContain(wf);
      expect(fs.existsSync(path.join(root, wf))).toBe(false);
    }
  });

  // Value: protects=historical check runs from retired non-blocking workflows (such as a cancelled trunk-flaky-tests.yml run on an older commit in the 7-day scan window or a hotfix pin) stay set aside after the workflow file is deleted; fails_when=gateVerdict rejects a green commit because a historical retired-workflow check run was cancelled or failed; seam=crew/scripts/release-cut.ts gateVerdict; no_claim=live GitHub API retention
  test('gateVerdict: historical check runs from retired non-blocking workflows stay set aside', () => {
    const evidence = gatedBy(sha, '46088945889');
    const retired = { id: 9300, path: '.github/workflows/trunk-flaky-tests.yml', jobs: [73001] };
    expect(RETIRED_NEVER_GATING_WORKFLOWS).toContain(retired.path);
    const api = workflowRuns(sha, [ownWorkflow, retired, { id: 555, path: '.github/workflows/evals.yml', jobs: [70555] }]);
    const runOf = (status: string, conclusion: string | null, id = 73001) => ({ id, name: 'Trunk Flaky Tests (detection only)', status, conclusion }) as CheckRun;
    for (const run of [runOf('completed', 'cancelled'), runOf('completed', 'failure'), runOf('in_progress', null)]) {
      expect(gateVerdict(ghFor([...unbacked, run], api), 'o/r', sha, { evidence })).toEqual({ green: true, via: 'release gate run 46088945889' });
      expect(gateVerdict(ghFor([...GREEN, run], api), 'o/r', sha)).toEqual({ green: true, via: BACKSTOP_CHECK });
    }
    expect(gateVerdict(ghFor([...unbacked, runOf('completed', 'cancelled', 70555)], api), 'o/r', sha, { evidence }))
      .toEqual({ green: false, why: 'red check runs: Trunk Flaky Tests (detection only)', pending: false });
  });

  const note = (f: ReturnType<typeof fixture>, record: unknown, on: string) => {
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify(record), on);
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
  };
  const releaseRecord = (on: string, verdict: string, run: number) => ({ schema: 1, kind: 'release', repo_key: 'k', sha: on, verdict, run: { id: run, url: 'u' }, red_cases: verdict === 'RED' ? ['case-a'] : [], created_at: 'x', updated_at: 'x' });

  // Value: protects=the 11-11 deadlock: with main's head still running its backstop and the cut's own job, a release-gated commit carrying a failed cut's
  // red check run, and stable on the older released commit, the cut picks the gated commit instead of falling back to the released one; a RED release
  // record still refuses; fails_when=the cut skips the gated commit for its own red check run and reports NO_RELEASE_PR or NOTHING_NEW, or the
  // exclusion lifts the release-gate hold; why_new=no test put the cut's own check runs on a candidate; seam=gh faked, git real; no_claim=a live cut
  test('the 11-11 state: head running its backstop and the cut, a gated commit with the failed cut\'s red run, stable on the released commit before it', () => {
    const f = fixture();
    const released = f.shas['1.0.2']!, gated = f.shas['1.0.3']!;
    execFileSync('git', ['tag', '-a', 'v1.0.2', released, '-m', 'gstack v1.0.2'], { cwd: f.seed, timeout: 30_000, env: { ...process.env, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.2', released + ':refs/heads/stable');
    f.state.released.add('v1.0.2');
    const head = f.release('1.0.4', 'Fifth is still being gated.');
    f.refresh();
    note(f, releaseRecord(gated, 'GREEN', 43072520821), gated);
    f.state.checks[head] = [...backstop('in_progress', null), ownRun('in_progress', null, 70002)];
    f.state.checks[gated] = [...unbacked, ownRun('completed', 'failure')];
    f.state.api = { ...workflowRuns(head, [{ id: 9002, path: CUT_WORKFLOW, jobs: [70002] }]), ...workflowRuns(gated, [ownWorkflow]) };
    const r = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: pastFloor });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.plan.sha).toBe(gated);
    expect(r.plan.via).toBe('release gate run 43072520821');
    expect(r.plan.skipped).toEqual([head.slice(0, 12) + ': ' + BACKSTOP_CHECK + ' is still running']);
    note(f, releaseRecord(gated, 'RED', 43072520822), gated);
    const held = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: pastFloor });
    expect(held.ok).toBe(false);
    if (!held.ok) { expect(held.code).toBe('REFUSED'); expect(held.message).toContain('release gate red on ' + gated.slice(0, 12)); }
  });
});

describe('release-cut: train evidence gates a commit whose backstop never settled', () => {
  const train = (nonce: string, state: string, merged: Array<{ sha: string; tree: string }>) =>
    ({ schema: 1, kind: 'train', nonce, state, merged: merged.map(m => ({ pr: '1', at: 'x', ...m })), updated_at: 'x' });
  const note = (f: ReturnType<typeof fixture>, record: unknown, on: string, ref = NOTES_REF) => {
    git(f.seed, 'notes', '--ref=' + ref, 'add', '-f', '-m', JSON.stringify(record), on);
    git(f.seed, 'push', '-q', '-f', 'origin', ref);
  };
  const treeOf = (f: ReturnType<typeof fixture>, sha: string) => git(f.seed, 'rev-parse', sha + '^{tree}');

  // Value: protects=a main commit whose main-backstop check run is neutral (superseded) or absent is released when a green, merging or merged train record's
  // merged[] names its sha or its tree, and the CANDIDATE line says which train gated it; fails_when=the gate still needs a successful backstop run on
  // every commit (the weekly cut returns NO_GREEN_COMMIT for a week of train-merged commits), evidence is matched on sha only, or the plan hides what gated
  // the commit; why_new=the planning tests know only the backstop check run as evidence; seam=none; no_claim=real refs/notes/gstack-trains content (a
  // fixture record shaped like crew/lib/ship-queue-train-record.ts TrainRecord)
  test('a neutral backstop plus a train record naming the sha, or only the tree, is a candidate gated by that train', () => {
    const f = fixture();
    const head = f.shas['1.0.3']!;
    f.state.checks[head] = backstop('completed', 'neutral');
    note(f, train('t1', 'merged', [{ sha: head, tree: treeOf(f, head) }]), head);
    const bySha = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(bySha.ok, JSON.stringify(bySha)).toBe(true);
    if (!bySha.ok) return;
    expect(bySha.plan.sha).toBe(head);
    expect(bySha.plan.via).toBe('train t1');
    expect(describePlan(bySha.plan, true)[0]).toBe('CANDIDATE: ' + head + ' (' + bySha.plan.date + ') gated by train t1');

    const byTree = fixture();
    const head2 = byTree.shas['1.0.3']!;
    delete byTree.state.checks[head2];
    byTree.state.checks[head2] = GREEN.filter(c => c.name !== BACKSTOP_CHECK);
    note(byTree, train('t2', 'green', [{ sha: 'f'.repeat(40), tree: treeOf(byTree, head2) }]), head2);
    const r = planRelease({ repo: byTree.repo, git: byTree.git, gh: byTree.gh });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) { expect(r.plan.sha).toBe(head2); expect(r.plan.via).toBe('train t2'); }

    const plain = planRelease({ repo: f.repo, ref: f.shas['1.0.2'], git: f.git, gh: f.gh });
    expect(plain.ok).toBe(true);
    if (plain.ok) { expect(plain.plan.via).toBe(BACKSTOP_CHECK); expect(describePlan(plain.plan, false)[0]).toBe('CANDIDATE: ' + f.shas['1.0.2'] + ' (' + plain.plan.date + ') [hotfix: --ref] gated by ' + BACKSTOP_CHECK); }
  });

  // Value: protects=train evidence never relaxes the rest of the gate: a covered commit still needs a successful required check run (also when
  // --required-check and --backstop-check name the same check, where evidence substitutes for nothing), no red check run (a red backstop included),
  // nothing still running, and only a green, merging or merged record counts; fails_when=a covered commit with a failed free-tests run, a red windows lane
  // or a red backstop is released, a running check is not waited for, a red or superseded train record is read as evidence, or equal check names let a
  // covered commit with zero check runs through; why_new=the first train test covers the accepting path only; seam=none; no_claim=none beyond protects
  test('a covered commit is still refused by a red check run, a red backstop, a missing or failed required run, a running run, or a red/superseded record', () => {
    const f = fixture();
    const head = f.shas['1.0.3']!;
    const tree = treeOf(f, head);
    note(f, train('t1', 'merging', [{ sha: head, tree }]), head);
    const gate = (checks: CheckRun[]) => { f.state.checks[head] = checks; const v = planRelease({ repo: f.repo, ref: head, git: f.git, gh: f.gh }); return v.ok ? 'green' : v.message; };
    expect(gate([...backstop('completed', 'neutral'), { name: 'windows-free-tests', status: 'completed', conclusion: 'failure' }])).toBe('--ref ' + head.slice(0, 12) + ' is not green: red check runs: windows-free-tests');
    expect(gate(backstop('completed', 'failure'))).toBe('--ref ' + head.slice(0, 12) + ' is not green: red check runs: ' + BACKSTOP_CHECK);
    expect(gate([{ name: BACKSTOP_CHECK, status: 'completed', conclusion: 'neutral' }])).toBe('--ref ' + head.slice(0, 12) + ' is not green: no ' + REQUIRED_CHECK + ' check run');
    expect(gate([{ name: REQUIRED_CHECK, status: 'completed', conclusion: 'failure' }, { name: BACKSTOP_CHECK, status: 'completed', conclusion: 'neutral' }])).toBe('--ref ' + head.slice(0, 12) + ' is not green: ' + REQUIRED_CHECK + ' concluded failure');
    expect(gate(backstop('in_progress', null))).toBe('--ref ' + head.slice(0, 12) + ' is not green: ' + BACKSTOP_CHECK + ' is still running');
    expect(gate([...backstop('completed', 'neutral'), { name: 'slices-report', status: 'queued', conclusion: null }])).toBe('--ref ' + head.slice(0, 12) + ' is not green: check runs still going: slices-report');
    expect(gate(backstop('completed', 'neutral'))).toBe('green');
    f.state.checks[head] = [];
    const same = planRelease({ repo: f.repo, ref: head, git: f.git, gh: f.gh, requiredCheck: 'ci', backstopCheck: 'ci' });
    expect(same.ok ? 'green' : same.message).toBe('--ref ' + head.slice(0, 12) + ' is not green: no ci check run');
    f.state.checks[head] = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
    const sameGreen = planRelease({ repo: f.repo, ref: head, git: f.git, gh: f.gh, requiredCheck: 'ci', backstopCheck: 'ci' });
    expect(sameGreen.ok ? sameGreen.plan.via : sameGreen.message).toBe('ci');

    for (const state of ['red', 'superseded', 'incomplete', 'free-green']) {
      note(f, train('t1', state, [{ sha: head, tree }]), head);
      expect([state, gate(backstop('completed', 'neutral'))]).toEqual([state, '--ref ' + head.slice(0, 12) + ' is not green: ' + BACKSTOP_CHECK + ' concluded neutral']);
    }

    for (const sha of Object.values(f.shas)) f.state.checks[sha] = backstop('completed', 'neutral');
    const none = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.code).toBe('NO_GREEN_COMMIT');
    expect(none.message).toBe('no green commit among 4 on origin/main; see the skipped list');
    expect(none.skipped).toEqual(Object.values(f.shas).reverse().map(s => s.slice(0, 12) + ': ' + BACKSTOP_CHECK + ' concluded neutral'));
    note(f, train('other', 'merged', [{ sha: f.shas['1.0.1']!, tree: treeOf(f, f.shas['1.0.1']!) }]), head);
    const older = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(older.ok, JSON.stringify(older)).toBe(true);
    if (!older.ok) return;
    expect(older.plan.sha).toBe(f.shas['1.0.1']);
    expect(older.plan.via).toBe('train other');
    expect(older.plan.skipped).toEqual([head.slice(0, 12) + ': ' + BACKSTOP_CHECK + ' concluded neutral', f.shas['1.0.2']!.slice(0, 12) + ': ' + BACKSTOP_CHECK + ' concluded neutral']);
  });

  // Value: protects=--required-check, --backstop-check and --notes-ref rename what the gate reads so another repository can run the script, and the
  // defaults stay free-tests, main-backstop and refs/notes/gstack-trains for weekly-release.yml; fails_when=a renamed check is still looked up under the
  // default name, the train notes are read from the default ref only, or a flag is misread by the CLI; why_new=every other test runs under the defaults;
  // seam=none; no_claim=none beyond protects
  test('--required-check, --backstop-check and --notes-ref rename what the gate reads, through planRelease and the CLI', () => {
    const f = fixture();
    const head = f.shas['1.0.3']!;
    const renamed: CheckRun[] = [{ name: 'ci', status: 'completed', conclusion: 'success' }, { name: 'nightly-backstop', status: 'completed', conclusion: 'success' }];
    for (const sha of Object.values(f.shas)) f.state.checks[sha] = renamed;
    const defaults = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(defaults.ok).toBe(false);
    if (!defaults.ok) expect(defaults.skipped![0]).toBe(head.slice(0, 12) + ': no ' + REQUIRED_CHECK + ' check run');
    const flagged = planRelease({ repo: f.repo, git: f.git, gh: f.gh, requiredCheck: 'ci', backstopCheck: 'nightly-backstop' });
    expect(flagged.ok, JSON.stringify(flagged)).toBe(true);
    if (flagged.ok) { expect(flagged.plan.sha).toBe(head); expect(flagged.plan.via).toBe('nightly-backstop'); }

    f.state.checks[head] = [{ name: 'ci', status: 'completed', conclusion: 'success' }, { name: 'nightly-backstop', status: 'completed', conclusion: 'neutral' }];
    note(f, train('t9', 'merged', [{ sha: head, tree: treeOf(f, head) }]), head, 'refs/notes/other-trains');
    const defaultRef = planRelease({ repo: f.repo, ref: head, git: f.git, gh: f.gh, requiredCheck: 'ci', backstopCheck: 'nightly-backstop' });
    expect(defaultRef.ok).toBe(false);
    if (!defaultRef.ok) expect(defaultRef.message).toBe('--ref ' + head.slice(0, 12) + ' is not green: nightly-backstop concluded neutral');
    const otherRef = planRelease({ repo: f.repo, ref: head, git: f.git, gh: f.gh, requiredCheck: 'ci', backstopCheck: 'nightly-backstop', notesRef: 'refs/notes/other-trains' });
    expect(otherRef.ok, JSON.stringify(otherRef)).toBe(true);
    if (otherRef.ok) expect(otherRef.plan.via).toBe('train t9');

    if (process.platform === 'win32') return;
    const shim = path.join(f.base, 'shim');
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, 'gh'), '#!/usr/bin/env bash\ncase "$*" in\n' + ciShimCases(f.state.checks[head]) + '  *) exit 1 ;;\nesac\n', { mode: 0o755 });
    const run = (...args: string[]) => spawnSync(process.execPath, [...bunIsolationArgs(), 'run', path.join(path.resolve(import.meta.dir, '..', '..'), 'crew', 'scripts', 'release-cut.ts'), ...args],
      { cwd: f.work, encoding: 'utf8', timeout: 60_000, env: cliEnv(shim) });
    const cli = run('--repo', f.repo, '--dry-run', '--ref', head, '--required-check', 'ci', '--backstop-check', 'nightly-backstop', '--notes-ref', 'refs/notes/other-trains');
    expect(cli.status, cli.stdout + cli.stderr).toBe(0);
    expect(cli.stdout.split('\n')[0]).toBe('CANDIDATE: ' + head + ' (' + git(f.seed, 'show', '-s', '--format=%cs', head) + ') [hotfix: --ref] gated by train t9');
    const unnamed = run('--repo', f.repo, '--dry-run', '--ref', head, '--required-check', 'ci', '--backstop-check', 'nightly-backstop');
    expect(unnamed.status).toBe(1);
    expect(unnamed.stdout.split('\n')[0]).toBe('REFUSED: --ref ' + head.slice(0, 12) + ' is not green: nightly-backstop concluded neutral');
  });
});

describe('release-cut: cutting, hotfixes and the forward-only stable', () => {
  // Value: protects=a benchmark waiver cutRelease writes into the annotated tag is the one waiverFromTag reads back, so a retry of a half-finished cut is not
  // held again; fails_when=the tag message's waiver label or layout drifts from the reader's pattern; why_new=the waiverFromTag test parses a hand-written
  // message; seam=none; no_claim=none beyond protects
  test('a waiver cutRelease writes into the tag is read back by waiverFromTag', () => {
    const f = fixture();
    const first = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(waiverFromTag(f.git, first.plan.tag)).toBeNull();
    const cut = cutRelease(first.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base, waiver: 'accepted after review' });
    expect(cut.ok, cut.lines.join('\n')).toBe(true);
    expect(waiverFromTag(f.git, first.plan.tag)).toBe('accepted after review');
  });

  test('tag messages, release titles, dry-run commands, and notes headings use the target repo name and keep gstack as fallback (#5019)', () => {
    const f = fixture();
    const downstream = planRelease({ repo: 'acme/my-product', git: f.git, gh: f.gh });
    expect(downstream.ok).toBe(true);
    if (!downstream.ok) return;
    expect(downstream.plan.notes).toContain('## my-product v1.0.3\n');
    expect(describePlan(downstream.plan, true)).toContain('  gh release create v1.0.3 --verify-tag --title "my-product v1.0.3" --notes-file <notes>');
    const cut = cutRelease(downstream.plan, { repo: 'acme/my-product', git: f.git, gh: f.gh, notesDir: f.base });
    expect(cut.ok, cut.lines.join('\n')).toBe(true);
    expect(git(f.origin, 'cat-file', '-p', 'v1.0.3')).toContain('my-product v1.0.3 (regular release)');
    const create = f.state.calls.find(c => c[0] === 'release' && c[1] === 'create')!;
    expect(create[create.indexOf('--title') + 1]).toBe('my-product v1.0.3');

    const own = fixture();
    const gstackPlan = planRelease({ repo: 'garrytan/gstack', git: own.git, gh: own.gh });
    expect(gstackPlan.ok).toBe(true);
    if (!gstackPlan.ok) return;
    expect(gstackPlan.plan.notes).toContain('## gstack v1.0.3\n');
    expect(describePlan(gstackPlan.plan, true)).toContain('  gh release create v1.0.3 --verify-tag --title "gstack v1.0.3" --notes-file <notes>');
    const ownCut = cutRelease(gstackPlan.plan, { repo: 'garrytan/gstack', git: own.git, gh: own.gh, notesDir: own.base });
    expect(ownCut.ok, ownCut.lines.join('\n')).toBe(true);
    expect(git(own.origin, 'cat-file', '-p', 'v1.0.3')).toContain('gstack v1.0.3 (regular release)');
    const ownCreate = own.state.calls.find(c => c[0] === 'release' && c[1] === 'create')!;
    expect(ownCreate[ownCreate.indexOf('--title') + 1]).toBe('gstack v1.0.3');

    const fakeRemote = (url: string | null): Git => (args) =>
      args[0] === 'remote' && args[1] === 'get-url' && url !== null ? { ok: true, out: url } : { ok: false, out: '' };
    expect(releaseName('acme/widget')).toBe('widget');
    expect(releaseName('acme/widget.git')).toBe('widget');
    expect(releaseName('ghe.corp.com/acme/widget')).toBe('widget');
    expect(releaseName('garrytan/gstack')).toBe('gstack');
    expect(releaseName('', fakeRemote('https://github.com/acme/from-https.git'))).toBe('from-https');
    expect(releaseName('', fakeRemote('git@github.com:acme/from-ssh.git'))).toBe('from-ssh');
    expect(releaseName('', fakeRemote('ssh://git@github.com:22/acme/from-ssh-url.git'))).toBe('from-ssh-url');
    expect(releaseName('', fakeRemote('/tmp/gstack-release-cut-123/origin.git'))).toBe('gstack');
    expect(releaseName('', fakeRemote(null))).toBe('gstack');
    expect(releaseName('owner/bad"name', fakeRemote(null))).toBe('gstack');
    expect(releaseName('/tmp/local/origin.git', fakeRemote(null))).toBe('gstack');
    expect(releaseName('owner/..', fakeRemote(null))).toBe('gstack');
    expect(describePlan({ ...downstream.plan, name: undefined }, true)).toContain('  gh release create v1.0.3 --verify-tag --title "gstack v1.0.3" --notes-file <notes>');
    expect(describePlan({ ...downstream.plan, name: undefined }, true, 'acme/override')).toContain('  gh release create v1.0.3 --verify-tag --title "override v1.0.3" --notes-file <notes>');
  });

  test('a cut tags, moves stable and publishes; re-running reports nothing new; a hotfix ref promotes a later main commit with a compare link', () => {
    const f = fixture();
    const first = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.plan.sha).toBe(f.shas['1.0.3']);
    const cut = cutRelease(first.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(cut.ok, cut.lines.join('\n')).toBe(true);
    expect(cut.lines).toEqual(['TAG: v1.0.3 -> ' + f.shas['1.0.3']!.slice(0, 12) + ' pushed', 'STABLE: none -> ' + f.shas['1.0.3']!.slice(0, 12), 'RELEASE: v1.0.3 published https://github.com/o/r/releases/tag/v1.0.3']);
    expect(git(f.origin, 'rev-parse', 'refs/heads/stable')).toBe(f.shas['1.0.3']);
    expect(git(f.origin, 'rev-parse', 'v1.0.3^{commit}')).toBe(f.shas['1.0.3']);
    expect(git(f.origin, 'cat-file', '-t', 'v1.0.3')).toBe('tag');
    const create = f.state.calls.find(c => c[0] === 'release' && c[1] === 'create')!;
    expect(create).toContain('--verify-tag');
    expect(fs.readFileSync(create[create.indexOf('--notes-file') + 1]!, 'utf8')).toContain('Fourth trims the preamble.');

    f.refresh();
    const again = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('NOTHING_NEW');

    const hot = f.release('1.0.4', 'Hotfix: the lease never blocks.');
    f.refresh();
    const promo = planRelease({ repo: f.repo, ref: hot, git: f.git, gh: f.gh, now: pastFloor });
    expect(promo.ok, JSON.stringify(promo)).toBe(true);
    if (!promo.ok) return;
    expect(promo.plan.hotfix).toBe(true);
    expect(promo.plan.prevStable).toBe(f.shas['1.0.3']);
    expect(promo.plan.prevTag).toBe('v1.0.3');
    expect(promo.plan.notes).toContain('## r v1.0.4 (hotfix release)');
    expect(promo.plan.notes).not.toContain('First tagged release');
    expect(promo.plan.notes).toContain('compare/v1.0.3...v1.0.4');
    expect(promo.plan.notes).toContain('- Hotfix: the lease never blocks.');
    expect(promo.plan.notes).not.toContain('Fourth trims the preamble.');
    const cut2 = cutRelease(promo.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(cut2.ok, cut2.lines.join('\n')).toBe(true);
    expect(git(f.origin, 'rev-parse', 'refs/heads/stable')).toBe(hot);
    f.refresh();
    const redo = cutRelease(promo.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(redo.lines).toEqual(['TAG: v1.0.4 already names ' + hot.slice(0, 12), 'STABLE: ' + f.shas['1.0.3']!.slice(0, 12) + ' -> ' + hot.slice(0, 12), 'RELEASE: v1.0.4 already published']);
  });

  // Value: protects=a cut that pushed the tag and stable but failed to create the release is finished by the next run (same commit, notes against the release
  // before, release created) instead of being refused as 'already stable' forever; fails_when=planRelease drops stable itself from the candidates, the notes
  // compare the commit with itself, or a finished cut is cut again; why_new=the cut test re-runs only a completed cut (NOTHING_NEW); seam=none; no_claim=none beyond protects
  test('a cut that stopped after pushing the tag and stable is finished by the next run, by window or by --ref', () => {
    const f = fixture();
    f.state.createFails = 'v1.0.3';
    const first = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const half = cutRelease(first.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(half.ok).toBe(false);
    expect(half.lines.at(-1)).toContain('RELEASE: create failed: HTTP 502');
    expect(git(f.origin, 'rev-parse', 'refs/heads/stable')).toBe(f.shas['1.0.3']);
    delete f.state.createFails;

    f.refresh();
    let resumed = first.plan;
    for (const ref of [undefined, f.shas['1.0.3']]) {
      const again = planRelease({ repo: f.repo, ref, git: f.git, gh: f.gh });
      expect(again.ok, JSON.stringify(again)).toBe(true);
      if (!again.ok) return;
      resumed = again.plan;
      expect(again.plan.sha).toBe(f.shas['1.0.3']);
      expect(again.plan.stableAt).toBe(true);
      expect(again.plan.tagExists).toBe('same');
      expect(again.plan.prevVersion).toBeNull();
      expect(again.plan.notes).toContain('First tagged release: the 4 versions;');
      expect(describePlan(again.plan, true)[2]).toBe('STABLE: already at ' + f.shas['1.0.3']!.slice(0, 12) + ' (finishing an earlier cut)');
    }
    const done = cutRelease(resumed, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(done.ok, done.lines.join('\n')).toBe(true);
    expect(done.lines).toEqual(['TAG: v1.0.3 already names ' + f.shas['1.0.3']!.slice(0, 12), 'STABLE: already at ' + f.shas['1.0.3']!.slice(0, 12), 'RELEASE: v1.0.3 published https://github.com/o/r/releases/tag/v1.0.3']);

    // A later half-done cut reads its notes against the release before it.
    f.state.createFails = 'v1.0.4';
    const hot = f.release('1.0.4', 'Hotfix: the lease never blocks.');
    f.refresh();
    const promo = planRelease({ repo: f.repo, ref: hot, git: f.git, gh: f.gh, now: pastFloor });
    expect(promo.ok).toBe(true);
    if (!promo.ok) return;
    expect(cutRelease(promo.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(false);
    delete f.state.createFails;
    f.refresh();
    const finish = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(finish.ok, JSON.stringify(finish)).toBe(true);
    if (!finish.ok) return;
    expect(finish.plan.sha).toBe(hot);
    expect(finish.plan.prevTag).toBe('v1.0.3');
    expect(finish.plan.notes).toContain('- Hotfix: the lease never blocks.');
    expect(finish.plan.notes).toContain('compare/v1.0.3...v1.0.4');
    expect(finish.plan.notes).not.toContain('Fourth trims the preamble.');
    const once = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(cutRelease(finish.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(true);
    expect(once.ok).toBe(true);
    f.refresh();
    const nothing = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(nothing.ok).toBe(false);
    if (!nothing.ok) expect(nothing.message).toBe('origin/main ' + hot.slice(0, 12) + ' is already released as v1.0.4; nothing newer is green');
  });

  // Value: protects=an unpublished stable GitHub Release is still recovered by planRelease and planDaily past the 7-day commit window (day 8+)
  // while keeping normal release gates (active freeze, green checks, readable release API) intact; fails_when=the 7-day empty-window NOTHING_NEW
  // return fires before checking whether stable's annotated tag has a published GitHub Release, stranding the release forever;
  // why_new=prior half-done tests ran inside the 7-day window only; seam=fake gh + shifted clock (day 8); no_claim=live GitHub Release creation
  test('an unpublished stable GitHub Release is still recovered on day 8+ by planRelease and planDaily while keeping normal gates intact', () => {
    const f = fixture();
    f.state.createFails = 'v1.0.3';
    const first = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(cutRelease(first.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(false);
    delete f.state.createFails;
    f.refresh();

    const dayEight = () => Date.now() + 8 * 86_400_000;

    // Day 8: rev-list --since is empty, yet planRelease and planDaily still recover the unpublished stable release.
    const planned = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: dayEight });
    expect(planned.ok, JSON.stringify(planned)).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.sha).toBe(f.shas['1.0.3']);
    expect(planned.plan.stableAt).toBe(true);
    expect(planned.plan.tag).toBe('v1.0.3');
    expect(planned.plan.floor.verdict).toBe('finishing');

    const daily = planDaily({ repo: f.repo, git: f.git, gh: f.gh, now: dayEight });
    expect(daily.planned.ok, JSON.stringify(daily)).toBe(true);
    expect(daily.decision?.action).toBe('cut');
    expect(daily.decision?.lines[0]).toBe('DAILY: cut (finishing the cut that already moved stable)');

    // Normal gates stay intact on day 8: a failing check refuses with NO_GREEN_COMMIT.
    f.state.checks[f.shas['1.0.3']!] = backstop('completed', 'failure');
    const redCheck = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: dayEight });
    expect(redCheck.ok).toBe(false);
    if (!redCheck.ok) expect(redCheck.code).toBe('NO_GREEN_COMMIT');
    delete f.state.checks[f.shas['1.0.3']!];

    // Normal gates stay intact on day 8: an active freeze refuses with REFUSED.
    const freeze = { schema: 1, kind: 'freeze', repo_key: 'k', train: 't1', reason: 'red hold', created_at: 'x', cleared_at: null };
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify(freeze), 'HEAD');
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);
    const frozen = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: dayEight });
    expect(frozen.ok).toBe(false);
    if (!frozen.ok) expect(frozen.code).toBe('REFUSED');
    git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify({ ...freeze, cleared_at: 'y' }), 'HEAD');
    git(f.seed, 'push', '-q', '-f', 'origin', NOTES_REF);

    // Unreadable release API on day 8 fails closed with FLOOR_UNKNOWN rather than silently reporting NOTHING_NEW.
    const flakyGh: Gh = (args) => args[0] === 'release' && args[1] === 'view' ? { status: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' } : f.gh(args);
    const unreadable = planRelease({ repo: f.repo, git: f.git, gh: flakyGh, now: dayEight });
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) expect(unreadable.code).toBe('FLOOR_UNKNOWN');

    // Finishing the release publishes v1.0.3; afterward day 8 cleanly reports NOTHING_NEW / daily no-op.
    const finished = cutRelease(planned.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(finished.ok, finished.lines.join('\n')).toBe(true);
    expect(finished.lines).toEqual([
      'TAG: v1.0.3 already names ' + f.shas['1.0.3']!.slice(0, 12),
      'STABLE: already at ' + f.shas['1.0.3']!.slice(0, 12),
      'RELEASE: v1.0.3 published https://github.com/o/r/releases/tag/v1.0.3',
    ]);
    const afterPlan = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: dayEight });
    expect(afterPlan.ok).toBe(false);
    if (!afterPlan.ok) expect(afterPlan.code).toBe('NOTHING_NEW');
    const afterDaily = planDaily({ repo: f.repo, git: f.git, gh: f.gh, now: dayEight });
    expect(afterDaily.planned.ok).toBe(false);
    if (!afterDaily.planned.ok) expect(afterDaily.planned.code).toBe('NOTHING_NEW');
    expect(afterDaily.decision?.action).toBe('noop');
  });

  test('stable never moves backwards, a side-branch ref is refused, and a tag naming another commit is refused', () => {
    const f = fixture();
    git(f.seed, 'push', '-q', 'origin', f.shas['1.0.2'] + ':refs/heads/stable');
    f.refresh();
    const back = planRelease({ repo: f.repo, ref: f.shas['1.0.1'], git: f.git, gh: f.gh });
    expect(back.ok).toBe(false);
    if (!back.ok) { expect(back.code).toBe('REFUSED'); expect(back.message).toContain('non-fast-forward'); }

    // Value: protects=a hotfix --ref that is not green or not a commit is REFUSED (exit 1 in the workflow), never promoted; fails_when=--ref skips the gate or an unknown
    // ref falls through to the window; why_new=the hotfix test promotes a green ref only and the side-branch case covers first-parent, not the gate; seam=none;
    // no_claim=none beyond protects
    f.state.checks[f.shas['1.0.3']!] = backstop('completed', 'failure');
    const red = planRelease({ repo: f.repo, ref: f.shas['1.0.3'], git: f.git, gh: f.gh });
    expect(red.ok).toBe(false);
    if (!red.ok) { expect(red.code).toBe('REFUSED'); expect(red.message).toBe('--ref ' + f.shas['1.0.3']!.slice(0, 12) + ' is not green: ' + BACKSTOP_CHECK + ' concluded failure'); }
    const unknown = planRelease({ repo: f.repo, ref: 'f'.repeat(40), git: f.git, gh: f.gh });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) { expect(unknown.code).toBe('REFUSED'); expect(unknown.message).toContain('is not a commit here'); }
    delete f.state.checks[f.shas['1.0.3']!];

    git(f.seed, 'checkout', '-q', '-b', 'side', f.shas['1.0.3']!);
    fs.writeFileSync(path.join(f.seed, 'side.txt'), 'x');
    git(f.seed, 'add', '-A'); git(f.seed, 'commit', '-q', '-m', 'side');
    const side = git(f.seed, 'rev-parse', 'HEAD');
    git(f.seed, 'push', '-q', 'origin', 'side');
    f.refresh();
    const off = planRelease({ repo: f.repo, ref: side, git: f.git, gh: f.gh });
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.message).toContain("not on main's first-parent history");

    git(f.seed, 'tag', 'v1.0.3', f.shas['1.0.0']!);
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.3');
    f.refresh();
    const clash = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.message).toContain('tag v1.0.3 already names');
  });
});

describe.skipIf(process.platform === 'win32')('release-cut: the workflow entry point', () => {
  // Value: protects=the CLI weekly-release.yml runs: --dry-run plans, prints CANDIDATE/DRY_RUN lines, appends the plan and notes to --summary and pushes nothing,
  // exits 0 on NOTHING_NEW, 1 on REFUSED and 2 without --repo; fails_when=an argument is misread, an exit code flips so the workflow goes red on a quiet week or
  // green on a refusal, or a dry run pushes; why_new=every other test calls the exported functions, never the argv/exit/summary boundary the workflow uses; seam=none;
  // no_claim=GitHub's API or a real gh (a gh shim answers from PATH; the git side is a real bare origin)
  test('--dry-run plans and pushes nothing, the summary carries the plan and notes, and the exit codes are the workflow contract', () => {
    const f = fixture();
    const shim = path.join(f.base, 'shim');
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, 'gh'), '#!/usr/bin/env bash\necho "gh $*" >> "' + path.join(f.base, 'gh.log') + '"\ncase "$*" in\n' + ciShimCases(GREEN) + '  "release view v1.0.3 "*) echo \'{\"tagName\":\"v1.0.3\"}\' ;;\n  *) exit 1 ;;\nesac\n', { mode: 0o755 });
    const run = (...args: string[]) => spawnSync(process.execPath, [...bunIsolationArgs(), 'run', path.join(path.resolve(import.meta.dir, '..', '..'), 'crew', 'scripts', 'release-cut.ts'), ...args],
      { cwd: f.work, encoding: 'utf8', timeout: 60_000, env: cliEnv(shim) });

    const summary = path.join(f.base, 'summary.md');
    const dry = run('--repo', f.repo, '--dry-run', '--summary', summary);
    expect(dry.status, dry.stdout + dry.stderr).toBe(0);
    expect(dry.stdout).toContain('CANDIDATE: ' + f.shas['1.0.3'] + ' (');
    expect(dry.stdout).toContain('VERSION: 1.0.3 -> tag v1.0.3');
    expect(dry.stdout).toContain('DRY_RUN: nothing pushed, nothing created.');
    expect(dry.stdout).toContain('  gh release create v1.0.3 --verify-tag --title "r v1.0.3" --notes-file <notes>');
    expect(dry.stdout).not.toContain('--- notes ---');
    const written = fs.readFileSync(summary, 'utf8');
    expect(written).toContain('- CANDIDATE: ' + f.shas['1.0.3']);
    expect(written).toContain('<details><summary>Release notes</summary>');
    expect(written).toContain('- Fourth trims the preamble.');
    expect(execFileSync('git', ['ls-remote', f.origin, 'refs/heads/stable', 'refs/tags/v1.0.3'], { encoding: 'utf8', timeout: 30_000 }).trim()).toBe('');
    // The only release calls a dry run makes read gstack-evals' weekly benchmark records; none touches this repo's releases.
    const releaseCalls = fs.readFileSync(path.join(f.base, 'gh.log'), 'utf8').split('\n').filter(l => l.startsWith('gh release'));
    expect(releaseCalls.length).toBeGreaterThan(0);
    expect(releaseCalls.filter(l => !l.startsWith('gh release list --repo ' + BENCHMARK.repo + ' '))).toEqual([]);
    expect(dry.stdout).toContain('BENCHMARK: unreadable (gh release list failed');

    const usage = run('--dry-run');
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('usage: release-cut.ts --repo owner/name');

    git(f.seed, 'tag', 'v1.0.3', f.shas['1.0.3']!);
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.3', f.shas['1.0.3'] + ':refs/heads/stable');
    f.refresh();
    const quiet = run('--repo', f.repo, '--dry-run');
    expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
    expect(quiet.stdout.split('\n')[0]).toBe('NOTHING_NEW: origin/main ' + f.shas['1.0.3']!.slice(0, 12) + ' is already released as v1.0.3; nothing newer is green');

    const refused = run('--repo', f.repo, '--dry-run', '--ref', f.shas['1.0.1']!);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('REFUSED: non-fast-forward');

    // Nothing green: the real cut goes red (exit 1), a dry run has answered (exit 0) and names every skip.
    fs.writeFileSync(path.join(shim, 'gh'), '#!/usr/bin/env bash\ncase "$*" in\n' + ciShimCases(GREEN.filter(c => c.name !== BACKSTOP_CHECK)) + '  *) exit 1 ;;\nesac\n', { mode: 0o755 });
    git(f.seed, 'push', '-q', '--delete', 'origin', 'stable', 'refs/tags/v1.0.3');
    f.refresh(); git(f.work, 'tag', '-d', 'v1.0.3');
    const noneDry = run('--repo', f.repo, '--dry-run');
    expect(noneDry.status, noneDry.stdout + noneDry.stderr).toBe(0);
    expect(noneDry.stdout.split('\n')[0]).toContain('NO_GREEN_COMMIT: no green commit among 4 on origin/main');
    expect(noneDry.stdout).toContain('SKIPPED: ' + f.shas['1.0.3']!.slice(0, 12) + ': no ' + BACKSTOP_CHECK + ' check run');
    const noneCut = run('--repo', f.repo);
    expect(noneCut.status).toBe(1);
    expect(execFileSync('git', ['ls-remote', f.origin, 'refs/heads/stable', 'refs/tags/*'], { encoding: 'utf8', timeout: 30_000 }).trim()).toBe('');
  });
});

const H = 3_600_000;
const isoZ = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Cut 1.0.3 for real (an annotated tag dated now); returns the floor's anchor, the tag time. */
function cutFirst(f: ReturnType<typeof fixture>) {
  const first = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
  if (!first.ok) throw new Error(JSON.stringify(first));
  const cut = cutRelease(first.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
  if (!cut.ok) throw new Error(cut.lines.join('\n'));
  f.refresh();
  const moved = stableMovedAt(f.git, f.gh, f.repo, f.shas['1.0.3']!);
  if (moved.at === null) throw new Error(moved.why);
  return moved.at;
}

describe('release-cut: dated incident', () => {
  const savedStateRoot = process.env.GSTACK_STATE_ROOT;
  afterEach(() => {
    if (savedStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT;
    else process.env.GSTACK_STATE_ROOT = savedStateRoot;
  });
  function incidentFixture() {
    const f = fixture();
    process.env.GSTACK_STATE_ROOT = path.join(f.base, 'state');
    return f;
  }

  const published = '2026-12-13T17:47:51Z';
  const deadline = Date.parse('2026-12-14T17:47:51Z');
  const policy = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, '../../.gstack/ship-policy.json'), 'utf8'));
  const names: string[] = policy.changelog_fragments.required_checks;
  const sources = ['free-tests', 'windows-smoke', 'version-gate', 'quality-gate', 'skill-docs', 'actionlint', 'plain-title'];
  const ok = (v: unknown) => ({ status: 0, stdout: JSON.stringify(v), stderr: '' });
  function setup(count = 1, money = false, tagged = false) {
    const f = incidentFixture();
    cutFirst(f);
    const baseline = f.shas['1.0.3']!;
    const commit = (pr: number) => {
      fs.writeFileSync(path.join(f.seed, 'rider'), String(pr));
      git(f.seed, 'add', '-A');
      git(f.seed, 'commit', '-qm', 'change ' + pr);
      const merge = git(f.seed, 'rev-parse', 'HEAD');
      return { pr, head: merge, merge };
    };
    fs.mkdirSync(path.join(f.seed, '.gstack'));
    fs.writeFileSync(path.join(f.seed, '.gstack/ship-policy.json'), JSON.stringify(policy));
    fs.mkdirSync(path.join(f.seed, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(f.seed, CUT_WORKFLOW), 'incident_20261213:\n');
    const skipPatch = path.resolve(import.meta.dir, '../../test/fixtures/gate-diff/rh1-skip');
    if (tagged) git(f.seed, 'apply', skipPatch + '.base.patch');
    const timing = commit(10);
    if (tagged) git(f.seed, 'apply', skipPatch + '.patch');
    if (money) fs.writeFileSync(path.join(f.seed, 'billing.ts'), 'const price_usd = 1;\n');
    const fixes = Array.from({ length: count }, (_, i) => commit(20 + i));
    const rider = commit(40);
    const ref = f.release('1.0.4', 'Workflow recovery.');
    f.refresh();
    const tree = git(f.work, 'rev-parse', ref + '^{tree}');
    const pin: Candidate = { policy: timing, fixes, stamp: { pr: 50, head: ref, merge: ref }, tree, tag: 'v1.0.4', issuer: 1 };
    const repo_key = repoIdentity(f.work).key;
    const noteFile = path.join(f.base, 'note');
    fs.writeFileSync(noteFile, `gstack-trains:release:${repo_key}:${ref}`);
    const blob = git(f.seed, 'hash-object', '-w', noteFile);
    const release = { schema: 1, kind: 'release', repo_key, sha: ref, tree, stable: baseline, branch: 'main', verdict: 'GREEN',
      updated_at: published, red_cases: [], run: { id: 83 }, nonce: 'fixture' };
    const add = (value: unknown) => {
      git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', JSON.stringify(value), blob);
      git(f.seed, 'push', '-q', 'origin', NOTES_REF);
    };
    add(release);
    const success = { head_sha: ref, status: 'completed', conclusion: 'success' };
    const checks = [...names, BACKSTOP_CHECK].map((name, i) => ({ ...success, name, id: 100 + i, completed_at: published, app: { slug: 'github-actions', id: 1 }, check_suite: { id: 200 + i } }));
    const runs = sources.map((file, i) => ({ ...success, path: `.github/workflows/${file}.yml`, id: 300 + i, event: 'pull_request', workflow_id: 400 + i, run_attempt: 1, check_suite_id: 200 + i }));
    const paid = { ...success, id: 83, path: '.github/workflows/evals.yml', event: 'workflow_dispatch', run_attempt: 1,
      head_branch: 'main', display_title: 'E2E Evals [eval-bg fixture]', updated_at: published };
    const weekly = { schema: 1, window: { start: published }, verdict: 'NO_CHANGE', candidate: { sha: ref }, stable: { sha: baseline },
      models: { sample: { n: 10, d: 0, lo: -1, hi: 1 } } };
    const ci: CiAtCommit = { check_runs: [...checks], workflow_runs: [...runs] };
    const gh: Gh = args => {
      const url = args.at(-1)!;
      if (args[0] === 'api') {
        const rest = ciRest(args, ci);
        if (rest) return rest;
        const match = /actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(url);
        if (match) return ok([{ total_count: 1, jobs: [checks[Number(match[1]) - 300]] }]);
        if (url.endsWith('/actions/runs/83')) return ok(paid);
        if (url.endsWith('/releases/tags/v1.0.3')) return ok({ published_at: published, tag_name: 'v1.0.3', draft: false });
        if (url.endsWith('/releases/tags/v1.0.4') && f.state.released.has('v1.0.4')) return ok({});
        if (url.includes('/comments?')) return ok([[]]);
      }
      if (args[1] === 'list') return ok([{ tagName: 'weekly-2026-w50' }]);
      if (args[1] === 'download') return ok(weekly);
      if (args[1] === 'view' && args[2] === 'v1.0.3') return ok({ publishedAt: published });
      return f.gh(args);
    };
    const ctx = { git: f.git, gh, repo: f.repo, root: f.work, trace: '7.1', baseline, previous: 'v1.0.3', published, now: () => deadline - H };
    const preview = () => previewIncident(ctx, pin, (c, _, p) => {
      const prChecks = checks.map(row => ({ ...row, head_sha: p.head }));
      const prRuns = runs.map(row => ({ ...row, head_sha: p.head }));
      const prGh: Gh = args => {
        const rest = ciRest(args, { check_runs: prChecks, workflow_runs: prRuns });
        if (rest) return rest;
        const job = /actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(args.at(-1)!);
        return job ? ok([{ total_count: 1, jobs: [prChecks[Number(job[1]) - 300]] }]) : gh(args);
      };
      return { pr: p.pr, checks: incidentChecks({ ...c, gh: prGh }, p.head), land: p.merge };
    });
    const args = ['--incident-20261213', 'workflow-recovery', '--ref', ref];
    const run = (input = args, candidate: Candidate | null = pin) => {
      const out: string[] = [], err: string[] = [];
      const exit = incidentCommand(input, ctx, candidate, s => out.push(s), s => err.push(s));
      return { exit, out: out.join('\n'), err: err.join('\n') };
    };
    const snapshot = () => [git(f.origin, 'show-ref'), [...f.state.released]];
    return { f, ctx, run, args, ref, pin, rider, checks, runs, ci, paid, weekly, release, add, preview, snapshot };
  }

  const digest = (s: string) => createHash('sha256').update(s).digest('hex');
  function withRecords(tagged = false) {
    const x = setup(1, true, tagged);
    const { f, ctx, pin } = x;
    pin.ownerDecision = digest('fixture-owner');
    const repo_key = repoIdentity(f.work).key;
    const comments = new Map<number, { body: string; id: number; created_at: string; updated_at: string; user: { id: number; type: string } }[]>();
    const prData = new Map<number, unknown>();
    const prior = ctx.gh;
    const pulls = [pin.policy, ...pin.fixes, pin.stamp];
    const rows = new Map<number, typeof x.checks[number]>();
    const prCi = new Map<string, CiAtCommit>();
    ctx.gh = args => {
      const url = args.at(-1)!;
      const pull = /\/pulls\/(\d+)$/.exec(url);
      if (pull) return ok(prData.get(Number(pull[1])));
      const comment = /issues\/(\d+)\/comments/.exec(url);
      if (comment) return ok([comments.get(Number(comment[1])) ?? []]);
      const job = /actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(url);
      if (job && rows.has(Number(job[1]))) return ok([{ total_count: 1, jobs: [rows.get(Number(job[1]))] }]);
      const id = /(?:commits\/|head_sha=)([a-f0-9]{40})/.exec(url)?.[1];
      return id && prCi.has(id) ? ciRest(args, prCi.get(id)!)! : prior(args);
    };
    for (const p of pulls) {
      const tree = git(f.seed, 'rev-parse', p.merge + '^{tree}');
      const parent = git(f.seed, 'rev-parse', p.merge + '^1');
      p.head = git(f.seed, 'commit-tree', tree, '-p', parent, '-m', 'fixture PR ' + p.pr);
      git(f.seed, 'push', '-q', 'origin', p.head + ':refs/heads/fixture-' + p.pr);
      const noteFile = path.join(f.base, 'land');
      fs.writeFileSync(noteFile, `gstack-trains:land:${repo_key}:${p.pr}:${p.head}`);
      const target = git(f.seed, 'hash-object', '-w', noteFile);
      const land = { schema: 1, kind: 'land', repo_key, pr: String(p.pr), pin: p.head, base_sha: parent, merge_sha: p.merge, tree, updated_at: published, landed_at: published };
      git(f.seed, 'notes', '--ref=' + NOTES_REF, 'add', '-m', JSON.stringify(land), target);
      const repo = { full_name: f.repo };
      prData.set(p.pr, { merged: true, merged_at: published, body: '', number: p.pr, merge_commit_sha: p.merge,
        base: { ref: 'main', repo }, head: { ref: p === pin.stamp ? 'release/1.0.4' : 'fixture', sha: p.head, repo } });
      const checks = x.checks.slice(0, names.length).map(j => ({ ...j, head_sha: p.head, id: j.id + p.pr * 100 }));
      const runs = x.runs.map((r, i) => {
        const id = r.id + p.pr * 100;
        rows.set(id, checks[i]!);
        return { ...r, head_sha: p.head, id };
      });
      prCi.set(p.head, { check_runs: checks, workflow_runs: runs });
      if (p === pin.stamp) continue;
      const targeted = p === pin.policy ? { classes: [], status: 'not-required' } : { classes: ['money'], status: 'done', digest: digest('fixture-targeted') };
      const record = { kind: 'owner-excluded-review-panel-only', ownerDecision: digest('fixture-owner'), repo: f.repo, pr: p.pr, head: p.head, tree,
        parent, merge: p.merge, mergedTree: tree, ci: incidentChecks(ctx, p.head).all, plan: digest('fixture-plan'), gateTagged: 0,
        pregate: { verdict: 'requires-remote cleared', uncleared: 0, digest: digest('fixture-pregate') },
        docs: { status: 'current', digest: digest('fixture-docs') }, targeted, findings: { open: 0, digest: digest('fixture-findings') } };
      const body = 'Incident-20261213 checks\n' + JSON.stringify(record);
      p.exclusion = { comment: p.pr, digest: digest(body), classes: p === pin.policy ? [] : ['money'] };
      comments.set(p.pr, [{ body, id: p.pr, created_at: published, updated_at: published, user: { id: pin.issuer, type: 'Bot' } }]);
    }
    git(f.seed, 'push', '-q', 'origin', NOTES_REF);
    f.refresh();
    return { ...x, comments, prCi };
  }

  test('one owner-excluded fix, policy and independent stamp verify through the real preview command, never granting publication', () => {
    const x = withRecords();
    const before = x.snapshot();
    const result = x.run();
    if (result.exit !== 0) throw new Error(result.err);
    expect(result.out).toContain(`ref=${x.ref} writes=0`);
    expect(result.out).toContain('INCIDENT_PREVIEW_OK');
    expect(x.run([...x.args, '--publish-20261213']).err).toContain('latest-unedited-publication-receipt');
    expect(x.snapshot()).toEqual(before);
  });

  test('only the single pinned, unedited checks record can replace the panel', () => {
    const x = withRecords();
    const before = x.snapshot();
    const records = x.comments.get(x.pin.policy.pr)!;
    const original = records[0]!;
    for (const bad of [{ ...original, user: { id: 2, type: 'Bot' } }, { ...original, updated_at: isoZ(deadline - H) }, { ...original, body: original.body + ' ' }]) {
      records[0] = bad;
      expect(x.run().err).toContain('one-unedited-checks-record');
    }
    records[0] = original;
    records.push({ ...original, body: 'Incident-20261213 checks withdrawn' });
    expect(x.run().err).toContain('one-unedited-checks-record');
    records.length = 0;
    expect(x.run().err).toContain('one-unedited-checks-record');
    expect(x.snapshot()).toEqual(before);
  });

  test('an authenticated record still needs the exact head, CI, pregate, docs and resolved findings', () => {
    const x = withRecords();
    const before = x.snapshot();
    const comment = x.comments.get(x.pin.policy.pr)![0]!;
    const original = JSON.parse(comment.body.split('\n')[1]!);
    for (const changes of [{ ownerDecision: digest('other') }, { head: x.ref }, { mergedTree: x.pin.tree }, { ci: digest('stale') }, { pregate: { ...original.pregate, uncleared: 1 } },
      { docs: { ...original.docs, status: 'blocked' } }, { findings: { ...original.findings, open: 1 } }]) {
      comment.body = 'Incident-20261213 checks\n' + JSON.stringify({ ...original, ...changes });
      x.pin.policy.exclusion!.digest = digest(comment.body);
      expect(x.run().exit).toBe(1);
    }
    expect(x.snapshot()).toEqual(before);
  });

  test('omitting money from both the record and pin does not remove a targeted obligation', () => {
    const x = withRecords();
    const fix = x.pin.fixes[0]!;
    const comment = x.comments.get(fix.pr)![0]!;
    const record = JSON.parse(comment.body.split('\n')[1]!);
    record.targeted = { classes: [], status: 'not-required' };
    comment.body = 'Incident-20261213 checks\n' + JSON.stringify(record);
    fix.exclusion = { comment: comment.id, digest: digest(comment.body), classes: [] };
    expect(x.run().err).toContain('required-targeted-proof');
  });

  test('a pinned zero cannot hide a gate edit in the exact fix range', () => {
    const x = withRecords(true);
    const before = x.snapshot();
    const result = x.run();
    expect(result.exit).toBe(1);
    expect(result.err).toContain('expected=matching-gate-scan');
    expect(x.snapshot()).toEqual(before);
  });

  test('only a complete zero for the selected commit range counts as zero', () => {
    const f = incidentFixture();
    const parent = f.shas['1.0.2']!, head = f.shas['1.0.3']!;
    expect(incidentGateCount(f.work, parent, head, parent)).toBe(0);
    expect(() => incidentGateCount(f.work, parent, head, parent, path.join(f.base, 'absent-scanner'))).toThrow('complete-gate-scan');
    expect(() => incidentGateCount(f.work, parent, head, null)).toThrow('known-gate-range');
    expect(() => incidentGateCount(f.work, parent, head, f.shas['1.0.1']!)).toThrow('complete-gate-scan');
    const dir = path.join(f.seed, 'test');
    fs.mkdirSync(dir);
    for (let i = 0; i < 51; ++i) fs.writeFileSync(path.join(dir, `case-${i}.test.ts`), 'const n = 1;\n');
    git(f.seed, 'add', '-A');
    git(f.seed, 'commit', '-qm', 'add files');
    const from = git(f.seed, 'rev-parse', 'HEAD');
    git(f.seed, 'rm', '-qr', 'test');
    git(f.seed, 'commit', '-qm', 'delete files');
    expect(() => incidentGateCount(f.seed, from, git(f.seed, 'rev-parse', 'HEAD'), from)).toThrow('complete-gate-scan');
  });

  test('only a successful job from the same workflow and head can replace a cancellation or a jobless failure', () => {
    const x = setup();
    const plain = x.checks[6]!;
    const previous = { ...x.runs[6]!, id: 17, check_suite_id: 27, conclusion: 'cancelled' };
    const cancel = { ...plain, id: 7, check_suite: { id: 27 }, conclusion: 'cancelled' };
    x.ci.workflow_runs!.push(previous);
    x.ci.check_runs.push(cancel, { ...cancel, id: 6, conclusion: 'success' });
    const check = () => incidentChecks(x.ctx, x.ref);
    expect(check().proof.at(-1)?.check).toBe(plain.id);
    previous.workflow_id++;
    expect(check).toThrow('successful-replacement');
    previous.workflow_id--;
    previous.head_sha = x.ctx.baseline;
    expect(check).toThrow();
    previous.head_sha = x.ref;
    x.ci.check_runs = [...x.checks];
    previous.conclusion = 'failure';
    expect(check().proof.at(-1)?.check).toBe(plain.id);
    x.ci.workflow_runs = [previous, ...x.runs.slice(0, 6)];
    expect(check).toThrow();
  });

  function workflowCli(x: ReturnType<typeof setup>, preload?: string) {
    const summary = path.join(x.f.base, 'summary');
    return spawnSync(process.execPath, [...bunIsolationArgs(), '--no-install', 'run', ...(preload ? ['--preload', preload] : []),
      path.resolve(import.meta.dir, '../scripts/release-cut.ts'), '--repo', 'garrytan/gstack', '--summary', summary, ...x.args], {
      cwd: x.f.work, timeout: 10_000, encoding: 'utf8', env: { ...process.env, GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1',
        GITHUB_REPOSITORY: 'garrytan/gstack', GITHUB_STEP_SUMMARY: summary, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' },
    });
  }

  test('the workflow CLI reaches the missing-pin refusal without a write', () => {
    const x = setup();
    const before = x.snapshot();
    const preload = path.join(x.f.base, 'unpinned.ts');
    fs.writeFileSync(preload, String.raw`
      Bun.plugin({ name: 'unpinned', setup(build) {
        build.onLoad({ filter: /incident-20261213\.ts$/ }, async ({ path }) => ({
          loader: 'ts',
          contents: (await Bun.file(path).text()).replace(/^const candidate: Candidate \| null = \{[\s\S]*?^\};/m, 'const candidate = null;'),
        }));
      } });
    `);
    const r = workflowCli(x, preload);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('INCIDENT_HELD expected=validated-stamp-pin actual=unavailable');
    expect(x.snapshot()).toEqual(before);
  });

  test('the pinned workflow CLI rejects another stamp before it reads proof or writes', () => {
    const x = setup();
    const before = x.snapshot();
    const r = workflowCli(x);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('INCIDENT_INVALID expected=exact-stamp-ref actual=mismatch effects=none');
    expect(x.snapshot()).toEqual(before);
  });

  for (const n of [1, 2]) test(`preview includes the first ${n} landed fix(es) and every rider without waiting for the rest`, () => {
    const x = setup(n);
    const before = x.snapshot();
    const ordinary = planRelease({ ...x.ctx, ref: x.ref });
    expect(ordinary).toMatchObject({ ok: false, code: 'REFUSED_FLOOR', plan: { exception: null } });
    const preview = x.preview();
    expect(preview.marker).toBe(`INCIDENT_PREVIEW_OK ${preview.digest} ref=${x.ref} writes=0`);
    expect(preview.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.evidence.span).toContain(x.rider.merge);
    expect(preview.evidence.pulls.map(p => p.pr)).toEqual([10, ...x.pin.fixes.map(p => p.pr), 50]);
    expect(x.preview().digest).toBe(preview.digest);
    x.paid.run_attempt++;
    expect(x.preview().digest).not.toBe(preview.digest);
    expect(() => publicationRecord(x.ctx, x.pin, preview)).toThrow('latest-unedited');
    const withdrawal = { id: 12, user: { id: 1, type: 'Bot' }, body: 'withdrawn', created_at: published, updated_at: published };
    const comments = { ...x.ctx, gh: () => ok([[withdrawal]]) };
    expect(() => publicationRecord(comments, x.pin, preview)).toThrow('separate-version-consent');
    withdrawal.updated_at = isoZ(deadline - H);
    expect(() => publicationRecord(comments, x.pin, preview)).toThrow('latest-unedited');
    expect(x.snapshot()).toEqual(before);
  });

  test('publication reads a preview log with terminal escapes but still requires the exact marker, attempt and head', () => {
    const x = setup();
    const preview = x.preview();
    const before = x.snapshot();
    const receipt = digest('fixture-publication');
    const comment = { id: 12, user: { id: x.pin.issuer, type: 'Bot' }, created_at: published, updated_at: published,
      body: `Incident-20261213 publish ${x.pin.tag} ${x.ref} preview=90.2 digest=${preview.digest} receipt=${receipt}` };
    const run = { ...x.paid, id: 90, run_attempt: 2, path: CUT_WORKFLOW, head_sha: git(x.f.work, 'rev-parse', 'HEAD') };
    const job = { ...x.checks[0]!, id: 91, name: 'Cut the release', head_sha: run.head_sha };
    const logs = { status: 0, stdout: `\x1b[36mstep\x1b[0m\r\n${published} ${preview.marker}\r\n`, stderr: '' };
    const gh: Gh = args => {
      const url = args.at(-1);
      if (url === `repos/${x.ctx.repo}/issues/${x.pin.stamp.pr}/comments?per_page=100`) return ok([[comment]]);
      if (url === `repos/${x.ctx.repo}/actions/runs/90`) return ok(run);
      if (url === `repos/${x.ctx.repo}/actions/runs/90/attempts/2/jobs?per_page=100`) return ok([{ total_count: 1, jobs: [job] }]);
      if (url === `repos/${x.ctx.repo}/actions/jobs/91/logs`) {
        if (logs.stdout.includes('\x1b') && !args.includes('--allow-escape-sequences')) {
          return { status: 1, stdout: '', stderr: 'the response contains terminal escape sequences' };
        }
        return logs;
      }
      throw new Error('unexpected API request');
    };
    const record = () => publicationRecord({ ...x.ctx, gh }, x.pin, preview);
    expect(record()).toContain(`preview=90.2 digest=${preview.digest} receipt=${receipt} comment=12`);
    logs.status = 1;
    expect(record).toThrow('positive-preview-marker');
    logs.status = 0;
    const valid = logs.stdout;
    logs.stdout = '';
    expect(record).toThrow('positive-preview-marker');
    logs.stdout = `${published} ${preview.marker} extra`;
    expect(record).toThrow('positive-preview-marker');
    logs.stdout = valid;
    run.run_attempt++;
    expect(record).toThrow('successful-preview-run');
    run.run_attempt--;
    expect(run.head_sha).not.toBe(x.ref);
    job.head_sha = x.ref;
    expect(record).toThrow('preview-job');
    run.head_sha = x.ref;
    expect(record).toThrow('successful-preview-run');
    expect(x.snapshot()).toEqual(before);
  });

  test('no fix, missing merge, a later stamp or a previously consumed window never qualify', () => {
    const x = setup(0);
    const before = x.snapshot();
    expect(() => x.preview()).toThrow('policy-plus-verified-fix');
    expect(() => incidentSpan(x.ctx, { ...x.pin, fixes: [{ ...x.rider, merge: x.ctx.baseline }] })).toThrow('first-parent');
    expect(x.snapshot()).toEqual(before);
    const later = x.f.release('1.0.5', 'Later fix.');
    x.f.refresh();
    expect(() => incidentSpan(x.ctx, { ...x.pin, fixes: [x.rider], stamp: { ...x.pin.stamp, merge: later } })).toThrow('first-eligible-stamp');
    git(x.f.seed, 'push', '-q', 'origin', x.ref + ':refs/heads/stable');
    expect(x.run().err).toContain('INCIDENT_PARTIAL');
    expect(x.run([...x.args.slice(0, 3), later]).err).toContain('INCIDENT_INVALID');
  });

  test('a lost tag reply or a release with no tag is not evidence that a fresh write is safe', () => {
    const x = setup();
    const { p } = x.preview();
    x.f.state.released.add(x.pin.tag);
    expect(x.run().err).toContain('INCIDENT_PARTIAL');
    x.f.state.released.delete(x.pin.tag);
    const writes: string[] = [];
    const lost: Git = args => {
      const result = x.f.git(args);
      return args[0] === 'push' ? { ok: false, out: 'no acknowledgment' } : result;
    };
    const cut = cutRelease({ ...p, incidentRecord: 'Incident-20261213: fixture' }, { ...x.ctx, git: lost, beforeWrite: step => { writes.push(step); } });
    expect(cut.ok).toBeFalse();
    expect(writes).toEqual(['tag']);
    expect(git(x.f.origin, 'rev-parse', x.pin.tag + '^{}')).toBe(x.ref);
    const before = x.snapshot();
    expect(x.run().err).toContain('INCIDENT_PARTIAL');
    expect(x.snapshot()).toEqual(before);
  });

  test('mixed, duplicate or malformed selectors, missing production pin, missing PR proof and expired attempts fail closed', () => {
    const x = setup();
    const before = x.snapshot();
    const docs = fs.readFileSync(path.resolve(import.meta.dir, '../docs/release-cut.md'), 'utf8');
    for (const tail of [['--daily'], ['--benchmark-waiver', 'private'], ['--security', 'private'], ['--regression', 'private'], x.args, ['--ref', x.ref], ['--mixed']]) {
      const r = x.run([...x.args, ...tail]);
      expect(r.exit).toBe(1);
      expect(r.err).toContain('INCIDENT_INVALID');
      expect(r.err).not.toContain('private');
    }
    expect(x.run(['--incident-20261213', 'other', '--ref', x.ref]).err).toContain('INCIDENT_INVALID');
    expect(x.run([...x.args.slice(0, 3), x.ref.toUpperCase()]).err).toContain('INCIDENT_INVALID');
    expect(x.run(x.args, null).err).toContain('validated-stamp-pin');
    expect(x.run([...x.args, '--publish-20261213']).err).toContain('INCIDENT_HELD');
    x.ctx.now = () => deadline;
    expect(x.run().err).toContain('outside-window');
    x.ctx.gh = () => { throw new Error('private'); };
    expect(x.run().err).toContain('actual=unexpected');
    x.ctx.gh = () => ({ status: null, stdout: '', stderr: 'private' });
    for (const r of [x.run([]), x.run(x.args, null), x.run()]) {
      expect(r.exit).toBe(1);
      expect(r.err).toMatch(/^INCIDENT_(INVALID|HELD|PARTIAL) expected=\S+ actual=\S+ effects=none retries=0 action=\S+ trace=7.1 crew\/docs\/release-cut.md#incident-/);
      expect(r.err).not.toContain('private');
      expect(docs).toContain('### ' + r.err.split('#').at(-1));
    }
    expect(x.snapshot()).toEqual(before);
  });

  test('check identities and latest attempt matter; unrelated pending statuses still hold', () => {
    const x = setup();
    const before = x.snapshot();
    const check = () => incidentChecks(x.ctx, x.ref);
    expect(check().proof.length).toBe(7);
    x.ci.statuses = [{ context: 'other', state: 'pending' }];
    expect(check).toThrow('green-PR-CI');
    x.ci.statuses = [];
    x.ci.check_runs = x.checks.slice(1);
    expect(check).toThrow('free-tests');
    x.ci.check_runs = [...x.checks];
    x.ci.workflow_runs!.push({ ...x.runs[0], id: 999 });
    expect(check).toThrow('current-workflow');
    x.ci.workflow_runs!.pop();
    x.runs[0]!.run_attempt++;
    expect(check).toThrow();
    x.runs[0]!.run_attempt--;
    x.checks.at(-1)!.conclusion = 'neutral';
    expect(x.run().err).toContain('INCIDENT_HELD');
    expect(() => x.preview()).toThrow();
    expect(x.snapshot()).toEqual(before);
  });

  test('only the current cut job is set aside, never unrelated running work, red holds, missing paid proof or a benchmark hold', () => {
    const x = setup();
    const before = x.snapshot();
    x.ci.workflow_runs!.push({ path: CUT_WORKFLOW, id: 96, status: 'in_progress' });
    x.ci.check_runs.push({ id: 97, name: 'Cut the release', status: 'in_progress', conclusion: null });
    x.f.state.api = { 'repos/o/r/actions/runs/96/jobs?filter=all&per_page=100': [{ jobs: [{ id: 97 }] }] };
    expect(x.preview().marker).toStartWith('INCIDENT_PREVIEW_OK');
    x.ci.check_runs.push({ id: 98, name: 'unrelated', status: 'in_progress', conclusion: null });
    expect(() => x.preview()).toThrow('REFUSED_FLOOR');
    x.ci.check_runs.pop();
    x.paid.head_sha = x.rider.merge;
    expect(() => x.preview()).toThrow('matching-paid-run');
    x.paid.head_sha = x.ref;
    x.weekly.verdict = 'HOLD';
    x.weekly.models.sample.hi = -0.1;
    expect(() => x.preview()).toThrow('clear-benchmark');
    x.weekly.verdict = 'INCOMPLETE';
    x.weekly.models.sample.hi = 1;
    expect(() => x.preview()).toThrow('clear-benchmark');
    expect(x.snapshot()).toEqual(before);
    x.add({ ...x.release, verdict: 'RED' });
    expect(() => x.preview()).toThrow('REFUSED_FLOOR');
    x.add({ kind: 'freeze', cleared_at: null });
    expect(() => x.preview()).toThrow('REFUSED_FLOOR');
  });

  for (const rolledBack of [false, true]) test(`tag only after ${rolledBack ? 'rollback' : 'expiry before stable push'} is never retried, even as an ordinary cut`, () => {
    const x = setup();
    const { p } = x.preview();
    const incidentRecord = 'Incident-20261213: fixture notes=' + createHash('sha256').update(p.notes).digest('hex');
    let now = deadline - 1;
    const result = cutRelease({ ...p, incidentRecord }, { ...x.ctx, now: () => now, beforeWrite: step => {
      if (step === 'stable') now = deadline;
    } });
    expect(result.ok).toBeFalse();
    expect(result.lines.at(-1)).toContain('expired');
    if (rolledBack) {
      git(x.f.origin, 'update-ref', 'refs/heads/stable', x.ref, x.ctx.baseline);
      git(x.f.origin, 'update-ref', 'refs/heads/stable', x.ctx.baseline, x.ref);
    }
    x.f.refresh();
    const before = x.snapshot();
    expect(x.run().err).toContain('INCIDENT_PARTIAL');
    expect(planRelease({ ...x.ctx, ref: x.ref, now: () => deadline + 100 * H })).toMatchObject({ ok: false, code: 'REFUSED' });
    expect(x.snapshot()).toEqual(before);
  });

  test('lost stable acknowledgment stops writes; ordinary finish after expiry preserves the evidence and does not move stable twice', () => {
    const x = setup();
    const { p } = x.preview();
    const incidentRecord = 'Incident-20261213: fixture notes=' + createHash('sha256').update(p.notes).digest('hex');
    const writes: string[] = [];
    const lost: Git = args => {
      const result = x.f.git(args);
      if (args[0] === 'push' && args[1]!.startsWith('--force-with-lease')) return { ok: false, out: 'no acknowledgment' };
      return result;
    };
    const cut = cutRelease({ ...p, incidentRecord }, { ...x.ctx, git: lost, beforeWrite: step => { writes.push(step); } });
    expect(cut.ok).toBeFalse();
    expect(writes).toEqual(['tag', 'stable']);
    x.f.refresh();
    const before = x.snapshot();
    expect(x.run().err).toContain('INCIDENT_PARTIAL');
    const finish = planRelease({ ...x.ctx, now: () => deadline + H });
    if (!finish.ok) throw new Error(finish.code);
    expect(finish.plan.stableAt).toBeTrue();
    expect(finish.plan.notes).toContain(incidentRecord);
    expect(cutRelease(finish.plan, { ...x.ctx, notesDir: x.f.base }).ok).toBeTrue();
    expect(x.snapshot()[0]).toEqual(before[0]);
    expect(x.f.state.released.has(x.pin.tag)).toBeTrue();
    expect(x.run().err).toContain('INCIDENT_PARTIAL');
  });
});

describe('release-cut: the 72-hour floor', () => {
  // Value: protects=Garry's rule that stable moves at most once per 72 h (2026-10-27), measured from the tag time of the release stable points at, with a 3 h
  // cron-jitter grace for scheduled runs only; fails_when=a hand cut lands before 72:00, a scheduled run before 69:00, the grace leaks to hand-run cuts, or a
  // refusal loses its code or NEXT_ALLOWED; why_new=no floor existed; seam=now is injected, the tag time is read back from the real annotated tag; no_claim=GitHub's cron timing
  test('a cut inside 72 h is REFUSED_FLOOR with both next-allowed times; 72:00 clears a hand cut, 69:00 a scheduled run, and the grace is schedule-only', () => {
    const f = fixture();
    const at = cutFirst(f);
    f.release('1.0.4', 'Later work.');
    f.refresh();
    const plan = (hours: number, scheduled = false) => planRelease({ repo: f.repo, git: f.git, gh: f.gh, scheduled, now: () => at + hours * H });

    const early = plan(FLOOR_HOURS - 1 / 3600);
    expect(early.ok).toBe(false);
    if (early.ok) return;
    expect(early.code).toBe('REFUSED_FLOOR');
    expect(early.message).toStartWith('stable moved to v1.0.3 at ' + isoZ(at) + ', 72.0 h ago; a hand-run cut needs 72 h;');
    expect(early.message).toContain('--security "<GHSA-…|CVE-…|#n>: why" --ref <fix sha>');
    expect(early.next).toBe(isoZ(at + 72 * H) + ' for a hand-run cut; ' + isoZ(at + 69 * H) + ' for a scheduled run');
    expect(early.plan!.sha).toBe(f.shas['1.0.4']);
    expect(early.plan!.floor.line).toBe('FLOOR: refused');

    const onTime = plan(FLOOR_HOURS);
    expect(onTime.ok, JSON.stringify(onTime)).toBe(true);
    if (onTime.ok) expect(onTime.plan.floor).toEqual({ verdict: 'clear', line: 'FLOOR: clear (stable moved to v1.0.3 at ' + isoZ(at) + ', 72.0 h ago; a hand-run cut needs 72 h)' });

    expect(SCHEDULED_GRACE_HOURS).toBe(3);
    const schedEarly = plan(FLOOR_HOURS - SCHEDULED_GRACE_HOURS - 1 / 3600, true);
    expect(schedEarly.ok).toBe(false);
    if (!schedEarly.ok) { expect(schedEarly.code).toBe('REFUSED_FLOOR'); expect(schedEarly.message).toContain('a scheduled run needs 69 h (72 h less 3 h cron grace)'); }
    const schedOk = plan(FLOOR_HOURS - SCHEDULED_GRACE_HOURS, true);
    expect(schedOk.ok, JSON.stringify(schedOk)).toBe(true);
    if (schedOk.ok) expect(schedOk.plan.notes).toContain('## r v1.0.4\n');
    const handInGrace = plan(70);
    expect(handInGrace.ok).toBe(false);
    if (!handInGrace.ok) expect(handInGrace.code).toBe('REFUSED_FLOOR');
  });

  // Value: protects=the floor's anchor is the annotated v<VERSION> tag on stable or its later release publish time, a stable it cannot date fails closed,
  // and the first cut and a finishing cut are not held; fails_when=a lightweight tag, an extra tag or the commit date stands in for the move, a delayed
  // release is ignored, or FLOOR_UNKNOWN passes; why_new=no floor existed; seam=gh release view is faked; no_claim=none beyond protects
  test('stableMovedAt: annotated tags only, the later release publish time wins; an undatable stable is FLOOR_UNKNOWN; the first and a finishing cut skip the floor', () => {
    const f = fixture();
    git(f.seed, 'tag', 'v1.0.2', f.shas['1.0.2']!);
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.2', f.shas['1.0.2'] + ':refs/heads/stable');
    f.refresh();
    const unknown = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: pastFloor });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.code).toBe('FLOOR_UNKNOWN');
      expect(unknown.message).toBe('no annotated v1.0.2 tag points at stable ' + f.shas['1.0.2']!.slice(0, 12) + ', so its last move cannot be dated; only a --security cut can move it until one does');
      expect(unknown.next).toBe('none until an annotated v<VERSION> tag dates the release stable points at');
    }
    // Value: protects=FLOOR_UNKNOWN's promise that a verified --security cut still moves an undatable stable; fails_when=the unknown branch returns before
    // the security check, stranding a security fix until someone hand-tags stable; why_new=the security test always starts from a dated stable; seam=none;
    // no_claim=verifySecurity (floorStatus takes the verified flag)
    expect(floorStatus({ git: f.git, gh: f.gh, repo: f.repo, prevStable: f.shas['1.0.2']!, sha: f.shas['1.0.3']!, exception: 'security', scheduled: false, now: pastFloor() }))
      .toEqual({ verdict: 'security', line: 'FLOOR: bypassed by the security exception (no annotated v1.0.2 tag points at stable ' + f.shas['1.0.2']!.slice(0, 12) + ', so its last move cannot be dated)' });

    git(f.seed, 'push', '-q', '--delete', 'origin', 'refs/tags/v1.0.2');
    git(f.work, 'tag', '-d', 'v1.0.2');
    git(f.seed, 'tag', '-d', 'v1.0.2');
    execFileSync('git', ['tag', '-a', 'v1.0.2', f.shas['1.0.2']!, '-m', 'gstack v1.0.2'], { cwd: f.seed, timeout: 30_000, env: { ...process.env, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_COMMITTER_DATE: '2026-10-20T10:00:00Z' } });
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.2');
    f.refresh();
    expect(stableMovedAt(f.git, f.gh, f.repo, f.shas['1.0.2']!)).toEqual({ at: Date.parse('2026-10-20T10:00:00Z'), tag: 'v1.0.2', published: false });
    const late: Gh = (args) => args[0] === 'release' && args[1] === 'view' && args[2] === 'v1.0.2' ? { status: 0, stdout: '{"publishedAt":"2026-10-21T09:30:00Z"}', stderr: '' } : f.gh(args);
    expect(stableMovedAt(f.git, late, f.repo, f.shas['1.0.2']!)).toEqual({ at: Date.parse('2026-10-21T09:30:00Z'), tag: 'v1.0.2', published: true });
    const held = planRelease({ repo: f.repo, git: f.git, gh: late, now: () => Date.parse('2026-10-24T09:00:00Z') });
    expect(held.ok).toBe(false);
    if (!held.ok) expect(held.next).toStartWith('2026-10-24T09:30:00Z for a hand-run cut');

    const base = { git: f.git, gh: f.gh, repo: f.repo, exception: null, scheduled: false, now: Date.now() };
    expect(floorStatus({ ...base, prevStable: null, sha: f.shas['1.0.3']! }).verdict).toBe('first');
    expect(floorStatus({ ...base, prevStable: f.shas['1.0.2']!, sha: f.shas['1.0.2']! }).verdict).toBe('finishing');

    // A newer hand-made annotated tag on stable, with no release, neither dates the move nor pins later runs to stable (a silent NOTHING_NEW stall).
    execFileSync('git', ['tag', '-a', 'v1.0.2-rc', f.shas['1.0.2']!, '-m', 'again'], { cwd: f.seed, timeout: 30_000, env: { ...process.env, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_COMMITTER_DATE: '2026-10-22T08:00:00Z' } });
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.2-rc');
    f.refresh();
    expect(stableMovedAt(f.git, late, f.repo, f.shas['1.0.2']!)).toEqual({ at: Date.parse('2026-10-21T09:30:00Z'), tag: 'v1.0.2', published: true });
    const pastStray = planRelease({ repo: f.repo, git: f.git, gh: late, now: () => Date.parse('2026-10-25T10:00:00Z') });
    expect(pastStray.ok, JSON.stringify(pastStray)).toBe(true);
    if (pastStray.ok) expect(pastStray.plan.tag).toBe('v1.0.3');
  });

  // Value: protects=the stable push is conditioned on the stable the floor read, so two overlapping cuts cannot both move it; fails_when=the push is a plain
  // fast-forward that succeeds over a move made after planning; why_new=cuts never raced before the floor made the move time matter; seam=none (real bare origin);
  // no_claim=none beyond protects
  // Value: protects=a cut whose tag was pushed long before stable moved (a failed stable push, retried later) is still held by the floor and is dated by
  // its release, not by the old tag; fails_when=the old tag time lets the next cut through early or the retry skips the floor; why_new=the half-done tests
  // cover a missing release only; seam=gh release view is faked; no_claim=none beyond protects
  test('a tag pushed earlier without moving stable is held by the floor, and once promoted its release publish time dates the move', () => {
    const f = fixture();
    const at = cutFirst(f);
    const hot = f.release('1.0.4', 'Later work.');
    execFileSync('git', ['tag', '-a', 'v1.0.4', hot, '-m', 'gstack v1.0.4 (regular release)'], { cwd: f.seed, timeout: 30_000, env: { ...process.env, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.4');
    f.refresh();
    const held = planRelease({ repo: f.repo, ref: hot, git: f.git, gh: f.gh, now: () => at + 10 * H });
    expect(held.ok).toBe(false);
    if (!held.ok) { expect(held.code).toBe('REFUSED_FLOOR'); expect(held.plan!.tagExists).toBe('same'); }
    const promo = planRelease({ repo: f.repo, ref: hot, git: f.git, gh: f.gh, now: () => at + 72 * H });
    expect(promo.ok, JSON.stringify(promo)).toBe(true);
    if (!promo.ok) return;
    const cut = cutRelease(promo.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(cut.lines).toEqual(['TAG: v1.0.4 already names ' + hot.slice(0, 12), 'STABLE: ' + f.shas['1.0.3']!.slice(0, 12) + ' -> ' + hot.slice(0, 12), 'RELEASE: v1.0.4 published https://github.com/o/r/releases/tag/v1.0.4']);
    f.refresh();
    const published = isoZ(at + 72 * H);
    const viaRelease: Gh = (args) => args[0] === 'release' && args[1] === 'view' && args[2] === 'v1.0.4' ? { status: 0, stdout: JSON.stringify({ publishedAt: published }), stderr: '' } : f.gh(args);
    expect(stableMovedAt(f.git, viaRelease, f.repo, hot)).toEqual({ at: Date.parse(published), tag: 'v1.0.4', published: true });
    f.release('1.0.5', 'Even later.');
    f.refresh();
    const next = planRelease({ repo: f.repo, git: f.git, gh: viaRelease, now: () => at + 100 * H });
    expect(next.ok).toBe(false);
    if (!next.ok) { expect(next.code).toBe('REFUSED_FLOOR'); expect(next.message).toStartWith('stable moved to v1.0.4 at ' + published + ', 28.0 h ago'); }
  });

  // Value: protects=the floor fails closed when the move cannot be dated: a release that cannot be read is FLOOR_UNKNOWN, a stable whose release was never
  // published is finished before stable moves again, and a future-dated tag holds from now; fails_when=a transient gh failure or a half-done cut lets the
  // floor fall back to an old tag date; why_new=both adversarial reviews reproduced that bypass; seam=gh is faked; no_claim=none beyond protects
  test('an unreadable release is FLOOR_UNKNOWN; an unpublished stable release is finished first; a future-dated tag holds from now', () => {
    const f = fixture();
    const at = cutFirst(f);
    const hot = f.release('1.0.4', 'Later work.');
    f.refresh();
    const flaky: Gh = (args) => args[0] === 'release' && args[1] === 'view' ? { status: 1, stdout: '', stderr: 'HTTP 503: Service Unavailable' } : f.gh(args);
    const unread = planRelease({ repo: f.repo, git: f.git, gh: flaky, now: () => at + 100 * H });
    expect(unread.ok).toBe(false);
    if (!unread.ok) { expect(unread.code).toBe('FLOOR_UNKNOWN'); expect(unread.message).toStartWith('cannot read the release for v1.0.3 (HTTP 503: Service Unavailable), so its last move cannot be dated'); }

    // stable moved to 1.0.4 but its release failed: the next window run finishes 1.0.4 instead of moving on to 1.0.5.
    f.state.createFails = 'v1.0.4';
    const promo = planRelease({ repo: f.repo, ref: hot, git: f.git, gh: f.gh, now: () => at + 72 * H });
    expect(promo.ok).toBe(true);
    if (!promo.ok) return;
    expect(cutRelease(promo.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(false);
    delete f.state.createFails;
    const newer = f.release('1.0.5', 'Even later.');
    f.refresh();
    const finish = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: () => at + 100 * H });
    expect(finish.ok, JSON.stringify(finish)).toBe(true);
    if (finish.ok) { expect(finish.plan.sha).toBe(hot); expect(finish.plan.floor.verdict).toBe('finishing'); }
    const past = planRelease({ repo: f.repo, ref: newer, git: f.git, gh: f.gh, now: () => at + 200 * H });
    expect(past.ok).toBe(false);
    if (!past.ok) { expect(past.code).toBe('FLOOR_UNKNOWN'); expect(past.message).toBe('stable moved to v1.0.4 but its release is not published, so the tag cannot date the move; finish that cut first (a run without --ref finishes it)'); }

    const future = floorStatus({ git: f.git, gh: (args) => args[0] === 'release' ? { status: 0, stdout: JSON.stringify({ publishedAt: '2099-01-01T00:00:00Z' }), stderr: '' } : f.gh(args), repo: f.repo, prevStable: hot, sha: newer, exception: null, scheduled: false, now: at });
    expect(future.verdict).toBe('refused');
    expect(future.next).toStartWith(isoZ(at + 72 * H) + ' for a hand-run cut');
  });

  test('cutRelease refuses to push a stable that the candidate does not descend from', () => {
    const f = fixture();
    git(f.seed, 'push', '-q', 'origin', f.shas['1.0.2'] + ':refs/heads/stable');
    f.refresh();
    const planned = planRelease({ repo: f.repo, ref: f.shas['1.0.3'], git: f.git, gh: f.gh, security: undefined });
    const plan = planned.ok ? planned.plan : planned.plan!;
    const cut = cutRelease({ ...plan, sha: f.shas['1.0.1']!, tag: 'v1.0.1', stableAt: false, prevStable: f.shas['1.0.2']! }, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(cut.ok).toBe(false);
    expect(cut.lines.at(-1)).toBe('STABLE: refused: ' + f.shas['1.0.1']!.slice(0, 12) + ' does not descend from stable ' + f.shas['1.0.2']!.slice(0, 12));
    expect(git(f.origin, 'rev-parse', 'refs/heads/stable')).toBe(f.shas['1.0.2']);
  });

  test('a stable that moved after planning fails the push with a lease error and stays where the other cut put it', () => {
    const f = fixture();
    const planned = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    git(f.seed, 'push', '-q', 'origin', f.shas['1.0.1'] + ':refs/heads/stable');
    const cut = cutRelease(planned.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base });
    expect(cut.ok).toBe(false);
    expect(cut.lines.at(-1)).toStartWith('STABLE: push failed (stable moved since this plan read it, or the push was rejected): ');
    expect(git(f.origin, 'rev-parse', 'refs/heads/stable')).toBe(f.shas['1.0.1']);
  });
});

describe('release-cut: the security exception', () => {
  // Value: protects=a security cut passes the floor only with --ref and a reason the tool ties to the released commits (a commit naming the GHSA/CVE, a
  // security-labelled #n a commit references, or an advisory whose package changes in package.json/bun.lock), its reason reaches the tag and the notes, a
  // retry recovers it from the tag, and the next regular cut lists the versions since it; fails_when=a free-text reason or one naming an unrelated id
  // bypasses the floor, a security cut runs without --ref, or the notes misstate either release; why_new=no exception existed; seam=gh advisories and
  // issues are faked; no_claim=that the change fixes the advisory (attested)
  test('verified reasons bypass the floor; unverifiable ones are REFUSED_SECURITY; the reason survives a retry; the next regular cut starts at the security release', () => {
    const f = fixture();
    const at = cutFirst(f);
    const fix = f.release('1.0.4', 'Hardens tar extraction.', { message: 'v1.0.4: harden tar paths (GHSA-2345-cfgh-jmpq)' });
    const labelled = f.release('1.0.5', 'Escapes the summary.', { message: 'v1.0.5 (#77)' });
    const bump = f.release('1.0.6', 'Bumps left-pad.', { message: 'chore(deps): bump left-pad', files: { 'package.json': '{\n  "dependencies": {\n    "left-pad": "1.3.0"\n  }\n}\n' } });
    f.refresh();
    const now = () => at + H;
    const sec = (ref: string | undefined, reason: string) => planRelease({ repo: f.repo, ref, git: f.git, gh: f.gh, now, security: reason });

    const noRef = sec(undefined, 'GHSA-2345-cfgh-jmpq: tar path traversal');
    expect(noRef.ok).toBe(false);
    if (!noRef.ok) expect(noRef).toMatchObject({ code: 'REFUSED_SECURITY', message: '--security needs --ref <the fix commit>: a security cut releases up to the fix, never whatever is newest' });
    const bare = sec(fix, 'urgent, trust me');
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare).toMatchObject({ code: 'REFUSED_SECURITY', message: 'the reason names no GHSA-…, CVE-… or #<n> to verify' });
    const unrelated = sec(fix, 'CVE-2026-12345 in tar');
    expect(unrelated.ok).toBe(false);
    if (!unrelated.ok) expect(unrelated.message).toBe('nothing in ' + f.shas['1.0.3']!.slice(0, 12) + '..' + fix.slice(0, 12) + ' ties the reason to the release: CVE-2026-12345: no commit names it and the advisory database has no entry for it');
    const unlabelled = sec(labelled, '#77: summary injection');
    expect(unlabelled.ok).toBe(false);
    if (!unlabelled.ok) expect(unlabelled.message).toEndWith('#77: cannot read it');
    const unreferenced = sec(fix, '#78');
    expect(unreferenced.ok).toBe(false);
    if (!unreferenced.ok) expect(unreferenced.message).toEndWith('#78: cannot read it, no commit in the span references it');

    f.state.api = {
      'repos/o/r/issues/77': { labels: [{ name: 'bug' }] },
      'repos/o/r/issues/79': { labels: [{ name: 'Security' }] },
      'advisories/GHSA-9999-xxxx-wwww': { vulnerabilities: [{ package: { name: 'left-pad', ecosystem: 'npm' } }] },
      'advisories?cve_id=CVE-2026-55555': [{ vulnerabilities: [{ package: { name: 'left-pad', ecosystem: 'npm' } }] }],
    };
    const noLabel = sec(labelled, '#77: summary injection');
    if (!noLabel.ok) expect(noLabel.message).toEndWith('#77: no security label');
    f.state.api['repos/o/r/issues/77'] = { labels: [{ name: 'Security' }] };
    const byLabel = sec(labelled, '#77: summary injection');
    expect(byLabel.ok, JSON.stringify(byLabel)).toBe(true);
    if (byLabel.ok) { expect(byLabel.plan.exception!.evidence).toBe('#77 carries the security label and commit ' + labelled.slice(0, 12) + ' references it'); expect(byLabel.plan.ridingAlong).toBe(1); }
    const labelOnly = sec(labelled, '#79');
    if (!labelOnly.ok) expect(labelOnly.message).toEndWith('#79: no commit in the span references it');
    for (const id of ['GHSA-9999-xxxx-wwww', 'CVE-2026-55555']) {
      const byAdvisory = sec(bump, id);
      expect(byAdvisory.ok, JSON.stringify(byAdvisory)).toBe(true);
      if (byAdvisory.ok) expect(byAdvisory.plan.exception!.evidence).toBe('advisory ' + id + ' lists left-pad, which changes in package.json/bun.lock');
    }

    const verified = sec(fix, 'ghsa-2345-CFGH-jmpq: tar\npath traversal \`x\`');
    expect(verified.ok, JSON.stringify(verified)).toBe(true);
    if (!verified.ok) return;
    const reason = 'ghsa-2345-CFGH-jmpq: tar path traversal ' + "'x'";
    expect(verified.plan.exception).toEqual({ kind: 'security', reason, evidence: 'commit ' + fix.slice(0, 12) + ' names GHSA-2345-cfgh-jmpq' });
    expect(verified.plan.floor.verdict).toBe('security');
    expect(verified.plan.ridingAlong).toBe(0);
    expect(verified.plan.notes).toContain('## r v1.0.4 (security release)\n\n**Security release:** \`' + reason + '\` (verified: commit ' + fix.slice(0, 12) + ' names GHSA-2345-cfgh-jmpq).');
    expect(describePlan(verified.plan, false)).toEqual(expect.arrayContaining(['SECURITY: `' + reason + '` (verified: commit ' + fix.slice(0, 12) + ' names GHSA-2345-cfgh-jmpq)', 'RIDING_ALONG: 0 other versions ship with the fix']));

    // The release step fails; a scheduled retry with no --security finishes it with the same reason, read back from the tag.
    f.state.createFails = 'v1.0.4';
    expect(cutRelease(verified.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(false);
    delete f.state.createFails;
    expect(git(f.origin, 'cat-file', '-p', 'v1.0.4')).toContain('r v1.0.4 (security release)\n\nSecurity: ' + reason + '\nVerified: commit ' + fix.slice(0, 12));
    f.refresh();
    const retry = planRelease({ repo: f.repo, ref: fix, git: f.git, gh: f.gh, now, scheduled: true });
    expect(retry.ok, JSON.stringify(retry)).toBe(true);
    if (!retry.ok) return;
    expect(retry.plan.stableAt).toBe(true);
    expect(retry.plan.exception!.reason).toBe(reason);
    expect(retry.plan.notes).toBe(verified.plan.notes);
    expect(cutRelease(retry.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(true);
    f.refresh();

    // The floor now counts from the security release; the next regular cut lists only what came after it.
    const moved = stableMovedAt(f.git, f.gh, f.repo, fix);
    if (moved.at === null) throw new Error(moved.why);
    const movedAt = moved.at;
    const held = planRelease({ repo: f.repo, git: f.git, gh: f.gh, scheduled: true, now: () => movedAt + 68 * H });
    expect(held.ok).toBe(false);
    if (!held.ok) { expect(held.code).toBe('REFUSED_FLOOR'); expect(held.message).toStartWith('stable moved to v1.0.4 at '); }
    const next = planRelease({ repo: f.repo, git: f.git, gh: f.gh, scheduled: true, now: () => movedAt + 69 * H });
    expect(next.ok, JSON.stringify(next)).toBe(true);
    if (!next.ok) return;
    expect(next.plan.exception).toBeNull();
    expect(next.plan.prevTag).toBe('v1.0.4');
    expect(next.plan.notes).toContain('## r v1.0.6\n');
    expect(next.plan.ridingAlong).toBe(1);
    expect(next.plan.notes).toContain('compare/v1.0.4...v1.0.6');
    expect(next.plan.notes).not.toContain('Hardens tar extraction.');
    expect(next.plan.notes).not.toContain('Security release');
  }, 30_000);

  // Value: protects=a finishing security cut keeps its tag's recorded evidence (no live re-check that a removed label or a gh failure can break), a tag that
  // recorded a security cut but never moved stable cannot pass the floor without an explicit verified --security, and the advisory path counts only npm
  // packages whose own entry changed; fails_when=a forged or stale tag bypasses the floor, finishing is blocked, or a transitive name verifies; why_new=adversarial findings
  // 1, 4 and 5; seam=gh is faked; no_claim=none beyond protects
  test('recorded evidence finishes a security cut; an unmoved security tag needs --security again; advisories match only npm packages whose own entry changed', () => {
    const f = fixture();
    const at = cutFirst(f);
    const fix = f.release('1.0.4', 'Escapes the summary.', { message: 'v1.0.4 (#77)' });
    f.refresh();
    f.state.api = { 'repos/o/r/issues/77': { labels: [{ name: 'security' }] } };
    const sec = planRelease({ repo: f.repo, ref: fix, git: f.git, gh: f.gh, now: () => at + H, security: '#77: summary injection' });
    expect(sec.ok, JSON.stringify(sec)).toBe(true);
    if (!sec.ok) return;
    f.state.createFails = 'v1.0.4';
    expect(cutRelease(sec.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(false);
    delete f.state.createFails;
    f.refresh();
    f.state.api = {};
    const finish = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: () => at + 2 * H, scheduled: true });
    expect(finish.ok, JSON.stringify(finish)).toBe(true);
    if (finish.ok) expect(finish.plan.exception).toEqual(sec.plan.exception);

    // A security-recorded tag at a commit stable never reached.
    const later = f.release('1.0.5', 'Later.', { message: 'v1.0.5 (#78)' });
    execFileSync('git', ['tag', '-a', 'v1.0.5', later, '-m', 'gstack v1.0.5 (security release)\n\nSecurity: #78: forged\nVerified: nothing'], { cwd: f.seed, timeout: 30_000, env: { ...process.env, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.5');
    f.refresh();
    const forged = planRelease({ repo: f.repo, ref: later, git: f.git, gh: f.gh, now: () => at + 3 * H, scheduled: true });
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged).toMatchObject({ code: 'REFUSED_SECURITY', message: 'tag v1.0.5 records a security cut that has not moved stable; run it again with --security and --ref ' + later.slice(0, 12) + ' so the reason is verified' });

    const lock = '{\n  "packages": {\n    "app": ["app@1.0.0", "", { "dependencies": { "zod": "^3" } }, "sha512-x"],\n  }\n}\n';
    const bump = f.release('1.0.6', 'Bumps app.', { message: 'chore(deps): bump app', files: { 'bun.lock': lock } });
    f.refresh();
    const verify = (api: Record<string, unknown>, reason: string) => { f.state.api = api; return verifySecurity({ reason, git: f.git, gh: f.gh, repo: f.repo, from: later, to: bump }); };
    expect(verify({ 'advisories/GHSA-2222-3333-4444': { vulnerabilities: [{ package: { name: 'zod', ecosystem: 'npm' } }] } }, 'GHSA-2222-3333-4444').ok).toBe(false);
    expect(verify({ 'advisories/GHSA-2222-3333-4444': { vulnerabilities: [{ package: { name: 'app', ecosystem: 'pip' } }] } }, 'GHSA-2222-3333-4444').ok).toBe(false);
    expect(verify({ 'advisories/GHSA-2222-3333-4444': { vulnerabilities: [{ package: { name: 'app', ecosystem: 'npm' } }] } }, 'GHSA-2222-3333-4444'))
      .toEqual({ ok: true, evidence: 'advisory GHSA-2222-3333-4444 lists app, which changes in package.json/bun.lock' });
  });

  test('sanitizeReason keeps one public line: no control characters or backticks, at most 300 characters; #12a and &#13; are not issue numbers', () => {
    expect(sanitizeReason('  CVE-2026-1234:\r\n a\tb \`c\`  ')).toBe("CVE-2026-1234: a b 'c'");
    expect(sanitizeReason('#1 ' + 'x'.repeat(400)).length).toBe(300);
    expect(verifySecurity({ reason: 'see #12a and &#13;', git: () => ({ ok: true, out: '' }), gh: () => ({ status: 1, stdout: '', stderr: '' }), repo: 'o/r', from: null, to: 'f'.repeat(40) }))
      .toEqual({ ok: false, why: 'the reason names no GHSA-…, CVE-… or #<n> to verify' });
  });
});

describe('release-cut: the regression exception', () => {
  // Value: protects=Garry's "Regression" (2026-10-28): a fix for behavior that worked in an earlier stable release passes the floor only with --ref, a
  // regression-labelled #n a released commit references, and exactly one annotated v<X> strictly behind the current stable; it is recorded in the tag and
  // notes like a security cut, a retry recovers it, labels do not cross kinds, and the floor restarts from it; fails_when=a free-text claim, a main-only
  // break (v<X> == stable), an unknown or lightweight tag, a security label or an unreferenced #n bypasses the floor, or the record is lost; why_new=no
  // regression exception existed; seam=gh issues are faked; no_claim=that the behavior really worked in v<X> (attested by the label and the reason)
  test('verified regression reasons bypass a dated floor; every unverifiable claim is REFUSED_REGRESSION; the record survives a retry and restarts the floor', () => {
    const f = fixture();
    const first = cutFirst(f);
    f.release('1.0.4', 'Regular work.');
    f.refresh();
    const second = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: () => first + 73 * H });
    expect(second.ok, JSON.stringify(second)).toBe(true);
    if (!second.ok) return;
    expect(cutRelease(second.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(true);
    f.refresh();
    const moved = stableMovedAt(f.git, f.gh, f.repo, f.shas['1.0.4']!);
    if (moved.at === null) throw new Error(moved.why);
    const fix = f.release('1.0.5', 'Restores the update check.', { message: 'v1.0.5: restore the update check (#91)' });
    git(f.seed, 'tag', 'v1.0.1', f.shas['1.0.1']!);
    execFileSync('git', ['tag', '-a', 'v1.0.2', f.shas['1.0.2']!, '-m', 'gstack v1.0.2 (regular release)'], { cwd: f.seed, timeout: 30_000, env: { ...process.env, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.1', 'refs/tags/v1.0.2');
    f.refresh();
    const now = () => moved.at + H;
    const reg = (ref: string | undefined, reason: string, extra: { security?: string } = {}) => planRelease({ repo: f.repo, ref, git: f.git, gh: f.gh, now, regression: reason, ...extra });
    const reason = '#91: the update check stopped running; it worked in v1.0.3.';
    const refused = (r: ReturnType<typeof reg>) => { expect(r.ok).toBe(false); return r.ok ? '' : (expect(r.code).toBe('REFUSED_REGRESSION'), r.message); };

    expect(refused(reg(undefined, reason))).toBe('--regression needs --ref <the fix commit>: a regression cut releases up to the fix, never whatever is newest');
    expect(refused(reg(fix, reason, { security: 'CVE-2026-1: x' }))).toBe('--security and --regression together: a cut carries one exception, so its notes make one claim');
    expect(refused(reg(fix, '#91: the update check broke'))).toBe('the reason must name exactly one earlier stable release v<X> the behavior worked in and the regression-labelled #<n> it fixes (named 0 releases and 1 #<n>)');
    expect(refused(reg(fix, '#91: worked in v1.0.3 and v1.0.2'))).toContain('(named 2 releases and 1 #<n>)');
    expect(refused(reg(fix, 'worked in v1.0.3'))).toContain('(named 1 release and 0 #<n>)');
    expect(refused(reg(fix, '#91: worked in v1.0.4'))).toBe('v1.0.4 is not an earlier stable release: it must sit strictly behind the current stable ' + f.shas['1.0.4']!.slice(0, 12) + ', since a fix for something the current stable still does right needs no exception');
    expect(refused(reg(fix, '#91: worked in v9.9.9'))).toBe('v9.9.9 is not an annotated release tag here, so it cannot be the earlier stable release the behavior worked in');
    expect(refused(reg(fix, '#91: worked in v1.0.1'))).toBe('v1.0.1 is not an annotated release tag here, so it cannot be the earlier stable release the behavior worked in');
    // An annotated tag a half-done cut left behind, with no published release, never ran as stable.
    expect(refused(reg(fix, '#91: worked in v1.0.2'))).toBe('v1.0.2 has no published release, so team installs never ran it as stable');
    f.state.api = { 'repos/o/r/issues/91': { labels: [{ name: 'security' }] }, 'repos/o/r/issues/92': { labels: [{ name: 'regression' }] } };
    expect(refused(reg(fix, reason))).toEndWith('#91: no regression label');
    expect(refused(reg(fix, '#92: worked in v1.0.3'))).toEndWith('#92: no commit in the span references it');
    f.state.api['repos/o/r/issues/91'] = { labels: [{ name: 'Regression' }] };
    const crossed = planRelease({ repo: f.repo, ref: fix, git: f.git, gh: f.gh, now, security: '#91: x' });
    expect(crossed.ok).toBe(false);
    if (!crossed.ok) { expect(crossed.code).toBe('REFUSED_SECURITY'); expect(crossed.message).toEndWith('#91: no security label'); }

    const verified = reg(fix, reason);
    expect(verified.ok, JSON.stringify(verified)).toBe(true);
    if (!verified.ok) return;
    const evidence = '#91 carries the regression label and commit ' + fix.slice(0, 12) + ' references it; v1.0.3 (' + f.shas['1.0.3']!.slice(0, 12) + ') is an earlier stable release';
    expect(verified.plan.exception).toEqual({ kind: 'regression', reason, evidence });
    expect(verified.plan.floor).toEqual({ verdict: 'regression', line: 'FLOOR: bypassed by the regression exception (stable moved to v1.0.4 at ' + isoZ(moved.at) + ', 1.0 h ago)' });
    expect(verified.plan.notes).toContain('## r v1.0.5 (regression release)\n\n**Regression release:** \`' + reason + '\` (verified: ' + evidence + ').');
    expect(describePlan(verified.plan, false)).toContain('REGRESSION: \`' + reason + '\` (verified: ' + evidence + ')');

    // The release step fails; a scheduled retry with no flag finishes it with the record read back from the tag.
    f.state.createFails = 'v1.0.5';
    expect(cutRelease(verified.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(false);
    delete f.state.createFails;
    expect(git(f.origin, 'cat-file', '-p', 'v1.0.5')).toContain('r v1.0.5 (regression release)\n\nRegression: ' + reason + '\nVerified: ' + evidence);
    f.refresh();
    f.state.api = {};
    const retry = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: () => moved.at + 2 * H, scheduled: true });
    expect(retry.ok, JSON.stringify(retry)).toBe(true);
    if (!retry.ok) return;
    expect(retry.plan.exception).toEqual(verified.plan.exception);
    expect(cutRelease(retry.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(true);
    f.refresh();

    // The floor restarts from the regression release: the next scheduled cut 30 h later is held.
    const later = f.release('1.0.6', 'Later.', { message: 'v1.0.6 (#93)' });
    f.refresh();
    const held = planRelease({ repo: f.repo, git: f.git, gh: f.gh, now: () => moved.at + 32 * H, scheduled: true });
    expect(held.ok).toBe(false);
    if (!held.ok) { expect(held.code).toBe('REFUSED_FLOOR'); expect(held.message).toStartWith('stable moved to v1.0.5 at '); }

    // A regression-recorded tag stable never reached cannot pass with the other flag.
    execFileSync('git', ['tag', '-a', 'v1.0.6', later, '-m', 'gstack v1.0.6 (regression release)\n\nRegression: #93: forged\nVerified: nothing'], { cwd: f.seed, timeout: 30_000, env: { ...process.env, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
    git(f.seed, 'push', '-q', 'origin', 'refs/tags/v1.0.6');
    f.refresh();
    const forged = planRelease({ repo: f.repo, ref: later, git: f.git, gh: f.gh, now: () => moved.at + 3 * H, security: 'CVE-2026-2: x' });
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged).toMatchObject({ code: 'REFUSED_REGRESSION', message: 'tag v1.0.6 records a regression cut that has not moved stable; run it again with --regression and --ref ' + later.slice(0, 12) + ' so the reason is verified' });
    // A different reason than the tag recorded would publish notes the tag (and a later retry) contradicts.
    const other = planRelease({ repo: f.repo, ref: later, git: f.git, gh: f.gh, now: () => moved.at + 3 * H, regression: '#93: worked in v1.0.4: other' });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other).toMatchObject({ code: 'REFUSED_REGRESSION', message: 'tag v1.0.6 records the regression reason "#93: forged"; run it again with that same reason so the tag and the notes agree' });
  }, 30_000);

  // Value: protects=an undatable stable and the very first cut stay closed to a regression claim (FLOOR_UNKNOWN is security-only; nothing earlier worked
  // before stable existed); fails_when=a regression cut moves a stable whose last move cannot be dated, or anchors to no release; why_new=the security
  // exception alone passed FLOOR_UNKNOWN; seam=none; no_claim=none beyond protects
  test('a regression cut does not pass FLOOR_UNKNOWN, and with no stable yet nothing earlier can have worked', () => {
    const f = fixture();
    git(f.seed, 'push', '-q', 'origin', f.shas['1.0.2'] + ':refs/heads/stable');
    f.refresh();
    expect(floorStatus({ git: f.git, gh: f.gh, repo: f.repo, prevStable: f.shas['1.0.2']!, sha: f.shas['1.0.3']!, exception: 'regression', scheduled: false, now: pastFloor() }).verdict).toBe('unknown');
    expect(verifyRegression({ reason: '#1: worked in v1.0.0', git: f.git, gh: f.gh, repo: f.repo, from: null, to: f.shas['1.0.3']!, stable: null }))
      .toEqual({ ok: false, why: 'there is no stable release yet, so nothing earlier can have worked' });
  });
});

describe.skipIf(process.platform === 'win32')('release-cut: refusals at the workflow entry point', () => {
  // Value: protects=the CLI contract for refusals: REFUSED_FLOOR then NEXT_ALLOWED on the first two lines, the plan after them, nothing pushed, exit 1 for a
  // hand cut and an ::error:: annotation, exit 0 with a ::notice:: on the schedule or a dry run, REFUSED_SECURITY and FLOOR_UNKNOWN red on every trigger,
  // and usage (exit 2) for an empty --security; fails_when=a refusal is silent, exits green on a hand cut, red on a scheduled hold, or pushes; why_new=no
  // refusal codes existed; seam=a gh shim on PATH; no_claim=GitHub's rendering of annotations
  test('refusal lines, annotations and exit codes for hand, scheduled and dry runs', () => {
    const f = fixture();
    const at = cutFirst(f);
    f.release('1.0.4', 'Later work.');
    f.refresh();
    const shim = path.join(f.base, 'shim');
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, 'gh'), '#!/usr/bin/env bash\ncase "$*" in\n' + ciShimCases(GREEN) + '  "release view v1.0.3 "*) echo \'{"publishedAt":"' + isoZ(at) + '"}\' ;;\n  *) echo "release not found" >&2; exit 1 ;;\nesac\n', { mode: 0o755 });
    const run = (env: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, [...bunIsolationArgs(), 'run', path.join(path.resolve(import.meta.dir, '..', '..'), 'crew', 'scripts', 'release-cut.ts'), '--repo', f.repo, ...args],
      { cwd: f.work, encoding: 'utf8', timeout: 60_000, env: cliEnv(shim, env) });
    const stable = () => git(f.origin, 'rev-parse', 'refs/heads/stable');

    const hand = run({});
    expect(hand.status, hand.stdout + hand.stderr).toBe(1);
    const lines = hand.stdout.split('\n');
    expect(lines[0]).toStartWith('REFUSED_FLOOR: stable moved to v1.0.3 at ');
    expect(lines[1]).toMatch(/^NEXT_ALLOWED: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ for a hand-run cut; \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ for a scheduled run$/);
    expect(lines).toContain('FLOOR: refused');
    expect(hand.stdout).not.toContain('::');
    expect(stable()).toBe(f.shas['1.0.3']);

    const annotated = run({ GITHUB_ACTIONS: 'true' });
    expect(annotated.status).toBe(1);
    expect(annotated.stdout).toContain('::error title=release-cut REFUSED_FLOOR::REFUSED_FLOOR: stable moved to v1.0.3');
    const scheduled = run({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule' });
    expect(scheduled.status, scheduled.stdout).toBe(0);
    expect(scheduled.stdout).toContain('::notice title=release-cut REFUSED_FLOOR::');
    expect(scheduled.stdout).toContain('a scheduled run needs 69 h');
    expect(run({}, '--dry-run').status).toBe(0);
    expect(stable()).toBe(f.shas['1.0.3']);

    const noRef = run({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule' }, '--security', 'CVE-2026-1: x');
    expect(noRef.status).toBe(1);
    expect(noRef.stdout.split('\n')[0]).toBe('REFUSED_SECURITY: --security needs --ref <the fix commit>: a security cut releases up to the fix, never whatever is newest');
    expect(noRef.stdout).toContain('::error title=release-cut REFUSED_SECURITY::');
    // Value: protects=a refusal annotation stays one workflow command: % CR and LF in the message are escaped as %25 %0D %0A; fails_when=the escaping is
    // dropped, so caller-supplied text in --ref or a git error splits the ::error:: line and starts a new workflow command; why_new=every other annotation
    // message here is plain text; seam=none; no_claim=GitHub's rendering of the decoded annotation
    const escaped = run({ GITHUB_ACTIONS: 'true' }, '--ref', 'no%such\r\nref');
    expect(escaped.status).toBe(1);
    expect(escaped.stdout.split('\n').find(l => l.startsWith('::error'))).toStartWith('::error title=release-cut REFUSED::REFUSED: --ref no%25such%0D%0Aref is not a commit here: ');
    expect(run({}, '--security').status).toBe(2);
    expect(run({}, '--security', '--dry-run').status).toBe(2);
    expect(run({}, '--regression').status).toBe(2);
    const regNoRef = run({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule' }, '--regression', '#1: worked in v1.0.2');
    expect(regNoRef.status).toBe(1);
    expect(regNoRef.stdout.split('\n')[0]).toBe('REFUSED_REGRESSION: --regression needs --ref <the fix commit>: a regression cut releases up to the fix, never whatever is newest');
    expect(regNoRef.stdout).toContain('::error title=release-cut REFUSED_REGRESSION::');

    git(f.seed, 'push', '-q', 'origin', f.shas['1.0.4'] + ':refs/heads/stable');
    f.release('1.0.5', 'Even later.');
    f.refresh();
    const unknown = run({ GITHUB_EVENT_NAME: 'schedule' });
    expect(unknown.status).toBe(1);
    expect(unknown.stdout.split('\n')[0]).toStartWith('FLOOR_UNKNOWN: no annotated v1.0.4 tag points at stable ' + f.shas['1.0.4']!.slice(0, 12));
    expect(stable()).toBe(f.shas['1.0.4']);
  });
});

describe('release-cut: notes', () => {
  // A fixture CHANGELOG in the shapes main has held: fragment-era bullets with bold leads, a plain bullet,
  // and an older per-version entry with "### Fixed" and "### Tests" headings and a paragraph lead.
  const CHANGELOG = [
    '# Changelog', '',
    '## [2.1.0.0] - 2026-11-14', '',
    '- **/review now reads Rust files (GST-101).** It used to skip them.', '',
    '- **The installer no longer deletes your config.** It kept a copy.', '',
    '- **/ship\'s outside voice now reads the whole diff.** Before, it read half.', '',
    '- `gstack-redact` now says its 16 MiB limit. Reported by @someone (#90).', '',
    '## [2.0.1.0] - 2026-11-10', '',
    'Faster startup for every skill.', '',
    '### Fixed', '- **`bin/x`**: the updater stops skipping a version. More text.', '',
    '### Tests', '- The free suite is green again.', '',
    '## [2.0.0.0] - 2026-11-01', '',
    '**Already released.**', '',
  ].join('\n');
  const sources: NotesSources = {
    versions: {
      '2.1.0.0': { pr: null, files: ['CHANGELOG.md', 'VERSION'], fragments: [
        { pr: 11, files: ['review/SKILL.md', 'changelog.d/rust.md'], changes: changesIn(['- **/review now reads Rust files (GST-101).** It used to skip them.']) },
        { pr: 12, files: ['bin/gstack-install', 'changelog.d/config.md'], changes: changesIn(['- **The installer no longer deletes your config.** It kept a copy.']) },
        { pr: 13, files: ['test/ship-review.test.ts', 'changelog.d/voice.md'], changes: changesIn(['### Changed', '', '- **/ship\'s outside voice now reads the whole diff.** Before, it read half.']) },
      ] },
      '2.0.1.0': { pr: 9, files: ['lib/startup.ts', 'VERSION', 'CHANGELOG.md'], fragments: [] },
    },
  };

  // Value: protects=release bodies list each change in plain words with its PR, grouped, never a "see CHANGELOG.md" stub; fails_when=a bullet-only
  // entry yields no line (the v1.99.x stubs), a change links the release commit's PR instead of its own, groups ignore headings or files, internal
  // codes leak, or the compare link goes missing; why_new=the old notes printed one headline per version and fell back to "see CHANGELOG.md".
  test('a fixture changelog becomes grouped lines with their PR links and the compare link at the bottom', () => {
    const notes = releaseNotes({ repo: 'o/r', version: '2.1.0.0', date: '2026-11-14', prevVersion: '2.0.0.0', prevTag: 'v2.0.0.0', entries: changelogEntries(CHANGELOG), hotfix: false, sources });
    expect(notes.ok).toBe(true);
    if (!notes.ok) return;
    expect(notes.versions).toBe(2);
    expect(notes.body).toBe([
      '## r v2.1.0.0', '',
      "### What's new", '',
      '- /review now reads Rust files. ([#11](https://github.com/o/r/pull/11))',
      '- `gstack-redact` now says its 16 MiB limit.',
      '- Faster startup for every skill. ([#9](https://github.com/o/r/pull/9))', '',
      '### Fixes', '',
      '- The installer no longer deletes your config. ([#12](https://github.com/o/r/pull/12))',
      '- `bin/x`: the updater stops skipping a version. ([#9](https://github.com/o/r/pull/9))', '',
      '### Changes for maintainers', '',
      "- /ship's second-model review now reads the whole diff. ([#13](https://github.com/o/r/pull/13))",
      '- The free suite is green again. ([#9](https://github.com/o/r/pull/9))', '',
      '[Compare v2.0.0.0...v2.1.0.0](https://github.com/o/r/compare/v2.0.0.0...v2.1.0.0) · [Full changelog](https://github.com/o/r/blob/v2.1.0.0/CHANGELOG.md)', '',
    ].join('\n'));
    expect(notes.body).not.toContain('see CHANGELOG');
    expect(notes.body).not.toContain('Already released.');
    expect(compareVersions('1.91.221.0', '1.91.99.0')).toBeGreaterThan(0);
    expect(compareVersions('1.91.9.0', '1.91.10.0')).toBeLessThan(0);
  });

  // Value: protects=a security fix's release line keeps its CVE or GHSA advisory id while internal issue codes still drop; fails_when=the issue-code
  // stripper removes an advisory id; why_new=the stripper matched any CODE-123 in parentheses; seam=none; no_claim=GitHub's advisory formats beyond these two.
  test('a change line keeps CVE and GHSA ids and drops internal issue codes', () => {
    expect(changeLine('**Browse no longer follows symlinks out of the profile dir (CVE-2026-41234).** More.')).toBe('Browse no longer follows symlinks out of the profile dir (CVE-2026-41234).');
    expect(changeLine('**The tar path is safe again (GHSA-4x5v-abcd-1234, reported by a user).** More.')).toBe('The tar path is safe again (GHSA-4x5v-abcd-1234, reported by a user).');
    expect(changeLine('**/review now reads Rust files (GST-101).** More.')).toBe('/review now reads Rust files.');
  });

  // Value: protects=a release note line never reads "...files, ([#12](...))" when a change has no sentence end and stops on a comma or semicolon;
  // fails_when=changeLine keeps the stray trailing punctuation the PR link is appended after; why_new=GST-4095 polish; seam=changeLine; no_claim=a live cut
  test('a change line drops a stray trailing comma or semicolon', () => {
    expect(changeLine('/ship now reads worktrees, ')).toBe('/ship now reads worktrees');
    expect(changeLine('**Retries stop after three tries;**')).toBe('Retries stop after three tries');
    expect(changeLine('Keeps a comma, in the middle.')).toBe('Keeps a comma, in the middle.');
  });

  // Value: protects=a cut fails loudly instead of publishing a stub; fails_when=a version with an empty entry or a span with no entry still
  // yields notes; why_new=the old notes always rendered, padding gaps with "see CHANGELOG.md".
  test('a version with no change or a missing entry refuses instead of publishing a stub', () => {
    const base = { repo: 'o/r', date: '2026-11-14', prevVersion: '2.0.0.0', prevTag: 'v2.0.0.0', hotfix: false };
    const hollow = releaseNotes({ ...base, version: '2.1.0.0', entries: changelogEntries('## [2.1.0.0] - 2026-11-14\n\n## [2.0.5.0] - 2026-11-12\n\n- One change.\n') });
    expect(hollow).toEqual({ ok: false, why: 'no change to list in the CHANGELOG entry of v2.1.0.0; write the entry before cutting the release' });
    const missing = releaseNotes({ ...base, version: '2.1.0.0', entries: changelogEntries('## [2.0.0.0] - 2026-11-01\n\n- Old.\n') });
    expect(missing).toEqual({ ok: false, why: 'CHANGELOG.md at the release has no entry for v2.1.0.0 or any version since v2.0.0.0' });
  });

  // Value: protects=a release names the version it ships, never an older one's changes under its heading; fails_when=a span holding only an older
  // entry than the release version still publishes; why_new=the span filter took any entry in (prev, version]; seam=none; no_claim=folded versions.
  test('a release version with no entry of its own refuses even when an older version in the span has one', () => {
    const notes = releaseNotes({ repo: 'o/r', version: '2.1.0.0', date: '2026-11-14', prevVersion: '2.0.0.0', prevTag: 'v2.0.0.0', hotfix: false, entries: changelogEntries('## [2.0.5.0] - 2026-11-12\n\n- One change.\n\n## [2.0.0.0] - 2026-11-01\n\n- Old.\n') });
    expect(notes).toEqual({ ok: false, why: 'CHANGELOG.md at the release has no entry for v2.1.0.0, only for the older v2.0.5.0; write the entry before cutting the release' });
  });

  // Value: protects=a fragment links the PR of the commit that added it even when its own text cites another PR; fails_when=the lookup reads the
  // commit's patch along with its subject and takes the last "(#N)" it finds; why_new=git log with --diff-merges printed the patch; seam=a real git repo.
  test('a fragment whose body cites another PR still links the PR of the commit that added it', () => {
    const f = fixture();
    fs.mkdirSync(path.join(f.seed, 'changelog.d'), { recursive: true });
    fs.writeFileSync(path.join(f.seed, 'changelog.d', 'redact.md'), '- **gstack-redact now says its size limit.** It follows the limit #7 added (#7).\n');
    git(f.seed, 'add', '-A');
    git(f.seed, 'commit', '-q', '-m', 'Say the redact size limit (#42)');
    fs.writeFileSync(path.join(f.seed, 'CHANGELOG.md'), fs.readFileSync(path.join(f.seed, 'CHANGELOG.md'), 'utf8').replace('# Changelog\n', '# Changelog\n\n## [1.0.4] - 2026-10-24\n\n- **gstack-redact now says its size limit.** It follows the limit #7 added (#7).\n'));
    fs.rmSync(path.join(f.seed, 'changelog.d', 'redact.md'));
    git(f.seed, 'add', '-A');
    git(f.seed, 'commit', '-q', '-m', 'v1.0.4 release (#43)');
    git(f.seed, 'push', '-q', 'origin', 'main');
    f.refresh();
    const sources = changeSources(f.git, f.shas['1.0.3']!, 'origin/main');
    expect(sources.versions['1.0.4']?.pr).toBeNull();
    expect(sources.versions['1.0.4']?.fragments.map(s => s.pr)).toEqual([42]);
  });

  // Value: protects=planRelease reads each change's PR from git and refuses a cut whose CHANGELOG lacks the version; fails_when=the fragment's
  // own PR is not found along main, the release commit's PR is linked instead, or a missing entry still cuts; why_new=the notes never read git.
  test('a cut links the PR that added each fragment, not the release commit, and refuses a version with no entry', () => {
    const f = fixture();
    const first = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(cutRelease(first.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(true);
    const fragment = '- **The lease no longer blocks a push.** It waits instead.\n';
    fs.mkdirSync(path.join(f.seed, 'changelog.d'), { recursive: true });
    fs.writeFileSync(path.join(f.seed, 'changelog.d', 'lease.md'), fragment);
    fs.writeFileSync(path.join(f.seed, 'lease.ts'), 'export const lease = 1;\n');
    git(f.seed, 'add', '-A');
    git(f.seed, 'commit', '-q', '-m', 'Stop the lease blocking a push (#42)');
    const changelog = fs.readFileSync(path.join(f.seed, 'CHANGELOG.md'), 'utf8').replace('# Changelog\n', '# Changelog\n\n## [1.0.4] - 2026-10-24\n\n' + fragment);
    fs.writeFileSync(path.join(f.seed, 'CHANGELOG.md'), changelog);
    fs.writeFileSync(path.join(f.seed, 'VERSION'), '1.0.4\n');
    fs.rmSync(path.join(f.seed, 'changelog.d', 'lease.md'));
    git(f.seed, 'add', '-A');
    git(f.seed, 'commit', '-q', '-m', 'v1.0.4 release (#43)');
    git(f.seed, 'push', '-q', 'origin', 'main');
    const stamp = git(f.seed, 'rev-parse', 'HEAD');
    f.refresh();
    const r = planRelease({ repo: f.repo, ref: stamp, git: f.git, gh: f.gh, now: pastFloor });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.plan.notes).toContain('### Fixes\n\n- The lease no longer blocks a push. ([#42](https://github.com/o/r/pull/42))');
    expect(r.plan.notes).not.toContain('#43');

    fs.writeFileSync(path.join(f.seed, 'VERSION'), '1.0.5\n');
    fs.writeFileSync(path.join(f.seed, 'CHANGELOG.md'), changelog.replace('# Changelog\n', '# Changelog\n\n## [1.0.5] - 2026-10-25\n\n'));
    git(f.seed, 'commit', '-q', '-am', 'v1.0.5 with an empty entry');
    git(f.seed, 'push', '-q', 'origin', 'main');
    const bare = git(f.seed, 'rev-parse', 'HEAD');
    f.refresh();
    const refused = planRelease({ repo: f.repo, ref: bare, git: f.git, gh: f.gh, now: pastFloor });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect([refused.code, refused.message]).toEqual(['NOTES_MISSING', 'no change to list in the CHANGELOG entry of v1.0.5; write the entry before cutting the release']);
  });
  // Value: protects=each change links the PR whose squash commit added its own fragment file; fails_when=a change links another fragment's PR because
  // its words appear inside that fragment, or a fragment file name reused after a release links the later PR; why_new=the lookup matched CHANGELOG
  // prose against fragment bodies and took a file name's newest add; seam=a real git repo; no_claim=merge-commit histories.
  test('each change links the PR that added its own fragment file, even with overlapping words or a reused fragment name', () => {
    const f = fixture();
    const first = planRelease({ repo: f.repo, git: f.git, gh: f.gh });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(cutRelease(first.plan, { repo: f.repo, git: f.git, gh: f.gh, notesDir: f.base }).ok).toBe(true);
    fs.mkdirSync(path.join(f.seed, 'changelog.d'), { recursive: true });
    const commit = (subject: string, files: Record<string, string | null>) => {
      for (const [file, text] of Object.entries(files)) {
        if (text === null) fs.rmSync(path.join(f.seed, file));
        else fs.writeFileSync(path.join(f.seed, file), text);
      }
      git(f.seed, 'add', '-A');
      git(f.seed, 'commit', '-q', '-m', subject);
    };
    const lease = '- **The lease no longer blocks a push.**\n';
    const retry = '- **The lease retries once.** It builds on the fix where the lease no longer blocks a push.\n';
    const tar = '- **The tar path is safe again.**\n';
    commit('Stop the lease blocking a push (#42)', { 'changelog.d/fix.md': lease });
    commit('Retry the lease once (#44)', { 'changelog.d/a-retry.md': retry });
    let changelog = fs.readFileSync(path.join(f.seed, 'CHANGELOG.md'), 'utf8').replace('# Changelog\n', '# Changelog\n\n## [1.0.4] - 2026-10-24\n\n' + retry + '\n' + lease);
    commit('v1.0.4 release (#43)', { 'CHANGELOG.md': changelog, VERSION: '1.0.4\n', 'changelog.d/fix.md': null, 'changelog.d/a-retry.md': null });
    commit('Make the tar path safe (#50)', { 'changelog.d/fix.md': tar });
    changelog = changelog.replace('# Changelog\n', '# Changelog\n\n## [1.0.5] - 2026-10-25\n\n' + tar);
    commit('v1.0.5 release (#51)', { 'CHANGELOG.md': changelog, VERSION: '1.0.5\n', 'changelog.d/fix.md': null });
    git(f.seed, 'push', '-q', 'origin', 'main');
    const stamp = git(f.seed, 'rev-parse', 'HEAD');
    f.refresh();
    const r = planRelease({ repo: f.repo, ref: stamp, git: f.git, gh: f.gh, now: pastFloor });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    const link = (n: number) => '([#' + n + '](https://github.com/o/r/pull/' + n + '))';
    expect(r.plan.notes).toContain('- The lease no longer blocks a push. ' + link(42));
    expect(r.plan.notes).toContain('- The lease retries once. ' + link(44));
    expect(r.plan.notes).toContain('- The tar path is safe again. ' + link(50));
    expect(r.plan.notes.match(/\/pull\//g)?.length).toBe(3);
  });

  // Value: protects=a long span still publishes, cut to the cap with a pointer to the full changelog; fails_when=notes over the cap refuse the
  // cut, run past the cap, or drop changes without saying how many; why_new=the cap refused the whole release; seam=none; no_claim=GitHub's own limit.
  test('notes over the cap keep the newest changes and send the rest to the full changelog', () => {
    const entries = Array.from({ length: 1000 }, (_, i) => ({ version: '2.0.' + (i + 1) + '.0', date: '2026-11-10', changes: [{ text: 'Change number ' + i + ' with enough words to take some room in the body.', heading: '' }] }));
    const long = releaseNotes({ repo: 'o/r', date: '2026-11-14', prevVersion: '2.0.0.0', prevTag: 'v2.0.0.0', hotfix: false, version: '2.0.1000.0', entries });
    expect(long.ok).toBe(true);
    if (!long.ok) return;
    expect(long.versions).toBe(1000);
    expect(long.body.length).toBeLessThanOrEqual(NOTES_CAP);
    expect(long.body).toContain('- Change number 999 with enough words');
    expect(long.body).not.toContain('- Change number 0 with');
    const more = /\n(\d+) more changes are in the \[full changelog\]\(https:\/\/github\.com\/o\/r\/blob\/v2\.0\.1000\.0\/CHANGELOG\.md\)\.\n/.exec(long.body);
    expect(more).not.toBeNull();
    expect(long.body.match(/^- Change number/gm)!.length + Number(more![1])).toBe(1000);
    expect(long.body.trimEnd().endsWith('[Full changelog](https://github.com/o/r/blob/v2.0.1000.0/CHANGELOG.md)')).toBe(true);
  });

  // Value: protects=a "## " heading a fragment carries into the CHANGELOG keeps every change after it in that version; fails_when=the version's
  // section ends at that heading and later changes vanish from the notes; why_new=any "## " line ended a version; seam=none; no_claim=lib/restamp.ts.
  test('a "## " heading inside a version keeps the changes after it', () => {
    const entries = changelogEntries('# Changelog\n\n## [2.1.0.0] - 2026-11-14\n\n- **One.**\n\n## Notes for contributors\n\n- **Two.**\n\n## [2.0.0.0] - 2026-11-01\n\n- Old.\n');
    expect(entries.map(e => [e.version, e.changes.map(c => [c.text, c.heading])])).toEqual([
      ['2.1.0.0', [['**One.**', ''], ['**Two.**', 'Notes for contributors']]],
      ['2.0.0.0', [['Old.', '']]],
    ]);
  });

  // Value: protects=a parenthetical that only starts like an issue code (SHA-256 ..., UTF-8 ...) stays in the line while a list of issue codes still
  // drops; fails_when=the stripper removes "(SHA-256 of its bytes, ...)"; why_new=the stripper dropped any parenthetical opening with CODE-123;
  // seam=none; no_claim=a bare "(SHA-256)", which has an issue code's shape.
  test('a change line keeps a parenthetical that only starts like an issue code', () => {
    expect(changeLine('**Receipts now pin each file (SHA-256 of its bytes, not its name).** More.')).toBe('Receipts now pin each file (SHA-256 of its bytes, not its name).');
    expect(changeLine('**Reports lead with failures (GST-1455, GST-2349).** More.')).toBe('Reports lead with failures.');
  });
});
