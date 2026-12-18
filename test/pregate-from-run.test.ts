/**
 * gstack-pregate --stage tests --from-run <run> (GSTA-156 P3b): the selected local test files a verified Free Tests
 * run on this exact tree lists count as passed and are recorded with its receipt; the rest still run. A refused run
 * prints its REUSE: refused line and runs everything. The run API is a fake; trees come from the fixture repository.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT, type PregateFile } from '../lib/headless-artifacts';
import { buildContext } from '../lib/pregate/context';
import { findCarry, treeTwins } from '../lib/ci-carry';
import { clearDecision, readPregateFile, runPregate, writePregateFile, type RunCheck } from '../lib/pregate/index';
import { ghRunDeps, verifyFromRun, verifyRun, type ApiJob, type ApiRun, type RunDeps, type RunProfile, type RunSource } from '../lib/run-evidence';
import { fakeGhScript, type FakeWorld } from './helpers/fake-gh-runs';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const NOW = new Date('2026-10-30T12:00:00Z');
const LOCAL_OS = process.platform === 'darwin' ? 'macOS' : 'Linux';
const PROFILE: RunProfile = { workflow: 'free-tests.yml', events: ['pull_request', 'workflow_dispatch'], jobs: ['unit'], artifact: 'tested-tree', os: LOCAL_OS };
const repos: FixtureRepo[] = [];
const savedRoot = process.env.GSTACK_STATE_ROOT;
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  if (savedRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = savedRoot;
});

function fixture(): { repo: FixtureRepo; parent: string; head: string } {
  const repo = makeFixtureRepo();
  repos.push(repo);
  process.env.GSTACK_STATE_ROOT = repo.home;
  const parent = repo.git('rev-parse', 'HEAD');
  commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n', 'lib/retry.js': 'exports.MAX_RETRIES = 3;\nexports.TIMEOUT_MS = 5000;\nexports.retry = (fn) => fn();\nexports.touched = true;\n' }, 'touch two subjects');
  return { repo, parent, head: repo.git('rev-parse', 'HEAD') };
}

function source(repo: FixtureRepo, runHead: string, files: string[], profiles: Record<string, RunProfile> = { 'ci-reuse/free-tests': PROFILE }): RunSource {
  const api: ApiRun = { id: 100, run_attempt: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_sha: runHead, path: '.github/workflows/free-tests.yml', created_at: '2026-10-30T10:00:00Z', updated_at: '2026-10-30T10:30:00Z', repository: { full_name: 'fx/fx' }, head_repository: { full_name: 'fx/fx' } };
  return {
    repo: 'fx/fx', profiles, now: NOW,
    deps: {
      run: () => api, runsForHead: (_wf, sha) => (sha === runHead ? [api] : []), jobs: () => [{ name: 'unit', conclusion: 'success' }],
      artifact: () => ({ run_id: 100, run_attempt: 1, event: 'workflow_dispatch', sha: runHead, head_sha: runHead, tree: repo.git('rev-parse', `${runHead}^{tree}`), os: [LOCAL_OS], files, tests: files.length * 4 }),
      commitTree: sha => repo.git('rev-parse', `${sha}^{tree}`),
    },
  };
}

async function lanes(repo: FixtureRepo, fromRun?: { ref: string; check: RunSource | { error: string } }) {
  const progress: string[] = [];
  const loaded = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, env: { ...process.env, ...repo.env }, progress: l => progress.push(l), cores: 16, testBackend: 'local' });
  if (!('ctx' in loaded)) throw new Error('fixture context refused');
  if (fromRun) loaded.ctx.fromRun = fromRun;
  const file = await runPregate(loaded.ctx, { stage: 'tests' });
  return { file, check: file.checks.find(c => c.id === 'lanes')!, progress };
}
const ranLine = (c: PregateFile['checks'][number]) => (c.lines ?? []).find(l => l.startsWith('ran: ')) ?? '';

describe.skipIf(process.platform === 'win32')('--from-run: a verified Free Tests run covers part of the tests stage', () => {
  test('without --from-run every selected file runs (the baseline)', async () => {
    const { repo } = fixture();
    const { check } = await lanes(repo);
    expect(check.status).toBe('pass');
    expect(ranLine(check)).toContain('test/util.test.js');
    expect(ranLine(check)).toContain('test/retry.test.js');
    expect(check.from_run).toBeUndefined();
  }, 120_000);

  test('the files the run lists count as passed and are recorded with its receipt; the rest still run, and pregate.json validates', async () => {
    const { repo, head } = fixture();
    const { file, check, progress } = await lanes(repo, { ref: '100', check: source(repo, head, ['test/util.test.js', 'test/unrelated.test.js']) });
    expect(check.status).toBe('pass');
    expect(check.from_run).toEqual({ receipt: expect.stringMatching(new RegExp(`^run tree=${file.tree.slice(0, 12)} tests=8 runs=100/1 profiles=ci-reuse/free-tests heads=${head.slice(0, 12)} verified=`)), files: ['test/util.test.js'] });
    expect(ranLine(check)).toContain('test/retry.test.js');
    expect(ranLine(check)).not.toContain('test/util.test.js');
    expect(check.detail).toStartWith('1 of 3 local test file(s) passed in the --from-run run; ');
    expect(progress).toContain(`REUSE: accepted 1 of 3 selected local test file(s) from ${check.from_run!.receipt}; 2 still run`);
    const out = path.join(repo.work, '.gstack', 'tmp', 'pregate.json');
    writePregateFile(repo.work, out, file);
    expect(readPregateFile(out).file?.checks.find(c => c.id === 'lanes')?.from_run?.files).toEqual(['test/util.test.js']);
  }, 120_000);

  test('a run covering every selected file leaves nothing to run', async () => {
    const { repo, head } = fixture();
    const all = ['test/nightly/retry-heavy.test.js', 'test/retry.test.js', 'test/util.test.js'];
    const { check } = await lanes(repo, { ref: '100', check: source(repo, head, all) });
    expect([check.status, check.from_run?.files.sort(), ranLine(check)]).toEqual(['pass', all, '']);
  }, 120_000);

  test('a refused run prints its REUSE line and runs everything: another tree, no profile for a local lane or this OS, unreadable profiles', async () => {
    const { repo, parent, head } = fixture();
    const cases: Array<[string, RunSource | { error: string }]> = [
      ['tree_mismatch', source(repo, parent, ['test/util.test.js', 'test/retry.test.js'])],
      ['no_profile', source(repo, head, ['test/util.test.js'], { 'ci-reuse/windows': { ...PROFILE, workflow: 'windows.yml', os: 'Windows' } })],
      ['no_profile', source(repo, head, ['test/util.test.js'], { 'ci-reuse/free-tests': { ...PROFILE, os: 'Windows' } })],
      ['no_profile', source(repo, head, ['test/util.test.js'], { 'free-tests.yml/unit': { ...PROFILE, workflow: 'other.yml' } })],
      ['profiles_unavailable', { error: 'origin is not a github.com repository' }],
    ];
    for (const [reason, check] of cases) {
      const r = await lanes(repo, { ref: '100', check });
      expect([reason, r.progress.find(l => l.startsWith('REUSE: '))]).toEqual([reason, expect.stringMatching(new RegExp(`^REUSE: refused reason=${reason} — .*; every selected test runs here$`))]);
      expect([reason, r.check.from_run, ranLine(r.check).includes('test/util.test.js') && ranLine(r.check).includes('test/retry.test.js')]).toEqual([reason, undefined, true]);
    }
  }, 240_000);

  test('the CLI: --from-run is a tests-stage flag, and without a GitHub origin it refuses and runs everything', () => {
    const { repo } = fixture();
    const preflight = runBin(repo, 'gstack-pregate', ['--stage', 'preflight', '--from-run', '100']);
    expect([preflight.status, preflight.err]).toEqual([EXIT.usage, expect.stringContaining('--from-run applies to the tests stage')]);
    const tests = runBin(repo, 'gstack-pregate', ['--stage', 'tests', '--from-run', '100', '--allow-repo-commands']);
    expect(tests.err).toContain('REUSE: refused reason=profiles_unavailable — origin is not a github.com repository');
    expect(tests.status).toBe(EXIT.ok);
  }, 120_000);
});

setDefaultTimeout(120_000);

describe('identical-tree green CI reuse', () => {
const NOW = new Date('2026-12-18T12:00:00Z');
const LOCAL_OS = process.platform === 'darwin' ? 'macOS' : 'Linux';
const PR_ONLY_PROFILE: RunProfile = {
  workflow: 'free-tests.yml',
  events: ['pull_request'],
  jobs: ['unit'],
  artifact: 'tested-tree',
  os: LOCAL_OS,
};
const DISPATCH_ONLY_PROFILE: RunProfile = {
  workflow: 'test.yml',
  events: ['workflow_dispatch'],
  jobs: ['full-suite'],
  artifact: 'full-suite-tree',
};

const repos: FixtureRepo[] = [];
const savedRoot = process.env.GSTACK_STATE_ROOT;
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  if (savedRoot === undefined) delete process.env.GSTACK_STATE_ROOT;
  else process.env.GSTACK_STATE_ROOT = savedRoot;
});

function fixture(extra: Record<string, unknown> = {}): { repo: FixtureRepo; before: string; head: string; tree: string; shadow: string } {
  const repo = makeFixtureRepo({
    pregate: {
      ...BASE_PREGATE,
      remote_gate: 'node scripts/remote-gate.js',
      ...extra,
    },
  });
  repos.push(repo);
  process.env.GSTACK_STATE_ROOT = repo.home;
  const before = repo.git('rev-parse', 'HEAD');
  commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'touch util');
  const head = repo.git('rev-parse', 'HEAD');
  const tree = repo.git('rev-parse', 'HEAD^{tree}');
  // Create a shadow commit with the exact same tree SHA on a separate ref (not an ancestor of HEAD).
  const shadow = repo.git('commit-tree', tree, '-p', before, '-m', 'shadow commit same tree');
  repo.git('update-ref', 'refs/heads/shadow-ci', shadow);
  return { repo, before, head, tree, shadow };
}

function makeDeps(
  repo: FixtureRepo,
  o: {
    id?: number;
    event: string;
    head: string;
    workflow?: string;
    status?: string;
    conclusion?: string | null;
    repoName?: string;
    headRepoName?: string;
    jobs?: ApiJob[];
    treeOverride?: string;
    mergeSha?: string;
    files?: string[];
  },
): RunDeps {
  const id = o.id ?? 501;
  const workflow = o.workflow ?? 'free-tests.yml';
  const run: ApiRun = {
    id,
    run_attempt: 1,
    status: o.status ?? 'completed',
    conclusion: o.conclusion === undefined ? 'success' : o.conclusion,
    event: o.event,
    head_sha: o.head,
    path: `.github/workflows/${workflow}`,
    created_at: '2026-12-18T11:00:00Z',
    updated_at: '2026-12-18T11:30:00Z',
    repository: { full_name: o.repoName ?? 'fx/fx' },
    head_repository: { full_name: o.headRepoName ?? 'fx/fx' },
  };
  const headTree = repo.git('rev-parse', `${o.head}^{tree}`);
  const jobs = o.jobs ?? [{ name: 'unit', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }];
  return {
    run: (got) => {
      if (got !== id) throw new Error('HTTP 404');
      return run;
    },
    runsForHead: (wf, sha) => (wf === workflow && sha === o.head ? [run] : []),
    jobs: () => jobs,
    artifact: () => ({
      run_id: id,
      run_attempt: 1,
      event: o.event,
      sha: o.mergeSha ?? o.head,
      head_sha: o.head,
      tree: o.treeOverride ?? headTree,
      os: [LOCAL_OS],
      files: o.files ?? ['test/util.test.js'],
      tests: 4,
    }),
    commitTree: (sha) => repo.git('rev-parse', `${sha}^{tree}`),
  };
}

describe.skipIf(process.platform === 'win32')('identical-tree green CI reuse in gstack-pregate', () => {
  test('invariant (a): green workflow_dispatch, push, pull_request, and shadow runs matching exact tree SHA pass without event_mismatch', async () => {
    const { repo, head, tree, shadow } = fixture();

    // Direct verifyRun preserves default event_mismatch refusal unless allowEventMismatch is set.
    const defaultRefusal = verifyRun(makeDeps(repo, { event: 'push', head }), {
      repo: 'fx/fx',
      runRef: '501',
      profileName: 'ci/free',
      profile: PR_ONLY_PROFILE,
      now: NOW,
    });
    expect(defaultRefusal).toMatchObject({ ok: false, reason: 'event_mismatch' });

    // Cross-event workflow_dispatch, push, and shadow-commit runs pass verifyFromRun (pregate --from-run).
    for (const [label, event, runHead] of [
      ['workflow_dispatch at HEAD', 'workflow_dispatch', head],
      ['push at HEAD', 'push', head],
      ['shadow workflow_dispatch at identical-tree commit', 'workflow_dispatch', shadow],
      ['shadow push at identical-tree commit', 'push', shadow],
    ] as const) {
      const src: RunSource = {
        repo: 'fx/fx',
        profiles: { 'ci/free': PR_ONLY_PROFILE },
        now: NOW,
        deps: makeDeps(repo, { event, head: runHead }),
      };
      const v = verifyFromRun(src, '501', ['ci/free'], tree, head);
      expect([label, v.ok]).toEqual([label, true]);
      if (v.ok) expect(v.evidence.tree).toBe(tree);
    }

    // findCarry preserves profile.events by default and accepts cross-event green runs when allowEventMismatch is opted in (as gstack-pregate does).
    for (const event of ['workflow_dispatch', 'push'] as const) {
      const src: RunSource = {
        repo: 'fx/fx',
        profiles: { 'ci/free': PR_ONLY_PROFILE },
        now: NOW,
        deps: makeDeps(repo, { event, head }),
      };
      const strictDefault = findCarry(src, {
        profiles: ['ci/free'],
        head,
        tree,
        wtree: () => tree,
        inventory: () => ['test/util.test.js'],
      });
      expect([event, strictDefault.ok]).toEqual([event, false]);
      const carried = findCarry(src, {
        profiles: ['ci/free'],
        head,
        tree,
        wtree: () => tree,
        inventory: () => ['test/util.test.js'],
        allowEventMismatch: true,
      });
      expect([event, carried.ok]).toEqual([event, true]);
    }

    // clearDecision (profiled remote gate) accepts green push and shadow runs when profile declares workflow_dispatch only.
    const loaded = buildContext({
      repoRoot: repo.work,
      base: 'main',
      policyFrom: 'base',
      allowRepoCommands: true,
      env: { ...process.env, ...repo.env },
      progress: () => {},
      cores: 4,
      testBackend: 'local',
    });
    if (!('ctx' in loaded)) throw new Error('fixture context refused');
    const pregateFile = await runPregate(loaded.ctx, { stage: 'all' });
    for (const [label, event, runHead] of [
      ['push at HEAD', 'push', head],
      ['pull_request with matching merge tree', 'pull_request', head],
      ['shadow push at identical-tree commit', 'push', shadow],
    ] as const) {
      const ev: RunCheck = {
        repo: 'fx/fx',
        profiles: { test: DISPATCH_ONLY_PROFILE },
        gateRuns: { profiles: ['test'], inventory: 'printf "test/util.test.js\\n"' },
        inventory: () => ['test/util.test.js'],
        now: NOW,
        deps: makeDeps(repo, {
          event,
          head: runHead,
          workflow: 'test.yml',
          jobs: [{ name: 'full-suite', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }],
        }),
      };
      const d = clearDecision(pregateFile, 'pregate.json/remote_gate', { runs: ['501'], evidence: ev }, repo.work);
      expect([label, 'refused' in d]).toEqual([label, false]);
    }

    // Unprofiled --run-url clears from a green same-tree shadow run (push / workflow_dispatch).
    fs.mkdirSync(path.join(repo.work, '.github/workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.work, '.github/workflows/mac.yml'),
      'name: Mac\non: [push, workflow_dispatch]\njobs:\n  mac:\n    runs-on: macos-latest\n    steps:\n      - run: echo ok\n',
    );
    repo.git('add', '-A', '.github');
    repo.git('commit', '-q', '-m', 'add mac workflow');
    const wfHead = repo.git('rev-parse', 'HEAD');
    const wfTree = repo.git('rev-parse', 'HEAD^{tree}');
    const wfShadow = repo.git('commit-tree', wfTree, '-p', head, '-m', 'shadow with workflow');
    const unprofiledFile: PregateFile = {
      ...pregateFile,
      head: wfHead,
      tree: wfTree,
      requires_remote: [
        { lane: 'mac.yml/mac', platform: 'macos', workflow: 'mac.yml', job: 'mac', tests: ['test/util.test.js'], receipt: null },
      ],
    };
    const shadowEvidence: RunCheck = {
      repo: 'fx/fx',
      profiles: {},
      gateRuns: null,
      inventory: () => [],
      now: NOW,
      deps: makeDeps(repo, {
        event: 'push',
        head: wfShadow,
        workflow: 'mac.yml',
        jobs: [{ name: 'mac', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }],
      }),
    };
    const clearedShadow = clearDecision(
      unprofiledFile,
      'mac.yml/mac',
      { runUrl: 'https://github.com/fx/fx/actions/runs/501', evidence: shadowEvidence },
      repo.work,
    );
    expect(clearedShadow).toEqual({ receipt: 'https://github.com/fx/fx/actions/runs/501/attempts/1', attested: false });
  });

  test('invariant (b): different tree SHA, failed/incomplete/skipped required job, wrong workflow/repo/fork, and pull_request_target fail closed', async () => {
    const { repo, before, head, tree, shadow } = fixture();
    const otherTree = repo.git('rev-parse', `${before}^{tree}`);
    expect(otherTree).not.toBe(tree);

    const skippablePrProfile: RunProfile = {
      ...PR_ONLY_PROFILE,
      jobs: ['gate', 'unit'],
      skippable: { jobs: ['unit'], gate: 'gate', scripts: ['scripts/scope.sh'], dispatch: true },
    };

    const failCases: Array<{
      name: string;
      profile?: RunProfile;
      deps: RunDeps;
      expectReason: string;
      onlyBaseMoved?: RunSource['onlyBaseMoved'];
    }> = [
      {
        name: 'different tree SHA (older commit)',
        deps: makeDeps(repo, { event: 'workflow_dispatch', head: before }),
        expectReason: 'tree_mismatch',
      },
      {
        name: 'artifact tree mismatch on same head',
        deps: makeDeps(repo, { event: 'push', head, treeOverride: otherTree }),
        expectReason: 'tree_mismatch',
      },
      {
        name: 'pull_request cross-event with different merge tree (no base-moved relaxation)',
        profile: DISPATCH_ONLY_PROFILE,
        deps: makeDeps(repo, {
          event: 'pull_request',
          head,
          workflow: 'test.yml',
          mergeSha: before,
          treeOverride: otherTree,
          jobs: [{ name: 'full-suite', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }],
        }),
        onlyBaseMoved: () => ({ ok: true, base: before }),
        expectReason: 'tree_mismatch',
      },
      {
        name: 'incomplete run (in_progress)',
        deps: makeDeps(repo, { event: 'push', head, status: 'in_progress', conclusion: null }),
        expectReason: 'run_in_progress',
      },
      {
        name: 'failed run',
        deps: makeDeps(repo, { event: 'workflow_dispatch', head, conclusion: 'failure' }),
        expectReason: 'run_not_success',
      },
      {
        name: 'failed required job',
        deps: makeDeps(repo, {
          event: 'push',
          head,
          jobs: [{ name: 'unit', conclusion: 'failure', completed_at: '2026-12-18T11:30:00Z' }],
        }),
        expectReason: 'job_not_success',
      },
      {
        name: 'missing required job',
        deps: makeDeps(repo, {
          event: 'push',
          head,
          jobs: [{ name: 'lint', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }],
        }),
        expectReason: 'job_missing',
      },
      {
        name: 'skipped required job on cross-event push run',
        profile: skippablePrProfile,
        deps: makeDeps(repo, {
          event: 'push',
          head,
          jobs: [
            { name: 'gate', conclusion: 'success', completed_at: '2026-12-18T11:25:00Z' },
            { name: 'unit', conclusion: 'skipped', completed_at: '2026-12-18T11:30:00Z' },
          ],
        }),
        expectReason: 'job_skipped',
      },
      {
        name: 'skipped required job on cross-event workflow_dispatch run',
        profile: skippablePrProfile,
        deps: makeDeps(repo, {
          event: 'workflow_dispatch',
          head,
          jobs: [
            { name: 'gate', conclusion: 'success', completed_at: '2026-12-18T11:25:00Z' },
            { name: 'unit', conclusion: 'skipped', completed_at: '2026-12-18T11:30:00Z' },
          ],
        }),
        expectReason: 'job_skipped',
      },
      {
        name: 'wrong workflow',
        deps: makeDeps(repo, { event: 'push', head, workflow: 'other.yml' }),
        expectReason: 'workflow_mismatch',
      },
      {
        name: 'wrong repository',
        deps: makeDeps(repo, { event: 'push', head, repoName: 'other/repo' }),
        expectReason: 'other_repository',
      },
      {
        name: 'fork run',
        deps: makeDeps(repo, { event: 'push', head, headRepoName: 'fork/fx' }),
        expectReason: 'fork_run',
      },
      {
        name: 'pull_request_target refused even with allowEventMismatch',
        deps: makeDeps(repo, { event: 'pull_request_target', head }),
        expectReason: 'event_mismatch',
      },
      {
        name: 'workflow_run refused by RUN_EVENTS allowlist',
        deps: makeDeps(repo, { event: 'workflow_run', head }),
        expectReason: 'event_mismatch',
      },
      {
        name: 'schedule refused by RUN_EVENTS allowlist',
        deps: makeDeps(repo, { event: 'schedule', head }),
        expectReason: 'event_mismatch',
      },
      {
        name: 'merge_group refused by RUN_EVENTS allowlist',
        deps: makeDeps(repo, { event: 'merge_group', head }),
        expectReason: 'event_mismatch',
      },
      {
        name: 'empty event refused by RUN_EVENTS allowlist',
        deps: makeDeps(repo, { event: '', head }),
        expectReason: 'event_mismatch',
      },
    ];

    for (const c of failCases) {
      const src: RunSource = {
        repo: 'fx/fx',
        profiles: { 'ci/free': c.profile ?? PR_ONLY_PROFILE },
        now: NOW,
        deps: c.deps,
        onlyBaseMoved: c.onlyBaseMoved,
        unchanged: () => null,
      };
      const v = verifyFromRun(src, '501', ['ci/free'], tree, head);
      expect([c.name, v.ok, v.ok ? '' : v.reason]).toEqual([c.name, false, c.expectReason]);
    }

    // Unprofiled --run-url fails closed on wrong repo, fork, pull_request_target, shadow PR event, and shadow skipped job.
    fs.mkdirSync(path.join(repo.work, '.github/workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.work, '.github/workflows/mac.yml'),
      'name: Mac\non: [push, pull_request, workflow_dispatch]\njobs:\n  mac:\n    runs-on: macos-latest\n    steps:\n      - run: echo ok\n',
    );
    repo.git('add', '-A', '.github');
    repo.git('commit', '-q', '-m', 'add mac workflow');
    const wfHead = repo.git('rev-parse', 'HEAD');
    const wfTree = repo.git('rev-parse', 'HEAD^{tree}');
    const wfShadow = repo.git('commit-tree', wfTree, '-p', shadow, '-m', 'shadow workflow');
    const loaded2 = buildContext({
      repoRoot: repo.work,
      base: 'main',
      policyFrom: 'base',
      allowRepoCommands: true,
      env: { ...process.env, ...repo.env },
      progress: () => {},
      cores: 4,
      testBackend: 'local',
    });
    if (!('ctx' in loaded2)) throw new Error('fixture context refused');
    const generated = await runPregate(loaded2.ctx, { stage: 'preflight', only: ['secrets'] });
    const baseFile: PregateFile = {
      ...generated,
      tree: wfTree,
      head: wfHead,
      base: `origin/main@${before.slice(0, 12)}`,
      requires_remote: [
        { lane: 'mac.yml/mac', platform: 'macos', workflow: 'mac.yml', job: 'mac', tests: ['test/util.test.js'], receipt: null },
      ],
    };
    const unprofiledFail = (deps: RunDeps) => {
      const d = clearDecision(
        baseFile,
        'mac.yml/mac',
        { runUrl: 'https://github.com/fx/fx/actions/runs/501', evidence: { repo: 'fx/fx', profiles: {}, gateRuns: null, inventory: () => [], now: NOW, deps } },
        repo.work,
      );
      return 'refused' in d ? d.message : 'CLEARED';
    };
    expect(unprofiledFail(makeDeps(repo, { event: 'push', head: wfHead, workflow: 'mac.yml', repoName: 'other/repo', jobs: [{ name: 'mac', conclusion: 'success' }] }))).toContain('reason=other_repository');
    expect(unprofiledFail(makeDeps(repo, { event: 'push', head: wfHead, workflow: 'mac.yml', headRepoName: 'fork/fx', jobs: [{ name: 'mac', conclusion: 'success' }] }))).toContain('reason=fork_run');
    expect(unprofiledFail(makeDeps(repo, { event: 'pull_request_target', head: wfHead, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'success' }] }))).toContain('reason=event_mismatch');
    expect(unprofiledFail(makeDeps(repo, { event: 'workflow_run', head: wfHead, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'success' }] }))).toContain('reason=event_mismatch');
    expect(unprofiledFail(makeDeps(repo, { event: 'schedule', head: wfShadow, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'success' }] }))).toContain('reason=event_mismatch');
    expect(unprofiledFail(makeDeps(repo, { event: 'pull_request', head: wfShadow, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'success' }] }))).toContain('reason=head_mismatch');
    expect(unprofiledFail(makeDeps(repo, { event: 'push', head: wfShadow, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'skipped' }] }))).toContain('reason=job_skipped');

    // Stale shadow run (> 24h old) fails closed with run_stale.
    const staleBase = makeDeps(repo, { event: 'push', head: wfShadow, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'success', completed_at: '2026-10-01T10:00:00Z' }] });
    const staleOrig = staleBase.run;
    expect(unprofiledFail({ ...staleBase, run: id => ({ ...staleOrig(id), created_at: '2026-10-01T09:00:00Z', updated_at: '2026-10-01T10:00:00Z' }) })).toContain('reason=run_stale');

    // Newer failed run on file.head vetoes green same-tree shadow run.
    const vetoBase = makeDeps(repo, { event: 'push', head: wfShadow, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }] });
    const newerRed: ApiRun = {
      id: 999,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'failure',
      event: 'push',
      head_sha: wfHead,
      path: '.github/workflows/mac.yml',
      created_at: '2026-12-18T11:45:00Z',
      updated_at: '2026-12-18T11:50:00Z',
      repository: { full_name: 'fx/fx' },
      head_repository: { full_name: 'fx/fx' },
    };
    expect(unprofiledFail({ ...vetoBase, runsForHead: (_wf, sha) => (sha === wfHead ? [newerRed] : vetoBase.runsForHead(_wf, sha)) })).toContain('reason=newer_run_vetoes');

    // Missing completion timestamp on a same-tree shadow run and runsForHead errors fail closed with api_error.
    const noTsBase = makeDeps(repo, { event: 'push', head: wfShadow, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'success' }] });
    const noTsOrig = noTsBase.run;
    expect(unprofiledFail({ ...noTsBase, run: id => ({ ...noTsOrig(id), updated_at: undefined }) })).toContain('reason=api_error');
    expect(unprofiledFail({ ...vetoBase, runsForHead: () => { throw new Error('HTTP 500'); } })).toContain('reason=api_error');

    // Reusable-workflow caller rejects mixed success/failure and mixed success/skipped matrix cells, and checks target.workflow vetoes.
    fs.writeFileSync(
      path.join(repo.work, '.github/workflows/reusable.yml'),
      'name: Reusable\non:\n  workflow_call:\njobs:\n  job:\n    runs-on: macos-latest\n    steps:\n      - run: echo ok\n',
    );
    fs.writeFileSync(
      path.join(repo.work, '.github/workflows/caller.yml'),
      'name: Caller\non: [push, workflow_dispatch]\njobs:\n  native:\n    uses: ./.github/workflows/reusable.yml\n',
    );
    repo.git('add', '-A', '.github');
    repo.git('commit', '-q', '-m', 'add reusable caller');
    const cHead = repo.git('rev-parse', 'HEAD');
    const cTree = repo.git('rev-parse', 'HEAD^{tree}');
    const cShadow = repo.git('commit-tree', cTree, '-p', wfHead, '-m', 'caller shadow');
    const callerFile: PregateFile = {
      ...baseFile,
      head: cHead,
      tree: cTree,
      requires_remote: [
        { lane: 'reusable.yml/job', platform: 'macos', workflow: 'reusable.yml', job: 'job', tests: ['test/util.test.js'], receipt: null },
      ],
    };
    const callerFail = (deps: RunDeps) => {
      const d = clearDecision(
        callerFile,
        'reusable.yml/job',
        { runUrl: 'https://github.com/fx/fx/actions/runs/501', evidence: { repo: 'fx/fx', profiles: {}, gateRuns: null, inventory: () => [], now: NOW, deps } },
        repo.work,
      );
      return 'refused' in d ? d.message : 'CLEARED';
    };
    expect(callerFail(makeDeps(repo, {
      event: 'push', head: cHead, workflow: 'caller.yml',
      jobs: [{ name: 'native (a) / job', conclusion: 'success' }, { name: 'native (b) / job', conclusion: 'failure' }],
    }))).toContain('reason=job_not_success');
    expect(callerFail(makeDeps(repo, {
      event: 'push', head: cHead, workflow: 'caller.yml',
      jobs: [{ name: 'native (a) / job', conclusion: 'success' }, { name: 'native (b) / job', conclusion: 'skipped' }],
    }))).toContain('reason=job_skipped');
    expect(callerFail(makeDeps(repo, {
      event: 'push', head: cShadow, workflow: 'caller.yml',
      jobs: [{ name: 'native (a) / job', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }, { name: 'native (b) / job', conclusion: 'skipped' }],
    }))).toContain('reason=job_skipped');

    // Newer red direct run on target.workflow (reusable.yml) vetoes an older green caller run.
    const callerGreen = makeDeps(repo, {
      event: 'push', head: cShadow, workflow: 'caller.yml',
      jobs: [{ name: 'native / job', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }],
    });
    const directRed: ApiRun = {
      id: 1002,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'failure',
      event: 'push',
      head_sha: cHead,
      path: '.github/workflows/reusable.yml',
      created_at: '2026-12-18T11:45:00Z',
      updated_at: '2026-12-18T11:50:00Z',
      repository: { full_name: 'fx/fx' },
      head_repository: { full_name: 'fx/fx' },
    };
    expect(callerFail({
      ...callerGreen,
      runsForHead: (wf, sha) => (wf === 'reusable.yml' && sha === cHead ? [directRed] : callerGreen.runsForHead(wf, sha)),
    })).toContain('reason=newer_run_vetoes');

    // Unregistered secondary reusable workflow (HTTP 404) does not block a green caller clear,
    // while non-404 errors on secondary or any 404 on primary fail closed with api_error.
    expect(callerFail({
      ...callerGreen,
      runsForHead: (wf, sha) => {
        if (wf === 'reusable.yml') throw new Error('gh api failed: gh: Not Found (HTTP 404)');
        return callerGreen.runsForHead(wf, sha);
      },
    })).toBe('CLEARED');
    expect(callerFail({
      ...callerGreen,
      runsForHead: (wf, sha) => {
        if (wf === 'reusable.yml') throw new Error('gh api failed: HTTP 500');
        return callerGreen.runsForHead(wf, sha);
      },
    })).toContain('reason=api_error');
    expect(callerFail({
      ...callerGreen,
      runsForHead: (wf) => {
        if (wf === 'caller.yml') throw new Error('gh api failed: gh: Not Found (HTTP 404)');
        return [];
      },
    })).toContain('reason=api_error');

    // Same-tree ancestor twin vetoes both shadow and same-head clears; ancestor / unreadable-tree errors fail closed.
    const wfTwin = repo.git('commit-tree', wfTree, '-p', before, '-m', 'twin');
    expect(unprofiledFail({
      ...vetoBase,
      ancestors: () => [wfHead, wfTwin],
      runsForHead: (_wf, sha) => (sha === wfTwin ? [{ ...newerRed, head_sha: wfTwin }] : vetoBase.runsForHead(_wf, sha)),
    })).toContain('reason=newer_run_vetoes');
    const sameHeadBase = makeDeps(repo, { event: 'push', head: wfHead, workflow: 'mac.yml', jobs: [{ name: 'mac', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }] });
    expect(unprofiledFail({
      ...sameHeadBase,
      ancestors: () => [wfHead, wfTwin],
      runsForHead: (_wf, sha) => (sha === wfTwin ? [{ ...newerRed, head_sha: wfTwin }] : sameHeadBase.runsForHead(_wf, sha)),
    })).toContain('reason=newer_run_vetoes');
    expect(unprofiledFail({
      ...vetoBase,
      ancestors: () => { throw new Error('git rev-list failed'); },
    })).toContain('reason=api_error');
    expect(unprofiledFail({
      ...vetoBase,
      ancestors: () => [wfHead, wfTwin],
      commitTree: (sha) => (sha === wfTwin ? null : vetoBase.commitTree(sha)),
    })).toContain('reason=api_error');

    // Untimed candidate vetoes fail closed; older candidate with non-UTC timezone offset does not falsely veto.
    const untimedRed: ApiRun = { ...newerRed, run_started_at: undefined, created_at: undefined };
    expect(unprofiledFail({
      ...vetoBase,
      runsForHead: (_wf, sha) => (sha === wfHead ? [untimedRed] : vetoBase.runsForHead(_wf, sha)),
    })).toContain('reason=newer_run_vetoes');
    const olderOffsetRed: ApiRun = { ...newerRed, created_at: '2026-12-18T12:30:00+02:00' };
    expect(unprofiledFail({
      ...vetoBase,
      runsForHead: (_wf, sha) => (sha === wfHead ? [olderOffsetRed] : vetoBase.runsForHead(_wf, sha)),
    })).toBe('CLEARED');

    // Secondary workflow HTTP 404 after an earlier 200 fails closed with api_error.
    let secondaryCalls = 0;
    expect(callerFail({
      ...callerGreen,
      runsForHead: (wf, sha) => {
        if (wf === 'reusable.yml') {
          secondaryCalls += 1;
          if (secondaryCalls > 1) throw new Error('gh api failed: gh: Not Found (HTTP 404)');
          return [];
        }
        return callerGreen.runsForHead(wf, sha);
      },
    })).toContain('reason=api_error');

    // Same-tree ancestor twin vetoes verifyFromRun and clearByRuns; ancestor lookup error fails closed.
    const fromTwinBase = makeDeps(repo, { event: 'push', head: shadow, workflow: 'free-tests.yml' });
    const twinSha = repo.git('commit-tree', tree, '-p', before, '-m', 'twin-for-from-run');
    const twinRed: ApiRun = {
      ...newerRed,
      id: 1003,
      head_sha: twinSha,
      path: '.github/workflows/free-tests.yml',
    };
    const fromVetoed = verifyFromRun(
      {
        repo: 'fx/fx',
        profiles: { 'ci/free': PR_ONLY_PROFILE },
        now: NOW,
        deps: {
          ...fromTwinBase,
          ancestors: () => [head, twinSha],
          runsForHead: (wf, sha) => (sha === twinSha ? [twinRed] : fromTwinBase.runsForHead(wf, sha)),
        },
      },
      '501',
      ['ci/free'],
      tree,
      head,
    );
    expect(fromVetoed.ok ? 'ok' : fromVetoed.reason).toBe('newer_run_vetoes');
    const fromErr = verifyFromRun(
      {
        repo: 'fx/fx',
        profiles: { 'ci/free': PR_ONLY_PROFILE },
        now: NOW,
        deps: { ...fromTwinBase, ancestors: () => { throw new Error('git rev-list failed'); } },
      },
      '501',
      ['ci/free'],
      tree,
      head,
    );
    expect(fromErr.ok ? 'ok' : fromErr.reason).toBe('api_error');

    // Shadow run's own same-tree ancestor twin vetoes verifyFromRun even when not an ancestor of fileHead.
    const shadowParent = repo.git('commit-tree', tree, '-p', before, '-m', 'shadow-parent');
    const shadowChild = repo.git('commit-tree', tree, '-p', shadowParent, '-m', 'shadow-child');
    const shadowChildBase = makeDeps(repo, { event: 'push', head: shadowChild, workflow: 'free-tests.yml' });
    const shadowParentRed: ApiRun = { ...twinRed, id: 1004, head_sha: shadowParent };
    const shadowVetoed = verifyFromRun(
      {
        repo: 'fx/fx',
        profiles: { 'ci/free': PR_ONLY_PROFILE },
        now: NOW,
        deps: {
          ...shadowChildBase,
          ancestors: (sha) => (sha === shadowChild ? [shadowChild, shadowParent] : [sha]),
          runsForHead: (wf, sha) => (sha === shadowParent ? [shadowParentRed] : shadowChildBase.runsForHead(wf, sha)),
        },
      },
      '501',
      ['ci/free'],
      tree,
      head,
    );
    expect(shadowVetoed.ok ? 'ok' : shadowVetoed.reason).toBe('newer_run_vetoes');

    // clearByRuns (profiled clearDecision) vetoes on same-tree ancestor twin and fails closed on ancestor errors.
    const profiledClearBase: PregateFile = {
      ...baseFile,
      head,
      tree,
      requires_remote: [{ lane: 'pregate.json/remote_gate', platform: 'linux', workflow: 'free-tests.yml', job: 'unit', tests: ['test/util.test.js'], receipt: null }],
    };
    const clearVeto = clearDecision(
      profiledClearBase,
      'pregate.json/remote_gate',
      {
        runs: ['501'],
        evidence: {
          repo: 'fx/fx',
          profiles: { 'ci/free': PR_ONLY_PROFILE },
          gateRuns: { profiles: ['ci/free'], inventory: 'true' },
          inventory: () => ['test/util.test.js'],
          now: NOW,
          deps: {
            ...fromTwinBase,
            ancestors: () => [head, twinSha],
            runsForHead: (wf, sha) => (sha === twinSha ? [twinRed] : fromTwinBase.runsForHead(wf, sha)),
          },
        },
      },
      repo.work,
    );
    expect('refused' in clearVeto && clearVeto.message).toContain('newer_run_vetoes');
    const clearAncErr = clearDecision(
      profiledClearBase,
      'pregate.json/remote_gate',
      {
        runs: ['501'],
        evidence: {
          repo: 'fx/fx',
          profiles: { 'ci/free': PR_ONLY_PROFILE },
          gateRuns: { profiles: ['ci/free'], inventory: 'true' },
          inventory: () => ['test/util.test.js'],
          now: NOW,
          deps: { ...fromTwinBase, ancestors: () => { throw new Error('git rev-list failed'); } },
        },
      },
      repo.work,
    );
    expect('refused' in clearAncErr && clearAncErr.message).toContain('api_error');

    // Sibling caller workflow vetoes an older green caller run on unprofiled reusable workflow clears.
    fs.writeFileSync(
      path.join(repo.work, '.github/workflows/caller-b.yml'),
      'name: CallerB\non: [push, workflow_dispatch]\njobs:\n  native_b:\n    uses: ./.github/workflows/reusable.yml\n',
    );
    repo.git('add', '-A', '.github');
    repo.git('commit', '-q', '-m', 'add sibling caller');
    const scHead = repo.git('rev-parse', 'HEAD');
    const scTree = repo.git('rev-parse', 'HEAD^{tree}');
    const siblingCallerFile: PregateFile = { ...callerFile, head: scHead, tree: scTree };
    const siblingGreen = makeDeps(repo, {
      event: 'push', head: scHead, workflow: 'caller.yml',
      jobs: [{ name: 'native / job', conclusion: 'success', completed_at: '2026-12-18T11:30:00Z' }],
    });
    const siblingRed: ApiRun = { ...directRed, id: 1005, head_sha: scHead, path: '.github/workflows/caller-b.yml' };
    const siblingDecision = clearDecision(
      siblingCallerFile,
      'reusable.yml/job',
      {
        runUrl: 'https://github.com/fx/fx/actions/runs/501',
        evidence: {
          repo: 'fx/fx',
          profiles: {},
          gateRuns: null,
          inventory: () => [],
          now: NOW,
          deps: {
            ...siblingGreen,
            runsForHead: (wf, sha) => (wf === 'caller-b.yml' && sha === scHead ? [siblingRed] : siblingGreen.runsForHead(wf, sha)),
          },
        },
      },
      repo.work,
    );
    expect('refused' in siblingDecision && siblingDecision.message).toContain('reason=newer_run_vetoes');

    // Strict treeTwins fails closed when deps.ancestors is unavailable.
    expect(() => treeTwins({ ...vetoBase, ancestors: undefined }, wfHead, wfTree, true)).toThrow(/ancestors lookup unavailable/);

    // Production ghRunDeps.ancestors throws on a missing commit instead of silently returning [].
    const prodDeps = ghRunDeps('fx/fx', repo.work);
    expect(() => prodDeps.ancestors!('0'.repeat(40), 20)).toThrow(/git rev-list failed/);
  });

  test('CLI end-to-end: gstack-pregate --stage tests --from-run accepts green push run and fails closed on mismatched tree', () => {
    const repo = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        run_profiles: {
          'ci/free': { workflow: 'free-tests.yml', events: ['pull_request'], jobs: ['unit'], artifact: 'tested-tree', os: LOCAL_OS },
        },
      },
    });
    repos.push(repo);
    repo.git('remote', 'set-url', 'origin', 'https://github.com/fx/fx.git');
    const before = repo.git('rev-parse', 'HEAD');
    const beforeTree = repo.git('rev-parse', 'HEAD^{tree}');
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' }, 'touch util');
    const head = repo.git('rev-parse', 'HEAD');
    const tree = repo.git('rev-parse', 'HEAD^{tree}');
    const nowIso = new Date().toISOString();

    const fakeBin = path.join(repo.root, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const worldFile = path.join(repo.root, 'world.json');
    fs.writeFileSync(path.join(fakeBin, 'gh'), `#!/usr/bin/env bash\n${fakeGhScript(worldFile)}\n`, { mode: 0o755 });
    const env = { PATH: `${fakeBin}:${process.env.PATH ?? ''}` };

    const writeWorld = (w: FakeWorld) => fs.writeFileSync(worldFile, JSON.stringify(w));
    const greenPushWorld: FakeWorld = {
      runs: [{
        id: 701,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'success',
        event: 'push',
        head_sha: head,
        path: '.github/workflows/free-tests.yml',
        created_at: nowIso,
        updated_at: nowIso,
        repository: { full_name: 'fx/fx' },
        head_repository: { full_name: 'fx/fx' },
      }],
      jobs: { 701: [{ name: 'unit', conclusion: 'success', completed_at: nowIso }] },
      trees: {
        701: {
          run_id: 701,
          run_attempt: 1,
          event: 'push',
          sha: head,
          head_sha: head,
          tree,
          os: [LOCAL_OS],
          files: ['test/util.test.js'],
          tests: 4,
        },
      },
    };
    writeWorld(greenPushWorld);
    const ok = runBin(repo, 'gstack-pregate', ['--base', 'main', '--stage', 'tests', '--from-run', '701', '--allow-repo-commands'], env);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.err).not.toContain('event_mismatch');
    const okReport = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8'));
    expect(okReport.checks.find((c: any) => c.id === 'lanes')?.from_run?.files).toContain('test/util.test.js');

    // Now point run 702 at the older commit's tree: CLI must refuse reuse with tree_mismatch.
    const staleTreeWorld: FakeWorld = {
      runs: [{
        id: 702,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'success',
        event: 'push',
        head_sha: before,
        path: '.github/workflows/free-tests.yml',
        created_at: nowIso,
        updated_at: nowIso,
        repository: { full_name: 'fx/fx' },
        head_repository: { full_name: 'fx/fx' },
      }],
      jobs: { 702: [{ name: 'unit', conclusion: 'success', completed_at: nowIso }] },
      trees: {
        702: {
          run_id: 702,
          run_attempt: 1,
          event: 'push',
          sha: before,
          head_sha: before,
          tree: beforeTree,
          os: [LOCAL_OS],
          files: ['test/util.test.js'],
          tests: 4,
        },
      },
    };
    writeWorld(staleTreeWorld);
    const refused = runBin(repo, 'gstack-pregate', ['--base', 'main', '--stage', 'tests', '--from-run', '702', '--allow-repo-commands', '--no-ci-carry'], env);
    expect(refused.err).toContain('REUSE: refused reason=tree_mismatch');
    const refusedReport = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8'));
    expect(refusedReport.checks.find((c: any) => c.id === 'lanes')?.from_run).toBeUndefined();
  });
});
});
