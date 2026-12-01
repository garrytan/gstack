/**
 * Unit tests for Phase 1 local Captain controller (crew/lib/crew-local*.ts):
 * permission allowlists, codex sandbox flags, spend/timeout validation, cloud
 * harness refusal, streaming spend parsing, durable state + crash recovery,
 * planned-file overlap detection, and ship-queue-only merge handoff.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { readLedger, reserve, summarize } from '../../lib/spend-ledger';
import {
  assertSafeLaunchArgs,
  buildClaudeWorktreePolicy,
  buildLaunchSpec,
  parseEventSpend,
  summarizeLogSpend,
  validateBashAllowPattern,
} from '../lib/crew-local-policy';
import {
  attemptKey,
  mutateCrewState,
  readCrewState,
  reconcileCrewState,
} from '../lib/crew-local-state';
import {
  CrewValidationError,
  resolveCrewStateDir,
  spendFilePath,
  validateBranchName,
  validateCaps,
  validateHarness,
  validateLaneId,
  type LaneRecord,
} from '../lib/crew-local-types';
import {
  assertNoPlannedConflicts,
  createLaneWorktree,
  landLaneViaShipQueue,
  plannedPatternsOverlap,
  readyLaneViaShipQueue,
} from '../lib/crew-local-worktree';

const ROOT = path.resolve(import.meta.dir, '../..');
const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test Runner',
  GIT_AUTHOR_EMAIL: 'runner@example.invalid',
  GIT_COMMITTER_NAME: 'Test Runner',
  GIT_COMMITTER_EMAIL: 'runner@example.invalid',
};

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function seedRepo(): string {
  const dir = mkTemp('gstack-crew-unit-repo-');
  git(dir, ['init', '-q', '-b', 'main']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'seed']);
  return dir;
}

function makeFakeShipQueue(dir: string, outFile: string, exitCode = 0): string {
  const script = path.join(dir, 'fake-ship-queue.ts');
  fs.writeFileSync(
    script,
    `#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import * as fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }, null, 2));
console.log('QUEUE_LAND: ok');
process.exit(${exitCode});
`,
    { mode: 0o755 },
  );
  return script;
}

describe('validation and Phase 1 local-only bounds', () => {
  test('accepts local claude and codex harnesses and refuses cloud runners explicitly', () => {
    expect(validateHarness('claude')).toBe('claude');
    expect(validateHarness('CODEX')).toBe('codex');
    for (const bad of ['claude-cloud', 'codex-cloud', 'claude-web', 'remote', 'cloud', 'capy']) {
      expect(() => validateHarness(bad)).toThrow(/Phase 1/);
    }
    expect(() => validateHarness('unknown-cli')).toThrow(/unknown harness/);
  });

  test('validates lane ids, branch names, spend caps and wall-clock timeouts', () => {
    expect(validateLaneId('fix-auth_1.2')).toBe('fix-auth_1.2');
    expect(() => validateLaneId('../escape')).toThrow(CrewValidationError);
    expect(() => validateLaneId('-bad')).toThrow(CrewValidationError);
    expect(() => validateBranchName('-flag')).toThrow(CrewValidationError);
    expect(() => validateBranchName('a..b')).toThrow(CrewValidationError);
    expect(validateCaps(5.5, 300)).toEqual({ spendCapUsd: 5.5, timeoutSeconds: 300 });
    expect(() => validateCaps(0, 60)).toThrow(CrewValidationError);
    expect(() => validateCaps(-1, 60)).toThrow(CrewValidationError);
    expect(() => validateCaps(5, 0)).toThrow(CrewValidationError);
    expect(() => validateCaps(5, 999_999)).toThrow(CrewValidationError);
  });

  test('resolves state dir under GSTACK_STATE_ROOT by default and honors explicit override', () => {
    const root = mkTemp('gstack-state-root-');
    const sampleRepo = path.join(os.tmpdir(), 'example-repo');
    const dir = resolveCrewStateDir(sampleRepo, { GSTACK_STATE_ROOT: root });
    expect(dir.startsWith(path.join(root, 'crew-local'))).toBe(true);
    const custom = mkTemp('gstack-custom-state-');
    expect(resolveCrewStateDir(sampleRepo, { GSTACK_STATE_ROOT: root }, custom)).toBe(path.resolve(custom));
  });
});

describe('F1 permission allowlists and sandbox flags', () => {
  test('claude -p gets per-worktree path allowlist, dontAsk mode, strict MCP, max-budget-usd and merge denylist', () => {
    const wt = mkTemp('gstack-wt-claude-');
    const env = { ...process.env, GSTACK_CLAUDE_BIN: process.execPath, GSTACK_CLAUDE_BIN_ARGS: '["fake.ts"]' };
    const spec = buildLaunchSpec({
      harness: 'claude',
      laneId: 'auth-fix',
      worktree: wt,
      branch: 'crew-local/auth-fix',
      planned: ['src/auth/**'],
      prompt: 'Fix auth retry',
      spendCapUsd: 4.5,
      model: 'claude-opus-5-5',
      allowBash: ['vitest'],
      resumeSessionId: 'sess-123',
      env,
    });

    expect(spec.args).toContain('-p');
    expect(spec.args).toContain('--output-format');
    expect(spec.args[spec.args.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(spec.args[spec.args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(spec.args[spec.args.indexOf('--max-budget-usd') + 1]).toBe('4.5000');
    expect(spec.args[spec.args.indexOf('--resume') + 1]).toBe('sess-123');
    expect(spec.args).toContain('--strict-mcp-config');

    // Never unrestricted host shell or permission bypass.
    expect(spec.args).not.toContain('--dangerously-skip-permissions');
    expect(spec.args).not.toContain('bypassPermissions');
    const allow = spec.args[spec.args.indexOf('--allowedTools') + 1]!.split(',');
    expect(allow).not.toContain('Bash');
    expect(allow).not.toContain('Bash(*)');
    expect(allow.some((t) => t.startsWith('Read(') && t.includes(wt.replace(/\\/g, '/')))).toBe(true);
    expect(allow.some((t) => t.startsWith('Edit(') && t.includes(wt.replace(/\\/g, '/')))).toBe(true);
    expect(allow).toContain('Bash(vitest:*)');

    const deny = spec.args[spec.args.indexOf('--disallowedTools') + 1]!.split(',');
    expect(deny).toContain('mcp__*');
    expect(deny).toContain('Bash(git merge:*)');
    expect(deny).toContain('Bash(gh pr merge:*)');
    expect(deny).toContain('Bash(sudo:*)');

    const settings = JSON.parse(spec.args[spec.args.indexOf('--settings') + 1]!);
    expect(settings.disableAllHooks).toBe(true);
    expect(settings.permissions.defaultMode).toBe('dontAsk');
    expect(settings.permissions.allow).toEqual(allow);
    expect(settings.permissions.deny).toEqual(deny);
  });

  test('refuses unsafe --allow-bash prefixes (unrestricted shell, sudo, network, merge bypass)', () => {
    expect(validateBashAllowPattern('vitest')).toBe('Bash(vitest:*)');
    expect(validateBashAllowPattern('Bash(rspec:*)')).toBe('Bash(rspec:*)');
    for (const bad of ['*', 'Bash(*)', 'bash', 'sh', 'sudo', 'curl', 'wget', 'rm -rf /', 'git merge', 'gh pr merge', 'git push --force', 'bun test && rm -rf /']) {
      expect(() => validateBashAllowPattern(bad), bad).toThrow(CrewValidationError);
    }
    expect(() => buildClaudeWorktreePolicy(path.join(os.tmpdir(), 'wt'), ['git merge'])).toThrow(/F1 safety bounds/);
  });

  test('codex exec always runs with --sandbox workspace-write, -C worktree, network off and --json', () => {
    const wt = mkTemp('gstack-wt-codex-');
    const env = { ...process.env, GSTACK_CODEX_BIN: process.execPath, GSTACK_CODEX_BIN_ARGS: '["fake.ts"]' };
    const spec = buildLaunchSpec({
      harness: 'codex',
      laneId: 'docs-pass',
      worktree: wt,
      branch: 'crew-local/docs-pass',
      planned: ['docs/**'],
      prompt: 'Update docs',
      spendCapUsd: 2,
      model: 'gpt-6.2-sol',
      env,
    });

    expect(spec.args).toContain('exec');
    expect(spec.args[spec.args.indexOf('-C') + 1]).toBe(path.resolve(wt));
    expect(spec.args[spec.args.indexOf('--sandbox') + 1]).toBe('workspace-write');
    expect(spec.args).toContain('--json');
    expect(spec.args).toContain('approval_policy="never"');
    expect(spec.args).toContain('sandbox_workspace_write.network_access=false');
    expect(spec.args.join(' ')).not.toContain('danger-full-access');
    expect(spec.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(spec.stdinPrompt).toContain('Never run git merge, gh pr merge');
  });

  test('assertSafeLaunchArgs fails closed on unsafe hand-crafted argv', () => {
    expect(() => assertSafeLaunchArgs('claude', ['-p', '--dangerously-skip-permissions'])).toThrow(/bypass permissions/);
    expect(() => assertSafeLaunchArgs('claude', ['-p', '--allowedTools', 'Bash,Read', '--max-budget-usd', '1'])).toThrow(/unrestricted Bash/);
    expect(() => assertSafeLaunchArgs('codex', ['exec', '--sandbox', 'danger-full-access'])).toThrow(/workspace-write/);
    expect(() => assertSafeLaunchArgs('codex', ['exec', '--json'])).toThrow(/workspace-write/);
  });
});

describe('streaming spend parsing and multi-attempt fold', () => {
  test('parses Claude stream-json cost and Codex cumulative token usage without double-counting', () => {
    const c1 = parseEventSpend('claude', JSON.stringify({ type: 'assistant', session_id: 's-1', cost_usd: 0.25 }));
    expect(c1).toEqual({ sessionId: 's-1', model: undefined, deltaUsd: 0.25, hasUsage: true });

    const c2 = parseEventSpend('claude', JSON.stringify({ type: 'result', session_id: 's-1', total_cost_usd: 0.8 }));
    expect(c2).toEqual({ sessionId: 's-1', model: undefined, cumulativeUsd: 0.8, hasUsage: true });

    // Codex turn.completed.usage is a running cumulative total.
    const log = [
      JSON.stringify({ type: 'gstack_crew_attempt', attempt: 1, prior_spent_usd: 0 }),
      JSON.stringify({ type: 'thread.started', thread_id: 'th-9' }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, output_tokens: 10_000 } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 200_000, output_tokens: 20_000 } }),
    ].join('\n');
    const s1 = summarizeLogSpend('codex', log, 'gpt-6.2-sol');
    expect(s1.sessionId).toBe('th-9');
    expect(s1.hasUsage).toBe(true);
    // gpt-6.2-sol: $2/MTok in + $10/MTok out => 0.2M * 2 + 0.02M * 10 = 0.4 + 0.2 = $0.60 (NOT $0.90!)
    expect(s1.attemptUsd).toBeCloseTo(0.6, 5);
    expect(s1.totalUsd).toBeCloseTo(0.6, 5);

    // Second attempt builds on prior_spent_usd cleanly.
    const log2 = [
      log,
      JSON.stringify({ type: 'gstack_crew_attempt', attempt: 2, prior_spent_usd: 0.6 }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50_000, output_tokens: 5_000 } }),
    ].join('\n');
    const s2 = summarizeLogSpend('codex', log2, 'gpt-6.2-sol');
    expect(s2.attemptUsd).toBeCloseTo(0.15, 5);
    expect(s2.totalUsd).toBeCloseTo(0.75, 5);
  });
});

describe('durable state persistence and crash recovery', () => {
  test('reconcileCrewState marks dead running worker crashed, recovers log spend/session and settles reservation', () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-state-');
    const logFile = path.join(stateDir, 'logs', 'worker-a.jsonl');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(
      logFile,
      [
        JSON.stringify({ type: 'gstack_crew_attempt', attempt: 1, prior_spent_usd: 0 }),
        JSON.stringify({ type: 'system', session_id: 'sess-crash-1' }),
        JSON.stringify({ type: 'assistant', cost_usd: 0.42 }),
      ].join('\n') + '\n',
    );
    reserve(spendFilePath(stateDir), attemptKey('worker-a', 1), 5, { label: 'worker-a' });

    const now = new Date('2026-12-01T00:00:00Z').toISOString();
    const lane: LaneRecord = {
      id: 'worker-a', harness: 'claude', model: null, branch: 'crew-local/worker-a', base: 'main',
      worktree: path.join(stateDir, 'worktrees', 'worker-a'), planned: ['src/app.ts'], prompt: 'work',
      allow_bash: [], spend_cap_usd: 5, spent_usd: 0, spend_unknown: false, timeout_seconds: 600,
      status: 'running', stop_reason: null, stop_detail: null, pid: 999999, pgid: 999999,
      supervisor_pid: null, session_id: null, attempts: 1, log_file: logFile, pr: null, head_sha: null,
      created_at: now, started_at: now, updated_at: now, stopped_at: null, exit_code: null,
    };
    mutateCrewState(stateDir, repo, 'main', (s) => { s.lanes['worker-a'] = lane; });

    const { state, recovered } = reconcileCrewState(stateDir, repo, 'main', { isAlive: () => false });
    expect(recovered).toEqual(['worker-a']);
    const rec = state.lanes['worker-a']!;
    expect(rec.status).toBe('crashed');
    expect(rec.stop_reason).toBe('crashed');
    expect(rec.pid).toBeNull();
    expect(rec.session_id).toBe('sess-crash-1');
    expect(rec.spent_usd).toBeCloseTo(0.42, 5);

    const spend = summarize(readLedger(spendFilePath(stateDir), null));
    expect(spend.open_attempts).toEqual([]);
    expect(spend.spent_usd).toBeCloseTo(0.42, 5);
    expect(readCrewState(stateDir, repo, 'main').lanes['worker-a']!.status).toBe('crashed');
  });
});

describe('planned file overlap and ship-queue-only merge handoff', () => {
  test('detects overlapping planned globs and committed branch diffs via crew/lib/lane-ownership.ts', () => {
    expect(plannedPatternsOverlap('src/auth/**', 'src/auth/login.ts')).toBe(true);
    expect(plannedPatternsOverlap('src/auth/**', 'docs/api.md')).toBe(false);

    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-overlap-');
    const wtA = createLaneWorktree({ repoRoot: repo, stateDir, laneId: 'lane-a', branch: 'crew-local/lane-a', base: 'main' });
    fs.writeFileSync(path.join(wtA, 'src', 'app.ts'), 'export const v = 2;\n');
    git(wtA, ['add', 'src/app.ts']);
    git(wtA, ['commit', '-q', '-m', 'lane-a change']);

    const now = new Date().toISOString();
    const state = mutateCrewState(stateDir, repo, 'main', (s) => {
      s.lanes['lane-a'] = {
        id: 'lane-a', harness: 'claude', model: null, branch: 'crew-local/lane-a', base: 'main',
        worktree: wtA, planned: ['src/other.ts'], prompt: 'a', allow_bash: [], spend_cap_usd: 5,
        spent_usd: 0, spend_unknown: false, timeout_seconds: 600, status: 'completed',
        stop_reason: 'completed', stop_detail: null, pid: null, pgid: null, supervisor_pid: null,
        session_id: null, attempts: 1, log_file: path.join(stateDir, 'logs', 'lane-a.jsonl'),
        pr: null, head_sha: git(wtA, ['rev-parse', 'HEAD']), created_at: now, started_at: now,
        updated_at: now, stopped_at: now, exit_code: 0,
      };
      return s;
    });

    // Overlaps lane-a's actual committed diff on src/app.ts (even though lane-a declared src/other.ts).
    expect(() => assertNoPlannedConflicts({
      repoRoot: repo, base: 'main', laneId: 'lane-b', planned: ['src/app.ts'], state,
    })).toThrow(/LANE_CONFLICT/);

    // Disjoint file passes cleanly.
    expect(() => assertNoPlannedConflicts({
      repoRoot: repo, base: 'main', laneId: 'lane-b', planned: ['docs/guide.md'], state,
    })).not.toThrow();
  });

  test('landLaneViaShipQueue refuses running/dirty lanes and delegates strictly to gstack-ship-queue', () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-land-');
    const wt = createLaneWorktree({ repoRoot: repo, stateDir, laneId: 'land-1', branch: 'crew-local/land-1', base: 'main' });
    fs.writeFileSync(path.join(wt, 'src', 'app.ts'), 'export const v = 9;\n');
    git(wt, ['add', '.']);
    git(wt, ['commit', '-q', '-m', 'ready commit']);
    const headSha = git(wt, ['rev-parse', 'HEAD']);

    const now = new Date().toISOString();
    mutateCrewState(stateDir, repo, 'main', (s) => {
      s.lanes['land-1'] = {
        id: 'land-1', harness: 'codex', model: null, branch: 'crew-local/land-1', base: 'main',
        worktree: wt, planned: ['src/app.ts'], prompt: 'p', allow_bash: [], spend_cap_usd: 5,
        spent_usd: 0.1, spend_unknown: false, timeout_seconds: 600, status: 'completed',
        stop_reason: 'completed', stop_detail: null, pid: null, pgid: null, supervisor_pid: null,
        session_id: null, attempts: 1, log_file: path.join(stateDir, 'logs', 'land-1.jsonl'),
        pr: null, head_sha: headSha, created_at: now, started_at: now, updated_at: now, stopped_at: now, exit_code: 0,
      };
    });

    // Dirty worktree is refused.
    fs.writeFileSync(path.join(wt, 'untracked.txt'), 'dirty');
    expect(() => landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99 })).toThrow(/uncommitted changes/);
    fs.rmSync(path.join(wt, 'untracked.txt'));

    // Bad pin is refused.
    expect(() => landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, pin: 'short' })).toThrow(/40-hex/);

    // readyLaneViaShipQueue runs gstack-ship-queue ready inside the lane worktree.
    const readyCapture = path.join(stateDir, 'ship-queue-ready.json');
    const fakeReadyQueue = makeFakeShipQueue(stateDir, readyCapture, 0);
    const readyRes = readyLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, screen: 'no-screen', shipQueueBin: fakeReadyQueue });
    expect(readyRes.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(readyCapture, 'utf8')).argv).toEqual(['ready', '--pr', '99', '--no-screen']);
    expect(readyRes.lane.pr).toBe(99);

    // Clean worktree delegates to ship-queue with exact --pr and --pin.
    const capture = path.join(stateDir, 'ship-queue-call.json');
    const fakeQueue = makeFakeShipQueue(stateDir, capture, 0);
    const dry = landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, dryRun: true, shipQueueBin: fakeQueue });
    expect(dry.ok).toBe(true);
    expect(dry.lane.status).toBe('completed');
    expect(JSON.parse(fs.readFileSync(capture, 'utf8')).argv).toEqual(['land', '--pr', '99', '--pin', headSha, '--dry-run']);

    const landed = landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, shipQueueBin: fakeQueue });
    expect(landed.ok).toBe(true);
    expect(landed.lane.status).toBe('landed');
    expect(landed.lane.pr).toBe(99);
    expect(JSON.parse(fs.readFileSync(capture, 'utf8')).argv).toEqual(['land', '--pr', '99', '--pin', headSha]);
  });

  test('source tripwire: crew-local modules never invoke raw git merge or gh pr merge', () => {
    const files = [
      'crew/lib/crew-local-types.ts',
      'crew/lib/crew-local-policy.ts',
      'crew/lib/crew-local-state.ts',
      'crew/lib/crew-local-worktree.ts',
      'crew/lib/crew-local-supervise.ts',
      'crew/lib/crew-local-runner.ts',
      'crew/bin/gstack-crew',
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(src, `${rel} must not spawn raw git merge`).not.toMatch(/['"]git['"]\s*,\s*\[\s*['"]merge['"]/);
      expect(src, `${rel} must not spawn raw gh pr merge`).not.toMatch(/['"]gh['"]\s*,\s*\[\s*['"]pr['"]\s*,\s*['"]merge['"]/);
    }
    // Verify bunIsolationArgs is wired cleanly for test fakes.
    expect(bunIsolationArgs()).toContain('--no-env-file');
  });
});
