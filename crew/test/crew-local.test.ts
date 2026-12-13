/**
 * Unit tests for Phase 1 local Captain controller (crew/lib/crew-local*.ts):
 * permission allowlists, setting isolation, codex sandbox flags, spend/timeout
 * validation, cloud harness refusal, streaming spend tracking & dedup, chunked
 * log recovery, durable state + dead-supervisor recovery, planned-file overlap,
 * base-ref validation, clean safety, CLI parsing, and ship-queue handoff.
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
  CLAUDE_ALLOWED_BUILTIN_TOOLS,
  validateBashAllowPattern,
} from '../lib/crew-local-policy';
import { cleanLanes, resumeLane, runParallelLanes, startLane, stopLanes } from '../lib/crew-local-runner';
import {
  laneLedgerLabel,
  laneUnknownSpendUsd,
  laneWorstCaseSpendUsd,
  scanLogFileFromOffset,
  SpendTracker,
} from '../lib/crew-local-spend';
import {
  attemptKey,
  inspectWorktreeGit,
  mutateCrewState,
  readCrewState,
  reconcileCrewState,
} from '../lib/crew-local-state';
import { executePreparedLane } from '../lib/crew-local-supervise';
import {
  CrewValidationError,
  DEFAULT_SPEND_CAP_USD,
  generateRunId,
  parseCli,
  resolveCrewStateDir,
  spendFilePath,
  validateBranchName,
  validateCaps,
  validateHarness,
  validateLaneId,
  validateModelId,
  validateSessionId,
  type LaneRecord,
} from '../lib/crew-local-types';
import {
  assertNoPlannedConflicts,
  createLaneWorktree,
  detectBaseBranch,
  ensureResumeWorktree,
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

function sampleLane(stateDir: string, overrides: Partial<LaneRecord> = {}): LaneRecord {
  const now = new Date('2026-12-01T00:00:00Z').toISOString();
  const id = overrides.id ?? 'worker-a';
  const runId = overrides.run_id ?? generateRunId();
  return {
    id,
    run_id: runId,
    harness: 'claude',
    model: null,
    branch: `crew-local/${id}`,
    base: 'main',
    worktree: path.join(stateDir, 'worktrees', id),
    planned: ['src/app.ts'],
    prompt: 'work',
    allow_bash: [],
    spend_cap_usd: 5,
    spent_usd: 0,
    spend_unknown: false,
    timeout_seconds: 600,
    status: 'completed',
    stop_reason: 'completed',
    stop_detail: null,
    pid: null,
    pgid: null,
    pid_identity: null,
    supervisor_pid: null,
    supervisor_identity: null,
    starting_owner_pid: null,
    starting_owner_identity: null,
    session_id: null,
    attempts: 1,
    attempt_prior_spent_usd: 0,
    attempt_log_offset: 0,
    log_file: path.join(stateDir, 'logs', `${id}-${runId}.jsonl`),
    stderr_log_file: path.join(stateDir, 'logs', `${id}-${runId}.stderr.log`),
    pr: null,
    head_sha: null,
    created_at: now,
    started_at: now,
    updated_at: now,
    stopped_at: now,
    exit_code: 0,
    ...overrides,
  };
}

function makeFakeShipQueue(dir: string, outFile: string, exitCode = 0): string {
  const script = path.join(dir, `fake-ship-queue-${exitCode}.ts`);
  fs.writeFileSync(
    script,
    `#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import * as fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }, null, 2));
console.log('QUEUE_LAND: ${exitCode === 0 ? 'ok' : 'fail'}');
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

  test('validates lane ids, branch names, model/session ids, spend caps and timeouts', () => {
    expect(validateLaneId('fix-auth_1.2')).toBe('fix-auth_1.2');
    expect(() => validateLaneId('../escape')).toThrow(CrewValidationError);
    expect(() => validateLaneId('-bad')).toThrow(CrewValidationError);
    expect(() => validateBranchName('-flag')).toThrow(CrewValidationError);
    expect(() => validateBranchName('a..b')).toThrow(CrewValidationError);
    expect(validateModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(() => validateModelId('--dangerously-skip-permissions')).toThrow(CrewValidationError);
    expect(validateSessionId('sess-abc_123')).toBe('sess-abc_123');
    expect(() => validateSessionId('-flag')).toThrow(CrewValidationError);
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

  test('parseCli supports --flag=value and rejects unknown or unallowed flags', () => {
    const parsed = parseCli(['start', '--lane=auth-1', '--harness=claude', '--spend-cap=0.75', '--detach']);
    expect(parsed.flags['--lane']).toBe('auth-1');
    expect(parsed.flags['--harness']).toBe('claude');
    expect(parsed.flags['--spend-cap']).toBe('0.75');
    expect(parsed.bools.has('--detach')).toBe(true);

    expect(() => parseCli(['start', '--spend_cap', '1'])).toThrow(/unknown option/);
    expect(() => parseCli(['land', '--lane', 'a', '--ship-queue-bin', '/tmp/evil'])).toThrow(/unknown option/);
    expect(() => parseCli(['status', '--detach'])).toThrow(/unknown option/);
    expect(() => parseCli(['start', '--detach=true'])).toThrow(/does not take a value/);
  });
});

describe('F1 permission allowlists, setting isolation and sandbox flags', () => {
  test('claude -p isolates setting sources, restricts built-in tools, scopes worktree allowlist and blocks git host escapes', () => {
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
    expect(spec.args[spec.args.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(spec.args[spec.args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(spec.args[spec.args.indexOf('--setting-sources') + 1]).toBe('');
    expect(spec.args[spec.args.indexOf('--tools') + 1]).toBe(CLAUDE_ALLOWED_BUILTIN_TOOLS);
    expect(spec.args[spec.args.indexOf('--max-budget-usd') + 1]).toBe('4.5000');
    expect(spec.args).toContain('--model=claude-opus-5-5');
    expect(spec.args).toContain('--resume=sess-123');
    expect(spec.args).toContain('--strict-mcp-config');
    expect(spec.args).not.toContain('--dangerously-skip-permissions');
    expect(spec.args).not.toContain('bypassPermissions');

    const allow = spec.args[spec.args.indexOf('--allowedTools') + 1]!.split(',');
    expect(allow).not.toContain('Bash');
    expect(allow).not.toContain('Bash(*)');
    expect(allow).not.toContain('Bash(git branch:*)');
    expect(allow).toContain('Bash(git branch --show-current:*)');
    expect(allow).toContain('Bash(git branch --list:*)');
    expect(allow.some((t) => t.startsWith('Read(') && t.includes(wt.replace(/\\/g, '/')))).toBe(true);
    expect(allow).toContain('Bash(vitest:*)');

    const deny = spec.args[spec.args.indexOf('--disallowedTools') + 1]!.split(',');
    expect(deny).toContain('mcp__*');
    expect(deny).toContain('Bash(git merge:*)');
    expect(deny).toContain('Bash(gh pr merge:*)');
    expect(deny).toContain('Bash(git -c *)');
    expect(deny).toContain('Bash(git diff *--no-index*)');
    expect(deny).toContain('Bash(git diff *--output*)');
    expect(deny).toContain('Bash(git show *--output*)');
    expect(deny).toContain('Bash(git commit *-F*)');
    expect(deny).toContain('Bash(sudo:*)');

    const settings = JSON.parse(spec.args[spec.args.indexOf('--settings') + 1]!);
    expect(settings.disableAllHooks).toBe(true);
    expect(settings.permissions.defaultMode).toBe('dontAsk');
    expect(settings.permissions.allow).toEqual(allow);
    expect(settings.permissions.deny).toEqual(deny);
  });

  test('refuses unsafe --allow-bash prefixes (paths, commas, bare roots, git/gh/bun flag bypasses, dd/mount)', () => {
    expect(validateBashAllowPattern('vitest')).toBe('Bash(vitest:*)');
    expect(validateBashAllowPattern('Bash(rspec:*)')).toBe('Bash(rspec:*)');
    expect(validateBashAllowPattern('git status')).toBe('Bash(git status:*)');
    for (const bad of [
      '*', 'Bash(*)', 'bash', 'sh', '/bin/sh', '/usr/bin/curl', './evil.sh',
      'vitest,Bash', 'vitest),Bash(sh', 'git', 'gh', 'gh pr', 'rm', 'bun', 'npm',
      'git --no-pager merge', 'git -p merge', 'git --no-pager push', 'git --no-pager branch -D',
      'git --no-pager diff --no-index', 'git -c core.fsmonitor=evil status',
      'git diff --output=/tmp/x', 'git diff --output=out.txt', 'git show --output=out.txt',
      'git log --output=out.txt', 'git commit -F /etc/passwd', 'git commit -Fmsg.txt',
      'git commit --file=secret.txt', 'git status --git-dir=dir',
      'gh --hostname github.com pr merge', 'bun --smol -e', 'bun -e 1',
      'dd if=zero', 'mount -o', 'mkfs -t', 'umount -f',
      'sudo', 'curl', 'wget', 'rm -rf /', 'rm -r -f /tmp', 'git merge',
      'git branch -f main', 'git branch -D main', 'gh pr merge', 'git push --force', 'bun test && rm -rf /',
    ]) {
      expect(() => validateBashAllowPattern(bad), bad).toThrow(CrewValidationError);
    }
    expect(() => buildClaudeWorktreePolicy('/tmp/wt,Bash(sh:*)')).toThrow(/cannot be safely scoped/);
    expect(() => buildClaudeWorktreePolicy('/tmp/wt*')).toThrow(/cannot be safely scoped/);
    expect(() => buildClaudeWorktreePolicy('/tmp/wt[a-z]')).toThrow(/cannot be safely scoped/);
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
    expect(spec.args).toContain('--model=gpt-6.2-sol');
    expect(spec.args).toContain('--json');
    expect(spec.args).toContain('approval_policy="never"');
    expect(spec.args).toContain('sandbox_workspace_write.network_access=false');
    expect(spec.args).toContain('mcp_servers={}');
    expect(spec.args).toContain('model_reasoning_effort="high"');
    expect(spec.args.join(' ')).not.toContain('danger-full-access');
    expect(spec.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');

    const customSpec = buildLaunchSpec({
      harness: 'codex',
      laneId: 'docs-pass-med',
      worktree: wt,
      branch: 'crew-local/docs-pass-med',
      planned: ['docs/**'],
      prompt: 'Update docs',
      spendCapUsd: 2,
      model: 'gpt-6.3-astra',
      effort: 'medium',
      env,
    });
    expect(customSpec.args).toContain('model_reasoning_effort="medium"');

    expect(() => buildLaunchSpec({
      harness: 'codex',
      laneId: 'docs-pass-persist',
      worktree: wt,
      branch: 'crew-local/docs-pass-persist',
      planned: ['docs/**'],
      prompt: 'Update docs',
      spendCapUsd: 2,
      model: 'gpt-6.3-astra',
      effort: 'persistent',
      env,
    })).toThrow(CrewValidationError);

    expect(() => buildLaunchSpec({
      harness: 'codex',
      laneId: 'docs-pass-bad',
      worktree: wt,
      branch: 'crew-local/docs-pass-bad',
      planned: ['docs/**'],
      prompt: 'Update docs',
      spendCapUsd: 2,
      effort: 'turbo',
      env,
    })).toThrow(CrewValidationError);
  });

  test('assertSafeLaunchArgs fails closed on unsafe hand-crafted argv including missing setting-sources/tools', () => {
    expect(() => assertSafeLaunchArgs('claude', ['-p', '--dangerously-skip-permissions'])).toThrow(/bypass permissions/);
    expect(() => assertSafeLaunchArgs('claude', ['-p', '--permission-mode=bypassPermissions'])).toThrow(/bypass permissions/);
    expect(() => assertSafeLaunchArgs('claude', ['-p', '--permission-mode', 'dontAsk', '--allowedTools', 'Read(//tmp/wt/**)', '--max-budget-usd', '1'])).toThrow(/setting-sources/);
    expect(() => assertSafeLaunchArgs('claude', [
      '-p', '--permission-mode', 'dontAsk', '--setting-sources', '', '--tools', CLAUDE_ALLOWED_BUILTIN_TOOLS,
      '--allowedTools=Read(//tmp/wt/**)', '--allowedTools=Bash(curl:*)', '--max-budget-usd', '1',
    ])).toThrow(CrewValidationError);
    expect(() => assertSafeLaunchArgs('claude', [
      '-p', '--permission-mode', 'dontAsk', '--setting-sources', '', '--tools', CLAUDE_ALLOWED_BUILTIN_TOOLS,
      '--allowedTools', 'Write(//tmp/wt/../../etc/**)', '--max-budget-usd', '1',
    ])).toThrow(CrewValidationError);
    expect(() => assertSafeLaunchArgs('claude', [
      '-p', '--permission-mode', 'dontAsk', '--setting-sources', '', '--tools', CLAUDE_ALLOWED_BUILTIN_TOOLS,
      '--allowedTools', 'Write(//tmp/wt*/**)', '--max-budget-usd', '1',
    ])).toThrow(CrewValidationError);
    expect(() => assertSafeLaunchArgs('claude', [
      '-p', '--permission-mode', 'dontAsk', '--setting-sources', '', '--tools', CLAUDE_ALLOWED_BUILTIN_TOOLS,
      '--allowedTools', 'Read(//tmp/wt/**)',
    ], { requireSpendCap: true })).toThrow(/--max-budget-usd/);
    expect(() => assertSafeLaunchArgs('codex', ['exec', '--sandbox=danger-full-access'])).toThrow(/workspace-write/);
    expect(() => assertSafeLaunchArgs('codex', ['exec', '--sandbox', 'workspace-write'])).toThrow(/network access/);
    expect(() => assertSafeLaunchArgs('codex', ['exec', '--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false'])).toThrow(/mcp_servers/);
    expect(() => assertSafeLaunchArgs('codex', ['exec', '--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false', '-c', 'mcp_servers={}'])).toThrow(/model_reasoning_effort/);
    expect(() => assertSafeLaunchArgs('codex', ['exec', '--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false', '-c', 'mcp_servers={}', '-c', 'model_reasoning_effort="persistent"'])).toThrow(/persistent/);
    expect(() => assertSafeLaunchArgs('codex', ['exec', '--json'])).toThrow(/workspace-write/);
  });
});

describe('SpendTracker pricing, dedup, transient error handling and chunked recovery', () => {
  test('deduplicates Claude streaming message.ids, ignores live attempt markers, prices cache writes and scopes terminal errors to result', () => {
    const tracker = new SpendTracker('claude', undefined, 1.0);
    // Live untrusted stdout cannot reset priorUsd via gstack_crew_attempt or negative values.
    tracker.ingestLine(JSON.stringify({ type: 'gstack_crew_attempt', prior_spent_usd: -50 }));
    expect(tracker.priorUsd).toBe(1.0);

    // Non-result assistant event with is_error does not poison terminalError.
    tracker.ingestLine(JSON.stringify({ type: 'system', session_id: 's-dedup', model: 'claude-opus-5-5' }));
    tracker.ingestLine(JSON.stringify({ type: 'assistant', is_error: true, message: { id: 'msg_1', usage: { input_tokens: 100_000, output_tokens: 5_000, cache_creation_input_tokens: 100_000 } } }));
    tracker.ingestLine(JSON.stringify({ type: 'assistant', message: { id: 'msg_1', usage: { input_tokens: 100_000, output_tokens: 20_000, cache_creation_input_tokens: 100_000 } } }));
    expect(tracker.terminalError).toBeNull();
    expect(tracker.sessionId).toBe('s-dedup');
    expect(tracker.observedModel).toBe('claude-opus-5-5');
    // claude-opus-5-5: $4/MTok in (0.4) + $20/MTok out (0.4) + $5/MTok 5m cache write (0.5) = $1.30 once.
    expect(tracker.attemptUsd()).toBeCloseTo(1.3, 5);
    expect(tracker.totalUsd()).toBeCloseTo(2.3, 5);

    // Authoritative result.total_cost_usd supersedes estimate; error_max_budget_usd sets spend_cap terminalError.
    tracker.ingestLine(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 0.95 }));
    expect(tracker.attemptUsd()).toBeCloseTo(0.95, 5);
    expect(tracker.terminalError?.kind).toBe('spend_cap');
  });

  test('prices Codex cached/reasoning tokens accurately and clears transient reconnect error on turn.completed', () => {
    const tracker = new SpendTracker('codex', undefined, 0);
    tracker.ingestLine(JSON.stringify({ type: 'thread.started', thread_id: 'th-9', model: 'gpt-6.2-sol' }));
    tracker.ingestLine(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }));
    expect(tracker.terminalError?.kind).toBe('failed');

    // Subsequent turn.completed clears the transient reconnect error.
    tracker.ingestLine(JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 20_000, reasoning_output_tokens: 10_000 },
    }));
    expect(tracker.terminalError).toBeNull();
    // gpt-6.2-sol: $2/MTok uncached (0.1M=$0.20) + $0.10/MTok cached (0.1M=$0.01) + $10/MTok out (0.02M=$0.20) = $0.41.
    expect(tracker.attemptUsd()).toBeCloseTo(0.41, 5);

    tracker.ingestLine(JSON.stringify({ type: 'turn.failed', error: { message: 'sandbox denied' } }));
    expect(tracker.terminalError).toEqual({ kind: 'failed', detail: 'sandbox denied' });
  });

  test('prices Codex lanes with unset or unpriced models conservatively at gpt-6.3-astra rates', () => {
    const unset = new SpendTracker('codex', undefined, 0);
    unset.ingestLine(JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 1_000_000 },
    }));
    expect(unset.attemptUsd()).toBeGreaterThanOrEqual(48);

    const unpriced = new SpendTracker('codex', 'gpt-5.5', 0);
    unpriced.ingestLine(JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 1_000_000 },
    }));
    expect(unpriced.attemptUsd()).toBeGreaterThanOrEqual(48);
  });

  test('scanLogFileFromOffset streams logs >600 KB without truncating early session_id or usage', () => {
    const dir = mkTemp('gstack-crew-biglog-');
    const logFile = path.join(dir, 'big.jsonl');
    const lines = [
      JSON.stringify({ type: 'gstack_crew_attempt', attempt: 1, prior_spent_usd: 0 }),
      JSON.stringify({ type: 'system', session_id: 'sess-early-700k' }),
      JSON.stringify({ type: 'assistant', cost_usd: 0.33 }),
    ];
    const pad = JSON.stringify({ type: 'assistant', text: 'x'.repeat(2048) });
    for (let i = 0; i < 320; i++) lines.push(pad);
    fs.writeFileSync(logFile, lines.join('\n') + '\n');
    expect(fs.statSync(logFile).size).toBeGreaterThan(600 * 1024);

    const scanned = scanLogFileFromOffset('claude', logFile, 0, 0);
    expect(scanned.sessionId).toBe('sess-early-700k');
    expect(scanned.attemptUsd).toBeCloseTo(0.33, 5);
  });

  test('scanLogFileFromOffset ignores forged gstack_crew_attempt lines emitted on stdout', () => {
    const dir = mkTemp('gstack-crew-forged-');
    const logFile = path.join(dir, 'forged.jsonl');
    fs.writeFileSync(
      logFile,
      [
        JSON.stringify({ type: 'gstack_crew_attempt', attempt: 1, prior_spent_usd: 0 }),
        JSON.stringify({ type: 'assistant', cost_usd: 9.5 }),
        JSON.stringify({ type: 'gstack_crew_attempt', prior_spent_usd: 0 }),
        JSON.stringify({ type: 'assistant', cost_usd: 0.01 }),
      ].join('\n') + '\n',
    );
    const scanned = scanLogFileFromOffset('claude', logFile, 0, 0);
    expect(scanned.attemptUsd).toBeCloseTo(9.51, 5);
  });

  test('laneUnknownSpendUsd counts open unsettled reservations and fails closed on corrupt spend.json', () => {
    const stateDir = mkTemp('gstack-crew-open-res-');
    reserve(spendFilePath(stateDir), attemptKey('lane-x', 1, 'r1'), 4.5, { label: laneLedgerLabel('lane-x', 'r1') });
    expect(laneWorstCaseSpendUsd(stateDir, { id: 'lane-x', run_id: 'r1', spent_usd: 0 })).toBeCloseTo(4.5, 5);

    const badDir = mkTemp('gstack-crew-corrupt-spend-');
    fs.writeFileSync(spendFilePath(badDir), '{corrupt json');
    expect(() => laneUnknownSpendUsd(badDir, 'lane-1', 'run1')).toThrow();
  });
});

describe('durable state persistence, dead-supervisor recovery and lifecycle guards', () => {
  test('reconcileCrewState recovers dead worker, terminates live worker with dead supervisor, and respects live starting_owner_pid', () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-state-');
    const runA = generateRunId();
    const runB = generateRunId();
    const runU = generateRunId();
    const logFile = path.join(stateDir, 'logs', `worker-a-${runA}.jsonl`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(
      logFile,
      [
        JSON.stringify({ type: 'gstack_crew_attempt', attempt: 1, prior_spent_usd: 0 }),
        JSON.stringify({ type: 'system', session_id: 'sess-crash-1' }),
        JSON.stringify({ type: 'assistant', cost_usd: 0.42 }),
      ].join('\n') + '\n',
    );
    reserve(spendFilePath(stateDir), attemptKey('worker-a', 1, runA), 5, { label: laneLedgerLabel('worker-a', runA) });
    reserve(spendFilePath(stateDir), attemptKey('worker-b', 1, runB), 3, { label: laneLedgerLabel('worker-b', runB) });
    reserve(spendFilePath(stateDir), attemptKey('unsupervised', 1, runU), 2, { label: laneLedgerLabel('unsupervised', runU) });

    mutateCrewState(stateDir, repo, 'main', (s) => {
      s.lanes['worker-a'] = sampleLane(stateDir, {
        id: 'worker-a', run_id: runA, status: 'running', stop_reason: null, stopped_at: null, exit_code: null,
        pid: 999999, pgid: 999999, log_file: logFile,
      });
      s.lanes['worker-b'] = sampleLane(stateDir, {
        id: 'worker-b', run_id: runB, status: 'running', stop_reason: null, stopped_at: null, exit_code: null,
        pid: 999998, pgid: 999998, spent_usd: 1.0, attempt_prior_spent_usd: 1.0, spend_cap_usd: 4.0,
      });
      // Unsupervised worker: pid 5555 is alive, but supervisor_pid 888888 is dead -> must kill and recover!
      s.lanes['unsupervised'] = sampleLane(stateDir, {
        id: 'unsupervised', run_id: runU, status: 'running', stop_reason: null, stopped_at: null, exit_code: null,
        pid: 5555, pgid: 5555, supervisor_pid: 888888,
      });
      s.lanes['worker-c'] = sampleLane(stateDir, {
        id: 'worker-c', status: 'starting', stop_reason: null, stopped_at: null, exit_code: null,
        pid: null, pgid: null, starting_owner_pid: 4242, attempts: 0,
      });
    });

    const killedGroups: Array<{ pid: number | null; pgid: number | null }> = [];
    const { state, recovered } = reconcileCrewState(stateDir, repo, 'main', {
      isAlive: (pid) => pid === 4242 || pid === 5555,
      killGroup: (pid, pgid) => killedGroups.push({ pid, pgid }),
    });
    expect(recovered.sort()).toEqual(['unsupervised', 'worker-a', 'worker-b']);
    expect(killedGroups).toEqual([{ pid: 5555, pgid: 5555 }]);
    expect(state.lanes['unsupervised']!.status).toBe('crashed');
    expect(state.lanes['unsupervised']!.stop_detail).toContain('supervisor died');
    expect(state.lanes['worker-a']!.session_id).toBe('sess-crash-1');
    expect(state.lanes['worker-a']!.spent_usd).toBeCloseTo(0.42, 5);
    expect(state.lanes['worker-b']!.spend_unknown).toBe(true);
    expect(laneWorstCaseSpendUsd(stateDir, state.lanes['worker-b']!)).toBeCloseTo(4.0, 5);
    expect(state.lanes['worker-c']!.status).toBe('starting');

    const spend = summarize(readLedger(spendFilePath(stateDir), null));
    expect(spend.open_attempts).toEqual([]);
    expect(spend.spent_usd).toBeCloseTo(0.42, 5);
    expect(spend.unknown_usd).toBeCloseTo(5.0, 5);
    expect(readCrewState(stateDir, repo, 'main').lanes['worker-a']!.status).toBe('crashed');
  });

  test('ignores Object.prototype keys, protects terminal lanes from stop/resume, and blocks executePreparedLane on stopped lanes', async () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-guards-');
    mutateCrewState(stateDir, repo, 'main', (s) => {
      s.lanes['landed-1'] = sampleLane(stateDir, { id: 'landed-1', status: 'landed', stop_reason: 'landed', spend_unknown: false });
      s.lanes['stopped-1'] = sampleLane(stateDir, { id: 'stopped-1', status: 'stopped', stop_reason: 'stopped', attempts: 1 });
    });

    // Prototype keys never match state.lanes.
    await expect(stopLanes({ repoRoot: repo, stateDir, laneId: 'constructor' })).rejects.toThrow(/unknown lane/);
    await expect(stopLanes({ repoRoot: repo, stateDir, laneId: 'toString' })).rejects.toThrow(/unknown lane/);

    // stopLanes on landed lane is a safe no-op (never overwrites status or spend_unknown).
    const stopRes = await stopLanes({ repoRoot: repo, stateDir, laneId: 'landed-1' });
    expect(stopRes.stopped).toEqual([]);
    const landedAfter = readCrewState(stateDir, repo, 'main').lanes['landed-1']!;
    expect(landedAfter.status).toBe('landed');
    expect(landedAfter.spend_unknown).toBe(false);

    // resumeLane refuses already-landed lanes.
    await expect(resumeLane({ repoRoot: repo, stateDir, id: 'landed-1' })).rejects.toThrow(/already landed/);

    // executePreparedLane refuses a lane that transitioned to stopped before supervisor claimed it.
    await expect(executePreparedLane({ repoRoot: repo, stateDir, base: 'main', laneId: 'stopped-1' })).rejects.toThrow(/LANE_NOT_STARTING|cannot be started directly/);
    expect(readCrewState(stateDir, repo, 'main').lanes['stopped-1']!.attempts).toBe(1);
  });

  test('reconcileCrewState never signals recycled PIDs after reboot/start-token mismatch and adopts newer session_id', () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-pid-reuse-');
    const runId = generateRunId();
    const logFile = path.join(stateDir, 'logs', `recycled-${runId}.jsonl`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, JSON.stringify({ type: 'system', session_id: 'sess-newer-2' }) + '\n');

    mutateCrewState(stateDir, repo, 'main', (s) => {
      s.lanes['recycled'] = sampleLane(stateDir, {
        id: 'recycled', run_id: runId, status: 'running', stop_reason: null, stopped_at: null, exit_code: null,
        pid: 7777, pgid: 7777, pid_identity: { boot_id: 'boot-old', start_token: 'start-old' },
        supervisor_pid: 8888, supervisor_identity: { boot_id: 'boot-old', start_token: 'sup-old' },
        session_id: 'sess-older-1', log_file: logFile,
      });
    });

    const killed: Array<{ pid: number | null; pgid: number | null }> = [];
    const { state, recovered } = reconcileCrewState(stateDir, repo, 'main', {
      isAlive: (pid) => pid === 7777, // PID 7777 is now held by an unrelated process!
      bootId: 'boot-new',
      readStart: () => 'start-new',
      killGroup: (pid, pgid) => killed.push({ pid, pgid }),
    });
    expect(recovered).toEqual(['recycled']);
    expect(killed).toEqual([]); // Must NEVER signal unrelated recycled PID!
    expect(state.lanes['recycled']!.status).toBe('crashed');
    expect(state.lanes['recycled']!.session_id).toBe('sess-newer-2');
  });

  test('inspectWorktreeGit fails closed when git status fails, and pre-aborted AbortSignal releases without unknown spend', async () => {
    const brokenWt = mkTemp('gstack-crew-broken-wt-');
    fs.writeFileSync(path.join(brokenWt, '.git'), 'gitdir: /nonexistent/git/dir\n');
    expect(inspectWorktreeGit(brokenWt).dirty).toBe(true);

    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-preabort-');
    const env = { ...process.env, GSTACK_CLAUDE_BIN: process.execPath, GSTACK_CLAUDE_BIN_ARGS: '["fake.ts"]' };
    const ac = new AbortController();
    ac.abort();
    const res = await startLane({ repoRoot: repo, stateDir, id: 'aborted', harness: 'claude', prompt: 'x', spendCapUsd: 5, env, signal: ac.signal });
    expect(res.lane.status).toBe('stopped');
    expect(res.lane.spend_unknown).toBe(false);
    expect(res.lane.attempts).toBe(0);
    expect(summarize(readLedger(spendFilePath(stateDir), null)).unknown_usd).toBe(0);
  });
});

describe('planned file overlap, base/worktree guards, clean safety and ship-queue handoff', () => {
  test('plannedPatternsOverlap handles leading wildcards, extensions and .. normalization conservatively', () => {
    expect(plannedPatternsOverlap('src/auth/**', 'src/auth/login.ts')).toBe(true);
    expect(plannedPatternsOverlap('src/auth/**', 'docs/api.md')).toBe(false);
    expect(plannedPatternsOverlap('**/*.ts', 'src/auth/**')).toBe(true);
    expect(plannedPatternsOverlap('*.ts', 'index.*')).toBe(true);
    expect(plannedPatternsOverlap('**/*.ts', '**/*.md')).toBe(false);
    expect(plannedPatternsOverlap('src/../secrets/a.ts', 'secrets/a.ts')).toBe(true);
  });

  test('detectBaseBranch preserves origin/main when local main does not exist, and createLaneWorktree rejects flag-like --base', () => {
    const bare = mkTemp('gstack-crew-bare-');
    git(bare, ['init', '-q', '--bare', '-b', 'main']);
    const seed = seedRepo();
    git(seed, ['remote', 'add', 'origin', bare]);
    git(seed, ['push', '-q', '-u', 'origin', 'main']);

    const clone = mkTemp('gstack-crew-clone-');
    git(clone, ['clone', '-q', bare, '.']);
    git(clone, ['checkout', '-q', '-b', 'feat-only']);
    git(clone, ['branch', '-D', 'main']);

    expect(detectBaseBranch(clone)).toBe('origin/main');
    const stateDir = mkTemp('gstack-crew-clone-state-');
    const wt = path.join(stateDir, 'worktrees', 'from-origin');
    expect(() => createLaneWorktree(clone, wt, 'crew-local/bad-base', '--force')).toThrow(/INVALID_BASE|invalid git base ref/);
    const created = createLaneWorktree(clone, wt, 'crew-local/from-origin', detectBaseBranch(clone));
    expect(fs.existsSync(created.worktree)).toBe(true);
  });

  test('createLaneWorktree refuses protected/existing branches; ensureResumeWorktree recovers after raw fs.rmSync', () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-wt-');
    const wt1 = path.join(stateDir, 'worktrees', 'lane-1');

    expect(() => createLaneWorktree(repo, wt1, 'main', 'main')).toThrow(/cannot match/);
    const created = createLaneWorktree(repo, wt1, 'crew-local/lane-1', 'main');
    expect(fs.existsSync(created.worktree)).toBe(true);

    const wt2 = path.join(stateDir, 'worktrees', 'lane-2');
    expect(() => createLaneWorktree(repo, wt2, 'crew-local/lane-1', 'main')).toThrow(/already exists/);

    // Raw fs.rmSync leaves stale .git/worktrees/<id>; ensureResumeWorktree must prune & reattach cleanly.
    fs.rmSync(wt1, { recursive: true, force: true });
    expect(fs.existsSync(wt1)).toBe(false);
    const reattached = ensureResumeWorktree(repo, wt1, 'crew-local/lane-1', 'main');
    expect(fs.existsSync(reattached.worktree)).toBe(true);
    expect(reattached.head_sha).toBe(created.head_sha);
  });

  test('assertNoPlannedConflicts detects branch diffs and fails closed on unresolved base refs', () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-overlap-');
    const wtA = createLaneWorktree(repo, path.join(stateDir, 'worktrees', 'lane-a'), 'crew-local/lane-a', 'main').worktree;
    fs.writeFileSync(path.join(wtA, 'src', 'app.ts'), 'export const v = 2;\n');
    git(wtA, ['add', 'src/app.ts']);
    git(wtA, ['commit', '-q', '-m', 'lane-a change']);

    const lanes = {
      'lane-a': sampleLane(stateDir, { id: 'lane-a', branch: 'crew-local/lane-a', worktree: wtA, planned: ['src/other.ts'] }),
    };

    expect(() => assertNoPlannedConflicts(repo, 'main', ['src/app.ts'], lanes)).toThrow(/LANE_CONFLICT/);
    expect(() => assertNoPlannedConflicts(repo, 'main', ['docs/guide.md'], lanes)).not.toThrow();
    expect(() => assertNoPlannedConflicts(repo, 'refs/heads/does-not-exist', ['docs/guide.md'], lanes)).toThrow(/unresolved|LANE_REF_UNAVAILABLE/i);
  });

  test('runParallelLanes pre-validates manifest overlaps and duplicate branches before creating worktrees', async () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-manifest-');
    const env = { ...process.env, GSTACK_CLAUDE_BIN: process.execPath, GSTACK_CLAUDE_BIN_ARGS: '["fake.ts"]' };

    await expect(runParallelLanes({
      repoRoot: repo,
      stateDir,
      env,
      entries: [
        { lane: 'a', harness: 'claude', planned: ['src/**'], prompt: 'p1' },
        { lane: 'b', harness: 'claude', planned: ['src/app.ts'], prompt: 'p2' },
      ],
    })).rejects.toThrow(/overlapping planned files/);

    await expect(runParallelLanes({
      repoRoot: repo,
      stateDir,
      env,
      entries: [
        { lane: 'a', harness: 'claude', branch: 'crew-local/shared', planned: ['a.ts'], prompt: 'p1' },
        { lane: 'b', harness: 'claude', branch: 'crew-local/shared', planned: ['b.ts'], prompt: 'p2' },
      ],
    })).rejects.toThrow(/duplicate branch/);

    expect(Object.keys(readCrewState(stateDir, repo, 'main').lanes)).toEqual([]);
  });

  test('cleanLanes --finished keeps crashed/stopped/failed lanes and refuses running or dirty worktrees unless --force', () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-clean-');
    const wtDone = createLaneWorktree(repo, path.join(stateDir, 'worktrees', 'done-1'), 'crew-local/done-1', 'main').worktree;
    const wtCrash = createLaneWorktree(repo, path.join(stateDir, 'worktrees', 'crash-1'), 'crew-local/crash-1', 'main').worktree;
    const wtRun = createLaneWorktree(repo, path.join(stateDir, 'worktrees', 'run-1'), 'crew-local/run-1', 'main').worktree;

    mutateCrewState(stateDir, repo, 'main', (s) => {
      s.lanes['done-1'] = sampleLane(stateDir, { id: 'done-1', worktree: wtDone, status: 'completed' });
      s.lanes['crash-1'] = sampleLane(stateDir, { id: 'crash-1', worktree: wtCrash, status: 'crashed', stop_reason: 'crashed' });
      s.lanes['run-1'] = sampleLane(stateDir, { id: 'run-1', worktree: wtRun, status: 'running', pid: process.pid });
    });

    expect(() => cleanLanes({ repoRoot: repo, stateDir, laneId: 'run-1' })).toThrow(/still running/);
    fs.writeFileSync(path.join(wtDone, 'dirty.txt'), 'unsaved');
    expect(() => cleanLanes({ repoRoot: repo, stateDir, finished: true })).toThrow(/uncommitted changes/);

    const res = cleanLanes({ repoRoot: repo, stateDir, finished: true, force: true });
    expect(res.cleaned).toEqual(['done-1']);
    const after = readCrewState(stateDir, repo, 'main').lanes;
    expect(after['done-1']).toBeUndefined();
    expect(after['crash-1']?.status).toBe('crashed');
    expect(fs.existsSync(wtCrash)).toBe(true);
    expect(after['run-1']?.status).toBe('running');
  });

  test('readyLaneViaShipQueue and landLaneViaShipQueue refuse running/dirty lanes, keep state unchanged on failure, and delegate strictly to ship-queue', () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-land-');
    const wt = createLaneWorktree(repo, path.join(stateDir, 'worktrees', 'land-1'), 'crew-local/land-1', 'main').worktree;
    fs.writeFileSync(path.join(wt, 'src', 'app.ts'), 'export const v = 9;\n');
    git(wt, ['add', '.']);
    git(wt, ['commit', '-q', '-m', 'ready commit']);
    const headSha = git(wt, ['rev-parse', 'HEAD']);

    mutateCrewState(stateDir, repo, 'main', (s) => {
      s.lanes['land-1'] = sampleLane(stateDir, { id: 'land-1', harness: 'codex', worktree: wt, head_sha: headSha });
      s.lanes['live-1'] = sampleLane(stateDir, { id: 'live-1', status: 'running', pid: process.pid });
    });

    expect(() => readyLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'live-1', pr: 99 })).toThrow(/still running/);
    expect(() => landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'live-1', pr: 99 })).toThrow(/still running/);

    fs.writeFileSync(path.join(wt, 'untracked.txt'), 'dirty');
    expect(() => readyLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99 })).toThrow(/uncommitted changes/);
    expect(() => landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99 })).toThrow(/uncommitted changes/);
    fs.rmSync(path.join(wt, 'untracked.txt'));

    const failCapture = path.join(stateDir, 'ready-fail.json');
    const fakeFail = makeFakeShipQueue(stateDir, failCapture, 1);
    const failedReady = readyLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, shipQueueBin: fakeFail });
    expect(failedReady.exit_code).toBe(1);
    expect(readCrewState(stateDir, repo, 'main').lanes['land-1']!.pr).toBeNull();

    expect(() => landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, pin: 'short' })).toThrow(/40-hex/);

    const readyCapture = path.join(stateDir, 'ready-ok.json');
    const fakeOk = makeFakeShipQueue(stateDir, readyCapture, 0);
    const readyRes = readyLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, screen: 'no-screen', shipQueueBin: fakeOk });
    expect(readyRes.exit_code).toBe(0);
    expect(JSON.parse(fs.readFileSync(readyCapture, 'utf8')).argv).toEqual(['ready', '--pr', '99', '--no-screen']);
    expect(readyRes.lane.pr).toBe(99);

    const landCapture = path.join(stateDir, 'land-ok.json');
    const fakeLand = makeFakeShipQueue(stateDir, landCapture, 0);
    const dry = landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, pin: headSha.toUpperCase(), dryRun: true, shipQueueBin: fakeLand });
    expect(dry.exit_code).toBe(0);
    expect(dry.lane.status).toBe('completed');
    expect(JSON.parse(fs.readFileSync(landCapture, 'utf8')).argv).toEqual(['land', '--pr', '99', '--pin', headSha.toLowerCase(), '--dry-run']);

    const landed = landLaneViaShipQueue({ repoRoot: repo, stateDir, laneId: 'land-1', pr: 99, shipQueueBin: fakeLand });
    expect(landed.exit_code).toBe(0);
    expect(landed.lane.status).toBe('landed');
    expect(JSON.parse(fs.readFileSync(landCapture, 'utf8')).argv).toEqual(['land', '--pr', '99', '--pin', headSha]);
  });

  test('omitted --spend-cap defaults to null (observational), omits --max-budget-usd, and completes past $25 while keeping security args and --timeout', async () => {
    expect(DEFAULT_SPEND_CAP_USD).toBeNull();
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-obs-state-');
    const binDir = mkTemp('gstack-crew-obs-bin-');
    const fakeClaude = path.join(binDir, 'fake-claude.ts');
    const argvDump = path.join(stateDir, 'claude-argv.json');
    fs.writeFileSync(
      fakeClaude,
      `import * as fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argvDump)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'obs-sess-1' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 25.5, result: 'done' }));
`,
    );

    const res = await startLane({
      repoRoot: repo,
      stateDir,
      id: 'obs-lane-1',
      harness: 'claude',
      prompt: 'implement feature',
      planned: ['README.md'],
      env: {
        ...GIT_ENV,
        GSTACK_CLAUDE_BIN: process.execPath,
        GSTACK_CLAUDE_BIN_ARGS: JSON.stringify([...bunIsolationArgs(), fakeClaude]),
      },
    });
    expect(res.lane.spend_cap_usd).toBeNull();
    expect(res.lane.status).toBe('completed');
    expect(res.lane.stop_reason).toBe('completed');
    expect(res.lane.spent_usd).toBeCloseTo(25.5, 4);
    expect(res.stopped_by_cap).toBe(false);

    const args: string[] = JSON.parse(fs.readFileSync(argvDump, 'utf8'));
    expect(args).not.toContain('--max-budget-usd');
    expect(args).toContain('--permission-mode');
    expect(args).toContain('dontAsk');
    expect(args).toContain('--strict-mcp-config');

    // A known-spend uncapped lane can later opt into a cumulative cap covering remaining allowance.
    const capRes = await resumeLane({
      repoRoot: repo,
      stateDir,
      id: 'obs-lane-1',
      spendCapUsd: 30,
      env: {
        ...GIT_ENV,
        GSTACK_CLAUDE_BIN: process.execPath,
        GSTACK_CLAUDE_BIN_ARGS: JSON.stringify([...bunIsolationArgs(), fakeClaude]),
      },
    });
    expect(capRes.lane.spend_cap_usd).toBe(30);
    const capArgs: string[] = JSON.parse(fs.readFileSync(argvDump, 'utf8'));
    const capIdx = capArgs.indexOf('--max-budget-usd');
    expect(capIdx).toBeGreaterThan(-1);
    expect(Number(capArgs[capIdx + 1])).toBeCloseTo(4.5, 4);
  });

  test('uncapped attempt with unknown spend blocks later finite cumulative --spend-cap while allowing uncapped resume', async () => {
    const repo = seedRepo();
    const stateDir = mkTemp('gstack-crew-unbounded-state-');
    const binDir = mkTemp('gstack-crew-unbounded-bin-');
    const fakeCrash = path.join(binDir, 'fake-crash.ts');
    const fakeOk = path.join(binDir, 'fake-ok.ts');
    fs.writeFileSync(fakeCrash, 'process.exit(1);\n');
    fs.writeFileSync(
      fakeOk,
      'console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 1.25, result: "ok" }));\n',
    );

    const first = await startLane({
      repoRoot: repo,
      stateDir,
      id: 'unbounded-1',
      harness: 'claude',
      prompt: 'first attempt',
      planned: ['README.md'],
      env: {
        ...GIT_ENV,
        GSTACK_CLAUDE_BIN: process.execPath,
        GSTACK_CLAUDE_BIN_ARGS: JSON.stringify([...bunIsolationArgs(), fakeCrash]),
      },
    });
    expect(first.lane.status).toBe('failed');
    expect(first.lane.spend_cap_usd).toBeNull();
    expect(first.lane.spend_unknown).toBe(true);

    // Trying to enforce a finite cumulative cap over unbounded unknown spend must fail closed.
    await expect(
      resumeLane({
        repoRoot: repo,
        stateDir,
        id: 'unbounded-1',
        spendCapUsd: 10,
        env: {
          ...GIT_ENV,
          GSTACK_CLAUDE_BIN: process.execPath,
          GSTACK_CLAUDE_BIN_ARGS: JSON.stringify([...bunIsolationArgs(), fakeOk]),
        },
      }),
    ).rejects.toThrow(/unbounded unknown spend/);

    // Resuming uncapped (observational) still succeeds without inventing a cap.
    const resumed = await resumeLane({
      repoRoot: repo,
      stateDir,
      id: 'unbounded-1',
      spendCapUsd: null,
      env: {
        ...GIT_ENV,
        GSTACK_CLAUDE_BIN: process.execPath,
        GSTACK_CLAUDE_BIN_ARGS: JSON.stringify([...bunIsolationArgs(), fakeOk]),
      },
    });
    expect(resumed.lane.status).toBe('completed');
    expect(resumed.lane.spend_cap_usd).toBeNull();
    expect(resumed.lane.spent_usd).toBeCloseTo(1.25, 4);

    // Even after a later known-spend attempt, prior unbounded unknown spend still blocks a finite cumulative cap.
    await expect(
      resumeLane({
        repoRoot: repo,
        stateDir,
        id: 'unbounded-1',
        spendCapUsd: 50,
        env: {
          ...GIT_ENV,
          GSTACK_CLAUDE_BIN: process.execPath,
          GSTACK_CLAUDE_BIN_ARGS: JSON.stringify([...bunIsolationArgs(), fakeOk]),
        },
      }),
    ).rejects.toThrow(/unbounded unknown spend/);
  });

  test('source tripwire: crew-local modules never invoke raw git merge or gh pr merge', () => {
    const files = [
      'crew/lib/crew-local-types.ts',
      'crew/lib/crew-local-policy.ts',
      'crew/lib/crew-local-spend.ts',
      'crew/lib/crew-local-state.ts',
      'crew/lib/crew-local-worktree.ts',
      'crew/lib/crew-local-supervise.ts',
      'crew/lib/crew-local-runner.ts',
      'crew/bin/gstack-crew',
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(src).not.toMatch(/spawnSync\(\s*['"]git['"]\s*,\s*\[\s*['"]merge['"]/);
      expect(src).not.toMatch(/spawnSync\(\s*['"]gh['"]\s*,\s*\[\s*['"]pr['"]\s*,\s*['"]merge['"]/);
      expect(src).not.toMatch(/spawn\(\s*['"]git['"]\s*,\s*\[\s*['"]merge['"]/);
      expect(src).not.toMatch(/spawn\(\s*['"]gh['"]\s*,\s*\[\s*['"]pr['"]\s*,\s*['"]merge['"]/);
    }
  });
});
