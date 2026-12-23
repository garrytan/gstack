import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey } from '../lib/approval-record';
import { slugFromEnvironment } from '../lib/bin-context';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { EXIT } from '../lib/headless-artifacts';
import {
  canonicalRepoIdentity,
  computeChangeMetrics,
  computeChangeMetricsFromFile,
  formatChangeMetricsLine,
  type RawAttemptInput,
} from '../lib/change-metrics';
import { recordShadowConvergenceTelemetry, type ShadowBranchLedger, type ShadowBranchSummary } from '../lib/review-convergence-shadow';
import { spawnSync } from '../lib/spawn-sync';

const CLI = path.resolve(import.meta.dir, '..', 'bin', 'gstack-review-continuity');
const NOW_MS = Date.parse('2026-12-01T20:00:00.000Z');
const REPO = 'github.com/acme/widget';
const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeEnv(stateRoot: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    HOME: mkTmp('gstack-cm-home-'),
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: undefined,
    GSTACK_STATE_DIR: undefined,
    CLAUDE_PLUGIN_DATA: undefined,
    GSTACK_PROJECT_SLUG: undefined,
    ...extra,
  };
}

function seedBucketIdentity(stateRoot: string, slug: string, canonicalRepo: string): string {
  const bucket = path.join(stateRoot, 'projects', slug);
  fs.mkdirSync(path.join(bucket, 'convergence-shadow'), { recursive: true });
  fs.writeFileSync(path.join(bucket, '.repo-identity'), `remote:${canonicalRepo}\n`, 'utf8');
  return bucket;
}

function writeShadowRows(bucket: string, branch: string, rows: Array<Record<string, unknown> | string>, suffix: '.jsonl' | '.jsonl.1' = '.jsonl'): string {
  const file = path.join(bucket, 'convergence-shadow', `${branchKey(branch)}${suffix}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

function makeGitRepo(originUrl: string): string {
  const dir = mkTmp('gstack-cm-git-');
  const gitEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const init = spawnSync('git', ['init', '-b', 'main', dir], { encoding: 'utf8', timeout: 10_000, env: gitEnv });
  if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
  const remote = spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', originUrl], { encoding: 'utf8', timeout: 10_000, env: gitEnv });
  if (remote.status !== 0) throw new Error(`git remote add failed: ${remote.stderr}`);
  return dir;
}

function runCli(args: string[], cwd: string, env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        out.push(`d:${rel}`);
        walk(abs);
      } else if (ent.isSymbolicLink()) {
        out.push(`l:${rel}`);
      } else {
        out.push(`f:${rel}:${fs.statSync(abs).size}`);
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function baseAttempt(overrides: Partial<RawAttemptInput> = {}): RawAttemptInput {
  return {
    repo: REPO,
    pr_number: 10,
    branch: 'feat/alpha',
    state: 'merged',
    created_at_utc: '2026-12-01T10:00:00.000Z',
    closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z',
    active_intervals: [{ start_utc: '2026-12-01T10:00:00.000Z', end_utc: '2026-12-01T10:20:00.000Z' }],
    mechanical_wait_intervals: [{ start_utc: '2026-12-01T10:20:00.000Z', end_utc: '2026-12-01T10:35:00.000Z' }],
    review_rounds: 2,
    cost_usd: 1.5,
    ...overrides,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('change-metrics: Rule 1 exact canonicalRepoIdentity and cross-host isolation', () => {
  test('normalizes equivalent hosted remote forms and rejects bare slugs, 16-hex aliases, and local paths', () => {
    expect(canonicalRepoIdentity('https://GitHub.COM/acme/widget.git')).toBe('github.com/acme/widget');
    expect(canonicalRepoIdentity('git@github.com:acme/widget.git')).toBe('github.com/acme/widget');
    expect(canonicalRepoIdentity('ssh://git@github.com:22/acme/widget.git')).toBe('github.com/acme/widget');
    expect(canonicalRepoIdentity(`https://${'u'}:${'p'}@github.com:443/acme/widget/`)).toBe('github.com/acme/widget');
    expect(canonicalRepoIdentity('github.com/acme/widget')).toBe('github.com/acme/widget');
    expect(canonicalRepoIdentity('gitlab.com/group/sub/widget.git')).toBe('gitlab.com/group/sub/widget');

    expect(canonicalRepoIdentity('acme/widget')).toBeNull();
    expect(canonicalRepoIdentity('acme-widget')).toBeNull();
    expect(canonicalRepoIdentity('acme-widget-0123456789abcdef')).toBeNull();
    expect(canonicalRepoIdentity('/local/path/widget')).toBeNull();
    expect(canonicalRepoIdentity('file:///local/path/widget.git')).toBeNull();
    expect(canonicalRepoIdentity(`${'u'}@github.com/acme/widget`)).toBeNull();
    expect(canonicalRepoIdentity('github.com/acme/../widget')).toBeNull();
    expect(canonicalRepoIdentity('github.com/acme/widget?foo=bar')).toBeNull();
    expect(canonicalRepoIdentity('')).toBeNull();
  });

  test('matches equivalent repo spellings per attempt and refuses cross-host or bare-slug mismatches', () => {
    const state = mkTmp('gstack-cm-r1-');
    const ok = computeChangeMetrics([baseAttempt({ repo: 'git@github.com:acme/widget.git' })], {
      repo: 'https://github.com/acme/widget',
      env: makeEnv(state),
      nowMs: NOW_MS,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.report.repo).toBe('github.com/acme/widget');
      expect(ok.report.objectives[0]!.repo).toBe('github.com/acme/widget');
    }

    const crossHost = computeChangeMetrics([baseAttempt({ repo: 'https://gitlab.com/acme/widget.git' })], {
      repo: 'https://github.com/acme/widget.git',
      env: makeEnv(state),
      nowMs: NOW_MS,
    });
    expect(crossHost.ok).toBe(false);
    if (!crossHost.ok) expect(crossHost.error).toContain('repo_mismatch');

    const bareSlug = computeChangeMetrics([baseAttempt({ repo: 'acme/widget' })], {
      repo: REPO,
      env: makeEnv(state),
      nowMs: NOW_MS,
    });
    expect(bareSlug.ok).toBe(false);
    if (!bareSlug.ok) expect(bareSlug.error).toContain('invalid_canonical_repo');

    const hexSlug = computeChangeMetrics([baseAttempt({ repo: 'acme-widget-deadbeef01234567' })], {
      repo: REPO,
      env: makeEnv(state),
      nowMs: NOW_MS,
    });
    expect(hexSlug.ok).toBe(false);
  });

  test('prevents cross-host shadow bleed and unowned bare-slug guessing', () => {
    const state = mkTmp('gstack-cm-r1-shadow-');
    // Bucket owned by github.com/acme/widget with collision-disambiguated slug
    const ghBucket = seedBucketIdentity(state, 'acme-widget-a1b2c3d4', 'github.com/acme/widget');
    writeShadowRows(ghBucket, 'feat/alpha', [
      {
        recorded_at_utc: '2026-12-01T10:30:00.000Z',
        completed_rounds: 4,
        lineage: { repo: 'acme-widget-a1b2c3d4', pr_number: 10, branch: 'feat/alpha' },
        cost: { decision_point_cumulative_list_usd: 9.25 },
      },
    ]);
    // Unowned legacy bucket without .repo-identity matching bare remoteSlug('gitlab.com/acme/widget')
    const unowned = path.join(state, 'projects', 'acme-widget');
    writeShadowRows(unowned, 'feat/alpha', [
      {
        recorded_at_utc: '2026-12-01T10:30:00.000Z',
        completed_rounds: 9,
        lineage: { repo: 'acme-widget', pr_number: 10, branch: 'feat/alpha' },
        cost: { decision_point_cumulative_list_usd: 99.0 },
      },
    ]);

    const gh = computeChangeMetrics([baseAttempt({ review_rounds: null, cost_usd: null })], {
      repo: 'github.com/acme/widget',
      env: makeEnv(state),
      nowMs: NOW_MS,
    });
    expect(gh.ok).toBe(true);
    if (gh.ok) {
      expect(gh.report.objectives[0]!.review_rounds).toBeNull();
      expect(gh.report.objectives[0]!.cost_usd).toBeNull();
      expect(gh.report.objectives[0]!.shadow_rows_read).toBe(1);
    }

    const gl = computeChangeMetrics([baseAttempt({ repo: 'gitlab.com/acme/widget', review_rounds: null, cost_usd: null })], {
      repo: 'gitlab.com/acme/widget',
      env: makeEnv(state),
      nowMs: NOW_MS,
    });
    expect(gl.ok).toBe(true);
    if (gl.ok) {
      expect(gl.report.objectives[0]!.review_rounds).toBeNull();
      expect(gl.report.objectives[0]!.cost_usd).toBeNull();
      expect(gl.report.objectives[0]!.shadow_rows_read).toBe(0);
    }
  });
});

describe('change-metrics: Rule 2 observational non-monotonic shadow reads', () => {
  test('reads real recordShadowConvergenceTelemetry output read-only without mutating state root', () => {
    const state = mkTmp('gstack-cm-r2-real-');
    const repoDir = makeGitRepo('https://github.com/acme/widget.git');
    const env = makeEnv(state, { GSTACK_OBJECTIVE_COST_USD: '4.50' });
    const slug = slugFromEnvironment(state, repoDir, { scope: 'repository', env });
    expect(slug).toBe('acme-widget');

    const head = 'a'.repeat(40);
    const tree = 'b'.repeat(40);
    const summary: ShadowBranchSummary = {
      branch: 'feat/real-shadow',
      slug,
      file: path.join(state, 'projects', slug, 'branch-review-rounds', 'feat-real-shadow.jsonl'),
      review_log: path.join(state, 'projects', slug, 'feat-real-shadow-reviews.jsonl'),
      revision: { head, tree, wtree: tree, dirty: false, branch: 'feat/real-shadow', slug },
      rounds: 3,
      full: 3,
      cap: 2,
      records: [],
      stops: [],
      unresolved_blockers: [],
      unconsumed_starts: [],
    };
    const ledger: ShadowBranchLedger = {
      branch: 'feat/real-shadow',
      slug,
      rounds: [],
      stops: [],
    };
    const written = recordShadowConvergenceTelemetry(repoDir, env, {
      summary,
      ledger,
      eventKind: 'pass',
      nextStep: 'full',
      standingAllowed: true,
      standingMode: 'normal',
      prNumber: 77,
      nowMs: Date.parse('2026-12-01T10:30:00.000Z'),
    });
    expect(written).not.toBeNull();

    const beforeTree = snapshotTree(state);
    const res = computeChangeMetrics([
      baseAttempt({
        pr_number: 77,
        branch: 'feat/real-shadow',
        review_rounds: null,
        cost_usd: null,
      }),
    ], { cwd: repoDir, env, nowMs: NOW_MS });
    const afterTree = snapshotTree(state);

    expect(afterTree).toEqual(beforeTree);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.objectives[0]!.review_rounds).toBeNull();
      expect(res.report.objectives[0]!.cost_usd).toBeNull();
      expect(res.report.objectives[0]!.shadow_rows_read).toBe(1);
    }
  });

  test('survives non-monotonic, stale, duplicate, rotated, and corrupt fail-open shadow rows with PR-level dedup', () => {
    const state = mkTmp('gstack-cm-r2-nonmono-');
    const bucket = seedBucketIdentity(state, 'acme-widget', REPO);
    // Rotated .jsonl.1 has older high-water mark for PR #42
    writeShadowRows(bucket, 'feat/reused', [
      {
        recorded_at_utc: '2026-12-01T10:25:00.000Z',
        completed_rounds: 3,
        round_index: 3,
        observation_status: 'incomplete',
        shadow_evaluation: { would_decision: 'stop_lineage_violation' },
        lineage: { repo: 'acme-widget', pr_number: 42, branch: 'feat/reused' },
        cost: { decision_point_cumulative_list_usd: 12.25 },
      },
    ], '.jsonl.1');
    // Active .jsonl has non-monotonic older timestamp/lower round, corrupt line, duplicate round 3, and foreign PR #99 on same branch
    writeShadowRows(bucket, 'feat/reused', [
      '{not valid json',
      {
        recorded_at_utc: '2026-12-01T10:05:00.000Z',
        completed_rounds: 1,
        round_index: 1,
        lineage: { repo: 'acme-widget', pr_number: 42, branch: 'feat/reused' },
        cost: { decision_point_cumulative_list_usd: 4.0 },
      },
      {
        recorded_at_utc: '2026-12-01T10:26:00.000Z',
        completed_rounds: 3,
        round_index: 3,
        lineage: { repo: 'acme-widget', pr_number: 42, branch: 'feat/reused' },
        cost: { decision_point_cumulative_list_usd: 12.25 },
      },
      {
        recorded_at_utc: '2026-12-01T10:40:00.000Z',
        completed_rounds: 7,
        round_index: 7,
        lineage: { repo: 'acme-widget', pr_number: 99, branch: 'feat/reused' },
        cost: { decision_point_cumulative_list_usd: 88.0 },
      },
      // Branch-only row with pr_number: null must NOT be attributed when branch is reused across PR #42 and PR #99
      {
        recorded_at_utc: '2026-12-01T10:45:00.000Z',
        completed_rounds: 11,
        lineage: { repo: 'acme-widget', pr_number: null, branch: 'feat/reused' },
      },
    ], '.jsonl');

    const res = computeChangeMetrics([
      baseAttempt({ pr_number: 42, branch: 'feat/reused', review_rounds: null, cost_usd: null }),
      baseAttempt({ pr_number: 99, branch: 'feat/reused', review_rounds: null, cost_usd: null }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });

    expect(res.ok).toBe(true);
    if (res.ok) {
      const o42 = res.report.objectives.find((o) => o.pr_chain[0] === 42)!;
      const o99 = res.report.objectives.find((o) => o.pr_chain[0] === 99)!;
      // Branch reuse across PR #42 and PR #99 fails closed on cumulative branch shadow rounds and omits shadow cost
      expect(o42.review_rounds).toBeNull();
      expect(o42.cost_usd).toBeNull();
      expect(o42.shadow_rows_read).toBe(3);
      expect(o99.review_rounds).toBeNull();
      expect(o99.cost_usd).toBeNull();
      expect(o99.shadow_rows_read).toBe(1);
    }

    // Multi-PR chain does not double-count cumulative shadow rounds or shadow list costs when explicit per-attempt values are absent
    const chainShadow = computeChangeMetrics([
      baseAttempt({ pr_number: 42, branch: 'feat/reused', state: 'closed', review_rounds: null, cost_usd: null }),
      baseAttempt({ pr_number: 99, branch: 'feat/reused', predecessor_pr: 42, state: 'merged', review_rounds: null, cost_usd: null }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(chainShadow.ok).toBe(true);
    if (chainShadow.ok) {
      expect(chainShadow.report.objectives[0]!.review_rounds).toBeNull();
      expect(chainShadow.report.objectives[0]!.cost_usd).toBeNull();
      expect(chainShadow.report.objectives[0]!.shadow_rows_read).toBe(4);
    }
  });

  if (process.platform !== 'win32') {
    test('ignores symlinked shadow files safely without reading outside state root', () => {
      const state = mkTmp('gstack-cm-r2-sym-');
      const outside = mkTmp('gstack-cm-r2-out-');
      const bucket = seedBucketIdentity(state, 'acme-widget', REPO);
      const secret = path.join(outside, 'external.jsonl');
      fs.writeFileSync(secret, JSON.stringify({ recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 99, lineage: { repo: 'acme-widget', pr_number: 10, branch: 'feat/alpha' } }) + '\n');
      fs.symlinkSync(secret, path.join(bucket, 'convergence-shadow', `${branchKey('feat/alpha')}.jsonl`));

      const res = computeChangeMetrics([baseAttempt({ review_rounds: null, cost_usd: null })], {
        repo: REPO,
        env: makeEnv(state),
        nowMs: NOW_MS,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.report.objectives[0]!.review_rounds).toBeNull();
        expect(res.report.objectives[0]!.shadow_rows_read).toBe(0);
      }
    });
  }
});

describe('change-metrics: Rule 3 strict single-chain lineage and fail-closed branch reuse', () => {
  test('links PR1 -> PR2 -> PR3 across explicit predecessor_pr and unique predecessor_branch', () => {
    const state = mkTmp('gstack-cm-r3-ok-');
    const res = computeChangeMetrics([
      baseAttempt({
        pr_number: 1,
        branch: 'feat/step-1',
        state: 'closed',
        objective_id: 'obj-chain',
        t_intent_or_first_edit_utc: '2026-12-01T09:50:00.000Z',
        created_at_utc: '2026-12-01T10:00:00.000Z',
        closed_or_merged_at_utc: '2026-12-01T10:30:00.000Z',
        active_intervals: [{ start_utc: '2026-12-01T09:50:00.000Z', end_utc: '2026-12-01T10:10:00.000Z' }],
        mechanical_wait_intervals: [],
        review_rounds: 1,
        cost_usd: 2.0,
      }),
      baseAttempt({
        pr_number: 2,
        branch: 'feat/step-2',
        predecessor_pr: 1,
        state: 'closed',
        created_at_utc: '2026-12-01T10:35:00.000Z',
        closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z',
        active_intervals: [{ start_utc: '2026-12-01T10:35:00.000Z', end_utc: '2026-12-01T10:50:00.000Z' }],
        mechanical_wait_intervals: [{ start_utc: '2026-12-01T10:50:00.000Z', end_utc: '2026-12-01T11:00:00.000Z' }],
        review_rounds: 2,
        cost_usd: 3.25,
      }),
      baseAttempt({
        pr_number: 3,
        branch: 'feat/step-3',
        predecessor_branch: 'feat/step-2',
        state: 'merged',
        created_at_utc: '2026-12-01T11:05:00.000Z',
        closed_or_merged_at_utc: '2026-12-01T11:50:00.000Z',
        active_intervals: [{ start_utc: '2026-12-01T11:05:00.000Z', end_utc: '2026-12-01T11:20:00.000Z' }],
        mechanical_wait_intervals: [{ start_utc: '2026-12-01T11:20:00.000Z', end_utc: '2026-12-01T11:30:00.000Z' }],
        review_rounds: 1,
        cost_usd: 1.75,
      }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.objectives).toHaveLength(1);
      const o = res.report.objectives[0]!;
      expect(o.objective_id).toBe('obj-chain');
      expect(o.pr_chain).toEqual([1, 2, 3]);
      expect(o.branches).toEqual(['feat/step-1', 'feat/step-2', 'feat/step-3']);
      expect(o.outcome).toBe('merged');
      expect(o.review_rounds).toBe(4);
      expect(o.cost_usd).toBe(7);
      expect(o.total_elapsed_s).toBe(7200);
      expect(o.active_execution_union_s).toBe(3000);
      expect(o.measured_mechanical_wait_s).toBe(1200);
      expect(o.unexplained_gap_s).toBe(3000);
      expect(o.observation_status).toBe('complete');
    }
  });

  test('fails closed on cycles, diamond/multi-frontier branching, reused predecessor_branch, and conflicting objective_id', () => {
    const state = mkTmp('gstack-cm-r3-fail-');
    const env = makeEnv(state);

    // Self-cycle
    const selfCycle = computeChangeMetrics([baseAttempt({ pr_number: 1, predecessor_pr: 1 })], { repo: REPO, env, nowMs: NOW_MS });
    expect(selfCycle.ok).toBe(false);
    if (!selfCycle.ok) expect(selfCycle.error).toContain('cycle_detected');

    // 2-node cycle
    const twoCycle = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'feat/a', predecessor_pr: 2 }),
      baseAttempt({ pr_number: 2, branch: 'feat/b', predecessor_pr: 1 }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(twoCycle.ok).toBe(false);
    if (!twoCycle.ok) expect(twoCycle.error).toContain('cycle_detected');

    // Multi-frontier branching (two successors of PR #1)
    const fork = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'feat/root', state: 'closed' }),
      baseAttempt({ pr_number: 2, branch: 'feat/left', predecessor_pr: 1 }),
      baseAttempt({ pr_number: 3, branch: 'feat/right', predecessor_pr: 1 }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(fork.ok).toBe(false);
    if (!fork.ok) expect(fork.error).toContain('multi_frontier_branching');

    // Multi-frontier via duplicate objective_id on separate chains
    const dupObj = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'feat/a', objective_id: 'shared-obj' }),
      baseAttempt({ pr_number: 2, branch: 'feat/b', objective_id: 'shared-obj' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(dupObj.ok).toBe(false);
    if (!dupObj.ok) expect(dupObj.error).toContain('multi_frontier_objective');

    // Reused predecessor_branch fails closed (both alone and when paired with predecessor_pr)
    const reusedBr = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'feat/reused', state: 'closed' }),
      baseAttempt({ pr_number: 2, branch: 'feat/reused', state: 'closed' }),
      baseAttempt({ pr_number: 3, branch: 'feat/next', predecessor_branch: 'feat/reused' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(reusedBr.ok).toBe(false);
    if (!reusedBr.ok) expect(reusedBr.error).toContain('reused_predecessor_branch');

    const reusedBrWithPr = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'feat/reused', state: 'closed' }),
      baseAttempt({ pr_number: 2, branch: 'feat/reused', state: 'closed' }),
      baseAttempt({ pr_number: 3, branch: 'feat/next', predecessor_pr: 2, predecessor_branch: 'feat/reused' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(reusedBrWithPr.ok).toBe(false);
    if (!reusedBrWithPr.ok) expect(reusedBrWithPr.error).toContain('invalid_predecessor');

    // Conflicting objective_id inside a single chain
    const conflictId = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'feat/a', objective_id: 'obj-1', state: 'closed' }),
      baseAttempt({ pr_number: 2, branch: 'feat/b', predecessor_pr: 1, objective_id: 'obj-2' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(conflictId.ok).toBe(false);
    if (!conflictId.ok) expect(conflictId.error).toContain('conflicting_objective_id');
  });
});

describe('change-metrics: Rule 4 raw-attempt-only input validation', () => {
  test('accepts { attempts: [...] } wrapper and rejects prebuilt WholeChangeRecordV1 payloads', () => {
    const state = mkTmp('gstack-cm-r4-');
    const env = makeEnv(state);

    const wrapped = computeChangeMetrics({ attempts: [baseAttempt()] }, { repo: REPO, env, nowMs: NOW_MS });
    expect(wrapped.ok).toBe(true);

    const prebuilt = computeChangeMetrics([
      {
        schema_version: 1,
        objective_id: 'obj-1',
        repo: REPO,
        pr_chain: [10],
        outcome: 'merged',
        total_elapsed_s: 3600,
        observation_status: 'complete',
      },
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(prebuilt.ok).toBe(false);
    if (!prebuilt.ok) expect(prebuilt.error).toContain('invalid_or_prebuilt_attempt');

    const extraWrapperKey = computeChangeMetrics({ attempts: [baseAttempt()], cutoff_utc: '2026-12-01T12:00:00Z' }, {
      repo: REPO,
      env,
      nowMs: NOW_MS,
    });
    expect(extraWrapperKey.ok).toBe(false);
  });
});

describe('change-metrics: Rule 5 honest timestamps, disjoint 3-way timing, and competing-outcome summary', () => {
  test('never promotes shadow timing into t_intent_or_first_edit_utc or active_execution_union_s, and distinguishes explicit [] from omitted', () => {
    const state = mkTmp('gstack-cm-r5-honest-');
    const bucket = seedBucketIdentity(state, 'acme-widget', REPO);
    writeShadowRows(bucket, 'feat/scalar-only', [
      {
        recorded_at_utc: '2026-12-01T10:30:00.000Z',
        completed_rounds: 2,
        lineage: { repo: 'acme-widget', pr_number: 20, branch: 'feat/scalar-only' },
        timing: {
          objective_started_at_utc: '2026-12-01T08:00:00.000Z',
          active_execution_ms: 900_000,
        },
      },
    ]);

    // Omitted active_intervals with scalar shadow active_execution_ms -> incomplete, null active/wait/gap, null t_intent
    const scalarOnly = computeChangeMetrics([
      baseAttempt({
        pr_number: 20,
        branch: 'feat/scalar-only',
        t_intent_or_first_edit_utc: null,
        active_intervals: undefined,
        mechanical_wait_intervals: [{ start_utc: '2026-12-01T10:10:00.000Z', end_utc: '2026-12-01T10:25:00.000Z' }],
        review_rounds: null,
      }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(scalarOnly.ok).toBe(true);
    if (scalarOnly.ok) {
      const o = scalarOnly.report.objectives[0]!;
      expect(o.t_intent_or_first_edit_utc).toBeNull();
      expect(o.active_execution_union_s).toBeNull();
      expect(o.measured_mechanical_wait_s).toBeNull();
      expect(o.unexplained_gap_s).toBeNull();
      expect(o.observation_status).toBe('incomplete');
      expect(o.review_rounds).toBeNull();
      expect(o.shadow_rows_read).toBe(1);
    }

    // Explicit empty [] active_intervals = observed zero -> complete!
    const explicitZero = computeChangeMetrics([
      baseAttempt({
        pr_number: 21,
        branch: 'feat/zero-active',
        active_intervals: [],
        mechanical_wait_intervals: [{ start_utc: '2026-12-01T10:10:00.000Z', end_utc: '2026-12-01T10:20:00.000Z' }],
        cost_usd: -0,
      }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(explicitZero.ok).toBe(true);
    if (explicitZero.ok) {
      const o = explicitZero.report.objectives[0]!;
      expect(o.observation_status).toBe('complete');
      expect(Object.is(o.active_execution_union_s, 0)).toBe(true);
      expect(o.measured_mechanical_wait_s).toBe(600);
      expect(o.unexplained_gap_s).toBe(3000);
      expect(o.active_execution_union_s! + o.measured_mechanical_wait_s! + o.unexplained_gap_s!).toBe(o.total_elapsed_s);
      expect(Object.is(o.cost_usd, 0)).toBe(true);
    }

    // Overlapping active & mechanical wait + out-of-window intervals clipped to [startMs, endMs]
    const overlap = computeChangeMetrics([
      baseAttempt({
        pr_number: 22,
        branch: 'feat/overlap',
        created_at_utc: '2026-12-01T10:00:00.000Z',
        closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z',
        active_intervals: [
          { start_utc: '2026-12-01T09:50:00.000Z', end_utc: '2026-12-01T10:30:00.000Z' },
          { start_utc: '2026-12-01T10:20:00.000Z', end_utc: '2026-12-01T10:40:00.000Z' },
        ],
        mechanical_wait_intervals: [
          { start_utc: '2026-12-01T10:30:00.000Z', end_utc: '2026-12-01T10:50:00.000Z' },
          { start_utc: '2026-12-01T10:55:00.000Z', end_utc: '2026-12-01T11:15:00.000Z' },
        ],
      }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(overlap.ok).toBe(true);
    if (overlap.ok) {
      const o = overlap.report.objectives[0]!;
      expect(o.total_elapsed_s).toBe(3600);
      expect(o.active_execution_union_s).toBe(2400); // [10:00, 10:40]
      expect(o.measured_mechanical_wait_s).toBe(900); // exclusive [10:40, 10:50] + [10:55, 11:00]
      expect(o.unexplained_gap_s).toBe(300); // [10:50, 10:55]
      expect(o.active_execution_union_s! + o.measured_mechanical_wait_s! + o.unexplained_gap_s!).toBe(o.total_elapsed_s);
    }
  });

  test('keeps revert timestamp distinct from merge timestamp and enforces closed_or_merged_at_utc >= created_at_utc', () => {
    const state = mkTmp('gstack-cm-r5-ts-');
    const env = makeEnv(state);

    const reverted = computeChangeMetrics([
      baseAttempt({
        pr_number: 30,
        state: 'merged',
        created_at_utc: '2026-12-01T10:00:00.000Z',
        closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z',
        reverted_at_utc: '2026-12-01T13:30:00.000Z',
      }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(reverted.ok).toBe(true);
    if (reverted.ok) {
      const o = reverted.report.objectives[0]!;
      expect(o.outcome).toBe('abandoned');
      expect(o.merged_at_utc).toBe('2026-12-01T11:00:00.000Z');
      expect(o.closed_or_merged_at_utc).toBe('2026-12-01T11:00:00.000Z');
      expect(o.reverted_at_utc).toBe('2026-12-01T13:30:00.000Z');
      expect(o.total_elapsed_s).toBe(12600);
    }

    // closed_or_merged_at_utc < created_at_utc refused
    const badOrder = computeChangeMetrics([
      baseAttempt({ created_at_utc: '2026-12-01T11:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:00:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(badOrder.ok).toBe(false);

    // reverted_at_utc < closed_or_merged_at_utc refused
    const badRevert = computeChangeMetrics([
      baseAttempt({ reverted_at_utc: '2026-12-01T10:30:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(badRevert.ok).toBe(false);

    // reverted_at_utc on closed (not merged) PR refused
    const badRevertClosed = computeChangeMetrics([
      baseAttempt({ state: 'closed', reverted_at_utc: '2026-12-01T12:00:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(badRevertClosed.ok).toBe(false);

    // Calendar overflow ISO date refused
    const badDate = computeChangeMetrics([
      baseAttempt({ created_at_utc: '2026-02-30T10:00:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(badDate.ok).toBe(false);
  });

  test('computes exact competing-outcome CIF, nearest-rank p50/p90, competing-risk median, abandonment rate, and cost stats', () => {
    const state = mkTmp('gstack-cm-r5-stats-');
    const env = makeEnv(state);
    // 5 objectives:
    // #1 merged at 100s, cost 10
    // #2 abandoned at 200s, cost 20
    // #3 merged at 300s, cost 30
    // #4 merged at 400s, cost 40
    // #5 open right-censored at 250s (nowMs - 250s), cost null
    // Aalen-Johansen CIF:
    // t=100: atRisk=5, dm=1, da=0 -> cifM=0.2, surv=0.8
    // t=200: atRisk=4, dm=0, da=1 -> cifA=0.2, surv=0.6
    // (t=250: #5 right-censored)
    // t=300: atRisk=2, dm=1, da=0 -> cifM=0.2 + 0.6*(1/2)=0.5 -> crMed=300! surv=0.3
    // t=400: atRisk=1, dm=1, da=0 -> cifM=0.5 + 0.3*(1/1)=0.8, surv=0
    // open_right_censored prob = 1 - 0.8 - 0.2 = 0 (last at-risk resolved)
    const mkTime = (s: number) => new Date(NOW_MS - s * 1000).toISOString();
    const res = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'merged', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:01:40.000Z', cost_usd: 10 }),
      baseAttempt({ pr_number: 2, branch: 'b2', state: 'closed', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:03:20.000Z', cost_usd: 20 }),
      baseAttempt({ pr_number: 3, branch: 'b3', state: 'merged', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:05:00.000Z', cost_usd: 30 }),
      baseAttempt({ pr_number: 4, branch: 'b4', state: 'merged', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:06:40.000Z', cost_usd: 40 }),
      baseAttempt({ pr_number: 5, branch: 'b5', state: 'open', created_at_utc: mkTime(250), closed_or_merged_at_utc: null, cost_usd: null }),
    ], { repo: REPO, env, nowMs: NOW_MS });

    expect(res.ok).toBe(true);
    if (res.ok) {
      const s = res.report.summary;
      expect(s.total_objectives).toBe(5);
      expect(s.merged_count).toBe(3);
      expect(s.abandoned_count).toBe(1);
      expect(s.open_right_censored_count).toBe(1);
      expect(s.abandonment_rate).toBe(0.25);
      expect(s.completion_probability).toEqual({ merged: 0.8, abandoned: 0.2, open_right_censored: 0 });
      expect(s.merged_elapsed_s).toEqual({ p50_s: 300, p90_s: 400, competing_risk_median_s: 300 });
      expect(s.per_objective_cost_usd).toEqual({ observed_count: 4, total_usd: 100, mean_usd: 25, p50_usd: 20, p90_usd: 40 });
      expect(formatChangeMetricsLine(res.report)).toContain('CHANGE_METRICS: repo=github.com/acme/widget objectives=5 merged=3 abandoned=1 open=1 p50_s=300 p90_s=400 cr_median_s=300 abandon_rate=0.25');
    }

    // When abandonment dominates (>=60%), competing_risk_median_s stays null even though merged p50_s exists
    const highAbandon = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'merged', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:01:40.000Z' }),
      baseAttempt({ pr_number: 2, branch: 'b2', state: 'closed', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:02:00.000Z' }),
      baseAttempt({ pr_number: 3, branch: 'b3', state: 'closed', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:03:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(highAbandon.ok).toBe(true);
    if (highAbandon.ok) {
      expect(highAbandon.report.summary.merged_elapsed_s.p50_s).toBe(100);
      expect(highAbandon.report.summary.merged_elapsed_s.competing_risk_median_s).toBeNull();
    }

    // Empty input array
    const empty = computeChangeMetrics([], { repo: REPO, env, nowMs: NOW_MS });
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.report.summary.total_objectives).toBe(0);
      expect(empty.report.summary.abandonment_rate).toBeNull();
      expect(empty.report.summary.completion_probability).toEqual({ merged: null, abandoned: null, open_right_censored: null });
    }
  });
});

describe('change-metrics: CLI subcommand and poisoned ambient GIT_DIR isolation', () => {
  test('runs gstack-review-continuity metrics with --repo outside git, strips poisoned GIT_DIR inside git, and rejects --cutoff', () => {
    const state = mkTmp('gstack-cm-cli-state-');
    const nonGit = mkTmp('gstack-cm-cli-nogit-');
    const targetRepo = makeGitRepo('https://github.com/acme/widget.git');
    const poisonRepo = makeGitRepo('https://gitlab.com/evil/other.git');
    const inputPath = path.join(nonGit, 'attempts.json');
    fs.writeFileSync(inputPath, JSON.stringify([baseAttempt()]), 'utf8');

    // 1. Works outside any git repo when --repo is provided
    const outNonGit = runCli(['metrics', '--input', inputPath, '--repo', 'https://github.com/acme/widget.git', '--json'], nonGit, makeEnv(state));
    expect(outNonGit.status).toBe(0);
    const parsed = JSON.parse(outNonGit.stdout);
    expect(parsed.repo).toBe(REPO);
    expect(parsed.summary.merged_count).toBe(1);

    // 2. Strips poisoned ambient GIT_DIR / GIT_WORK_TREE when inferring repo from cwd
    const outPoison = runCli(
      ['metrics', '--input', inputPath],
      targetRepo,
      makeEnv(state, {
        GIT_DIR: path.join(poisonRepo, '.git'),
        GIT_WORK_TREE: poisonRepo,
      }),
    );
    expect(outPoison.status).toBe(0);
    expect(outPoison.stdout).toContain('CHANGE_METRICS: repo=github.com/acme/widget objectives=1 merged=1');

    // 3. Rejects --cutoff (zero cutoff parameter) with usage exit 2
    const outCutoff = runCli(['metrics', '--input', inputPath, '--repo', REPO, '--cutoff', '2026-12-01T12:00:00Z'], nonGit, makeEnv(state));
    expect(outCutoff.status).toBe(2);
    expect(outCutoff.stderr).toContain('unsupported arg');

    // 4. Rejects missing --input with EXIT.usage and missing file with EXIT.refused
    expect(runCli(['metrics', '--repo', REPO], nonGit, makeEnv(state)).status).toBe(EXIT.usage);
    expect(runCli(['metrics', '--input', path.join(nonGit, 'missing.json'), '--repo', REPO], nonGit, makeEnv(state)).status).toBe(EXIT.refused);

    // 5. File reader rejects directories
    const dirRes = computeChangeMetricsFromFile(nonGit, makeEnv(state), { inputPath: nonGit, repo: REPO, nowMs: NOW_MS });
    expect(dirRes.ok).toBe(false);
  });
});

describe('change-metrics: Pass 1 review hardening regressions', () => {
  test('rejects empty-host, dot-host, empty-IPv6, and backslash-host URLs in canonicalRepoIdentity', () => {
    expect(canonicalRepoIdentity('https:///local/secret')).toBeNull();
    expect(canonicalRepoIdentity('git@:local/secret')).toBeNull();
    expect(canonicalRepoIdentity('https://:443/local/secret')).toBeNull();
    expect(canonicalRepoIdentity('https://../acme/widget')).toBeNull();
    expect(canonicalRepoIdentity('https://./acme/widget')).toBeNull();
    expect(canonicalRepoIdentity('https://[]/acme/widget')).toBeNull();
    expect(canonicalRepoIdentity('https://a\\b/acme/widget')).toBeNull();
  });

  test('ignores poisoned GIT_CONFIG, GIT_CONFIG_GLOBAL, and GIT_CONFIG_PARAMETERS when inferring repo origin', () => {
    const state = mkTmp('gstack-cm-gitcfg-state-');
    const repoDir = makeGitRepo('https://github.com/acme/widget.git');
    const cfgDir = mkTmp('gstack-cm-gitcfg-');
    const poisonCfg = path.join(cfgDir, 'gitconfig');
    fs.writeFileSync(poisonCfg, '[remote "origin"]\n\turl = https://gitlab.com/evil/hijack.git\n', 'utf8');

    const res = computeChangeMetrics([baseAttempt()], {
      cwd: repoDir,
      env: makeEnv(state, {
        GIT_CONFIG: poisonCfg,
        GIT_CONFIG_GLOBAL: poisonCfg,
        GIT_CONFIG_SYSTEM: poisonCfg,
        GIT_CONFIG_PARAMETERS: "'remote.origin.url=https://gitlab.com/evil/hijack.git'",
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'remote.origin.url',
        GIT_CONFIG_VALUE_0: 'https://gitlab.com/evil/hijack.git',
        GIT_TERMINAL_PROMPT: '1',
      }),
      nowMs: NOW_MS,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.report.repo).toBe(REPO);
  });

  test('requires explicit pr_number tag on shadow rows and fails closed on reused-branch shadow rounds', () => {
    const state = mkTmp('gstack-cm-nullpr-');
    const bucket = seedBucketIdentity(state, 'acme-widget', REPO);
    writeShadowRows(bucket, 'feat/unique-null', [
      {
        recorded_at_utc: '2026-12-01T10:20:00.000Z',
        round_index: 2,
        lineage: { repo: 'https://github.com/acme/widget.git', pr_number: null, branch: 'feat/unique-null' },
        cost: { decision_point_cumulative_list_usd: 6.5 },
      },
    ]);
    writeShadowRows(bucket, 'feat/reused-single-query', [
      {
        recorded_at_utc: '2026-12-01T10:05:00.000Z',
        completed_rounds: 8,
        lineage: { repo: 'acme-widget', pr_number: null, branch: 'feat/reused-single-query' },
        cost: { decision_point_cumulative_list_usd: 88.0 },
      },
      {
        recorded_at_utc: '2026-12-01T10:10:00.000Z',
        completed_rounds: 9,
        lineage: { repo: 'acme-widget', pr_number: 42, branch: 'feat/reused-single-query' },
        cost: { decision_point_cumulative_list_usd: 92.0 },
      },
      {
        recorded_at_utc: '2026-12-01T10:30:00.000Z',
        completed_rounds: 1,
        lineage: { repo: 'acme-widget', pr_number: 99, branch: 'feat/reused-single-query' },
        cost: { decision_point_cumulative_list_usd: 4.5 },
      },
    ]);

    // Untagged pr_number:null shadow rows are never heuristically attributed (closed or open)
    const uniqueRes = computeChangeMetrics([
      baseAttempt({ pr_number: 50, branch: 'feat/unique-null', review_rounds: null, cost_usd: null }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(uniqueRes.ok).toBe(true);
    if (uniqueRes.ok) {
      expect(uniqueRes.report.objectives[0]!.review_rounds).toBeNull();
      expect(uniqueRes.report.objectives[0]!.cost_usd).toBeNull();
      expect(uniqueRes.report.objectives[0]!.shadow_rows_read).toBe(0);
    }

    // Foreign tagged PR in same branch shadow file fails closed on branch-cumulative shadow rounds even for single-PR query
    const reusedRes = computeChangeMetrics([
      baseAttempt({ pr_number: 99, branch: 'feat/reused-single-query', review_rounds: null, cost_usd: null }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(reusedRes.ok).toBe(true);
    if (reusedRes.ok) {
      expect(reusedRes.report.objectives[0]!.review_rounds).toBeNull();
      expect(reusedRes.report.objectives[0]!.cost_usd).toBeNull();
      expect(reusedRes.report.objectives[0]!.shadow_rows_read).toBe(1);
    }

    // Explicit raw.review_rounds and raw.cost_usd still work on reused branches
    const explicitRes = computeChangeMetrics([
      baseAttempt({ pr_number: 99, branch: 'feat/reused-single-query', review_rounds: 2, cost_usd: 4.5 }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(explicitRes.ok).toBe(true);
    if (explicitRes.ok) {
      expect(explicitRes.report.objectives[0]!.review_rounds).toBe(2);
      expect(explicitRes.report.objectives[0]!.cost_usd).toBe(4.5);
    }
  });

  test('reads valid dated shadow rows without promoting shadow cost and fails closed on shadow predecessor rounds', () => {
    const state = mkTmp('gstack-cm-cost-guard-');
    const bucket = seedBucketIdentity(state, 'acme-widget', REPO);
    const ts = '2026-12-01T10:30:00.000Z';
    writeShadowRows(bucket, 'feat/shared-flag', [
      { recorded_at_utc: ts, completed_rounds: 2, lineage: { repo: 'acme-widget', pr_number: 1, branch: 'feat/shared-flag', multi_pr_shared_thread: true }, cost: { decision_point_cumulative_list_usd: 120 } },
    ]);
    writeShadowRows(bucket, 'feat/parse-err', [
      { recorded_at_utc: ts, completed_rounds: 2, lineage: { repo: 'acme-widget', pr_number: 2, branch: 'feat/parse-err' }, cost: { decision_point_cumulative_list_usd: 15, parse_errors: ['bad_env'] } },
    ]);
    writeShadowRows(bucket, 'feat/shadow-pred', [
      { recorded_at_utc: ts, completed_rounds: 2, lineage: { repo: 'acme-widget', pr_number: 3, branch: 'feat/shadow-pred', predecessor_count: 1, supersedes_pr: '#0' }, cost: { decision_point_cumulative_list_usd: 40 } },
    ]);
    writeShadowRows(bucket, 'feat/tid-a', [
      { recorded_at_utc: ts, completed_rounds: 1, lineage: { repo: 'acme-widget', pr_number: 4, branch: 'feat/tid-a', thread_id: 'thr-shared-1' }, cost: { decision_point_cumulative_list_usd: 30 } },
    ]);
    writeShadowRows(bucket, 'feat/tid-b', [
      { recorded_at_utc: ts, completed_rounds: 1, lineage: { repo: 'acme-widget', pr_number: 5, branch: 'feat/tid-b', thread_id: 'thr-shared-1' }, cost: { decision_point_cumulative_list_usd: 50 } },
    ]);

    const res = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'feat/shared-flag', review_rounds: null, cost_usd: null }),
      baseAttempt({ pr_number: 2, branch: 'feat/parse-err', review_rounds: null, cost_usd: null }),
      baseAttempt({ pr_number: 3, branch: 'feat/shadow-pred', review_rounds: null, cost_usd: null }),
      baseAttempt({ pr_number: 4, branch: 'feat/tid-a', review_rounds: null, cost_usd: null }),
      baseAttempt({ pr_number: 5, branch: 'feat/tid-b', review_rounds: null, cost_usd: null }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });

    expect(res.ok).toBe(true);
    if (res.ok) {
      for (const o of res.report.objectives) {
        expect(o.shadow_rows_read).toBe(1);
        expect(o.review_rounds).toBeNull();
        expect(o.cost_usd).toBeNull();
      }
      expect(res.report.summary.per_objective_cost_usd.observed_count).toBe(0);
      expect(res.report.summary.per_objective_cost_usd.total_usd).toBeNull();
    }
  });

  test('validates non-terminal predecessor state and predecessor close/revert timestamps against terminal endMs', () => {
    const state = mkTmp('gstack-cm-pred-state-');
    const env = makeEnv(state);

    expect(computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'open', closed_or_merged_at_utc: null }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'open', closed_or_merged_at_utc: null }),
    ], { repo: REPO, env, nowMs: NOW_MS }).ok).toBe(false);

    expect(computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'open', closed_or_merged_at_utc: null }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'merged' }),
    ], { repo: REPO, env, nowMs: NOW_MS }).ok).toBe(false);

    expect(computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'merged', reverted_at_utc: null }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'closed' }),
    ], { repo: REPO, env, nowMs: NOW_MS }).ok).toBe(false);

    expect(computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'closed', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T12:00:00.000Z' }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'merged', created_at_utc: '2026-12-01T10:30:00.000Z', closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS }).ok).toBe(false);

    const revertedChain = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'merged', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T10:20:00.000Z', reverted_at_utc: '2026-12-01T10:30:00.000Z' }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'merged', created_at_utc: '2026-12-01T10:35:00.000Z', closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(revertedChain.ok).toBe(true);
    if (revertedChain.ok) expect(revertedChain.report.objectives[0]!.outcome).toBe('merged');
  });

  test('enforces nowMs causality on resolved attempts and shadow recorded_at_utc, plus negative validation and overflow guards', () => {
    const state = mkTmp('gstack-cm-causality-');
    const bucket = seedBucketIdentity(state, 'acme-widget', REPO);
    const earlyNow = Date.parse('2026-12-01T10:30:00.000Z');
    writeShadowRows(bucket, 'feat/causal', [
      { recorded_at_utc: '2026-12-01T10:20:00.000Z', completed_rounds: 1, lineage: { repo: 'acme-widget', pr_number: 60, branch: 'feat/causal' }, cost: { decision_point_cumulative_list_usd: 5 } },
      { recorded_at_utc: '2026-12-01T15:00:00.000Z', completed_rounds: 9, lineage: { repo: 'acme-widget', pr_number: 60, branch: 'feat/causal' }, cost: { decision_point_cumulative_list_usd: 99 } },
      { recorded_at_utc: 'not-a-date', completed_rounds: 7, lineage: { repo: 'acme-widget', pr_number: 60, branch: 'feat/causal' }, cost: { decision_point_cumulative_list_usd: 77 } },
    ]);

    const causalOpen = computeChangeMetrics([
      baseAttempt({
        pr_number: 60,
        branch: 'feat/causal',
        state: 'open',
        created_at_utc: '2026-12-01T10:00:00.000Z',
        closed_or_merged_at_utc: null,
        mechanical_wait_intervals: [{ start_utc: '2026-12-01T10:20:00.000Z', end_utc: '2026-12-01T10:28:00.000Z' }],
        review_rounds: null,
        cost_usd: null,
      }),
    ], { repo: REPO, env: makeEnv(state), nowMs: earlyNow });
    expect(causalOpen.ok).toBe(true);
    if (causalOpen.ok) {
      expect(causalOpen.report.objectives[0]!.review_rounds).toBeNull();
      expect(causalOpen.report.objectives[0]!.cost_usd).toBeNull();
      expect(causalOpen.report.objectives[0]!.shadow_rows_read).toBe(1);
    }

    const futureClose = computeChangeMetrics([baseAttempt({ closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z', mechanical_wait_intervals: [] })], { repo: REPO, env: makeEnv(state), nowMs: earlyNow });
    expect(futureClose.ok).toBe(false);
    if (!futureClose.ok) expect(futureClose.error).toContain('invalid_timestamps');
    const futureRevert = computeChangeMetrics([baseAttempt({ closed_or_merged_at_utc: '2026-12-01T10:20:00.000Z', reverted_at_utc: '2026-12-01T11:00:00.000Z', mechanical_wait_intervals: [] })], { repo: REPO, env: makeEnv(state), nowMs: earlyNow });
    expect(futureRevert.ok).toBe(false);
    if (!futureRevert.ok) expect(futureRevert.error).toContain('invalid_reverted_at');
    expect(computeChangeMetrics([baseAttempt()], { repo: REPO, env: makeEnv(state), nowMs: 1e20 }).ok).toBe(false);
    expect(computeChangeMetrics([baseAttempt({ pr_number: 10 }), baseAttempt({ pr_number: 10, branch: 'b2' })], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS }).ok).toBe(false);
    expect(computeChangeMetrics([baseAttempt({ state: 'open', closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z' })], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS }).ok).toBe(false);
    expect(computeChangeMetrics([baseAttempt({ active_intervals: [{ start_utc: '2026-12-01T10:30:00.000Z', end_utc: '2026-12-01T10:20:00.000Z' }] })], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS }).ok).toBe(false);
    expect(computeChangeMetrics([baseAttempt({ predecessor_branch: 'feat/missing' })], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS }).ok).toBe(false);
    expect(computeChangeMetrics([baseAttempt({ cost_usd: 1e305 })], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS }).ok).toBe(false);
    expect(computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', cost_usd: 1e302 }),
      baseAttempt({ pr_number: 2, branch: 'b2', cost_usd: 1e302 }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS }).ok).toBe(false);

    const partial = computeChangeMetrics([baseAttempt({ mechanical_wait_intervals: undefined })], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.report.objectives[0]!.active_execution_union_s).toBe(1200);
      expect(partial.report.objectives[0]!.measured_mechanical_wait_s).toBeNull();
      expect(partial.report.objectives[0]!.unexplained_gap_s).toBeNull();
      expect(partial.report.objectives[0]!.observation_status).toBe('incomplete');
    }
  });

  test('fails closed on duplicate .repo-identity buckets, unsafe active .jsonl beside valid .jsonl.1, relative inputPath, and duplicate CLI flags', () => {
    const dupState = mkTmp('gstack-cm-dup-bucket-');
    const b1 = seedBucketIdentity(dupState, 'acme-a', REPO);
    const b2 = seedBucketIdentity(dupState, 'acme-b', REPO);
    writeShadowRows(b1, 'feat/alpha', [{ recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 3, lineage: { repo: 'acme-a', pr_number: 10, branch: 'feat/alpha' } }]);
    writeShadowRows(b2, 'feat/alpha', [{ recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 3, lineage: { repo: 'acme-b', pr_number: 10, branch: 'feat/alpha' } }]);
    const dupRes = computeChangeMetrics([baseAttempt({ review_rounds: null, cost_usd: null })], { repo: REPO, env: makeEnv(dupState), nowMs: NOW_MS });
    expect(dupRes.ok).toBe(true);
    if (dupRes.ok) expect(dupRes.report.objectives[0]!.shadow_rows_read).toBe(0);

    const bigState = mkTmp('gstack-cm-big-shadow-');
    const bigBucket = seedBucketIdentity(bigState, 'acme-widget', REPO);
    writeShadowRows(bigBucket, 'feat/alpha', [{ recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 2, lineage: { repo: 'acme-widget', pr_number: 10, branch: 'feat/alpha' }, cost: { decision_point_cumulative_list_usd: 10 } }], '.jsonl.1');
    fs.writeFileSync(path.join(bigBucket, 'convergence-shadow', `${branchKey('feat/alpha')}.jsonl`), Buffer.alloc(4 * 1024 * 1024 + 16, 0x20));
    const bigRes = computeChangeMetrics([baseAttempt({ review_rounds: null, cost_usd: null })], { repo: REPO, env: makeEnv(bigState), nowMs: NOW_MS });
    expect(bigRes.ok).toBe(true);
    if (bigRes.ok) {
      expect(bigRes.report.objectives[0]!.review_rounds).toBeNull();
      expect(bigRes.report.objectives[0]!.cost_usd).toBeNull();
      expect(bigRes.report.objectives[0]!.shadow_rows_read).toBe(0);
    }

    // Unsafe rotated .jsonl.1 beside valid dated .jsonl also fails closed
    const bigRotState = mkTmp('gstack-cm-big-rot-');
    const bigRotBucket = seedBucketIdentity(bigRotState, 'acme-widget', REPO);
    writeShadowRows(bigRotBucket, 'feat/alpha', [{ recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 2, lineage: { repo: 'acme-widget', pr_number: 10, branch: 'feat/alpha' } }]);
    fs.writeFileSync(path.join(bigRotBucket, 'convergence-shadow', `${branchKey('feat/alpha')}.jsonl.1`), Buffer.alloc(4 * 1024 * 1024 + 16, 0x20));
    const bigRotRes = computeChangeMetrics([baseAttempt({ review_rounds: null, cost_usd: null })], { repo: REPO, env: makeEnv(bigRotState), nowMs: NOW_MS });
    expect(bigRotRes.ok).toBe(true);
    if (bigRotRes.ok) expect(bigRotRes.report.objectives[0]!.shadow_rows_read).toBe(0);

    if (process.platform !== 'win32') {
      const symState = mkTmp('gstack-cm-sym-active-');
      const outside = mkTmp('gstack-cm-sym-ext-');
      const symBucket = seedBucketIdentity(symState, 'acme-widget', REPO);
      writeShadowRows(symBucket, 'feat/alpha', [{ recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 2, lineage: { repo: 'acme-widget', pr_number: 10, branch: 'feat/alpha' }, cost: { decision_point_cumulative_list_usd: 10 } }], '.jsonl.1');
      const extFile = path.join(outside, 'ext.jsonl');
      fs.writeFileSync(extFile, JSON.stringify({ recorded_at_utc: '2026-12-01T10:30:00.000Z', lineage: { repo: 'acme-widget', pr_number: 10, branch: 'feat/alpha' } }) + '\n');
      fs.symlinkSync(extFile, path.join(symBucket, 'convergence-shadow', `${branchKey('feat/alpha')}.jsonl`));
      const symRes = computeChangeMetrics([baseAttempt({ review_rounds: null, cost_usd: null })], { repo: REPO, env: makeEnv(symState), nowMs: NOW_MS });
      expect(symRes.ok).toBe(true);
      if (symRes.ok) {
        expect(symRes.report.objectives[0]!.review_rounds).toBeNull();
        expect(symRes.report.objectives[0]!.shadow_rows_read).toBe(0);
      }
    }

    const subDir = mkTmp('gstack-cm-rel-');
    fs.writeFileSync(path.join(subDir, 'attempts.json'), JSON.stringify([baseAttempt()]), 'utf8');
    const relRes = computeChangeMetricsFromFile(subDir, makeEnv(dupState), { inputPath: 'attempts.json', repo: REPO, nowMs: NOW_MS });
    expect(relRes.ok).toBe(true);

    const f = path.join(subDir, 'attempts.json');
    expect(runCli(['metrics', '--input', '--json', '--repo', REPO], subDir, makeEnv(dupState)).status).toBe(EXIT.refused);
    expect(runCli(['metrics', '--input', f, '--input', f, '--repo', REPO], subDir, makeEnv(dupState)).status).toBe(EXIT.usage);
    expect(runCli(['metrics', '--input', f, '--repo', REPO, '--repo', REPO], subDir, makeEnv(dupState)).status).toBe(EXIT.usage);
  });

  test('bounds tagged shadow rows to attempt closeMs and fails closed on shadow predecessor markers and pre-intent reuse', () => {
    const state = mkTmp('gstack-cm-p2-reg-');
    const bucket = seedBucketIdentity(state, 'acme-widget', REPO);
    // Closed PR #30 merged at 11:00; post-close tagged row at 15:00 + undated row must NOT leak into PR #30
    writeShadowRows(bucket, 'feat/reused-post-close', [
      { recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 1, lineage: { repo: 'acme-widget', pr_number: 30, branch: 'feat/reused-post-close' }, cost: { decision_point_cumulative_list_usd: 3.5 } },
      { recorded_at_utc: '2026-12-01T15:00:00.000Z', completed_rounds: 4, lineage: { repo: 'acme-widget', pr_number: 30, branch: 'feat/reused-post-close' }, cost: { decision_point_cumulative_list_usd: 99.5 } },
      { completed_rounds: 6, lineage: { repo: 'acme-widget', pr_number: 30, branch: 'feat/reused-post-close' }, cost: { decision_point_cumulative_list_usd: 150 } },
    ]);
    // Single PR with clean row + supersedes_pr alone (predecessor_count: 0) keeps roundsBad sticky -> null
    writeShadowRows(bucket, 'feat/carried-rounds', [
      { recorded_at_utc: '2026-12-01T10:15:00.000Z', completed_rounds: 2, lineage: { repo: 'acme-widget', pr_number: 31, branch: 'feat/carried-rounds', predecessor_count: 0 } },
      { recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 3, lineage: { repo: 'acme-widget', pr_number: 31, branch: 'feat/carried-rounds', predecessor_count: 0, supersedes_pr: '#12' } },
    ]);
    // Pre-intent branch row dated before explicit t_intent_or_first_edit_utc suppresses branch-cumulative rounds
    writeShadowRows(bucket, 'feat/pre-intent', [
      { recorded_at_utc: '2026-11-01T10:00:00.000Z', completed_rounds: 5, lineage: { repo: 'acme-widget', pr_number: null, branch: 'feat/pre-intent' } },
      { recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 6, lineage: { repo: 'acme-widget', pr_number: 32, branch: 'feat/pre-intent' } },
    ]);

    const res = computeChangeMetrics([
      baseAttempt({ pr_number: 30, branch: 'feat/reused-post-close', closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z', review_rounds: null, cost_usd: null }),
      baseAttempt({ pr_number: 31, branch: 'feat/carried-rounds', review_rounds: null, cost_usd: null }),
      baseAttempt({ pr_number: 32, branch: 'feat/pre-intent', t_intent_or_first_edit_utc: '2026-12-01T09:00:00.000Z', review_rounds: null, cost_usd: null }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });

    expect(res.ok).toBe(true);
    if (res.ok) {
      const o30 = res.report.objectives.find((o) => o.pr_chain[0] === 30)!;
      const o31 = res.report.objectives.find((o) => o.pr_chain[0] === 31)!;
      const o32 = res.report.objectives.find((o) => o.pr_chain[0] === 32)!;
      expect(o30.review_rounds).toBeNull();
      expect(o30.cost_usd).toBeNull();
      expect(o30.shadow_rows_read).toBe(1);
      expect(o31.review_rounds).toBeNull();
      expect(o31.cost_usd).toBeNull();
      expect(o32.review_rounds).toBeNull();
      expect(o32.shadow_rows_read).toBe(1);
    }
  });
});

describe('change-metrics: Pass 3 and Step 11 subtractive rescope regressions', () => {
  test('uses reverted_at_utc as competing-risk abandonment time in CIF summary', () => {
    const state = mkTmp('gstack-cm-revert-cif-');
    const now = Date.parse('2026-12-01T14:00:00.000Z');
    const res = computeChangeMetrics([
      baseAttempt({
        pr_number: 1,
        branch: 'feat/rev',
        state: 'merged',
        created_at_utc: '2026-12-01T10:00:00.000Z',
        closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z',
        reverted_at_utc: '2026-12-01T13:30:00.000Z',
      }),
      baseAttempt({
        pr_number: 2,
        branch: 'feat/open',
        state: 'open',
        created_at_utc: '2026-12-01T12:30:00.000Z',
        closed_or_merged_at_utc: null,
        active_intervals: [],
        mechanical_wait_intervals: [],
      }),
    ], { repo: REPO, env: makeEnv(state), nowMs: now });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const o1 = res.report.objectives.find((o) => o.pr_chain[0] === 1)!;
      expect(o1.total_elapsed_s).toBe(12600);
      expect(o1.merged_at_utc).toBe('2026-12-01T11:00:00.000Z');
      expect(o1.reverted_at_utc).toBe('2026-12-01T13:30:00.000Z');
      expect(res.report.summary.completion_probability).toEqual({ merged: 0, abandoned: 1, open_right_censored: 0 });
    }
  });

  test('canonicalRepoIdentity round-trips single-label hosts and bracketed IPv6 idempotently and rejects non-idempotent .git leaves', () => {
    const singleLabel = canonicalRepoIdentity('ssh://git@gitlab/acme/widget');
    expect(singleLabel).toBe('gitlab/acme/widget');
    expect(canonicalRepoIdentity(singleLabel!)).toBe('gitlab/acme/widget');

    const ipv6 = canonicalRepoIdentity('https://[::1]:8443/org/repo.git');
    expect(ipv6).toBe('[::1]/org/repo');
    expect(canonicalRepoIdentity(ipv6!)).toBe('[::1]/org/repo');

    expect(canonicalRepoIdentity('https://github.com/acme/repo.git.git')).toBeNull();
    expect(canonicalRepoIdentity('https://bitbucket.example/scm/scm/proj/repo')).toBeNull();
    expect(canonicalRepoIdentity('[::1]:8443/org/repo')).toBeNull();
    expect(canonicalRepoIdentity('https://[::1]evil.com/acme/widget')).toBeNull();
    expect(canonicalRepoIdentity('https://[::1]:notaport/acme/widget')).toBeNull();
    expect(canonicalRepoIdentity('https://[:]/acme/widget')).toBeNull();
    expect(canonicalRepoIdentity('C:foo/bar')).toBeNull();
    // Linear-time rejection of 200 KiB adversarial ReDoS inputs (no quadratic backtracking)
    expect(canonicalRepoIdentity(`[${':'.repeat(200_000)}X]/a/b`)).toBeNull();
    expect(canonicalRepoIdentity(`https://[${':'.repeat(200_000)}X]/a/b`)).toBeNull();
    expect(canonicalRepoIdentity(`a${'/'.repeat(200_000)}b`)).toBeNull();
  });

  test('resolves repository-local [include] origin while ignoring ambient GIT_CONFIG_GLOBAL', () => {
    const state = mkTmp('gstack-cm-inc-state-');
    const dir = mkTmp('gstack-cm-inc-git-');
    const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
    const init = spawnSync('git', ['init', '-b', 'main', dir], { encoding: 'utf8', timeout: 10_000, env: gitEnv });
    expect(init.status).toBe(0);
    const incFile = path.join(dir, '.git', 'origin-inc.gitconfig');
    fs.writeFileSync(incFile, '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n', 'utf8');
    fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[include]\n\tpath = origin-inc.gitconfig\n', 'utf8');
    const poison = path.join(dir, 'poison.gitconfig');
    fs.writeFileSync(poison, '[remote "origin"]\n\turl = https://gitlab.com/evil/other.git\n', 'utf8');

    const res = computeChangeMetrics([baseAttempt()], {
      cwd: dir,
      env: makeEnv(state, { GIT_CONFIG_GLOBAL: poison }),
      nowMs: NOW_MS,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.report.repo).toBe(REPO);
  });

  test('enforces nowMs causality on intervals, rejects explicit review_rounds overflow, and fails closed on mixed-chain rounds', () => {
    const state = mkTmp('gstack-cm-optA-guards-');
    const env = makeEnv(state);

    const futureIv = computeChangeMetrics([
      baseAttempt({ active_intervals: [{ start_utc: '2026-12-01T10:00:00.000Z', end_utc: '2099-01-01T00:00:00.000Z' }] }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(futureIv.ok).toBe(false);
    if (!futureIv.ok) expect(futureIv.error).toContain('invalid_intervals');

    const bigRounds = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'closed', review_rounds: Number.MAX_SAFE_INTEGER }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'merged', review_rounds: 1 }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(bigRounds.ok).toBe(false);
    if (!bigRounds.ok) expect(bigRounds.error).toContain('numeric_overflow');

    const mixedChain = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'closed', review_rounds: 3 }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'merged', review_rounds: null }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(mixedChain.ok).toBe(true);
    if (mixedChain.ok) expect(mixedChain.report.objectives[0]!.review_rounds).toBeNull();
  });

  if (process.platform !== 'win32') {
    test('fails closed on shadow rotation anomaly when active .jsonl and .jsonl.1 share an inode', () => {
      const state = mkTmp('gstack-cm-rot-inode-');
      const bucket = seedBucketIdentity(state, 'acme-widget', REPO);
      const p0 = writeShadowRows(bucket, 'feat/rot', [
        { recorded_at_utc: '2026-12-01T10:30:00.000Z', completed_rounds: 4, lineage: { repo: 'acme-widget', pr_number: 10, branch: 'feat/rot' } },
      ], '.jsonl');
      fs.linkSync(p0, `${p0}.1`);

      const res = computeChangeMetrics([
        baseAttempt({ pr_number: 10, branch: 'feat/rot', review_rounds: null, cost_usd: null }),
      ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.report.objectives[0]!.review_rounds).toBeNull();
        expect(res.report.objectives[0]!.shadow_rows_read).toBe(0);
      }
    });
  }

  test('does not echo malformed JSON contents in errors or CLI stderr', () => {
    const state = mkTmp('gstack-cm-secret-err-');
    const dir = mkTmp('gstack-cm-secret-dir-');
    const badFile = path.join(dir, 'malformed.json');
    const sentinel = ['SYNTHETIC', 'BEARER', '99887766'].join('_');
    fs.writeFileSync(badFile, sentinel, 'utf8');
    const r = computeChangeMetricsFromFile(dir, makeEnv(state), { inputPath: badFile, repo: REPO, nowMs: NOW_MS });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('invalid_input_file: invalid JSON');
      expect(r.error).not.toContain(sentinel);
    }
    const cli = runCli(['metrics', '--input', badFile, '--repo', REPO], dir, makeEnv(state));
    expect(cli.status).toBe(EXIT.refused);
    expect(cli.stderr).toContain('invalid_input_file: invalid JSON');
    expect(cli.stderr).not.toContain(sentinel);
  });

  test('refuses relative local git remotes during origin inference while keeping canonical explicit --repo support', () => {
    const state = mkTmp('gstack-cm-rel-origin-');
    const repoDir = makeGitRepo('git-mirrors/acme/widget.git');
    const inferred = computeChangeMetrics([baseAttempt({ repo: 'git-mirrors/acme/widget' })], {
      cwd: repoDir,
      env: makeEnv(state),
      nowMs: NOW_MS,
    });
    expect(inferred.ok).toBe(false);
    if (!inferred.ok) expect(inferred.error).toContain('missing_or_invalid_canonical_repo');
  });

  test('rejects backwards creation times on predecessor edges, rejects intent > closeMs, and omits post-creation partial-chain intent', () => {
    const state = mkTmp('gstack-cm-edge-order-');
    const env = makeEnv(state);
    // Backwards creation order (Dec 10 predecessor -> Dec 1 successor) refused
    const backwards = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'closed', created_at_utc: '2026-12-10T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-10T11:00:00.000Z', active_intervals: [], mechanical_wait_intervals: [] }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'merged', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-11T11:00:00.000Z', active_intervals: [], mechanical_wait_intervals: [] }),
    ], { repo: REPO, env, nowMs: Date.parse('2026-12-12T00:00:00.000Z') });
    expect(backwards.ok).toBe(false);

    // Overlapping predecessor/successor creation (PR #2 opened while PR #1 still open) allowed
    const overlapChain = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', state: 'closed', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z', t_intent_or_first_edit_utc: null }),
      baseAttempt({ pr_number: 2, branch: 'b2', predecessor_pr: 1, state: 'merged', created_at_utc: '2026-12-01T10:30:00.000Z', closed_or_merged_at_utc: '2026-12-01T12:00:00.000Z', t_intent_or_first_edit_utc: '2026-12-01T10:25:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(overlapChain.ok).toBe(true);
    // PR #2 intent (10:25) is after PR #1 created_at_utc (10:00), so objective t_intent_or_first_edit_utc stays null
    if (overlapChain.ok) expect(overlapChain.report.objectives[0]!.t_intent_or_first_edit_utc).toBeNull();

    // Per-attempt t_intent_or_first_edit_utc after closed_or_merged_at_utc refused
    const lateIntent = computeChangeMetrics([
      baseAttempt({ pr_number: 3, branch: 'b3', state: 'merged', created_at_utc: '2026-12-01T10:00:00.000Z', closed_or_merged_at_utc: '2026-12-01T11:00:00.000Z', reverted_at_utc: '2026-12-01T13:00:00.000Z', t_intent_or_first_edit_utc: '2026-12-01T12:00:00.000Z' }),
    ], { repo: REPO, env, nowMs: NOW_MS });
    expect(lateIntent.ok).toBe(false);
  });

  test('aggregates unrounded cohort spend before rounding, rejects @ in paths, round-trips : path segments, and rejects bad ports', () => {
    const state = mkTmp('gstack-cm-cost-prec-');
    const res = computeChangeMetrics([
      baseAttempt({ pr_number: 1, branch: 'b1', cost_usd: 0.0000004 }),
      baseAttempt({ pr_number: 2, branch: 'b2', cost_usd: 0.0000004 }),
      baseAttempt({ pr_number: 3, branch: 'b3', cost_usd: 0.0000004 }),
    ], { repo: REPO, env: makeEnv(state), nowMs: NOW_MS });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.report.summary.per_objective_cost_usd.observed_count).toBe(3);
      expect(res.report.summary.per_objective_cost_usd.total_usd).toBe(0.000001);
    }

    expect(canonicalRepoIdentity('https://github.com/@org/repo')).toBeNull();

    const colonPath = canonicalRepoIdentity('https://github.com/org/repo:v2');
    expect(colonPath).toBe('github.com/org/repo:v2');
    expect(canonicalRepoIdentity(colonPath!)).toBe('github.com/org/repo:v2');

    expect(canonicalRepoIdentity('https://github.com:notaport/org/repo')).toBeNull();
    expect(canonicalRepoIdentity('https://github.com:0/org/repo')).toBeNull();
    expect(canonicalRepoIdentity('https://github.com:65536/org/repo')).toBeNull();
    expect(canonicalRepoIdentity('https://[::1]:0/org/repo')).toBeNull();
    expect(canonicalRepoIdentity('https://[::1]:65536/org/repo')).toBeNull();
    expect(canonicalRepoIdentity('git@github.com://[::1]/a/b')).toBeNull();
  });
  test('fails closed on ambiguous leading scm/ namespaces instead of collapsing distinct repositories', () => {
    const state = mkTmp('gstack-cm-scm-');
    const env = makeEnv(state);

    // Distinct GitLab/GitHub/Bitbucket/self-hosted 3+ segment scm/ paths refuse instead of collapsing
    for (const ambiguous of [
      'gitlab.com/scm/team/widget',
      'https://gitlab.com/scm/team/widget.git',
      'https://gitlab.com/scm/team/widget///',
      'git@gitlab.com:scm/team/widget.git',
      'git@gitlab.com:/scm/team/widget.git',
      'https://gitlab.example.com/scm/team/widget.git',
      'github.com/scm/team/widget',
      'bitbucket.org/scm/team/widget',
      'https://[2001:db8::1]/scm/team/widget',
      'https://gitlab.com/scm/team/widget/.git',
    ]) {
      expect(canonicalRepoIdentity(ambiguous)).toBeNull();
    }

    // Attempt claiming gitlab.com/scm/team/widget must NOT be accepted under gitlab.com/team/widget
    const crossNs = computeChangeMetrics(
      [baseAttempt({ repo: 'gitlab.com/scm/team/widget' })],
      { repo: 'gitlab.com/team/widget', env, nowMs: NOW_MS },
    );
    expect(crossNs.ok).toBe(false);

    // Legitimate non-stripped forms remain accepted and idempotent
    expect(canonicalRepoIdentity('gitlab.com/team/widget')).toBe('gitlab.com/team/widget');
    expect(canonicalRepoIdentity('https://github.com/scm/widget.git')).toBe('github.com/scm/widget');
    expect(canonicalRepoIdentity('https://dev.azure.com/scm/proj/_git/repo')).toBe('dev.azure.com/scm/proj/repo');

    // Bare bracketed userinfo spoofing, path brackets, and control chars before trim all fail closed
    expect(canonicalRepoIdentity(`[${'x'}@github.com/acme/widget`)).toBeNull();
    expect(canonicalRepoIdentity('[::1]@github.com/acme/widget')).toBeNull();
    expect(canonicalRepoIdentity('https://github.com/acme/[widget]')).toBeNull();
    expect(canonicalRepoIdentity('https://github.com/acme/widget]')).toBeNull();
    expect(canonicalRepoIdentity('\nhttps://github.com/acme/widget\n')).toBeNull();
    expect(canonicalRepoIdentity('https://github.com/acme/widget\nevil')).toBeNull();
  });

  test('reads remote.origin.url with NUL delimiters and rejects multiline or empty-first git config values', () => {
    const state = mkTmp('gstack-cm-gitz-');
    const env = makeEnv(state);

    // Multiline quoted remote.origin.url whose first line looks valid must fail closed
    const multilineDir = makeGitRepo('https://github.com/acme/widget.git');
    fs.writeFileSync(
      path.join(multilineDir, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = "https://github.com/acme/widget.git\\nevil"\n',
      'utf8',
    );
    const multilineRes = computeChangeMetrics([baseAttempt()], { cwd: multilineDir, env, nowMs: NOW_MS });
    expect(multilineRes.ok).toBe(false);
    if (!multilineRes.ok) expect(multilineRes.error).toBe('missing_or_invalid_canonical_repo');

    // Leading-newline quoted remote.origin.url also fails closed
    const leadNlDir = makeGitRepo('https://github.com/acme/widget.git');
    fs.writeFileSync(
      path.join(leadNlDir, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = "\\nhttps://github.com/acme/widget.git"\n',
      'utf8',
    );
    expect(computeChangeMetrics([baseAttempt()], { cwd: leadNlDir, env, nowMs: NOW_MS }).ok).toBe(false);

    // Empty first remote.origin.url followed by a second valid value fails closed instead of falling through
    const emptyFirstDir = makeGitRepo('https://github.com/acme/widget.git');
    fs.writeFileSync(
      path.join(emptyFirstDir, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ""\n\turl = https://github.com/acme/widget.git\n',
      'utf8',
    );
    expect(computeChangeMetrics([baseAttempt()], { cwd: emptyFirstDir, env, nowMs: NOW_MS }).ok).toBe(false);
  });

  test('fails closed on invalid UTF-8 input/shadow files and C0/DEL control characters in identifiers', () => {
    const state = mkTmp('gstack-cm-utf8-');
    const env = makeEnv(state);

    // Invalid UTF-8 byte inside objective_id must fail closed instead of substituting U+FFFD
    const badJsonPath = path.join(state, 'bad-utf8.json');
    const prefix = Buffer.from(JSON.stringify([baseAttempt({ objective_id: 'OBJ_PLACEHOLDER' })]), 'utf8');
    const idx = prefix.indexOf(Buffer.from('OBJ_PLACEHOLDER', 'utf8'));
    const corrupted = Buffer.concat([
      prefix.subarray(0, idx),
      Buffer.from([0x6f, 0x62, 0x6a, 0xff, 0x31]), // "objÿ1"
      prefix.subarray(idx + 'OBJ_PLACEHOLDER'.length),
    ]);
    fs.writeFileSync(badJsonPath, corrupted);
    const badFileRes = computeChangeMetricsFromFile(state, env, { inputPath: badJsonPath, repo: REPO, nowMs: NOW_MS });
    expect(badFileRes.ok).toBe(false);
    if (!badFileRes.ok) expect(badFileRes.error).toContain('unreadable file');

    // Invalid UTF-8 in shadow file fails closed to shadow_rows_read=0 even beside a valid dated row and valid .jsonl.1
    const projDir = path.join(state, 'projects', 'acme-widget');
    const shadowDir = path.join(projDir, 'convergence-shadow');
    fs.mkdirSync(shadowDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, '.repo-identity'), `remote:${REPO}\n`, 'utf8');
    const validRow = JSON.stringify({ recorded_at_utc: '2026-12-01T10:30:00.000Z', lineage: { repo: 'acme-widget', pr_number: 10, branch: 'feat/alpha' } }) + '\n';
    fs.writeFileSync(path.join(shadowDir, `${branchKey('feat/alpha')}.jsonl.1`), validRow, 'utf8');
    fs.writeFileSync(
      path.join(shadowDir, `${branchKey('feat/alpha')}.jsonl`),
      Buffer.concat([Buffer.from(validRow, 'utf8'), Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a])]),
    );
    const shadowRes = computeChangeMetrics([baseAttempt()], { repo: REPO, env, nowMs: NOW_MS });
    expect(shadowRes.ok).toBe(true);
    if (shadowRes.ok) expect(shadowRes.report.objectives[0]!.shadow_rows_read).toBe(0);

    // C0/DEL control characters in objective_id, branch, or predecessor_branch fail closed
    for (const badStr of ['feat/\x1b[31mred', 'feat/\tbranch', 'feat/\x07bell', 'feat/\x7fdel']) {
      expect(computeChangeMetrics([baseAttempt({ objective_id: badStr })], { repo: REPO, env, nowMs: NOW_MS }).ok).toBe(false);
      expect(computeChangeMetrics([baseAttempt({ branch: badStr })], { repo: REPO, env, nowMs: NOW_MS }).ok).toBe(false);
    }
  });

  test('rejects credentialed scheme-less, prefixed-scheme, single-slash, and file:/ remotes without echoing secrets in library or CLI', () => {
    const state = mkTmp('gstack-cm-secret-leak-');
    const env = makeEnv(state);
    const tok = ['SYNTH', 'TOK', '9876'].join('_');
    const host = 'github.com';

    const slashTok = ['SYNTH', 'P1/P2', '9876'].join('_');
    for (const bad of [
      `oauth2:${tok}@${host}/acme/widget.git`,
      `oauth2:${tok}@${host}:acme/widget.git`,
      `oauth2:${slashTok}@${host}/acme/widget.git`,
      `oauth2:${tok}/@${host}/acme/widget.git`,
      `bot.ci:${tok}/@${host}/acme/widget.git`,
      `${slashTok}@${host}/acme/widget.git`,
      `${tok}/@${host}/acme/widget.git`,
      `https://${tok}/@${host}/acme/widget.git`,
      `https://u:443/${slashTok}@${host}/acme/widget.git`,
      `https://a.b/${tok}/@${host}/acme/widget.git`,
      `[::1]/${slashTok}@${host}/acme/widget.git`,
      `[::1]/${tok}/@${host}/acme/widget.git`,
      `git@https://u:${tok}@${host}/acme/widget.git`,
      `u@ssh://t:${tok}@${host}:22/acme/widget.git`,
      `https:/u:${tok}@${host}/acme/widget.git`,
      `https:/u:${slashTok}@${host}/acme/widget.git`,
      `git@https:/u:${tok}@${host}/acme/widget.git`,
      `git@${host}:u:${tok}@evil.example/acme/widget.git`,
      'file:/etc/passwd/acme/widget',
      `a:${'/'.repeat(200_000)}x`,
    ]) {
      expect(canonicalRepoIdentity(bad)).toBeNull();
      const r = computeChangeMetrics([baseAttempt({ repo: bad })], { repo: REPO, env, nowMs: NOW_MS });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).not.toContain(tok);
        expect(r.error).not.toContain('P1/P2');
      }
    }

    // Legitimate credentialed scheme and SCP URLs (userinfo before host, no @ in path) still normalize safely without echoing secrets
    expect(canonicalRepoIdentity(`https://oauth2:${tok}@${host}/acme/widget.git`)).toBe('github.com/acme/widget');
    expect(canonicalRepoIdentity(`git@${host}:acme/widget.git`)).toBe('github.com/acme/widget');

    // CLI usage errors must redact values and never echo credentials from --repo= or positional args
    const inputPath = path.join(state, 'in.json');
    fs.writeFileSync(inputPath, JSON.stringify([baseAttempt()]), 'utf8');
    const eqCli = runCli(['metrics', '--input', inputPath, `--repo=https://oauth2:${tok}@${host}/acme/widget.git`], state, env);
    expect(eqCli.status).toBe(2);
    expect(eqCli.stderr).toContain("'--repo=<redacted>'");
    expect(eqCli.stderr).not.toContain(tok);

    const posCli = runCli(['metrics', '--input', inputPath, `https://oauth2:${tok}@${host}/acme/widget.git`], state, env);
    expect(posCli.status).toBe(2);
    expect(posCli.stderr).toContain("'<redacted>'");
    expect(posCli.stderr).not.toContain(tok);
  });
});
