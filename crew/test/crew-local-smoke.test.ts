/**
 * End-to-end scratch-repo smoke test for `crew/bin/gstack-crew` (Phase 1 local
 * controller, F1 safety bounds, zero paid API calls).
 *
 * Exercises a real temporary git repository outside this checkout using a Bun
 * mock worker binary:
 *   1. Parallel worktree creation & isolated commits via `run --manifest`, real
 *      `bin/gstack-ship-queue` dry-run wiring, `clean --finished`, and reusing a
 *      cleaned lane ID without spend.json collisions.
 *   2. Killed detached lane (SIGKILL) -> `status` recovery -> `resume`
 *      (`--resume=` + `--fresh-session`) -> `stop` settling attempt spend only;
 *      stopping one sibling in a parallel `run` without killing the other.
 *   3. Hard `--spend-cap` stop, exit-0 `error_max_budget_usd`, unknown-spend
 *      raised-cap live stop at remainingUsd, stderr JSONL isolation, ENOENT
 *      release, completed worker with leaked grandchild fd, and `--timeout`
 *      grandchild SIGKILL.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { runScriptSync, scriptInvocation } from '../../lib/script-invocation';
import { readLedger, summarize } from '../../lib/spend-ledger';
import { scanLogFileFromOffset } from '../lib/crew-local-spend';
import { readCrewState } from '../lib/crew-local-state';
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

if (mode === 'stderr-poison') {
  console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-stderr' }));
  console.log(JSON.stringify({ type: 'assistant', cost_usd: 1.50 }));
  console.error(JSON.stringify({ type: 'gstack_crew_attempt', prior_spent_usd: -50 }));
  console.error(JSON.stringify({ type: 'result', total_cost_usd: 0 }));
  process.exit(0);
}

if (mode === 'complete-with-grandchild') {
  console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-gc-ok' }));
  console.log(JSON.stringify({ type: 'result', session_id: 'claude-sess-gc-ok', total_cost_usd: 0.05 }));
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000);'], { stdio: ['ignore', 'inherit', 'inherit'] });
  process.exit(0);
}

if (mode === 'codex-overcap-turn') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-overcap-1', model: 'gpt-6.2-sol' }));
  setTimeout(() => {
    // 1M uncached input ($2) + 100k output ($1) = $3.00 > $0.50 cap on turn.completed.
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1_000_000, output_tokens: 100_000 } }));
    process.exit(0);
  }, 150);
}

if (mode === 'parallel-sib') {
  // sib-a hangs until stopped; sib-b sleeps briefly then finishes cleanly!
  const isA = promptText.includes('SIB_HANG');
  console.log(JSON.stringify({ type: 'system', session_id: isA ? 'sib-a' : 'sib-b' }));
  if (isA) {
    if (process.env.MOCK_READY_FILE) fs.writeFileSync(process.env.MOCK_READY_FILE, String(process.pid));
    setInterval(() => {}, 1000);
  } else {
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'result', session_id: 'sib-b', total_cost_usd: 0.08 }));
      process.exit(0);
    }, 1200);
  }
} else if (mode === 'hang-no-usage') {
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
  const gc = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (process.env.MOCK_GC_PID_FILE && gc.pid) {
    fs.writeFileSync(process.env.MOCK_GC_PID_FILE, String(gc.pid));
  }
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
  test('parallel manifest worktrees, real ship-queue dry-run wiring, clean --finished, and lane ID reuse after clean', () => {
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

    expect(fs.existsSync(path.join(repo, 'src', 'lane-claude.txt'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'src', 'lane-codex.txt'))).toBe(false);
    const alphaBranchHead = git(repo, ['rev-parse', 'crew-local/alpha']);
    const betaBranchHead = git(repo, ['rev-parse', 'crew-local/beta']);
    const mainHead = git(repo, ['rev-parse', 'main']);
    expect(alphaBranchHead).not.toBe(mainHead);
    expect(betaBranchHead).not.toBe(mainHead);

    const calls = fs.readFileSync(capture, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const claudeCall = calls.find((c: any) => !c.isCodex);
    const codexCall = calls.find((c: any) => c.isCodex);
    expect(claudeCall.argv).toContain('--allowedTools');
    expect(claudeCall.argv).toContain('--setting-sources');
    expect(claudeCall.argv).not.toContain('--dangerously-skip-permissions');
    expect(codexCall.argv).toContain('--sandbox');
    expect(codexCall.argv[codexCall.argv.indexOf('--sandbox') + 1]).toBe('workspace-write');

    const landDry = runCrew(repo, stateDir, ['land', '--lane', 'alpha', '--pr', '77', '--dry-run', '--json'], env);
    const landPayload = JSON.parse(landDry.stdout);
    expect(landPayload.command[0]).toEndWith(path.join('bin', 'gstack-ship-queue'));
    expect(landPayload.command.slice(1)).toEqual(['land', '--pr', '77', '--pin', alphaBranchHead, '--dry-run']);

    // Clean completed lanes with --delete-branch --force, then REUSE lane ID 'alpha' cleanly!
    const cleanRes = runCrew(repo, stateDir, ['clean', '--finished', '--delete-branch', '--force', '--json'], env);
    expect(cleanRes.status, cleanRes.stderr).toBe(0);
    expect(JSON.parse(cleanRes.stdout).cleaned.sort()).toEqual(['alpha', 'beta']);

    const reuseRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'alpha', '--harness', 'claude', '--spend-cap', '2', '--timeout', '60', '--prompt', 'Reuse alpha', '--json'],
      env,
    );
    expect(reuseRes.status, reuseRes.stderr).toBe(0);
    expect(JSON.parse(reuseRes.stdout).lane.status).toBe('completed');
  }, 60_000);

  test('killed detached lane recovers via resume, honors --fresh-session, stop settles attempt spend only, and stopping one sibling in parallel run spares the other', async () => {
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

    const afterCrash = runCrew(repo, stateDir, ['status', '--lane', 'crash-test', '--json'], hangEnv);
    expect(afterCrash.status, afterCrash.stderr).toBe(0);
    const crashJson = JSON.parse(afterCrash.stdout);
    expect(crashJson.recovered).toEqual(['crash-test']);
    expect(crashJson.lanes[0].lane.status).toBe('crashed');
    expect(crashJson.lanes[0].lane.session_id).toBe('claude-sess-crash');
    expect(crashJson.lanes[0].lane.spent_usd).toBeCloseTo(0.15, 5);

    const capture = path.join(stateDir, 'resume-capture.jsonl');
    const commitEnv = makeEnv(mockScript, { MOCK_MODE: 'commit', MOCK_CAPTURE_FILE: capture });
    const resumeRes = runCrew(repo, stateDir, ['resume', '--lane', 'crash-test', '--json'], commitEnv);
    expect(resumeRes.status, resumeRes.stderr).toBe(0);
    const resumed = JSON.parse(resumeRes.stdout);
    expect(resumed.lane.status).toBe('completed');
    expect(resumed.lane.attempts).toBe(2);
    expect(resumed.lane.spent_usd).toBeCloseTo(0.27, 5);
    expect(JSON.parse(fs.readFileSync(capture, 'utf8').trim()).argv).toContain('--resume=claude-sess-crash');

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
    expect(JSON.parse(fs.readFileSync(capture2, 'utf8').trim()).argv.some((a: string) => a.startsWith('--resume'))).toBe(false);

    const stopRes = runCrew(repo, stateDir, ['stop', '--lane', 'crash-test', '--grace-ms', '200', '--json'], hangEnv2);
    expect(stopRes.status, stopRes.stderr).toBe(0);
    expect(JSON.parse(stopRes.stdout).stopped[0].spent_usd).toBeCloseTo(0.42, 5);
    expect(summarize(readLedger(spendFilePath(stateDir), null)).spent_usd).toBeCloseTo(0.42, 5);

    // Parallel run sibling isolation: stopping sib-a leaves sib-b running to completion!
    const sibState = mkTemp('gstack-crew-smoke-sib-');
    const sibReady = path.join(sibState, 'sib-a.pid');
    const sibManifest = path.join(sibState, 'sib.json');
    fs.writeFileSync(sibManifest, JSON.stringify({
      lanes: [
        { lane: 'sib-a', harness: 'claude', planned: ['a.txt'], spend_cap: 2, timeout: 30, prompt: 'SIB_HANG' },
        { lane: 'sib-b', harness: 'claude', planned: ['b.txt'], spend_cap: 2, timeout: 30, prompt: 'SIB_COMPLETE' },
      ],
    }));
    const sibEnv = makeEnv(mockScript, { MOCK_MODE: 'parallel-sib', MOCK_READY_FILE: sibReady });
    const inv = scriptInvocation(CREW_BIN, ['run', '--manifest', sibManifest, '--concurrency', '2', '--grace-ms', '150', '--repo', repo, '--state-dir', sibState, '--json']);
    expect(inv.ok).toBe(true);
    if (!inv.ok) throw new Error(inv.error);
    const runProc = spawn(inv.cmd, inv.argv, { cwd: repo, env: sibEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const dlSib = Date.now() + 15_000;
    while (Date.now() < dlSib && !fs.existsSync(sibReady)) await Bun.sleep(50);
    expect(fs.existsSync(sibReady)).toBe(true);
    await Bun.sleep(150);

    const stopSibA = runCrew(repo, sibState, ['stop', '--lane', 'sib-a', '--grace-ms', '150', '--json'], sibEnv);
    expect(stopSibA.status, stopSibA.stderr).toBe(0);

    await new Promise<void>((resolve) => runProc.once('close', () => resolve()));
    const sibAfter = readCrewState(sibState, repo, 'main').lanes;
    expect(sibAfter['sib-a']?.status).toBe('stopped');
    expect(sibAfter['sib-b']?.status).toBe('completed');
  }, 60_000);

  test('enforces --spend-cap, exit-0 error_max_budget_usd, raised-cap unknown-spend live stop, stderr isolation, ENOENT release, completed grandchild drain, and --timeout grandchild SIGKILL', async () => {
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

    const refused = runCrew(repo, stateDir, ['resume', '--lane', 'spend-stop'], spendEnv);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('SPEND_CAP_REACHED');

    // 2. Exit-0 Claude error_max_budget_usd -> stopped/spend_cap, NOT completed.
    const b0Env = makeEnv(mockScript, { MOCK_MODE: 'budget-exit-zero' });
    const b0Res = runCrew(
      repo, stateDir,
      ['start', '--lane', 'budget-zero', '--harness', 'claude', '--spend-cap', '1.00', '--timeout', '30', '--prompt', 'Hit cli cap', '--json'],
      b0Env,
    );
    expect(b0Res.status).toBe(1);
    expect(JSON.parse(b0Res.stdout).lane.stop_reason).toBe('spend_cap');

    // 3. Stderr JSONL poisoning cannot corrupt stdout log or recovered spend.
    const stderrEnv = makeEnv(mockScript, { MOCK_MODE: 'stderr-poison' });
    const stderrRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'stderr-iso', '--harness', 'claude', '--spend-cap', '5', '--timeout', '30', '--prompt', 'Emit stderr poison', '--json'],
      stderrEnv,
    );
    expect(stderrRes.status, stderrRes.stderr).toBe(0);
    const stderrLane = JSON.parse(stderrRes.stdout).lane;
    expect(stderrLane.spent_usd).toBeCloseTo(1.5, 5);
    expect(scanLogFileFromOffset('claude', stderrLane.log_file, 0, 0).attemptUsd).toBeCloseTo(1.5, 5);
    expect(fs.readFileSync(stderrLane.stderr_log_file, 'utf8')).toContain('gstack_crew_attempt');

    // 4. Completed worker with leaked grandchild holding stdout finishes completed quickly (not timeout!).
    const gcOkEnv = makeEnv(mockScript, { MOCK_MODE: 'complete-with-grandchild' });
    const tGcOk = Date.now();
    const gcOkRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'gc-complete', '--harness', 'claude', '--spend-cap', '5', '--timeout', '10', '--grace-ms', '150', '--prompt', 'Complete with child', '--json'],
      gcOkEnv,
    );
    expect(Date.now() - tGcOk).toBeLessThan(7_000);
    expect(gcOkRes.status, gcOkRes.stderr).toBe(0);
    expect(JSON.parse(gcOkRes.stdout).lane.status).toBe('completed');

    // 4b. Codex single-turn over-cap on turn.completed marks stopped/spend_cap and blocks resume.
    const codexOverEnv = makeEnv(mockScript, { MOCK_MODE: 'codex-overcap-turn' });
    const codexOverRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'codex-cap', '--harness', 'codex', '--spend-cap', '0.50', '--timeout', '30', '--prompt', 'Codex turn', '--json'],
      codexOverEnv,
    );
    expect(codexOverRes.status).toBe(1);
    const codexOverJson = JSON.parse(codexOverRes.stdout);
    expect(codexOverJson.lane.status).toBe('stopped');
    expect(codexOverJson.lane.stop_reason).toBe('spend_cap');
    expect(runCrew(repo, stateDir, ['resume', '--lane', 'codex-cap'], codexOverEnv).stderr).toContain('SPEND_CAP_REACHED');

    // 4c. Malformed manifest exits 2 with structured INVALID_MANIFEST error.
    const badJsonPath = path.join(stateDir, 'bad.json');
    fs.writeFileSync(badJsonPath, '{broken');
    const badJsonRes = runCrew(repo, stateDir, ['run', '--manifest', badJsonPath], codexOverEnv);
    expect(badJsonRes.status).toBe(2);
    expect(badJsonRes.stderr).toContain('INVALID_MANIFEST');
    const badShapePath = path.join(stateDir, 'bad-shape.json');
    fs.writeFileSync(badShapePath, JSON.stringify({ lanes: [{ lane: 'x', harness: 'claude', prompt: 'hi', planned: 'not-array' }] }));
    const badShapeRes = runCrew(repo, stateDir, ['run', '--manifest', badShapePath], codexOverEnv);
    expect(badShapeRes.status).toBe(2);
    expect(badShapeRes.stderr).toContain('INVALID_MANIFEST');

    // 5. Hard wall-clock timeout kills stubborn grandchild holding stdout open without deadlocking.
    const gcPidFile = path.join(stateDir, 'gc.pid');
    const timeoutEnv = makeEnv(mockScript, { MOCK_MODE: 'timeout-grandchild', MOCK_GC_PID_FILE: gcPidFile });
    const t0 = Date.now();
    const timeoutRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'time-gc', '--harness', 'claude', '--spend-cap', '5', '--timeout', '1', '--grace-ms', '150', '--prompt', 'Spawn grandchild', '--json'],
      timeoutEnv,
    );
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(timeoutRes.status).toBe(1);
    expect(JSON.parse(timeoutRes.stdout).lane.stop_reason).toBe('timeout');
    const gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
    await Bun.sleep(100);
    let gcAlive = false;
    try { process.kill(gcPid, 0); gcAlive = true; } catch { gcAlive = false; }
    expect(gcAlive).toBe(false);

    // 6. Unknown spend blocks resume at same cap, AND raising cap stops live at remainingUsd!
    const noUseEnv = makeEnv(mockScript, { MOCK_MODE: 'hang-no-usage' });
    const noUseRes = runCrew(
      repo, stateDir,
      ['start', '--lane', 'unk-spend', '--harness', 'claude', '--spend-cap', '1.00', '--timeout', '1', '--grace-ms', '150', '--prompt', 'Silent hang', '--json'],
      noUseEnv,
    );
    expect(noUseRes.status).toBe(1);
    expect(JSON.parse(noUseRes.stdout).lane.spend_unknown).toBe(true);
    expect(runCrew(repo, stateDir, ['resume', '--lane', 'unk-spend'], noUseEnv).stderr).toContain('SPEND_CAP_REACHED');

    // Raise cap from $1.00 to $1.50 ($0.50 remaining after $1.00 unknown): overspend ticks $0.30/tick -> MUST stop at ~$0.60, not $1.50!
    const raisedRes = runCrew(
      repo, stateDir,
      ['resume', '--lane', 'unk-spend', '--spend-cap', '1.50', '--timeout', '30', '--grace-ms', '150', '--json'],
      spendEnv,
    );
    expect(raisedRes.status).toBe(1);
    const raisedJson = JSON.parse(raisedRes.stdout);
    expect(raisedJson.lane.stop_reason).toBe('spend_cap');
    expect(raisedJson.lane.spent_usd).toBeLessThan(1.2);

    // Cleaning unk-spend and reusing ID 'unk-spend' does NOT inherit deleted lane's unknown spend!
    expect(runCrew(repo, stateDir, ['clean', '--lane', 'unk-spend', '--delete-branch', '--force'], spendEnv).status).toBe(0);
    const reusedUnk = runCrew(
      repo, stateDir,
      ['start', '--lane', 'unk-spend', '--harness', 'claude', '--spend-cap', '1.00', '--timeout', '30', '--prompt', 'Fresh run', '--json'],
      makeEnv(mockScript, { MOCK_MODE: 'commit' }),
    );
    expect(reusedUnk.status, reusedUnk.stderr).toBe(0);
    expect(JSON.parse(reusedUnk.stdout).lane.status).toBe('completed');

    // 7. Async spawn ENOENT releases reservation cleanly.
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

  test('run batch SIGINT/stop cancellation and foreground SIGHUP leave zero orphaned workers', async () => {
    const repo = makeScratchRepo();
    const mockScript = writeMockCli(mkTemp('gstack-crew-sig-mock-'));
    const waitPidFile = async (file: string, timeoutMs = 15_000): Promise<number> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(file)) {
          const n = Number(fs.readFileSync(file, 'utf8').trim());
          if (Number.isInteger(n) && n > 0) return n;
        }
        await Bun.sleep(50);
      }
      throw new Error(`timed out waiting for ${file}`);
    };
    const isAlive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    const waitChildExit = (child: ReturnType<typeof spawn>, timeoutMs = 15_000) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('child did not exit in time')), timeoutMs);
        child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
      });

    // 1. SIGINT on queued run (--concurrency 1): stops lane a, never starts queued lane b.
    const sdSig = mkTemp('gstack-crew-sigint-');
    const sigReady = path.join(sdSig, 'sig-a.pid');
    const sigManifest = path.join(sdSig, 'sig.json');
    fs.writeFileSync(sigManifest, JSON.stringify({
      lanes: [
        { lane: 'sig-a', harness: 'claude', planned: ['src/a.ts'], spend_cap: 2, timeout: 30, prompt: 'SIB_HANG' },
        { lane: 'sig-b', harness: 'claude', planned: ['src/b.ts'], spend_cap: 2, timeout: 30, prompt: 'SIB_B' },
      ],
    }));
    const sigProc = spawn(
      process.execPath,
      [...bunIsolationArgs(), CREW_BIN, 'run', '--repo', repo, '--state-dir', sdSig, '--manifest', sigManifest, '--concurrency', '1', '--grace-ms', '150'],
      { env: makeEnv(mockScript, { MOCK_MODE: 'parallel-sib', MOCK_READY_FILE: sigReady }), stdio: 'pipe' },
    );
    const sigWorkerPid = await waitPidFile(sigReady);
    sigProc.kill('SIGINT');
    const sigExit = await waitChildExit(sigProc);
    expect(sigExit.signal).toBeNull();
    expect(sigExit.code).toBe(1);
    await Bun.sleep(100);
    expect(isAlive(sigWorkerPid)).toBe(false);
    const sigState = JSON.parse(fs.readFileSync(path.join(sdSig, 'state.json'), 'utf8'));
    expect(sigState.lanes['sig-a']?.status).toBe('stopped');
    expect(sigState.lanes['sig-b']).toBeUndefined();

    // 2. stop --all on queued run (--concurrency 1): stops lane a, cancels batch without SIGKILL, never starts lane b.
    const sdAll = mkTemp('gstack-crew-stopall-');
    const allReady = path.join(sdAll, 'all-a.pid');
    const allManifest = path.join(sdAll, 'all.json');
    fs.writeFileSync(allManifest, JSON.stringify({
      lanes: [
        { lane: 'all-a', harness: 'claude', planned: ['src/a.ts'], spend_cap: 2, timeout: 30, prompt: 'SIB_HANG' },
        { lane: 'all-b', harness: 'claude', planned: ['src/b.ts'], spend_cap: 2, timeout: 30, prompt: 'SIB_HANG' },
      ],
    }));
    const allProc = spawn(
      process.execPath,
      [...bunIsolationArgs(), CREW_BIN, 'run', '--repo', repo, '--state-dir', sdAll, '--manifest', allManifest, '--concurrency', '1', '--grace-ms', '150'],
      { env: makeEnv(mockScript, { MOCK_MODE: 'parallel-sib', MOCK_READY_FILE: allReady }), stdio: 'pipe' },
    );
    const allWorkerPid = await waitPidFile(allReady);
    const stopAllRes = runCrew(repo, sdAll, ['stop', '--all', '--grace-ms', '150'], makeEnv(mockScript));
    expect(stopAllRes.status, stopAllRes.stderr).toBe(0);
    const allExit = await waitChildExit(allProc);
    expect(allExit.signal).toBeNull();
    await Bun.sleep(100);
    expect(isAlive(allWorkerPid)).toBe(false);
    const allState = JSON.parse(fs.readFileSync(path.join(sdAll, 'state.json'), 'utf8'));
    expect(allState.lanes['all-a']?.status).toBe('stopped');
    expect(allState.lanes['all-b']).toBeUndefined();

    // 3. stop --lane single-a on queued run (--concurrency 1): stops only single-a, keeps controller alive so single-b finishes cleanly.
    const sdOne = mkTemp('gstack-crew-stopone-');
    const oneReady = path.join(sdOne, 'one-a.pid');
    const oneManifest = path.join(sdOne, 'one.json');
    fs.writeFileSync(oneManifest, JSON.stringify({
      lanes: [
        { lane: 'one-a', harness: 'claude', planned: ['src/a.ts'], spend_cap: 2, timeout: 30, prompt: 'SIB_HANG' },
        { lane: 'one-b', harness: 'claude', planned: ['src/b.ts'], spend_cap: 2, timeout: 30, prompt: 'SIB_B' },
      ],
    }));
    const oneProc = spawn(
      process.execPath,
      [...bunIsolationArgs(), CREW_BIN, 'run', '--repo', repo, '--state-dir', sdOne, '--manifest', oneManifest, '--concurrency', '1', '--grace-ms', '150'],
      { env: makeEnv(mockScript, { MOCK_MODE: 'parallel-sib', MOCK_READY_FILE: oneReady }), stdio: 'pipe' },
    );
    const oneWorkerPid = await waitPidFile(oneReady);
    const stopOneRes = runCrew(repo, sdOne, ['stop', '--lane', 'one-a', '--grace-ms', '150'], makeEnv(mockScript));
    expect(stopOneRes.status, stopOneRes.stderr).toBe(0);
    const oneExit = await waitChildExit(oneProc);
    expect(oneExit.signal).toBeNull();
    expect(isAlive(oneWorkerPid)).toBe(false);
    const oneState = JSON.parse(fs.readFileSync(path.join(sdOne, 'state.json'), 'utf8'));
    expect(oneState.lanes['one-a']?.status).toBe('stopped');
    expect(oneState.lanes['one-b']?.status).toBe('completed');

    // 4. SIGHUP on foreground start supervisor stops its detached worker group and records stopped.
    if (process.platform !== 'win32') {
      const sdHup = mkTemp('gstack-crew-sighup-');
      const hupReady = path.join(sdHup, 'hup-a.pid');
      const hupProc = spawn(
        process.execPath,
        [...bunIsolationArgs(), CREW_BIN, 'start', '--repo', repo, '--state-dir', sdHup, '--lane', 'hup-a', '--harness', 'claude', '--spend-cap', '2', '--timeout', '30', '--grace-ms', '150', '--prompt', 'hang'],
        { env: makeEnv(mockScript, { MOCK_MODE: 'hang-until-killed', MOCK_READY_FILE: hupReady }), stdio: 'pipe' },
      );
      const hupWorkerPid = await waitPidFile(hupReady);
      hupProc.kill('SIGHUP');
      const hupExit = await waitChildExit(hupProc);
      expect(hupExit.signal).toBeNull();
      expect(hupExit.code).toBe(1);
      await Bun.sleep(100);
      expect(isAlive(hupWorkerPid)).toBe(false);
      const hupState = JSON.parse(fs.readFileSync(path.join(sdHup, 'state.json'), 'utf8'));
      expect(hupState.lanes['hup-a']?.status).toBe('stopped');
      expect(hupState.lanes['hup-a']?.stop_reason).toBe('stopped');
    }
  }, 60_000);
});
