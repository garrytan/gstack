/**
 * End-to-end scratch-repo smoke test for `crew/bin/gstack-crew` (Phase 1 local
 * controller, F1 safety bounds, zero paid API calls).
 *
 * Exercises a real temporary git repository outside this checkout using a Bun
 * mock worker binary:
 *   1. Parallel worktree creation & isolated commits via `run --manifest`, real
 *      `bin/gstack-ship-queue` dry-run wiring, and `clean --finished`.
 *   2. Killed detached lane (SIGKILL) -> `status` crash detection -> `resume`
 *      (with `--resume=` and `--fresh-session`) -> `stop` settling only the
 *      current attempt's spend.
 *   3. Hard `--spend-cap` stop, exit-0 `error_max_budget_usd` stop, unknown-spend
 *      resume block, async ENOENT reservation release, and hard `--timeout`
 *      killing a stubborn grandchild holding stdout open without deadlocking.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { runScriptSync } from '../../lib/script-invocation';
import { readLedger, summarize } from '../../lib/spend-ledger';
import { spendFilePath } from '../lib/crew-local-types';

const ROOT = path.resolve(import.meta.dir, '../..');
const CREW_BIN = path.join(ROOT, 'crew', 'bin', 'gstack-crew');

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const BASE_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Smoke Tester',
  GIT_AUTHOR_EMAIL: 'smoke@example.invalid',
  GIT_COMMITTER_NAME: 'Smoke Tester',
  GIT_COMMITTER_EMAIL: 'smoke@example.invalid',
};

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, env: BASE_GIT_ENV, encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeScratchRepo(): string {
  const repo = mkTemp('gstack-crew-smoke-repo-');
  git(repo, ['init', '-q', '-b', 'main']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const root = true;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'initial commit']);
  return repo;
}

function writeMockCli(dir: string): string {
  const script = path.join(dir, 'mock-cli.ts');
  fs.writeFileSync(
    script,
    `import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const argv = process.argv.slice(2);
const isCodex = argv[0] === 'exec';
const mode = process.env.MOCK_MODE || 'commit';
const captureFile = process.env.MOCK_CAPTURE_FILE;
if (captureFile) {
  fs.appendFileSync(captureFile, JSON.stringify({ cwd: process.cwd(), isCodex, argv }) + '\\n');
}

let promptText = '';
try { promptText = fs.readFileSync(0, 'utf8'); } catch {}

if (mode === 'commit') {
  const tag = isCodex ? 'codex' : 'claude';
  const file = path.join(process.cwd(), 'src', \`lane-\${tag}.txt\`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const resumed = argv.some((a) => a === '--resume' || a.startsWith('--resume='));
  fs.writeFileSync(file, \`written by \${tag} resumed=\${resumed} promptLen=\${promptText.length} ts=\${Date.now()}\\n\`);
  const gEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Worker', GIT_AUTHOR_EMAIL: 'worker@example.invalid',
    GIT_COMMITTER_NAME: 'Worker', GIT_COMMITTER_EMAIL: 'worker@example.invalid',
  };
  spawnSync('git', ['add', '.'], { cwd: process.cwd(), env: gEnv, timeout: 15_000 });
  spawnSync('git', ['commit', '-q', '-m', \`work from \${tag}\`], { cwd: process.cwd(), env: gEnv, timeout: 15_000 });
  if (isCodex) {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-1' }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10_000, output_tokens: 2_000 } }));
  } else {
    console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-1' }));
    console.log(JSON.stringify({ type: 'result', session_id: 'claude-sess-1', total_cost_usd: 0.12 }));
  }
  process.exit(0);
}

if (mode === 'budget-exit-zero') {
  console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-b0' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 0.25 }));
  process.exit(0);
}

if (mode === 'hang-no-usage') {
  if (process.env.MOCK_READY_FILE) fs.writeFileSync(process.env.MOCK_READY_FILE, String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'hang-until-killed') {
  console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-crash' }));
  console.log(JSON.stringify({ type: 'assistant', cost_usd: 0.15 }));
  if (process.env.MOCK_READY_FILE) fs.writeFileSync(process.env.MOCK_READY_FILE, String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'overspend') {
  console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-cap' }));
  let step = 0;
  setInterval(() => {
    step++;
    console.log(JSON.stringify({ type: 'assistant', cost_usd: 0.30, step }));
  }, 50);
} else if (mode === 'timeout-grandchild') {
  console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-gc' }));
  // Spawn a stubborn grandchild inheriting stdout and ignoring SIGTERM so only -pgid SIGKILL reaps it.
  const gc = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (process.env.MOCK_GC_PID_FILE && gc.pid) {
    fs.writeFileSync(process.env.MOCK_GC_PID_FILE, String(gc.pid));
  }
  // Leader exits promptly on SIGTERM while grandchild stays alive holding stdout open!
  process.on('SIGTERM', () => process.exit(143));
  setInterval(() => {}, 1000);
}
`,
  );
  return script;
}

function makeEnv(mockScript: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const argsJson = JSON.stringify([...bunIsolationArgs(), mockScript]);
  return {
    ...BASE_GIT_ENV,
    GSTACK_CLAUDE_BIN: process.execPath,
    GSTACK_CLAUDE_BIN_ARGS: argsJson,
    GSTACK_CODEX_BIN: process.execPath,
    GSTACK_CODEX_BIN_ARGS: argsJson,
    ...extra,
  };
}

function runCrew(repo: string, stateDir: string, args: string[], env: NodeJS.ProcessEnv) {
  return runScriptSync(CREW_BIN, [...args, '--repo', repo, '--state-dir', stateDir], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('gstack-crew scratch-repo smoke (zero paid calls)', () => {
  test('parallel manifest worktrees, real ship-queue dry-run wiring, and clean --finished', () => {
    const repo = makeScratchRepo();
    const stateDir = mkTemp('gstack-crew-smoke-state-');
    const mockScript = writeMockCli(stateDir);
    const capture = path.join(stateDir, 'cli-capture.jsonl');
    const env = makeEnv(mockScript, { MOCK_MODE: 'commit', MOCK_CAPTURE_FILE: capture });

    const manifestPath = path.join(stateDir, 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        lanes: [
          { lane: 'alpha', harness: 'claude', planned: ['src/lane-claude.txt'], spend_cap: 2, timeout: 60, prompt: 'Build alpha' },
          { lane: 'beta', harness: 'codex', planned: ['src/lane-codex.txt'], spend_cap: 2, timeout: 60, prompt: 'Build beta' },
        ],
      }),
    );

    const runRes = runCrew(repo, stateDir, ['run', '--manifest', manifestPath, '--concurrency=2', '--json'], env);
    expect(runRes.status, runRes.stderr).toBe(0);
    const parsed = JSON.parse(runRes.stdout);
    expect(parsed.results).toHaveLength(2);
    expect(parsed.results.every((r: any) => r.lane.status === 'completed')).toBe(true);

    // Isolated worktrees committed to separate branches without modifying main checkout.
    expect(fs.existsSync(path.join(repo, 'src', 'lane-claude.txt'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'src', 'lane-codex.txt'))).toBe(false);
    const alphaBranchHead = git(repo, ['rev-parse', 'crew-local/alpha']);
    const betaBranchHead = git(repo, ['rev-parse', 'crew-local/beta']);
    const mainHead = git(repo, ['rev-parse', 'main']);
    expect(alphaBranchHead).not.toBe(mainHead);
    expect(betaBranchHead).not.toBe(mainHead);

    // Both CLI invocations respected F1 safety bounds.
    const calls = fs.readFileSync(capture, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const claudeCall = calls.find((c: any) => !c.isCodex);
    const codexCall = calls.find((c: any) => c.isCodex);
    expect(claudeCall.argv).toContain('--allowedTools');
    expect(claudeCall.argv).not.toContain('--dangerously-skip-permissions');
    expect(codexCall.argv).toContain('--sandbox');
    expect(codexCall.argv[codexCall.argv.indexOf('--sandbox') + 1]).toBe('workspace-write');

    // Real bin/gstack-ship-queue wiring: land --dry-run invokes bin/gstack-ship-queue (fails gracefully in local scratch repo with no remote).
    const landDry = runCrew(repo, stateDir, ['land', '--lane', 'alpha', '--pr', '77', '--dry-run', '--json'], env);
    const landPayload = JSON.parse(landDry.stdout);
    expect(landPayload.command[0]).toEndWith(path.join('bin', 'gstack-ship-queue'));
    expect(landPayload.command.slice(1)).toEqual(['land', '--pr', '77', '--pin', alphaBranchHead, '--dry-run']);

    // Clean removes completed worktrees cleanly.
    const cleanRes = runCrew(repo, stateDir, ['clean', '--finished', '--json'], env);
    expect(cleanRes.status, cleanRes.stderr).toBe(0);
    expect(JSON.parse(cleanRes.stdout).cleaned.sort()).toEqual(['alpha', 'beta']);
  }, 60_000);

  test('killed detached lane recovers via resume, honors --fresh-session, and stop settles attempt spend without double-counting', async () => {
    const repo = makeScratchRepo();
    const stateDir = mkTemp('gstack-crew-smoke-crash-');
    const mockScript = writeMockCli(stateDir);
    const readyFile = path.join(stateDir, 'worker-ready.pid');
    const hangEnv = makeEnv(mockScript, { MOCK_MODE: 'hang-until-killed', MOCK_READY_FILE: readyFile });

    const startRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'crash-test', '--harness', 'claude', '--planned', 'src/lane-claude.txt', '--spend-cap', '2', '--timeout', '60', '--prompt', 'Do work', '--detach', '--json'],
      hangEnv,
    );
    expect(startRes.status, startRes.stderr).toBe(0);

    let workerPid: number | null = null;
    let supervisorPid: number | null = null;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(readyFile)) {
        const st = runCrew(repo, stateDir, ['status', '--lane', 'crash-test', '--json'], hangEnv);
        const view = JSON.parse(st.stdout).lanes[0];
        if (view?.lane.status === 'running' && view.lane.pid) {
          workerPid = view.lane.pid;
          supervisorPid = view.lane.supervisor_pid;
          break;
        }
      }
      await Bun.sleep(100);
    }
    expect(workerPid).toBeGreaterThan(0);

    if (supervisorPid) { try { process.kill(supervisorPid, 'SIGKILL'); } catch {} }
    try { process.kill(workerPid!, 'SIGKILL'); } catch {}
    await Bun.sleep(200);

    // Status reconciles dead PIDs -> crashed, recovers session & $0.15 spend, keeps worktree.
    const afterCrash = runCrew(repo, stateDir, ['status', '--lane', 'crash-test', '--json'], hangEnv);
    expect(afterCrash.status, afterCrash.stderr).toBe(0);
    const crashJson = JSON.parse(afterCrash.stdout);
    expect(crashJson.recovered).toEqual(['crash-test']);
    expect(crashJson.lanes[0].lane.status).toBe('crashed');
    expect(crashJson.lanes[0].lane.session_id).toBe('claude-sess-crash');
    expect(crashJson.lanes[0].lane.spent_usd).toBeCloseTo(0.15, 5);
    expect(crashJson.lanes[0].worktree.exists).toBe(true);

    // Resume in SAME worktree/branch -> passes --resume=claude-sess-crash and completes ($0.15 + $0.12 = $0.27).
    const capture = path.join(stateDir, 'resume-capture.jsonl');
    const commitEnv = makeEnv(mockScript, { MOCK_MODE: 'commit', MOCK_CAPTURE_FILE: capture });
    const resumeRes = runCrew(repo, stateDir, ['resume', '--lane', 'crash-test', '--json'], commitEnv);
    expect(resumeRes.status, resumeRes.stderr).toBe(0);
    const resumed = JSON.parse(resumeRes.stdout);
    expect(resumed.lane.status).toBe('completed');
    expect(resumed.lane.attempts).toBe(2);
    expect(resumed.lane.spent_usd).toBeCloseTo(0.27, 5);
    const resumedCall = JSON.parse(fs.readFileSync(capture, 'utf8').trim());
    expect(resumedCall.argv).toContain('--resume=claude-sess-crash');

    // Resume again with --fresh-session detached, then stop -> clears session_id, omits --resume, settles ONLY attempt 3 ($0.15) not cumulative!
    const readyFile2 = path.join(stateDir, 'worker-ready-2.pid');
    const capture2 = path.join(stateDir, 'fresh-capture.jsonl');
    const hangEnv2 = makeEnv(mockScript, { MOCK_MODE: 'hang-until-killed', MOCK_READY_FILE: readyFile2, MOCK_CAPTURE_FILE: capture2 });
    const freshRes = runCrew(repo, stateDir, ['resume', '--lane', 'crash-test', '--fresh-session', '--detach', '--json'], hangEnv2);
    expect(freshRes.status, freshRes.stderr).toBe(0);

    const dl2 = Date.now() + 15_000;
    let running2 = false;
    while (Date.now() < dl2) {
      if (fs.existsSync(readyFile2)) {
        const st = runCrew(repo, stateDir, ['status', '--lane', 'crash-test', '--json'], hangEnv2);
        if (JSON.parse(st.stdout).lanes[0]?.lane.status === 'running') { running2 = true; break; }
      }
      await Bun.sleep(100);
    }
    expect(running2).toBe(true);
    const freshCall = JSON.parse(fs.readFileSync(capture2, 'utf8').trim());
    expect(freshCall.argv.some((a: string) => a.startsWith('--resume'))).toBe(false);

    const stopRes = runCrew(repo, stateDir, ['stop', '--lane', 'crash-test', '--grace-ms', '200', '--json'], hangEnv2);
    expect(stopRes.status, stopRes.stderr).toBe(0);
    const stopped = JSON.parse(stopRes.stdout).stopped[0];
    expect(stopped.status).toBe('stopped');
    expect(stopped.spent_usd).toBeCloseTo(0.42, 5);
    // Spend ledger must sum 0.15 + 0.12 + 0.15 = 0.42 (NOT double-counting prior 0.27!).
    const ledger = summarize(readLedger(spendFilePath(stateDir), null));
    expect(ledger.spent_usd).toBeCloseTo(0.42, 5);
  }, 60_000);

  test('enforces --spend-cap, exit-0 error_max_budget_usd, unknown-spend resume block, ENOENT release, and --timeout grandchild SIGKILL', async () => {
    const repo = makeScratchRepo();
    const stateDir = mkTemp('gstack-crew-smoke-caps-');
    const mockScript = writeMockCli(stateDir);

    // 1. Live streaming spend-cap stop.
    const spendEnv = makeEnv(mockScript, { MOCK_MODE: 'overspend' });
    const spendRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'spend-stop', '--harness', 'claude', '--spend-cap', '0.50', '--timeout', '30', '--grace-ms', '200', '--prompt', 'Spend fast', '--json'],
      spendEnv,
    );
    expect(spendRes.status).toBe(1);
    const spendJson = JSON.parse(spendRes.stdout);
    expect(spendJson.stopped_by_cap).toBe(true);
    expect(spendJson.lane.status).toBe('stopped');
    expect(spendJson.lane.stop_reason).toBe('spend_cap');

    // Resuming without raising --spend-cap is refused.
    const refused = runCrew(repo, stateDir, ['resume', '--lane', 'spend-stop'], spendEnv);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('SPEND_CAP_REACHED');

    // 2. Exit-0 Claude error_max_budget_usd is classified as stopped/spend_cap, NOT completed.
    const b0Env = makeEnv(mockScript, { MOCK_MODE: 'budget-exit-zero' });
    const b0Res = runCrew(
      repo, stateDir,
      ['start', '--lane', 'budget-zero', '--harness', 'claude', '--spend-cap', '1.00', '--timeout', '30', '--prompt', 'Hit cli cap', '--json'],
      b0Env,
    );
    expect(b0Res.status).toBe(1);
    const b0Json = JSON.parse(b0Res.stdout);
    expect(b0Json.stopped_by_cap).toBe(true);
    expect(b0Json.lane.status).toBe('stopped');
    expect(b0Json.lane.stop_reason).toBe('spend_cap');

    // 3. Hard wall-clock timeout kills stubborn grandchild holding stdout open without deadlocking.
    const gcPidFile = path.join(stateDir, 'gc.pid');
    const timeoutEnv = makeEnv(mockScript, { MOCK_MODE: 'timeout-grandchild', MOCK_GC_PID_FILE: gcPidFile });
    const t0 = Date.now();
    const timeoutRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'time-gc', '--harness', 'claude', '--spend-cap', '5', '--timeout', '1', '--grace-ms', '150', '--prompt', 'Spawn grandchild', '--json'],
      timeoutEnv,
    );
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(8_000);
    expect(timeoutRes.status).toBe(1);
    const timeoutJson = JSON.parse(timeoutRes.stdout);
    expect(timeoutJson.stopped_by_cap).toBe(true);
    expect(timeoutJson.lane.status).toBe('stopped');
    expect(timeoutJson.lane.stop_reason).toBe('timeout');
    // Confirm the stubborn grandchild was actually killed by -pgid SIGKILL.
    const gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
    expect(gcPid).toBeGreaterThan(0);
    await Bun.sleep(100);
    let gcAlive = false;
    try { process.kill(gcPid, 0); gcAlive = true; } catch { gcAlive = false; }
    expect(gcAlive).toBe(false);

    // 4. Unknown spend (hang-no-usage stopped at timeout) marks spend_unknown=true and blocks resume at same cap.
    const noUseEnv = makeEnv(mockScript, { MOCK_MODE: 'hang-no-usage' });
    const noUseRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'unk-spend', '--harness', 'claude', '--spend-cap', '1.00', '--timeout', '1', '--grace-ms', '150', '--prompt', 'Silent hang', '--json'],
      noUseEnv,
    );
    expect(noUseRes.status).toBe(1);
    expect(JSON.parse(noUseRes.stdout).lane.spend_unknown).toBe(true);
    const unkResume = runCrew(repo, stateDir, ['resume', '--lane', 'unk-spend'], noUseEnv);
    expect(unkResume.status).toBe(2);
    expect(unkResume.stderr).toContain('SPEND_CAP_REACHED');

    // 5. Async spawn ENOENT releases reservation cleanly (does not poison spend ledger as unknown).
    const stateDirEnoent = mkTemp('gstack-crew-smoke-enoent-');
    const badBinEnv = { ...BASE_GIT_ENV, GSTACK_CLAUDE_BIN: '/nonexistent/path/to/claude-missing' };
    const enoentRes = runCrew(
      repo, stateDirEnoent,
      ['start', '--lane', 'missing-bin', '--harness', 'claude', '--spend-cap', '2', '--timeout', '10', '--prompt', 'Fail spawn', '--json'],
      badBinEnv,
    );
    expect(enoentRes.status).toBe(1);
    const enoentLedger = summarize(readLedger(spendFilePath(stateDirEnoent), null));
    expect(enoentLedger.open_attempts).toEqual([]);
    expect(enoentLedger.unknown_usd).toBe(0);
    expect(enoentLedger.worst_case_usd).toBe(0);
  }, 60_000);
});
