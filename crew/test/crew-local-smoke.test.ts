/**
 * End-to-end scratch-repo smoke test for `crew/bin/gstack-crew` (Phase 1 local
 * controller, F1 safety bounds, zero paid API calls).
 *
 * Exercises a real temporary git repository outside this checkout using a Bun
 * mock worker binary:
 *   1. Parallel worktree creation & isolated commits via `run --manifest`.
 *   2. Killed detached lane (SIGKILL) -> `status` crash detection -> `resume`
 *      in the same worktree/branch to completion.
 *   3. Hard `--spend-cap` stop and hard wall-clock `--timeout` stop.
 *   4. Merge handoff strictly through `gstack-ship-queue` (`land`) + `clean`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { runScriptSync } from '../../lib/script-invocation';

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

/**
 * Cross-platform mock CLI for both `claude -p` and `codex exec`.
 * Behavior is controlled via MOCK_MODE env var:
 *   - commit: writes a file in cwd, commits it, emits usage JSONL, exits 0.
 *   - hang-until-killed: records session + partial spend, touches READY_FILE, sleeps until killed.
 *   - overspend: streams incremental spend past cap and loops until controller stops it.
 *   - timeout: sleeps forever until controller wall-clock timeout stops it.
 */
function writeMockCli(dir: string): string {
  const script = path.join(dir, 'mock-cli.ts');
  fs.writeFileSync(
    script,
    `import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const argv = process.argv.slice(2);
const isCodex = argv[0] === 'exec';
const mode = process.env.MOCK_MODE || 'commit';
const captureFile = process.env.MOCK_CAPTURE_FILE;
if (captureFile) {
  fs.appendFileSync(captureFile, JSON.stringify({ cwd: process.cwd(), isCodex, argv }) + '\\n');
}

// Consume stdin prompt so parent never gets EPIPE.
let promptText = '';
try { promptText = fs.readFileSync(0, 'utf8'); } catch {}

if (mode === 'commit') {
  const tag = isCodex ? 'codex' : 'claude';
  const file = path.join(process.cwd(), 'src', \`lane-\${tag}.txt\`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const resumed = argv.includes('--resume');
  fs.writeFileSync(file, \`written by \${tag} resumed=\${resumed} promptLen=\${promptText.length}\\n\`);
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

if (mode === 'hang-until-killed') {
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
} else if (mode === 'timeout') {
  console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-timeout' }));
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
  test('parallel manifest worktrees, ship-queue land handoff, and clean', () => {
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

    const runRes = runCrew(repo, stateDir, ['run', '--manifest', manifestPath, '--concurrency', '2', '--json'], env);
    expect(runRes.status, runRes.stderr).toBe(0);
    const parsed = JSON.parse(runRes.stdout);
    expect(parsed.results).toHaveLength(2);
    expect(parsed.results.every((r: any) => r.lane.status === 'completed')).toBe(true);

    // Verify isolated worktrees committed to separate branches without modifying main checkout.
    expect(fs.existsSync(path.join(repo, 'src', 'lane-claude.txt'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'src', 'lane-codex.txt'))).toBe(false);
    const alphaBranchHead = git(repo, ['rev-parse', 'crew-local/alpha']);
    const betaBranchHead = git(repo, ['rev-parse', 'crew-local/beta']);
    const mainHead = git(repo, ['rev-parse', 'main']);
    expect(alphaBranchHead).not.toBe(mainHead);
    expect(betaBranchHead).not.toBe(mainHead);

    // Verify both CLI invocations respected F1 safety bounds.
    const calls = fs.readFileSync(capture, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const claudeCall = calls.find((c: any) => !c.isCodex);
    const codexCall = calls.find((c: any) => c.isCodex);
    expect(claudeCall.argv).toContain('--allowedTools');
    expect(claudeCall.argv).not.toContain('--dangerously-skip-permissions');
    expect(codexCall.argv).toContain('--sandbox');
    expect(codexCall.argv[codexCall.argv.indexOf('--sandbox') + 1]).toBe('workspace-write');

    // Verify land delegates strictly to gstack-ship-queue.
    const queueCapture = path.join(stateDir, 'queue-call.json');
    const fakeQueue = path.join(stateDir, 'fake-ship-queue.ts');
    fs.writeFileSync(
      fakeQueue,
      `#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import * as fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(queueCapture)}, JSON.stringify(process.argv.slice(2)));
console.log('LANDED');
`,
      { mode: 0o755 },
    );
    const landRes = runCrew(repo, stateDir, ['land', '--lane', 'alpha', '--pr', '77', '--ship-queue-bin', fakeQueue, '--json'], env);
    expect(landRes.status, landRes.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(queueCapture, 'utf8'))).toEqual(['land', '--pr', '77', '--pin', alphaBranchHead]);
    expect(JSON.parse(landRes.stdout).lane.status).toBe('landed');

    // Clean removes finished worktrees cleanly.
    const cleanRes = runCrew(repo, stateDir, ['clean', '--finished', '--json'], env);
    expect(cleanRes.status, cleanRes.stderr).toBe(0);
    expect(JSON.parse(cleanRes.stdout).cleaned.sort()).toEqual(['alpha', 'beta']);
  }, 60_000);

  test('killed detached lane is detected as crashed by status and recovers cleanly via resume', async () => {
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

    // Wait until detached supervisor has spawned the worker and state shows running + live pid.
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

    // Hard-kill both supervisor and worker (SIGKILL) so no graceful cleanup can run.
    if (supervisorPid) { try { process.kill(supervisorPid, 'SIGKILL'); } catch {} }
    try { process.kill(workerPid!, 'SIGKILL'); } catch {}
    await Bun.sleep(200);

    // Status reconciles the dead PIDs -> status=crashed, recovers session_id & spend, keeps worktree.
    const afterCrash = runCrew(repo, stateDir, ['status', '--lane', 'crash-test', '--json'], hangEnv);
    expect(afterCrash.status, afterCrash.stderr).toBe(0);
    const crashJson = JSON.parse(afterCrash.stdout);
    expect(crashJson.recovered).toEqual(['crash-test']);
    expect(crashJson.lanes[0].lane.status).toBe('crashed');
    expect(crashJson.lanes[0].lane.stop_reason).toBe('crashed');
    expect(crashJson.lanes[0].lane.session_id).toBe('claude-sess-crash');
    expect(crashJson.lanes[0].lane.spent_usd).toBeCloseTo(0.15, 5);
    expect(crashJson.lanes[0].worktree.exists).toBe(true);

    // Resume in the SAME worktree/branch with a completing worker -> passes --resume and completes.
    const capture = path.join(stateDir, 'resume-capture.jsonl');
    const commitEnv = makeEnv(mockScript, { MOCK_MODE: 'commit', MOCK_CAPTURE_FILE: capture });
    const resumeRes = runCrew(repo, stateDir, ['resume', '--lane', 'crash-test', '--json'], commitEnv);
    expect(resumeRes.status, resumeRes.stderr).toBe(0);
    const resumed = JSON.parse(resumeRes.stdout);
    expect(resumed.lane.status).toBe('completed');
    expect(resumed.lane.attempts).toBe(2);
    expect(resumed.lane.spent_usd).toBeCloseTo(0.27, 5);
    const resumedCall = JSON.parse(fs.readFileSync(capture, 'utf8').trim());
    expect(resumedCall.argv).toContain('--resume');
    expect(resumedCall.argv[resumedCall.argv.indexOf('--resume') + 1]).toBe('claude-sess-crash');
  }, 60_000);

  test('stop terminates a running detached lane cleanly and preserves its worktree', async () => {
    const repo = makeScratchRepo();
    const stateDir = mkTemp('gstack-crew-smoke-stop-');
    const mockScript = writeMockCli(stateDir);
    const readyFile = path.join(stateDir, 'stop-ready.pid');
    const hangEnv = makeEnv(mockScript, { MOCK_MODE: 'hang-until-killed', MOCK_READY_FILE: readyFile });

    const startRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'stop-me', '--harness', 'claude', '--spend-cap', '2', '--timeout', '60', '--prompt', 'Run until stopped', '--detach', '--json'],
      hangEnv,
    );
    expect(startRes.status, startRes.stderr).toBe(0);

    const deadline = Date.now() + 15_000;
    let running = false;
    while (Date.now() < deadline) {
      if (fs.existsSync(readyFile)) {
        const st = runCrew(repo, stateDir, ['status', '--lane', 'stop-me', '--json'], hangEnv);
        if (JSON.parse(st.stdout).lanes[0]?.lane.status === 'running') { running = true; break; }
      }
      await Bun.sleep(100);
    }
    expect(running).toBe(true);

    const stopRes = runCrew(repo, stateDir, ['stop', '--lane', 'stop-me', '--grace-ms', '200', '--json'], hangEnv);
    expect(stopRes.status, stopRes.stderr).toBe(0);
    const stopped = JSON.parse(stopRes.stdout).stopped[0];
    expect(stopped.status).toBe('stopped');
    expect(stopped.stop_reason).toBe('stopped');
    expect(stopped.pid).toBeNull();
    expect(fs.existsSync(stopped.worktree)).toBe(true);
  }, 60_000);

  test('enforces hard --spend-cap stop and hard wall-clock --timeout stop', () => {
    const repo = makeScratchRepo();
    const stateDir = mkTemp('gstack-crew-smoke-caps-');
    const mockScript = writeMockCli(stateDir);

    // 1. Spend-cap stop: mock emits $0.30/tick, cap is $0.50 -> stops cleanly on tick 2 ($0.60 >= $0.50).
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
    expect(spendJson.lane.spent_usd).toBeGreaterThanOrEqual(0.5);

    // Resuming without raising --spend-cap is refused.
    const refused = runCrew(repo, stateDir, ['resume', '--lane', 'spend-stop'], spendEnv);
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain('SPEND_CAP_REACHED');

    // 2. Wall-clock timeout stop: mock hangs forever, --timeout 1 -> stops cleanly at 1s.
    const timeoutEnv = makeEnv(mockScript, { MOCK_MODE: 'timeout' });
    const timeoutRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'time-stop', '--harness', 'claude', '--spend-cap', '5', '--timeout', '1', '--grace-ms', '200', '--prompt', 'Hang forever', '--json'],
      timeoutEnv,
    );
    expect(timeoutRes.status).toBe(1);
    const timeoutJson = JSON.parse(timeoutRes.stdout);
    expect(timeoutJson.stopped_by_cap).toBe(true);
    expect(timeoutJson.lane.status).toBe('stopped');
    expect(timeoutJson.lane.stop_reason).toBe('timeout');
    expect(timeoutJson.lane.stop_detail).toContain('1s');
  }, 60_000);
});
