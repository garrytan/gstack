/**
 * The user's spending limit, end to end: lib/capy-review-pass.js reads the live cost and forwards it to
 * gstack-review-dispatch, which checks it before every round and every stage.
 *
 * Value: protects=a readable cost at or over the user's limit starts no reader and stops the running ones, a cost under it
 *   or no limit starts the round, and an unreadable cost says once that the limit cannot be enforced;
 *   fails_when=the live cost never reaches the gate, a limit is ignored, or an unreadable cost stops the review or is silent;
 *   seam=lib/capy-review-pass.js -> bin/gstack-review-dispatch -> lib/review-convergence-bridge.ts, and lib/review-evidence.ts;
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
import { bindReview, ReviewLogError } from '../lib/review-evidence';
import { BIN, host, runPass } from './helpers/review-pass-harness';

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
  delete env.GSTACK_OBJECTIVE_MAX_COST_USD;
  delete env.GSTACK_LAB_ACTIVE;
  delete env.GSTACK_LAB_NAME;
  delete env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS;
  delete env.GSTACK_OBJECTIVE_ENFORCE_WALL_CLOCK;
  delete env.GSTACK_OBJECTIVE_COST_USD;
  delete env.GSTACK_OBJECTIVE_LIST_COST_USD;
  delete env.GSTACK_OBJECTIVE_CHARGED_COST_USD;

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
    ledger_id: 'p1/red-team#' + idx,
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

  return { root, repoDir, stateRoot, env, slug: summary.slug, h1, h2, h3 };
}

const VOICES = {
  stage: 'voices',
  laneModel: 'google/gemini-4-neon',
  models: { 'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' } },
} as const;

describe('typed ReviewLogError', () => {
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

describe.skipIf(process.platform === 'win32')('end-to-end capy-review-pass.js -> gstack-review-dispatch spending limit', () => {
  test('Pass 3 stops at the spending limit with zero subagents dispatched (even without input.record/input.jam)', async () => {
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
    expect(res).toContain('REVIEW_STOPPED:');
    expect(res).toContain('spending limit reached: cumulative objective cost ($150.00) reached ceiling ($150.00)'); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    expect(h.creates).toHaveLength(0);
  }, 180_000);

  test('Pass 3 starts at $149.99 with no limit set, without input.record/input.jam, and emits BUDGET_NOTE skipped', async () => {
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
    expect(res).toContain('BUDGET_NOTE: skipped (missing input.record/input.step)');
    expect(res).toContain('NEXT: judge (Phase 4)');
    expect(h.creates.length).toBeGreaterThan(0);
  }, 180_000);

  test('Mid-pass ceiling: Pass 3 admitted at $145.00 halts before staging the outside voice when spend crosses explicit caller cap even with cost.tokens absent', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-midpass-stage');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    let spend = '$145.00';
    h.tools.thread.get = async () => ({ cost: { dollars: spend, charged_dollars: '$4.10' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const passArgs = {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0', '--depth-floor', 'full'],
    };
    const res1 = await runPass(h, passArgs);
    expect(res1).toContain('NEXT: judge');
    expect(res1).not.toContain('SPENDING_LIMIT_NOT_ENFORCED');
    spend = '$152.50';
    const res = await runPass(h, { ...passArgs, ...VOICES });

    expect(res).toContain('STOP:');
    expect(res).toContain('REVIEW_STOPPED:');
    expect(res).toContain('$152.50');
    expect(h.creates.some(c => c.title.includes('red-team'))).toBe(true);
    expect(h.creates.some(c => c.title.includes('outside-voice'))).toBe(false);
  }, 180_000);

  test('Caller override: explicit GSTACK_OBJECTIVE_LIST_COST_USD=25 under the limit is not defeated by live charged_dollars=$180.00', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-caller-override');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: '25', GSTACK_OBJECTIVE_MAX_COST_USD: '150' }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: '$180.00', charged_dollars: '$180.00' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const res = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });

    expect(res).not.toContain('STOP:');
    expect(res).toContain('NEXT: judge (Phase 4)');  }, 180_000);

  test('Poll-resume over the limit: when spend crosses it while Call 1 subagent is still running, Call 2 stops active subagents cleanly, even with the review start open', async () => {
    const fx = setupConvergingBranch('feat/cost-ceiling-poll-resume-stop');
    const h = host(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150' }, { hang: () => true }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    let spend = '$145.00';
    h.tools.thread.get = async () => ({ cost: { tokens: 250_000, dollars: spend, charged_dollars: '$3.83' } }) as never;

    const out = path.join(fx.root, 'out-p3');
    const res1 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      logStart: ['review'],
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
      logStart: ['review'],
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res2).toContain('STOP:');
    expect(res2).toContain('REVIEW_STOPPED:');
    expect(res2).not.toContain('AMBIGUOUS_REVIEW_START');
    expect(res2).toContain('stopped active subagent(s) 1');
    expect(res2).not.toContain('zero prompts or subagents dispatched');
    expect(h.stops).toEqual(['1']);

    // Stopped reader is marked failed in pass-manifest.json so later resume fails closed
    const mfAfter = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as { readers: Array<{ stage: string; state: string; error?: string }> };
    const redTeamReader = mfAfter.readers.find(r => r.stage === 'red-team')!;
    expect(redTeamReader.state).toBe('failed');
    expect(redTeamReader.error).toContain('stopped by cap refusal');
  }, 180_000);

  test('Intent reconciliation on REVIEW_STOPPED: stops live subagent matched by title and marks intent reader failed', async () => {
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
    const redTeam = mf.readers.find(r => r.stage === 'red-team')!;
    redTeam.state = 'intent';
    delete redTeam.path;
    fs.writeFileSync(mfPath, JSON.stringify(mf));

    spend = '$155.00';
    const res2 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res2).toContain('STOP:');
    expect(res2).toContain('REVIEW_STOPPED:');
    expect(res2).toContain('stopped active subagent(s) 1');
    expect(res2).not.toContain('zero prompts or subagents dispatched');
    expect(h.stops).toEqual(['1']);
    const mfAfter = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<{ stage: string; state: string; path?: string }> };
    const redTeamAfter = mfAfter.readers.find(r => r.stage === 'red-team')!;
    expect(redTeamAfter.state).toBe('failed');
    expect(redTeamAfter.path).toBe('1');
  }, 180_000);

  test('Stage REVIEW_STOPPED stops running sibling subagent in active stage (e.g. voices retry while the outside voice runs)', async () => {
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
    const outside = mf.readers.find(r => r.role === 'outside-voice')!;
    const retry = { ...outside, reader: 'outside-voice/retry', name: 'retry', title: String(outside.title) + '/retry', state: 'planned' };
    outside.state = 'created';
    outside.path = '1';
    mf.readers.push(retry);
    fs.writeFileSync(mfPath, JSON.stringify(mf));

    const shimDir = path.join(root, 'shim-stage-cap');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(
      path.join(shimDir, 'gstack-review-dispatch'),
      '#!/usr/bin/env bash\n'
      + 'if [ "$1" = "stage" ]; then echo "REVIEW_STOPPED: branch=feat rounds=2/2 (objective_cost_ceiling_reached)"; exit 3; fi\n'
      + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
      { mode: 0o755 },
    );
    const hStage = host(repoDir, { ...env, PATH: shimDir + path.delimiter + env.PATH }, { hang: () => true });
    await hStage.tools.subagent.create({ tasks: [{ title: String(outside.title), prompt: 'running outside voice' }], start: { machine: 'shared' } });

    const res = await runPass(hStage, {
      base: 'main',
      out,
      pass: 'p1',
      ...VOICES,
      planFlags: ['--gate-tagged', '0'],
    });
    expect(res).toContain('STOP:');
    expect(res).toContain('REVIEW_STOPPED: stage voices');
    expect(res).toContain('stopped active subagent(s) 1');
    expect(hStage.stops).toEqual(['1']);
    const mfAfter = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<{ reader: string; state: string; error?: string }> };
    const outsideAfter = mfAfter.readers.find(r => r.reader === outside.reader)!;
    expect(outsideAfter.state).toBe('failed');
    expect(outsideAfter.error).toContain('stopped by cap refusal');

    // Stage transient PR_HISTORY_UNAVAILABLE leaves running sibling subagent alive
    const mfTrans = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
    const outsideTrans = mfTrans.readers.find(r => r.reader === outside.reader)!;
    outsideTrans.state = 'created';
    outsideTrans.path = '1';
    mfTrans.readers.find(r => r.reader === retry.reader)!.state = 'planned';
    fs.writeFileSync(mfPath, JSON.stringify(mfTrans));
    fs.writeFileSync(
      path.join(shimDir, 'gstack-review-dispatch'),
      '#!/usr/bin/env bash\n'
      + 'if [ "$1" = "stage" ]; then echo "PR_HISTORY_UNAVAILABLE: branch=feat rounds=1/2 (PR_HISTORY_UNAVAILABLE: hosted check failed)"; exit 3; fi\n'
      + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
      { mode: 0o755 },
    );
    const hStageTrans = host(repoDir, { ...env, PATH: shimDir + path.delimiter + env.PATH }, { hang: () => true });
    await hStageTrans.tools.subagent.create({ tasks: [{ title: String(outside.title), prompt: 'running outside voice' }], start: { machine: 'shared' } });
    const resTrans = await runPass(hStageTrans, {
      base: 'main',
      out,
      pass: 'p1',
      ...VOICES,
      planFlags: ['--gate-tagged', '0'],
    });
    expect(resTrans).toContain('STOP: PR_HISTORY_UNAVAILABLE:');
    expect(resTrans).toContain('existing active subagent(s) 1 left running');
    expect(hStageTrans.stops).toEqual([]);

    // Stage REVIEW_STOPPED carrying hydrateOrRefuse's transient hosted/persist errors also leaves active sibling subagent alive
    for (const [msg, wantStop] of [
      ['REVIEW_STOPPED: branch=feat rounds=2/2 (PR_HISTORY_UNAVAILABLE: hosted PR history check failed: gh api 503)', 'STOP: REVIEW_STOPPED: hosted PR history check failed'],
      ['REVIEW_STOPPED: branch=feat rounds=2/2 (discovered PR review history could not be persisted: EACCES)', 'STOP: REVIEW_STOPPED: discovered PR review history could not be persisted'],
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
        ...VOICES,
        planFlags: ['--gate-tagged', '0'],
      });
      expect(resStageHist).toContain(wantStop);
      expect(resStageHist).toContain('existing active subagent(s) 1 left running');
      expect(hStageTrans.stops).toEqual([]);
    }
  }, 180_000);

  test('Poll-resume of a started round encountering REVIEW_STOPPED-prefixed history/persist failure preserves running readers and resumes after outage clears', async () => {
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
      ['REVIEW_STOPPED: branch=feat/convergence-transient-outage rounds=2/2 (PR_HISTORY_UNAVAILABLE: hosted PR history check failed: gh api 503)', 'STOP: REVIEW_STOPPED: hosted PR history check failed'],
      ['REVIEW_STOPPED: branch=feat/convergence-transient-outage rounds=2/2 head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa tree=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb wtree=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb dirty=false (PR_HISTORY_UNAVAILABLE: hosted PR history check failed (gh api 503))', 'STOP: REVIEW_STOPPED: hosted PR history check failed'],
      ['REVIEW_STOPPED: branch=feat/convergence-transient-outage rounds=2/2 (convergence fail-closed: hosted PR history unavailable (gh api 503))', 'STOP: REVIEW_STOPPED: hosted PR history check failed'],
      ['REVIEW_STOPPED: branch=feat/convergence-transient-outage rounds=2/2 (discovered PR review history could not be persisted: EACCES)', 'STOP: REVIEW_STOPPED: discovered PR review history could not be persisted'],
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
      expect(mfMid.readers.find(r => r.stage === 'red-team')!.state).toBe('created');
    }

    // Outage clears: original pass resumes cleanly and finishes without recreating the red-team reader
    shouldHang = false;
    const resResume = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(resResume).toContain('NEXT: judge');
    expect(h.stops).toEqual([]);
    expect(h.creates.filter(c => c.title.includes('red-team')).length).toBe(1);
  }, 180_000);

  test('an unreadable cost never stops the pass: it says once that the limit cannot be enforced, and only when one is set', async () => {
    for (const [label, limit, thrown, notes] of [
      ['limit-env', 'env', true, 1],
      ['limit-saved', 'saved', true, 1],
      ['no-limit', 'none', true, 0],
      ['limit-readable', 'env', false, 0],
    ] as const) {
      const fx = setupConvergingBranch('feat/cost-' + label);
      if (limit === 'saved') {
        const state = convergenceStatePath(fx.env, fx.slug, 'feat/cost-' + label);
        fs.mkdirSync(path.dirname(state), { recursive: true });
        fs.writeFileSync(state, JSON.stringify({ pilot_config: { max_cumulative_cost_usd: 50 } }) + '\n');
      }
      const h = host(fx.repoDir, limit === 'env' ? { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50' } : fx.env);
      h.tools.thread.get = async () => {
        if (thrown) throw new Error('thread billing API outage');
        return { cost: { tokens: 250_000, dollars: '$20.00' } } as never;
      };
      const res = await runPass(h, {
        base: 'main',
        out: path.join(fx.root, 'out-p3'),
        pass: 'p3',
        planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
      });
      expect(res, label).not.toContain('STOP:');
      expect(res, label).toContain('NEXT: judge');
      expect(h.creates.length, label).toBeGreaterThan(0);
      expect(res.split('\n').filter(l => l.startsWith('SPENDING_LIMIT_NOT_ENFORCED')), label).toHaveLength(notes);
      if (limit === 'none') expect(res).not.toMatch(/limit/i);
    }
  }, 180_000);

  test('Ambiguous intent titles on REVIEW_STOPPED leave unrelated subagents untouched and report unresolved intents', async () => {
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
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res1).toContain('NEXT: poll');
    const mfPath = path.join(out, 'pass-manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
    const redTeam = mf.readers.find(r => r.stage === 'red-team')!;
    redTeam.state = 'intent';
    delete redTeam.path;
    fs.writeFileSync(mfPath, JSON.stringify(mf));

    // Add a second live subagent carrying the identical title (e.g. another run/repo managed by the same parent)
    await h.tools.subagent.create({
      tasks: [{ title: String(redTeam.title), prompt: 'other run reader' }],
      start: { machine: 'shared' },
    });

    spend = '$155.00';
    const res2 = await runPass(h, {
      base: 'main',
      out,
      pass: 'p3',
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(res2).toContain('STOP: REVIEW_STOPPED:');
    expect(res2).toContain('unresolved intent reader(s) ' + String(redTeam.reader));
    expect(res2).not.toContain('stopped active subagent(s)');
    expect(h.stops).toEqual([]);

    const mfAfter = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<{ stage: string; state: string; path?: string }> };
    const redTeamAfter = mfAfter.readers.find(r => r.stage === 'red-team')!;
    expect(redTeamAfter.state).toBe('intent');
    expect(redTeamAfter.path).toBeUndefined();

    // Intent reader whose sole title match has a path already recorded on another manifest reader also stays unresolved
    const mfOwned = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
    const red = mfOwned.readers.find(r => r.stage === 'red-team')!;
    mfOwned.readers.push({ ...red, reader: 'red-team/earlier', state: 'collected', path: '2' });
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
      planFlags: ['--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0'],
    });
    expect(resOwned).toContain('STOP: REVIEW_STOPPED:');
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
    expect(res2).toContain('STOP: REVIEW_STOPPED:');
    expect(res2).toContain('stopped active subagent(s) 1');
    expect(res2).not.toContain('zero prompts or subagents dispatched');
    expect(h.stops).toEqual(['1']);
    const mfAfter = JSON.parse(fs.readFileSync(path.join(fx.repoDir, relOut, 'pass-manifest.json'), 'utf8')) as { readers: Array<{ stage: string; state: string }> };
    expect(mfAfter.readers.find(r => r.stage === 'red-team')!.state).toBe('failed');
  }, 180_000);
});
