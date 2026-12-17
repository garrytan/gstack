import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { parseWorkflowYaml } from '../lib/ci-audit/yaml';
import { CiAuditError } from '../lib/ci-audit/types';
import type { HistoryTransport, TransportResponse } from '../lib/github-actions-history';
import {
  analyzeEvidence,
  classifyWorkflowHarm,
  compareCandidates,
  detectWorkflowBackstops,
  enforceSafetyLocks,
} from '../lib/complexity-killer/analyze';
import {
  ComplexityKillerError,
  deriveReadOnlySlug,
  translateCiAuditError,
  type Candidate,
  type CliIo,
} from '../lib/complexity-killer/collect';
import {
  applyFailClosedRedaction,
  complexityKillerMain,
  parseArgs,
  sanitizeReportForPublic,
} from '../lib/complexity-killer/render';

const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function initGitRepo(root: string, opts: { commitDate?: string; origin?: string; commitMessage?: string } = {}): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Bot',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Bot',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    ...(opts.commitDate ? { GIT_AUTHOR_DATE: opts.commitDate, GIT_COMMITTER_DATE: opts.commitDate } : {}),
  };
  const run = (args: string[]) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 10_000, env });
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  };
  run(['init', '-b', 'main']);
  if (opts.origin) run(['remote', 'add', 'origin', opts.origin]);
  run(['add', '-A']);
  run(['commit', '-m', opts.commitMessage ?? 'initial commit']);
}

function makeIo(cwd: string, extra: Partial<CliIo> = {}): { io: CliIo; out: () => string; err: () => string } {
  let stdoutBuf = '';
  let stderrBuf = '';
  const io: CliIo = {
    stdout: (s) => { stdoutBuf += s; },
    stderr: (s) => { stderrBuf += s; },
    cwd: () => cwd,
    ...extra,
  };
  return { io, out: () => stdoutBuf, err: () => stderrBuf };
}

function makeCandidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    id: 'test:1',
    title: 'Sample candidate',
    surface: 'ci_workflow',
    bucket: 'safe_to_simplify',
    evidence_kind: 'measured',
    cost: {
      provenance: 'measured',
      estimated_usd: 1.5,
      billing_basis: 'paid_runner',
      machine_minutes: 10,
      human_delay_minutes: null,
      always_on_tokens: null,
      churn_commits: 2,
      summary: '$1.50; 10 min',
    },
    harm: {
      tier: 'tier2_reversible',
      failure_class: 'flow_efficiency',
      catch_signal: 'flake_same_sha',
      backstops: ['.github/workflows/main.yml (triggers: pull_request; identical check commands)'],
      summary: 'Duplicate check',
    },
    action: {
      disposition: 'remove',
      target: '.github/workflows/dup.yml',
      recipe: 'Remove duplicate workflow.',
    },
    reversal: {
      focused_check: 'bun test',
      check_provenance: 'suggested_check',
      pre_commit_rollback: 'git restore --source=abc1234 -- .github/workflows/dup.yml',
      post_commit_rollback: 'Commit the change alone, then run git revert COMMIT_SHA',
    },
    ...overrides,
  };
}

afterAll(() => {
  for (const dir of TEMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('fail-closed harm classification & allowlist safety locks', () => {
  test('misleadingly named lint job running gitleaks classifies as tier1_irreversible and locks keep_protected', () => {
    const wf = parseWorkflowYaml('.github/workflows/lint.yml', [
      'name: Lint',
      'on: [pull_request]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: gitleaks/gitleaks-action@v2',
    ].join('\n'));
    const cls = classifyWorkflowHarm(wf);
    expect(cls.tier).toBe('tier1_irreversible');
    expect(cls.failureClass).toBe('secret_pii_leak');

    const locked = enforceSafetyLocks(makeCandidate({
      harm: { tier: cls.tier, failure_class: cls.failureClass, catch_signal: 'unknown', backstops: [], summary: 'gitleaks' },
      action: { disposition: 'remove', target: '.github/workflows/lint.yml', recipe: 'Attempt remove' },
    }));
    expect(locked.bucket).toBe('protected');
    expect(locked.action.disposition).toBe('keep_protected');
  });

  test('tier1 guard WITH overlapping backstop still locks keep_protected with advisory note', () => {
    const locked = enforceSafetyLocks(makeCandidate({
      harm: {
        tier: 'tier1_irreversible',
        failure_class: 'data_durability',
        catch_signal: 'unknown',
        backstops: ['.github/workflows/backup-alt.yml'],
        summary: 'Nightly backup restore check',
      },
      action: { disposition: 'remove', target: '.github/workflows/backup.yml', recipe: 'Attempt remove' },
    }));
    expect(locked.bucket).toBe('protected');
    expect(locked.action.disposition).toBe('keep_protected');
    expect(locked.action.lock_reason).toContain('manual human verification only');
  });

  test('reusable workflow call without Tier-1 keywords fails closed to unknown (never tier2)', () => {
    const wf = parseWorkflowYaml('.github/workflows/reusable.yml', [
      'name: Reusable Check',
      'on: [pull_request]',
      'jobs:',
      '  call-shared:',
      '    uses: org/shared/.github/workflows/opaque.yml@main',
    ].join('\n'));
    const cls = classifyWorkflowHarm(wf);
    expect(cls.tier).toBe('unknown');

    const locked = enforceSafetyLocks(makeCandidate({
      harm: { tier: 'unknown', failure_class: 'unproven_or_unknown', catch_signal: 'unknown', backstops: ['other.yml'], summary: 'opaque' },
      evidence_kind: 'measured',
      action: { disposition: 'remove', target: '.github/workflows/reusable.yml', recipe: 'Attempt remove' },
    }));
    expect(locked.bucket).toBe('needs_evidence');
    expect(locked.action.disposition).toBe('keep_unknown');
  });

  test('tier2 candidate with unknown evidence or zero backstops locks keep_unknown', () => {
    const noBackstop = enforceSafetyLocks(makeCandidate({
      evidence_kind: 'measured',
      harm: { tier: 'tier2_reversible', failure_class: 'flow_efficiency', catch_signal: 'flake_same_sha', backstops: [], summary: 'no backstop' },
    }));
    expect(noBackstop.bucket).toBe('needs_evidence');
    expect(noBackstop.action.disposition).toBe('keep_unknown');

    const unmeasured = enforceSafetyLocks(makeCandidate({
      evidence_kind: 'unknown',
    }));
    expect(unmeasured.bucket).toBe('needs_evidence');
    expect(unmeasured.action.disposition).toBe('keep_unknown');
  });

  test('verified duplicate pure-lint workflow backstop detection and allowlist pass', () => {
    const mainWf = parseWorkflowYaml('.github/workflows/ci.yml', [
      'name: CI',
      'on: [pull_request]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: bun run typecheck',
    ].join('\n'));
    const dupWf = parseWorkflowYaml('.github/workflows/dup-lint.yml', [
      'name: Dup Lint',
      'on:',
      '  pull_request:',
      '    paths: ["src/**"]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: bun run typecheck',
    ].join('\n'));
    const backstops = detectWorkflowBackstops(dupWf, [mainWf, dupWf]);
    expect(backstops.length).toBe(1);
    expect(backstops[0]).toContain('.github/workflows/ci.yml');
    // Narrower path filter cannot backstop unrestricted workflow
    expect(detectWorkflowBackstops(mainWf, [mainWf, dupWf])).toEqual([]);

    const allowed = enforceSafetyLocks(makeCandidate({ evidence_kind: 'structural_zero_harm' }));
    expect(allowed.bucket).toBe('safe_to_simplify');
    expect(allowed.action.disposition).toBe('remove');
  });
});

describe('unit-separated lexicographic ranking', () => {
  test('ranks by provenance then USD then machine min then human min then tokens without mixing sums', () => {
    const highTokens = makeCandidate({
      id: 'tokens',
      cost: { provenance: 'measured', estimated_usd: null, billing_basis: 'tokens', machine_minutes: null, human_delay_minutes: null, always_on_tokens: 9000, churn_commits: 50, summary: '9k tok' },
    });
    const paidUsd = makeCandidate({
      id: 'usd',
      cost: { provenance: 'measured', estimated_usd: 2.5, billing_basis: 'paid_runner', machine_minutes: 5, human_delay_minutes: null, always_on_tokens: null, churn_commits: 0, summary: '$2.50' },
    });
    const structural = makeCandidate({
      id: 'struct',
      cost: { provenance: 'structural_zero_harm', estimated_usd: 99, billing_basis: 'est', machine_minutes: 500, human_delay_minutes: null, always_on_tokens: null, churn_commits: null, summary: 'est' },
    });
    const sorted = [structural, highTokens, paidUsd].sort(compareCandidates);
    expect(sorted.map((c) => c.id)).toEqual(['usd', 'tokens', 'struct']);
  });
});

describe('always-on fail-closed redaction & CLI contracts', () => {
  test('redacts standard secret tokens even without --public-safe and fails closed on unredactable PEM key', () => {
    const fakeTok = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const scrubbed = applyFailClosedRedaction('token=' + fakeTok, 'text', false);
    expect(scrubbed).not.toContain(fakeTok);
    expect(scrubbed).toContain('[REDACTED-');

    const pem = ['-----BEGIN ' + 'PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ==', '-----END ' + 'PRIVATE KEY-----'].join('\n');
    expect(() => applyFailClosedRedaction(pem, 'text', false)).toThrow(/unredactable secret pattern|withheld/i);
  });

  test('CLI argument validation and help', async () => {
    const dir = makeTempDir('ck-args-');
    const helpRun = makeIo(dir);
    expect(await complexityKillerMain(['--help'], helpRun.io)).toBe(0);
    expect(helpRun.out()).toContain('Usage: gstack-complexity-killer');

    const badFlag = makeIo(dir);
    expect(await complexityKillerMain(['--unknown-flag'], badFlag.io)).toBe(2);
    expect(badFlag.err()).toContain('COMPLEXITY_KILLER_USAGE');

    const conflict = makeIo(dir);
    expect(await complexityKillerMain(['--live', '--offline'], conflict.io)).toBe(2);
    expect(conflict.err()).toContain('COMPLEXITY_KILLER_USAGE');

    const missingRoot = makeIo(dir);
    expect(await complexityKillerMain(['--root', path.join(dir, 'does-not-exist')], missingRoot.io)).toBe(2);
    expect(missingRoot.err()).toContain('COMPLEXITY_KILLER_NOT_A_REPO');
  });

  test('translateCiAuditError maps CI_AUDIT_* codes into COMPLEXITY_KILLER_* codes', () => {
    const err = translateCiAuditError(new CiAuditError('CI_AUDIT_GH_UNAUTHENTICATED', 3, '401 Unauthorized'));
    expect(err.code).toBe('COMPLEXITY_KILLER_GH_UNAUTHENTICATED');
    expect(err.exitCode).toBe(3);
    expect(err.causeCode).toBe('CI_AUDIT_GH_UNAUTHENTICATED');
  });
});

describe('offline end-to-end repo fixtures (non-gstack, full git, shallow, local review logs, --out)', () => {
  test('clean-room non-gstack git repo surfaces #1 simplification, locks Tier-1 guard, scrubs --public-safe, writes --out', async () => {
    const repo = makeTempDir('ck-clean-repo-');
    writeFile(repo, '.github/workflows/ci.yml', [
      'name: Main CI',
      'on: [pull_request]',
      'jobs:',
      '  check:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:',
      '          fetch-depth: 0',
      '      - run: bun run typecheck',
    ].join('\n'));
    writeFile(repo, '.github/workflows/dup-check.yml', [
      'name: Duplicate Check',
      'on: [pull_request]',
      'jobs:',
      '  dup:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: bun run typecheck',
    ].join('\n'));
    writeFile(repo, '.github/workflows/secrets.yml', [
      'name: Secret Scan',
      'on: [pull_request]',
      'jobs:',
      '  scan:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: gitleaks/gitleaks-action@v2',
    ].join('\n'));
    writeFile(repo, 'AGENTS.md', '# Repo Guide\nPing @octocat for help. See [docs](https://example.com).\n');
    initGitRepo(repo, { commitDate: '2026-12-10T12:00:00Z' });

    const outFile = path.join(makeTempDir('ck-out-'), 'report.md');
    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    const code = await complexityKillerMain([
      '--root', repo, '--offline', '--format', 'markdown', '--public-safe', '--out', outFile, '--today', '2026-12-16',
    ], run.io);
    expect(code).toBe(0);
    const md = run.out();
    expect(md).toContain('#1 Most Consequential Simplification');
    expect(md).toContain('1. What costs money or time');
    expect(md).toContain('2. What harm it uniquely prevents');
    expect(md).toContain('3. What can be removed safely');
    expect(md).toContain('4. How to reverse the change');
    expect(md).toContain('git restore --source=');
    expect(md).toContain('keep_protected');
    expect(md).toContain('secrets.yml');
    expect(md).toContain('COMPLEXITY_KILLER:');
    expect(md).not.toContain(repo);
    expect(fs.readFileSync(outFile, 'utf8')).toBe(md);
  });

  test('detects shallow clone and non-git directories cleanly without fabricating churn', async () => {
    const nonGit = makeTempDir('ck-nongit-');
    writeFile(nonGit, 'AGENTS.md', '# Plain dir\n');
    const r1 = makeIo(nonGit, { env: { GSTACK_STATE_ROOT: path.join(nonGit, '.no-state') } });
    expect(await complexityKillerMain(['--root', nonGit, '--offline', '--json', '--today', '2026-12-16'], r1.io)).toBe(0);
    const j1 = JSON.parse(r1.out());
    expect(j1.data_sources.find((s: any) => s.name === 'git').reason).toBe('not_a_git_repo');

    // Shallow clone fixture
    const origin = makeTempDir('ck-origin-');
    writeFile(origin, 'README.md', 'v1\n');
    initGitRepo(origin, { commitDate: '2026-12-01T00:00:00Z' });
    writeFile(origin, 'README.md', 'v2\n');
    spawnSync('git', ['-C', origin, 'add', '-A'], { timeout: 10_000 });
    spawnSync('git', ['-C', origin, 'commit', '-m', 'second'], {
      timeout: 10_000,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test Bot', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test Bot', GIT_COMMITTER_EMAIL: 'test@example.com' },
    });
    const shallow = makeTempDir('ck-shallow-');
    const cloneRes = spawnSync('git', ['clone', '--depth=1', 'file://' + origin, shallow], { timeout: 10_000 });
    expect(cloneRes.status).toBe(0);
    const r2 = makeIo(shallow, { env: { GSTACK_STATE_ROOT: path.join(shallow, '.no-state') } });
    expect(await complexityKillerMain(['--root', shallow, '--offline', '--json', '--today', '2026-12-16'], r2.io)).toBe(0);
    const j2 = JSON.parse(r2.out());
    expect(j2.data_sources.find((s: any) => s.name === 'git').reason).toBe('shallow_clone');
    expect(j2.warnings.some((w: string) => w.includes('Shallow git clone'))).toBe(true);
  });

  test('reads local gstack review logs read-only into per-class counts and keeps them locked keep_unknown', async () => {
    const repo = makeTempDir('ck-rev-repo-');
    const stateRoot = makeTempDir('ck-state-');
    writeFile(repo, 'AGENTS.md', '# Guide\n');
    const slug = deriveReadOnlySlug(fs.realpathSync(repo));
    writeFile(stateRoot, path.join('projects', slug, 'feat-reviews.jsonl'), [
      JSON.stringify({ skill: 'review', pass: 1, status: 'stopped', issues_found: 2 }),
      JSON.stringify({ skill: 'review', pass: 2, status: 'clean', issues_found: 0 }),
    ].join('\n') + '\n');

    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: stateRoot } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], run.io)).toBe(0);
    const report = JSON.parse(run.out());
    expect(report.data_sources.find((s: any) => s.name === 'review_logs').status).toBe('ok');
    const revCand = report.buckets.needs_evidence.find((c: any) => c.id === 'review:local-review-churn');
    expect(revCand).toBeDefined();
    expect(revCand.action.disposition).toBe('keep_unknown');
  });
});

describe('mock HistoryTransport live-mode CI tests (USD pricing, flakes vs catches, test-audit delegation, exit 3/4/70)', () => {
  function mockTransport(routes: Record<string, TransportResponse>): HistoryTransport {
    const ordered = Object.entries(routes).sort((a, b) => b[0].length - a[0].length);
    return {
      async getJson(apiPath: string): Promise<TransportResponse> {
        for (const [prefix, res] of ordered) {
          if (apiPath.startsWith(prefix)) return res;
        }
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
      getRateLimitSnapshot: () => ({ remaining: 4000, resetAtMs: null }),
    };
  }

  test('explicit --live auth 401 exits 3 with COMPLEXITY_KILLER_GH_UNAUTHENTICATED JSON envelope', async () => {
    const repo = makeTempDir('ck-auth-');
    writeFile(repo, '.github/workflows/ci.yml', 'name: CI\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n');
    const transport: HistoryTransport = {
      async getJson() {
        throw new CiAuditError('CI_AUDIT_GH_UNAUTHENTICATED', 3, '401 Bad credentials');
      },
    };
    const run = makeIo(repo, { transport, env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    const code = await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/app', '--json', '--no-cache', '--today', '2026-12-16'], run.io);
    expect(code).toBe(3);
    const errJson = JSON.parse(run.err());
    expect(errJson.code).toBe('COMPLEXITY_KILLER_GH_UNAUTHENTICATED');
    expect(errJson.cause_code).toBe('CI_AUDIT_GH_UNAUTHENTICATED');
  });

  test('live paid runner computes USD spend, counts same-SHA flakes once, and delegates slow test workflow to /test-audit', async () => {
    const repo = makeTempDir('ck-live-');
    writeFile(repo, '.github/workflows/test-suite.yml', [
      'name: Test Suite',
      'on: [pull_request]',
      'jobs:',
      '  unit-tests:',
      '    runs-on: ubuntu-latest-8-cores',
      '    steps:',
      '      - run: bun test',
    ].join('\n'));
    initGitRepo(repo, { origin: 'https://github.com/acme/private-app.git', commitDate: '2026-12-15T00:00:00Z' });

    const transport = mockTransport({
      'repos/acme/private-app/actions/workflows/101/runs': {
        status: 200,
        data: {
          total_count: 1,
          workflow_runs: [{
            id: 5001, workflow_id: 101, name: 'Test Suite', path: '.github/workflows/test-suite.yml',
            event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 2,
            head_sha: 'aaaa1111bbbb2222', head_branch: 'feat/x',
            created_at: '2026-12-15T10:00:00Z', run_started_at: '2026-12-15T10:20:00Z', updated_at: '2026-12-15T10:35:00Z',
          }],
        },
        headers: {},
      },
      'repos/acme/private-app/actions/workflows': {
        status: 200,
        data: { workflows: [{ id: 101, name: 'Test Suite', path: '.github/workflows/test-suite.yml', state: 'active' }] },
        headers: {},
      },
      'repos/acme/private-app/contents/': { status: 200, data: [], headers: {} },
      'repos/acme/private-app/actions/runs/5001/attempts/1/jobs': {
        status: 200,
        data: {
          jobs: [{
            id: 9001, name: 'unit-tests', status: 'completed', conclusion: 'failure',
            started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:15:00Z',
            labels: ['ubuntu-latest-8-cores'], steps: [],
          }],
        },
        headers: {},
      },
      'repos/acme/private-app/actions/runs/5001/attempts/2/jobs': {
        status: 200,
        data: {
          jobs: [{
            id: 9002, name: 'unit-tests', status: 'completed', conclusion: 'success',
            started_at: '2026-12-15T10:20:00Z', completed_at: '2026-12-15T10:35:00Z',
            labels: ['ubuntu-latest-8-cores'], steps: [],
          }],
        },
        headers: {},
      },
      'repos/acme/private-app/actions/runs/5001/jobs': {
        status: 200,
        data: {
          jobs: [{
            id: 9002, name: 'unit-tests', status: 'completed', conclusion: 'success',
            started_at: '2026-12-15T10:20:00Z', completed_at: '2026-12-15T10:35:00Z',
            labels: ['ubuntu-latest-8-cores'], steps: [],
          }],
        },
        headers: {},
      },
      'repos/acme/private-app/pulls': { status: 200, data: [], headers: {} },
      'repos/acme/private-app/actions/caches': { status: 200, data: { actions_caches: [] }, headers: {} },
      'repos/acme/private-app': { status: 200, data: { private: true, visibility: 'private', default_branch: 'main' }, headers: {} },
    });

    const run = makeIo(repo, {
      transport,
      nowMs: () => Date.parse('2026-12-16T12:00:00Z'),
      env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') },
    });
    const code = await complexityKillerMain([
      '--root', repo, '--live', '--repo', 'acme/private-app', '--json', '--no-cache', '--today', '2026-12-16',
    ], run.io);
    expect(code).toBe(0);
    const report = JSON.parse(run.out());
    expect(report.mode).toBe('live');
    expect(report.buckets.safe_to_simplify.some((c: any) => c.id === 'workflow:.github/workflows/test-suite.yml')).toBe(false);
    const cand = report.buckets.needs_evidence.find((c: any) => c.id === 'workflow:.github/workflows/test-suite.yml');
    expect(cand).toBeDefined();
    expect(cand.harm.tier).toBe('unknown');
    expect(cand.fence_disposition).toBe('UNKNOWN');
    expect(cand.action.disposition).toBe('delegate_test_audit');
    expect(cand.cost.savings_kind).toBe('none');
    expect(cand.cost.estimated_usd).toBeGreaterThan(0);
    expect(cand.cost.billing_basis).toBe('paid_runner');
    expect(cand.harm.catch_signal).toBe('flake_same_sha');
    expect(cand.cost.summary).toContain('1 same-SHA flake reruns');
  });

  test('truncated live run exits 4 (COMPLEXITY_KILLER_PARTIAL) and exits 0 with --allow-partial', async () => {
    const repo = makeTempDir('ck-partial-');
    writeFile(repo, '.github/workflows/ci.yml', 'name: CI\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n');
    let t = Date.parse('2026-12-16T12:00:00Z');
    const transport = mockTransport({ 'repos/acme/app': { status: 200, data: { private: false, visibility: 'public', default_branch: 'main' }, headers: {} } });
    const slowNow = () => { t += 60_000; return t; };
    const r4 = makeIo(repo, { transport, nowMs: slowNow, env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/app', '--deadline-s', '5', '--json', '--no-cache', '--today', '2026-12-16'], r4.io)).toBe(4);
    expect(r4.err()).toContain('COMPLEXITY_KILLER_PARTIAL');
    expect(JSON.parse(r4.out()).mode).toBe('degraded');
    const r0 = makeIo(repo, { transport, nowMs: slowNow, env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/app', '--deadline-s', '5', '--allow-partial', '--json', '--no-cache', '--today', '2026-12-16'], r0.io)).toBe(0);
  });

  test('unexpected internal error exits 70 with COMPLEXITY_KILLER_INTERNAL and redacted incident id', async () => {
    const repo = makeTempDir('ck-crash-');
    const transport: HistoryTransport = {
      async getJson() { throw new TypeError('boom secret ' + 'ghp_' + '1234567890abcdef1234567890abcdef1234'); },
    };
    const run = makeIo(repo, { transport, env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    const code = await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/app', '--json', '--no-cache', '--today', '2026-12-16'], run.io);
    expect(code).toBe(70);
    const errJson = JSON.parse(run.err());
    expect(errJson.code).toBe('COMPLEXITY_KILLER_INTERNAL');
    expect(errJson.incident_id).toBeTruthy();
    expect(run.err()).not.toContain('ghp_1234567890');
  });

  test('parseArgs accepts valid options and rejects invalid dates, ranges, and --repo + --offline', () => {
    const base = os.tmpdir();
    const ok = parseArgs(['--days', '7', '--git-days', '14', '--top', '5', '--format', 'markdown'], base);
    expect(ok.help).toBe(false);
    expect(ok.opts.days).toBe(7);
    expect(ok.opts.top).toBe(5);
    expect(() => parseArgs(['--days', '999'], base)).toThrow();
    expect(() => parseArgs(['--today', 'not-a-date'], base)).toThrow();
    expect(() => parseArgs(['--today', '2026-99-99'], base)).toThrow();
    expect(() => parseArgs(['--today', '2026-02-30'], base)).toThrow();
    expect(() => parseArgs(['--repo', 'acme/app', '--offline'], base)).toThrow();
  });
});

// Keep analyzeEvidence imported & directly verified on minimal synthetic input
describe('safety locks, duplicate tie-breaking, remote isolation, and redaction regressions', () => {
  test('job-level id-token: write and workflow-level deployments: write classify as tier1_irreversible', () => {
    const wfJob = parseWorkflowYaml('.github/workflows/oidc.yml', [
      'name: Check', 'on: [pull_request]', 'jobs:', '  check:',
      '    runs-on: ubuntu-latest', '    permissions:', '      id-token: write',
      '    steps:', '      - run: bun run typecheck',
    ].join('\n'));
    expect(classifyWorkflowHarm(wfJob).tier).toBe('tier1_irreversible');

    const wfTop = parseWorkflowYaml('.github/workflows/top-perm.yml', [
      'name: CheckTop', 'on: [pull_request]', 'permissions:', '  deployments: write',
      'jobs:', '  check:', '    runs-on: ubuntu-latest',
      '    steps:', '      - run: bun run typecheck',
    ].join('\n'));
    expect(classifyWorkflowHarm(wfTop).tier).toBe('tier1_irreversible');
  });

  test('CI-10 on a Tier-1 workflow stays locked in protected (never safe_to_simplify) and CI-04 uses move_off_critical_path', () => {
    const repo = makeTempDir('ck-tier1-ci10-');
    writeFile(repo, '.github/workflows/release-cut.yml', [
      'name: Release Cut', 'on: [pull_request]', 'jobs:', '  release:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:', '          fetch-depth: 0',
      '      - run: echo dry-run release',
    ].join('\n'));
    writeFile(repo, '.github/workflows/lint-fetch.yml', [
      'name: Lint Fetch', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:', '          fetch-depth: 0',
      '      - run: tsc --noEmit',
    ].join('\n'));
    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    return complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], run.io).then((code) => {
      expect(code).toBe(0);
      const rep = JSON.parse(run.out());
      expect(rep.buckets.safe_to_simplify.some((c: any) => c.action.target.includes('release-cut.yml'))).toBe(false);
      expect(rep.buckets.protected.some((c: any) => c.action.target.includes('release-cut.yml'))).toBe(true);
      const lintCi10 = rep.buckets.safe_to_simplify.find((c: any) => c.id.includes('CI-10:') && c.action.target.includes('lint-fetch.yml'));
      expect(lintCi10).toBeDefined();
      expect(lintCi10.fence_disposition).toBe('NARROW');
      expect(lintCi10.cost.savings_kind).toBe('cache_effect');
      const lintCi06 = rep.buckets.safe_to_simplify.find((c: any) => c.id.includes('CI-06:') && c.action.target.includes('lint-fetch.yml'));
      expect(lintCi06).toBeDefined();
      expect(lintCi06.cost.savings_kind).toBe('mixed');
    });
  });

  test('symmetric duplicate lint workflows retain canonical copy and never delete both; partial trigger or extra uses stays locked', async () => {
    const repo = makeTempDir('ck-dup-pair-');
    const lintBody = [
      'name: Lint', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: tsc --noEmit',
    ].join('\n');
    writeFile(repo, '.github/workflows/lint-a.yml', lintBody);
    writeFile(repo, '.github/workflows/lint-b.yml', lintBody);
    // Partial trigger overlap (pull_request + push) must NOT be deleted when peer only runs on pull_request
    const ruffBody = lintBody.replace('tsc --noEmit', 'ruff check .');
    writeFile(repo, '.github/workflows/lint-push.yml', ruffBody.replace('on: [pull_request]', 'on: [pull_request, push]'));
    writeFile(repo, '.github/workflows/lint-pr-only.yml', ruffBody);
    // Extra opaque action must NOT be treated as pure duplicate
    writeFile(repo, '.github/workflows/lint-extra-action.yml', lintBody + '\n      - uses: acme/policy-check@v1\n');

    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], run.io)).toBe(0);
    const rep = JSON.parse(run.out());
    const removals = rep.buckets.safe_to_simplify.filter((c: any) => c.action.disposition === 'remove');
    // lint-b.yml removed (lint-a.yml retained as canonical); lint-pr-only.yml removed (lint-push.yml retained as strict superset); lint-push.yml and lint-extra-action.yml retained.
    expect(removals.some((c: any) => c.action.target === '.github/workflows/lint-b.yml')).toBe(true);
    expect(removals.some((c: any) => c.action.target === '.github/workflows/lint-a.yml')).toBe(false);
    expect(removals.some((c: any) => c.action.target === '.github/workflows/lint-push.yml')).toBe(false);
    expect(removals.some((c: any) => c.action.target === '.github/workflows/lint-extra-action.yml')).toBe(false);
    expect(removals.every((c: any) => c.cost.savings_kind === 'deletion_only')).toBe(true);
  });

  test('DUPLICATE_HOST_PROSE stays needs_evidence (keep_unknown) while RESTATED_SCRIPTS is safe deletion_only', async () => {
    const repo = makeTempDir('ck-prose-lock-');
    const shared = Array.from({ length: 12 }, (_, i) => '- Shared instruction line number ' + i + ' for agents').join('\n');
    writeFile(repo, 'AGENTS.md', '# Guide\n' + shared + '\n- Unique credential rule for AGENTS only\n');
    writeFile(repo, 'CLAUDE.md', '# Guide\n' + shared + '\n- Unique Claude hook rule\n');
    writeFile(repo, 'package.json', JSON.stringify({ name: 'demo', scripts: { test: 'bun test', build: 'bun build', lint: 'bun lint', typecheck: 'tsc', check: 'bun check', dev: 'bun dev' } }));
    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], run.io)).toBe(0);
    const rep = JSON.parse(run.out());
    expect(rep.buckets.safe_to_simplify.some((c: any) => c.id.includes('DUPLICATE_HOST_PROSE'))).toBe(false);
    const dupHost = rep.buckets.needs_evidence.find((c: any) => c.id.includes('DUPLICATE_HOST_PROSE'));
    expect(dupHost).toBeDefined();
    expect(dupHost.action.disposition).toBe('keep_unknown');
    expect(dupHost.fence_disposition).toBe('UNKNOWN');
  });

  test('remote --live --repo uses remote sources without mixing local files and surfaces live-only telemetry', async () => {
    const localRepo = makeTempDir('ck-local-');
    writeFile(localRepo, '.github/workflows/local-only.yml', 'name: Local\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo local\n');
    writeFile(localRepo, 'AGENTS.md', '# Local agents file\n');
    initGitRepo(localRepo, { origin: 'https://github.com/local-org/local-repo.git', commitDate: '2026-12-15T00:00:00Z' });

    const remoteTransport: HistoryTransport = {
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/remote-org/remote-app') {
          return { status: 200, data: { private: true, visibility: 'private', default_branch: 'main' }, headers: {} };
        }
        if (apiPath.startsWith('repos/remote-org/remote-app/actions/workflows/77/runs')) {
          return {
            status: 200,
            data: {
              total_count: 1,
              workflow_runs: [{
                id: 7001, workflow_id: 77, name: 'Remote CI', path: '.github/workflows/remote-ci.yml',
                event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
                head_sha: 'deadbeefcafe0001', head_branch: 'main',
                created_at: '2026-12-15T10:00:00Z', run_started_at: '2026-12-15T10:00:00Z', updated_at: '2026-12-15T10:05:00Z',
              }],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/remote-org/remote-app/actions/workflows')) {
          return { status: 200, data: { workflows: [{ id: 77, name: 'Remote CI', path: '.github/workflows/remote-ci.yml', state: 'active' }] }, headers: {} };
        }
        if (apiPath.startsWith('repos/remote-org/remote-app/contents/') || apiPath.startsWith('repos/remote-org/remote-app/pulls')) {
          return { status: 200, data: [], headers: {} };
        }
        if (apiPath.startsWith('repos/remote-org/remote-app/actions/runs/7001/')) {
          return {
            status: 200,
            data: {
              jobs: [{
                id: 8001, name: 'build', status: 'completed', conclusion: 'success',
                started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:05:00Z',
                labels: ['ubuntu-latest'], steps: [],
              }],
            },
            headers: {},
          };
        }
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
    };
    const run = makeIo(localRepo, { transport: remoteTransport, nowMs: () => Date.parse('2026-12-16T12:00:00Z'), env: { GSTACK_STATE_ROOT: path.join(localRepo, '.no-state') } });
    expect(await complexityKillerMain(['--root', localRepo, '--live', '--repo', 'remote-org/remote-app', '--json', '--no-cache', '--today', '2026-12-16'], run.io)).toBe(0);
    const rep = JSON.parse(run.out());
    expect(rep.data_sources.find((s: any) => s.name === 'prose').status).toBe('skipped');
    expect(rep.data_sources.find((s: any) => s.name === 'git').status).toBe('skipped');
    expect(JSON.stringify(rep)).not.toContain('local-only.yml');
    expect(rep.buckets.needs_evidence.some((c: any) => c.id === 'workflow-live-only:.github/workflows/remote-ci.yml')).toBe(true);
  });

  test('public-safe sanitizes data_sources, collapses newlines, neutralizes mentions/links, and hooks classify properly', async () => {
    const repo = makeTempDir('ck-pub-hook-');
    writeFile(repo, '.husky/pre-commit', '#!/bin/sh\ngitleaks protect --staged\n');
    writeFile(repo, '.githooks/post-merge', '#!/bin/sh\n' + 'echo check\n'.repeat(250));
    writeFile(repo, '.github/workflows/my check.yml', [
      'name: |',
      '  Line1',
      '  ## Forged Heading @alice [link](https://evil.example)',
      '  [ref]: https://evil.example',
      'on: [pull_request]',
      'jobs:',
      '  sec:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: gitleaks detect',
    ].join('\n'));

    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--public-safe', '--format', 'markdown', '--today', '2026-12-16'], run.io)).toBe(0);
    const md = run.out();
    expect(md).not.toContain(repo);
    expect(md).not.toContain('\n## Forged Heading');
    expect(md).not.toContain('[link](https://evil.example)');
    expect(md).not.toContain('[ref]: https://evil.example');
    expect(md).toContain("'.github/workflows/my check.yml'");
    expect(md).toContain('hook script');
    expect(md).toContain('.husky/pre-commit');
    expect(md).toContain('.githooks/post-merge');

    // JSON fail-closed redaction & --out symlink rejection & --json --verbose valid JSON
    const pemKey = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') + '\nMIIEvQIBADANBg\n' + ['-----END', 'PRIVATE KEY-----'].join(' ');
    expect(() => applyFailClosedRedaction(JSON.stringify({ k: pemKey }), 'json', true)).toThrow(ComplexityKillerError);

    const symTarget = path.join(repo, 'target.txt');
    const symOut = path.join(repo, 'out-link.txt');
    fs.writeFileSync(symTarget, 'x');
    let symLinked = false;
    try {
      fs.symlinkSync(symTarget, symOut);
      symLinked = true;
    } catch { /* Windows without symlink privilege skips symlink setup safely */ }
    if (symLinked) {
      const rSym = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
      expect(await complexityKillerMain(['--root', repo, '--offline', '--out', symOut, '--today', '2026-12-16'], rSym.io)).toBe(2);
      expect(rSym.err()).toContain('COMPLEXITY_KILLER_UNSAFE_OUTPUT_PATH');
    }

    const crashIo = makeIo(repo, {
      transport: { async getJson() { throw new Error('boom'); } },
      env: { GSTACK_STATE_ROOT: path.join(repo, '.isolated-state') },
    });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/app', '--json', '--verbose', '--no-cache', '--today', '2026-12-16'], crashIo.io)).toBe(70);
    const crashJson = JSON.parse(crashIo.err());
    expect(crashJson.code).toBe('COMPLEXITY_KILLER_INTERNAL');
    expect(typeof crashJson.verbose_stack).toBe('string');
  });
});

describe('Chesterton Fence 4 outcomes, opaque workflow UNKNOWN lock, job-equiv & security regressions', () => {
  test('demonstrates all 4 first-class outcomes (KEEP, REMOVE, NARROW, UNKNOWN) with 5 axes & zero invented rates', async () => {
    const repo = makeTempDir('ck-fence-4-');
    // (a) Rare severe -> KEEP (unique secret/OIDC guard, even with 0 recent catches)
    writeFile(repo, '.github/workflows/secret-scan.yml', [
      'name: Secret Scan Guard',
      'on: [pull_request]',
      'permissions:',
      '# column-0 comment inside top-level permissions must not drop id-token: write',
      '  id-token: write',
      'jobs:',
      '  gitleaks:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: gitleaks detect --no-git',
    ].join('\n'));

    // (b) Rare cosmetic with later catch -> REMOVE (duplicate formatting check covered by canonical lint-a.yml)
    const fmtWorkflow = [
      'name: Prettier Formatting',
      'on: [pull_request]',
      'jobs:',
      '  fmt:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: prettier --check .',
    ].join('\n');
    writeFile(repo, '.github/workflows/fmt-canonical.yml', fmtWorkflow);
    writeFile(repo, '.github/workflows/fmt-duplicate.yml', fmtWorkflow);

    // (c) Narrow contextual case -> NARROW (proven pure-lint workflow with fetch-depth: 0 -> cache_effect + RESTATED_SCRIPTS -> deletion_only)
    writeFile(repo, '.github/workflows/lint-narrow.yml', [
      'name: Pure Lint Contextual',
      'on: [pull_request]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:',
      '          fetch-depth: 0',
      '      - run: tsc --noEmit',
    ].join('\n'));
    writeFile(repo, 'package.json', JSON.stringify({
      name: 'fence-demo',
      scripts: { test: 'bun test', build: 'bun build', lint: 'bun lint', typecheck: 'tsc --noEmit', check: 'bun check', dev: 'bun dev', fmt: 'prettier --check .' },
    }));
    writeFile(repo, 'AGENTS.md', [
      '# Fence Demo Guide',
      '- `bun run test`', '- `bun run build`', '- `bun run lint`',
      '- `bun run typecheck`', '- `bun run check`', '- `bun run dev`', '- `bun run fmt`',
    ].join('\n') + '\n');

    // (d) Insufficient evidence / opaque workflow -> UNKNOWN (calls opaque script ./scripts/check-history.sh with fetch-depth: 0, NO Tier-1 keyword)
    writeFile(repo, '.github/workflows/history-check.yml', [
      'name: History Check',
      'on: [pull_request]',
      'jobs:',
      '  history-check:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:',
      '          fetch-depth: 0',
      '      - run: ./scripts/check-history.sh',
    ].join('\n'));
    writeFile(repo, 'scripts/check-history.sh', '#!/bin/sh\necho checking history\n');

    initGitRepo(repo, { commitDate: '2026-12-15T00:00:00Z' });
    const runJson = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], runJson.io)).toBe(0);
    const rep = JSON.parse(runJson.out());

    // All 4 first-class fence_totals > 0
    expect(rep.fence_totals.KEEP).toBeGreaterThanOrEqual(1);
    expect(rep.fence_totals.REMOVE).toBeGreaterThanOrEqual(1);
    expect(rep.fence_totals.NARROW).toBeGreaterThanOrEqual(1);
    expect(rep.fence_totals.UNKNOWN).toBeGreaterThanOrEqual(1);

    // (a) rare severe -> KEEP
    const keepCand = rep.buckets.protected.find((c: any) => c.action.target.includes('secret-scan.yml'));
    expect(keepCand).toBeDefined();
    expect(keepCand.fence_disposition).toBe('KEEP');
    expect(keepCand.action.disposition).toBe('keep_protected');
    expect(keepCand.fence_axes.worst_credible_harm).toContain('tier1_irreversible');
    expect(keepCand.fence_axes.observed_frequency).toContain('unknown');

    // (b) rare cosmetic with later catch -> REMOVE (deletion_only), canonical fmt-canonical.yml retained
    const removeCand = rep.buckets.safe_to_simplify.find((c: any) => c.action.target === '.github/workflows/fmt-duplicate.yml');
    expect(removeCand).toBeDefined();
    expect(removeCand.fence_disposition).toBe('REMOVE');
    expect(removeCand.action.disposition).toBe('remove');
    expect(removeCand.cost.savings_kind).toBe('deletion_only');
    expect(rep.buckets.safe_to_simplify.some((c: any) => c.action.target === '.github/workflows/fmt-canonical.yml' && c.action.disposition === 'remove')).toBe(false);

    // (c) narrow contextual -> NARROW (cache_effect for CI-10 on pure lint + deletion_only for RESTATED_SCRIPTS)
    const narrowCi10 = rep.buckets.safe_to_simplify.find((c: any) => c.id.includes('CI-10:') && c.action.target.includes('lint-narrow.yml'));
    expect(narrowCi10).toBeDefined();
    expect(narrowCi10.fence_disposition).toBe('NARROW');
    expect(narrowCi10.cost.savings_kind).toBe('cache_effect');
    const narrowProse = rep.buckets.safe_to_simplify.find((c: any) => c.id.includes('RESTATED_SCRIPTS'));
    expect(narrowProse).toBeDefined();
    expect(narrowProse.fence_disposition).toBe('NARROW');
    expect(narrowProse.cost.savings_kind).toBe('deletion_only');

    // (d) opaque workflow (history-check.yml) stays UNKNOWN across BOTH workflow-level AND static CI-10/CI-06/CI-14!
    expect(rep.buckets.safe_to_simplify.some((c: any) => c.action.target.includes('history-check.yml'))).toBe(false);
    const opaqueStatic = rep.buckets.needs_evidence.find((c: any) => c.id.startsWith('ci-static:') && c.action.target.includes('history-check.yml'));
    const opaqueWf = rep.buckets.needs_evidence.find((c: any) => c.id === 'workflow:.github/workflows/history-check.yml');
    expect(opaqueStatic).toBeDefined();
    expect(opaqueStatic.fence_disposition).toBe('UNKNOWN');
    expect(opaqueStatic.action.disposition).toBe('keep_unknown');
    expect(opaqueWf).toBeDefined();
    expect(opaqueWf.fence_disposition).toBe('UNKNOWN');
    expect(opaqueWf.action.disposition).toBe('keep_unknown');

    // Every candidate has all 5 Chesterton's Fence axes populated
    for (const c of [...rep.buckets.protected, ...rep.buckets.safe_to_simplify, ...rep.buckets.needs_evidence]) {
      expect(c.fence_axes).toBeDefined();
      expect(typeof c.fence_axes.worst_credible_harm).toBe('string');
      expect(typeof c.fence_axes.observed_frequency).toBe('string');
      expect(typeof c.fence_axes.downstream_detection).toBe('string');
      expect(typeof c.fence_axes.reversibility).toBe('string');
      expect(typeof c.fence_axes.recurring_cost_of_prevention).toBe('string');
    }

    // End-to-end opaque-workflow verification: classification -> recommendation -> rendered text & markdown reports
    const opaqueParsed = parseWorkflowYaml('.github/workflows/history-check.yml', fs.readFileSync(path.join(repo, '.github/workflows/history-check.yml'), 'utf8'));
    expect(classifyWorkflowHarm(opaqueParsed).tier).toBe('unknown');
    const allOpaque = [...rep.buckets.safe_to_simplify, ...rep.buckets.needs_evidence, ...rep.buckets.protected]
      .filter((c: any) => c.action.target.includes('history-check.yml'));
    expect(allOpaque.length).toBeGreaterThanOrEqual(2);
    for (const oc of allOpaque) {
      expect(oc.bucket).toBe('needs_evidence');
      expect(oc.fence_disposition).toBe('UNKNOWN');
      expect(oc.action.disposition).toBe('keep_unknown');
      expect(oc.cost.savings_kind).toBe('none');
    }

    // Text and Markdown rendered output display all 4 outcomes and never promote history-check.yml into Safe to Simplify / NARROW
    const runTxt = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--top', '20', '--today', '2026-12-16'], runTxt.io)).toBe(0);
    const txt = runTxt.out();
    expect(txt).toContain('KEEP=');
    expect(txt).toContain('NARROW=');
    expect(txt).toContain('REMOVE=');
    expect(txt).toContain('UNKNOWN=');
    expect(txt).toContain('[KEEP]');
    expect(txt).toContain('[REMOVE]');
    expect(txt).toContain('[NARROW]');
    expect(txt).toContain('[UNKNOWN]');
    const idxSafeTxt = txt.indexOf('Actionable Simplifications');
    const idxUnknownTxt = txt.indexOf('Hold in Place — UNKNOWN / Needs Evidence');
    expect(idxSafeTxt).toBeGreaterThan(-1);
    expect(idxUnknownTxt).toBeGreaterThan(idxSafeTxt);
    const safeSecTxt = txt.slice(idxSafeTxt, idxUnknownTxt);
    const unknownSecTxt = txt.slice(idxUnknownTxt);
    expect(safeSecTxt).not.toContain('history-check.yml');
    expect(unknownSecTxt).toContain('history-check.yml');
    expect(unknownSecTxt).toContain('[UNKNOWN]');

    const runMd = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--format', 'markdown', '--top', '20', '--today', '2026-12-16'], runMd.io)).toBe(0);
    const md = runMd.out();
    const idxSafeMd = md.indexOf('## Actionable Simplifications');
    const idxUnknownMd = md.indexOf('## Hold in Place — UNKNOWN / Needs Evidence');
    expect(idxSafeMd).toBeGreaterThan(-1);
    expect(idxUnknownMd).toBeGreaterThan(idxSafeMd);
    const safeSecMd = md.slice(idxSafeMd, idxUnknownMd);
    const unknownSecMd = md.slice(idxUnknownMd);
    expect(safeSecMd).not.toContain('history-check.yml');
    expect(unknownSecMd).toContain('history-check.yml');
    expect(unknownSecMd).toContain('[UNKNOWN]');
  });

  test('job equivalence refuses backstop when needs, services, container, permissions, working-directory, step continue-on-error, negated paths, schedule cron, or compound lint commands differ', () => {
    const baseLint = parseWorkflowYaml('.github/workflows/a-base.yml', [
      'name: Base', 'on:', '  pull_request:', '    paths: ["**"]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v4', '      - run: bun run typecheck',
    ].join('\n'));
    const withNeeds = parseWorkflowYaml('.github/workflows/b-needs.yml', [
      'name: Needs', 'on:', '  pull_request:', '    paths: ["**"]',
      'jobs:', '  lint:', '    needs: [codegen]', '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v4', '      - run: bun run typecheck',
    ].join('\n'));
    const withWorkdir = parseWorkflowYaml('.github/workflows/c-workdir.yml', [
      'name: Workdir', 'on:', '  pull_request:', '    paths: ["**"]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v4', '      - run: bun run typecheck', '        working-directory: packages/api',
    ].join('\n'));
    const withContinue = parseWorkflowYaml('.github/workflows/d-continue.yml', [
      'name: Continue', 'on:', '  pull_request:', '    paths: ["**"]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v4', '      - run: bun run typecheck', '        continue-on-error: true',
    ].join('\n'));
    const withNegatedPaths = parseWorkflowYaml('.github/workflows/e-neg.yml', [
      'name: Neg', 'on:', '  pull_request:', '    paths: ["**", "!packages/api/**"]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v4', '      - run: bun run typecheck',
    ].join('\n'));
    const schedA = parseWorkflowYaml('.github/workflows/s1.yml', [
      'name: S1', 'on:', '  schedule:', '    - cron: "0 0 1 1 *"',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .',
    ].join('\n'));
    const schedB = parseWorkflowYaml('.github/workflows/s2.yml', [
      'name: S2', 'on:', '  schedule:', '    - cron: "*/15 * * * *"',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .',
    ].join('\n'));
    const compoundCmd = parseWorkflowYaml('.github/workflows/f-compound.yml', [
      'name: Compound', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:', '      - run: bun test && eslint .',
    ].join('\n'));

    expect(detectWorkflowBackstops(withNeeds, [baseLint, withNeeds])).toEqual([]);
    expect(detectWorkflowBackstops(withWorkdir, [baseLint, withWorkdir])).toEqual([]);
    expect(detectWorkflowBackstops(baseLint, [withContinue, baseLint])).toEqual([]);
    expect(detectWorkflowBackstops(baseLint, [withNegatedPaths, baseLint])).toEqual([]);
    expect(detectWorkflowBackstops(schedB, [schedA, schedB])).toEqual([]);
    expect(classifyWorkflowHarm(compoundCmd).tier).toBe('unknown');
    expect(classifyWorkflowHarm(withContinue).tier).toBe('unknown');
  });

  test('deriveReadOnlySlug rejects dot-segments and untrusted .gstack-project contents, honors GSTACK_PROJECT_SLUG, and review logs filter by --days window', async () => {
    const dir = makeTempDir('ck-slug-win-');
    writeFile(dir, '.gstack-project', '..\n');
    expect(deriveReadOnlySlug(dir, {})).not.toBe('..');
    writeFile(dir, '.gstack-project', 'other-project\n');
    expect(deriveReadOnlySlug(dir, {})).not.toBe('other-project');
    expect(deriveReadOnlySlug(dir, { GSTACK_PROJECT_SLUG: '..' })).not.toBe('..');
    expect(deriveReadOnlySlug(dir, { GSTACK_PROJECT_SLUG: 'Custom-Slug' })).toBe('Custom-Slug');

    const stateRoot = makeTempDir('ck-win-state-');
    writeFile(dir, 'AGENTS.md', '# Guide\n');
    const slug = deriveReadOnlySlug(fs.realpathSync(dir), {});
    writeFile(stateRoot, path.join('projects', slug, 'feat-reviews.jsonl'), [
      JSON.stringify({ skill: 'review', pass: 1, status: 'stopped', issues_found: 2, timestamp: '2026-01-01T00:00:00Z' }),
      JSON.stringify({ skill: 'review', pass: 1, status: 'stopped', issues_found: 1, timestamp: '2026-12-15T12:00:00Z' }),
      JSON.stringify({ skill: 'review', pass: 2, status: 'clean', issues_found: 0, timestamp: Date.parse('2026-12-16T08:00:00Z') }),
    ].join('\n') + '\n');
    const run = makeIo(dir, { env: { GSTACK_STATE_ROOT: stateRoot } });
    expect(await complexityKillerMain(['--root', dir, '--offline', '--days', '7', '--json', '--today', '2026-12-16'], run.io)).toBe(0);
    const rep = JSON.parse(run.out());
    const revCand = rep.buckets.needs_evidence.find((c: any) => c.id === 'review:local-review-churn');
    expect(revCand).toBeDefined();
    expect(revCand.cost.summary).toContain('2 passes');
    expect(revCand.cost.summary).toContain('1 stopped passes');
    expect(revCand.cost.provenance).toBe('estimated');
    expect(revCand.cost.human_delay_minutes).toBeNull();
  });

  test('non-GitHub local origin with same owner/name isolates remote GitHub target (forceRemote) and recordCrashWithEnv honors io.env.GSTACK_HOME over process.env.GSTACK_STATE_ROOT', async () => {
    const repo = makeTempDir('ck-gitlab-');
    writeFile(repo, '.github/workflows/local-secret.yml', 'name: Local\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo local\n');
    writeFile(repo, 'AGENTS.md', '# Local GitLab repo\n');
    initGitRepo(repo, { origin: 'git@gitlab.com:acme/app.git', commitDate: '2026-12-15T00:00:00Z' });
    const transport: HistoryTransport = {
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/app') return { status: 200, data: { private: true, visibility: 'private', default_branch: 'main' }, headers: {} };
        if (apiPath.startsWith('repos/acme/app/contents/') || apiPath.startsWith('repos/acme/app/pulls')) return { status: 200, data: [], headers: {} };
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
    };
    const r = makeIo(repo, { transport, nowMs: () => Date.parse('2026-12-16T12:00:00Z'), env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/app', '--json', '--no-cache', '--today', '2026-12-16'], r.io)).toBe(0);
    const rep = JSON.parse(r.out());
    expect(rep.data_sources.find((s: any) => s.name === 'prose').status).toBe('skipped');
    expect(rep.data_sources.find((s: any) => s.name === 'git').status).toBe('skipped');
    expect(JSON.stringify(rep)).not.toContain('local-secret.yml');

    // Crash isolation: io.env.GSTACK_HOME wins even when ambient process.env.GSTACK_STATE_ROOT is set
    const sentinel = makeTempDir('ck-sentinel-');
    const isolated = makeTempDir('ck-isolated-home-');
    const prevSr = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = sentinel;
    try {
      const crashIo = makeIo(repo, {
        transport: { async getJson() { throw new Error('forced crash'); } },
        env: { GSTACK_HOME: isolated },
      });
      expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/app', '--json', '--no-cache', '--today', '2026-12-16'], crashIo.io)).toBe(70);
      expect(fs.readdirSync(sentinel)).toEqual([]);
      expect(fs.readdirSync(isolated).length).toBeGreaterThan(0);
    } finally {
      if (prevSr === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevSr;
    }
  });
});

describe('Pass 3 safety-lock, YAML-parser, shell, backstop & public-safe regressions', () => {
  test('parsed YAML top-level flow permissions and YAML aliases enforce Tier-1 lock and prevent false backstop matches', () => {
    const flowPermWf = parseWorkflowYaml('.github/workflows/flow-perm.yml', [
      'name: Flow Perms',
      'on: [pull_request]',
      'permissions: {',
      '  id-token: write,',
      '  deployments: write',
      '}',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint src/',
    ].join('\n'));
    expect(classifyWorkflowHarm(flowPermWf).tier).toBe('tier1_irreversible');

    const aliasPermWf = parseWorkflowYaml('.github/workflows/alias-perm.yml', [
      'name: Alias Perms',
      'on: [pull_request]',
      'x-perms: &p',
      '  id-token: write',
      'permissions: *p',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint src/',
    ].join('\n'));
    expect(classifyWorkflowHarm(aliasPermWf).tier).toBe('tier1_irreversible');

    const envFlowA = parseWorkflowYaml('.github/workflows/env-a.yml', [
      'name: Lint', 'on: [pull_request]', 'env: {', '  MODE: strict', '}',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/',
    ].join('\n'));
    const envFlowB = parseWorkflowYaml('.github/workflows/env-b.yml', [
      'name: Lint', 'on: [pull_request]', 'env: {', '  MODE: lax', '}',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/',
    ].join('\n'));
    expect(detectWorkflowBackstops(envFlowB, [envFlowA, envFlowB])).toEqual([]);
  });

  test('isPureLintWorkflow rejects quoted #, background &, process substitution <(, redirects, \\, and custom shell templates', () => {
    const cases = [
      'eslint --ignore-pattern " #tmp" && ./scripts/custom-gate.sh',
      'eslint . & ./scripts/custom-gate.sh',
      'shellcheck <(./scripts/emit-check.sh)',
      'eslint src/ > /tmp/out.txt',
      'eslint src/ \\\n&& ./scripts/custom-gate.sh',
    ];
    for (let i = 0; i < cases.length; i++) {
      const wf = parseWorkflowYaml('.github/workflows/unsafe-' + i + '.yml', [
        'name: Unsafe ' + i, 'on: [pull_request]', 'jobs:', '  lint:',
        '    runs-on: ubuntu-latest', '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: |',
        '          ' + cases[i]!.replace(/\n/g, '\n          '),
      ].join('\n'));
      expect(classifyWorkflowHarm(wf).tier).toBe('unknown');
    }

    const customShellStep = parseWorkflowYaml('.github/workflows/shell-step.yml', [
      'name: Custom Shell', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:',
      '      - shell: ./scripts/wrapper.sh {0}',
      '        run: eslint src/',
    ].join('\n'));
    expect(classifyWorkflowHarm(customShellStep).tier).toBe('unknown');

    const customShellWf = parseWorkflowYaml('.github/workflows/shell-wf.yml', [
      'name: Custom WF Shell', 'on: [pull_request]',
      'defaults:', '  run:', '    shell: ./scripts/wrapper.sh {0}',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/',
    ].join('\n'));
    expect(classifyWorkflowHarm(customShellWf).tier).toBe('unknown');
  });

  test('backstop signatures preserve run line boundaries, step.id, job.environment, container, services, permissions, shell & negation order', () => {
    const activeLint = parseWorkflowYaml('.github/workflows/b-active.yml', [
      'name: Lint', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:',
      '      - run: |',
      '          # run linter',
      '          eslint src/',
    ].join('\n'));
    const noopComment = parseWorkflowYaml('.github/workflows/a-noop.yml', [
      'name: Lint', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:',
      '      - run: "# run linter eslint src/"',
    ].join('\n'));
    expect(detectWorkflowBackstops(activeLint, [noopComment, activeLint])).toEqual([]);

    const twoCmds = parseWorkflowYaml('.github/workflows/b-two.yml', [
      'name: Lint', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:',
      '      - run: |', '          eslint src/', '          prettier --check .',
    ].join('\n'));
    const oneCmd = parseWorkflowYaml('.github/workflows/a-one.yml', [
      'name: Lint', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:',
      '      - run: eslint src/ prettier --check .',
    ].join('\n'));
    expect(detectWorkflowBackstops(twoCmds, [oneCmd, twoCmds])).toEqual([]);

    const baseJob = (extraJob: string, extraStep = '') => parseWorkflowYaml('.github/workflows/j.yml', [
      'name: Lint', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', extraJob,
      '    steps:', '      - run: eslint src/', extraStep,
    ].filter(Boolean).join('\n'));
    const clean = parseWorkflowYaml('.github/workflows/clean.yml', baseJob('').rawText);
    const variants = [
      parseWorkflowYaml('.github/workflows/v-env.yml', baseJob('    environment: staging').rawText),
      parseWorkflowYaml('.github/workflows/v-container.yml', baseJob('    container: node:22').rawText),
      parseWorkflowYaml('.github/workflows/v-services.yml', baseJob('    services:\n      db:\n        image: postgres:16').rawText),
      parseWorkflowYaml('.github/workflows/v-perms.yml', baseJob('    permissions:\n      contents: read').rawText),
      parseWorkflowYaml('.github/workflows/v-stepid.yml', baseJob('', '        id: lint_step').rawText),
      parseWorkflowYaml('.github/workflows/v-shell.yml', baseJob('', '        shell: sh').rawText),
    ];
    for (const v of variants) {
      expect(detectWorkflowBackstops(clean, [v, clean])).toEqual([]);
      expect(detectWorkflowBackstops(v, [clean, v])).toEqual([]);
    }

    // Negation order in paths filter: ["!docs/**", "**"] != ["**", "!docs/**"]
    const negA = parseWorkflowYaml('.github/workflows/neg-a.yml', [
      'name: Lint', 'on:', '  pull_request:', '    paths: ["!docs/**", "**"]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/',
    ].join('\n'));
    const negB = parseWorkflowYaml('.github/workflows/neg-b.yml', [
      'name: Lint', 'on:', '  pull_request:', '    paths: ["**", "!docs/**"]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/',
    ].join('\n'));
    expect(detectWorkflowBackstops(negB, [negA, negB])).toEqual([]);

    // Unrecognized trigger config key fails closed
    const extraKeyA = parseWorkflowYaml('.github/workflows/trig-a.yml', [
      'name: Lint', 'on:', '  pull_request:', '    custom-filter: [only-a]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/',
    ].join('\n'));
    const extraKeyB = parseWorkflowYaml('.github/workflows/trig-b.yml', [
      'name: Lint', 'on:', '  pull_request:', '    custom-filter: [only-b]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/',
    ].join('\n'));
    expect(detectWorkflowBackstops(extraKeyB, [extraKeyA, extraKeyB])).toEqual([]);
  });

  test('disabled live workflows never backstop active workflows, 3-workflow strict chain cites maximal retained workflow, and CI-06 is mixed not cache_effect', async () => {
    const repo = makeTempDir('ck-chain-disabled-');
    const mkLint = (triggers: string) => [
      'name: Lint', 'on: ' + triggers, 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint src/',
    ].join('\n');
    // Strict chain: a-sub < b-mid < c-sup
    writeFile(repo, '.github/workflows/a-sub.yml', mkLint('{ pull_request: { paths: [src/**] } }'));
    writeFile(repo, '.github/workflows/b-mid.yml', mkLint('[pull_request]'));
    writeFile(repo, '.github/workflows/c-sup.yml', mkLint('[pull_request, push]'));
    const rChain = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], rChain.io)).toBe(0);
    const chainRep = JSON.parse(rChain.out());
    const remA = chainRep.buckets.safe_to_simplify.find((c: any) => c.id === 'workflow:.github/workflows/a-sub.yml');
    const remB = chainRep.buckets.safe_to_simplify.find((c: any) => c.id === 'workflow:.github/workflows/b-mid.yml');
    expect(remA?.action.disposition).toBe('remove');
    expect(remA?.action.recipe).toContain('.github/workflows/c-sup.yml');
    expect(remA?.action.recipe).not.toContain('.github/workflows/b-mid.yml');
    expect(remB?.action.disposition).toBe('remove');
    expect(remB?.action.recipe).toContain('.github/workflows/c-sup.yml');
    expect(chainRep.buckets.safe_to_simplify.some((c: any) => c.id === 'workflow:.github/workflows/c-sup.yml')).toBe(false);
    // CI-06 (concurrency cancellation) on proven pure lint is mixed, NOT cache_effect
    const ci06 = chainRep.buckets.safe_to_simplify.find((c: any) => c.title.includes('(CI-06)'));
    expect(ci06).toBeDefined();
    expect(ci06.cost.savings_kind).toBe('mixed');

    // Disabled workflow sorting before active peer must NOT backstop or remove the active workflow
    const repo2 = makeTempDir('ck-disabled-live-');
    const dupLint = mkLint('[pull_request]');
    writeFile(repo2, '.github/workflows/a-old-lint.yml', dupLint);
    writeFile(repo2, '.github/workflows/b-active-lint.yml', dupLint);
    initGitRepo(repo2, { origin: 'https://github.com/acme/disabled-demo.git', commitDate: '2026-12-15T00:00:00Z' });
    const transport: HistoryTransport = {
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/disabled-demo') return { status: 200, data: { private: false, visibility: 'public', default_branch: 'main' }, headers: {} };
        if (apiPath.startsWith('repos/acme/disabled-demo/actions/workflows?')) {
          return {
            status: 200,
            data: {
              workflows: [
                { id: 1, name: 'Old Lint', path: '.github/workflows/a-old-lint.yml', state: 'disabled_manually' },
                { id: 2, name: 'Active Lint', path: '.github/workflows/b-active-lint.yml', state: 'active' },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/disabled-demo/pulls')) return { status: 200, data: [], headers: {} };
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
    };
    const rDis = makeIo(repo2, { transport, nowMs: () => Date.parse('2026-12-16T12:00:00Z'), env: { GSTACK_STATE_ROOT: path.join(repo2, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo2, '--live', '--repo', 'acme/disabled-demo', '--json', '--no-cache', '--today', '2026-12-16'], rDis.io)).toBe(0);
    const disRep = JSON.parse(rDis.out());
    expect(disRep.buckets.safe_to_simplify.some((c: any) => c.id === 'workflow:.github/workflows/b-active-lint.yml')).toBe(false);
    const remDisabled = disRep.buckets.safe_to_simplify.find((c: any) => c.id === 'workflow:.github/workflows/a-old-lint.yml');
    expect(remDisabled?.action.disposition).toBe('remove');
    expect(remDisabled?.action.recipe).toContain('.github/workflows/b-active-lint.yml');
  });

  test('git-backed --public-safe --json redacts commit-subject emails, paths, and links inside original_failure_context and fence_axes', async () => {
    const repo = makeTempDir('ck-git-pubsafe-');
    writeFile(repo, '.github/workflows/sec.yml', [
      'name: Sec', 'on: [pull_request]', 'jobs:', '  s:',
      '    runs-on: ubuntu-latest', '    steps:', '      - run: gitleaks detect',
    ].join('\n'));
    initGitRepo(repo, {
      origin: 'https://github.com/acme/pubsafe.git',
      commitDate: '2026-12-15T00:00:00Z',
      commitMessage: 'fix: leak by dev@private.example from /Users/alice/work [doc](https://internal.example) @secretuser',
    });
    const r = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--public-safe', '--json', '--today', '2026-12-16'], r.io)).toBe(0);
    const raw = r.out();
    const rep = JSON.parse(raw);
    expect(raw).not.toContain('dev@private.example');
    expect(raw).not.toContain('/Users/alice/work');
    expect(raw).not.toContain('[doc](https://internal.example)');
    const sec = rep.buckets.protected.find((c: any) => c.id === 'workflow:.github/workflows/sec.yml');
    expect(sec.original_failure_context).toContain('[REDACTED-pii.email]');
    expect(sec.original_failure_context).toContain('[REDACTED-internal.user_path]');
    expect(sec.original_failure_context).toContain('`@secretuser`');
    expect(sec.fence_axes.worst_credible_harm).toBeDefined();
  });

  test('needs dependency resolution refuses REMOVE when backstop needed job is gated on push or differs, and handles cyclic needs safely', async () => {
    const repo = makeTempDir('ck-needs-dep-');
    writeFile(repo, '.github/workflows/lint-a.yml', [
      'name: PR Lint',
      'on: [pull_request]',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint .',
      '  lint:',
      '    needs: build',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint src/',
    ].join('\n'));
    writeFile(repo, '.github/workflows/lint-b.yml', [
      'name: Deploy And Lint',
      'on: [pull_request, push]',
      'jobs:',
      '  alpha:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint .',
      '  build:',
      "    if: github.event_name == 'push'",
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: ./deploy.sh',
      '  lint:',
      '    needs: build',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint src/',
    ].join('\n'));
    const r = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], r.io)).toBe(0);
    const rep = JSON.parse(r.out());
    expect(rep.buckets.safe_to_simplify.some((c: any) => c.id === 'workflow:.github/workflows/lint-a.yml')).toBe(false);

    // Cycle-guard test across TWO distinct workflow files so extractJobSignature actually traverses the cycle
    const cycYaml = [
      'name: Cycle', 'on: [pull_request]', 'jobs:',
      '  a:', '    needs: b', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .',
      '  b:', '    needs: a', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/',
    ].join('\n');
    const cyc1 = parseWorkflowYaml('.github/workflows/cyc1.yml', cycYaml);
    const cyc2 = parseWorkflowYaml('.github/workflows/cyc2.yml', cycYaml);
    expect(detectWorkflowBackstops(cyc1, [cyc1, cyc2])).toEqual([]);

    // 25-job cyclic ladder must finish in O(V+E) without exponential CPU blowup
    const ladderLines = ['name: Ladder', 'on: [pull_request]', 'jobs:'];
    for (let i = 0; i < 25; i++) {
      const next1 = 'j' + ((i + 1) % 25);
      const next2 = 'j' + ((i + 2) % 25);
      ladderLines.push('  j' + i + ':', '    needs: [' + next1 + ', ' + next2 + ']', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .');
    }
    const lad1 = parseWorkflowYaml('.github/workflows/lad1.yml', ladderLines.join('\n'));
    const lad2 = parseWorkflowYaml('.github/workflows/lad2.yml', ladderLines.join('\n'));
    const tLad = Date.now();
    expect(detectWorkflowBackstops(lad1, [lad1, lad2])).toEqual([]);
    expect(Date.now() - tLad).toBeLessThan(200);
  });

  test('Pass 7 security regressions: rejects traversal git origin on --live with 0 transport calls and handles committed file named toString', async () => {
    const repo = makeTempDir('ck-p7-sec-');
    writeFile(repo, '.github/workflows/lint.yml', 'name: Lint\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: eslint .\n');
    writeFile(repo, 'toString', 'prototype-key filename test\n');
    initGitRepo(repo, { origin: 'git@github.com:../user', commitDate: '2026-12-15T00:00:00Z' });

    // Offline audit must not crash on committed file named toString
    const rOff = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], rOff.io)).toBe(0);

    // --live without --repo must reject traversal origin BEFORE calling transport
    let transportCalls = 0;
    const rLive = makeIo(repo, {
      transport: {
        async getJson() {
          transportCalls++;
          return { status: 200, data: {}, headers: {} };
        },
      },
      env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') },
    });
    expect(await complexityKillerMain(['--root', repo, '--live', '--no-cache', '--json', '--today', '2026-12-16'], rLive.io)).toBe(2);
    expect(transportCalls).toBe(0);
    expect(rLive.err()).toContain('COMPLEXITY_KILLER_USAGE');
  });

  test('Pass 5 hardening: 12-level diamond DAG finishes fast without OOM, prototype needs/shadowed toString/valueOf do not throw, [null] != [], and indentation/concurrency/timeout/if:false/environment/windows-shell/tag-only push all fail closed', async () => {
    // 1. 12-level diamond needs DAG finishes cleanly and quickly via SHA-256 + memo
    const diamondLines = ['name: Diamond', 'on: [pull_request]', 'jobs:'];
    diamondLines.push('  l0a:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .');
    diamondLines.push('  l0b:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .');
    for (let i = 1; i <= 12; i++) {
      const prev = '[l' + (i - 1) + 'a, l' + (i - 1) + 'b]';
      diamondLines.push('  l' + i + 'a:', '    needs: ' + prev, '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/');
      diamondLines.push('  l' + i + 'b:', '    needs: ' + prev, '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint src/');
    }
    const d1 = parseWorkflowYaml('.github/workflows/d1.yml', diamondLines.join('\n'));
    const d2 = parseWorkflowYaml('.github/workflows/d2.yml', diamondLines.join('\n'));
    const t0 = Date.now();
    expect(detectWorkflowBackstops(d1, [d1, d2]).length).toBe(1);
    expect(Date.now() - t0).toBeLessThan(2000);

    // 2. Prototype needs keys & shadowed toString/valueOf mappings never throw; [null] != []
    const protoWf1 = parseWorkflowYaml('.github/workflows/p1.yml', 'name: P\non: [pull_request]\njobs:\n  a:\n    needs: [constructor, toString]\n    runs-on: ubuntu-latest\n    steps:\n      - run: eslint .\n');
    const protoWf2 = parseWorkflowYaml('.github/workflows/p2.yml', protoWf1.rawText);
    expect(() => detectWorkflowBackstops(protoWf1, [protoWf1, protoWf2])).not.toThrow();

    const shadowedPerms = parseWorkflowYaml('.github/workflows/shadow.yml', [
      'name: Shadow', 'on:', '  pull_request:', '    paths:', '      - { toString: null, valueOf: null }',
      'permissions:', '  contents:', '    toString: null', '    valueOf: null',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(() => classifyWorkflowHarm(shadowedPerms)).not.toThrow();

    const matNull = parseWorkflowYaml('.github/workflows/m1.yml', 'name: M\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        target: [null]\n    steps:\n      - run: eslint .\n');
    const matEmpty = parseWorkflowYaml('.github/workflows/m2.yml', 'name: M\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        target: []\n    steps:\n      - run: eslint .\n');
    expect(detectWorkflowBackstops(matNull, [matNull, matEmpty])).toEqual([]);

    // 3. Multiline quoted #, bare CR, pwsh/cmd, windows-latest omitted shell, and if: false stay UNKNOWN (never tier2) and never backstop active workflows
    const mlQuoted = parseWorkflowYaml('.github/workflows/mlq.yml', 'name: MLQ\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          eslint "a\n          # " && ./gate.sh\n');
    expect(classifyWorkflowHarm(mlQuoted).tier).toBe('unknown');

    const pwshWf = parseWorkflowYaml('.github/workflows/pwsh.yml', 'name: PW\non: [pull_request]\njobs:\n  a:\n    runs-on: windows-latest\n    steps:\n      - run: eslint .\n');
    expect(classifyWorkflowHarm(pwshWf).tier).toBe('unknown');

    const cmdWf = parseWorkflowYaml('.github/workflows/cmd.yml', 'name: CMD\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - shell: cmd\n        run: |\n          #gate.bat\n          eslint .\n');
    expect(classifyWorkflowHarm(cmdWf).tier).toBe('unknown');

    const bareCrWf = parseWorkflowYaml('.github/workflows/cr.yml', 'name: CR\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "eslint .\\r./gate.sh"\n');
    expect(classifyWorkflowHarm(bareCrWf).tier).toBe('unknown');

    const realLint = parseWorkflowYaml('.github/workflows/z-real.yml', 'name: Lint\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - shell: bash\n        run: eslint .\n');
    expect(classifyWorkflowHarm(realLint).tier).toBe('tier2_reversible');

    const disabledJob = parseWorkflowYaml('.github/workflows/a-dis-job.yml', 'name: Lint\non: [pull_request]\njobs:\n  a:\n    if: false\n    runs-on: ubuntu-latest\n    steps:\n      - shell: bash\n        run: eslint .\n');
    const disabledStep = parseWorkflowYaml('.github/workflows/a-dis-step.yml', 'name: Lint\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - if: false\n        shell: bash\n        run: eslint .\n');
    expect(classifyWorkflowHarm(disabledJob).tier).toBe('unknown');
    expect(classifyWorkflowHarm(disabledStep).tier).toBe('unknown');
    expect(detectWorkflowBackstops(realLint, [realLint, disabledJob, disabledStep])).toEqual([]);

    // 4. Numeric environment triggers Tier-1; environment.url, concurrency, timeout-minutes, outputs, job defaults shell, and indentation preserve distinction
    const numEnv = parseWorkflowYaml('.github/workflows/numenv.yml', 'name: NumEnv\non: [pull_request]\njobs:\n  a:\n    environment: 2026\n    runs-on: ubuntu-latest\n    steps:\n      - run: eslint .\n');
    expect(classifyWorkflowHarm(numEnv).tier).toBe('tier1_irreversible');

    const envUrlA = parseWorkflowYaml('.github/workflows/eu-a.yml', 'name: E\non: [pull_request]\njobs:\n  a:\n    environment:\n      name: staging\n      url: https://a.example\n    runs-on: ubuntu-latest\n    steps:\n      - run: eslint .\n');
    const envUrlB = parseWorkflowYaml('.github/workflows/eu-b.yml', envUrlA.rawText.replace('a.example', 'b.example'));
    expect(detectWorkflowBackstops(envUrlA, [envUrlA, envUrlB])).toEqual([]);

    const noCancel = parseWorkflowYaml('.github/workflows/nc.yml', 'name: L\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n    steps:\n      - run: eslint .\n');
    const cancelsFast = parseWorkflowYaml('.github/workflows/cf.yml', 'name: L\non: [pull_request]\nconcurrency:\n  group: g\n  cancel-in-progress: true\njobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 1\n    steps:\n      - run: eslint .\n');
    expect(detectWorkflowBackstops(noCancel, [noCancel, cancelsFast])).toEqual([]);

    const indentA = parseWorkflowYaml('.github/workflows/ia.yml', 'name: I\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - shell: python\n        run: |\n          if True:\n            print(1)\n');
    const indentB = parseWorkflowYaml('.github/workflows/ib.yml', 'name: I\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - shell: python\n        run: |\n          if True:\n          print(1)\n');
    expect(detectWorkflowBackstops(indentA, [indentA, indentB])).toEqual([]);

    const jobDefShellBad = parseWorkflowYaml('.github/workflows/jds.yml', 'name: JDS\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        shell: ./wrap.sh {0}\n    steps:\n      - run: eslint .\n');
    expect(classifyWorkflowHarm(jobDefShellBad).tier).toBe('unknown');

    const outA = parseWorkflowYaml('.github/workflows/oa.yml', 'name: O\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    outputs:\n      x: "1"\n    steps:\n      - run: eslint .\n');
    const outB = parseWorkflowYaml('.github/workflows/ob.yml', 'name: O\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    outputs:\n      x: "2"\n    steps:\n      - run: eslint .\n');
    expect(detectWorkflowBackstops(outA, [outA, outB])).toEqual([]);

    // 5. Tag-only push ({ tags: ["v*"] }) does NOT backstop { branches: [main], tags: ["v*"] }
    const branchAndTag = parseWorkflowYaml('.github/workflows/bt.yml', 'name: L\non:\n  push:\n    branches: [main]\n    tags: ["v*"]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: eslint .\n');
    const tagOnly = parseWorkflowYaml('.github/workflows/to.yml', 'name: L\non:\n  push:\n    tags: ["v*"]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: eslint .\n');
    expect(detectWorkflowBackstops(branchAndTag, [branchAndTag, tagOnly])).toEqual([]);

    // 6. Live allowlist & truncation lock: deleted workflow or deadline-truncated live list NEVER unlocks REMOVE
    const repo = makeTempDir('ck-live-allowlist-');
    const dup = 'name: Dup\non: [pull_request]\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: eslint .\n';
    writeFile(repo, '.github/workflows/a-deleted.yml', dup);
    writeFile(repo, '.github/workflows/b-active.yml', dup);
    initGitRepo(repo, { origin: 'https://github.com/acme/del-demo.git', commitDate: '2026-12-15T00:00:00Z' });
    const delTransport: HistoryTransport = {
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/del-demo') return { status: 200, data: { private: false, visibility: 'public', default_branch: 'main' }, headers: {} };
        if (apiPath.startsWith('repos/acme/del-demo/actions/workflows?')) {
          return {
            status: 200,
            data: {
              workflows: [
                { id: 1, name: 'Deleted', path: '.github/workflows/a-deleted.yml', state: 'deleted' },
                { id: 2, name: 'Active', path: '.github/workflows/b-active.yml', state: 'active' },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/del-demo/pulls')) return { status: 200, data: [], headers: {} };
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
    };
    const rDel = makeIo(repo, { transport: delTransport, nowMs: () => Date.parse('2026-12-16T12:00:00Z'), env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/del-demo', '--json', '--no-cache', '--today', '2026-12-16'], rDel.io)).toBe(0);
    const delRep = JSON.parse(rDel.out());
    expect(delRep.buckets.safe_to_simplify.some((c: any) => c.id === 'workflow:.github/workflows/b-active.yml')).toBe(false);

    // Truncated live run (--deadline-s expired) must NEVER unlock backstop REMOVE
    let tNow = Date.parse('2026-12-16T12:00:00Z');
    const rTrunc = makeIo(repo, { transport: delTransport, nowMs: () => { tNow += 60_000; return tNow; }, env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/del-demo', '--deadline-s', '5', '--allow-partial', '--json', '--no-cache', '--today', '2026-12-16'], rTrunc.io)).toBe(0);
    const truncRep = JSON.parse(rTrunc.out());
    expect(truncRep.buckets.safe_to_simplify.filter((c: any) => c.action.disposition === 'remove')).toEqual([]);
  });
});

describe('Step 11 adversarial regressions: JSON leaf redaction, public-safe PEM fail-closed, and static CI live cost attribution', () => {
  test('--json redacts leaf strings cleanly on /Users/*, /home/* repo_root and trailing localhost URLs without failing closed', () => {
    const sample = JSON.stringify({
      repo_root: '/Users/alice/src/gstack',
      home_linux: '/home/runner/work/my-app/my-app',
      summary: 'check http://localhost:3000/health',
    });
    const out = applyFailClosedRedaction(sample, 'json', false);
    const parsed = JSON.parse(out);
    expect(parsed.repo_root).toBe('/Users/alice/src/gstack');
    expect(parsed.home_linux).toContain('[REDACTED-internal.user_path]');
    expect(parsed.summary).toContain('[REDACTED-internal.url_private]');

    // Object keys, PEM keys, key-value/proximity secrets, numeric PII, repo_root username tokens & nested repo_root
    const gh = 'ghp_' + 'a1b2c3d4e5f6'.repeat(3);
    const pem = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
    const aws = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYz9K2mP7qR4';
    expect(applyFailClosedRedaction(JSON.stringify({ [gh]: 'ok' }), 'json', false)).not.toContain(gh);
    expect(() => applyFailClosedRedaction(JSON.stringify({ [pem]: 'body' }), 'json', true)).toThrow(ComplexityKillerError);
    expect(applyFailClosedRedaction(JSON.stringify({ aws_secret_access_key: aws }), 'json', false)).not.toContain(aws);
    expect(applyFailClosedRedaction(JSON.stringify({ card: 4532015112830366 }), 'json', false)).not.toContain('4532015112830366');
    expect(applyFailClosedRedaction(JSON.stringify({ repo_root: '/home/' + gh + '/repo' }), 'json', false)).not.toContain(gh);
    const nested = JSON.parse(applyFailClosedRedaction(JSON.stringify({ nested: { repo_root: '/home/alice/repo' } }), 'json', false));
    expect(nested.nested.repo_root).toContain('[REDACTED-internal.user_path]');

    // repo_root is still scanned in JSON proximity context and has zero placeholder collisions
    const outAwsProx = applyFailClosedRedaction(JSON.stringify({ aws_secret_access_key: 'hint', repo_root: '/home/alice/' + aws }), 'json', false);
    expect(outAwsProx).not.toContain(aws);
    expect(JSON.parse(outAwsProx).repo_root).toContain('/home/alice/');
    const outCol = JSON.parse(applyFailClosedRedaction(JSON.stringify({ x: '__CK_LOCAL_REPO_ROOT__', repo_root: '/Users/alice/repo' }), 'json', false));
    expect(outCol.x).toBe('__CK_LOCAL_REPO_ROOT__');
    expect(outCol.repo_root).toBe('/Users/alice/repo');

    // sanitizeReportForPublic preserves unrelated [REDACTED-internal.user_path] markers even when repo_root was redacted
    const fakeRep = analyzeEvidence({
      repoRoot: '[REDACTED-internal.user_path]', today: '2026-12-16', mode: 'offline', sources: [],
      worktree: { workflows: [], workflowsDiscovered: 0, workflowsFailed: [], scriptFiles: [], skippedScripts: [] },
      staticFindings: [], prose: null, hooks: [],
      git: { insideWorkTree: false, shallow: false, auditedSha: null, revertsCount: null, churnByPath: {}, recentCommitsByPath: {}, commitSubjectsBySha: {}, provenance: 'unknown' },
      reviews: { available: false, stateRoot: null, slug: null, reviewPassCount: 0, multiRoundBranchCount: 0, zeroFindingSpecialistPasses: 0, stoppedPasses: 0, friction: [] },
      liveCi: { mode: 'offline', repo: null, visibility: 'unknown', coverage: 'offline', truncated: false, truncationFlags: [], runtime: null, workflowStats: {} },
    }, parseArgs([], '/empty').opts);
    fakeRep.warnings.push('see [REDACTED-internal.user_path]');
    const pub1 = sanitizeReportForPublic(fakeRep);
    expect(pub1.repo_root).toBe('[repo]');
    expect(pub1.warnings[0]).toContain('[REDACTED-internal.user_path]');
    const pub2 = sanitizeReportForPublic(fakeRep, '/Users/alice/src/gstack');
    expect(pub2.repo_root).toBe('[repo]');
    expect(pub2.warnings[0]).toContain('[REDACTED-internal.user_path]');
  });

  test('--public-safe withholds report fail-closed (exit 2) when raw report contains PEM marker + adjacent base64 key body', async () => {
    const repo = makeTempDir('ck-pubsafe-pem-');
    const pemMarker = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
    const fakeBody = 'MIIEpAIBAAKCAQEA1234567890abcdefghijklmnopqrstuvwxyz';
    writeFile(repo, '.github/workflows/lint.yml', [
      'name: ' + pemMarker,
      'on: [pull_request]',
      'jobs:',
      '  lint:',
      '    name: ' + fakeBody,
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: ./scripts/custom.sh',
    ].join('\n'));
    const r = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--public-safe', '--json', '--today', '2026-12-16'], r.io)).toBe(2);
    expect(r.out()).toBe('');
    expect(r.err()).toContain('COMPLEXITY_KILLER_REDACTION_FAILED');
    expect(r.err()).not.toContain(fakeBody);
  });

  test('live static CI-10 finding does not stamp total workflow USD as measured finding cost or outrank duplicate REMOVE', async () => {
    const repo = makeTempDir('ck-static-usd-');
    const dupLint = [
      'name: Dup Lint', 'on: [pull_request]', 'jobs:', '  lint:',
      '    runs-on: ubuntu-latest', '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:', '          fetch-depth: 0',
      '      - run: eslint .',
    ].join('\n');
    writeFile(repo, '.github/workflows/lint-a.yml', dupLint);
    writeFile(repo, '.github/workflows/lint-b.yml', dupLint);
    initGitRepo(repo, { origin: 'https://github.com/acme/cost-demo.git', commitDate: '2026-12-15T00:00:00Z' });
    const transport: HistoryTransport = {
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/cost-demo') return { status: 200, data: { private: true, visibility: 'private', default_branch: 'main' }, headers: {} };
        if (apiPath.startsWith('repos/acme/cost-demo/actions/workflows?')) {
          return {
            status: 200,
            data: {
              workflows: [
                { id: 1, name: 'Dup Lint', path: '.github/workflows/lint-a.yml', state: 'active' },
                { id: 2, name: 'Dup Lint', path: '.github/workflows/lint-b.yml', state: 'active' },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/cost-demo/actions/workflows/2/runs')) {
          return {
            status: 200,
            data: {
              total_count: 1,
              workflow_runs: [{
                id: 901, workflow_id: 2, name: 'Dup Lint', path: '.github/workflows/lint-b.yml',
                event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
                head_sha: 'aaaa1111bbbb2222', head_branch: 'feat/x',
                created_at: '2026-12-15T10:00:00Z', run_started_at: '2026-12-15T10:00:00Z', updated_at: '2026-12-15T10:20:00Z',
              }],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/cost-demo/actions/runs/901/attempts/1/jobs')) {
          return {
            status: 200,
            data: {
              jobs: [{
                id: 9901, name: 'lint', status: 'completed', conclusion: 'success',
                started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:20:00Z',
                labels: ['ubuntu-latest-8-cores'], steps: [],
              }],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/cost-demo/pulls')) return { status: 200, data: [], headers: {} };
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
    };
    const r = makeIo(repo, { transport, nowMs: () => Date.parse('2026-12-16T12:00:00Z'), env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/cost-demo', '--json', '--no-cache', '--today', '2026-12-16'], r.io)).toBe(0);
    const rep = JSON.parse(r.out());
    const ci10 = rep.buckets.safe_to_simplify.find((c: any) => c.id.includes('CI-10:') && c.action.target.includes('lint-b.yml'));
    expect(ci10).toBeDefined();
    expect(ci10.cost.estimated_usd).toBeNull();
    expect(ci10.cost.provenance).toBe('structural_zero_harm');
    expect(ci10.cost.summary).toContain('$0.44 paid_runner, 20.0 total min');
    // Full duplicate REMOVE (with measured positive paid USD) MUST outrank static CI-10 in headline!
    expect(rep.headline?.id).toBe('workflow:.github/workflows/lint-b.yml');
    expect(rep.headline?.action.disposition).toBe('remove');
    expect(rep.headline?.cost.estimated_usd).toBeGreaterThan(0);
    expect(rep.headline?.cost.billing_basis).toBe('paid_runner');
  });

  test('unsampled live workflow (sampledRuns === 0 under --max-job-calls 1 --allow-partial) never claims $0 measured public_free', async () => {
    const repo = makeTempDir('ck-unsampled-');
    writeFile(repo, '.github/workflows/wf-a.yml', 'name: A\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./a.sh\n');
    writeFile(repo, '.github/workflows/wf-b.yml', 'name: B\non: [pull_request]\njobs:\n  b:\n    runs-on: macos-14\n    steps:\n      - run: ./b.sh\n');
    initGitRepo(repo, { origin: 'https://github.com/acme/unsampled-demo.git', commitDate: '2026-12-15T00:00:00Z' });
    const transport: HistoryTransport = {
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/unsampled-demo') return { status: 200, data: { private: false, visibility: 'public', default_branch: 'main' }, headers: {} };
        if (apiPath.startsWith('repos/acme/unsampled-demo/actions/workflows?')) {
          return {
            status: 200,
            data: {
              workflows: [
                { id: 1, name: 'A', path: '.github/workflows/wf-a.yml', state: 'active' },
                { id: 2, name: 'B', path: '.github/workflows/wf-b.yml', state: 'active' },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/unsampled-demo/actions/workflows/1/runs')) {
          return {
            status: 200,
            data: {
              total_count: 2,
              workflow_runs: [
                {
                  id: 101, workflow_id: 1, name: 'A', path: '.github/workflows/wf-a.yml',
                  event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
                  head_sha: '1111aaaa2222bbbb', head_branch: 'main',
                  created_at: '2026-12-15T12:00:00Z', run_started_at: '2026-12-15T12:00:00Z', updated_at: '2026-12-15T12:05:00Z',
                },
                {
                  id: 102, workflow_id: 1, name: 'A', path: '.github/workflows/wf-a.yml',
                  event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
                  head_sha: '2222bbbb3333cccc', head_branch: 'main',
                  created_at: '2026-12-15T11:00:00Z', run_started_at: '2026-12-15T11:00:00Z', updated_at: '2026-12-15T11:05:00Z',
                },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/unsampled-demo/actions/workflows/2/runs')) {
          return {
            status: 200,
            data: {
              total_count: 1,
              workflow_runs: [
                {
                  id: 201, workflow_id: 2, name: 'B', path: '.github/workflows/wf-b.yml',
                  event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
                  head_sha: '3333cccc4444dddd', head_branch: 'main',
                  created_at: '2026-12-15T10:00:00Z', run_started_at: '2026-12-15T10:00:00Z', updated_at: '2026-12-15T10:10:00Z',
                },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/unsampled-demo/actions/runs/101/attempts/1/jobs') || apiPath.startsWith('repos/acme/unsampled-demo/actions/runs/102/attempts/1/jobs')) {
          return {
            status: 200,
            data: {
              jobs: [{
                id: 5001, name: 'a', status: 'completed', conclusion: 'success',
                started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:05:00Z',
                labels: ['ubuntu-latest'], steps: [],
              }],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/unsampled-demo/pulls')) return { status: 200, data: [], headers: {} };
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
    };
    const r = makeIo(repo, { transport, nowMs: () => Date.parse('2026-12-16T12:00:00Z'), env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/unsampled-demo', '--max-job-calls', '1', '--allow-partial', '--json', '--no-cache', '--today', '2026-12-16'], r.io)).toBe(0);
    const rep = JSON.parse(r.out());
    const wfB = rep.buckets.needs_evidence.find((c: any) => c.id === 'workflow:.github/workflows/wf-b.yml');
    expect(wfB).toBeDefined();
    expect(wfB.cost.estimated_usd).toBeNull();
    expect(wfB.cost.machine_minutes).toBeNull();
    expect(wfB.cost.provenance).not.toBe('measured');
    expect(wfB.cost.billing_basis).not.toBe('public_free');
  });
});

describe('p12 redaction, file-addressed trigger, Tier-1/pure-lint, cross-host prose, CLI & JSONL regressions', () => {
  test('default non-public stdout/--out redaction scrubs Basic/Proxy/short-Bearer/URL credentials while failing closed on PEM keys', () => {
    const basicHdr = 'Authorization: ' + 'Basic ' + Buffer.from('alice:secretpw').toString('base64');
    const proxyHdr = 'Proxy-Authorization: ' + 'Basic ' + Buffer.from('proxy:pw123').toString('base64');
    const shortBearer = 'Authorization: ' + 'Bearer ' + 'abcdef123456';
    const urlCred = 'https://' + 'tok987654' + '@10.0.0.1/api';

    const jsonIn = JSON.stringify({
      repo_root: '/home/dev/demo-repo',
      warnings: [basicHdr, proxyHdr, shortBearer, urlCred],
    }) + '\n';
    const jsonOut = applyFailClosedRedaction(jsonIn, 'json', false);
    const parsed = JSON.parse(jsonOut);
    expect(parsed.repo_root).toBe('/home/dev/demo-repo');
    expect(jsonOut).not.toContain('alice:secretpw');
    expect(jsonOut).not.toContain(Buffer.from('alice:secretpw').toString('base64'));
    expect(jsonOut).not.toContain(Buffer.from('proxy:pw123').toString('base64'));
    expect(jsonOut).not.toContain('abcdef123456');
    expect(jsonOut).not.toContain('tok987654');

    const mdOut = applyFailClosedRedaction(basicHdr + '\n' + shortBearer + '\n' + urlCred, 'markdown', false);
    expect(mdOut).not.toContain(Buffer.from('alice:secretpw').toString('base64'));
    expect(mdOut).not.toContain('abcdef123456');
    expect(mdOut).not.toContain('tok987654');

    const pemPayload = '-----BEGIN ' + 'RSA PRIVATE KEY-----\n' + 'QUFBQUFBQUFBQUFBQUFB'.repeat(4) + '\n-----END ' + 'RSA PRIVATE KEY-----';
    expect(() => applyFailClosedRedaction(JSON.stringify({ msg: pemPayload }), 'json', false)).toThrow();
  });

  test('JSON internal error envelope scrubs token-shaped trace_path', async () => {
    const repo = makeTempDir('ck-trace-scrub-');
    const stateRoot = makeTempDir('ck-trace-state-');
    const fakeTok = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';
    const throwingTransport: HistoryTransport = {
      async getJson() { throw new Error('boom unexpected'); },
    };
    const r = makeIo(repo, {
      transport: throwingTransport,
      env: { GSTACK_STATE_ROOT: stateRoot, GSTACK_PROJECT_SLUG: fakeTok },
    });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/boom', '--json', '--today', '2026-12-16'], r.io)).toBe(70);
    const errEnv = JSON.parse(r.err());
    expect(errEnv.code).toBe('COMPLEXITY_KILLER_INTERNAL');
    expect(r.err()).not.toContain(fakeTok);
    if (errEnv.trace_path) expect(errEnv.trace_path).not.toContain(fakeTok);
  });

  test('workflow_call and workflow_dispatch never backstop peer files, caller/workflow_run refs block REMOVE, and CI-06 on workflow_call stays UNKNOWN', async () => {
    const repo = makeTempDir('ck-file-addressed-');
    const callWf = [
      'name: Lint2',
      'on:',
      '  pull_request:',
      '  workflow_call:',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: tsc --noEmit',
    ].join('\n');
    writeFile(repo, '.github/workflows/call-a.yml', callWf.replace('name: Lint2', 'name: Lint1'));
    writeFile(repo, '.github/workflows/call-b.yml', callWf);

    const dispWf = [
      'name: Manual Lint',
      'on: [workflow_dispatch]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: tsc --noEmit',
    ].join('\n');
    writeFile(repo, '.github/workflows/disp-a.yml', dispWf);
    writeFile(repo, '.github/workflows/disp-b.yml', dispWf);

    const prDup = [
      'name: TargetNamed',
      'on: [pull_request]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint .',
    ].join('\n');
    writeFile(repo, '.github/workflows/pr-a.yml', prDup.replace('name: TargetNamed', 'name: PrimaryNamed'));
    writeFile(repo, '.github/workflows/pr-b.yml', prDup);
    writeFile(repo, '.github/workflows/after.yml', [
      'name: After',
      'on:',
      '  workflow_run:',
      '    workflows: ["TargetNamed"]',
      '    types: [completed]',
      'jobs:',
      '  notify:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo done',
    ].join('\n'));

    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], run.io)).toBe(0);
    const rep = JSON.parse(run.out());
    const removals = rep.buckets.safe_to_simplify.filter((c: any) => c.action.disposition === 'remove');
    expect(removals.some((c: any) => c.action.target.includes('call-b.yml'))).toBe(false);
    expect(removals.some((c: any) => c.action.target.includes('disp-b.yml'))).toBe(false);
    expect(removals.some((c: any) => c.action.target.includes('pr-b.yml'))).toBe(false);
    expect(rep.buckets.safe_to_simplify.some((c: any) => c.id.includes('CI-06:') && c.action.target.includes('call-'))).toBe(false);
  });

  test('release/deployment triggers, contents/packages/attestations:write, step.with script, and opaque package.json run scripts fail closed', () => {
    const relWf = parseWorkflowYaml('.github/workflows/rel.yml', [
      'name: Tag Check', 'on: [release]',
      'permissions:', '  contents: write', '  packages: write',
      'jobs:', '  check:', '    runs-on: ubuntu-latest',
      '    steps:', '      - run: tsc --noEmit',
    ].join('\n'));
    expect(classifyWorkflowHarm(relWf).tier).toBe('tier1_irreversible');

    const attWf = parseWorkflowYaml('.github/workflows/att.yml', [
      'name: Attest', 'on: [pull_request]',
      'permissions:', '  attestations: write',
      'jobs:', '  check:', '    runs-on: ubuntu-latest',
      '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(attWf).tier).toBe('tier1_irreversible');

    const ghScriptWf = parseWorkflowYaml('.github/workflows/gh-script.yml', [
      'name: Bot Check', 'on: [pull_request]',
      'jobs:', '  bot:', '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/github-script@v7',
      '        with:', '          script: "run deploy check"',
    ].join('\n'));
    expect(classifyWorkflowHarm(ghScriptWf).tier).toBe('tier1_irreversible');

    const opaquePkgRun = parseWorkflowYaml('.github/workflows/opaque-pkg.yml', [
      'name: Opaque Script', 'on: [pull_request]',
      'jobs:', '  check:', '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: bun run typecheck',
    ].join('\n'));
    expect(classifyWorkflowHarm(opaquePkgRun).tier).toBe('unknown');

    const cacheLintWf = parseWorkflowYaml('.github/workflows/cache-lint.yml', [
      'name: Cached Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - uses: actions/cache@v4',
      '        with:', '          key: eslint-1', '          path: .cache', '          restore-keys: eslint-',
      '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(cacheLintWf).tier).toBe('tier2_reversible');
  });

  test('cross-host CLAUDE.md/AGENTS.md DUPLICATE_BLOCK stays UNKNOWN, prose provenance is never measured, scoped files have null always_on_tokens, and same-line STALE_REPO_PATH IDs do not collide', async () => {
    const repo = makeTempDir('ck-prose-cross-host-');
    const sharedSafety = [
      '## Safety Invariants',
      '- Never force push to main or rewrite published history.',
      '- Never commit secrets, API keys, or private credentials.',
      '- Always ask before deleting production databases or buckets.',
      '- Verify every migration rollback before deploying to production.',
      '- Run redaction checks before posting logs externally.',
    ].join('\n');
    const uniqueA = Array.from({ length: 30 }, (_, i) => '- Unique AGENTS operational note number ' + i + ' for codex agents.').join('\n');
    const uniqueC = Array.from({ length: 30 }, (_, i) => '- Unique CLAUDE operational note number ' + i + ' for claude code.').join('\n');
    writeFile(repo, 'AGENTS.md', '# Agents\n' + uniqueA + '\n' + sharedSafety + '\n');
    writeFile(repo, 'CLAUDE.md', '# Claude\n' + uniqueC + '\n' + sharedSafety + '\n');
    writeFile(repo, 'packages/sub/AGENTS.md', '# Sub\nSee missing files `src/ghost-one.ts` and `src/ghost-two.ts` on the same line.\n');

    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], run.io)).toBe(0);
    const rep = JSON.parse(run.out());

    expect(rep.buckets.safe_to_simplify.some((c: any) => c.id.includes('DUPLICATE_BLOCK'))).toBe(false);
    const dupUnk = rep.buckets.needs_evidence.find((c: any) => c.id.includes('DUPLICATE_BLOCK'));
    expect(dupUnk).toBeDefined();
    expect(dupUnk.fence_disposition).toBe('UNKNOWN');
    expect(dupUnk.cost.provenance).not.toBe('measured');

    const staleCands = rep.buckets.safe_to_simplify.filter((c: any) => c.id.includes('STALE_REPO_PATH'));
    expect(staleCands.length).toBeGreaterThanOrEqual(2);
    expect(new Set(staleCands.map((c: any) => c.id)).size).toBe(staleCands.length);
    for (const sc of staleCands) {
      expect(sc.cost.provenance).not.toBe('measured');
      expect(sc.cost.always_on_tokens).toBeNull();
    }
  });

  test('CLI rejects --json/--format conflict in both orders, rejects option-like missing values, resolves relative --out against io.cwd(), and ignores null/primitive JSONL lines', async () => {
    expect(() => parseArgs(['--json', '--format', 'markdown'], '/tmp')).toThrow();
    expect(() => parseArgs(['--format', 'markdown', '--json'], '/tmp')).toThrow();
    expect(() => parseArgs(['--out', '--json'], '/tmp')).toThrow();
    expect(() => parseArgs(['--root', '--offline'], '/tmp')).toThrow();
    expect(() => parseArgs(['--repo', '--live'], '/tmp')).toThrow();

    const repo = makeTempDir('ck-cli-cwd-jsonl-');
    const stateRoot = makeTempDir('ck-jsonl-state-');
    writeFile(stateRoot, 'projects/demo-slug/feat-reviews.jsonl', [
      JSON.stringify({ timestamp: '2026-12-15T10:00:00Z', pass: 1, status: 'clean', issues_found: 0, skill: 'review' }),
      'null',
      '123',
      '"plain-string"',
      '["array"]',
      JSON.stringify({ timestamp: '2026-12-15T12:00:00Z', pass: 2, status: 'stopped', issues_found: 1, skill: 'review' }),
    ].join('\n') + '\n');

    const run = makeIo(repo, { env: { GSTACK_STATE_ROOT: stateRoot, GSTACK_PROJECT_SLUG: 'demo-slug' } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--out', 'rel-report.json', '--today', '2026-12-16'], run.io)).toBe(0);
    expect(fs.existsSync(path.join(repo, 'rel-report.json'))).toBe(true);
    const rep = JSON.parse(run.out());
    const revCand = rep.buckets.needs_evidence.find((c: any) => c.id === 'review:local-review-churn');
    expect(revCand).toBeDefined();
    expect(revCand.cost.summary).toContain('2 passes');
    expect(revCand.cost.summary).toContain('1 multi-round branches');
    expect(revCand.cost.summary).toContain('1 stopped passes');
  });
});

describe('complexity-killer fail-closed backstop, pure-lint YAML, and monorepo subdir git regressions', () => {
  test('unparsed workflows fail backstops closed in offline and live mode, and referenced workflow harm.backstops stays empty when caller is excluded from retainedWorkflows', async () => {
    const repo = makeTempDir('ck-wf-failed-');
    const lintYaml = [
      'name: Lint',
      'on: [pull_request]',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: eslint src/',
    ].join('\n');
    writeFile(repo, '.github/workflows/a-lint.yml', lintYaml);
    writeFile(repo, '.github/workflows/b-lint.yml', lintYaml);
    writeFile(repo, '.github/workflows/broken.yml', 'name: Broken\non: [pull_request\njobs:\n  x: [unclosed\n');

    // Offline mode: broken.yml causes workflowsFailed.length > 0 -> zero REMOVE backstops
    const rOff = makeIo(repo, { env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--offline', '--json', '--today', '2026-12-16'], rOff.io)).toBe(0);
    const offRep = JSON.parse(rOff.out());
    expect(offRep.data_sources.find((s: any) => s.name === 'workflows').status).toBe('partial');
    expect(offRep.buckets.safe_to_simplify.filter((c: any) => c.action.disposition === 'remove')).toEqual([]);

    // Live mode: even when both a-lint and b-lint are reported active, workflowsFailed > 0 fails backstops closed
    initGitRepo(repo, { origin: 'https://github.com/acme/wf-failed.git', commitDate: '2026-12-15T00:00:00Z' });
    const failedTransport: HistoryTransport = {
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/wf-failed') return { status: 200, data: { private: false, visibility: 'public', default_branch: 'main' }, headers: {} };
        if (apiPath.startsWith('repos/acme/wf-failed/actions/workflows?')) {
          return {
            status: 200,
            data: {
              workflows: [
                { id: 1, name: 'Lint', path: '.github/workflows/a-lint.yml', state: 'active' },
                { id: 2, name: 'Lint', path: '.github/workflows/b-lint.yml', state: 'active' },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/wf-failed/pulls')) return { status: 200, data: [], headers: {} };
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
    };
    const rLive = makeIo(repo, { transport: failedTransport, nowMs: () => Date.parse('2026-12-16T12:00:00Z'), env: { GSTACK_STATE_ROOT: path.join(repo, '.no-state') } });
    expect(await complexityKillerMain(['--root', repo, '--live', '--repo', 'acme/wf-failed', '--json', '--no-cache', '--today', '2026-12-16'], rLive.io)).toBe(0);
    const liveRep = JSON.parse(rLive.out());
    expect(liveRep.buckets.safe_to_simplify.filter((c: any) => c.action.disposition === 'remove')).toEqual([]);

    // Referenced workflow harm.backstops stays [] when caller (workflow_run) is excluded from retainedWorkflows (disabled in live mode)
    const refRepo = makeTempDir('ck-ref-backstop-');
    writeFile(refRepo, '.github/workflows/pr-a.yml', lintYaml.replace('name: Lint', 'name: PrimaryNamed'));
    writeFile(refRepo, '.github/workflows/pr-b.yml', lintYaml.replace('name: Lint', 'name: TargetNamed'));
    writeFile(refRepo, '.github/workflows/after.yml', [
      'name: After',
      'on:',
      '  workflow_run:',
      '    workflows: ["TargetNamed"]',
      '    types: [completed]',
      'jobs:',
      '  notify:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo done',
    ].join('\n'));
    initGitRepo(refRepo, { origin: 'https://github.com/acme/ref-backstop.git', commitDate: '2026-12-15T00:00:00Z' });
    const refTransport: HistoryTransport = {
      async getJson(apiPath: string): Promise<TransportResponse> {
        if (apiPath === 'repos/acme/ref-backstop') return { status: 200, data: { private: true, visibility: 'private', default_branch: 'main' }, headers: {} };
        if (apiPath.startsWith('repos/acme/ref-backstop/actions/workflows?')) {
          return {
            status: 200,
            data: {
              workflows: [
                { id: 1, name: 'PrimaryNamed', path: '.github/workflows/pr-a.yml', state: 'active' },
                { id: 2, name: 'TargetNamed', path: '.github/workflows/pr-b.yml', state: 'active' },
                { id: 3, name: 'After', path: '.github/workflows/after.yml', state: 'disabled_manually' },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/ref-backstop/actions/workflows/2/runs')) {
          return {
            status: 200,
            data: {
              total_count: 1,
              workflow_runs: [
                { id: 201, workflow_id: 2, name: 'TargetNamed', path: '.github/workflows/pr-b.yml', event: 'pull_request', status: 'completed', head_branch: 'main', head_sha: 'abc1234', run_attempt: 1, conclusion: 'success', created_at: '2026-12-15T10:00:00Z', run_started_at: '2026-12-15T10:00:00Z', updated_at: '2026-12-15T10:20:00Z' },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/ref-backstop/actions/runs/201/')) {
          return {
            status: 200,
            data: {
              jobs: [
                { id: 301, name: 'lint', status: 'completed', conclusion: 'success', labels: ['ubuntu-latest'], started_at: '2026-12-15T10:00:00Z', completed_at: '2026-12-15T10:20:00Z', steps: [] },
              ],
            },
            headers: {},
          };
        }
        if (apiPath.startsWith('repos/acme/ref-backstop/pulls')) return { status: 200, data: [], headers: {} };
        return { status: 200, data: { workflow_runs: [], jobs: [], workflows: [], actions_caches: [] }, headers: {} };
      },
    };
    const rRef = makeIo(refRepo, { transport: refTransport, nowMs: () => Date.parse('2026-12-16T12:00:00Z'), env: { GSTACK_STATE_ROOT: path.join(refRepo, '.no-state') } });
    expect(await complexityKillerMain(['--root', refRepo, '--live', '--repo', 'acme/ref-backstop', '--json', '--no-cache', '--today', '2026-12-16'], rRef.io)).toBe(0);
    const refRep = JSON.parse(rRef.out());
    expect(refRep.buckets.safe_to_simplify.some((c: any) => c.id === 'workflow:.github/workflows/pr-b.yml')).toBe(false);
    const prB = refRep.buckets.needs_evidence.find((c: any) => c.id === 'workflow:.github/workflows/pr-b.yml');
    expect(prB).toBeDefined();
    expect(prB.harm.backstops).toEqual([]);
    expect(prB.fence_axes.downstream_detection).toContain('none_verified');
  });

  test('jobInspectionBlob scans wf/job/step env for Tier-1 signals and isPureLintWorkflow rejects env overrides, container/services, pull_request_target, and pages/actions write', () => {
    const wfEnvTier1 = parseWorkflowYaml('.github/workflows/wf-env-t1.yml', [
      'name: Lint', 'on: [pull_request]', 'env:', '  TARGET_ENV: production',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(wfEnvTier1).tier).toBe('tier1_irreversible');

    const jobEnvTier1 = parseWorkflowYaml('.github/workflows/job-env-t1.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    env:', '      SCANNER: gitleaks',
      '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(jobEnvTier1).tier).toBe('tier1_irreversible');

    const stepEnvTier1 = parseWorkflowYaml('.github/workflows/step-env-t1.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:',
      '      - run: eslint .', '        env:', '          MODE: rollback',
    ].join('\n'));
    expect(classifyWorkflowHarm(stepEnvTier1).tier).toBe('tier1_irreversible');

    const joblessEnvTier1 = parseWorkflowYaml('.github/workflows/jobless-env-t1.yml', [
      'name: Lint', 'on: [pull_request]', 'env:', '  TARGET_ENV: production', 'jobs: {}',
    ].join('\n'));
    expect(classifyWorkflowHarm(joblessEnvTier1).tier).toBe('tier1_irreversible');

    const shadowedEnv = parseWorkflowYaml('.github/workflows/shadow-env.yml', [
      'name: Shadow Env', 'on: [pull_request]',
      'env:', '  BAD:', '    toString: null', '    valueOf: null',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(() => classifyWorkflowHarm(shadowedEnv)).not.toThrow();
    expect(classifyWorkflowHarm(shadowedEnv).tier).toBe('unknown');

    const rejectedUnknownCases = [
      ['wf-env-path.yml', ['name: Lint', 'on: [pull_request]', 'env:', '  PATH: ./scripts:/usr/bin', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .']],
      ['job-env-node-opts.yml', ['name: Lint', 'on: [pull_request]', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    env:', '      NODE_OPTIONS: --require ./scripts/hook.js', '    steps:', '      - run: eslint .']],
      ['step-env-bash.yml', ['name: Lint', 'on: [pull_request]', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .', '        env:', '          BASH_ENV: ./scripts/init.sh']],
      ['uses-step-env.yml', ['name: Lint', 'on: [pull_request]', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - uses: actions/checkout@v4', '        env:', '          PATH: ./scripts:/usr/bin', '      - run: eslint .']],
      ['container.yml', ['name: Lint', 'on: [pull_request]', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    container: node:22', '    steps:', '      - run: eslint .']],
      ['services.yml', ['name: Lint', 'on: [pull_request]', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    services:', '      db:', '        image: postgres:16', '    steps:', '      - run: eslint .']],
      ['prt.yml', ['name: Lint', 'on: [pull_request_target]', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .']],
      ['pages-write-top.yml', ['name: Lint', 'on: [pull_request]', 'permissions:', '  pages: write', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .']],
      ['actions-write-top.yml', ['name: Lint', 'on: [pull_request]', 'permissions:', '  actions: write', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .']],
      ['pages-write-job.yml', ['name: Lint', 'on: [pull_request]', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    permissions:', '      pages: write', '    steps:', '      - run: eslint .']],
      ['actions-write-job.yml', ['name: Lint', 'on: [pull_request]', 'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    permissions:', '      actions: write', '    steps:', '      - run: eslint .']],
    ] as const;
    for (const [name, lines] of rejectedUnknownCases) {
      const wf = parseWorkflowYaml('.github/workflows/' + name, lines.join('\n'));
      expect(classifyWorkflowHarm(wf).tier).toBe('unknown');
    }

    // Non-mapping job.env, step.env, and step.with must fail closed in signatures, harm inspection, and pure-lint check
    const cleanLint = parseWorkflowYaml('.github/workflows/a-clean.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest',
      '    steps:', '      - uses: actions/checkout@v4', '      - run: eslint .',
    ].join('\n'));
    const exprJobEnv = parseWorkflowYaml('.github/workflows/b-expr-job-env.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    env: ${{ fromJSON(vars.ENV_JSON) }}',
      '    steps:', '      - uses: actions/checkout@v4', '      - run: eslint .',
    ].join('\n'));
    const exprStepEnv = parseWorkflowYaml('.github/workflows/b-expr-step-env.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest',
      '    steps:', '      - uses: actions/checkout@v4', '      - run: eslint .', '        env: ["PATH=/custom"]',
    ].join('\n'));
    const exprStepWith = parseWorkflowYaml('.github/workflows/b-expr-step-with.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest',
      '    steps:', '      - uses: actions/checkout@v4', '        with: "deploy-token"', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(exprJobEnv).tier).toBe('unknown');
    expect(classifyWorkflowHarm(exprStepEnv).tier).toBe('unknown');
    expect(classifyWorkflowHarm(exprStepWith).tier).toBe('tier1_irreversible');
    expect(detectWorkflowBackstops(cleanLint, [exprJobEnv, cleanLint])).toEqual([]);
    expect(detectWorkflowBackstops(cleanLint, [exprStepEnv, cleanLint])).toEqual([]);
    expect(detectWorkflowBackstops(cleanLint, [exprStepWith, cleanLint])).toEqual([]);

    const nonMappingWithUnknown = parseWorkflowYaml('.github/workflows/b-expr-step-with-unk.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest',
      '    steps:', '      - uses: actions/checkout@v4', '        with: ["custom"]', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(nonMappingWithUnknown).tier).toBe('unknown');
    expect(detectWorkflowBackstops(cleanLint, [nonMappingWithUnknown, cleanLint])).toEqual([]);

    // UPPER_SNAKE_CASE env keys, secrets.* names, and underscore-delimited with/container values classify as tier1_irreversible
    const upperSnakeEnv = parseWorkflowYaml('.github/workflows/upper-snake-env.yml', [
      'name: Lint', 'on: [pull_request]', 'env:', '  GITLEAKS_LICENSE: "1"',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(upperSnakeEnv).tier).toBe('tier1_irreversible');

    const secretWithCheckout = parseWorkflowYaml('.github/workflows/secret-with.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:', '          token: ${{ secrets.DEPLOY_TOKEN }}', '          repository: org/production_config',
      '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(secretWithCheckout).tier).toBe('tier1_irreversible');

    const underscoreContainer = parseWorkflowYaml('.github/workflows/underscore-container.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    container: ghcr.io/org/deploy_runner:v1',
      '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(underscoreContainer).tier).toBe('tier1_irreversible');

    // Non-Tier-1 substring like "redeploy" must not false-positive as Tier-1
    const nonTier1Substring = parseWorkflowYaml('.github/workflows/redeploy-name.yml', [
      'name: Redeployment Note', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(nonTier1Substring).tier).toBe('tier2_reversible');

    // Tier-1 container and services images classify directly as tier1_irreversible
    const tier1Container = parseWorkflowYaml('.github/workflows/t1-container.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    container: zricethezav/gitleaks:latest',
      '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(tier1Container).tier).toBe('tier1_irreversible');

    const tier1Service = parseWorkflowYaml('.github/workflows/t1-service.yml', [
      'name: Lint', 'on: [pull_request]',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest',
      '    services:', '      scan:', '        image: aquasec/trivy:latest',
      '    steps:', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(tier1Service).tier).toBe('tier1_irreversible');

    // Positive controls: read-only permissions and empty permissions/env still qualify as pure lint
    const readOnlyPerms = parseWorkflowYaml('.github/workflows/readonly-perms.yml', [
      'name: Lint', 'on: [pull_request]',
      'permissions:', '  contents: read', '  actions: none',
      'env: {}',
      'jobs:', '  lint:', '    runs-on: ubuntu-latest', '    permissions: read-all',
      '    steps:', '      - uses: actions/checkout@v4', '      - run: eslint .',
    ].join('\n'));
    expect(classifyWorkflowHarm(readOnlyPerms).tier).toBe('tier2_reversible');
  });

  test('collectGitHistory scopes monorepo subdirectory --root via --show-prefix without leaking repo-root AGENTS.md churn, keeping repo-root runs unchanged', async () => {
    const mono = makeTempDir('ck-mono-subdir-');
    const gitCommit = (msg: string, date: string) => {
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test Bot',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test Bot',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      };
      expect(spawnSync('git', ['-C', mono, 'add', '-A'], { encoding: 'utf8', timeout: 10_000, env }).status).toBe(0);
      expect(spawnSync('git', ['-C', mono, 'commit', '-m', msg], { encoding: 'utf8', timeout: 10_000, env }).status).toBe(0);
    };

    const tick = String.fromCharCode(96);
    writeFile(mono, 'AGENTS.md', '# Root\nSee ' + tick + 'src/root-ghost.ts' + tick + ' for details.\n');
    initGitRepo(mono, { commitDate: '2026-12-10T10:00:00Z', commitMessage: 'root agents edit 1' });
    writeFile(mono, 'AGENTS.md', '# Root v2\nSee ' + tick + 'src/root-ghost.ts' + tick + ' for details.\n');
    gitCommit('root agents edit 2', '2026-12-11T10:00:00Z');
    writeFile(mono, 'AGENTS.md', '# Root v3\nSee ' + tick + 'src/root-ghost.ts' + tick + ' for details.\n');
    gitCommit('root agents edit 3', '2026-12-12T10:00:00Z');
    writeFile(mono, 'AGENTS.md', '# Root v4\nSee ' + tick + 'src/root-ghost.ts' + tick + ' for details.\n');
    gitCommit('root agents edit 4', '2026-12-13T10:00:00Z');

    // Commit touching BOTH repo-root AGENTS.md and packages/app/AGENTS.md
    writeFile(mono, 'AGENTS.md', '# Root v5\nSee ' + tick + 'src/root-ghost.ts' + tick + ' for details.\n');
    writeFile(mono, 'packages/app/AGENTS.md', '# App\nSee ' + tick + 'src/app-ghost.ts' + tick + ' for details.\n');
    gitCommit('feat(app): document app agent rules', '2026-12-14T10:00:00Z');

    // Sibling package commit
    writeFile(mono, 'packages/other/AGENTS.md', '# Other\nNotes.\n');
    gitCommit('docs(other): unrelated package edit', '2026-12-14T12:00:00Z');

    // Second commit in packages/app
    writeFile(mono, 'packages/app/AGENTS.md', '# App v2\nSee ' + tick + 'src/app-ghost.ts' + tick + ' for details.\n');
    gitCommit('fix(app): clarify app rule', '2026-12-15T10:00:00Z');

    // Untracked/uncommitted fresh subdir
    writeFile(mono, 'packages/fresh/AGENTS.md', '# Fresh\nSee ' + tick + 'src/fresh-ghost.ts' + tick + ' for details.\n');

    // Subdirectory run matches packages/app/AGENTS.md (2 commits), NOT repo-root AGENTS.md (5 commits)
    const appDir = path.join(mono, 'packages/app');
    const rApp = makeIo(appDir, { env: { GSTACK_STATE_ROOT: path.join(mono, '.no-state') } });
    expect(await complexityKillerMain(['--root', appDir, '--offline', '--json', '--today', '2026-12-16'], rApp.io)).toBe(0);
    const appRep = JSON.parse(rApp.out());
    expect(appRep.data_sources.find((s: any) => s.name === 'git').status).toBe('ok');
    const appStale = appRep.buckets.safe_to_simplify.find((c: any) => c.id.includes('STALE_REPO_PATH:AGENTS.md'));
    expect(appStale).toBeDefined();
    expect(appStale.cost.churn_commits).toBe(2);
    expect(appStale.original_failure_context).toContain('fix(app): clarify app rule');
    expect(appStale.original_failure_context).toContain('feat(app): document app agent rules');
    expect(appStale.original_failure_context).not.toContain('root agents edit');
    expect(appStale.original_failure_context).not.toContain('unrelated package edit');

    // Subdir with zero commits gets 0 churn and no repo-root history leak
    const freshDir = path.join(mono, 'packages/fresh');
    const rFresh = makeIo(freshDir, { env: { GSTACK_STATE_ROOT: path.join(mono, '.no-state') } });
    expect(await complexityKillerMain(['--root', freshDir, '--offline', '--json', '--today', '2026-12-16'], rFresh.io)).toBe(0);
    const freshRep = JSON.parse(rFresh.out());
    const freshStale = freshRep.buckets.safe_to_simplify.find((c: any) => c.id.includes('STALE_REPO_PATH:AGENTS.md'));
    expect(freshStale).toBeDefined();
    expect(freshStale.cost.churn_commits).toBe(0);
    expect(freshStale.original_failure_context).not.toContain('root agents edit');

    // diff.relative=true must NOT discard subdirectory history
    expect(spawnSync('git', ['-C', mono, 'config', 'diff.relative', 'true'], { encoding: 'utf8', timeout: 10_000 }).status).toBe(0);
    const rAppRel = makeIo(appDir, { env: { GSTACK_STATE_ROOT: path.join(mono, '.no-state') } });
    expect(await complexityKillerMain(['--root', appDir, '--offline', '--json', '--today', '2026-12-16'], rAppRel.io)).toBe(0);
    const appRelRep = JSON.parse(rAppRel.out());
    const appRelStale = appRelRep.buckets.safe_to_simplify.find((c: any) => c.id.includes('STALE_REPO_PATH:AGENTS.md'));
    expect(appRelStale).toBeDefined();
    expect(appRelStale.cost.churn_commits).toBe(2);
    expect(appRelStale.original_failure_context).toContain('fix(app): clarify app rule');
    expect(spawnSync('git', ['-C', mono, 'config', '--unset', 'diff.relative'], { encoding: 'utf8', timeout: 10_000 }).status).toBe(0);

    // Repo-root run stays unchanged: root AGENTS.md has 5 commits
    const rRoot = makeIo(mono, { env: { GSTACK_STATE_ROOT: path.join(mono, '.no-state') } });
    expect(await complexityKillerMain(['--root', mono, '--offline', '--json', '--today', '2026-12-16'], rRoot.io)).toBe(0);
    const rootRep = JSON.parse(rRoot.out());
    const rootStale = rootRep.buckets.safe_to_simplify.find((c: any) => c.id.includes('STALE_REPO_PATH:AGENTS.md'));
    expect(rootStale).toBeDefined();
    expect(rootStale.cost.churn_commits).toBe(5);
    expect(rootStale.original_failure_context).toContain('root agents edit 4');
  });
});

describe('analyzeEvidence empty-state contract', () => {
  test('empty repo produces headline=null and zero safe_to_simplify', () => {
    const rep = analyzeEvidence({
      repoRoot: '/empty', today: '2026-12-16', mode: 'offline', sources: [],
      worktree: { workflows: [], workflowsDiscovered: 0, workflowsFailed: [], scriptFiles: [], skippedScripts: [] },
      staticFindings: [], prose: null, hooks: [],
      git: { insideWorkTree: false, shallow: false, auditedSha: null, revertsCount: null, churnByPath: {}, recentCommitsByPath: {}, commitSubjectsBySha: {}, provenance: 'unknown' },
      reviews: { available: false, stateRoot: null, slug: null, reviewPassCount: 0, multiRoundBranchCount: 0, zeroFindingSpecialistPasses: 0, stoppedPasses: 0, friction: [] },
      liveCi: { mode: 'offline', repo: null, visibility: 'unknown', coverage: 'offline', truncated: false, truncationFlags: [], runtime: null, workflowStats: {} },
    }, parseArgs([], '/empty').opts);
    expect(rep.headline).toBeNull();
    expect(rep.totals.total_candidates).toBe(0);
  });
});
