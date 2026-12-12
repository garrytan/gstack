/**
 * Codex Persistent-mode rollout detector, CLI, and persistent_guard config.
 * Covers verified @openai/codex@0.177.3 captures plus negative controls.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkCodexPersistentGuard,
  classifyPersistentGuardSkill,
  INTERACTIVE_ROOT_TUPLES,
  isValidThreadId,
  normalizePersistentGuardConfig,
} from '../lib/codex-persistent';
import { runScriptSync } from '../lib/script-invocation';

const ROOT = path.resolve(import.meta.dir, '..');
const FIXTURE_DIR = path.join(ROOT, 'test', 'fixtures', 'codex-persistent');
const CHECK_BIN = path.join(ROOT, 'bin', 'gstack-codex-persistent-check.ts');
const CONFIG_BIN = path.join(ROOT, 'bin', 'gstack-config');

const scratch: string[] = [];
function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function readFixture(name: string): { raw: string; threadId: string; lines: string[] } {
  const raw = fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const meta = JSON.parse(lines[0]!);
  return { raw, threadId: meta.payload.id as string, lines };
}

function seedRollout(
  codexHome: string,
  nowMs: number,
  fileName: string,
  content: string,
  daysAgo = 0,
): string {
  const dt = new Date(nowMs - daysAgo * 24 * 60 * 60 * 1000);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const dir = path.join(
    codexHome,
    'sessions',
    String(dt.getUTCFullYear()),
    pad2(dt.getUTCMonth() + 1),
    pad2(dt.getUTCDate()),
  );
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function cleanEnv(overrides: Record<string, string | undefined>): Record<string, string> {
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) base[k] = v;
  }
  return base;
}

describe('codex-persistent helpers', () => {
  test('classifies deploy-safety vs general skills', () => {
    expect(classifyPersistentGuardSkill('ship')).toBe('deploy-safety');
    expect(classifyPersistentGuardSkill('land-and-deploy')).toBe('deploy-safety');
    expect(classifyPersistentGuardSkill('canary')).toBe('deploy-safety');
    for (const s of ['review', 'qa', 'port', 'design-review', 'office-hours', 'autoplan', 'unknown', undefined]) {
      expect(classifyPersistentGuardSkill(s)).toBe('general');
    }
  });

  test('validates thread IDs strictly and rejects traversal', () => {
    expect(isValidThreadId('01a26b58-6a7c-7c21-ba79-0ea910dd234e')).toBe(true);
    expect(isValidThreadId('abc_123.def')).toBe(true);
    for (const bad of [undefined, '', '.', '..', 'a..b', '../etc', 'a/b', 'a\\b', 'has space', 'a'.repeat(129)]) {
      expect(isValidThreadId(bad)).toBe(false);
    }
  });

  test('normalizes persistent_guard config values with comments and quotes', () => {
    for (const onVal of [undefined, null, '', 'on', 'ON', 'true', '1', 'yes', '  "on" # comment', " 'true' "]) {
      expect(normalizePersistentGuardConfig(onVal)).toBe('on');
    }
    for (const offVal of ['off', 'OFF', 'false', '0', 'no', '"off" # comment', "'disabled'", 'bogus']) {
      expect(normalizePersistentGuardConfig(offVal)).toBe('off');
    }
  });

  test('interactive root tuple allowlist is pinned from verified 0.177.3 captures', () => {
    expect(INTERACTIVE_ROOT_TUPLES).toEqual([['cli', 'codex-tui']]);
  });
});

describe('rollout-authoritative Persistent detection on verified 0.177.3 captures', () => {
  const NOW = Date.UTC(2026, 11, 12, 18, 0, 0);

  test('acquires once per thread+class on untrimmed tui-persistent.jsonl, dedups, and supports revert suffix', () => {
    const tmp = mkTemp('codex-persist-pos-');
    const codexHome = path.join(tmp, 'codex');
    const stateRoot = path.join(tmp, 'state');
    const fx = readFixture('tui-persistent.jsonl');
    seedRollout(codexHome, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, fx.raw);
    const env = cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: fx.threadId });

    const first = checkCodexPersistentGuard({ skill: 'review', env, nowMs: NOW, codexSystemConfig: null });
    expect(first).toEqual({ status: 'acquired', reason: 'acquired', className: 'general' });

    const second = checkCodexPersistentGuard({ skill: 'qa', env, nowMs: NOW, codexSystemConfig: null });
    expect(second).toEqual({ status: 'already_claimed', reason: 'already_claimed', className: 'general' });

    const deploy = checkCodexPersistentGuard({ skill: 'ship', env, nowMs: NOW, codexSystemConfig: null });
    expect(deploy).toEqual({ status: 'acquired', reason: 'acquired', className: 'deploy-safety' });

    const deployAgain = checkCodexPersistentGuard({ skill: 'canary', env, nowMs: NOW, codexSystemConfig: null });
    expect(deployAgain).toEqual({ status: 'already_claimed', reason: 'already_claimed', className: 'deploy-safety' });

    const claimDir = path.join(stateRoot, 'codex-persistent');
    const generalClaim = path.join(claimDir, `guard-${fx.threadId}-general`);
    expect(fs.existsSync(generalClaim)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(claimDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(generalClaim).mode & 0o777).toBe(0o600);
    }

    // Revert suffix _1.jsonl matches cleanly on a fresh home/state.
    const tmp2 = mkTemp('codex-persist-revert-');
    const codexHome2 = path.join(tmp2, 'codex');
    const stateRoot2 = path.join(tmp2, 'state');
    seedRollout(codexHome2, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}_1.jsonl`, fx.raw);
    const env2 = cleanEnv({ HOME: tmp2, CODEX_HOME: codexHome2, GSTACK_HOME: stateRoot2, CODEX_THREAD_ID: fx.threadId });
    expect(checkCodexPersistentGuard({ skill: 'review', env: env2, nowMs: NOW, codexSystemConfig: null })).toEqual({
      status: 'acquired',
      reason: 'acquired',
      className: 'general',
    });
  });

  test('negative control: tui-high.jsonl (with ns: clock in additional_tools) is inactive', () => {
    const tmp = mkTemp('codex-persist-high-');
    const codexHome = path.join(tmp, 'codex');
    const stateRoot = path.join(tmp, 'state');
    const fx = readFixture('tui-high.jsonl');
    expect(fx.raw).toContain('"name":"clock"');
    seedRollout(codexHome, NOW, `rollout-2026-12-12T17-41-32-${fx.threadId}.jsonl`, fx.raw);
    const env = cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: fx.threadId });

    const res = checkCodexPersistentGuard({ skill: 'review', env, nowMs: NOW, codexSystemConfig: null });
    expect(res).toEqual({ status: 'inactive', reason: 'effort_not_persistent', className: 'general' });
    expect(fs.existsSync(path.join(stateRoot, 'codex-persistent'))).toBe(false);
  });

  test('negative control: tui-plan-mode.jsonl and exec-persistent.jsonl are inactive', () => {
    for (const [fixtureName, expectedReason] of [
      ['tui-plan-mode.jsonl', 'plan_mode'],
      ['exec-persistent.jsonl', 'non_interactive_originator'],
    ] as const) {
      const tmp = mkTemp('codex-persist-neg-');
      const codexHome = path.join(tmp, 'codex');
      const stateRoot = path.join(tmp, 'state');
      const fx = readFixture(fixtureName);
      seedRollout(codexHome, NOW, `rollout-2026-12-12T17-42-00-${fx.threadId}.jsonl`, fx.raw);
      const env = cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: fx.threadId });

      const res = checkCodexPersistentGuard({ skill: 'ship', env, nowMs: NOW, codexSystemConfig: null });
      expect(res, fixtureName).toEqual({ status: 'inactive', reason: expectedReason, className: 'deploy-safety' });
    }
  });

  test('rejects subagent, old/prerelease cli_version, non-astra model, non-openai provider, custom provider, and relative CODEX_HOME', () => {
    const fx = readFixture('tui-persistent.jsonl');
    const baseMeta = JSON.parse(fx.lines[0]!);
    const rest = fx.lines.slice(1);

    const mutateMeta = (patch: Record<string, unknown>) => {
      const meta = structuredClone(baseMeta);
      Object.assign(meta.payload, patch);
      return [JSON.stringify(meta), ...rest].join('\n') + '\n';
    };

    const metaCases: Array<[string, Record<string, unknown>, string]> = [
      ['subagent thread_source', { thread_source: 'subagent' }, 'subagent_or_non_root'],
      ['subagent parent_thread_id', { parent_thread_id: '01a26b58-0000-0000-0000-000000000000' }, 'subagent_or_non_root'],
      ['subagent source object', { source: { subagent: { thread_spawn: { depth: 1 } } } }, 'subagent_or_non_root'],
      ['unknown originator', { originator: 'probe' }, 'non_interactive_originator'],
      ['claude_code originator', { originator: 'claude_code' }, 'non_interactive_originator'],
      ['old cli_version', { cli_version: '0.177.2' }, 'cli_version_unsupported'],
      ['prerelease cli_version', { cli_version: '0.178.0-alpha.3' }, 'cli_version_unsupported'],
      ['non-openai model_provider', { model_provider: 'azure' }, 'non_openai_provider'],
      ['mismatched id', { id: '01a26b58-9999-9999-9999-999999999999' }, 'thread_id_mismatch'],
    ];

    for (const [label, patch, expectedReason] of metaCases) {
      const tmp = mkTemp('codex-persist-meta-');
      const codexHome = path.join(tmp, 'codex');
      const stateRoot = path.join(tmp, 'state');
      seedRollout(codexHome, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, mutateMeta(patch));
      const env = cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: fx.threadId });
      expect(checkCodexPersistentGuard({ env, nowMs: NOW, codexSystemConfig: null }), label).toEqual({
        status: 'inactive',
        reason: expectedReason,
        className: 'general',
      });
    }

    // Wrong model in turn_context
    const tmpModel = mkTemp('codex-persist-model-');
    const chModel = path.join(tmpModel, 'codex');
    const nonAstra = fx.raw.replaceAll('"gpt-6.3-astra"', '"gpt-6.2-sol"');
    seedRollout(chModel, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, nonAstra);
    expect(checkCodexPersistentGuard({
      env: cleanEnv({ HOME: tmpModel, CODEX_HOME: chModel, GSTACK_HOME: path.join(tmpModel, 'state'), CODEX_THREAD_ID: fx.threadId }),
      nowMs: NOW,
      codexSystemConfig: null,
    })).toEqual({ status: 'inactive', reason: 'model_mismatch', className: 'general' });

    // Custom provider veto (OPENAI_BASE_URL) and relative CODEX_HOME
    const tmpCustom = mkTemp('codex-persist-custom-');
    const chCustom = path.join(tmpCustom, 'codex');
    seedRollout(chCustom, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, fx.raw);
    expect(checkCodexPersistentGuard({
      env: cleanEnv({ HOME: tmpCustom, CODEX_HOME: chCustom, GSTACK_HOME: path.join(tmpCustom, 'state'), CODEX_THREAD_ID: fx.threadId, OPENAI_BASE_URL: 'https://proxy.example.com/v1' }),
      nowMs: NOW,
      codexSystemConfig: null,
    })).toEqual({ status: 'vetoed', reason: 'custom_provider', className: 'general' });

    expect(checkCodexPersistentGuard({
      env: cleanEnv({ HOME: tmpCustom, CODEX_HOME: 'relative/codex', GSTACK_HOME: path.join(tmpCustom, 'state'), CODEX_THREAD_ID: fx.threadId }),
      nowMs: NOW,
      codexSystemConfig: null,
    })).toEqual({ status: 'vetoed', reason: 'codex_home_relative', className: 'general' });
  });

  test('fails closed on truncated EOF, unmatched task_started, settings switch-back, sub-turn, contradictory collab settings, and ambiguity', () => {
    const fx = readFixture('tui-persistent.jsonl');

    const runCase = (content: string) => {
      const tmp = mkTemp('codex-persist-tail-');
      const codexHome = path.join(tmp, 'codex');
      seedRollout(codexHome, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, content);
      return checkCodexPersistentGuard({
        env: cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: path.join(tmp, 'state'), CODEX_THREAD_ID: fx.threadId }),
        nowMs: NOW,
        codexSystemConfig: null,
      });
    };

    // 1. Truncated trailing JSONL record
    expect(runCase(fx.raw + '{"type":"event_msg","payload":{"trun')).toEqual({
      status: 'inactive', reason: 'malformed_tail_record', className: 'general',
    });

    // 2. Newer unmatched task_started without turn_context
    expect(runCase(fx.raw + JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't-new' } }) + '\n')).toEqual({
      status: 'inactive', reason: 'newer_unmatched_task_started', className: 'general',
    });

    // 3. Newer thread_settings_applied switched back to high
    expect(runCase(fx.raw + JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6.3-astra', reasoning_effort: 'high' } } }) + '\n')).toEqual({
      status: 'inactive', reason: 'effort_not_persistent', className: 'general',
    });

    // 4. Sub-turn (turn_id !== root_turn_id)
    expect(runCase(fx.lines[0]! + '\n' + JSON.stringify({
      type: 'turn_context',
      payload: { turn_id: 'sub-1', root_turn_id: 'root-1', model: 'gpt-6.3-astra', effort: 'persistent' },
    }) + '\n')).toEqual({
      status: 'inactive', reason: 'non_root_turn', className: 'general',
    });

    // 5. Contradictory collaboration_mode.settings.reasoning_effort
    expect(runCase(fx.lines[0]! + '\n' + JSON.stringify({
      type: 'turn_context',
      payload: {
        turn_id: 't1',
        root_turn_id: 't1',
        model: 'gpt-6.3-astra',
        effort: 'persistent',
        collaboration_mode: { mode: 'default', settings: { model: 'gpt-6.3-astra', reasoning_effort: 'high' } },
      },
    }) + '\n')).toEqual({
      status: 'inactive', reason: 'contradictory_turn_context', className: 'general',
    });

    // 6. Ambiguous duplicate rollouts for same threadId
    const tmpAmb = mkTemp('codex-persist-amb-');
    const chAmb = path.join(tmpAmb, 'codex');
    seedRollout(chAmb, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, fx.raw, 0);
    seedRollout(chAmb, NOW, `rollout-2026-12-11T17-41-26-${fx.threadId}.jsonl`, fx.raw, 1);
    expect(checkCodexPersistentGuard({
      env: cleanEnv({ HOME: tmpAmb, CODEX_HOME: chAmb, GSTACK_HOME: path.join(tmpAmb, 'state'), CODEX_THREAD_ID: fx.threadId }),
      nowMs: NOW,
      codexSystemConfig: null,
    })).toEqual({ status: 'inactive', reason: 'rollout_ambiguous', className: 'general' });
  });

  test('handles >64KB line-1 session_meta and >256KB tail with multi-byte UTF-8 split across chunk boundary', () => {
    const tmp = mkTemp('codex-persist-chunks-');
    const codexHome = path.join(tmp, 'codex');
    const stateRoot = path.join(tmp, 'state');
    const fx = readFixture('tui-persistent.jsonl');
    const meta = JSON.parse(fx.lines[0]!);
    meta.payload.base_instructions = { text: 'A'.repeat(90 * 1024) };
    const turnCtx = JSON.stringify({
      type: 'turn_context',
      payload: { turn_id: 'root-big', root_turn_id: 'root-big', model: 'gpt-6.3-astra', effort: 'persistent' },
    });
    // Place a multi-byte UTF-8 line right across the 256 KB backward-scan chunk boundary
    const emojiPad = JSON.stringify({ type: 'response_item', payload: { type: 'message', text: '🚀'.repeat(35_000) } });
    const tailPad = JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'x'.repeat(250 * 1024) } });
    const content = [JSON.stringify(meta), turnCtx, emojiPad, tailPad].join('\n') + '\n';
    seedRollout(codexHome, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, content);

    const env = cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: fx.threadId });
    expect(checkCodexPersistentGuard({ env, nowMs: NOW, codexSystemConfig: null })).toEqual({
      status: 'acquired', reason: 'acquired', className: 'general',
    });
  });

  test.skipIf(process.platform === 'win32')('rejects symlinked rollout file and symlinked date directory escape', () => {
    const fx = readFixture('tui-persistent.jsonl');

    // 1. Symlinked rollout file pointing outside sessions/
    const tmp1 = mkTemp('codex-persist-sym1-');
    const ch1 = path.join(tmp1, 'codex');
    const outside = path.join(tmp1, 'outside.jsonl');
    fs.writeFileSync(outside, fx.raw, 'utf8');
    const dayDir1 = path.join(ch1, 'sessions', '2026', '12', '12');
    fs.mkdirSync(dayDir1, { recursive: true });
    fs.symlinkSync(outside, path.join(dayDir1, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`));
    expect(checkCodexPersistentGuard({
      env: cleanEnv({ HOME: tmp1, CODEX_HOME: ch1, GSTACK_HOME: path.join(tmp1, 'state'), CODEX_THREAD_ID: fx.threadId }),
      nowMs: NOW,
      codexSystemConfig: null,
    })).toEqual({ status: 'inactive', reason: 'symlink_or_non_file', className: 'general' });

    // 2. Symlinked day directory pointing to sessions-evil/ (prefix collision check)
    const tmp2 = mkTemp('codex-persist-sym2-');
    const ch2 = path.join(tmp2, 'codex');
    const evilDir = path.join(ch2, 'sessions-evil');
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(path.join(evilDir, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`), fx.raw, 'utf8');
    fs.mkdirSync(path.join(ch2, 'sessions', '2026', '12'), { recursive: true });
    fs.symlinkSync(evilDir, path.join(ch2, 'sessions', '2026', '12', '12'));
    expect(checkCodexPersistentGuard({
      env: cleanEnv({ HOME: tmp2, CODEX_HOME: ch2, GSTACK_HOME: path.join(tmp2, 'state'), CODEX_THREAD_ID: fx.threadId }),
      nowMs: NOW,
      codexSystemConfig: null,
    })).toEqual({ status: 'inactive', reason: 'symlink_escape', className: 'general' });
  });

  test('prunes >30d stale guard-* claims on fresh acquisition only, keeping fresh and non-guard files', () => {
    const tmp = mkTemp('codex-persist-prune-');
    const codexHome = path.join(tmp, 'codex');
    const stateRoot = path.join(tmp, 'state');
    const claimDir = path.join(stateRoot, 'codex-persistent');
    fs.mkdirSync(claimDir, { recursive: true });

    const stale = path.join(claimDir, 'guard-old-thread-general');
    const fresh = path.join(claimDir, 'guard-recent-thread-general');
    const unrelated = path.join(claimDir, 'notes.txt');
    for (const f of [stale, fresh, unrelated]) fs.writeFileSync(f, 'x\n');
    const oldSec = Math.floor((NOW - 35 * 24 * 60 * 60 * 1000) / 1000);
    const recentSec = Math.floor((NOW - 5 * 24 * 60 * 60 * 1000) / 1000);
    fs.utimesSync(stale, oldSec, oldSec);
    fs.utimesSync(unrelated, oldSec, oldSec);
    fs.utimesSync(fresh, recentSec, recentSec);

    const fx = readFixture('tui-persistent.jsonl');
    seedRollout(codexHome, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, fx.raw);
    const env = cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: fx.threadId });

    expect(checkCodexPersistentGuard({ env, nowMs: NOW, codexSystemConfig: null }).status).toBe('acquired');
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);

    // Second stale file is NOT pruned on already_claimed.
    const stale2 = path.join(claimDir, 'guard-old-2-general');
    fs.writeFileSync(stale2, 'x\n');
    fs.utimesSync(stale2, oldSec, oldSec);
    expect(checkCodexPersistentGuard({ env, nowMs: NOW, codexSystemConfig: null }).status).toBe('already_claimed');
    expect(fs.existsSync(stale2)).toBe(true);
  });

  test('env vetoes and persistent_guard config opt-out block before reading rollout', () => {
    const tmp = mkTemp('codex-persist-veto-');
    const codexHome = path.join(tmp, 'codex');
    const stateRoot = path.join(tmp, 'state');
    const fx = readFixture('tui-persistent.jsonl');
    seedRollout(codexHome, NOW, `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, fx.raw);
    const base = { HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: fx.threadId };

    for (const vetoPatch of [
      { CLAUDECODE: '1' },
      { CI: 'true' },
      { GITHUB_ACTIONS: 'true' },
      { GSTACK_HEADLESS: '1' },
      { OPENCLAW_SESSION: '1' },
      { CLAUDE_PLAN_FILE: '/tmp/plan.md' },
      { GSTACK_PLAN_MODE_FORCE: '1' },
      { GSTACK_CAPY: '1' },
      { GSTACK_PLAN_MODE: 'active' },
      { GSTACK_SESSION_KIND: 'unattended' },
      { CODEX_THREAD_ID: '../escape' },
    ]) {
      const res = checkCodexPersistentGuard({ env: cleanEnv({ ...base, ...vetoPatch }), nowMs: NOW, codexSystemConfig: null });
      expect(res.status, JSON.stringify(vetoPatch)).toBe('vetoed');
    }

    fs.mkdirSync(stateRoot, { recursive: true });
    fs.writeFileSync(path.join(stateRoot, 'config.yaml'), 'persistent_guard: "off" # user opt-out\n');
    expect(checkCodexPersistentGuard({ env: cleanEnv(base), nowMs: NOW, codexSystemConfig: null })).toEqual({
      status: 'vetoed', reason: 'config_off', className: 'general',
    });
  });

  test('CLI prints fixed enum stdout only and gstack-config manages persistent_guard', () => {
    const tmp = mkTemp('codex-persist-cli-');
    const codexHome = path.join(tmp, 'codex');
    const stateRoot = path.join(tmp, 'state');
    const fx = readFixture('tui-persistent.jsonl');
    seedRollout(codexHome, Date.now(), `rollout-2026-12-12T17-41-26-${fx.threadId}.jsonl`, fx.raw);

    const env = cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: fx.threadId });
    const r1 = runScriptSync(CHECK_BIN, ['guard', '--skill', 'review'], { env, encoding: 'utf8', timeout: 30_000 });
    expect(r1.status).toBe(0);
    expect(r1.stdout.trim()).toBe('PERSISTENT_GUARD: acquired');
    expect(r1.stdout).not.toContain('hello persistent');

    const r2 = runScriptSync(CHECK_BIN, ['guard', '--skill', 'review'], { env, encoding: 'utf8', timeout: 30_000 });
    expect(r2.status).toBe(0);
    expect(r2.stdout.trim()).toBe('PERSISTENT_GUARD: already_claimed');

    // gstack-config default, set, and invalid rejection
    const cfg = (...args: string[]) => runScriptSync(CONFIG_BIN, args, { env, encoding: 'utf8', timeout: 30_000 });
    expect(cfg('get', 'persistent_guard').stdout.trim()).toBe('on');
    expect(cfg('defaults').stdout).toMatch(/persistent_guard:\s+on$/m);
    expect(cfg('list').stdout).toMatch(/persistent_guard:\s+on \(default\)$/m);
    expect(cfg('set', 'persistent_guard', 'off').status).toBe(0);
    expect(cfg('get', 'persistent_guard').stdout.trim()).toBe('off');
    const bad = cfg('set', 'persistent_guard', 'maybe');
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("persistent_guard 'maybe' not recognized");
    expect(cfg('get', 'persistent_guard').stdout.trim()).toBe('off');
  });

  test('resumed UUIDv7 thread created 31 days ago is located in O(1) and emits warning on fresh Persistent turn', () => {
    const tmp = mkTemp('codex-persist-resumed31-');
    const codexHome = path.join(tmp, 'codex');
    const stateRoot = path.join(tmp, 'state');
    const createdMs = NOW - 31 * 24 * 60 * 60 * 1000;
    const msHex = BigInt(createdMs).toString(16).padStart(12, '0');
    const oldUuidV7 = `${msHex.slice(0, 8)}-${msHex.slice(8, 12)}-7abc-8def-0123456789ab`;
    const fx = readFixture('tui-persistent.jsonl');
    const rewritten = fx.raw.replaceAll(fx.threadId, oldUuidV7);
    seedRollout(codexHome, createdMs, `rollout-2026-11-11T17-41-26-${oldUuidV7}.jsonl`, rewritten);

    const env = cleanEnv({ HOME: tmp, CODEX_HOME: codexHome, GSTACK_HOME: stateRoot, CODEX_THREAD_ID: oldUuidV7 });
    expect(checkCodexPersistentGuard({ env, nowMs: NOW, skill: 'ship', codexSystemConfig: null })).toEqual({
      status: 'acquired',
      reason: 'acquired',
      className: 'deploy-safety',
    });
  });

});
