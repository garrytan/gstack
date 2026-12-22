/**
 * End-to-end and unit regressions for wiring live objective USD spend from
 * lib/capy-review-pass.js into gstack-review-dispatch / review-convergence-bridge.
 *
 * Value: protects=Pass 3+ convergence halts at an explicit caller cost ceiling ($150.00) with stop_objective_cost_ceiling // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
 *   while uncapped default cost stays observational and continues at $149.99 (negative control) even when input.record/input.jam are omitted,
 *   stage dispatch halts if spend crosses the explicit cap mid-pass, and ReviewLogError raises
 *   REVIEW_FINISH_TOKEN_MISSING for tokenless completed /ship review rows;
 *   fails_when=cumulative_cost_usd stays $0.00 in production because capy-review-pass.js never
 *   forwards thread.get cost.dollars into gstack-review-dispatch, $149.99 falsely stops, or
 *   tokenless via:ship review rows silently write uncaptured bindings;
 *   seam=lib/capy-review-pass.js -> bin/gstack-review-dispatch -> bin/gstack-review-plan ->
 *   lib/review-convergence-bridge.ts -> lib/review-convergence.ts, and lib/review-evidence.ts;
 *   no_claim=live Capy billing backend or live LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { slugFromEnvironment } from '../lib/bin-context';
import * as branchRounds from '../lib/branch-review-rounds';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import { evaluateStatelessContinuationPolicy } from '../lib/review-convergence-bridge';
import { convergenceShadowPath, type ShadowConvergenceTelemetry } from '../lib/review-convergence-shadow';
import { bindReview, ReviewLogError } from '../lib/review-evidence';
import { BIN, host, runPass } from './helpers/review-pass-harness';
import { saveReaderAnswers } from './helpers/reviewer-answer';

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length > 0) {
    fs.rmSync(cleanups.pop()!, { recursive: true, force: true });
  }
});

function setupConvergingBranch(branch: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-conv-cost-')));
  cleanups.push(root);
  const repoDir = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  const gitConfig = path.join(root, 'gitconfig');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(
    gitConfig,
    '[user]\n\tname = Test Author\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n',
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: BIN + path.delimiter + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_STATE_DIR: stateRoot,
    GSTACK_SWEEP_ROOTS: repoDir,
    HOME: homeDir,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
  };
  delete env.GSTACK_CONVERGENCE_DISABLED;
  delete env.GSTACK_REVIEW_CAP_MODE;
  delete env.GSTACK_REVIEW_CONVERGENCE_ROLLBACK;
  delete env.GSTACK_REVIEW_CONVERGENCE_PILOT;
  delete env.GSTACK_LAB_ACTIVE;
  delete env.GSTACK_LAB_NAME;
  delete env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS;
  delete env.GSTACK_OBJECTIVE_ENFORCE_WALL_CLOCK;
  delete env.GSTACK_OBJECTIVE_COST_USD;
  delete env.GSTACK_OBJECTIVE_LIST_COST_USD;
  delete env.GSTACK_OBJECTIVE_CHARGED_COST_USD;
  delete env.GSTACK_SKIP_SHADOW_TELEMETRY;

  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
    return (r.stdout ?? '').trim();
  };

  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }) + '\n');
  fs.writeFileSync(path.join(repoDir, 'src-app.ts'), 'export const v = 0;\n');
  git('add', '.');
  git('commit', '-m', 'init main');
  git('checkout', '-b', branch);

  const lines = Array.from({ length: 80 }, (_, i) => 'export const r1_' + i + ' = ' + i + ';').join('\n') + '\n';
  fs.writeFileSync(path.join(repoDir, 'src-app.ts'), lines);
  git('add', '.');
  git('commit', '-m', 'round 1 impl');
  const h1 = git('rev-parse', 'HEAD');
  const t1 = git('rev-parse', 'HEAD^{tree}');

  fs.appendFileSync(path.join(repoDir, 'src-app.ts'), 'export const r2_fix = true;\n');
  git('add', '.');
  git('commit', '-m', 'round 2 fixes');
  const h2 = git('rev-parse', 'HEAD');
  const t2 = git('rev-parse', 'HEAD^{tree}');

  fs.appendFileSync(path.join(repoDir, 'src-app.ts'), 'export const r3_fix = true;\n');
  git('add', '.');
  git('commit', '-m', 'round 3 fixes');
  const h3 = git('rev-parse', 'HEAD');

  slugFromEnvironment(stateRoot, repoDir, { scope: 'repository' });
  const summary = branchRounds.readBranchRoundSummary(repoDir, env, { base: 'main' })!;
  const branchId = createHash('sha256').update(branch).digest('hex');
  const now = Date.now();
  const ts1Start = new Date(now - 360_000).toISOString();
  const ts1End = new Date(now - 300_000).toISOString();
  const ts2Start = new Date(now - 240_000).toISOString();
  const ts2End = new Date(now - 180_000).toISOString();

  const makeFinding = (idx: number, severity: 'high' | 'medium', rev: string, closed: boolean) => ({
    finding_id: 'f-' + idx,
    root_cause_id: 'rc-' + idx,
    fingerprint: 'src-app.ts:' + idx + ':defect',
    path: 'src-app.ts',
    line: idx,
    severity,
    blocking: true,
    action: closed ? 'closed' : 'open',
    ...(closed ? { status: 'verified_closed' } : {}),
    ledger_id: 'p1/specialist-batched#' + idx,
    summary: 'defect ' + idx,
    evidence: { reproducer_type: 'test_case', reference: 'test/f' + idx + '.test.ts', revision_sha: rev },
  });

  const r1Findings = [
    makeFinding(1, 'high', h1, false),
    makeFinding(2, 'high', h1, false),
    makeFinding(3, 'high', h1, false),
    makeFinding(4, 'medium', h1, false),
    makeFinding(5, 'medium', h1, false),
    makeFinding(6, 'medium', h1, false),
  ];
  const r2Findings = [
    makeFinding(1, 'high', h2, true),
    makeFinding(2, 'high', h2, true),
    makeFinding(3, 'high', h2, true),
    makeFinding(4, 'medium', h2, true),
    makeFinding(5, 'medium', h2, false),
    makeFinding(6, 'medium', h2, false),
  ];

  fs.mkdirSync(path.dirname(summary.review_log), { recursive: true });
  const rows = [
    {
      skill: 'review',
      via: 'ship',
      pass: 1,
      review_scope: 'frozen',
      status: 'issues_found',
      completed: true,
      converged: false,
      commit_full: h1,
      tree: t1,
      wtree: t1,
      timestamp: ts1End,
      review_binding: { state: 'incomplete', start_wtree: t1, end_wtree: t1, started_at: ts1Start, branch_id: branchId },
      findings: r1Findings,
    },
    {
      skill: 'review',
      via: 'ship',
      pass: 2,
      review_scope: 'frozen',
      status: 'issues_found',
      completed: true,
      converged: false,
      commit_full: h2,
      tree: t2,
      wtree: t2,
      timestamp: ts2End,
      review_binding: { state: 'incomplete', start_wtree: t2, end_wtree: t2, started_at: ts2Start, branch_id: branchId },
      findings: r2Findings,
    },
  ];
  fs.writeFileSync(summary.review_log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const ledger: branchRounds.BranchRoundLedger = {
    v: 1,
    branch,
    slug: summary.slug,
    updated_at: ts2End,
    rounds: [
      {
        id: 'r1',
        round_kind: 'full',
        source: 'dispatch',
        head: h1,
        tree: t1,
        started_at: ts1Start,
        completed_at: ts1End,
        status: 'issues_found',
        blocking_open: r1Findings.map(f => f.root_cause_id),
        evidence_paths: [],
      },
      {
        id: 'r2',
        round_kind: 'full',
        source: 'dispatch',
        head: h2,
        tree: t2,
        started_at: ts2Start,
        completed_at: ts2End,
        status: 'issues_found',
        blocking_open: ['rc-5', 'rc-6'],
        evidence_paths: [],
      },
    ],
    stops: [],
  };
  fs.mkdirSync(path.dirname(summary.file), { recursive: true });
  fs.writeFileSync(summary.file, JSON.stringify(ledger, null, 2) + '\n');

  const readShadow = (): ShadowConvergenceTelemetry[] => {
    const p = convergenceShadowPath(env, summary.slug, branch);
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as ShadowConvergenceTelemetry);
  };

  return { root, repoDir, stateRoot, env, slug: summary.slug, h1, h2, h3, readShadow };
}

describe('review-convergence-bridge cost ceiling policy & typed ReviewLogError', () => {
  test('evaluateStatelessContinuationPolicy enforces explicit caller cost cap and stays uncapped by default', () => {
    const baseEnv: NodeJS.ProcessEnv = { GSTACK_REVIEW_CAP_MODE: 'convergence' };
    const uncappedDefault = evaluateStatelessContinuationPolicy(
      { ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: '150', GSTACK_OBJECTIVE_CHARGED_COST_USD: '3.83' }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
      { nextPass: 3 },
    );
    expect(uncappedDefault.allowed).toBe(true);
    expect(uncappedDefault.step).toBe('full');

    const atCeiling = evaluateStatelessContinuationPolicy(
      { ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: '150', GSTACK_OBJECTIVE_MAX_COST_USD: '150', GSTACK_OBJECTIVE_CHARGED_COST_USD: '3.83' }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
      { nextPass: 3 },
    );
    expect(atCeiling.allowed).toBe(false);
    expect(atCeiling.step).toBe('stop');
    expect(atCeiling.reason).toContain('$150.00'); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input

    const belowCeiling = evaluateStatelessContinuationPolicy(
      { ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: '149.99', GSTACK_OBJECTIVE_MAX_COST_USD: '150', GSTACK_OBJECTIVE_CHARGED_COST_USD: '3.83' }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
      { nextPass: 3 },
    );
    expect(belowCeiling.allowed).toBe(true);
    expect(belowCeiling.step).toBe('full');

    expect(evaluateStatelessContinuationPolicy({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' }, { nextPass: 3 }).allowed).toBe(true);
    expect(evaluateStatelessContinuationPolicy({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable', GSTACK_OBJECTIVE_MAX_COST_USD: '150' }, { nextPass: 3 }).allowed).toBe(false); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    expect(evaluateStatelessContinuationPolicy({ ...baseEnv, GSTACK_OBJECTIVE_MAX_COST_USD: 'bogus' }, { nextPass: 3 }).allowed).toBe(false);
  });

  test('bindReview throws typed ReviewLogError(REVIEW_FINISH_TOKEN_MISSING) for tokenless completed via:ship review rows', () => {
    let thrown: unknown;
    try {
      bindReview(
        {
          skill: 'review',
          via: 'ship',
          pass: 1,
          review_scope: 'frozen',
          completed: true,
          converged: true,
          status: 'clean',
          findings: [],
        },
        '',
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ReviewLogError);
    expect((thrown as ReviewLogError).code).toBe('REVIEW_FINISH_TOKEN_MISSING');
    expect((thrown as ReviewLogError).message).toContain('REVIEW_FINISH_TOKEN_MISSING');
  });
});

describe.skipIf(process.platform === 'win32')('end-to-end capy-review-pass.js -> gstack-review-dispatch explicit objective cost ceiling', () => {
  test('Pass 3 stops at explicit caller cost cap with stop_objective_cost_ceiling and zero subagents dispatched (even without input.record/input.jam)', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-stop-cap');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: '$150.00', charged_dollars: '$3.83' } }) as never; // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input

    const out = path.join(fx.root, 'out-p3');
    const res = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });

    expect(res).toContain('STOP:');
    expect(res).toContain('PR_ROUND_CAP:');
    expect(res).toContain('stop_objective_cost_ceiling');
    expect(res).toContain('objective_cost_ceiling_reached');
    expect(h.creates).toHaveLength(0);

    const shadow = fx.readShadow();
    expect(shadow.length).toBeGreaterThanOrEqual(1);
    const last = shadow.at(-1)!;
    expect(last.cost.observed).toBe(true);
    expect(last.cost.decision_point_cumulative_list_usd).toBe(150); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    expect(last.cost.decision_point_cumulative_charged_usd).toBe(3.83);
  }, 180_000);

  test('Negative control: Pass 3 continues at $149.99 list USD without input.record/input.jam and emits BUDGET_NOTE skipped', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-continue-149');
    const h = host(fx.repoDir, fx.env);
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: '$149.99', charged_dollars: '$3.83' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const res = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });

    expect(res).not.toContain('STOP:');
    expect(res).toContain('CONVERGENCE_CONTINUE:');
    expect(res).toContain('BUDGET_NOTE: skipped (missing input.record/input.step)');
    expect(res).toContain('NEXT: judge (Phase 4)');
    expect(h.creates.length).toBeGreaterThan(0);

    const shadow = fx.readShadow();
    expect(shadow.length).toBeGreaterThanOrEqual(1);
    expect(shadow.at(-1)!.cost.observed).toBe(true);
    expect(shadow.at(-1)!.cost.decision_point_cumulative_list_usd).toBe(149.99);
    expect(shadow.at(-1)!.cost.decision_point_cumulative_charged_usd).toBe(3.83);
  }, 180_000);

  test('Mid-pass ceiling: Pass 3 admitted at $145.00 halts before staging red-team when spend crosses explicit caller cap even with cost.tokens absent', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-midpass-stage');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    let call = 0;
    h.tools.thread.get = async () => {
      call++;
      return { cost: { dollars: call === 1 ? '$145.00' : '$152.50', charged_dollars: '$4.10' } } as never;
    };

    const out = path.join(fx.root, 'out-p3');
    const res = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
    });

    expect(res).toContain('STOP:');
    expect(res).toContain('PR_ROUND_CAP:');
    expect(res).toContain('$152.50');
    expect(call).toBeGreaterThanOrEqual(2);
    expect(h.creates.some(c => c.title.includes('specialist-batched'))).toBe(true);
    expect(h.creates.some(c => c.title.includes('red-team'))).toBe(false);
  }, 180_000);

  test('Caller override: explicit GSTACK_OBJECTIVE_LIST_COST_USD=25 is not defeated by live charged_dollars=$180.00', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-caller-override');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: '25' });
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: '$180.00', charged_dollars: '$180.00' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const res = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });

    expect(res).not.toContain('STOP:');
    expect(res).toContain('CONVERGENCE_CONTINUE:');
    expect(res).toContain('NEXT: judge (Phase 4)');
    const shadow = fx.readShadow();
    expect(shadow.length).toBeGreaterThanOrEqual(1);
    expect(shadow.at(-1)!.cost.decision_point_cumulative_list_usd).toBe(25);
    expect(shadow.at(-1)!.cost.decision_point_cumulative_charged_usd).toBeNull();
  }, 180_000);

  test('Poll-resume ceiling: when spend crosses explicit caller cap while Call 1 subagent is still running, Call 2 stops active subagents cleanly', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-poll-resume-stop');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }, { hang: () => true }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    let spend = '$145.00';
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: spend, charged_dollars: '$3.83' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const res1 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      budgetMs: 1,
      tickMs: 1,
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res1).toContain('NEXT: poll');
    expect(h.creates.length).toBeGreaterThanOrEqual(1);
    expect(h.stops).toEqual([]);

    spend = '$155.00';
    const res2 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res2).toContain('STOP:');
    expect(res2).toContain('PR_ROUND_CAP:');
    expect(res2).toContain('stopped active subagent(s) 1');
    expect(res2).not.toContain('zero prompts or subagents dispatched');
    expect(h.stops).toEqual(['1']);

    // Stopped reader is marked failed in pass-manifest.json so later resume fails closed
    const mfAfter = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as { readers: Array<{ stage: string; state: string; error?: string }> };
    const specReader = mfAfter.readers.find(r => r.stage === 'specialists')!;
    expect(specReader.state).toBe('failed');
    expect(specReader.error).toContain('stopped by cap refusal');
  }, 180_000);

  test('Intent reconciliation on PR_ROUND_CAP: stops live subagent matched by title and marks intent reader failed', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-intent-stop');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }, { hang: () => true }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    let spend = '$145.00';
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: spend, charged_dollars: '$3.83' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const res1 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      budgetMs: 1,
      tickMs: 1,
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res1).toContain('NEXT: poll');
    // Simulate crash between subagent.create and mark('created'): revert manifest reader to state='intent' without path
    const mfPath = path.join(out, 'pass-manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
    const spec = mf.readers.find(r => r.stage === 'specialists')!;
    spec.state = 'intent';
    delete spec.path;
    fs.writeFileSync(mfPath, JSON.stringify(mf));

    spend = '$155.00';
    const res2 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res2).toContain('STOP:');
    expect(res2).toContain('PR_ROUND_CAP:');
    expect(res2).toContain('stopped active subagent(s) 1');
    expect(res2).not.toContain('zero prompts or subagents dispatched');
    expect(h.stops).toEqual(['1']);
    const mfAfter = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<{ stage: string; state: string; path?: string }> };
    const specAfter = mfAfter.readers.find(r => r.stage === 'specialists')!;
    expect(specAfter.state).toBe('failed');
    expect(specAfter.path).toBe('1');
  }, 180_000);

  test('Stage PR_ROUND_CAP stops running sibling subagent in active stage (e.g. voices retry while adversarial-native runs)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stage-stop-')));
    cleanups.push(root);
    const repoDir = path.join(root, 'repo');
    const stateRoot = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    const gitConfig = path.join(root, 'gitconfig');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(gitConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: BIN + path.delimiter + (process.env.PATH ?? ''),
      GSTACK_STATE_ROOT: stateRoot,
      GSTACK_HOME: stateRoot,
      GSTACK_STATE_DIR: stateRoot,
      GSTACK_SWEEP_ROOTS: repoDir,
      HOME: homeDir,
      GSTACK_APPROVALS_MIRROR: '0',
      GSTACK_CAPY: '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitConfig,
    };
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
    };
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(repoDir, 'package.json'), '{"name":"demo"}\n');
    fs.writeFileSync(path.join(repoDir, 'src-app.ts'), 'export const v = 0;\n');
    git('add', '.');
    git('commit', '-m', 'init');
    git('checkout', '-b', 'feat/stage-sibling-stop');
    fs.writeFileSync(path.join(repoDir, 'src-app.ts'), Array.from({ length: 80 }, (_, i) => 'export const v' + i + ' = ' + i + ';').join('\n') + '\n');
    git('add', '.');
    git('commit', '-m', 'feat');

    const out = path.join(root, 'out-voices');
    const seed = spawnSync(
      path.join(BIN, 'gstack-review-dispatch'),
      ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--voices', '--', '--gate-tagged', '0', '--depth-floor', 'full'],
      { cwd: repoDir, env, encoding: 'utf8', timeout: 60_000 },
    );
    expect(seed.status, seed.stdout + seed.stderr).toBe(0);
    const mfPath = path.join(out, 'pass-manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
    const native = mf.readers.find(r => r.role === 'adversarial-native')!;
    const outside = mf.readers.find(r => r.role === 'outside-voice')!;
    native.state = 'created';
    native.path = '1';
    outside.state = 'planned';
    fs.writeFileSync(mfPath, JSON.stringify(mf));

    const shimDir = path.join(root, 'shim-stage-cap');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(
      path.join(shimDir, 'gstack-review-dispatch'),
      '#!/usr/bin/env bash\n'
      + 'if [ "$1" = "stage" ]; then echo "PR_ROUND_CAP: branch=feat rounds=2/2 (objective_cost_ceiling_reached)"; exit 3; fi\n'
      + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
      { mode: 0o755 },
    );
    const hStage = host(repoDir, { ...env, PATH: shimDir + path.delimiter + env.PATH }, { hang: () => true });
    await hStage.tools.subagent.create({ tasks: [{ title: String(native.title), prompt: 'running native' }], start: { machine: 'shared' } });

    const res = await runPass(hStage, {
      base: 'main',
      out,
      pass: 'p1',
      stage: 'voices',
      laneModel: 'google/gemini-4-neon',
      models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
      planFlags: ['--gate-tagged', '0'],
    });
    expect(res).toContain('STOP:');
    expect(res).toContain('PR_ROUND_CAP: stage voices');
    expect(res).toContain('stopped active subagent(s) 1');
    expect(hStage.stops).toEqual(['1']);
    const mfAfter = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<{ role: string; state: string; error?: string }> };
    const nativeAfter = mfAfter.readers.find(r => r.role === 'adversarial-native')!;
    expect(nativeAfter.state).toBe('failed');
    expect(nativeAfter.error).toContain('stopped by cap refusal');

    // Stage transient PR_HISTORY_UNAVAILABLE leaves running sibling subagent alive
    const mfTrans = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
    mfTrans.readers.find(r => r.role === 'adversarial-native')!.state = 'created';
    mfTrans.readers.find(r => r.role === 'adversarial-native')!.path = '1';
    mfTrans.readers.find(r => r.role === 'outside-voice')!.state = 'planned';
    fs.writeFileSync(mfPath, JSON.stringify(mfTrans));
    fs.writeFileSync(
      path.join(shimDir, 'gstack-review-dispatch'),
      '#!/usr/bin/env bash\n'
      + 'if [ "$1" = "stage" ]; then echo "PR_HISTORY_UNAVAILABLE: branch=feat rounds=1/2 (PR_HISTORY_UNAVAILABLE: hosted check failed)"; exit 3; fi\n'
      + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
      { mode: 0o755 },
    );
    const hStageTrans = host(repoDir, { ...env, PATH: shimDir + path.delimiter + env.PATH }, { hang: () => true });
    await hStageTrans.tools.subagent.create({ tasks: [{ title: String(native.title), prompt: 'running native' }], start: { machine: 'shared' } });
    const resTrans = await runPass(hStageTrans, {
      base: 'main',
      out,
      pass: 'p1',
      stage: 'voices',
      laneModel: 'google/gemini-4-neon',
      models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
      planFlags: ['--gate-tagged', '0'],
    });
    expect(resTrans).toContain('STOP: PR_HISTORY_UNAVAILABLE:');
    expect(resTrans).toContain('existing active subagent(s) 1 left running');
    expect(hStageTrans.stops).toEqual([]);

    // Stage PR_ROUND_CAP carrying hydrateOrRefuse's transient hosted/persist errors at rounds>=cap also leaves active sibling subagent alive
    for (const [msg, wantStop] of [
      ['PR_ROUND_CAP: branch=feat rounds=2/2 (PR_HISTORY_UNAVAILABLE: hosted PR history check failed: gh api 503)', 'STOP: PR_ROUND_CAP: hosted PR history check failed'],
      ['PR_ROUND_CAP: branch=feat rounds=2/2 (discovered PR review history could not be persisted: EACCES)', 'STOP: PR_ROUND_CAP: discovered PR review history could not be persisted'],
    ] as const) {
      fs.writeFileSync(
        path.join(shimDir, 'gstack-review-dispatch'),
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "stage" ]; then echo ' + JSON.stringify(msg) + '; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const resStageHist = await runPass(hStageTrans, {
        base: 'main',
        out,
        pass: 'p1',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--gate-tagged', '0'],
      });
      expect(resStageHist).toContain(wantStop);
      expect(resStageHist).toContain('existing active subagent(s) 1 left running');
      expect(hStageTrans.stops).toEqual([]);
    }
  }, 180_000);

  test('Admitted convergence poll-resume encountering PR_ROUND_CAP-prefixed history/persist failure preserves running readers and resumes after outage clears', async () => {
    const fx = setupConvergingBranch('feat/convergence-transient-outage');
    let shouldHang = true;
    const h = host(fx.repoDir, fx.env, { hang: () => shouldHang });
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: '$145.00', charged_dollars: '$3.83' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const res1 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      budgetMs: 1,
      tickMs: 1,
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res1).toContain('NEXT: poll');
    expect(h.creates.length).toBeGreaterThanOrEqual(1);
    expect(h.stops).toEqual([]);

    const shimDir = path.join(fx.root, 'shim-transient-cap');
    fs.mkdirSync(shimDir, { recursive: true });
    const shimEnv = { ...fx.env, PATH: shimDir + path.delimiter + fx.env.PATH };
    const mfPath = path.join(out, 'pass-manifest.json');

    for (const [msg, wantStop] of [
      ['PR_ROUND_CAP: branch=feat/convergence-transient-outage rounds=2/2 (PR_HISTORY_UNAVAILABLE: hosted PR history check failed: gh api 503)', 'STOP: PR_ROUND_CAP: hosted PR history check failed'],
      ['PR_ROUND_CAP: branch=feat/convergence-transient-outage rounds=2/2 head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa tree=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb wtree=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb dirty=false (PR_HISTORY_UNAVAILABLE: hosted PR history check failed (gh api 503))', 'STOP: PR_ROUND_CAP: hosted PR history check failed'],
      ['PR_ROUND_CAP: branch=feat/convergence-transient-outage rounds=2/2 (convergence fail-closed: hosted PR history unavailable (gh api 503))', 'STOP: PR_ROUND_CAP: hosted PR history check failed'],
      ['PR_ROUND_CAP: branch=feat/convergence-transient-outage rounds=2/2 (discovered PR review history could not be persisted: EACCES)', 'STOP: PR_ROUND_CAP: discovered PR review history could not be persisted'],
    ] as const) {
      fs.writeFileSync(
        path.join(shimDir, 'gstack-review-dispatch'),
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then echo ' + JSON.stringify(msg) + '; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const hOutage = { ...h, env: shimEnv };
      // Run program with shim PATH while sharing the same fake subagent host
      const resOutage = await runPass({
        ...h,
        tools: {
          ...h.tools,
          capy: {
            bash: async ({ command }: { command: string }) => {
              const r = spawnSync('bash', ['-c', command], { cwd: fx.repoDir, env: shimEnv, encoding: 'utf8', timeout: 60_000 });
              return { exit_code: r.status ?? 1, output: (r.stdout ?? '') + (r.stderr ?? '') };
            },
          },
        },
      } as typeof h, {
        base: 'main',
        out,
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
      });
      void hOutage;
      expect(resOutage).toContain(wantStop);
      expect(resOutage).toContain('existing active subagent(s) 1 left running');
      expect(h.stops).toEqual([]);
      const mfMid = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<{ stage: string; state: string }> };
      expect(mfMid.readers.find(r => r.stage === 'specialists')!.state).toBe('created');
    }

    // Outage clears: original pass resumes cleanly and finishes without recreating specialist reader
    shouldHang = false;
    const resResume = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(resResume).toContain('NEXT: judge');
    expect(h.stops).toEqual([]);
    expect(h.creates.filter(c => c.title.includes('specialist-batched')).length).toBe(1);
  }, 180_000);

  test('Pass 3+ uncapped proceeds best-effort when cost telemetry is unavailable; persisted caps fail closed pre-pass and mid-pass with open review start', async () => {
    // 0. Uncapped Pass 3+ proceeds cleanly when thread.get throws, omits cost.dollars, or returns unparseable dollars (both Step 9 and Step 11 voices)
    {
      const fxUn = setupConvergingBranch('feat/cost-unavailable-uncapped-proceed');
      const unEnv = { ...fxUn.env };
      delete unEnv.GSTACK_OBJECTIVE_MAX_COST_USD;
      const hUn = host(fxUn.repoDir, unEnv);
      let call = 0;
      hUn.tools.thread.get = async () => {
        call++;
        if (call === 1) throw new Error('transient billing API outage');
        return { cost: { tokens: 250_000 } } as never;
      };
      const outUn = path.join(fxUn.root, 'out-p3-uncapped');
      const resUn = await runPass(hUn, {
        base: 'main',
        out: outUn,
        pass: 'p3',
        logStart: ['review'],
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '1'],
      });
      expect(resUn).not.toContain('STOP:');
      expect(resUn).toContain('NEXT: judge');
      expect(hUn.creates.length).toBeGreaterThanOrEqual(2);
      const tokUn = /REVIEW_LOG_START: review token=(\S+)/.exec(resUn)![1]!;
      const shaUn = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: fxUn.repoDir, env: unEnv, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      expect(spawnSync(path.join(BIN, 'gstack-review-log'), [JSON.stringify({
        skill: 'review', via: 'ship', timestamp: new Date().toISOString(), status: 'clean',
        issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, pass: 3,
        review_scope: 'frozen', commit: shaUn, findings: [],
      }), '--finish', tokUn], { cwd: fxUn.repoDir, env: unEnv, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
      hUn.tools.thread.get = async () => { throw new Error('billing down during uncapped Step 11'); };
      const resUnV = await runPass(hUn, {
        base: 'main',
        out: outUn,
        pass: 'p3',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '1'],
      });
      expect(resUnV).not.toContain('STOP:');
      expect(resUnV).toContain('NEXT: judge');
    }

    // 0b. Inherited/persisted cap (max_cumulative_cost_usd in review-convergence state without env cap) strictly fails closed pre-pass and mid-pass with open review start
    {
      const fxPers = setupConvergingBranch('feat/cost-unavailable-persisted-cap');
      const persEnv = { ...fxPers.env };
      delete persEnv.GSTACK_OBJECTIVE_MAX_COST_USD;
      const sumPers = branchRounds.readBranchRoundSummary(fxPers.repoDir, persEnv, { base: 'main' })!;
      const convPath = convergenceStatePath(persEnv, sumPers.slug, sumPers.branch);
      fs.mkdirSync(path.dirname(convPath), { recursive: true });
      fs.writeFileSync(convPath, JSON.stringify({ pilot_config: { max_cumulative_cost_usd: 150 } }) + '\n'); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit persisted cap test input
      const hPers = host(fxPers.repoDir, persEnv);
      hPers.tools.thread.get = async () => ({ cost: { tokens: 250_000 } } as never);
      const resPers = await runPass(hPers, {
        base: 'main',
        out: path.join(fxPers.root, 'out-p3-persisted'),
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(resPers).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hPers.creates).toHaveLength(0);

      let persCalls = 0;
      const hPersMid = host(fxPers.repoDir, persEnv);
      hPersMid.tools.thread.get = async () => {
        persCalls++;
        if (persCalls === 1) return { cost: { tokens: 250_000, dollars: '$20.00', charged_dollars: '$1.00' } } as never;
        throw new Error('mid-pass billing outage with open review start');
      };
      const resPersMid = await runPass(hPersMid, {
        base: 'main',
        out: path.join(fxPers.root, 'out-p3-persisted-mid'),
        pass: 'p3',
        logStart: ['review'],
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(resPersMid).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(resPersMid).not.toContain('NEXT: judge');
      expect(hPersMid.creates.some(c => c.title.includes('red-team'))).toBe(false);
    }
  }, 180_000);

  test('Pass 3+ under explicit cap fails closed when tools.thread.get throws or omits cost.dollars, while preserving running poll readers and caller env overrides', async () => {
    const capEnv = (env: NodeJS.ProcessEnv) => ({ ...env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    // 1. Fresh Pass 3+ entry under explicit cap with throwing thread.get or missing cost.dollars dispatches zero subagents
    for (const [label, getter] of [
      ['throws', async () => { throw new Error('thread billing API outage'); }],
      ['missing-dollars', async () => ({ cost: { tokens: 250_000, charged_dollars: '$3.83' } })],
      ['unparseable-dollars', async () => ({ cost: { tokens: 250_000, dollars: 'N/A', charged_dollars: '$3.83' } })],
    ] as const) {
      const fx = setupConvergingBranch('feat/cost-unavailable-' + label);
      const h = host(fx.repoDir, capEnv(fx.env));
      h.tools.thread.get = getter as never;
      const res = await runPass(h, {
        base: 'main',
        out: path.join(fx.root, 'out-p3'),
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(res, label).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(res, label).toContain('NEXT: stop');
      expect(h.creates, label).toHaveLength(0);
    }

    // 1b. Transient thread.get failure on convergence entry and Step 11 voices after Step 9 issues_found writes ZERO cap-refusal stops and recovers cleanly
    {
      const fx = setupConvergingBranch('feat/cost-unavailable-voices-recover');
      let failGet = true;
      const h = host(fx.repoDir, capEnv(fx.env));
      h.tools.thread.get = async () => {
        if (failGet) throw new Error('transient billing outage');
        return { cost: { tokens: 250_000, dollars: '$120.00', charged_dollars: '$3.00' } } as never;
      };
      const outP3 = path.join(fx.root, 'out-p3');
      // Outage on fresh Pass 3 convergence entry stops pre-admission with COST_SENSOR_UNAVAILABLE, creates NO manifest at outP3, and writes ZERO stops
      const resEntryOutage = await runPass(h, {
        base: 'main',
        out: outP3,
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '1'],
      });
      expect(resEntryOutage).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(h.creates).toHaveLength(0);
      expect(fs.existsSync(path.join(outP3, 'pass-manifest.json'))).toBe(false);
      const roundsDir0 = path.join(fx.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'review-rounds');
      const roundFiles0 = fs.readdirSync(roundsDir0).filter(f => f.endsWith('.json'));
      const ledger0 = JSON.parse(fs.readFileSync(path.join(roundsDir0, roundFiles0[0]!), 'utf8')) as { stops?: unknown[]; rounds?: unknown[] };
      expect(ledger0.stops ?? []).toHaveLength(0);
      expect(ledger0.rounds ?? []).toHaveLength(2);

      // Recover -> retrying the EXACT SAME outP3/p3 succeeds cleanly (no retired_zero_readers deadlock!)
      failGet = false;
      const resP3 = await runPass(h, {
        base: 'main',
        out: outP3,
        pass: 'p3',
        logStart: ['review'],
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '1'],
      });
      expect(resP3).toContain('NEXT: judge');
      const tokenMatch = /REVIEW_LOG_START: review token=(\S+)/.exec(resP3);
      expect(tokenMatch).not.toBeNull();
      // Log Step 9 with issues_found (non-empty unresolved blockers) so summary.evidence.valid is false
      const headSha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const row = JSON.stringify({
        skill: 'review', via: 'ship', timestamp: new Date().toISOString(), status: 'issues_found',
        issues_found: 1, critical: 1, informational: 0, completed: true, converged: false, pass: 3,
        review_scope: 'frozen', commit: headSha,
        findings: [{ fingerprint: 'app.ts:1:bug', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'specialist' }],
      });
      const logged = spawnSync(path.join(BIN, 'gstack-review-log'), [row, '--finish', tokenMatch![1]!], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
      expect(logged.status, logged.stderr).toBe(0);

      // Outage during Step 11 voices on shared convergence manifest stops with COST_SENSOR_UNAVAILABLE and writes ZERO cap-refusal stops
      failGet = true;
      const resVoicesFail = await runPass(h, {
        base: 'main',
        out: outP3,
        pass: 'p3',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '1'],
      });
      expect(resVoicesFail).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      const roundsDir = path.join(fx.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'review-rounds');
      const roundFiles = fs.readdirSync(roundsDir).filter(f => f.endsWith('.json'));
      expect(roundFiles.length).toBeGreaterThan(0);
      const ledgerAfterFail = JSON.parse(fs.readFileSync(path.join(roundsDir, roundFiles[0]!), 'utf8')) as { stops?: unknown[] };
      expect(ledgerAfterFail.stops ?? []).toHaveLength(0);

      // Outage clears -> Step 11 voices succeeds cleanly without permanent PR_ROUND_CAP deadlock
      failGet = false;
      const resVoicesOk = await runPass(h, {
        base: 'main',
        out: outP3,
        pass: 'p3',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '1'],
      });
      expect(resVoicesOk).not.toContain('STOP:');
      expect(resVoicesOk).toContain('NEXT: judge');
    }

    // 2. Mid-pass stage fails closed before red-team if thread.get fails after specialists settle
    {
      const fx = setupConvergingBranch('feat/cost-unavailable-stage');
      const h = host(fx.repoDir, capEnv(fx.env));
      let calls = 0;
      h.tools.thread.get = async () => {
        calls++;
        if (calls === 1) return { cost: { tokens: 250_000, dollars: '$145.00', charged_dollars: '$3.83' } } as never;
        throw new Error('mid-pass billing API outage');
      };
      const res = await runPass(h, {
        base: 'main',
        out: path.join(fx.root, 'out-p3'),
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(res).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(h.creates.some(c => c.title.includes('red-team'))).toBe(false);
    }

    // 3. Poll-resume transient thread.get outage leaves active subagent running instead of killing it
    {
      const fx = setupConvergingBranch('feat/cost-unavailable-poll');
      const h = host(fx.repoDir, capEnv(fx.env), { hang: () => true });
      let failGet = false;
      h.tools.thread.get = async () => {
        if (failGet) throw new Error('transient billing outage');
        return { cost: { tokens: 250_000, dollars: '$145.00', charged_dollars: '$3.83' } } as never;
      };
      const out = path.join(fx.root, 'out-p3');
      const res1 = await runPass(h, {
        base: 'main',
        out,
        pass: 'p3',
        budgetMs: 1,
        tickMs: 1,
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(res1).toContain('NEXT: poll');
      failGet = true;
      const res2 = await runPass(h, {
        base: 'main',
        out,
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(res2).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(res2).toContain('existing active subagent(s) 1 left running');
      expect(h.stops).toEqual([]);
    }

    // 3b. Hosted-hydrated convergence (0 local review-rounds, PR body carries 2 prior rounds, omitted --prior-rounds) fails closed with COST_SENSOR_UNAVAILABLE, dispatches 0 subagents, writes 0 stops, and recovers when thread.get returns
    {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-hosted-conv-cost-')));
      cleanups.push(root);
      const repoDir = path.join(root, 'repo');
      const stateRoot = path.join(root, 'state');
      const homeDir = path.join(root, 'home');
      const gitConfig = path.join(root, 'gitconfig');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.writeFileSync(gitConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n');
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: BIN + path.delimiter + (process.env.PATH ?? ''),
        GSTACK_STATE_ROOT: stateRoot,
        GSTACK_HOME: stateRoot,
        GSTACK_STATE_DIR: stateRoot,
        GSTACK_SWEEP_ROOTS: repoDir,
        HOME: homeDir,
        GSTACK_APPROVALS_MIRROR: '0',
        GSTACK_CAPY: '',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: gitConfig,
      };
      delete baseEnv.GSTACK_OBJECTIVE_LIST_COST_USD;
      delete baseEnv.GSTACK_OBJECTIVE_CHARGED_COST_USD;
      delete baseEnv.GSTACK_OBJECTIVE_COST_USD;
      delete baseEnv.GSTACK_REVIEW_CAP_MODE;
      const git = (...args: string[]) => {
        const r = spawnSync('git', args, { cwd: repoDir, env: baseEnv, encoding: 'utf8', timeout: 30_000 });
        if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
        return r.stdout.trim();
      };
      git('init', '-b', 'main');
      git('remote', 'add', 'origin', 'https://github.com/example/demo.git');
      fs.writeFileSync(path.join(repoDir, 'package.json'), '{"name":"demo"}\n');
      fs.writeFileSync(path.join(repoDir, 'src-app.ts'), 'export const v = 0;\n');
      git('add', '.');
      git('commit', '-m', 'init');
      git('checkout', '-b', 'feat/hosted-hydrated-cost-outage');
      fs.writeFileSync(path.join(repoDir, 'src-app.ts'), Array.from({ length: 80 }, (_, i) => 'export const v' + i + ' = ' + i + ';').join('\n') + '\n');
      git('add', '.');
      git('commit', '-m', 'feat');
      const prJsonPath = path.join(root, 'pr.json');
      const prBody = '## Summary\n\nTwo prior rounds.\n\n```gstack-ship-receipt\n' + JSON.stringify({ schema_version: 1, head: '1'.repeat(40), run: 'w2', review_loop: { passes: 2, blocking_found: 2, deferred: 0, rounds: 2 } }) + '\n```\n';
      fs.writeFileSync(prJsonPath, JSON.stringify({ body: prBody }));
      const stubDir = path.join(root, 'gh-stub');
      fs.mkdirSync(stubDir, { recursive: true });
      fs.writeFileSync(
        path.join(stubDir, 'gh'),
        '#!/bin/sh\ncase "$*" in *"pr view"*) cat ' + JSON.stringify(prJsonPath) + ';; *"pr list"*) echo 777;; *) exit 1;; esac\n',
        { mode: 0o755 },
      );
      const envGh = { ...baseEnv, PATH: stubDir + path.delimiter + baseEnv.PATH };
      const hHosted = host(repoDir, envGh);
      hHosted.tools.thread.get = async () => { throw new Error('thread billing outage during hosted hydration'); };
      // Real hosted-hydrated PR with 0 local review records proceeds without authoritative_round_count_mismatch (counts are telemetry-only)
      const outHosted1 = path.join(root, 'out-hosted-1');
      const resHostedOk = await runPass(hHosted, {
        base: 'main',
        out: outHosted1,
        pass: 'p1',
        planFlags: ['--gate-tagged', '0'],
      });
      expect(resHostedOk).not.toContain('authoritative_round_count_mismatch');
      expect(resHostedOk).toContain('NEXT: judge');

      // Defense-in-depth post-load guard: even if dispatch emits a convergence_mode=true manifest after local plan saw rounds=0, capy-review-pass.js stops with COST_SENSOR_UNAVAILABLE, cancels rendered briefs, and dispatches 0 subagents
      const shimDir = path.join(root, 'shim-conv-postload');
      fs.mkdirSync(shimDir, { recursive: true });
      const realDisp = path.join(BIN, 'gstack-review-dispatch');
      const outHosted2 = path.join(root, 'out-hosted-2');
      fs.writeFileSync(
        path.join(shimDir, 'gstack-review-dispatch'),
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then\n'
        + '  ' + JSON.stringify(realDisp) + ' "$@"\n'
        + '  rc=$?\n'
        + '  if [ $rc -eq 0 ] && [ -f ' + JSON.stringify(path.join(outHosted2, 'pass-manifest.json')) + ' ]; then\n'
        + '    node -e "const fs=require(\'fs\');const p=process.argv[1];const m=JSON.parse(fs.readFileSync(p,\'utf8\'));m.convergence_mode=true;m.convergence_round=3;fs.writeFileSync(p,JSON.stringify(m));" ' + JSON.stringify(path.join(outHosted2, 'pass-manifest.json')) + '\n'
        + '  fi\n'
        + '  exit $rc\n'
        + 'fi\n'
        + 'exec ' + JSON.stringify(realDisp) + ' "$@"\n',
        { mode: 0o755 },
      );
      const freshRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-postload-guard-')));
      cleanups.push(freshRoot);
      const freshRepo = path.join(freshRoot, 'repo');
      const freshState = path.join(freshRoot, 'state');
      fs.mkdirSync(freshRepo, { recursive: true });
      fs.mkdirSync(freshState, { recursive: true });
      const freshEnv = { ...capEnv(baseEnv), GSTACK_STATE_ROOT: freshState, GSTACK_HOME: freshState, GSTACK_STATE_DIR: freshState, GSTACK_SWEEP_ROOTS: freshRepo, PATH: shimDir + path.delimiter + baseEnv.PATH };
      const fgit = (...args: string[]) => {
        const r = spawnSync('git', args, { cwd: freshRepo, env: freshEnv, encoding: 'utf8', timeout: 30_000 });
        if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
      };
      fgit('init', '-b', 'main');
      fs.writeFileSync(path.join(freshRepo, 'package.json'), '{"name":"demo"}\n');
      fs.writeFileSync(path.join(freshRepo, 'src-app.ts'), 'export const v = 0;\n');
      fgit('add', '.');
      fgit('commit', '-m', 'init');
      fgit('checkout', '-b', 'feat/postload-conv-guard');
      fs.writeFileSync(path.join(freshRepo, 'src-app.ts'), Array.from({ length: 80 }, (_, i) => 'export const v' + i + ' = ' + i + ';').join('\n') + '\n');
      fgit('add', '.');
      fgit('commit', '-m', 'feat');
      let postFail = true;
      const hPost = host(freshRepo, freshEnv);
      hPost.tools.thread.get = async () => {
        if (postFail) throw new Error('thread billing outage');
        return { cost: { tokens: 250_000, dollars: '$40.00', charged_dollars: '$1.00' } } as never;
      };
      const resPost = await runPass(hPost, {
        base: 'main',
        out: outHosted2,
        pass: 'p1',
        planFlags: ['--gate-tagged', '0'],
      });
      expect(resPost).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hPost.creates).toHaveLength(0);
      const ledgerText = fs.readFileSync(path.join(outHosted2, 'review-ledger.jsonl'), 'utf8');
      expect(ledgerText).toContain('cancelled');
      // After recovery, a fresh pass succeeds (cancelled zero-reader round was retired cleanly)
      postFail = false;
      const resPostRecover = await runPass(hPost, {
        base: 'main',
        out: path.join(freshRoot, 'out-hosted-3'),
        pass: 'p2',
        planFlags: ['--gate-tagged', '0'],
      });
      expect(resPostRecover).not.toContain('STOP:');
      expect(resPostRecover).toContain('NEXT: judge');
    }

    // 3c. Missing tools.thread.get fails closed on Pass 3+ with COST_SENSOR_UNAVAILABLE and 0 subagents
    {
      const fx = setupConvergingBranch('feat/missing-thread-get');
      const hMissing = host(fx.repoDir, capEnv(fx.env));
      delete (hMissing.tools as Record<string, unknown>).thread;
      const resMissing = await runPass(hMissing, {
        base: 'main',
        out: path.join(fx.root, 'out-p3-missing'),
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(resMissing).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hMissing.creates).toHaveLength(0);
    }

    // 3d. Separate voices_only manifest on Pass 3+ (rounds=3 > cap=2) fails closed even with empty/stale planFlags when thread.get fails
    {
      const fx = setupConvergingBranch('feat/voices-only-conv-outage');
      let failVoices = false;
      const hV = host(fx.repoDir, capEnv(fx.env));
      hV.tools.thread.get = async () => {
        if (failVoices) throw new Error('thread billing outage on voices_only retry');
        return { cost: { tokens: 250_000, dollars: '$120.00', charged_dollars: '$3.00' } } as never;
      };
      const outStep9 = path.join(fx.root, 'out-p3-step9');
      const resS9 = await runPass(hV, {
        base: 'main',
        out: outStep9,
        pass: 'p3',
        logStart: ['review'],
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '1'],
      });
      expect(resS9).toContain('NEXT: judge');
      const tok = /REVIEW_LOG_START: review token=(\S+)/.exec(resS9)![1]!;
      const sha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const s9Row = JSON.stringify({
        skill: 'review', via: 'ship', timestamp: new Date().toISOString(), status: 'clean',
        issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, pass: 3,
        review_scope: 'frozen', commit: sha, findings: [],
      });
      expect(spawnSync(path.join(BIN, 'gstack-review-log'), [s9Row, '--finish', tok], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
      // Create a separate voices_only manifest (no convergence_mode stamped) with planned reader
      const outVoicesOnly = path.join(fx.root, 'out-p3-voices-only');
      const seededV = spawnSync(
        path.join(BIN, 'gstack-review-dispatch'),
        ['pass', '--base', 'main', '--out', outVoicesOnly, '--pass', 'p3v', '--voices', '--', '--pass', '3', '--last', 'full', '--gate-tagged', '1'],
        { cwd: fx.repoDir, env: { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: '120' }, encoding: 'utf8', timeout: 60_000 },
      );
      expect(seededV.status, seededV.stdout + seededV.stderr).toBe(0);
      const createsBefore = hV.creates.length;
      failVoices = true;
      // Even with empty planFlags (or stale --pass 2 --last full), voices_only Pass 3+ MUST fail closed with COST_SENSOR_UNAVAILABLE
      for (const flags of [[], ['--gate-tagged', '1'], ['--pass', '2', '--last', 'full', '--gate-tagged', '1']]) {
        const resVO = await runPass(hV, {
          base: 'main',
          out: outVoicesOnly,
          pass: 'p3v',
          stage: 'voices',
          laneModel: 'google/gemini-4-neon',
          models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
          planFlags: flags,
        });
        expect(resVO, JSON.stringify(flags)).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
        expect(hV.creates.length, JSON.stringify(flags)).toBe(createsBefore);
      }
      // Even with GSTACK_REVIEW_PLAN_TIMEOUT_MS=1 (plan would time out), voices_only Pass 3+ still fails closed deterministically via read-only evaluateDispatchGate
      const hVTimeout = host(fx.repoDir, { ...capEnv(fx.env), GSTACK_REVIEW_PLAN_TIMEOUT_MS: '1' });
      hVTimeout.tools.thread.get = async () => { throw new Error('thread billing outage + plan timeout'); };
      const resVTimeout = await runPass(hVTimeout, {
        base: 'main',
        out: outVoicesOnly,
        pass: 'p3v',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: [],
      });
      expect(resVTimeout).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hVTimeout.creates).toHaveLength(0);

      // Recovery: once thread.get returns, separate voices_only manifest dispatches cleanly
      failVoices = false;
      const resVOk = await runPass(hV, {
        base: 'main',
        out: outVoicesOnly,
        pass: 'p3v',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--gate-tagged', '1'],
      });
      expect(resVOk).not.toContain('STOP:');
      expect(resVOk).toContain('NEXT: judge');
    }

    // 3e. Non-convergence dispatches at rounds === 2 (rounds === cap) succeed when thread.get throws (no false COST_SENSOR_UNAVAILABLE)
    {
      const fx = setupConvergingBranch('feat/round2-nonconv-cost-outage');
      // Finish round 2 cleanly on current HEAD so branch is at rounds=2/2 with clean Step 9 on HEAD
      const headSha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const headFull = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const treeFull = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const roundsDir = path.join(fx.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'review-rounds');
      const rFile = path.join(roundsDir, fs.readdirSync(roundsDir).find(f => f.endsWith('.json'))!);
      const ledger = JSON.parse(fs.readFileSync(rFile, 'utf8')) as { rounds: Array<Record<string, unknown>> };
      // Trim both review-rounds ledger and reviews.jsonl back to 1 prior round so Pass 2 is truly Round 2 (rounds=1->2, non-convergence)
      const outP2 = path.join(fx.root, 'out-p2');
      ledger.rounds = ledger.rounds.slice(0, 1);
      fs.writeFileSync(rFile, JSON.stringify(ledger, null, 2));
      const logFile2 = path.join(fx.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'feat-round2-nonconv-cost-outage-reviews.jsonl');
      const logLines2 = fs.readFileSync(logFile2, 'utf8').trim().split('\n');
      fs.writeFileSync(logFile2, logLines2.slice(0, 1).join('\n') + '\n');
      const h2 = host(fx.repoDir, fx.env);
      h2.tools.thread.get = async () => { throw new Error('thread billing outage on round 2'); };
      const resP2 = await runPass(h2, {
        base: 'main',
        out: outP2,
        pass: 'p2',
        logStart: ['review'],
        planFlags: ['--pass', '1', '--last', 'full', '--fixed-blocking', '--gate-tagged', '1'],
      });
      expect(resP2).not.toContain('STOP:');
      expect(resP2).toContain('NEXT: judge');
      const tok2 = /REVIEW_LOG_START: review token=(\S+)/.exec(resP2)![1]!;
      const answered = (JSON.parse(logLines2[0]!).findings as Array<{ fingerprint: string; severity: string }>).map(({ fingerprint, severity }) => ({
        fingerprint, severity, blocking: true, status: 'verified_closed',
        evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: fingerprint, verification_receipt: 'reviewer: read the fixed code' },
      }));
      saveReaderAnswers({ work: fx.repoDir, env: fx.env }, answered.map(f => f.fingerprint));
      const cleanR2 = JSON.stringify({
        skill: 'review', via: 'ship', timestamp: new Date().toISOString(), status: 'clean',
        issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, pass: 2,
        review_scope: 'frozen', commit: headSha, findings: answered,
      });
      expect(spawnSync(path.join(BIN, 'gstack-review-log'), [cleanR2, '--finish', tok2], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
      // (a) Same-manifest Round 2 Step 11 voices succeeds despite thread.get outage
      const resP2Voices = await runPass(h2, {
        base: 'main',
        out: outP2,
        pass: 'p2',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--pass', '2', '--last', 'full', '--gate-tagged', '1'],
      });
      expect(resP2Voices).not.toContain('STOP:');
      expect(resP2Voices).toContain('NEXT: judge');
      // (b) Clean rounds === 2 NEXT: done returns PASS: none next=done despite thread.get outage
      const resDone = await runPass(h2, {
        base: 'main',
        out: path.join(fx.root, 'out-done'),
        pass: 'p3done',
        planFlags: ['--pass', '2', '--last', 'full', '--adversarial-ran', '--gate-tagged', '0'],
      });
      expect(resDone).not.toContain('STOP:');
      expect(resDone).toContain('PASS: none next=done');
      // (c) Separate p2-voices manifest at rounds === 2 succeeds despite thread.get outage (fresh branch at rounds=2/2 with no shared voices started)
      const fxV2 = setupConvergingBranch('feat/round2-separate-voices-outage');
      const rDirV2 = path.join(fxV2.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'review-rounds');
      const rFileV2 = path.join(rDirV2, fs.readdirSync(rDirV2).find(f => f.endsWith('.json'))!);
      const lV2 = JSON.parse(fs.readFileSync(rFileV2, 'utf8')) as { rounds: Array<Record<string, unknown>> };
      const hShaV2 = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: fxV2.repoDir, env: fxV2.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const hFullV2 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fxV2.repoDir, env: fxV2.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const tFullV2 = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: fxV2.repoDir, env: fxV2.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      lV2.rounds[1] = { ...lV2.rounds[1], head: hFullV2, tree: tFullV2, wtree: tFullV2, status: 'clean', completed_at: new Date().toISOString() };
      fs.writeFileSync(rFileV2, JSON.stringify(lV2, null, 2));
      const logV2 = path.join(fxV2.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'feat-round2-separate-voices-outage-reviews.jsonl');
      const existingLogV2 = fs.readFileSync(logV2, 'utf8').trim().split('\n');
      fs.writeFileSync(logV2, existingLogV2.slice(0, 1).join('\n') + '\n' + JSON.stringify({
        skill: 'review', via: 'ship', timestamp: new Date().toISOString(), status: 'clean',
        issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, pass: 2,
        review_scope: 'frozen', commit: hShaV2, commit_full: hFullV2, tree: tFullV2, dirty: false, findings: [],
        review_binding: { state: 'exact', start_wtree: tFullV2, end_wtree: tFullV2, started_at: new Date().toISOString(), branch_id: 'test' },
      }) + '\n');
      const hSepV2 = host(fxV2.repoDir, fxV2.env);
      hSepV2.tools.thread.get = async () => { throw new Error('thread billing outage on separate p2-voices'); };
      const resSepV2 = await runPass(hSepV2, {
        base: 'main',
        out: path.join(fxV2.root, 'out-p2-voices'),
        pass: 'p2v',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--pass', '2', '--last', 'full', '--gate-tagged', '1'],
      });
      expect(resSepV2).not.toContain('STOP:');
      expect(resSepV2).toContain('NEXT: judge');
      // (d) Captain-authorized read-only verification pass at rounds === 2 succeeds despite thread.get outage
      const fxRo = setupConvergingBranch('feat/round2-readonly-outage');
      const roHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fxRo.repoDir, env: fxRo.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const roApprove = spawnSync(
        path.join(BIN, 'gstack-approvals'),
        ['grant', '--scope', 'branch', '--branch', 'feat/round2-readonly-outage', '--kind', 'review-read-only', '--head', roHead, '--by', 'captain', '--reason', 'final verify'],
        { cwd: fxRo.repoDir, env: fxRo.env, encoding: 'utf8', timeout: 30_000 },
      );
      if (roApprove.status === 0) {
        const hRo = host(fxRo.repoDir, capEnv(fxRo.env));
        hRo.tools.thread.get = async () => { throw new Error('thread billing outage on read-only verify'); };
        const resRo = await runPass(hRo, {
          base: 'main',
          out: path.join(fxRo.root, 'out-ro'),
          pass: 'p3ro',
          planFlags: ['--pass', '2', '--last', 'full', '--gate-tagged', '0'],
        });
        expect(resRo).not.toContain('COST_SENSOR_UNAVAILABLE');
      }
      void headFull; void treeFull;
    }

    // 3f. The old two-round switches (fixed2, ROLLBACK=1, PILOT=0, persisted rollback) do nothing: the spend cap's own stop is what refuses the pass
    {
      for (const [label, extraEnv] of [
        ['fixed2', { GSTACK_REVIEW_CAP_MODE: 'fixed2' }],
        ['rollback', { GSTACK_REVIEW_CONVERGENCE_ROLLBACK: '1' }],
        ['pilot-off', { GSTACK_REVIEW_CONVERGENCE_PILOT: '0' }],
      ] as const) {
        const fx = setupConvergingBranch('feat/killswitch-' + label);
        const hK = host(fx.repoDir, { ...capEnv(fx.env), ...extraEnv });
        hK.tools.thread.get = async () => { throw new Error('billing outage during killswitch'); };
        const resK = await runPass(hK, {
          base: 'main',
          out: path.join(fx.root, 'out-p3'),
          pass: 'p3',
          planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
        });
        expect(resK, label).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
        expect(resK, label).not.toContain('PR_ROUND_CAP');
        expect(hK.creates, label).toHaveLength(0);
      }

      // Persisted rollback_state.active=true does nothing either
      {
        const fxP = setupConvergingBranch('feat/killswitch-persisted-rollback');
        const convDir = path.join(fxP.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'review-convergence');
        fs.mkdirSync(convDir, { recursive: true });
        const branchSlug = 'feat-killswitch-persisted-rollback';
        const convFiles = fs.readdirSync(path.join(fxP.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'review-rounds')).filter(f => f.endsWith('.json'));
        const keyBase = convFiles[0] ? convFiles[0].replace(/\.json$/, '') : branchSlug;
        fs.writeFileSync(path.join(convDir, keyBase + '.json'), JSON.stringify({
          pilot_config: { rollback_state: { active: true, triggered_reasons: ['operator emergency rollback'] } },
        }, null, 2) + '\n');
        const hP = host(fxP.repoDir, capEnv(fxP.env));
        hP.tools.thread.get = async () => { throw new Error('billing outage during persisted rollback'); };
        const resP = await runPass(hP, {
          base: 'main',
          out: path.join(fxP.root, 'out-p3'),
          pass: 'p3',
          planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
        });
        expect(resP).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
        expect(resP).not.toContain('PR_ROUND_CAP');
        expect(hP.creates).toHaveLength(0);
      }

      // Active Pass 3 manifest resume with running subagent + ROLLBACK=1 + throwing thread.get dispatches nothing new and leaves the running reader alone
      const fxAct = setupConvergingBranch('feat/killswitch-active-p3');
      let failAct = false;
      const hAct = host(fxAct.repoDir, capEnv(fxAct.env), { hang: () => true });
      hAct.tools.thread.get = async () => {
        if (failAct) throw new Error('billing outage during active rollback');
        return { cost: { tokens: 250_000, dollars: '$120.00', charged_dollars: '$3.00' } } as never;
      };
      const outAct = path.join(fxAct.root, 'out-p3');
      const r1 = await runPass(hAct, {
        base: 'main',
        out: outAct,
        pass: 'p3',
        budgetMs: 1,
        tickMs: 1,
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(r1).toContain('NEXT: poll');
      failAct = true;
      const hActRollback = {
        ...hAct,
        tools: {
          ...hAct.tools,
          capy: {
            bash: async ({ command }: { command: string }) => {
              const r = spawnSync('bash', ['-c', command], { cwd: fxAct.repoDir, env: { ...capEnv(fxAct.env), GSTACK_REVIEW_CONVERGENCE_ROLLBACK: '1' }, encoding: 'utf8', timeout: 60_000 });
              return { exit_code: r.status ?? 1, output: (r.stdout ?? '') + (r.stderr ?? '') };
            },
          },
        },
      } as typeof hAct;
      const r2 = await runPass(hActRollback, {
        base: 'main',
        out: outAct,
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(r2).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(r2).not.toContain('PR_ROUND_CAP');
      expect(hAct.stops).toEqual([]);
    }

    // 3g. Retry-incomplete of a failed Pass 3 convergence round during thread.get outage does NOT mutate or delete the existing convergence round / superseded_attempts, and same-out retry succeeds after recovery
    {
      const fxR = setupConvergingBranch('feat/retry-incomplete-cost-outage');
      let failR = false;
      const hR = host(fxR.repoDir, capEnv(fxR.env), { fail: (title) => title.includes('specialist-batched') });
      hR.tools.thread.get = async () => {
        if (failR) throw new Error('billing outage during retry-incomplete');
        return { cost: { tokens: 250_000, dollars: '$120.00', charged_dollars: '$3.00' } } as never;
      };
      const outFailed = path.join(fxR.root, 'out-p3-failed');
      const resFailed = await runPass(hR, {
        base: 'main',
        out: outFailed,
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(resFailed).toContain('STOP:');
      const rDirR = path.join(fxR.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'review-rounds');
      const rFileR = path.join(rDirR, fs.readdirSync(rDirR).find(f => f.endsWith('.json'))!);
      const beforeBytes = fs.readFileSync(rFileR, 'utf8');
      const beforeLedger = JSON.parse(beforeBytes) as { rounds: Array<{ id: string; convergence_mode?: boolean }> };
      expect(beforeLedger.rounds).toHaveLength(3);
      expect(beforeLedger.rounds[2]!.convergence_mode).toBe(true);

      // Fresh retry-incomplete pass during cost-sensor outage MUST stop pre-admission and leave review-rounds/<branch>.json byte-for-byte untouched
      failR = true;
      const outRetry = path.join(fxR.root, 'out-p3-retry');
      const createsBeforeR = hR.creates.length;
      const resRetryOutage = await runPass(hR, {
        base: 'main',
        out: outRetry,
        pass: 'p3-retry',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(resRetryOutage).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hR.creates.length).toBe(createsBeforeR);
      expect(fs.existsSync(path.join(outRetry, 'pass-manifest.json'))).toBe(false);
      expect(fs.readFileSync(rFileR, 'utf8')).toBe(beforeBytes);

      // After recovery, retrying the EXACT SAME outRetry/p3-retry succeeds via retry-incomplete (superseded_attempts=1, rounds still 3)
      failR = false;
      const hR2 = host(fxR.repoDir, capEnv(fxR.env));
      hR2.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: '$120.00', charged_dollars: '$3.00' } } as never);
      const resRetryOk = await runPass(hR2, {
        base: 'main',
        out: outRetry,
        pass: 'p3-retry',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(resRetryOk).not.toContain('STOP:');
      expect(resRetryOk).toContain('NEXT: judge');
      const afterLedger = JSON.parse(fs.readFileSync(rFileR, 'utf8')) as { rounds: Array<{ superseded_attempts?: unknown[] }> };
      expect(afterLedger.rounds).toHaveLength(3);
      expect((afterLedger.rounds[2]!.superseded_attempts ?? []).length).toBe(1);
    }

    // 4. Explicit caller GSTACK_OBJECTIVE_LIST_COST_USD override still succeeds when thread.get throws
    {
      const fx = setupConvergingBranch('feat/cost-unavailable-override');
      const h = host(fx.repoDir, { ...capEnv(fx.env), GSTACK_OBJECTIVE_LIST_COST_USD: '25' });
      h.tools.thread.get = async () => { throw new Error('thread billing API outage'); };
      const res = await runPass(h, {
        base: 'main',
        out: path.join(fx.root, 'out-p3'),
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
      });
      expect(res).toContain('NEXT: judge');
      expect(res).not.toContain('STOP:');
    }
  }, 360_000);

  test('Ambiguous intent titles on PR_ROUND_CAP leave unrelated subagents untouched and report unresolved intents', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-ambiguous-intent');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }, { hang: () => true }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    let spend = '$145.00';
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: spend, charged_dollars: '$3.83' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const res1 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      budgetMs: 1,
      tickMs: 1,
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
    });
    expect(res1).toContain('NEXT: poll');
    const mfPath = path.join(out, 'pass-manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
    const spec = mf.readers.find(r => r.stage === 'specialists')!;
    spec.state = 'intent';
    delete spec.path;
    fs.writeFileSync(mfPath, JSON.stringify(mf));

    // Add a second live subagent carrying the identical title (e.g. another run/repo managed by the same parent)
    await h.tools.subagent.create({
      tasks: [{ title: String(spec.title), prompt: 'other run reader' }],
      start: { machine: 'shared' },
    });

    spend = '$155.00';
    const res2 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
    });
    expect(res2).toContain('STOP: PR_ROUND_CAP:');
    expect(res2).toContain('unresolved intent reader(s) ' + String(spec.reader));
    expect(res2).not.toContain('stopped active subagent(s)');
    expect(h.stops).toEqual([]);

    const mfAfter = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<{ stage: string; state: string; path?: string }> };
    const specAfter = mfAfter.readers.find(r => r.stage === 'specialists')!;
    expect(specAfter.state).toBe('intent');
    expect(specAfter.path).toBeUndefined();

    // Intent reader whose sole title match has a path already recorded on another manifest reader also stays unresolved
    const mfOwned = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
    const red = mfOwned.readers.find(r => r.stage === 'red-team')!;
    const specOwned = mfOwned.readers.find(r => r.stage === 'specialists')!;
    specOwned.state = 'collected';
    specOwned.path = '2';
    red.state = 'intent';
    red.title = 'ship p3 red-team-owned-path';
    delete red.path;
    fs.writeFileSync(mfPath, JSON.stringify(mfOwned));
    const hOwned = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }, { hang: () => true }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    hOwned.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: '$155.00', charged_dollars: '$3.83' } }) as never;
    hOwned.tools.subagent.list = async () => ({ tasks: [{ path: '2', title: 'ship p3 red-team-owned-path', status: 'working' }], total: 1 }) as never;
    const resOwned = await runPass(hOwned, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
    });
    expect(resOwned).toContain('STOP: PR_ROUND_CAP:');
    expect(resOwned).toContain('unresolved intent reader(s) ' + String(red.reader));
    expect(hOwned.stops).toEqual([]);
  }, 180_000);

  test('Non-canonical pass id (pass-3), relative ledger, and branch name containing PR_HISTORY_UNAVAILABLE still stop active subagents at explicit cap', async () => {
    const fx = setupConvergingBranch('fix/PR_HISTORY_UNAVAILABLE-guard');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }, { hang: () => true }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    let spend = '$145.00';
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: spend, charged_dollars: '$3.83' } }) as never;

    const relOut = '.gstack-rel-out-p3';
    const relLedger = relOut + '/review-ledger.jsonl';
    const res1 = await runPass(h, {
      base: 'main',
      out: relOut,
      ledger: relLedger,
      pass: 'pass-3',
      budgetMs: 1,
      tickMs: 1,
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res1).toContain('NEXT: poll');
    expect(h.creates.length).toBeGreaterThanOrEqual(1);
    expect(h.stops).toEqual([]);

    spend = '$155.00';
    const res2 = await runPass(h, {
      base: 'main',
      out: relOut,
      ledger: relLedger,
      pass: 'pass-3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res2).toContain('STOP: PR_ROUND_CAP:');
    expect(res2).toContain('stopped active subagent(s) 1');
    expect(res2).not.toContain('zero prompts or subagents dispatched');
    expect(h.stops).toEqual(['1']);
    const mfAfter = JSON.parse(fs.readFileSync(path.join(fx.repoDir, relOut, 'pass-manifest.json'), 'utf8')) as { readers: Array<{ stage: string; state: string }> };
    expect(mfAfter.readers.find(r => r.stage === 'specialists')!.state).toBe('failed');
  }, 180_000);

  test('Self-verified --post-review proceeds best-effort when uncapped (Step 9 + Step 11, no chained passes), fails closed when explicit or inherited cap is active, and explicit Captain approval proceeds', async () => {
    const setupPostReviewBranch = (branch: string, tag: string) => {
      const fx = setupConvergingBranch(branch);
      const git = (...args: string[]) => {
        const r = spawnSync('git', args, { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
        if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
        return r.stdout.trim();
      };
      const logRow = (payload: Record<string, unknown>) => {
        const st = spawnSync(path.join(BIN, 'gstack-review-log'), ['--start', 'review'], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
        expect(st.status, st.stderr).toBe(0);
        const fin = spawnSync(path.join(BIN, 'gstack-review-log'), ['--finish', st.stdout.trim(), JSON.stringify({ skill: 'review', via: 'ship', review_scope: 'frozen', completed: true, converged: true, ...payload })], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
        expect(fin.status, fin.stderr).toBe(0);
      };
      logRow({ pass: 2, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      fs.writeFileSync(path.join(fx.repoDir, 'src-app.ts'), Array.from({ length: 80 }, (_, i) => 'export const ' + tag + i + ' = ' + i + ';').join('\n') + '\n');
      git('add', '.');
      git('commit', '-m', 'fix: post-review edit ' + tag);
      return { fx, git, logRow, head: git('rev-parse', 'HEAD') };
    };

    // 1. Uncapped (no explicit/inherited cap): missing estimate / probe failure proceeds cleanly across Step 9 and Step 11 voices, and still forbids chained passes
    {
      const { fx, git, logRow } = setupPostReviewBranch('feat/ro-uncapped-best-effort', 'uncapped');
      const uncappedEnv = { ...fx.env };
      delete uncappedEnv.GSTACK_OBJECTIVE_MAX_COST_USD;
      const hUn = host(fx.repoDir, uncappedEnv);
      let call = 0;
      hUn.tools.thread.get = async () => {
        call++;
        if (call === 1) throw new Error('billing API down on pre-pass');
        return { cost: { tokens: 100_000 } } as never; // missing dollars estimate
      };
      const outUn = path.join(fx.root, 'out-ro-uncapped');
      const resUn9 = await runPass(hUn, {
        base: 'main',
        out: outUn,
        pass: 'p3-ro-uncapped',
        planFlags: ['--post-review', '--gate-tagged', '1'],
      });
      expect(resUn9).not.toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(resUn9).toContain('NEXT: judge');
      expect(hUn.creates.length).toBeGreaterThanOrEqual(2);

      // Finalize Step 9, then run shared-manifest Step 11 voices while probe throws -> still proceeds best-effort
      logRow({ pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      hUn.tools.thread.get = async () => { throw new Error('billing API down before Step 11'); };
      const createsBeforeV = hUn.creates.length;
      const resUn11 = await runPass(hUn, {
        base: 'main',
        out: outUn,
        pass: 'p3-ro-uncapped',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--post-review', '--gate-tagged', '1'],
      });
      expect(resUn11).not.toContain('STOP:');
      expect(resUn11).toContain('NEXT: judge');
      expect(hUn.creates.length).toBeGreaterThan(createsBeforeV);

      // Uncapped continuation: adding a new commit H4 and running --post-review proceeds (no round-count cap),
      // while explicit Captain rejection on H4 STILL refuses dispatch with 0 new subagents
      fs.writeFileSync(path.join(fx.repoDir, 'src-app.ts'), Array.from({ length: 80 }, (_, i) => 'export const chained' + i + ' = ' + i + ';').join('\n') + '\n');
      git('add', '.');
      git('commit', '-m', 'fix: second post-review commit');
      const h4Head = git('rev-parse', 'HEAD');
      const createsBeforeChain = hUn.creates.length;
      const resChain = await runPass(hUn, {
        base: 'main',
        out: path.join(fx.root, 'out-ro-chained'),
        pass: 'p4-ro-chained',
        planFlags: ['--post-review', '--adversarial-ran', '--gate-tagged', '0'],
      });
      expect(resChain).not.toContain('STOP: PR_ROUND_CAP:');
      expect(resChain).toContain('NEXT: judge');
      expect(hUn.creates.length).toBeGreaterThan(createsBeforeChain);

      // Positive control: explicit read_only_review rejection on H4 refuses --post-review dispatch with 0 new subagents
      const rejRes = spawnSync(path.join(BIN, 'gstack-approvals'), [
        'add', '--ask', `Hold H4 ${h4Head}`, '--scope', `read_only_review ${h4Head}`,
        '--words', 'Rejected pending security check', '--by', 'Maintainer Lead', '--outcome', 'rejected',
      ], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
      expect(rejRes.status, rejRes.stderr).toBe(0);
      const createsBeforeRej = hUn.creates.length;
      const resRej = await runPass(hUn, {
        base: 'main',
        out: path.join(fx.root, 'out-ro-rejected'),
        pass: 'p5-ro-rejected',
        planFlags: ['--post-review', '--adversarial-ran', '--gate-tagged', '0'],
      });
      expect(resRej).toContain('STOP:');
      expect(hUn.creates.length).toBe(createsBeforeRej);
    }

    // 2. Explicit cap (GSTACK_OBJECTIVE_MAX_COST_USD=50): pre-pass AND mid-pass fail closed with COST_SENSOR_UNAVAILABLE and 0 new dispatches
    {
      const { fx, head } = setupPostReviewBranch('feat/ro-explicit-cap-guard', 'expcap');
      const envWithCap = { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50' };
      const hPre = host(fx.repoDir, envWithCap);
      hPre.tools.thread.get = async () => { throw new Error('billing API down'); };
      const resPre = await runPass(hPre, {
        base: 'main',
        out: path.join(fx.root, 'out-ro-pre'),
        pass: 'p3-ro-pre',
        planFlags: ['--post-review', '--adversarial-ran', '--gate-tagged', '0'],
      });
      expect(resPre).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hPre.creates).toHaveLength(0);

      const hMid = host(fx.repoDir, envWithCap, { hang: (title) => title.includes('specialist') });
      let failNow = false;
      hMid.tools.thread.get = async () => {
        if (failNow) throw new Error('billing API dropped mid-pass');
        return { cost: { tokens: 100_000, dollars: '$20.00', charged_dollars: '$1.00' } } as never;
      };
      const midOut = path.join(fx.root, 'out-ro-mid');
      const resMid1 = await runPass(hMid, {
        base: 'main',
        out: midOut,
        pass: 'p3-ro-mid',
        budgetMs: 1,
        tickMs: 1,
        planFlags: ['--post-review', '--adversarial-ran', '--gate-tagged', '0'],
      });
      expect(resMid1).toContain('NEXT: poll');
      expect(hMid.creates.length).toBeGreaterThanOrEqual(1);
      failNow = true;
      const resMid2 = await runPass(hMid, {
        base: 'main',
        out: midOut,
        pass: 'p3-ro-mid',
        planFlags: ['--post-review', '--adversarial-ran', '--gate-tagged', '0'],
      });
      expect(resMid2).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hMid.creates.some(c => c.title.includes('red-team'))).toBe(false);
      expect(head).toHaveLength(40);
    }

    // 3. Inherited/persisted cap (max_cumulative_cost_usd in review-convergence state, no env cap): pre-pass fails closed with COST_SENSOR_UNAVAILABLE and 0 subagents
    {
      const { fx } = setupPostReviewBranch('feat/ro-persisted-cap-guard', 'perscap');
      const uncappedEnv = { ...fx.env };
      delete uncappedEnv.GSTACK_OBJECTIVE_MAX_COST_USD;
      const sumP = branchRounds.readBranchRoundSummary(fx.repoDir, uncappedEnv, { base: 'main' })!;
      const convPath = convergenceStatePath(uncappedEnv, sumP.slug, sumP.branch);
      fs.mkdirSync(path.dirname(convPath), { recursive: true });
      fs.writeFileSync(convPath, JSON.stringify({ pilot_config: { max_cumulative_cost_usd: 50 } }) + '\n');
      const hPers = host(fx.repoDir, uncappedEnv);
      hPers.tools.thread.get = async () => ({ cost: { tokens: 100_000 } } as never);
      const resPers = await runPass(hPers, {
        base: 'main',
        out: path.join(fx.root, 'out-ro-persisted'),
        pass: 'p3-ro-persisted',
        planFlags: ['--post-review', '--adversarial-ran', '--gate-tagged', '0'],
      });
      expect(resPers).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hPers.creates).toHaveLength(0);
    }

    // 4. Shared-manifest Step 11 voices on a finalized self-verified --post-review pass with explicit cap fails closed with COST_SENSOR_UNAVAILABLE and 0 voice dispatches
    {
      const { fx, logRow } = setupPostReviewBranch('feat/ro-shared-voices-cost-guard', 'shared');
      let failVoices = false;
      const hShared = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50' });
      hShared.tools.thread.get = async () => {
        if (failVoices) throw new Error('billing API down before Step 11');
        return { cost: { tokens: 100_000, dollars: '$20.00', charged_dollars: '$1.00' } } as never;
      };
      const sharedOut = path.join(fx.root, 'out-ro-shared');
      const resS9 = await runPass(hShared, {
        base: 'main',
        out: sharedOut,
        pass: 'p3-ro-shared',
        planFlags: ['--post-review', '--gate-tagged', '1'],
      });
      expect(resS9).toContain('NEXT: judge');
      logRow({ pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      const createsBeforeVoices = hShared.creates.length;
      failVoices = true;
      const resS11 = await runPass(hShared, {
        base: 'main',
        out: sharedOut,
        pass: 'p3-ro-shared',
        stage: 'voices',
        laneModel: 'google/gemini-4-neon',
        models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
        planFlags: ['--post-review', '--gate-tagged', '1'],
      });
      expect(resS11).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(hShared.creates.length).toBe(createsBeforeVoices);
    }

    // 5. Explicit Captain read_only_review <H3> approval proceeds cleanly even when capped and telemetry is unavailable
    {
      const { fx, head: h3A } = setupPostReviewBranch('feat/ro-cost-sensor-approved', 'approved');
      const addA = spawnSync(path.join(BIN, 'gstack-approvals'), [
        'add', '--ask', 'Approve RO ' + h3A, '--scope', 'read_only_review ' + h3A,
        '--words', 'Explicit Captain RO approval', '--by', 'Captain', '--outcome', 'approved',
      ], { cwd: fx.repoDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
      expect(addA.status, addA.stderr).toBe(0);

      const hApp = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50' });
      hApp.tools.thread.get = async () => { throw new Error('billing API down'); };
      const resApp = await runPass(hApp, {
        base: 'main',
        out: path.join(fx.root, 'out-ro-approved'),
        pass: 'p3-ro-app',
        planFlags: ['--post-review', '--adversarial-ran', '--gate-tagged', '0'],
      });
      expect(resApp).not.toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(resApp).toContain('NEXT: judge');
    }
  }, 180_000);

  test('Persisted cost cap fails closed on probe failure and post-load convergence shim; mid-pass rollback and fixed2 switches change nothing with an open start', async () => {
    const capEnv = (env: NodeJS.ProcessEnv) => ({ ...env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    const writePersistedCap = (stateRoot: string, repoSlug: string, branchKey: string, capUsd: number) => {
      const convDir = path.join(stateRoot, 'projects', repoSlug, 'review-convergence');
      fs.mkdirSync(convDir, { recursive: true });
      fs.writeFileSync(path.join(convDir, branchKey + '.json'), JSON.stringify({
        pilot_config: { max_cumulative_cost_usd: capUsd },
      }, null, 2) + '\n');
    };

    // (a) PATH wrapper shims lacking sibling lib/branch-review-rounds.ts cause runGateProbe to exit non-zero:
    // persisted max_cumulative_cost_usd (without env cap) MUST still fail closed with COST_SENSOR_UNAVAILABLE
    {
      const fx = setupConvergingBranch('feat/persisted-cap-probe-fail');
      const roundFiles = fs.readdirSync(path.join(fx.env.GSTACK_STATE_ROOT!, 'projects', 'repo', 'review-rounds')).filter(f => f.endsWith('.json'));
      const keyBase = roundFiles[0]!.replace(/\.json$/, '');
      writePersistedCap(fx.env.GSTACK_STATE_ROOT!, 'repo', keyBase, 150);

      const shimDir = path.join(fx.root, 'shim-no-lib');
      fs.mkdirSync(shimDir, { recursive: true });
      for (const tool of ['gstack-review-dispatch', 'gstack-review-plan']) {
        fs.writeFileSync(
          path.join(shimDir, tool),
          '#!/usr/bin/env bash\nexec ' + JSON.stringify(path.join(BIN, tool)) + ' "$@"\n',
          { mode: 0o755 },
        );
      }
      const shimEnv = { ...fx.env, PATH: shimDir + path.delimiter + fx.env.PATH };
      const h = host(fx.repoDir, shimEnv);
      h.tools.thread.get = async () => { throw new Error('billing outage during probe failure'); };
      const res = await runPass(h, {
        base: 'main',
        out: path.join(fx.root, 'out-p3'),
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
      });
      expect(res).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(h.creates).toHaveLength(0);
    }

    // (b) Post-load convergence_mode=true manifest shim with persisted-only cap (no env cap) fails closed and cancels rendered briefs
    {
      const freshRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-postload-persisted-')));
      cleanups.push(freshRoot);
      const freshRepo = path.join(freshRoot, 'repo');
      const freshState = path.join(freshRoot, 'state');
      const shimDir = path.join(freshRoot, 'shim-postload');
      const outDir = path.join(freshRoot, 'out-p1');
      for (const d of [freshRepo, freshState, shimDir]) fs.mkdirSync(d, { recursive: true });
      const realDisp = path.join(BIN, 'gstack-review-dispatch');
      fs.writeFileSync(
        path.join(shimDir, 'gstack-review-dispatch'),
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then\n'
        + '  ' + JSON.stringify(realDisp) + ' "$@"\n'
        + '  rc=$?\n'
        + '  if [ $rc -eq 0 ] && [ -f ' + JSON.stringify(path.join(outDir, 'pass-manifest.json')) + ' ]; then\n'
        + '    node -e "const fs=require(\'fs\');const p=process.argv[1];const m=JSON.parse(fs.readFileSync(p,\'utf8\'));m.convergence_mode=true;m.convergence_round=3;fs.writeFileSync(p,JSON.stringify(m));" ' + JSON.stringify(path.join(outDir, 'pass-manifest.json')) + '\n'
        + '  fi\n'
        + '  exit $rc\n'
        + 'fi\n'
        + 'exec ' + JSON.stringify(realDisp) + ' "$@"\n',
        { mode: 0o755 },
      );
      const env: NodeJS.ProcessEnv = { ...process.env, GSTACK_PROJECT_SLUG: 'repo', GSTACK_STATE_ROOT: freshState, GSTACK_HOME: freshState, GSTACK_STATE_DIR: freshState, GSTACK_SWEEP_ROOTS: freshRepo, GSTACK_CAPY: '0', GSTACK_SESSION_KIND: 'interactive', GIT_TERMINAL_PROMPT: '0', PATH: shimDir + path.delimiter + BIN + path.delimiter + (process.env.PATH ?? '') };
      delete env.GSTACK_OBJECTIVE_MAX_COST_USD;
      delete env.GSTACK_OBJECTIVE_LIST_COST_USD;
      delete env.GSTACK_OBJECTIVE_COST_USD;
      delete env.GSTACK_OBJECTIVE_CHARGED_COST_USD;
      const fgit = (...args: string[]) => {
        const r = spawnSync('git', args, { cwd: freshRepo, env, encoding: 'utf8', timeout: 30_000 });
        if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
      };
      fgit('init', '-b', 'main');
      fs.writeFileSync(path.join(freshRepo, 'package.json'), '{"name":"demo"}\n');
      fs.writeFileSync(path.join(freshRepo, 'src-app.ts'), 'export const v = 0;\n');
      fgit('add', '.');
      fgit('commit', '-m', 'init');
      fgit('checkout', '-b', 'feat/postload-persisted-cap');
      fs.writeFileSync(path.join(freshRepo, 'src-app.ts'), Array.from({ length: 80 }, (_, i) => 'export const v' + i + ' = ' + i + ';').join('\n') + '\n');
      fgit('add', '.');
      fgit('commit', '-m', 'feat');
      const sum0 = branchRounds.readBranchRoundSummary(freshRepo, env)!;
      const keyBase = path.basename(sum0.file, '.json');
      writePersistedCap(freshState, sum0.slug, keyBase, 150);

      const h = host(freshRepo, env);
      h.tools.thread.get = async () => { throw new Error('billing outage during persisted post-load'); };
      const res = await runPass(h, {
        base: 'main',
        out: outDir,
        pass: 'p1',
        planFlags: ['--gate-tagged', '0'],
      });
      expect(res).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(h.creates).toHaveLength(0);
      expect(fs.readFileSync(path.join(outDir, 'review-ledger.jsonl'), 'utf8')).toContain('cancelled');
    }

    // (c) Mid-pass active convergence pass with open unconsumed start + fixed2 (and ROLLBACK=1): the switches do nothing, so the spend cap's sensor stop applies and the running reader is left alone
    for (const [label, extraEnv] of [
      ['fixed2', { GSTACK_REVIEW_CAP_MODE: 'fixed2' }],
      ['rollback', { GSTACK_REVIEW_CONVERGENCE_ROLLBACK: '1' }],
    ] as const) {
      const fx = setupConvergingBranch('feat/midpass-open-start-' + label);
      let failCost = false;
      const h = host(fx.repoDir, capEnv(fx.env), { hang: () => true });
      h.tools.thread.get = async () => {
        if (failCost) throw new Error('billing outage during midpass ' + label);
        return { cost: { tokens: 250_000, dollars: '$120.00', charged_dollars: '$3.00' } } as never;
      };
      const out = path.join(fx.root, 'out-p3');
      const r1 = await runPass(h, {
        base: 'main',
        out,
        pass: 'p3',
        logStart: ['review'],
        budgetMs: 1,
        tickMs: 1,
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
      });
      expect(r1, label).toContain('NEXT: poll');
      expect(h.creates.length, label).toBeGreaterThanOrEqual(1);

      failCost = true;
      const hKill = {
        ...h,
        tools: {
          ...h.tools,
          capy: {
            bash: async ({ command }: { command: string }) => {
              const r = spawnSync('bash', ['-c', command], { cwd: fx.repoDir, env: { ...capEnv(fx.env), ...extraEnv }, encoding: 'utf8', timeout: 60_000 });
              return { exit_code: r.status ?? 1, output: (r.stdout ?? '') + (r.stderr ?? '') };
            },
          },
        },
      } as typeof h;
      const r2 = await runPass(hKill, {
        base: 'main',
        out,
        pass: 'p3',
        logStart: ['review'],
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
      });
      expect(r2, label).toContain('STOP: COST_SENSOR_UNAVAILABLE:');
      expect(r2, label).not.toContain('AMBIGUOUS_REVIEW_START');
      expect(r2, label).not.toContain('PR_ROUND_CAP');
      expect(h.stops, label).toEqual([]);
    }
  }, 180_000);
});

