/**
 * codex-persistent — fail-closed, rollout-authoritative detector for active
 * OpenAI Codex Persistent mode (model_reasoning_effort="persistent" on
 * gpt-6.3-astra). Zero network calls, zero subprocesses, zero transcript echo.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCodexRollout } from './codex-rollout';
import { detectCustomProvider, resolveCodexHome } from './model-policy';
import { readConfigKey, resolveStateRoot, type StateRootEnv } from './state-root';

export type PersistentGuardClass = 'general' | 'deploy-safety';
export type PersistentCheckStatus = 'acquired' | 'already_claimed' | 'inactive' | 'vetoed' | 'error';

export interface PersistentCheckResult {
  status: PersistentCheckStatus;
  reason: string;
  className: PersistentGuardClass;
}

export interface PersistentCheckOptions {
  skill?: string;
  className?: PersistentGuardClass;
  env?: StateRootEnv;
  platform?: NodeJS.Platform;
  nowMs?: number;
  codexSystemConfig?: string | null;
  claim?: boolean;
}

export const TARGET_PERSISTENT_MODEL = 'gpt-6.3-astra' as const;
export const MIN_CODEX_CLI_VERSION = '>=0.177.3' as const;

/** Verified interactive root (source, originator) tuples captured from @openai/codex@0.177.3. */
export const INTERACTIVE_ROOT_TUPLES: readonly (readonly [string, string])[] = Object.freeze([
  Object.freeze(['cli', 'codex-tui'] as const),
]);

const DEPLOY_SAFETY_SKILLS = new Set(['ship', 'land-and-deploy', 'canary']);
const VETO_ENV_VARS = [
  'CLAUDECODE',
  'CI',
  'GITHUB_ACTIONS',
  'GSTACK_HEADLESS',
  'OPENCLAW_SESSION',
  'CLAUDE_PLAN_FILE',
  'GSTACK_PLAN_MODE_FORCE',
] as const;

const THREAD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const HEAD_CHUNK_BYTES = 64 * 1024;
const MAX_HEAD_LINE_BYTES = 1024 * 1024;
const TAIL_CHUNK_BYTES = 256 * 1024;
const MAX_TAIL_SCAN_BYTES = 8 * 1024 * 1024;
const ROLLOUT_LOOKBACK_DAYS = 30;
const STALE_CLAIM_MS = 30 * 24 * 60 * 60 * 1000;

const isObject = (v: unknown): v is Record<string, any> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function classifyPersistentGuardSkill(skill: string | undefined): PersistentGuardClass {
  return skill && DEPLOY_SAFETY_SKILLS.has(skill) ? 'deploy-safety' : 'general';
}

export function isValidThreadId(raw: string | undefined): raw is string {
  return typeof raw === 'string' && THREAD_ID_RE.test(raw) && raw !== '.' && raw !== '..' && !raw.includes('..');
}

export function normalizePersistentGuardConfig(raw: string | null | undefined): 'on' | 'off' {
  if (raw == null) return 'on';
  let val = raw.split('#')[0] ?? '';
  for (;;) {
    const next = val.replace(/^[\s"']+/, '').replace(/[\s"']+$/, '');
    if (next === val) break;
    val = next;
  }
  if (!val) return 'on';
  const lc = val.toLowerCase();
  return lc === 'on' || lc === 'true' || lc === '1' || lc === 'yes' ? 'on' : 'off';
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_UUID_V7_MS = Date.UTC(2020, 0, 1);
const MAX_UUID_V7_MS = Date.UTC(2100, 0, 1);

function addDateDirsForMs(seen: Set<string>, ms: number): void {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const dt = new Date(ms);
  seen.add(path.join(String(dt.getUTCFullYear()), pad2(dt.getUTCMonth() + 1), pad2(dt.getUTCDate())));
  seen.add(path.join(String(dt.getFullYear()), pad2(dt.getMonth() + 1), pad2(dt.getDate())));
}

function candidateRolloutDateDirs(threadId: string, nowMs: number): string[] {
  const seen = new Set<string>();
  const dayMs = 24 * 60 * 60 * 1000;
  if (UUID_V7_RE.test(threadId)) {
    const hex = threadId.replace(/-/g, '').slice(0, 12);
    const createdMs = Number(BigInt(`0x${hex}`));
    if (Number.isFinite(createdMs) && createdMs >= MIN_UUID_V7_MS && createdMs <= MAX_UUID_V7_MS) {
      addDateDirsForMs(seen, createdMs);
      addDateDirsForMs(seen, createdMs - dayMs);
      addDateDirsForMs(seen, createdMs + dayMs);
    }
  }
  for (let d = 0; d <= ROLLOUT_LOOKBACK_DAYS; d++) {
    addDateDirsForMs(seen, nowMs - d * dayMs);
  }
  return [...seen];
}

function locateUniqueRollout(codexHome: string, threadId: string, nowMs: number): { ok: true; filePath: string } | { ok: false; reason: string } {
  let sessionsRoot: string;
  try {
    sessionsRoot = fs.realpathSync(path.join(codexHome, 'sessions'));
  } catch {
    return { ok: false, reason: 'rollout_not_found' };
  }
  const suffixRe = new RegExp(`-${escapeRegExp(threadId)}(?:_[^/\\\\]+)?\\.jsonl$`);
  const matches = new Set<string>();

  for (const relDay of candidateRolloutDateDirs(threadId, nowMs)) {
    const dayDir = path.join(sessionsRoot, relDay);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dayDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!suffixRe.test(ent.name)) continue;
      const candidate = path.join(dayDir, ent.name);
      let lstat: fs.Stats;
      let realCandidate: string;
      try {
        lstat = fs.lstatSync(candidate);
        if (lstat.isSymbolicLink() || !lstat.isFile()) return { ok: false, reason: 'symlink_or_non_file' };
        realCandidate = fs.realpathSync(candidate);
      } catch {
        return { ok: false, reason: 'rollout_unreadable' };
      }
      const rel = path.relative(sessionsRoot, realCandidate);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, reason: 'symlink_escape' };
      matches.add(realCandidate);
      if (matches.size > 1) return { ok: false, reason: 'rollout_ambiguous' };
    }
  }
  if (matches.size === 0) return { ok: false, reason: 'rollout_not_found' };
  return { ok: true, filePath: [...matches][0]! };
}

function readExact(fd: number, buf: Buffer, position: number): number {
  let total = 0;
  while (total < buf.length) {
    const n = fs.readSync(fd, buf, total, buf.length - total, position + total);
    if (n <= 0) break;
    total += n;
  }
  return total;
}

function readFirstLine(fd: number): { ok: true; line: string } | { ok: false; reason: string } {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < MAX_HEAD_LINE_BYTES) {
    const len = Math.min(HEAD_CHUNK_BYTES, MAX_HEAD_LINE_BYTES - offset);
    const buf = Buffer.allocUnsafe(len);
    const n = readExact(fd, buf, offset);
    if (n === 0) break;
    const slice = buf.subarray(0, n);
    const nl = slice.indexOf(0x0a);
    if (nl >= 0) {
      chunks.push(slice.subarray(0, nl));
      const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
      return { ok: true, line };
    }
    chunks.push(slice);
    offset += n;
    if (n < len) break;
  }
  if (offset >= MAX_HEAD_LINE_BYTES) return { ok: false, reason: 'session_meta_too_large' };
  const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
  return line ? { ok: true, line } : { ok: false, reason: 'empty_rollout' };
}

function verifySessionMeta(firstLine: string, threadId: string): { ok: true } | { ok: false; reason: string } {
  if (!isCodexRollout(firstLine)) return { ok: false, reason: 'not_codex_rollout' };
  let rec: unknown;
  try {
    rec = JSON.parse(firstLine);
  } catch {
    return { ok: false, reason: 'malformed_session_meta' };
  }
  if (!isObject(rec) || rec.type !== 'session_meta' || !isObject(rec.payload)) {
    return { ok: false, reason: 'malformed_session_meta' };
  }
  const p = rec.payload;
  if (p.id !== threadId) return { ok: false, reason: 'thread_id_mismatch' };
  if (p.model_provider !== 'openai') return { ok: false, reason: 'non_openai_provider' };
  if (typeof p.cli_version !== 'string' || !Bun.semver.satisfies(p.cli_version, MIN_CODEX_CLI_VERSION)) {
    return { ok: false, reason: 'cli_version_unsupported' };
  }
  if (p.thread_source === 'subagent' || p.parent_thread_id != null || typeof p.source !== 'string' || typeof p.originator !== 'string') {
    return { ok: false, reason: 'subagent_or_non_root' };
  }
  if (!INTERACTIVE_ROOT_TUPLES.some(([src, orig]) => p.source === src && p.originator === orig)) {
    return { ok: false, reason: 'non_interactive_originator' };
  }
  return { ok: true };
}

function inspectTailLine(rawLine: string): 'continue' | 'active' | string {
  const trimmed = rawLine.trim();
  if (!trimmed) return 'continue';
  let rec: unknown;
  try {
    rec = JSON.parse(trimmed);
  } catch {
    return 'malformed_tail_record';
  }
  if (!isObject(rec) || typeof rec.type !== 'string') return 'malformed_tail_record';
  if (rec.type === 'event_msg' && isObject(rec.payload)) {
    if (rec.payload.type === 'task_started') return 'newer_unmatched_task_started';
    if (rec.payload.type === 'thread_settings_applied' && isObject(rec.payload.thread_settings)) {
      const ts = rec.payload.thread_settings;
      if (isObject(ts.collaboration_mode)) {
        if (ts.collaboration_mode.mode === 'plan') return 'plan_mode';
        if (isObject(ts.collaboration_mode.settings)) {
          if (ts.collaboration_mode.settings.model !== undefined && ts.collaboration_mode.settings.model !== TARGET_PERSISTENT_MODEL) return 'model_mismatch';
          if (ts.collaboration_mode.settings.reasoning_effort !== undefined && ts.collaboration_mode.settings.reasoning_effort !== 'persistent') return 'effort_not_persistent';
        }
      }
      if (ts.model !== undefined && ts.model !== TARGET_PERSISTENT_MODEL) return 'model_mismatch';
      if (ts.reasoning_effort !== undefined && ts.reasoning_effort !== 'persistent') return 'effort_not_persistent';
    }
    return 'continue';
  }
  if (rec.type !== 'turn_context') return 'continue';
  if (!isObject(rec.payload)) return 'malformed_turn_context';
  const p = rec.payload;
  if (typeof p.turn_id !== 'string' || !p.turn_id || typeof p.root_turn_id !== 'string' || p.turn_id !== p.root_turn_id) {
    return 'non_root_turn';
  }
  if (p.collaboration_mode !== undefined && p.collaboration_mode !== null) {
    if (!isObject(p.collaboration_mode)) return 'malformed_turn_context';
    if (p.collaboration_mode.mode === 'plan') return 'plan_mode';
    if (p.collaboration_mode.settings !== undefined && p.collaboration_mode.settings !== null) {
      if (!isObject(p.collaboration_mode.settings)) return 'malformed_turn_context';
      if (p.collaboration_mode.settings.model !== undefined && p.collaboration_mode.settings.model !== p.model) return 'contradictory_turn_context';
      if (p.collaboration_mode.settings.reasoning_effort !== undefined && p.collaboration_mode.settings.reasoning_effort !== p.effort) return 'contradictory_turn_context';
    }
  }
  if (p.model !== TARGET_PERSISTENT_MODEL) return 'model_mismatch';
  if (p.effort !== 'persistent') return 'effort_not_persistent';
  return 'active';
}

function scanTailTurnContext(fd: number): { ok: true } | { ok: false; reason: string } {
  const fileSize = fs.fstatSync(fd).size;
  let pos = fileSize;
  let scanned = 0;
  let trailing = Buffer.alloc(0);

  while (pos > 0 && scanned < MAX_TAIL_SCAN_BYTES) {
    const readLen = Math.min(TAIL_CHUNK_BYTES, pos, MAX_TAIL_SCAN_BYTES - scanned);
    pos -= readLen;
    const chunk = Buffer.allocUnsafe(readLen);
    const n = readExact(fd, chunk, pos);
    const actual = n === readLen ? chunk : chunk.subarray(0, n);
    scanned += n;

    const combined = trailing.length > 0 ? Buffer.concat([actual, trailing]) : actual;
    let processStart = 0;
    if (pos > 0) {
      const firstNl = combined.indexOf(0x0a);
      if (firstNl < 0) {
        trailing = Buffer.from(combined);
        continue;
      }
      trailing = Buffer.from(combined.subarray(0, firstNl));
      processStart = firstNl + 1;
    } else {
      trailing = Buffer.alloc(0);
    }

    let lineEnd = combined.length;
    for (let i = combined.length - 1; i >= processStart; i--) {
      if (combined[i] === 0x0a) {
        const res = inspectTailLine(combined.subarray(i + 1, lineEnd).toString('utf8'));
        if (res === 'active') return { ok: true };
        if (res !== 'continue') return { ok: false, reason: res };
        lineEnd = i;
      }
    }
    const firstSeg = inspectTailLine(combined.subarray(processStart, lineEnd).toString('utf8'));
    if (firstSeg === 'active') return { ok: true };
    if (firstSeg !== 'continue') return { ok: false, reason: firstSeg };
  }
  return { ok: false, reason: 'turn_context_not_found' };
}

function acquireClaimAndPrune(stateRoot: string, threadId: string, className: PersistentGuardClass, nowMs: number): 'acquired' | 'already_claimed' | 'error' {
  const dir = path.join(stateRoot, 'codex-persistent');
  const fileName = `guard-${threadId}-${className}`;
  const claimPath = path.join(dir, fileName);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(claimPath, `${new Date(nowMs).toISOString()}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'already_claimed';
    return 'error';
  }
  try {
    const cutoff = nowMs - STALE_CLAIM_MS;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === fileName || !ent.name.startsWith('guard-')) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.lstatSync(full);
        if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(full);
      } catch {
        // Best-effort pruning; ignore per-file errors.
      }
    }
  } catch {
    // Best-effort pruning; ignore directory scan errors.
  }
  return 'acquired';
}

export function checkCodexPersistentGuard(opts: PersistentCheckOptions = {}): PersistentCheckResult {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const nowMs = opts.nowMs ?? Date.now();
  const className = opts.className ?? classifyPersistentGuardSkill(opts.skill);

  const threadId = env.CODEX_THREAD_ID;
  if (!isValidThreadId(threadId)) return { status: 'vetoed', reason: 'invalid_thread_id', className };
  for (const key of VETO_ENV_VARS) {
    if (env[key]) return { status: 'vetoed', reason: `env_veto:${key}`, className };
  }
  if (env.GSTACK_CAPY === '1') return { status: 'vetoed', reason: 'capy_session', className };
  if (env.GSTACK_PLAN_MODE === 'active') return { status: 'vetoed', reason: 'plan_mode_env', className };
  if (env.GSTACK_SESSION_KIND && env.GSTACK_SESSION_KIND !== 'interactive') {
    return { status: 'vetoed', reason: 'non_interactive_session', className };
  }
  if (normalizePersistentGuardConfig(readConfigKey('persistent_guard', env, platform)) !== 'on') {
    return { status: 'vetoed', reason: 'config_off', className };
  }

  const codexHome = resolveCodexHome(env, platform);
  if (!path.isAbsolute(codexHome)) return { status: 'vetoed', reason: 'codex_home_relative', className };
  try {
    const custom = detectCustomProvider('openai', { env, platform, codexSystemConfig: opts.codexSystemConfig });
    if (custom.custom) return { status: 'vetoed', reason: 'custom_provider', className };
  } catch {
    return { status: 'vetoed', reason: 'provider_unresolved', className };
  }

  const located = locateUniqueRollout(codexHome, threadId, nowMs);
  if (!located.ok) return { status: 'inactive', reason: located.reason, className };

  let fd: number | null = null;
  try {
    fd = fs.openSync(located.filePath, 'r');
    const head = readFirstLine(fd);
    if (!head.ok) return { status: 'inactive', reason: head.reason, className };
    const meta = verifySessionMeta(head.line, threadId);
    if (!meta.ok) return { status: 'inactive', reason: meta.reason, className };
    const tail = scanTailTurnContext(fd);
    if (!tail.ok) return { status: 'inactive', reason: tail.reason, className };
  } catch {
    return { status: 'error', reason: 'rollout_io_error', className };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  if (opts.claim === false) return { status: 'acquired', reason: 'active', className };
  const claim = acquireClaimAndPrune(resolveStateRoot(env, platform), threadId, className, nowMs);
  return { status: claim, reason: claim, className };
}
