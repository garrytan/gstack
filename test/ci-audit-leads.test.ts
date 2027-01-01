import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StaticCheckContext } from '../lib/ci-audit/checks/ci01-premium-labels';
import { countReplaceable } from '../lib/ci-audit/checks/ci18-default-push';
import { collectRunEvidence, stepNameMatches } from '../lib/ci-audit/checks/lead-support';
import { resolveThresholds } from '../lib/ci-audit/config';
import { ciAuditMain } from '../lib/ci-audit/cli';
import { collectLeads } from '../lib/ci-audit/leads';
import { discoverWorktreeSources } from '../lib/ci-audit/sources';
import type { AuditReport, CheckId, Lead } from '../lib/ci-audit/types';
import { normalizeJob, normalizeRun, type HistoryJob, type HistoryRun } from '../lib/github-actions-history';
import { spawnSync } from '../lib/spawn-sync';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ci-audit-leads-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

function context(files: Record<string, string>): StaticCheckContext {
  const dir = repo(files);
  const sources = discoverWorktreeSources(dir);
  return {
    repoRoot: dir,
    workflows: sources.workflows,
    scriptFiles: sources.scriptFiles,
    repoVisibility: 'public',
    thresholds: resolveThresholds(null),
    todayIsoDate: '2026-12-31',
  };
}

const only = (leads: Lead[], id: CheckId) => leads.filter((l) => l.id === id);
const workflow = (text: string) => ({ '.github/workflows/ci.yml': text });
const find = (id: CheckId, text: string, more: Record<string, string> = {}) => only(collectLeads(context({ ...workflow(text), ...more })), id);

const T0 = Date.parse('2026-12-20T10:00:00Z');
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

interface SampleRun {
  event?: string;
  branch?: string;
  at: number;
  seconds: number;
  attempt?: number;
  jobs?: Array<{ name: string; seconds: number; labels?: string[]; steps?: Array<[string, number]> }>;
}

/** Turn a short description of runs into what the GitHub API returns. */
function sampled(ctx: StaticCheckContext, runs: SampleRun[], file = '.github/workflows/ci.yml') {
  const list: HistoryRun[] = [];
  const jobsByRunAttempt = new Map<string, HistoryJob[]>();
  runs.forEach((r, i) => {
    const id = 1000 + i;
    list.push(normalizeRun({
      id, name: 'CI', path: file, event: r.event ?? 'pull_request', head_branch: r.branch ?? 'feature', head_sha: `sha${i}`, workflow_id: 1,
      status: 'completed', conclusion: 'success', run_attempt: r.attempt ?? 1, created_at: iso(r.at), run_started_at: iso(r.at), updated_at: iso(r.at + r.seconds),
    }, file));
    jobsByRunAttempt.set(`${id}:1`, (r.jobs ?? []).map((j, n) => {
      let clock = r.at;
      return normalizeJob({
        id: id * 10 + n, name: j.name, status: 'completed', conclusion: 'success', labels: j.labels ?? ['ubuntu-latest'],
        created_at: iso(r.at), started_at: iso(r.at), completed_at: iso(r.at + j.seconds),
        steps: (j.steps ?? []).map(([name, s], k) => {
          const step = { number: k + 1, name, status: 'completed', conclusion: 'success', started_at: iso(clock), completed_at: iso(clock + s) };
          clock += s;
          return step;
        }),
      }, id, 1, file);
    }));
  });
  return collectRunEvidence({ workflows: ctx.workflows, runs: list, jobsByRunAttempt });
}

const repeat = (n: number, make: (i: number) => SampleRun): SampleRun[] => Array.from({ length: n }, (_, i) => make(i));

describe('CI-15: a throwaway database that still waits for the disk', () => {
  const service = (image: string, extra = '') => `on: pull_request
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      db:
        image: ${image}
${extra}    steps:
      - name: Run tests
        run: npm test
`;

  test('finds Postgres and MySQL services, from a registry or a matrix too', () => {
    expect(find('CI-15', service('postgres:17'))[0]?.title).toContain('Postgres');
    expect(find('CI-15', service('ghcr.io/acme/pgvector:pg17'))).toHaveLength(1);
    expect(find('CI-15', service('mariadb:11'))[0]?.recommendation).toContain('innodb_flush_log_at_trx_commit');
    expect(find('CI-15', service('${{ matrix.db }}').replace('    services:', "    strategy:\n      matrix:\n        db: ['postgres:16', 'postgres:17']\n    services:"))).toHaveLength(1);
  });

  test('finds a database a called script starts, and stays quiet when that script turns the sync off', () => {
    const wf = 'on: push\njobs:\n  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash scripts/db.sh\n';
    expect(find('CI-15', wf, { 'scripts/db.sh': 'docker run -d -p 5432:5432 postgres:17\n' })).toHaveLength(1);
    expect(find('CI-15', wf, { 'scripts/db.sh': 'docker run -d postgres:17 -c fsync=off -c synchronous_commit=off\n' })).toHaveLength(0);
  });

  test('leaves alone: other services, a database already set up for speed, and jobs that test durability or speed', () => {
    expect(find('CI-15', service('redis:8'))).toHaveLength(0);
    expect(find('CI-15', service('postgres:17', '        command: postgres -c fsync=off\n'))).toHaveLength(0);
    expect(find('CI-15', service('postgres:17', '        options: --tmpfs /var/lib/postgresql/data\n'))).toHaveLength(0);
    for (const name of ['crash-recovery', 'db-benchmark', 'durability', 'perf']) {
      expect(find('CI-15', service('postgres:17').replace('  test:', `  ${name}:`))).toHaveLength(0);
    }
  });

  test('is one lead per repository, names the jobs to leave out, and puts workflows people wait for first', () => {
    const leads = only(collectLeads(context({
      '.github/workflows/a-nightly.yml': service('postgres:17').replace('on: pull_request', 'on:\n  schedule:\n    - cron: "0 1 * * *"'),
      '.github/workflows/b-pr.yml': `${service('postgres:17')}  crash-safety:\n    runs-on: ubuntu-latest\n    services: { db: { image: 'postgres:17' } }\n    steps: [{ run: ./crash.sh }]\n`,
    })), 'CI-15');
    expect(leads).toHaveLength(1);
    expect(leads[0]!.file).toBe('.github/workflows/b-pr.yml');
    expect(leads[0]!.where).toHaveLength(2);
    expect(leads[0]!.evidence).toContain('crash-safety');
  });

  test('run times decide whether it is worth a try', () => {
    const ctx = context(workflow(service('postgres:17')));
    const runs = (s: number) => sampled(ctx, repeat(5, (i) => ({ at: i * 4000, seconds: s + 10, jobs: [{ name: 'test', seconds: s + 10, steps: [['Set up job', 10], ['Run tests', s]] }] })));
    expect(only(collectLeads(ctx), 'CI-15')[0]).toMatchObject({ status: 'candidate', severity: 'low' });
    expect(only(collectLeads(ctx, runs(400)), 'CI-15')[0]).toMatchObject({ status: 'open', measured: { value: 400, samples: 5, worth_trying: true } });
    expect(only(collectLeads(ctx, runs(12)), 'CI-15')[0]).toMatchObject({ status: 'candidate', measured: { value: 12, worth_trying: false } });
  });
});

describe('CI-16: pull requests that build an image from nothing', () => {
  const build = (step: string, on = 'on: pull_request') => `${on}\njobs:\n  image:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n${step}`;

  test('finds docker build, the build action and a script without a layer cache', () => {
    expect(find('CI-16', build('      - name: Build\n        run: docker build -t app .\n'))[0]?.where[0]?.step).toBe('Build');
    expect(find('CI-16', build('      - uses: docker/build-push-action@v6\n        with: { context: . }\n'))).toHaveLength(1);
    expect(find('CI-16', build('      - run: ./scripts/image.sh\n'), { 'scripts/image.sh': 'set -e\ndocker buildx build -t app .\n' })).toHaveLength(1);
  });

  test('leaves alone: builds with earlier layers, builds fresh on purpose, and builds pull requests never run', () => {
    expect(find('CI-16', build('      - run: docker build --cache-from type=gha -t app .\n'))).toHaveLength(0);
    expect(find('CI-16', build('      - uses: docker/build-push-action@v6\n        with: { context: ., cache-from: type=gha }\n'))).toHaveLength(0);
    expect(find('CI-16', build('      - run: docker build --no-cache -t app .\n'))).toHaveLength(0);
    expect(find('CI-16', build('      - run: docker build -t app .\n', 'on: { push: { branches: [main] } }'))).toHaveLength(0);
    expect(find('CI-16', build("      - if: github.event_name == 'push'\n        run: docker build -t app .\n", 'on: [push, pull_request]'))).toHaveLength(0);
    expect(find('CI-16', build('      - run: docker build -t app .\n').replace('ubuntu-latest', 'depot-ubuntu-24.04'))).toHaveLength(0);
    expect(find('CI-16', build('      - run: echo "docker build -t app ."\n'))).toHaveLength(0);
  });

  test('leaves alone a workflow that only starts when the image itself changes', () => {
    expect(find('CI-16', build('      - run: docker build -t base .\n', 'on:\n  pull_request:\n    paths: [docker/base/Dockerfile]'))).toHaveLength(0);
    expect(find('CI-16', build('      - run: docker build -t app .\n', "on:\n  pull_request:\n    paths: ['src/**']"))).toHaveLength(1);
  });
});

describe('CI-17: a slow install next to its own cache', () => {
  const text = (cachePath: string) => `on: pull_request
jobs:
  web:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/cache@v4
        with: { path: ${cachePath}, key: k-1 }
      - name: Install browser
        run: bunx playwright install --with-deps chromium
`;
  const runs = (ctx: StaticCheckContext, seconds: number[]) => sampled(ctx, seconds.map((s, i) => ({
    at: i * 1000, seconds: s + 5,
    jobs: [{ name: 'web', seconds: s + 5, labels: [s > 20 ? 'image-b' : 'image-a'], steps: [['Install browser', s]] }],
  })));

  test('finds an install that is fast in some jobs and slow in others, and says where', () => {
    const ctx = context(workflow(text('~/.cache/ms-playwright')));
    const [lead] = only(collectLeads(ctx, runs(ctx, [50, 1, 1, 48, 53, 1, 1, 2, 49, 1, 1])), 'CI-17');
    expect(lead).toMatchObject({ status: 'open', measured: { samples: 11, worth_trying: true } });
    expect(lead!.evidence).toContain('4 on image-b');
  });

  test('leaves alone: one slow job, too few jobs, no run times, and a cache for something else', () => {
    const ctx = context(workflow(text('~/.cache/ms-playwright')));
    expect(only(collectLeads(ctx, runs(ctx, [50, 1, 1, 1, 1, 1, 1, 1, 1, 1])), 'CI-17')).toHaveLength(0);
    expect(only(collectLeads(ctx, runs(ctx, [50, 1, 50, 1])), 'CI-17')).toHaveLength(0);
    expect(only(collectLeads(ctx), 'CI-17')).toHaveLength(0);
    const other = context(workflow(text('~/.npm')));
    expect(only(collectLeads(other, runs(other, [50, 1, 1, 48, 53, 1, 1, 2, 49, 1, 1])), 'CI-17')).toHaveLength(0);
  });
});

describe('CI-18: pushes to the default branch that were already replaced', () => {
  const text = (top: string, step = 'npm test') => `on: { push: { branches: [main] } }\n${top}jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{ run: '${step}' }]\n`;
  const burst = (gap: number, n = 12): SampleRun[] => repeat(n, (i) => ({ event: 'push', branch: 'main', at: i * gap, seconds: 1200, jobs: [{ name: 'test', seconds: 1200 }] }));
  const leadsFor = (wf: string, runs: SampleRun[]) => {
    const ctx = context(workflow(wf));
    return only(collectLeads(ctx, sampled(ctx, runs)), 'CI-18');
  };

  test('finds a busy branch without a group, and one whose group is unique per run', () => {
    expect(leadsFor(text(''), burst(120))[0]).toMatchObject({ status: 'open', measured: { unit: 'runner_min_in_window', worth_trying: true } });
    expect(leadsFor(text('concurrency: { group: "ci-${{ github.sha }}" }\n'), burst(120))[0]?.evidence).toContain('ask who needs a result for every commit');
  });

  test('leaves alone: a shared group, a quiet branch, a workflow that publishes, and no run times', () => {
    expect(leadsFor(text('concurrency: { group: "ci-${{ github.ref }}" }\n'), burst(120))).toHaveLength(0);
    expect(leadsFor(text(''), burst(4000))).toHaveLength(0);
    expect(leadsFor(text('', 'npm publish'), burst(120))).toHaveLength(0);
    expect(find('CI-18', text(''))).toHaveLength(0);
  });

  test('replays one working run and one waiting run, as GitHub does it', () => {
    const at = (...starts: number[]) => starts.map((s, i) => ({ id: i, createdMs: s, durationMs: 10 }));
    expect(countReplaceable(at(0, 20, 40))).toEqual([]);
    expect(countReplaceable(at(0, 1))).toEqual([]);
    expect(countReplaceable(at(0, 1, 2, 3))).toEqual([1, 2]);
    expect(countReplaceable(at(0, 1, 11, 12))).toEqual([2]);
  });
});

describe('CI-19: events that only find out on the runner that nothing applies', () => {
  const text = (job: string, on = 'on: { issue_comment: { types: [created] } }') => `${on}\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n${job}`;
  const late = `    steps:
      - name: Look at the comment
        env: { BODY: "\${{ github.event.comment.body }}" }
        run: |
          [[ "$BODY" == /deploy* ]] || exit 0
      - run: ./deploy.sh
`;

  test('finds a comment job that decides in its first step', () => {
    expect(find('CI-19', text(late))[0]?.where[0]?.step).toBe('Look at the comment');
  });

  test('leaves alone: a job that filters in its if, one that answers every comment, and other events', () => {
    expect(find('CI-19', text(`    if: startsWith(github.event.comment.body, '/deploy')\n${late}`))).toHaveLength(0);
    expect(find('CI-19', text('    steps:\n      - run: echo "${{ github.event.comment.body }}" >> log\n'))).toHaveLength(0);
    expect(find('CI-19', text(late, 'on: pull_request'))).toHaveLength(0);
  });

  test('counts every run of the window, billed by the minute', () => {
    const ctx = context(workflow(text(late)));
    const runs = (n: number) => sampled(ctx, repeat(n, (i) => ({ event: 'issue_comment', branch: 'main', at: i * 100, seconds: 9, jobs: [{ name: 'deploy', seconds: 9 }] })));
    expect(only(collectLeads(ctx, runs(40)), 'CI-19')[0]?.measured).toMatchObject({ value: 40, worth_trying: true });
    expect(only(collectLeads(ctx, runs(5)), 'CI-19')[0]?.measured?.worth_trying).toBe(false);
  });
});

describe('CI-20: a cache only pull requests save', () => {
  const cached = (on: string, key: string, action = 'actions/cache@v4') => `on: ${on}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${action}\n        with:\n          path: .cache\n          key: ${key}\n      - run: make\n`;
  const KEY = "compiler-${{ hashFiles('**/*.c') }}";

  test('finds a key no default-branch workflow saves', () => {
    expect(find('CI-20', cached('pull_request', KEY))).toHaveLength(1);
  });

  test('leaves alone: a key the default branch saves too, one meant for a single pull request, and a restore', () => {
    expect(find('CI-20', cached('[push, pull_request]', KEY))).toHaveLength(0);
    expect(only(collectLeads(context({
      '.github/workflows/pr.yml': cached('pull_request', KEY),
      '.github/workflows/nightly.yml': cached('{ schedule: [{ cron: "0 1 * * *" }] }', KEY),
    })), 'CI-20')).toHaveLength(0);
    expect(find('CI-20', cached('pull_request', 'compiler-${{ github.head_ref }}'))).toHaveLength(0);
    expect(find('CI-20', cached('pull_request', KEY, 'actions/cache/restore@v4'))).toHaveLength(0);
  });

  test('compares the first run of a pull request with its later ones', () => {
    const ctx = context(workflow(cached('pull_request', KEY)));
    const runs = (cold: number, warm: number) => sampled(ctx, Array.from({ length: 6 }, (_, b) => [cold, warm].map((s, k) => ({
      branch: `b${b}`, at: b * 1000 + k * 300, seconds: s, jobs: [{ name: 'build', seconds: s }],
    }))).flat());
    expect(only(collectLeads(ctx, runs(200, 60)), 'CI-20')[0]?.measured).toMatchObject({ value: 140, worth_trying: true });
    expect(only(collectLeads(ctx, runs(60, 60)), 'CI-20')[0]?.measured?.worth_trying).toBe(false);
  });
});

describe('speed leads in the report', () => {
  const FILES = workflow('on: pull_request\npermissions: { contents: read }\nconcurrency: { group: "${{ github.ref }}", cancel-in-progress: true }\njobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    services: { db: { image: "postgres:17" } }\n    steps: [{ run: make test }]\n');
  const main = async (args: string[]) => {
    let out = '';
    const code = await ciAuditMain(args, { stdout: (s) => { out += s; }, stderr: () => {} });
    return { code, out };
  };

  test('a lead never changes the exit code, the status or the counts', async () => {
    const dir = repo(FILES);
    const { code, out } = await main(['static', '--root', dir, '--json', '--fail-on', 'low']);
    const report = JSON.parse(out) as AuditReport;
    expect(report.leads.map((l) => l.id)).toEqual(['CI-15']);
    expect(report.findings.some((f) => f.id === 'CI-15')).toBe(false);
    expect([code, report.status]).toEqual([0, 'pass']);
    expect((await main(['static', '--root', dir])).out).toContain('## Speed Leads');
  });

  test('a waived lead stays away, and comes back when the waiver runs out', async () => {
    const waiver = (until: string) => JSON.stringify({ schema_version: 1, waivers: [{ fingerprint: 'CI-15:.github/workflows:throwaway-database', reason: 'reads disk timing', expires: until }] });
    const idsWith = async (until: string) => (JSON.parse((await main(['static', '--root', repo({ ...FILES, '.gstack/ci-audit.json': waiver(until) }), '--json'])).out) as AuditReport).leads.map((l) => l.id);
    expect(await idsWith('2999-01-01')).toEqual([]);
    expect(await idsWith('2020-01-01')).toEqual(['CI-15']);
  });

  test('diff shows only leads the change brings in, without failing', async () => {
    const dir = repo({ 'README.md': 'x\n' });
    const git = (...args: string[]) => expect(spawnSync('git', ['-C', dir, '-c', 'user.email=ci@example.com', '-c', 'user.name=ci', ...args], { encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-qm', 'base');
    fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.github/workflows/ci.yml'), Object.values(FILES)[0]!);
    const added = await main(['diff', '--root', dir, '--base', 'main', '--json']);
    expect([added.code, (JSON.parse(added.out) as AuditReport).leads.length]).toEqual([0, 1]);
    git('add', '-A');
    git('commit', '-qm', 'workflow');
    expect((JSON.parse((await main(['diff', '--root', dir, '--base', 'main', '--json'])).out) as AuditReport).leads).toEqual([]);
  });
});

test('step names with expressions match what GitHub shows', () => {
  expect(stepNameMatches('Install Chromium (shard 3)', 'Install Chromium (shard ${{ matrix.shard }})')).toBe(true);
  expect(stepNameMatches('Install Firefox', 'Install Chromium')).toBe(false);
  expect(stepNameMatches('Anything', '${{ matrix.name }}')).toBe(false);
});
