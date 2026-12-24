/**
 * lib/run-evidence.ts: a GitHub Actions run as evidence for one tree (GSTA-156). Every refusal reason has a fixture;
 * the dependencies are fakes, so nothing here reaches GitHub.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ghRunDeps, parseRunReceipt, parseRunRef, runInventory, runProfileErrors, runReceiptFields, RUNS_FALLBACK_PAGES, RUNS_FALLBACK_PER_PAGE, runsForHeadWithFallback, uncoveredFiles, verifyFromRun, verifyRun, type ApiJob, type ApiRun, type RunDeps, type RunProfile, type TreeRecord } from '../lib/run-evidence';

const REPO = 'garrytan/gbrain';
const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const NOW = new Date('2026-10-29T12:00:00Z');
const PROFILE: RunProfile = { workflow: 'test.yml', events: ['workflow_dispatch', 'push'], jobs: ['full-suite'], artifact: 'full-suite-tree' };

interface World { run: ApiRun; others: ApiRun[]; jobs: ApiJob[]; jobsByAttempt?: Record<number, ApiJob[]>; artifact: TreeRecord | Error; trees: Record<string, string | null>; throwOn?: 'run'; later?: ApiRun }
function world(over: Partial<World> = {}): World {
  const run: ApiRun = {
    id: 100, run_attempt: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_sha: HEAD,
    path: '.github/workflows/test.yml', created_at: '2026-10-29T10:00:00Z', updated_at: '2026-10-29T10:20:00Z',
    repository: { full_name: REPO }, head_repository: { full_name: REPO },
  };
  return {
    run, others: [], jobs: [{ name: 'full-suite', conclusion: 'success' }, { name: 'lint', conclusion: 'success' }],
    artifact: { run_id: 100, run_attempt: 1, event: 'workflow_dispatch', sha: HEAD, tree: TREE, files: ['test/a.test.ts', 'test/b.test.ts'], tests: 12 },
    trees: { [HEAD]: TREE }, ...over,
  };
}
function deps(w: World): RunDeps {
  let reads = 0;
  return {
    run: id => { if (w.throwOn === 'run') throw new Error('HTTP 502'); if (id !== w.run.id) throw new Error('HTTP 404'); return reads++ && w.later ? w.later : w.run; },
    runsForHead: (_wf, sha) => [w.run, ...w.others].filter(r => r.head_sha === sha),
    jobs: (_id, attempt) => w.jobsByAttempt?.[attempt] ?? w.jobs,
    artifact: () => { if (w.artifact instanceof Error) throw w.artifact; return w.artifact; },
    commitTree: sha => w.trees[sha] ?? null,
  };
}
const check = (w: World, extra: { runRef?: string; profile?: RunProfile; vetoHeads?: string[] } = {}) =>
  verifyRun(deps(w), { repo: REPO, runRef: extra.runRef ?? '100', profileName: 'test', profile: extra.profile ?? PROFILE, vetoHeads: extra.vetoHeads, now: NOW });
const reason = (w: World, extra: Parameters<typeof check>[1] = {}) => { const v = check(w, extra); return v.ok ? 'ok' : v.reason; };

describe('verifyRun', () => {
  test('a completed same-repository run with its job, artifact and head tree agreeing is evidence for that tree', () => {
    const v = check(world());
    expect(v).toEqual({ ok: true, evidence: { run_id: 100, run_attempt: 1, head_sha: HEAD, tree: TREE, profile: 'test', event: 'workflow_dispatch', finished_at: '2026-10-29T10:20:00Z', files: ['test/a.test.ts', 'test/b.test.ts'], tests: 12 } });
  });

  test('a SHA-256 repository run (64-hex head and tree) is evidence too; a 50-hex head is not', () => {
    const head = 'a'.repeat(64), tree = 'b'.repeat(64);
    const w = world();
    const sha256 = world({ run: { ...w.run, head_sha: head }, artifact: { ...(w.artifact as TreeRecord), sha: head, tree }, trees: { [head]: tree } });
    expect(reason(sha256)).toBe('ok');
    expect(reason(world({ run: { ...w.run, head_sha: 'a'.repeat(50) } }))).toBe('api_error');
  });

  test('a run URL on this repository is accepted; another repository, a malformed ref and an unknown host are not', () => {
    expect(reason(world(), { runRef: `https://github.com/${REPO}/actions/runs/100/attempts/1` })).toBe('ok');
    expect(reason(world(), { runRef: 'https://github.com/someone/else/actions/runs/100' })).toBe('run_ref_invalid');
    expect(reason(world(), { runRef: 'https://example.com/garrytan/gbrain/actions/runs/100' })).toBe('run_ref_invalid');
    expect(reason(world(), { runRef: '100; rm -rf /' })).toBe('run_ref_invalid');
  });

  test('each refusal names its reason', () => {
    const base = world();
    const cases: Array<[string, World]> = [
      ['other_repository', world({ run: { ...base.run, repository: { full_name: 'x/y' } } })],
      ['fork_run', world({ run: { ...base.run, head_repository: { full_name: 'fork/gbrain' } } })],
      ['workflow_mismatch', world({ run: { ...base.run, path: '.github/workflows/e2e.yml' } })],
      ['event_mismatch', world({ run: { ...base.run, event: 'pull_request' } })],
      ['run_in_progress', world({ run: { ...base.run, status: 'in_progress', conclusion: null } })],
      ['run_not_success', world({ run: { ...base.run, conclusion: 'failure' } })],
      ['run_not_success', world({ run: { ...base.run, conclusion: 'cancelled' } })],
      ['run_stale', world({ run: { ...base.run, updated_at: '2026-10-28T10:00:00Z' } })],
      ['job_missing', world({ jobs: [{ name: 'lint', conclusion: 'success' }] })],
      ['job_ambiguous', world({ jobs: [{ name: 'full-suite', conclusion: 'success' }, { name: 'full-suite', conclusion: 'success' }] })],
      ['job_skipped', world({ jobs: [{ name: 'full-suite', conclusion: 'skipped' }] })],
      ['job_not_success', world({ jobs: [{ name: 'full-suite', conclusion: 'cancelled' }] })],
      ['artifact_missing', world({ artifact: new Error('no artifact named full-suite-tree') })],
      ['artifact_mismatch', world({ artifact: { ...(base.artifact as TreeRecord), run_id: 99 } })],
      ['artifact_mismatch', world({ artifact: { ...(base.artifact as TreeRecord), run_attempt: 2 } })],
      ['artifact_mismatch', world({ artifact: { ...(base.artifact as TreeRecord), sha: 'c'.repeat(40) } })],
      ['artifact_mismatch', world({ artifact: { ...(base.artifact as TreeRecord), head_sha: 'c'.repeat(40) } })],
      ['artifact_mismatch', world({ artifact: { ...(base.artifact as TreeRecord), sha: undefined } })],
      ['artifact_reused', world({ artifact: { ...(base.artifact as TreeRecord), reused: true } })],
      ['tree_mismatch', world({ artifact: { ...(base.artifact as TreeRecord), tree: 'd'.repeat(40) } })],
      ['api_error', world({ trees: {} })],
      ['api_error', world({ throwOn: 'run' })],
    ];
    for (const [want, w] of cases) expect([want, reason(w)]).toEqual([want, want]);
  });

  test('the newest attempt decides: a run whose latest attempt failed is refused even if an earlier attempt passed', () => {
    const w = world();
    expect(reason(world({ run: { ...w.run, run_attempt: 2, conclusion: 'failure' }, artifact: { ...(w.artifact as TreeRecord), run_attempt: 2 } }))).toBe('run_not_success');
  });

  test('a newer failed, cancelled or running run of the workflow on the head vetoes; an older one or a newer green does not', () => {
    const w = world();
    const newer = (status: string, conclusion: string | null): ApiRun => ({ ...w.run, id: 101, created_at: '2026-10-29T11:00:00Z', status, conclusion });
    expect(reason(world({ others: [newer('completed', 'failure')] }))).toBe('newer_run_vetoes');
    expect(reason(world({ others: [newer('completed', 'cancelled')] }))).toBe('newer_run_vetoes');
    expect(reason(world({ others: [newer('in_progress', null)] }))).toBe('newer_run_vetoes');
    expect(reason(world({ others: [newer('completed', 'success')] }))).toBe('ok');
    expect(reason(world({ others: [{ ...newer('completed', 'failure'), created_at: '2026-10-29T09:00:00Z' }] }))).toBe('ok');
    // A re-run keeps its run's created_at; its newest attempt started after the candidate, so its red result still vetoes.
    expect(reason(world({ others: [{ ...newer('completed', 'failure'), created_at: '2026-10-29T09:00:00Z', run_started_at: '2026-10-29T11:00:00Z' }] }))).toBe('newer_run_vetoes');
    // Re-running the candidate itself does not hide a failure that started after it was first created.
    expect(reason(world({ run: { ...w.run, run_started_at: '2026-10-29T12:00:00Z' }, others: [newer('completed', 'failure')] }))).toBe('newer_run_vetoes');
  });

  test('a skipped run cannot veto: a pull_request run created in the same second with every job skipped leaves the dispatch green (GST-3514)', () => {
    const w = world();
    const skipped = (over: Partial<ApiRun> = {}): ApiRun => ({ ...w.run, id: 101, event: 'pull_request', status: 'completed', conclusion: 'skipped', ...over });
    expect(reason(world({ others: [skipped()] }))).toBe('ok');
    expect(reason(world({ others: [skipped({ event: 'workflow_dispatch' })] }))).toBe('ok');
    expect(reason(world({ others: [skipped({ event: 'workflow_dispatch', conclusion: 'failure' })] }))).toBe('newer_run_vetoes');
    expect(reason(world({ others: [skipped({ event: 'workflow_dispatch', status: 'in_progress', conclusion: null })] }))).toBe('newer_run_vetoes');
  });

  // Value: protects=gbrain #10021's real runs at 435e38c5 (GST-3554): the dispatch run clears though a pull_request run that skipped itself, or concluded neutral, was created in the same second and is listed first; fails_when=a skipped or neutral run vetoes, or a newer failed, cancelled, timed-out or running run stops vetoing;
  //   why_new=GST-3514 covered skipped with a synthetic run; this binds the API's real order and timestamps, and neutral; seam=verifyRun's newer-run filter; no_claim=GitHub's API shape (ghRunDeps)
  describe('the real gbrain runs at 435e38c5 (GST-3554)', () => {
    const fx = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures/run-evidence/gbrain-435e38c5.json'), 'utf8'));
    const AT = new Date('2026-11-22T17:30:00Z');
    const lane = (key: 'macos' | 'test', over: { runs?: (runs: ApiRun[]) => ApiRun[]; jobs?: (jobs: ApiJob[]) => ApiJob[]; head?: string } = {}) => {
      const runs: ApiRun[] = (over.runs ?? (r => r))(structuredClone(fx[key].runs_for_head));
      const d: RunDeps = {
        run: id => { const r = runs.find(x => x.id === id); if (!r) throw new Error('HTTP 404'); return r; },
        runsForHead: (_wf, sha) => runs.filter(r => r.head_sha === sha),
        jobs: () => (over.jobs ?? (j => j))(structuredClone(fx[key].jobs)),
        artifact: () => structuredClone(fx[key].artifact),
        commitTree: sha => (sha === fx.head ? fx.tree : null),
      };
      return d;
    };
    const MAC = 'macos-validation.yml/macos-26';
    const NATIVE = 'native-locks.yml/native';
    const verdict = (name: string, d: RunDeps, runRef: string, vetoHeads: string[] = [fx.head]) => {
      const v = verifyRun(d, { repo: REPO, runRef, profileName: name, profile: fx.profiles[name], vetoHeads, now: AT });
      return v.ok ? 'ok' : `${v.reason}: ${v.detail}`;
    };
    const skippedRun = 45041640526;
    const as = (conclusion: string | null, status = 'completed') => (runs: ApiRun[]) => runs.map(r => (r.id === skippedRun ? { ...r, status, conclusion } : r));

    test('the macOS dispatch run 45041640171 clears though the skipped pull_request run 45041640526, created the same second, is listed first', () => {
      expect(fx.macos.runs_for_head.map((r: ApiRun) => `${r.id} ${r.event} ${r.conclusion} ${r.created_at}`)).toEqual([
        '45041640526 pull_request skipped 2026-11-22T16:03:04Z', '45041640171 workflow_dispatch success 2026-11-22T16:03:04Z', '44987920051 pull_request skipped 2026-11-22T05:06:09Z',
      ]);
      expect(verdict(MAC, lane('macos'), '45041640171')).toBe('ok');
    });

    test('a newer neutral run does not veto either; a newer failed, cancelled, timed-out or unfinished run still does', () => {
      expect(verdict(MAC, lane('macos', { runs: as('neutral') }), '45041640171')).toBe('ok');
      for (const conclusion of ['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required'])
        expect(verdict(MAC, lane('macos', { runs: as(conclusion) }), '45041640171')).toBe(`newer_run_vetoes: newer run 45041640526 of macos-validation.yml on 435e38c5c2ea is ${conclusion}`);
      expect(verdict(MAC, lane('macos', { runs: as(null, 'in_progress') }), '45041640171')).toBe('newer_run_vetoes: newer run 45041640526 of macos-validation.yml on 435e38c5c2ea is in_progress');
    });

    test('the workflow_call-only native-locks lane clears from the Test dispatch run 45041701289 that called it, through its called job names, and from no other run', () => {
      expect(verdict(NATIVE, lane('test'), '45041701289')).toBe('ok');
      const drop = (name: string) => (jobs: ApiJob[]) => jobs.filter(j => j.name !== name);
      const red = (name: string) => (jobs: ApiJob[]) => jobs.map(j => (j.name === name ? { ...j, conclusion: 'failure' } : j));
      expect(verdict(NATIVE, lane('test', { jobs: drop('native-locks / win32-arm64 / Bun 1.4.4') }), '45041701289')).toBe('job_missing: run 45041701289 attempt 1 has no job named native-locks / win32-arm64 / Bun 1.4.4');
      expect(verdict(NATIVE, lane('test', { jobs: red('native-locks / darwin-x64 / Bun 1.4.4') }), '45041701289')).toBe('job_not_success: run 45041701289 attempt 1\'s native-locks / darwin-x64 / Bun 1.4.4 job concluded failure');
      const OTHER = 'c'.repeat(40);
      const elsewhere: RunDeps = { ...lane('test', { runs: runs => runs.map(r => ({ ...r, head_sha: OTHER })) }), artifact: () => ({ ...structuredClone(fx.test.artifact), sha: OTHER, tree: 'd'.repeat(40) }), commitTree: sha => (sha === OTHER ? 'd'.repeat(40) : sha === fx.head ? fx.tree : null) };
      expect(verdict(NATIVE, lane('test', { runs: runs => runs.map(r => ({ ...r, head_sha: OTHER })) }), '45041701289')).toBe(`artifact_mismatch: run 45041701289 attempt 1's full-suite-tree records sha ${fx.head} (expected ${OTHER})`);
      expect(verifyFromRun({ repo: REPO, deps: elsewhere, profiles: fx.profiles, now: AT }, '45041701289', [NATIVE], fx.tree, fx.head)).toEqual({ ok: false, reason: 'tree_mismatch', detail: `run 45041701289 tested tree dddddddddddd, not this tree ${fx.tree.slice(0, 12)}` });
      expect(verdict(NATIVE, lane('macos'), '45041640171')).toMatch(/^workflow_mismatch: /);
    });
  });

  test('a newer failure on another head the consumer names (same tree, the lane\'s own head) vetoes too', () => {
    const w = world();
    const other = 'e'.repeat(40);
    const red: ApiRun = { ...w.run, id: 102, head_sha: other, created_at: '2026-10-29T11:30:00Z', conclusion: 'failure' };
    expect(reason(world({ others: [red] }))).toBe('ok');
    expect(reason(world({ others: [red] }), { vetoHeads: [other] })).toBe('newer_run_vetoes');
  });

  test('the run is read again after the evidence: a newer attempt of the same run, seen or started meanwhile, refuses', () => {
    const w = world();
    expect(reason(world({ later: { ...w.run, run_attempt: 2, status: 'in_progress', conclusion: null } }))).toBe('run_changed');
    expect(reason(world({ others: [{ ...w.run, run_attempt: 2, run_started_at: '2026-10-29T11:00:00Z', status: 'completed', conclusion: 'failure' }] }))).toBe('newer_run_vetoes');
  });

  test('tree.json counts and file lists must be well formed', () => {
    const art = world().artifact as TreeRecord;
    expect(reason(world({ artifact: { ...art, tests: -1 } }))).toBe('artifact_mismatch');
    expect(reason(world({ artifact: { ...art, tests: 1.5 } }))).toBe('artifact_mismatch');
    expect(reason(world({ artifact: { ...art, files: 'test/a.test.ts' } }))).toBe('artifact_mismatch');
    const v = check(world({ artifact: { ...art, files: ['./test/a.test.ts'], tests: undefined } }));
    expect(v.ok && [v.evidence.files, v.evidence.tests]).toEqual([['test/a.test.ts'], null]);
  });

  test('a profile that names an OS needs the artifact to record it', () => {
    const w = world();
    expect(reason(w, { profile: { ...PROFILE, os: 'Linux' } })).toBe('os_mismatch');
    expect(reason(world({ artifact: { ...(w.artifact as TreeRecord), os: 'Linux' } }), { profile: { ...PROFILE, os: 'Linux' } })).toBe('ok');
  });

  test('a failed run created in the same second as the candidate vetoes it: ties count as newer', () => {
    const w = world();
    expect(reason(world({ others: [{ ...w.run, id: 101, status: 'completed', conclusion: 'failure' }] }))).toBe('newer_run_vetoes');
  });

  test('freshness reads the jobs\' latest completed_at when the API gives it, not a later updated_at', () => {
    const w = world();
    const jobs: ApiJob[] = [{ name: 'full-suite', conclusion: 'success', completed_at: '2026-10-28T10:00:00Z' }, { name: 'lint', conclusion: 'success', completed_at: '2026-10-28T09:00:00Z' }];
    expect(reason(world({ jobs }))).toBe('run_stale');
    const v = check(world({ jobs: jobs.map(j => ({ ...j, completed_at: '2026-10-29T10:10:00Z' })) }));
    expect(v.ok && v.evidence.finished_at).toBe('2026-10-29T10:10:00Z');
    expect(w.run.updated_at).toBe('2026-10-29T10:20:00Z');
  });

  test('max_age_hours widens the freshness window', () => {
    const stale = world({ run: { ...world().run, updated_at: '2026-10-28T10:00:00Z' } });
    expect(reason(stale)).toBe('run_stale');
    expect(reason(stale, { profile: { ...PROFILE, max_age_hours: 48 } })).toBe('ok');
  });
});

describe('runInventory', () => {
  test('lists unique non-empty lines, and a pipeline whose producer fails refuses instead of listing part of the gate', () => {
    const cwd = process.cwd();
    expect(runInventory("printf 'test/b.test.ts\\n\\ntest/a.test.ts\\ntest/b.test.ts\\n'", cwd)).toEqual(['test/b.test.ts', 'test/a.test.ts']);
    expect(runInventory("{ printf 'test/a.test.ts\\n'; exit 17; } | sort", cwd)).toMatchObject({ error: expect.stringContaining('exited 17') });
  });
});

describe('profiles, coverage and receipts', () => {
  test('runProfileErrors accepts a well-formed pair and names every malformed field', () => {
    expect(runProfileErrors({ test: PROFILE, e2e: { ...PROFILE, workflow: 'e2e.yml', jobs: ['e2e-full-suite'], artifact: 'e2e-full-suite-tree', os: 'Linux', max_age_hours: 12 } }, { profiles: ['test', 'e2e'], inventory: 'bash scripts/pregate-remote-gate.sh --list' })).toEqual([]);
    const errors = runProfileErrors({ bad: { workflow: '../x.yml', events: ['pull_request_target'], jobs: [], artifact: '', max_age_hours: 0, os: 'BeOS', extra: 1 } }, { profiles: ['missing'], inventory: 'a\nb' }).map(e => e.path);
    expect(errors).toEqual(expect.arrayContaining(['run_profiles["bad"].extra', 'run_profiles["bad"].workflow', 'run_profiles["bad"].events', 'run_profiles["bad"].jobs', 'run_profiles["bad"].artifact', 'run_profiles["bad"].max_age_hours', 'run_profiles["bad"].os', 'remote_gate_runs.profiles', 'remote_gate_runs.inventory']));
    expect(runProfileErrors({ test: PROFILE }, { profiles: ['test', 'test'], inventory: 'true' })).toEqual([{ path: 'remote_gate_runs.profiles', message: 'names each profile once' }]);
  });

  test('uncoveredFiles lists the inventory files no run recorded', () => {
    const ev = (files: string[]) => ({ run_id: 1, run_attempt: 1, head_sha: HEAD, tree: TREE, profile: 'p', event: 'push', finished_at: '', files, tests: null });
    expect(uncoveredFiles(['a', 'b', 'c'], [ev(['a']), ev(['b'])])).toEqual(['c']);
    expect(uncoveredFiles(['a'], [ev(['a', 'z'])])).toEqual([]);
    expect(uncoveredFiles(['./test/x.test.ts'], [ev(['test/x.test.ts'])])).toEqual([]);
  });

  test('the receipt fields round-trip and keep the tree prefix verify reads', () => {
    const v = check(world());
    if (!v.ok) throw new Error(v.detail);
    const receipt = `remote-gate tree=${TREE.slice(0, 12)} tests=12 ${runReceiptFields([v.evidence], NOW)}`;
    expect(receipt).toBe(`remote-gate tree=${TREE.slice(0, 12)} tests=12 runs=100/1 profiles=test heads=${HEAD.slice(0, 12)} verified=2026-10-29T12:00:00.000Z`);
    expect(parseRunReceipt(receipt)).toEqual({ runs: ['100/1'], profiles: ['test'], tree: TREE.slice(0, 12) });
    expect(parseRunReceipt(`remote-gate tree=${TREE.slice(0, 12)} tests=3 receipt=/x sha256=abc`)).toBeNull();
    expect(parseRunRef('123', REPO)).toBe(123);
  });
});

describe('pull_request runs (P3b)', () => {
  const MERGE = 'e'.repeat(40);
  const PR_PROFILE: RunProfile = { ...PROFILE, events: ['pull_request', 'workflow_dispatch'] };
  const pr = (over: Partial<TreeRecord> = {}, trees: Record<string, string | null> = { [HEAD]: TREE, [MERGE]: TREE }) => {
    const base = world();
    return world({ run: { ...base.run, event: 'pull_request' }, artifact: { ...(base.artifact as TreeRecord), event: 'pull_request', sha: MERGE, head_sha: HEAD, ...over }, trees });
  };
  const prReason = (w: World) => reason(w, { profile: PR_PROFILE });

  test('a pull_request run counts when its merge commit tested its head tree', () => {
    const v = check(pr(), { profile: PR_PROFILE });
    expect(v).toMatchObject({ ok: true, evidence: { event: 'pull_request', head_sha: HEAD, tree: TREE } });
  });

  test('a pull_request run is refused when the merge tree is not the head tree, or the record names no merge commit or another head', () => {
    expect(prReason(pr({}, { [HEAD]: TREE, [MERGE]: 'f'.repeat(40) }))).toBe('tree_mismatch');
    const behind = check(pr({}, { [HEAD]: TREE, [MERGE]: 'f'.repeat(40) }), { profile: PR_PROFILE });
    expect(!behind.ok && behind.detail).toContain('the pull request was behind its base');
    expect(prReason(pr({ sha: undefined }))).toBe('artifact_mismatch');
    expect(prReason(pr({ sha: 'not-a-sha' }))).toBe('artifact_mismatch');
    expect(prReason(pr({ head_sha: undefined }))).toBe('artifact_mismatch');
    expect(prReason(pr({ head_sha: MERGE }))).toBe('artifact_mismatch');
    expect(prReason(pr({}, { [HEAD]: TREE }))).toBe('api_error');
    expect(prReason(pr({ tree: 'f'.repeat(40) }))).toBe('tree_mismatch');
  });

  test('a profile without pull_request still refuses a pull_request run, and validation accepts pull_request but nothing else new', () => {
    expect(reason(pr())).toBe('event_mismatch');
    expect(runProfileErrors({ p: PR_PROFILE }, undefined)).toEqual([]);
    expect(runProfileErrors({ p: { ...PR_PROFILE, events: ['pull_request_target'] } }, undefined).map(e => e.path)).toEqual(['run_profiles["p"].events']);
  });

  test('a record may name every OS its test jobs ran on; the profile OS must be one of them', () => {
    const base = world();
    const multi = (os: unknown) => world({ artifact: { ...(base.artifact as TreeRecord), os } });
    expect(reason(multi(['Linux', 'macOS', 'Windows']), { profile: { ...PROFILE, os: 'macOS' } })).toBe('ok');
    expect(reason(multi(['Linux']), { profile: { ...PROFILE, os: 'macOS' } })).toBe('os_mismatch');
    expect(reason(multi('Windows'), { profile: { ...PROFILE, os: 'Windows' } })).toBe('ok');
  });
});

describe('verifyFromRun (P3b --from-run)', () => {
  const src = (w: World, profiles: Record<string, RunProfile> = { 'test.yml/unit': PROFILE }) => ({ repo: REPO, deps: deps(w), profiles, now: NOW });
  test('a run on exactly this tree is evidence with a run receipt naming its files', () => {
    const v = verifyFromRun(src(world()), '100', ['test.yml/unit'], TREE, HEAD);
    expect(v).toEqual({ ok: true, evidence: expect.objectContaining({ run_id: 100, files: ['test/a.test.ts', 'test/b.test.ts'] }), receipt: `run tree=${TREE.slice(0, 12)} tests=12 runs=100/1 profiles=test.yml/unit heads=${HEAD.slice(0, 12)} verified=2026-10-29T12:00:00.000Z` });
  });
  test('another tree, no profile, an empty file list, zero tests and a failed run each refuse with their reason', () => {
    const why = (v: ReturnType<typeof verifyFromRun>) => (v.ok ? 'ok' : v.reason);
    const base = world();
    expect(why(verifyFromRun(src(world()), '100', ['test.yml/unit'], 'c'.repeat(40), HEAD))).toBe('tree_mismatch');
    expect(why(verifyFromRun(src(world()), '100', [], TREE, HEAD))).toBe('no_profile');
    expect(why(verifyFromRun(src(world({ artifact: { ...(base.artifact as TreeRecord), files: [] } })), '100', ['test.yml/unit'], TREE, HEAD))).toBe('no_tests');
    expect(why(verifyFromRun(src(world({ artifact: { ...(base.artifact as TreeRecord), tests: 0 } })), '100', ['test.yml/unit'], TREE, HEAD))).toBe('no_tests');
    expect(why(verifyFromRun(src(world({ run: { ...base.run, conclusion: 'failure' } })), '100', ['test.yml/unit'], TREE, HEAD))).toBe('run_not_success');
    const two = verifyFromRun(src(world({ run: { ...base.run, conclusion: 'failure' } }), { a: PROFILE, b: PROFILE }), '100', ['a', 'b'], TREE, HEAD);
    expect(two).toMatchObject({ ok: false, reason: 'no_verified_run', detail: expect.stringContaining('a: run 100') });
  });
  test('a newer red run on the consumer\'s own head vetoes', () => {
    const base = world();
    const OWN = 'c'.repeat(40);
    const red: ApiRun = { ...base.run, id: 101, head_sha: OWN, conclusion: 'failure', created_at: '2026-10-29T11:00:00Z' };
    expect(verifyFromRun(src(world({ others: [red] })), '100', ['test.yml/unit'], TREE, OWN)).toMatchObject({ ok: false, reason: 'newer_run_vetoes' });
  });
});

describe.skipIf(process.platform === 'win32')('ghRunDeps jobs read through a proxy that cuts slow pages (GST-2215)', () => {
  // A stub gh that pages an attempt-2 jobs list itself, the way `gh api --paginate` does, and answers 502 for any page
  // larger than maxPage (the git proxy's ~10 s cutoff), for one failing page, or 404 for everything.
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
  function stubGh(o: { jobs: number; maxPage: number; failPage?: number; status?: 404 }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gst2215-'));
    dirs.push(dir);
    const log = path.join(dir, 'calls.log');
    fs.writeFileSync(path.join(dir, 'gh'), [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> '${log}'`,
      ...(o.status ? [`echo 'gh: Not Found (HTTP ${o.status})' >&2; exit 1`] : []),
      'url=""; for a in "$@"; do case "$a" in repos/*) url="$a";; esac; done',
      'case "$url" in */actions/runs/100/attempts/2/jobs\\?per_page=*) ;; *) echo "gh: unexpected $url" >&2; exit 1;; esac',
      'n="${url##*per_page=}"',
      `if [ "$n" -gt ${o.maxPage} ]; then echo 'gh: Bad Gateway (HTTP 502)' >&2; exit 1; fi`,
      `i=1; page=1; while [ $i -le ${o.jobs} ]; do`,
      `  if [ $page -eq ${o.failPage ?? 0} ]; then echo 'gh: Bad Gateway (HTTP 502)' >&2; exit 1; fi`,
      `  end=$((i + n - 1)); [ $end -gt ${o.jobs} ] && end=${o.jobs}`,
      '  for j in $(seq $i $end); do printf \'{"name":"job-%d","conclusion":"success"}\\n\' $j; done',
      '  i=$((end + 1)); page=$((page + 1))',
      'done',
    ].join('\n'), { mode: 0o755 });
    return { dir, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n') };
  }
  function verifyThrough(stub: { dir: string }) {
    const saved = { PATH: process.env.PATH, GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT };
    process.env.PATH = `${stub.dir}:${saved.PATH}`;
    process.env.GSTACK_STATE_ROOT = path.join(stub.dir, 'state');
    try {
      const base = world();
      const w = world({ run: { ...base.run, run_attempt: 2 }, artifact: { ...(base.artifact as TreeRecord), run_attempt: 2 } });
      return verifyRun({ ...deps(w), jobs: ghRunDeps(REPO, stub.dir).jobs }, { repo: REPO, runRef: '100', profileName: 'test', profile: { ...PROFILE, jobs: ['job-1', 'job-75'] }, now: NOW });
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
    }
  }
  const page = (n: number) => `api --paginate repos/${REPO}/actions/runs/100/attempts/2/jobs?per_page=${n} --jq .jobs[]`;

  // Value: protects=a rerun attempt with 86 jobs verifies when the proxy 502s a 100-job page; fails_when=the read asks for 100 per page or stops after page one;
  //   why_new=GST-2215 (gbrain #8940); seam=ghRunDeps.jobs over a PATH stub; no_claim=GitHub's real latency
  test('an attempt-2 run with more than 50 jobs is read at 50 per page, every page, and verifies', () => {
    const stub = stubGh({ jobs: 86, maxPage: 50 });
    const v = verifyThrough(stub);
    expect(v.ok ? v.evidence.run_attempt : v.detail).toBe(2);
    expect(stub.calls()).toEqual([page(50)]);
  });

  // Value: protects=one smaller-page retry after a 5xx; fails_when=a 502 at 50 per page refuses without retrying
  test('a 5xx at 50 per page retries the whole list once at 25 per page', () => {
    const stub = stubGh({ jobs: 86, maxPage: 25 });
    expect(verifyThrough(stub).ok).toBe(true);
    expect(stub.calls()).toEqual([page(50), page(25)]);
  });

  // Value: protects=fail closed, a partial job list never counts; fails_when=the jobs printed before a failed page are used, or the retry repeats
  test('a page failing in the middle of the list stays api_error after one retry, and a non-5xx error does not retry', () => {
    const mid = stubGh({ jobs: 86, maxPage: 100, failPage: 2 });
    const v = verifyThrough(mid);
    expect(v.ok ? 'ok' : [v.reason, v.detail.includes('HTTP 502')]).toEqual(['api_error', true]);
    expect(mid.calls()).toEqual([page(50), page(25)]);
    const missing = stubGh({ jobs: 86, maxPage: 100, status: 404 });
    expect(verifyThrough(missing)).toMatchObject({ ok: false, reason: 'api_error' });
    expect(missing.calls()).toEqual([page(50)]);
  });
});

describe('job-level reruns (GST-2284, HARN-56 run 42724981450)', () => {
  // Shapes from harness-evals run 42724981450: GitHub relists a job it did not rerun under each later attempt with its old
  // start and finish times, and a rerun of the uploading job leaves one checks-tree artifact per attempt.
  const MERGE = 'e'.repeat(40);
  const LATER = new Date('2026-11-10T02:00:00Z');
  const CHECKS: RunProfile = { workflow: 'test.yml', events: ['pull_request', 'push'], jobs: ['checks'], artifact: 'checks-tree', os: 'Linux' };
  const checks1: ApiJob = { name: 'checks', conclusion: 'success', started_at: '2026-11-10T00:02:31Z', completed_at: '2026-11-10T00:19:51Z' };
  const checks3: ApiJob = { name: 'checks', conclusion: 'success', started_at: '2026-11-10T01:27:17Z', completed_at: '2026-11-10T01:46:47Z' };
  const export1: ApiJob = { name: 'public-export', conclusion: 'failure', started_at: '2026-11-10T00:03:28Z', completed_at: '2026-11-10T00:40:49Z' };
  const export2: ApiJob = { name: 'public-export', conclusion: 'success', started_at: '2026-11-10T00:45:04Z', completed_at: '2026-11-10T01:20:31Z' };
  const record = (attempt: number, over: Partial<TreeRecord> = {}): TreeRecord => ({ run_id: 100, run_attempt: attempt, event: 'pull_request', sha: MERGE, head_sha: HEAD, tree: TREE, os: 'Linux', files: ['test/a.test.ts'], tests: 4, ...over });
  const rerun = (attempt: number, jobsByAttempt: Record<number, ApiJob[]>, artifact: TreeRecord, trees: Record<string, string | null> = { [HEAD]: TREE, [MERGE]: TREE }) => {
    const base = world();
    return world({ run: { ...base.run, event: 'pull_request', run_attempt: attempt, created_at: '2026-11-10T00:00:48Z', run_started_at: '2026-11-10T00:42:13Z', updated_at: '2026-11-10T01:20:31Z' }, jobs: jobsByAttempt[attempt]!, jobsByAttempt, artifact, trees });
  };
  const verify = (w: World, d: RunDeps = deps(w)) => verifyRun(d, { repo: REPO, runRef: '100', profileName: 'ci/checks', profile: CHECKS, now: LATER });
  const why = (w: World) => { const v = verify(w); return v.ok ? 'ok' : v.reason; };
  const onlyExportRerun = { 1: [checks1, export1], 2: [export2, checks1] };

  // Value: protects=Case A, a rerun of an unrelated job keeps the carry; fails_when=the artifact must record the run's newest attempt
  test('a checks job carried unchanged from attempt 1 verifies its attempt-1 artifact in attempt 2', () => {
    const v = verify(rerun(2, onlyExportRerun, record(1)));
    expect(v.ok ? [v.evidence.run_attempt, v.evidence.tree] : v.detail).toEqual([2, TREE]);
  });

  // Value: protects=freshness dates a carried run by its profile jobs; fails_when=rerunning an unrelated job refreshes old test results
  test('rerunning an unrelated job does not refresh a carried run whose checks job finished long ago', () => {
    const old = { ...checks1, started_at: '2026-11-02T00:02:31Z', completed_at: '2026-11-02T00:19:51Z' };
    expect(why(rerun(2, { 1: [old, export1], 2: [export2, old] }, record(1)))).toBe('run_stale');
    const v = verify(rerun(2, onlyExportRerun, record(1)));
    expect(v.ok && v.evidence.finished_at).toBe(checks1.completed_at!);
  });

  // Value: protects=the carried attempt binds only the job's own attempt and every other field; fails_when=any recorded attempt or field is accepted
  test('a carried artifact still refuses a different tree, head, merge tree, event, run or job conclusion', () => {
    expect(why(rerun(2, onlyExportRerun, record(1, { tree: 'd'.repeat(40) })))).toBe('tree_mismatch');
    expect(why(rerun(2, onlyExportRerun, record(1, { head_sha: 'c'.repeat(40) })))).toBe('artifact_mismatch');
    expect(why(rerun(2, onlyExportRerun, record(1), { [HEAD]: TREE, [MERGE]: 'f'.repeat(40) }))).toBe('tree_mismatch');
    expect(why(rerun(2, onlyExportRerun, record(1, { event: 'push' })))).toBe('artifact_mismatch');
    expect(why(rerun(2, onlyExportRerun, record(1, { run_id: 99 })))).toBe('artifact_mismatch');
    expect(why(rerun(2, { 1: [checks1, export1], 2: [export2, { ...checks1, conclusion: 'failure' }] }, record(1)))).toBe('job_not_success');
    expect(why(rerun(2, onlyExportRerun, record(2)))).toBe('artifact_mismatch');
  });

  // Value: protects=a rerun checks job never counts an older attempt's artifact; fails_when=any earlier attempt the run had is accepted
  test('a checks job rerun in a later attempt needs the artifact from that attempt', () => {
    const rerunChecks = { 1: [checks1, export1], 2: [export2, checks1], 3: [checks3, export2] };
    expect(why(rerun(3, rerunChecks, record(3)))).toBe('ok');
    expect(why(rerun(3, rerunChecks, record(1)))).toBe('artifact_mismatch');
    expect(why(rerun(3, rerunChecks, record(2)))).toBe('artifact_mismatch');
    expect(why(rerun(3, { 1: [checks1, export1], 2: [export2, checks1], 3: [checks1, export2] }, record(1)))).toBe('ok');
    expect(why(rerun(2, { 1: [checks1, export1], 2: [export2, { ...checks1, started_at: undefined }] }, record(1)))).toBe('artifact_mismatch');
  });

  describe.skipIf(process.platform === 'win32')('ghRunDeps with one checks-tree artifact per attempt (Case B)', () => {
    const dirs: string[] = [];
    afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
    const storedZip = (name: string, body: string): Buffer => {
      const data = Buffer.from(body), file = Buffer.from(name), crc = Bun.hash.crc32(data) >>> 0;
      const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
      const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(file.length, 28);
      const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + file.length, 12); end.writeUInt32LE(30 + file.length + data.length, 16);
      return Buffer.concat([local, file, data, central, file, end]);
    };
    function stubGh(records: TreeRecord[]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gst2284-'));
      dirs.push(dir);
      records.forEach((r, i) => fs.writeFileSync(path.join(dir, `${i + 1}.zip`), storedZip('tree.json', JSON.stringify(r))));
      fs.writeFileSync(path.join(dir, 'gh'), [
        '#!/usr/bin/env bash',
        'url=""; for a in "$@"; do case "$a" in repos/*) url="$a";; esac; done',
        'case "$url" in',
        `  */actions/runs/100/artifacts\\?name=checks-tree*) for i in ${records.map((_, i) => i + 1).join(' ')}; do printf '{"id":%d,"name":"checks-tree","size_in_bytes":200,"expired":false}\\n' $i; done;;`,
        `  */actions/artifacts/*/zip) id="${'$'}{url%/zip}"; cat '${dir}'/"${'$'}{id##*/}".zip;;`,
        '  *) echo "gh: unexpected $*" >&2; exit 1;;',
        'esac',
      ].join('\n'), { mode: 0o755 });
      return dir;
    }
    function verifyThrough(dir: string, w: World) {
      const saved = { PATH: process.env.PATH, GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT };
      process.env.PATH = `${dir}:${saved.PATH}`;
      process.env.GSTACK_STATE_ROOT = path.join(dir, 'state');
      try { return verify(w, { ...deps(w), artifact: ghRunDeps(REPO, dir).artifact }); } finally {
        process.env.PATH = saved.PATH;
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
      }
    }
    const rerunChecks = { 1: [checks1, export1], 2: [export2, checks1], 3: [checks3, export2] };

    // Value: protects=Case B, rerunning the checks job to work around Case A keeps the carry; fails_when=two same-named artifacts refuse as artifact_missing
    test('two checks-tree artifacts: the one from the checks job\'s newest attempt is the evidence', () => {
      const v = verifyThrough(stubGh([record(1), record(3, { tests: 7 })]), rerun(3, rerunChecks, record(0)));
      expect(v.ok ? [v.evidence.run_attempt, v.evidence.tests] : v.detail).toEqual([3, 7]);
    });

    // Value: protects=no fallback to an older artifact; fails_when=a picked artifact with another tree is passed over for an older matching one
    test('the newest attempt\'s artifact with a different tree refuses, even beside an older one with the right tree', () => {
      expect(verifyThrough(stubGh([record(1), record(3, { tree: 'd'.repeat(40) })]), rerun(3, rerunChecks, record(0)))).toMatchObject({ ok: false, reason: 'tree_mismatch' });
    });

    // Value: protects=fail closed when no artifact belongs to the job's attempt; fails_when=the newest or any artifact is taken regardless
    test('no artifact from the checks job\'s own attempt refuses as artifact_missing', () => {
      const v = verifyThrough(stubGh([record(1), record(2)]), rerun(3, rerunChecks, record(0)));
      expect(v.ok ? 'ok' : [v.reason, v.detail.includes('0 of them record run_attempt 3')]).toEqual(['artifact_missing', true]);
    });
  });
});

describe('workflow_dispatch path skips behind an opted-in gate (GBRA-108)', () => {
  const ARM = 'native-locks / darwin-arm64 / Bun 1.4.4';
  const X64 = 'native-locks / darwin-x64 / Bun 1.4.4';
  const OPTED: RunProfile = { ...PROFILE, jobs: ['full-suite', ARM, X64], skippable: { jobs: [ARM, X64], gate: 'changes', scripts: ['scripts/ci-macos-scope.sh', '.github/workflows/native-locks.yml'], dispatch: true } };
  const MARKERS = ['2026-10-29T10:01:00.0000000Z ##[group]Run set -euo pipefail', '2026-10-29T10:01:00.1000000Z   echo "GSTACK_SKIP ${ARM}"', '2026-10-29T10:01:02.0000000Z macOS cells: skip', `2026-10-29T10:01:02.1000000Z GSTACK_SKIP ${ARM}`, `2026-10-29T10:01:02.2000000Z GSTACK_SKIP ${X64}\r`].join('\n');
  const skipped = (over: Partial<World> = {}): World => world({ jobs: [{ name: 'full-suite', conclusion: 'success' }, { id: 7, name: 'changes', conclusion: 'success' }, { name: ARM, conclusion: 'skipped' }], ...over });
  const verify = (w: World, o: { profile?: RunProfile; unchanged?: ((p: RunProfile, head?: string) => string | null) | null; log?: string | Error } = {}) => {
    const log = 'log' in o ? o.log : MARKERS;
    const d: RunDeps = { ...deps(w), jobLog: id => { if (id !== 7 || log instanceof Error) throw log instanceof Error ? log : new Error('HTTP 404'); return log!; } };
    return verifyRun(d, { repo: REPO, runRef: '100', profileName: 'native-locks.yml/native', profile: o.profile ?? OPTED, now: NOW, ...(o.unchanged === null ? {} : { unchanged: o.unchanged ?? (() => null) }) });
  };
  const outcome = (v: ReturnType<typeof verifyRun>) => (v.ok ? ['ok', v.evidence.skipped_jobs] : [v.reason, v.detail]);

  test('a dispatch run whose gate succeeded, printed the skip line for each job and ran unchanged inputs counts, skipped or matrix-excluded', () => {
    expect(outcome(verify(skipped()))).toEqual(['ok', [ARM, X64]]);
    expect(outcome(verify(skipped(), { unchanged: (_p, rev) => (rev === HEAD ? null : `compared at ${rev}`) }))).toEqual(['ok', [ARM, X64]]);
    expect(outcome(verify(skipped({ jobs: [{ name: 'full-suite', conclusion: 'success' }, { id: 7, name: 'changes', conclusion: 'success' }, { name: ARM, conclusion: 'success' }, { name: X64, conclusion: 'success' }] }), { log: new Error('never read') }))).toEqual(['ok', undefined]);
  });

  test('a failed, cancelled or unapproved skip still refuses', () => {
    const jobsWith = (arm: string | null, gate = 'success') => [{ name: 'full-suite', conclusion: 'success' }, { id: 7, name: 'changes', conclusion: gate }, ...(arm ? [{ name: ARM, conclusion: arm }] : [])];
    const cases: Array<[string, ReturnType<typeof verifyRun>]> = [
      ['job_not_success', verify(skipped({ jobs: jobsWith('failure') }))],
      ['job_not_success', verify(skipped({ jobs: jobsWith('cancelled') }))],
      ['job_skipped', verify(skipped({ jobs: jobsWith('skipped', 'failure') }))],
      ['job_skipped', verify(skipped({ jobs: jobsWith('skipped', 'cancelled') }))],
      ['job_skipped', verify(skipped({ jobs: jobsWith('skipped', 'skipped') }))],
      ['job_skipped', verify(skipped(), { unchanged: () => 'scripts/ci-macos-scope.sh differs from origin/master' })],
      ['job_skipped', verify(skipped(), { unchanged: null })],
      ['job_skipped', verify(skipped(), { log: MARKERS.split('\n').filter(l => !l.endsWith(`GSTACK_SKIP ${ARM}`)).join('\n') })],
      ['job_missing', verify(skipped(), { log: MARKERS.split('\n').filter(l => !l.includes(`GSTACK_SKIP ${X64}`)).join('\n') })],
      ['job_skipped', verify(skipped(), { log: new Error('HTTP 410') })],
      ['job_skipped', verify(skipped({ jobs: [{ name: 'full-suite', conclusion: 'success' }, { name: 'changes', conclusion: 'success' }, { name: ARM, conclusion: 'skipped' }] }))],
      ['job_skipped', verify(skipped({ jobs: [{ name: 'full-suite', conclusion: 'skipped' }, { id: 7, name: 'changes', conclusion: 'success' }, { name: ARM, conclusion: 'skipped' }] }))],
      ['job_skipped', verify(skipped(), { profile: { ...OPTED, skippable: { ...OPTED.skippable!, dispatch: undefined } } })],
      ['job_skipped', verify(skipped({ run: { ...world().run, event: 'push' } }))],
    ];
    for (const [want, v] of cases) expect([want, v.ok ? 'ok' : v.reason]).toEqual([want, want]);
    const unopted = verify(skipped(), { profile: { ...OPTED, skippable: { ...OPTED.skippable!, dispatch: undefined } } });
    expect(unopted.ok ? '' : unopted.detail).toContain('skippable.dispatch');
  });

  test('without the opt-in a missing job stays job_missing, and a pull_request run never accepts a missing job', () => {
    const plain = { ...OPTED, skippable: { ...OPTED.skippable!, dispatch: undefined } };
    expect(outcome(verify(skipped({ jobs: [{ name: 'full-suite', conclusion: 'success' }, { id: 7, name: 'changes', conclusion: 'success' }, { name: ARM, conclusion: 'success' }] }), { profile: plain }))[0]).toBe('job_missing');
    const pr = verify(skipped({ run: { ...world().run, event: 'pull_request' } }), { profile: { ...OPTED, events: ['pull_request'] } });
    expect(pr.ok ? 'ok' : pr.reason).toBe('job_missing');
  });

  test("gstack's own free-tests profile stays strict on a dispatch run, even with a gate and a skip line", () => {
    const own = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, '..', '.gstack', 'pregate.json'), 'utf8')).run_profiles as Record<string, RunProfile>;
    for (const p of Object.values(own)) expect(p.skippable?.dispatch).toBeUndefined();
    const profile = own['ci-reuse/free-tests']!;
    const jobs = [...profile.jobs.map(name => ({ name, conclusion: name === 'macos-named-regressions' ? 'skipped' : 'success' })), { id: 7, name: 'docs-scope', conclusion: 'success' }];
    const w = world({ run: { ...world().run, path: '.github/workflows/free-tests.yml' }, jobs, artifact: { run_id: 100, run_attempt: 1, event: 'workflow_dispatch', sha: HEAD, tree: TREE, files: ['test/a.test.ts'], tests: 1, os: 'Linux' } });
    const v = verify(w, { profile, log: '2026-10-29T10:01:02.1000000Z GSTACK_SKIP macos-named-regressions' });
    expect(v.ok ? 'ok' : [v.reason, v.detail.includes('workflow_dispatch')]).toEqual(['job_skipped', true]);
  });

  test('runProfileErrors accepts skippable.dispatch true or false and refuses anything else', () => {
    const at = (dispatch: unknown) => runProfileErrors({ p: { ...OPTED, skippable: { ...OPTED.skippable!, dispatch } } }, undefined).map(e => e.path);
    expect(at(true)).toEqual([]);
    expect(at(false)).toEqual([]);
    expect(at('yes')).toEqual(['run_profiles["p"].skippable']);
  });
});

describe('a workflow_dispatch run whose gate skipped every job of a platform profile (GBRA-963)', () => {
  const MAC = 'macOS 26 validation';
  const ALL: RunProfile = { workflow: 'test.yml', events: ['workflow_dispatch', 'push', 'pull_request'], jobs: [MAC], artifact: 'macos-26-tree', os: 'macOS', skippable: { jobs: [MAC], gate: 'changes', scripts: ['scripts/ci-macos-scope.sh'], dispatch: true } };
  const LOG = `2026-10-29T10:01:02.1000000Z GSTACK_SKIP ${MAC}`;
  const skippedAll = (over: Partial<World> = {}): World => world({ jobs: [{ id: 7, name: 'changes', conclusion: 'success' }, { name: MAC, conclusion: 'skipped' }], artifact: new Error('no artifact named macos-26-tree'), ...over });
  const verify = (w: World, o: { profile?: RunProfile; unchanged?: ((p: RunProfile, head?: string) => string | null) | null; log?: string; gateSkipped?: boolean } = {}) => {
    const d: RunDeps = { ...deps(w), jobLog: id => { if (id !== 7) throw new Error('HTTP 404'); return o.log ?? LOG; } };
    return verifyRun(d, { repo: REPO, runRef: '100', profileName: 'macos-validation.yml/macos-26', profile: o.profile ?? ALL, now: NOW, gateSkipped: o.gateSkipped ?? true, ...(o.unchanged === null ? {} : { unchanged: o.unchanged ?? (() => null) }) });
  };
  const outcome = (v: ReturnType<typeof verifyRun>) => (v.ok ? 'ok' : v.reason);

  // Value: protects=gbrain#10794's macos-validation.yml/macos-26 lane, which a dispatch run whose gate printed GSTACK_SKIP for its only job could never clear (GBRA-963); fails_when=that run needs a tree.json or an OS record, or the evidence stops saying the gate skipped it
  test('the gate skipping the only job counts as evidence with no tests, no artifact and no OS record, skipped or left out by the matrix', () => {
    const v = verify(skippedAll());
    expect(v).toEqual({ ok: true, evidence: { run_id: 100, run_attempt: 1, head_sha: HEAD, tree: TREE, profile: 'macos-validation.yml/macos-26', event: 'workflow_dispatch', finished_at: '2026-10-29T10:20:00Z', files: [], tests: 0, skipped_jobs: [MAC], gate_skipped: true } });
    expect(outcome(verify(skippedAll({ jobs: [{ id: 7, name: 'changes', conclusion: 'success' }] })))).toBe('ok');
  });

  // Value: protects=the trust checks a gate skip still needs (GBRA-963); fails_when=a caller that did not ask, a red or silent gate, changed gate inputs, a newer red run, a rerun, a push or pull_request run, an unopted profile, an empty job list or one job that ran lets a run clear with no tests
  test('every other case keeps refusing as before', () => {
    const cases: Array<[string, ReturnType<typeof verifyRun>]> = [
      ['artifact_missing', verify(skippedAll(), { gateSkipped: false })],
      ['job_skipped', verify(skippedAll({ jobs: [{ id: 7, name: 'changes', conclusion: 'failure' }, { name: MAC, conclusion: 'skipped' }] }))],
      ['job_skipped', verify(skippedAll({ jobs: [{ id: 7, name: 'changes', conclusion: 'cancelled' }, { name: MAC, conclusion: 'skipped' }] }))],
      ['job_missing', verify(skippedAll({ jobs: [{ id: 8, name: 'lint', conclusion: 'success' }] }))],
      ['job_skipped', verify(skippedAll(), { log: '2026-10-29T10:01:02.1000000Z macOS cells: skip' })],
      ['job_skipped', verify(skippedAll(), { unchanged: () => '.github/workflows/test.yml differs from origin/master' })],
      ['job_skipped', verify(skippedAll(), { unchanged: null })],
      ['job_skipped', verify(skippedAll(), { profile: { ...ALL, skippable: { ...ALL.skippable!, dispatch: undefined } } })],
      ['job_skipped', verify(skippedAll({ run: { ...world().run, event: 'push' } }))],
      ['artifact_missing', verify(skippedAll({ run: { ...world().run, event: 'pull_request' } }))],
      ['newer_run_vetoes', verify(skippedAll({ others: [{ ...world().run, id: 101, created_at: '2026-10-29T11:00:00Z', run_started_at: '2026-10-29T11:00:00Z', conclusion: 'failure' }] }))],
      ['run_changed', verify(skippedAll({ later: { ...world().run, run_attempt: 2, status: 'in_progress', conclusion: null } }))],
      ['run_stale', verify(skippedAll({ run: { ...world().run, updated_at: '2026-10-27T10:00:00Z' } }))],
      ['job_not_success', verify(skippedAll({ jobs: [{ id: 7, name: 'changes', conclusion: 'success' }, { name: MAC, conclusion: 'failure' }] }))],
      ['artifact_missing', verify(skippedAll({ jobs: [{ id: 7, name: 'changes', conclusion: 'success' }] }), { profile: { ...ALL, jobs: [] } })],
      ['artifact_missing', verify(skippedAll({ jobs: [{ id: 7, name: 'changes', conclusion: 'success' }, { name: 'full-suite', conclusion: 'success' }, { name: MAC, conclusion: 'skipped' }] }), { profile: { ...ALL, jobs: ['full-suite', MAC] } })],
      ['os_mismatch', verify(skippedAll({ jobs: [{ id: 7, name: 'changes', conclusion: 'success' }, { name: 'full-suite', conclusion: 'success' }, { name: MAC, conclusion: 'skipped' }], artifact: { ...(world().artifact as TreeRecord), os: 'Linux' } }), { profile: { ...ALL, jobs: ['full-suite', MAC] } })],
    ];
    for (const [want, v] of cases) expect([want, outcome(v)]).toEqual([want, want]);
    const mixed = verify(skippedAll({ jobs: [{ id: 7, name: 'changes', conclusion: 'success' }, { name: 'full-suite', conclusion: 'success' }, { name: MAC, conclusion: 'skipped' }], artifact: { ...(world().artifact as TreeRecord), os: 'macOS' } }), { profile: { ...ALL, jobs: ['full-suite', MAC] } });
    expect(mixed.ok && [mixed.evidence.tests, mixed.evidence.gate_skipped]).toEqual([12, undefined]);
  });
});

// Value: protects=record-ci, ci-carry and verifyRun veto checks when GitHub Actions head_sha filtering indexes late and returns 0 runs;
//   fails_when=non-empty filtered reads also fetch unfiltered pages, wrong-SHA/wrong-workflow/wrong-repo runs leak through, partial pages keep paginating past the end, cross-page hits or red re-run vetoes are dropped, pagination exceeds RUNS_FALLBACK_PAGES, or API errors fail open
describe('runsForHeadWithFallback (late-indexed head_sha fallback)', () => {
  const OTHER = 'c'.repeat(40);
  const at = (id: number, sha: string, over: Partial<ApiRun> = {}): ApiRun => ({
    id, run_attempt: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_sha: sha,
    path: '.github/workflows/test.yml', repository: { full_name: REPO }, ...over,
  });

  test('a non-empty filtered read returns matching runs directly with zero unfiltered fallback page reads', () => {
    const filtered = [at(2, HEAD), at(3, OTHER), at(4, HEAD, { path: '.github/workflows/other.yml' }), at(5, HEAD, { repository: { full_name: 'fork/repo' } })];
    let pages = 0;
    const got = runsForHeadWithFallback(() => filtered, () => { pages++; return []; }, HEAD, { repo: REPO, workflow: 'test.yml' });
    expect(got.map(r => r.id)).toEqual([2]);
    expect(pages).toBe(0);
  });

  test('an empty filtered read walks unfiltered pages, collects cross-page hits, deduplicates offset-page drift and stops early on partial pages', () => {
    const pages: ApiRun[][] = [
      [at(10, HEAD, { event: 'pull_request', conclusion: 'skipped' }), at(9, OTHER)],
      [at(10, HEAD, { event: 'pull_request', conclusion: 'skipped' }), at(8, HEAD, { event: 'workflow_dispatch', conclusion: 'success' })],
      [at(7, OTHER)],
      [at(6, HEAD)],
    ];
    let read = 0;
    const got = runsForHeadWithFallback(() => [], p => { read = p; return pages[p - 1] ?? []; }, HEAD, { repo: REPO, workflow: 'test.yml', pageSize: 2 });
    expect(got.map(r => r.id)).toEqual([10, 8]);
    expect(read).toBe(3);
  });

  test('pagination is strictly bounded to RUNS_FALLBACK_PAGES, reports truncation at the cap, and stops immediately on an empty page', () => {
    const seenPages: number[] = [];
    const truncatedEvents: Array<{ pages: number; pageSize: number }> = [];
    const fullPage = (p: number) => Array.from({ length: 2 }, (_, i) => at(p * 10 + i, OTHER));
    expect(runsForHeadWithFallback(() => [], p => { seenPages.push(p); return fullPage(p); }, HEAD, { maxPages: 99, pageSize: 2, onTruncated: info => truncatedEvents.push(info) })).toEqual([]);
    expect(seenPages).toEqual(Array.from({ length: RUNS_FALLBACK_PAGES }, (_, i) => i + 1));
    expect(truncatedEvents).toEqual([{ pages: RUNS_FALLBACK_PAGES, pageSize: 2 }]);

    let emptyReads = 0;
    const partialTruncated: Array<{ pages: number; pageSize: number }> = [];
    expect(runsForHeadWithFallback(() => [], () => { emptyReads++; return []; }, HEAD, { pageSize: RUNS_FALLBACK_PER_PAGE, onTruncated: info => partialTruncated.push(info) })).toEqual([]);
    expect(emptyReads).toBe(1);
    expect(partialTruncated).toEqual([]);
  });

  test('deduplication preserves a newer failed or in-progress rerun over an earlier green snapshot across offset drift', () => {
    const greenA1 = at(10, HEAD, { run_attempt: 1, status: 'completed', conclusion: 'success' });
    const redA2 = at(10, HEAD, { run_attempt: 2, status: 'completed', conclusion: 'failure' });
    const liveA2 = at(11, HEAD, { run_attempt: 2, status: 'in_progress', conclusion: null });
    const greenA1b = at(11, HEAD, { run_attempt: 1, status: 'completed', conclusion: 'success' });
    const pages = [
      [greenA1, greenA1b],
      [redA2, liveA2],
    ];
    const got = runsForHeadWithFallback(() => [], p => pages[p - 1] ?? [], HEAD, { pageSize: 2 });
    expect(got).toHaveLength(2);
    expect(got.find(r => r.id === 10)).toMatchObject({ run_attempt: 2, conclusion: 'failure' });
    expect(got.find(r => r.id === 11)).toMatchObject({ run_attempt: 2, status: 'in_progress' });
    // An older green snapshot on a later page never overwrites a newer red snapshot already collected
    const reverse = runsForHeadWithFallback(() => [], p => [pages[1], pages[0]][p - 1] ?? [], HEAD, { pageSize: 2 });
    expect(reverse.find(r => r.id === 10)).toMatchObject({ run_attempt: 2, conclusion: 'failure' });
  });

  test('negative controls: invalid sha makes zero reads; wrong sha, workflow, or repo never match; API errors fail closed', () => {
    let called = 0;
    for (const bad of ['', 'abc123', 'A'.repeat(40), HEAD + '&event=push']) {
      expect(runsForHeadWithFallback(() => { called++; return [at(1, bad)]; }, () => { called++; return [at(1, bad)]; }, bad)).toEqual([]);
    }
    expect(called).toBe(0);

    const wrongRuns = [
      at(20, OTHER),
      at(21, HEAD, { path: '.github/workflows/wrong.yml' }),
      at(22, HEAD, { path: '' }),
      at(23, HEAD, { repository: { full_name: 'other/repo' } }),
      at(24, HEAD, { repository: null }),
    ];
    expect(runsForHeadWithFallback(() => [at(19, OTHER)], () => wrongRuns, HEAD, { repo: REPO, workflow: 'test.yml', pageSize: 10 })).toEqual([]);

    let fallbackCalled = 0;
    expect(() => runsForHeadWithFallback(() => { throw new Error('HTTP 502'); }, () => { fallbackCalled++; return []; }, HEAD)).toThrow('HTTP 502');
    expect(fallbackCalled).toBe(0);

    expect(() => runsForHeadWithFallback(
      () => [],
      p => { if (p === 1) return [at(30, HEAD), at(29, OTHER)]; throw new Error('HTTP 503'); },
      HEAD,
      { pageSize: 2 },
    )).toThrow('HTTP 503');
  });
});

describe.skipIf(process.platform === 'win32')('ghRunDeps.runsForHead fallback over PATH stub (#5011)', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
  const OTHER = 'c'.repeat(40);

  function stubGh(o: { filtered?: ApiRun[]; pages: Array<ApiRun[] | 'fail' | 'bad-json'> }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-ev-fallback-'));
    dirs.push(dir);
    const dataFile = path.join(dir, 'data.json');
    const callsFile = path.join(dir, 'calls.log');
    fs.writeFileSync(dataFile, JSON.stringify({ filtered: o.filtered ?? [], pages: o.pages }));
    fs.writeFileSync(path.join(dir, 'gh'), [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      'const data = JSON.parse(fs.readFileSync(' + JSON.stringify(dataFile) + ", 'utf8'));",
      'fs.appendFileSync(' + JSON.stringify(callsFile) + ", process.argv.slice(2).join(' ') + '\\n');",
      "const a = process.argv.slice(2);",
      "const p = a.find(x => x.startsWith('repos/')) || '';",
      "const emit = list => { for (const r of list) process.stdout.write(JSON.stringify(r) + '\\n'); process.exit(0); };",
      "if (a[0] === 'api' && p.includes('head_sha=')) { if (!a.includes('--jq')) { console.error('missing --jq'); process.exit(2); } emit(data.filtered); }",
      "const pm = /[?&]page=(\\d+)/.exec(p);",
      "if (a[0] === 'api' && pm) {",
      "  if (!a.includes('--jq') || a[a.indexOf('--jq') + 1] !== '.workflow_runs[]') { console.error('unexpected jq args: ' + a.join(' ')); process.exit(2); }",
      "  const entry = data.pages[Number(pm[1]) - 1];",
      "  if (entry === 'fail') { console.error('gh: Bad Gateway (HTTP 502)'); process.exit(1); }",
      "  if (entry === 'bad-json') { process.stdout.write('{not-json\\n'); process.exit(0); }",
      "  emit(entry || []);",
      "}",
      "console.error('unexpected gh call: ' + a.join(' ')); process.exit(1);",
    ].join('\n'), { mode: 0o755 });
    return { dir, calls: () => fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean) };
  }

  function withStub<T>(dir: string, fn: () => T): T {
    const saved = { PATH: process.env.PATH, GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT };
    process.env.PATH = dir + ':' + saved.PATH;
    process.env.GSTACK_STATE_ROOT = path.join(dir, 'state');
    try { return fn(); } finally {
      process.env.PATH = saved.PATH;
      if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
    }
  }

  test('parses multi-run NDJSON pages from --jq .workflow_runs[], stops early on partial page, and filters wrong SHA/workflow/repo', () => {
    const base = world();
    const otherSha: ApiRun = { ...base.run, id: 101, head_sha: OTHER };
    const wrongWf: ApiRun = { ...base.run, id: 102, path: '.github/workflows/other.yml' };
    const wrongRepo: ApiRun = { ...base.run, id: 103, repository: { full_name: 'other/repo' } };
    const stub = stubGh({ filtered: [], pages: [[otherSha, base.run, wrongWf, wrongRepo], [base.run]] });
    const hits = withStub(stub.dir, () => ghRunDeps(REPO, stub.dir).runsForHead('test.yml', HEAD));
    expect(hits.map(r => r.id)).toEqual([100]);
    expect(stub.calls()).toEqual([
      'api --paginate repos/' + REPO + '/actions/workflows/test.yml/runs?head_sha=' + HEAD + '&per_page=100 --jq .workflow_runs[]',
      'api repos/' + REPO + '/actions/workflows/test.yml/runs?per_page=100&page=1 --jq .workflow_runs[]',
    ]);
  });

  test('cross-page red re-run on page 2 still vetoes verifyRun when head_sha filter returns 0', () => {
    const base = world();
    const filler = Array.from({ length: 99 }, (_, i): ApiRun => ({ ...base.run, id: 200 + i, head_sha: OTHER }));
    const redRerun: ApiRun = { ...base.run, id: 90, created_at: '2026-10-29T09:00:00Z', run_started_at: '2026-10-29T11:00:00Z', conclusion: 'failure' };
    const stub = stubGh({ filtered: [], pages: [[base.run, ...filler], [redRerun]] });
    const v = withStub(stub.dir, () => verifyRun({ ...deps(base), runsForHead: ghRunDeps(REPO, stub.dir).runsForHead }, { repo: REPO, runRef: '100', profileName: 'test', profile: PROFILE, now: NOW }));
    expect(v).toMatchObject({ ok: false, reason: 'newer_run_vetoes' });
    expect(stub.calls()).toHaveLength(3);
  });

  test('a failing or corrupt fallback page fails closed with api_error inside verifyRun', () => {
    const base = world();
    const failStub = stubGh({ filtered: [], pages: ['fail'] });
    const vFail = withStub(failStub.dir, () => verifyRun({ ...deps(base), runsForHead: ghRunDeps(REPO, failStub.dir).runsForHead }, { repo: REPO, runRef: '100', profileName: 'test', profile: PROFILE, now: NOW }));
    expect(vFail).toMatchObject({ ok: false, reason: 'api_error' });

    const corruptStub = stubGh({ filtered: [], pages: ['bad-json'] });
    const vCorrupt = withStub(corruptStub.dir, () => verifyRun({ ...deps(base), runsForHead: ghRunDeps(REPO, corruptStub.dir).runsForHead }, { repo: REPO, runRef: '100', profileName: 'test', profile: PROFILE, now: NOW }));
    expect(vCorrupt).toMatchObject({ ok: false, reason: 'api_error' });
  });

  test('memoizes workflow-level fallback pages across heads, isolates workflows, and does not cache failed pages', () => {
    const base = world();
    const runHeadB: ApiRun = { ...base.run, id: 109, head_sha: OTHER };
    const otherWfRun: ApiRun = { ...base.run, id: 110, path: '.github/workflows/other.yml' };
    const stub = stubGh({ filtered: [], pages: [[base.run, runHeadB, otherWfRun]] });
    withStub(stub.dir, () => {
      const d = ghRunDeps(REPO, stub.dir);
      expect(d.runsForHead('test.yml', HEAD).map(r => r.id)).toEqual([100]);
      expect(d.runsForHead('test.yml', OTHER).map(r => r.id)).toEqual([109]);
      expect(stub.calls().filter(c => c.includes('test.yml') && c.includes('&page=1'))).toHaveLength(1);
      expect(d.runsForHead('other.yml', HEAD).map(r => r.id)).toEqual([110]);
      expect(stub.calls().filter(c => c.includes('other.yml') && c.includes('&page=1'))).toHaveLength(1);
    });

    const failStub = stubGh({ filtered: [], pages: ['fail'] });
    withStub(failStub.dir, () => {
      const d = ghRunDeps(REPO, failStub.dir);
      expect(() => d.runsForHead('test.yml', HEAD)).toThrow(/HTTP 502/);
      expect(() => d.runsForHead('test.yml', OTHER)).toThrow(/HTTP 502/);
      expect(failStub.calls().filter(c => c.includes('&page=1'))).toHaveLength(2);
    });

    const fullPage1 = Array.from({ length: 100 }, (_, i): ApiRun => ({ ...base.run, id: 300 + i, head_sha: OTHER }));
    const tornStub = stubGh({ filtered: [], pages: [fullPage1, 'fail'] });
    withStub(tornStub.dir, () => {
      const d = ghRunDeps(REPO, tornStub.dir);
      expect(() => d.runsForHead('test.yml', HEAD)).toThrow(/HTTP 502/);
      expect(() => d.runsForHead('test.yml', OTHER)).toThrow(/HTTP 502/);
      expect(tornStub.calls().filter(c => c.includes('&page=1'))).toHaveLength(2);
    });
  });

  test('verifyRun with ghRunDeps.ancestors and API-backed commitTree succeeds when run.head_sha is absent from a shallow local checkout (ci-tree-reuse wiring)', () => {
    const shallowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-ev-shallow-'));
    dirs.push(shallowDir);
    const base = world();
    const gh = ghRunDeps(REPO, shallowDir);
    const v = verifyRun(
      { ...deps(base), ancestors: gh.ancestors },
      { repo: REPO, runRef: '100', profileName: 'test', profile: PROFILE, now: NOW },
    );
    expect(v.ok ? v.evidence.tree : v.detail).toBe(TREE);
  });
});
