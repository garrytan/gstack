/**
 * Behavioral acceptance tests for gstack-pregate CLI:
 *   1. Identical-tree GitHub Actions workflow run reuse without rejecting on
 *      event_name mismatch (workflow_dispatch, push, shadow runs), while
 *      failing closed on tree mismatch, failed/skipped/missing required jobs,
 *      incomplete runs, wrong workflow, or wrong/fork repository.
 *   2. Narrow PREGATE_SECRETS synthetic test-canary allowlist strictly under
 *      test/**, while failing closed on real credentials anywhere (including
 *      test/**) and on synthetic canary tokens outside test/** (lib/**, bin/**).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { BASE_PREGATE, cleanup, cloneFixture, commit, fixtureTemplate, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const LOCAL_OS = process.platform === 'darwin' ? 'macOS' : 'Linux';
const WINDOWS_LANE = 'windows.yml/windows-shard';
const REPO_SLUG = 'fx/fx';

// Assemble fixture token strings at runtime so this test file itself stays clean under secrets scanning.
const canary = (digits: string): string => ['synth', 'private', 'canary', digits].join('_');
const SAMPLE_AWS = ['AKIA', 'ZQ3XN7P2LM4RT8WV'].join('');
const SAMPLE_PAT = ['ghp', 'Zq8Lm2Xv7Nc4Rt9Wy1Kp6Hd3Fs5Gb0Jx8Ue2'].join('_');
const SAMPLE_PREFIXED = ['sk-live-', 'Qx9vL2mZ', 'p8Rt4Kw7', 'Yn3Bh2Jd'].join('');
const SAMPLE_ENTROPIC = ['q8Zt3vRm', '7Lk2Xn9P', 'w4Cs6Hd1', 'Yf5Gb0Je'].join('');

const repos: FixtureRepo[] = [];
const secretsTemplate = fixtureTemplate({ pregate: BASE_PREGATE, prefix: 'gstack-pregate-canary-' });

afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
});

afterAll(() => {
  secretsTemplate.dispose();
});

interface FakeJobSpec {
  name: string;
  conclusion: string | null;
}

interface FakeRunSpec {
  id: number;
  workflow: string;
  event: string;
  headSha: string;
  headTree: string;
  artifactName: string;
  files: string[];
  jobs: FakeJobSpec[];
  os?: string[];
  status?: string;
  conclusion?: string | null;
  headBranch?: string;
  repo?: string;
  headRepo?: string;
  artifactTree?: string;
  artifactEvent?: string;
  runAttempt?: number;
  tests?: number;
}

interface PregateJsonCheck {
  id: string;
  status: string;
  code?: string;
  detail?: string;
  lines?: string[];
  from_run?: { receipt: string; files: string[] };
}

interface PregateJsonOutput {
  ok?: boolean;
  tree?: string;
  head?: string;
  checks: PregateJsonCheck[];
  requires_remote?: Array<{ lane: string; receipt: string | null }>;
}

function writeGhShim(repo: FixtureRepo, runs: FakeRunSpec[]): Record<string, string> {
  const recent = new Date(Date.now() - 600_000).toISOString();
  const records = Object.fromEntries(
    runs.map(r => {
      const attempt = r.runAttempt ?? 1;
      const status = r.status ?? 'completed';
      const conclusion = r.conclusion === undefined ? 'success' : r.conclusion;
      return [
        String(r.id),
        {
          run: {
            id: r.id,
            run_attempt: attempt,
            status,
            conclusion,
            event: r.event,
            head_sha: r.headSha,
            head_branch: r.headBranch ?? 'feature',
            head_commit: { tree_id: r.headTree },
            path: `.github/workflows/${r.workflow}`,
            created_at: recent,
            run_started_at: recent,
            updated_at: recent,
            repository: { full_name: r.repo ?? REPO_SLUG },
            head_repository: { full_name: r.headRepo ?? REPO_SLUG },
          },
          jobs: r.jobs.map((j, idx) => ({
            id: 9000 + r.id * 10 + idx,
            name: j.name,
            conclusion: j.conclusion,
            started_at: recent,
            completed_at: recent,
          })),
          artifact: r.artifactName,
          tree: {
            run_id: r.id,
            run_attempt: attempt,
            event: r.artifactEvent ?? r.event,
            sha: r.headSha,
            head_sha: r.headSha,
            tree: r.artifactTree ?? r.headTree,
            os: r.os ?? [LOCAL_OS],
            files: r.files,
            tests: r.tests ?? r.files.length * 4,
          },
        },
      ];
    }),
  );

  const dir = path.join(repo.root, 'gh-shim');
  fs.mkdirSync(dir, { recursive: true });
  const dataPath = path.join(dir, 'data.json');
  fs.writeFileSync(dataPath, JSON.stringify({ runs: records }));
  const ghPath = path.join(dir, 'gh');
  fs.writeFileSync(
    ghPath,
    [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      `const data = JSON.parse(fs.readFileSync(${JSON.stringify(dataPath)}, "utf8"));`,
      'const argv = process.argv.slice(2);',
      'const emitLines = items => { for (const item of items) console.log(JSON.stringify(item)); process.exit(0); };',
      'if (argv[0] === "run" && argv[1] === "download") {',
      '  const rec = data.runs[argv[2]];',
      '  const dirIdx = argv.indexOf("--dir");',
      '  if (!rec || dirIdx < 0 || !argv[dirIdx + 1]) { console.error("artifact download failed"); process.exit(1); }',
      '  fs.writeFileSync(path.join(argv[dirIdx + 1], "tree.json"), JSON.stringify(rec.tree));',
      '  process.exit(0);',
      '}',
      `const apiPath = argv.find(x => x.startsWith("repos/${REPO_SLUG}/actions/")) || "";`,
      String.raw`const wfMatch = /\/workflows\/([^/?]+)\/runs(?:\?(.*))?$/.exec(apiPath);`,
      'if (wfMatch) {',
      '  const wf = decodeURIComponent(wfMatch[1]);',
      '  const qs = new URLSearchParams(wfMatch[2] || "");',
      '  const wantSha = qs.get("head_sha");',
      '  const page = Number(qs.get("page") || "1");',
      '  if (page > 1) emitLines([]);',
      '  const matched = Object.values(data.runs)',
      '    .map(r => r.run)',
      '    .filter(r => r.path === ".github/workflows/" + wf && (!wantSha || r.head_sha === wantSha));',
      '  emitLines(matched);',
      '}',
      String.raw`const runMatch = /^repos\/fx\/fx\/actions\/runs\/(\d+)$/.exec(apiPath);`,
      'if (runMatch) {',
      '  const rec = data.runs[runMatch[1]];',
      '  if (!rec) { console.error("HTTP 404: run not found"); process.exit(1); }',
      '  console.log(JSON.stringify(rec.run));',
      '  process.exit(0);',
      '}',
      String.raw`const jobsMatch = /\/runs\/(\d+)\/attempts\/\d+\/jobs\?/.exec(apiPath);`,
      'if (jobsMatch) {',
      '  const rec = data.runs[jobsMatch[1]];',
      '  if (!rec) { console.error("HTTP 404: jobs not found"); process.exit(1); }',
      '  emitLines(rec.jobs);',
      '}',
      String.raw`const artMatch = /\/runs\/(\d+)\/artifacts\?/.exec(apiPath);`,
      'if (artMatch) {',
      '  const rec = data.runs[artMatch[1]];',
      '  if (!rec) { console.error("HTTP 404: artifacts not found"); process.exit(1); }',
      '  emitLines([{ id: Number(artMatch[1]), name: rec.artifact, size_in_bytes: 256, expired: false }]);',
      '}',
      String.raw`if (/\/jobs\/\d+\/logs$/.test(apiPath)) { process.stdout.write(""); process.exit(0); }`,
      'console.error("gh shim unsupported: " + argv.join(" "));',
      'process.exit(1);',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return { PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` };
}

function makeGithubBackedFixture(runProfiles: Record<string, unknown>, edits: Record<string, string>): { repo: FixtureRepo; parentHead: string; parentTree: string; head: string; tree: string } {
  const repo = makeFixtureRepo({
    pregate: { ...BASE_PREGATE, run_profiles: runProfiles },
    prefix: 'gstack-pregate-reuse-',
  });
  repos.push(repo);
  const parentHead = repo.git('rev-parse', 'HEAD');
  const parentTree = repo.git('rev-parse', 'HEAD^{tree}');
  const head = commit(repo, edits, 'feature change');
  const tree = repo.git('rev-parse', 'HEAD^{tree}');
  repo.git('push', '-q', 'origin', 'feature');
  repo.git('remote', 'set-url', 'origin', `https://github.com/${REPO_SLUG}.git`);
  repo.git('config', `url.${repo.origin}.insteadOf`, `https://github.com/${REPO_SLUG}.git`);
  return { repo, parentHead, parentTree, head, tree };
}

function seedWindowsObligation(repo: FixtureRepo): void {
  const initial = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--no-ci-carry']);
  expect(initial.status).toBe(EXIT.ok);
  const preVerify = runBin(repo, 'gstack-pregate', ['verify', '--base', 'main']);
  expect(preVerify.status).toBe(EXIT.fail);
  expect(preVerify.out + preVerify.err).toContain('PREGATE_REMOTE_UNCLEARED');
}

function runSecretsCheck(files: Record<string, string>, extraEnv: Record<string, string> = {}): { status: number | null; out: string; err: string; parsed: PregateJsonOutput; check: PregateJsonCheck } {
  const repo = cloneFixture(secretsTemplate, 'gstack-pregate-canary-');
  repos.push(repo);
  commit(repo, files, 'add secrets scan fixture');
  const res = runBin(repo, 'gstack-pregate', ['--base', 'main', '--only', 'secrets', '--json'], extraEnv);
  const parsed = JSON.parse(res.out) as PregateJsonOutput;
  const check = parsed.checks.find(c => c.id === 'secrets');
  if (!check) throw new Error(`missing secrets check in pregate JSON: ${res.out}`);
  return { ...res, parsed, check };
}

describe.skipIf(process.platform === 'win32')('gstack-pregate workflow run reuse on identical tree', () => {
  test('clear --run accepts a green workflow_dispatch shadow run matching exact tree SHA when the profile declares only pull_request', () => {
    const profile = { workflow: 'windows.yml', events: ['pull_request'], jobs: ['windows-shard'], artifact: 'windows-tree', os: 'Windows' };
    const { repo, head, tree } = makeGithubBackedFixture(
      { [WINDOWS_LANE]: profile },
      { 'test/windows-paths.test.js': "const test = require('node:test');\ntest('windows paths updated', () => {});\n" },
    );
    seedWindowsObligation(repo);

    const env = writeGhShim(repo, [
      {
        id: 201,
        workflow: 'windows.yml',
        event: 'workflow_dispatch',
        headBranch: 'shadow/verify-tree',
        headSha: head,
        headTree: tree,
        artifactName: 'windows-tree',
        os: ['Windows'],
        files: ['test/windows-paths.test.js'],
        jobs: [{ name: 'windows-shard', conclusion: 'success' }],
      },
    ]);

    const cleared = runBin(repo, 'gstack-pregate', ['clear', '--remote', WINDOWS_LANE, '--run', '201'], env);
    expect([cleared.status, cleared.err]).toEqual([EXIT.ok, expect.not.stringContaining('event_mismatch')]);
    expect(cleared.out + cleared.err).not.toContain('event_mismatch');
    expect(cleared.out).toContain(`PREGATE_CLEARED: ${WINDOWS_LANE}`);

    const verified = runBin(repo, 'gstack-pregate', ['verify', '--base', 'main'], env);
    expect(verified.status).toBe(EXIT.ok);
    expect(verified.out).toContain('PREGATE_VERIFY: ok');
  }, 120_000);

  test('clear --run accepts a green push run matching exact tree SHA when the profile declares pull_request and workflow_dispatch', () => {
    const profile = { workflow: 'windows.yml', events: ['pull_request', 'workflow_dispatch'], jobs: ['windows-shard'], artifact: 'windows-tree', os: 'Windows' };
    const { repo, head, tree } = makeGithubBackedFixture(
      { [WINDOWS_LANE]: profile },
      { 'test/windows-paths.test.js': "const test = require('node:test');\ntest('windows push reuse', () => {});\n" },
    );
    seedWindowsObligation(repo);

    const env = writeGhShim(repo, [
      {
        id: 202,
        workflow: 'windows.yml',
        event: 'push',
        headBranch: 'feature',
        headSha: head,
        headTree: tree,
        artifactName: 'windows-tree',
        os: ['Windows'],
        files: ['test/windows-paths.test.js'],
        jobs: [{ name: 'windows-shard', conclusion: 'success' }],
      },
    ]);

    const cleared = runBin(repo, 'gstack-pregate', ['clear', '--remote', WINDOWS_LANE, '--run', '202'], env);
    expect([cleared.status, cleared.err]).toEqual([EXIT.ok, expect.not.stringContaining('event_mismatch')]);
    expect(cleared.out + cleared.err).not.toContain('event_mismatch');
    expect(cleared.out).toContain(`PREGATE_CLEARED: ${WINDOWS_LANE}`);

    const verified = runBin(repo, 'gstack-pregate', ['verify', '--base', 'main'], env);
    expect(verified.status).toBe(EXIT.ok);
    expect(verified.out).toContain('PREGATE_VERIFY: ok');
  }, 120_000);

  test('--stage tests --from-run accepts green workflow_dispatch and push runs matching exact tree SHA without event_mismatch', () => {
    const edits = {
      'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n',
      'lib/retry.js': 'exports.MAX_RETRIES = 3;\nexports.TIMEOUT_MS = 5000;\nexports.retry = (fn) => fn();\nexports.updated = true;\n',
    };

    const dispatchProfile = { workflow: 'free-tests.yml', events: ['pull_request'], jobs: ['unit'], artifact: 'tested-tree', os: LOCAL_OS };
    const fxDispatch = makeGithubBackedFixture({ 'ci-reuse/free-tests': dispatchProfile }, edits);
    const dispatchEnv = writeGhShim(fxDispatch.repo, [
      {
        id: 301,
        workflow: 'free-tests.yml',
        event: 'workflow_dispatch',
        headSha: fxDispatch.head,
        headTree: fxDispatch.tree,
        artifactName: 'tested-tree',
        os: [LOCAL_OS],
        files: ['test/util.test.js'],
        jobs: [{ name: 'unit', conclusion: 'success' }],
      },
    ]);
    const dispatchRes = runBin(fxDispatch.repo, 'gstack-pregate', ['--base', 'main', '--stage', 'tests', '--from-run', '301', '--allow-repo-commands', '--json'], dispatchEnv);
    expect(dispatchRes.status).toBe(EXIT.ok);
    expect(dispatchRes.out + dispatchRes.err).not.toContain('event_mismatch');
    const dispatchParsed = JSON.parse(dispatchRes.out) as PregateJsonOutput;
    const dispatchLanes = dispatchParsed.checks.find(c => c.id === 'lanes');
    expect(dispatchLanes?.status).toBe('pass');
    expect(dispatchLanes?.from_run?.files).toEqual(['test/util.test.js']);
    const dispatchRan = (dispatchLanes?.lines ?? []).find(l => l.startsWith('ran: ')) ?? '';
    expect(dispatchRan).not.toContain('test/util.test.js');
    expect(dispatchRan).toContain('test/retry.test.js');

    const pushProfile = { workflow: 'free-tests.yml', events: ['pull_request', 'workflow_dispatch'], jobs: ['unit'], artifact: 'tested-tree', os: LOCAL_OS };
    const fxPush = makeGithubBackedFixture({ 'ci-reuse/free-tests': pushProfile }, edits);
    const allSelected = ['test/nightly/retry-heavy.test.js', 'test/retry.test.js', 'test/util.test.js'];
    const pushEnv = writeGhShim(fxPush.repo, [
      {
        id: 302,
        workflow: 'free-tests.yml',
        event: 'push',
        headSha: fxPush.head,
        headTree: fxPush.tree,
        artifactName: 'tested-tree',
        os: [LOCAL_OS],
        files: allSelected,
        jobs: [{ name: 'unit', conclusion: 'success' }],
      },
    ]);
    const pushRes = runBin(fxPush.repo, 'gstack-pregate', ['--base', 'main', '--stage', 'tests', '--from-run', '302', '--allow-repo-commands', '--json'], pushEnv);
    expect(pushRes.status).toBe(EXIT.ok);
    expect(pushRes.out + pushRes.err).not.toContain('event_mismatch');
    const pushParsed = JSON.parse(pushRes.out) as PregateJsonOutput;
    const pushLanes = pushParsed.checks.find(c => c.id === 'lanes');
    expect(pushLanes?.status).toBe('pass');
    expect([...(pushLanes?.from_run?.files ?? [])].sort()).toEqual(allSelected);
    expect((pushLanes?.lines ?? []).find(l => l.startsWith('ran: '))).toBeUndefined();
  }, 180_000);

  test('automatic tests-stage CI carry reuses a green push run matching exact tree SHA even when the profile lists only pull_request', () => {
    const profile = { workflow: 'free-tests.yml', events: ['pull_request'], jobs: ['unit'], artifact: 'tested-tree', os: LOCAL_OS };
    const { repo, head, tree } = makeGithubBackedFixture(
      { 'ci-reuse/free-tests': profile },
      { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' },
    );
    const env = writeGhShim(repo, [
      {
        id: 303,
        workflow: 'free-tests.yml',
        event: 'push',
        headSha: head,
        headTree: tree,
        artifactName: 'tested-tree',
        os: [LOCAL_OS],
        files: ['test/util.test.js'],
        jobs: [{ name: 'unit', conclusion: 'success' }],
      },
    ]);

    const res = runBin(repo, 'gstack-pregate', ['--base', 'main', '--stage', 'tests', '--allow-repo-commands', '--json'], env);
    expect(res.status).toBe(EXIT.ok);
    expect(res.out + res.err).not.toContain('event_mismatch');
    const parsed = JSON.parse(res.out) as PregateJsonOutput;
    const lanes = parsed.checks.find(c => c.id === 'lanes');
    expect(lanes?.status).toBe('pass');
    expect(lanes?.from_run?.files).toEqual(['test/util.test.js']);
    expect((lanes?.lines ?? []).find(l => l.startsWith('ran: '))).toBeUndefined();
  }, 120_000);

  test('fails closed when a green run tested a different tree SHA or reports a mismatched artifact tree SHA', () => {
    const profile = { workflow: 'windows.yml', events: ['pull_request'], jobs: ['windows-shard'], artifact: 'windows-tree', os: 'Windows' };
    const { repo, parentHead, parentTree, head, tree } = makeGithubBackedFixture(
      { [WINDOWS_LANE]: profile },
      { 'test/windows-paths.test.js': "const test = require('node:test');\ntest('windows different tree', () => {});\n" },
    );
    expect(parentTree).not.toBe(tree);
    seedWindowsObligation(repo);

    const env = writeGhShim(repo, [
      {
        id: 401,
        workflow: 'windows.yml',
        event: 'workflow_dispatch',
        headSha: parentHead,
        headTree: parentTree,
        artifactName: 'windows-tree',
        os: ['Windows'],
        files: ['test/windows-paths.test.js'],
        jobs: [{ name: 'windows-shard', conclusion: 'success' }],
      },
      {
        id: 402,
        workflow: 'windows.yml',
        event: 'push',
        headSha: head,
        headTree: tree,
        artifactTree: 'f'.repeat(40),
        artifactName: 'windows-tree',
        os: ['Windows'],
        files: ['test/windows-paths.test.js'],
        jobs: [{ name: 'windows-shard', conclusion: 'success' }],
      },
    ]);

    for (const runId of ['401', '402']) {
      const cleared = runBin(repo, 'gstack-pregate', ['clear', '--remote', WINDOWS_LANE, '--run', runId], env);
      expect(cleared.status).toBe(EXIT.fail);
      expect(cleared.err).toContain('REUSE: refused');
      expect(cleared.err).not.toContain('gh shim unsupported');
      expect(cleared.err).not.toContain('api_error');
      const verified = runBin(repo, 'gstack-pregate', ['verify', '--base', 'main'], env);
      expect(verified.status).toBe(EXIT.fail);
      expect(verified.out + verified.err).toContain('PREGATE_REMOTE_UNCLEARED');
    }
  }, 120_000);

  test('fails closed on a failed run, failed required job, skipped required job, missing required job, or incomplete run', () => {
    const profile = { workflow: 'windows.yml', events: ['pull_request'], jobs: ['windows-shard'], artifact: 'windows-tree', os: 'Windows' };
    const { repo, head, tree } = makeGithubBackedFixture(
      { [WINDOWS_LANE]: profile },
      { 'test/windows-paths.test.js': "const test = require('node:test');\ntest('windows fail closed jobs', () => {});\n" },
    );
    seedWindowsObligation(repo);

    const baseRun = {
      workflow: 'windows.yml',
      event: 'workflow_dispatch',
      headSha: head,
      headTree: tree,
      artifactName: 'windows-tree',
      os: ['Windows'],
      files: ['test/windows-paths.test.js'],
    };

    const env = writeGhShim(repo, [
      { ...baseRun, id: 501, conclusion: 'failure', jobs: [{ name: 'windows-shard', conclusion: 'failure' }] },
      { ...baseRun, id: 502, conclusion: 'success', jobs: [{ name: 'windows-shard', conclusion: 'failure' }] },
      { ...baseRun, id: 503, conclusion: 'success', jobs: [{ name: 'windows-shard', conclusion: 'skipped' }] },
      { ...baseRun, id: 504, event: 'push', conclusion: 'success', jobs: [{ name: 'unrelated-job', conclusion: 'success' }] },
      { ...baseRun, id: 505, status: 'in_progress', conclusion: null, jobs: [{ name: 'windows-shard', conclusion: null }] },
    ]);

    for (const runId of ['501', '502', '503', '504', '505']) {
      const cleared = runBin(repo, 'gstack-pregate', ['clear', '--remote', WINDOWS_LANE, '--run', runId], env);
      expect(cleared.status).toBe(EXIT.fail);
      expect(cleared.err).toContain('REUSE: refused');
      expect(cleared.err).not.toContain('gh shim unsupported');
      expect(cleared.err).not.toContain('api_error');
      const verified = runBin(repo, 'gstack-pregate', ['verify', '--base', 'main'], env);
      expect(verified.status).toBe(EXIT.fail);
      expect(verified.out + verified.err).toContain('PREGATE_REMOTE_UNCLEARED');
    }
  }, 120_000);

  test('fails closed when a green run comes from the wrong workflow, another repository, or a fork head repository', () => {
    const profile = { workflow: 'windows.yml', events: ['pull_request'], jobs: ['windows-shard'], artifact: 'windows-tree', os: 'Windows' };
    const { repo, head, tree } = makeGithubBackedFixture(
      { [WINDOWS_LANE]: profile },
      { 'test/windows-paths.test.js': "const test = require('node:test');\ntest('windows wrong source', () => {});\n" },
    );
    seedWindowsObligation(repo);

    const baseRun = {
      workflow: 'windows.yml',
      event: 'workflow_dispatch',
      headSha: head,
      headTree: tree,
      artifactName: 'windows-tree',
      os: ['Windows'],
      files: ['test/windows-paths.test.js'],
      jobs: [{ name: 'windows-shard', conclusion: 'success' }],
    };

    const env = writeGhShim(repo, [
      { ...baseRun, id: 601, workflow: 'other.yml' },
      { ...baseRun, id: 602, repo: 'other-org/other-repo' },
      { ...baseRun, id: 603, headRepo: 'fork-user/fx' },
    ]);

    for (const runId of ['601', '602', '603']) {
      const cleared = runBin(repo, 'gstack-pregate', ['clear', '--remote', WINDOWS_LANE, '--run', runId], env);
      expect(cleared.status).toBe(EXIT.fail);
      expect(cleared.err).toContain('REUSE: refused');
      expect(cleared.err).not.toContain('gh shim unsupported');
      expect(cleared.err).not.toContain('api_error');
      const verified = runBin(repo, 'gstack-pregate', ['verify', '--base', 'main'], env);
      expect(verified.status).toBe(EXIT.fail);
      expect(verified.out + verified.err).toContain('PREGATE_REMOTE_UNCLEARED');
    }
  }, 120_000);

  test('--stage tests --from-run refuses runs on a different tree SHA or with a failed required job and does not record from_run', () => {
    const profile = { workflow: 'free-tests.yml', events: ['pull_request'], jobs: ['unit'], artifact: 'tested-tree', os: LOCAL_OS };
    const { repo, parentHead, parentTree, head, tree } = makeGithubBackedFixture(
      { 'ci-reuse/free-tests': profile },
      { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' },
    );
    const env = writeGhShim(repo, [
      {
        id: 701,
        workflow: 'free-tests.yml',
        event: 'workflow_dispatch',
        headSha: parentHead,
        headTree: parentTree,
        artifactName: 'tested-tree',
        os: [LOCAL_OS],
        files: ['test/util.test.js'],
        jobs: [{ name: 'unit', conclusion: 'success' }],
      },
      {
        id: 702,
        workflow: 'free-tests.yml',
        event: 'push',
        headSha: head,
        headTree: tree,
        artifactName: 'tested-tree',
        os: [LOCAL_OS],
        files: ['test/util.test.js'],
        jobs: [{ name: 'unit', conclusion: 'failure' }],
      },
    ]);

    for (const runId of ['701', '702']) {
      const res = runBin(repo, 'gstack-pregate', ['--base', 'main', '--stage', 'tests', '--from-run', runId, '--allow-repo-commands', '--json'], env);
      const parsed = JSON.parse(res.out) as PregateJsonOutput;
      const lanes = parsed.checks.find(c => c.id === 'lanes');
      const joined = (lanes?.lines ?? []).join('\n');
      expect(lanes?.from_run).toBeUndefined();
      expect(joined).toContain('REUSE: refused');
      expect(joined).not.toContain('gh shim unsupported');
      expect(joined).not.toContain('api_error');
    }
  }, 120_000);
});

describe('gstack-pregate secrets synthetic test-canary allowlist', () => {
  test('explicit synthetic test-canary markers strictly inside test/** pass PREGATE_SECRETS', () => {
    const res = runSecretsCheck({
      'test/fixtures/canary-secret.json': `{\n  "private_key": "${canary('1234')}"\n}\n`,
      'test/fixtures/canary.env': `PRIVATE_KEY=${canary('4242')}\n`,
      'test/canary-fixture.test.ts': `const fixture = {\n  private_key: "${canary('9001')}",\n  token: "${canary('0007')}",\n};\n`,
    });
    expect(res.status).toBe(EXIT.ok);
    expect(res.parsed.ok).toBe(true);
    expect(res.check.status).toBe('pass');
    expect(res.check.code).toBeUndefined();
  }, 120_000);

  test('fails closed with PREGATE_SECRETS for real credential patterns inside test/** (including mixed and same-line files)', () => {
    const cases: Array<{ label: string; files: Record<string, string>; env?: Record<string, string> }> = [
      {
        label: 'real AWS access key in test fixture',
        files: { 'test/fixtures/aws-cred.json': `{\n  "aws_key": "${SAMPLE_AWS}"\n}\n` },
      },
      {
        label: 'real GitHub PAT in test file',
        files: { 'test/github-auth.test.ts': `const cfg = {\n  token: "${SAMPLE_PAT}",\n};\n` },
      },
      {
        label: 'real high-entropy API secret in test fixture',
        files: { 'test/fixtures/live-key.json': `{\n  "api_key": "${SAMPLE_PREFIXED}",\n  "secret_token": "${SAMPLE_ENTROPIC}"\n}\n` },
      },
      {
        label: 'mixed file with synthetic canary and real PAT in test/**',
        files: { 'test/fixtures/mixed.json': `{\n  "private_key": "${canary('1234')}",\n  "token": "${SAMPLE_PAT}"\n}\n` },
      },
      {
        label: 'same-line canary paired with real secret in test/**',
        files: { 'test/fixtures/same-line.env': `PRIVATE_KEY=${canary('1234')} # api_key=${SAMPLE_PREFIXED}\n` },
      },
      {
        label: 'canary prefix with appended high-entropy material in test/**',
        files: { 'test/fixtures/prefix-smuggle.json': `{\n  "private_key": "${canary('1234')}_${SAMPLE_ENTROPIC}"\n}\n` },
      },
      {
        label: 'live configured env credential matching canary value in test/**',
        files: { 'test/fixtures/env-leak.json': `{\n  "private_key": "${canary('1234')}"\n}\n` },
        env: { FIXTURE_API_TOKEN: canary('1234') },
      },
    ];

    for (const c of cases) {
      const res = runSecretsCheck(c.files, c.env ?? {});
      expect([c.label, res.status, res.check.status, res.check.code]).toEqual([c.label, EXIT.fail, 'fail', 'PREGATE_SECRETS']);
    }
  }, 180_000);

  test('fails closed with PREGATE_SECRETS when synthetic canary markers appear outside test/** (lib/**, bin/**, and non-test look-alikes)', () => {
    const cases: Array<{ label: string; files: Record<string, string> }> = [
      {
        label: 'synthetic canary in lib/**',
        files: { 'lib/canary-config.json': `{\n  "private_key": "${canary('1234')}"\n}\n` },
      },
      {
        label: 'synthetic canary in bin/**',
        files: { 'bin/canary-tool': `#!/usr/bin/env bash\nPRIVATE_KEY=${canary('1234')}\n` },
      },
      {
        label: 'synthetic canary in nested lib/test/** path',
        files: { 'lib/test/canary.json': `{\n  "private_key": "${canary('1234')}"\n}\n` },
      },
      {
        label: 'synthetic canary in test-prod/** prefix path',
        files: { 'test-prod/canary.json': `{\n  "private_key": "${canary('1234')}"\n}\n` },
      },
    ];

    for (const c of cases) {
      const res = runSecretsCheck(c.files);
      expect([c.label, res.status, res.check.status, res.check.code]).toEqual([c.label, EXIT.fail, 'fail', 'PREGATE_SECRETS']);
    }
  }, 180_000);
});
