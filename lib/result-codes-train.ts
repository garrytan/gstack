/**
 * Merge-train result codes, structured error envelopes, and closed zero-echo
 * redaction backed by lib/redact-engine.ts.
 *
 * Zero denylist parsing and zero arbitrary identifier or path echoing: every
 * output field is drawn from a finite closed allowlist, numeric/hex grammar,
 * or fixed relative trace path, or withheld fail-closed.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RESULT_CODES } from './result-codes';
import { redactFindingSpans } from './redact-engine';
import { resolveStateRoot } from './state-root';

export type TrainExitCode = 1 | 2 | 3;
export type TrainSideEffects = 'none' | 'lock_retained' | 'frozen' | 'state_root_only';
export type TrainRecovery =
  | 'fix_input' | 'retry_after_sync' | 'retry_after_lock'
  | 'reconcile_required' | 'repair_required' | 'fallback_serial' | 'ask_human';

export interface TrainResultCodeEntry {
  readonly anchor: string; readonly doc: 'docs/merge-train.md'; readonly exit_code: TrainExitCode;
  readonly side_effects: TrainSideEffects; readonly recovery: TrainRecovery; readonly max_retries: number;
  readonly summary: string; readonly fix: string;
}

const mk = (
  anchor: string, exit_code: TrainExitCode, side_effects: TrainSideEffects,
  recovery: TrainRecovery, max_retries: number, summary: string, fix: string,
): TrainResultCodeEntry => ({ anchor, doc: 'docs/merge-train.md', exit_code, side_effects, recovery, max_retries, summary, fix });

export const TRAIN_RESULT_CODES = {
  TRAIN_BINDING_MISMATCH: mk('train-binding-mismatch', 1, 'none', 'retry_after_sync', 1,
    'one or more fields of the 6-tuple cryptographic binding proof no longer match live repository state',
    'refresh base and candidate state, or land serially via gstack-ship-queue land --pr <n> --pin <live_head_sha>'),
  TRAIN_REQUIRED_CHECK_MISSING: mk('train-required-check-missing', 1, 'none', 'retry_after_sync', 1,
    'required Tier-A ruleset checks, Tier-B full-CI checks, or workflow runs are missing, red, or from the wrong integration',
    'wait for every required Tier-A and Tier-B check on the exact PR head to finish green and rerun'),
  TRAIN_SPEC_OUTCOME_UNKNOWN: mk('train-spec-outcome-unknown', 1, 'none', 'retry_after_sync', 0,
    'speculative validation outcome is unknown and cannot be promoted to pass',
    'fall back to serial landing via gstack-ship-queue land --pr <n> --pin <live_head_sha>'),
  TRAIN_RELEASE_BARRIER_ACTIVE: mk('train-release-barrier-active', 1, 'none', 'retry_after_sync', 1,
    'an eligible release PR holds the immutable serial release barrier',
    'wait for the release PR to land and clear its barrier, then rebuild downstream slots on the release commit'),
  TRAIN_WRITER_LOCK_HELD: mk('train-writer-lock-held', 3, 'none', 'retry_after_lock', 1,
    'the single-writer land lock is already held or carries an unreconciled pending operation',
    'inspect the active lock owner or run gstack-merge-train reconcile before retrying'),
  TRAIN_MERGE_OUTCOME_UNKNOWN: mk('train-merge-outcome-unknown', 3, 'lock_retained', 'reconcile_required', 0,
    'a merge API call timed out or returned an ambiguous status; the lock was retained without expiry',
    'run gstack-merge-train reconcile with live PR and base-branch readback to settle or release the lock'),
  TRAIN_LANDED_TREE_MISMATCH: mk('train-landed-tree-mismatch', 1, 'frozen', 'repair_required', 0,
    'post-merge base tree SHA disagreed with the verified expected landed tree; standard freeze engaged',
    'land a verified repair PR, confirm post-merge tree parity, then run gstack-merge-train reconcile --clear-freeze --repair-sha <sha>'),
  TRAIN_IDENTITY_UNCERTAIN: mk('train-identity-uncertain', 3, 'none', 'fallback_serial', 1,
    'check-run pagination, ruleset identity, or writer authority could not be proved completely',
    'fall back to serial landing until full paginated API responses and repository identity recover'),
  TRAIN_COMPUTE_CAP_EXCEEDED: mk('train-compute-cap-exceeded', 1, 'none', 'fallback_serial', 0,
    'rolling speculative wasted compute exceeded the 25% cap across sustained speculative slots',
    'drain serially at depth 1 until rolling waste drops below 25% and underlying CI flakes are resolved'),
  TRAIN_ADMISSION_REFUSED: mk('train-admission-refused', 1, 'none', 'fix_input', 0,
    'candidate PR failed pre-admission safety checks (fork, draft, control-plane file, -merge overlap, or eviction ban)',
    'resolve the reported admission reason or route the PR through serial landing'),
  TRAIN_DUPLICATE_WRITER_DETECTED: mk('train-duplicate-writer-detected', 1, 'frozen', 'ask_human', 0,
    'an unauthorized writer attempted a merge transition while another sole protected writer is configured',
    'stop the extra writer immediately and reconcile the freeze record under the sole protected writer'),
  TRAIN_LOCK_FROZEN: mk('train-lock-frozen', 3, 'none', 'repair_required', 0,
    'a standard freeze record is active; new speculative work is blocked until repair clears it',
    'complete a verified repair landing and clear the freeze via gstack-merge-train reconcile --clear-freeze --repair-sha <sha>'),
  TRAIN_SHADOW_DEPTH_EXCEEDED: mk('train-shadow-depth-exceeded', 2, 'none', 'fix_input', 0,
    'bounded shadow mode caps speculative depth at 2; requested depth exceeds the shadow limit',
    'rerun with --max-depth 2 (or --max-depth 1); depth 3 is restricted to offline replay'),
  TRAIN_LIVE_MERGE_REFUSED: mk('train-live-merge-refused', 3, 'none', 'ask_human', 0,
    'live merge execution is disabled in this zero-authority shadow build',
    'pass --shadow-only for bounded zero-write observation, or leave live merges on the existing serial writer'),
  TRAIN_POLICY_METHOD_MISMATCH: mk('train-policy-method-mismatch', 1, 'none', 'fix_input', 0,
    'requested merge method disagrees with the history setting committed in .gstack/ship-policy.json on the base branch',
    'align --merge-method with .gstack/ship-policy.json, or pass --reconcile-method-override to record the explicit divergence in shadow mode'),
  TRAIN_CORPUS_INVALID: mk('train-corpus-invalid', 2, 'none', 'fix_input', 0,
    'replay corpus or timeline input is unreadable, malformed JSON/NDJSON, or missing required fields',
    'verify the --corpus and --timeline file paths and JSON structure, then rerun replay'),
  TRAIN_USAGE: mk('train-usage', 2, 'none', 'fix_input', 0,
    'invalid CLI subcommand, unknown flag, or missing required option',
    'run gstack-merge-train --help to inspect valid commands and flags'),
} as const satisfies Record<string, TrainResultCodeEntry>;

export type TrainResultCodeName = keyof typeof TRAIN_RESULT_CODES;
export type TrainEnvelopeCode = TrainResultCodeName | 'REPO_COMMANDS_NOT_ALLOWED';

export interface TrainErrorContext {
  readonly version: string; readonly command: string; readonly max_depth: number;
  readonly merge_method: 'merge' | 'squash'; readonly shadow_only: boolean;
  readonly authority_mode: 'read_only_replay' | 'shadow_zero_merge_authority' | 'serial_fallback';
  readonly env_var_names: readonly string[]; readonly cause: string;
}
export interface TrainErrorEnvelope {
  readonly schema_version: 1; readonly ok: false; readonly code: TrainEnvelopeCode; readonly exit_code: TrainExitCode;
  readonly side_effects: TrainSideEffects; readonly recovery: TrainRecovery; readonly max_retries: number;
  readonly summary: string; readonly fix: string; readonly doc: string;
  readonly context: TrainErrorContext; readonly trace_path?: string;
}

const MAX_RAW_INPUT_CHARS = 16_384;
const MAX_ROOT_CHARS = 4_096;
const MAX_CAUSE_CHARS = 400;
const MAX_COMMAND_CHARS = 160;
const MAX_CALLER_FLAGS = 64;
const MAX_ENV_VAR_NAMES = 128;

const CAUSE_EMPTY = '(no detail)';
const CAUSE_WITHHELD = '(cause withheld: it could not be redacted safely)';
const CMD_EMPTY = '(unknown)';
const CMD_WITHHELD = '(command withheld: it could not be redacted safely)';
const VERSION_WITHHELD = '(version withheld)';
const FIX_WITHHELD = '(fix text withheld: could not be redacted safely)';

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;
const WHITESPACE_ONLY_RE = /^[ \t\r\n]*$/;
const SAFE_VERSION_RE = /^(?:v?(?:[0-2](?:\.\d{1,4}){3}|\d{1,4}(?:\.\d{1,4}){1,2})(?:-(?:alpha|beta|rc|dev|canary|nightly)(?:\.\d{1,4})?)?|dev|unknown)$/;
const WIN32_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/;
const WIN32_BAD_CHARS_RE = /[<>"|?*]/;
const WIN32_RESERVED_SEG_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const ALLOWED_ENV_VAR_NAMES: ReadonlySet<string> = new Set([
  'CI', 'HOME', 'PATH', 'NODE_ENV', 'GITHUB_TOKEN',
  'GSTACK_STATE_ROOT', 'GSTACK_HOME', 'GSTACK_STATE_DIR',
  'GSTACK_MERGE_TRAIN_ENABLED', 'GSTACK_MERGE_TRAIN_SHADOW', 'GSTACK_MERGE_TRAIN_MAX_DEPTH',
  'GSTACK_MERGE_TRAIN_REPO', 'GSTACK_MERGE_TRAIN_BASE', 'GSTACK_MERGE_TRAIN_METHOD',
  'GSTACK_TRAIN_UBI_RUNNER', 'GSTACK_SHIP_QUEUE_NOW', 'GSTACK_SHIP_QUEUE_POLL_MS',
  'GSTACK_SHIP_QUEUE_FAIL_AFTER', 'GSTACK_CAPY', 'GSTACK_CAPY_ROOT', 'GSTACK_CAPY_REPO',
  'GSTACK_EPHEMERAL', 'GSTACK_SESSION_ID', 'GSTACK_MODEL',
  'GSTACK_DEBUG', 'GSTACK_BIN', 'GSTACK_ACTIVE_HOST',
]);
const SAFE_SUBCOMMANDS: ReadonlySet<string> = new Set(['replay', 'status', 'run', 'shadow', 'reconcile']);
const SAFE_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--json', '--shadow-only', '--dry-run', '--verbose', '--quiet',
  '--clear-freeze', '--reconcile-method-override', '--help', '-h',
]);
const SAFE_VALUE_FLAGS: ReadonlyMap<string, RegExp> = new Map([
  ['--max-depth', /^[1-3]$/], ['--depth', /^[1-3]$/], ['--merge-method', /^(?:merge|squash)$/],
  ['--pr', /^[1-9]\d{0,7}$/], ['--pin', /^[0-9a-fA-F]{7,40}$/], ['--repair-sha', /^[0-9a-fA-F]{7,40}$/],
]);
const REDACTED_VALUE_FLAGS: ReadonlySet<string> = new Set(['--base', '--head', '--repo']);

const SAFE_CAUSE_STRINGS: ReadonlySet<string> = new Set([
  ...Object.keys(TRAIN_RESULT_CODES), 'REPO_COMMANDS_NOT_ALLOWED',
  ...Object.values(TRAIN_RESULT_CODES).map((e) => e.summary), RESULT_CODES.REPO_COMMANDS_NOT_ALLOWED.summary,
  'churn', 'ship_policy_unreadable', 'workflow_tree_unreadable', 'fail_closed_corrupt_state',
  'corrupt_shadow_state', 'shadow-state.json root is not an object', 'shadow-state.json corrupt',
  'freeze_active', 'merge_conflict', 'base_branch_moved', 'check_run_failed', 'check_run_missing',
  'pagination_incomplete', 'depth_cap_exceeded', 'live_merge_refused', 'policy_method_mismatch',
  'corpus_invalid', 'invalid_usage', 'binding_mismatch', 'release_barrier_active', 'writer_lock_held',
  'merge_outcome_unknown', 'landed_tree_mismatch', 'identity_uncertain', 'compute_cap_exceeded',
  'admission_refused', 'duplicate_writer_detected', 'spec_outcome_unknown', 'repo_commands_not_allowed',
  'replay requires --corpus', 'timeout', 'rate_limited', 'network_error', 'permission_denied', 'not_found',
]);
const SAFE_CAUSE_TEMPLATES: readonly RegExp[] = [
  /^HTTP [1-5]\d\d$/, /^exit code [0-9]{1,3}$/,
  /^PR #[1-9]\d{0,7} (?:conflict|stale head|missing required checks|not eligible|evicted|draft|closed|merged)$/,
  /^requested max_depth [1-9]\d? exceeds shadow cap [1-3]$/,
  /^replay --max-depth must be 1, 2, or 3 \(got -?\d{1,3}\)$/,
  /^expected tree [0-9a-f]{7,40} disagreed with actual [0-9a-f]{7,40}$/,
  /^(?:base|head) SHA [0-9a-f]{7,40} moved$/, /^active freeze [0-9a-f]{7,40}$/,
  /^unsupported shadow-state schema_version \d{1,3}$/,
];
const SAFE_FIX_STRINGS: ReadonlySet<string> = new Set([
  ...Object.values(TRAIN_RESULT_CODES).map((e) => e.fix), RESULT_CODES.REPO_COMMANDS_NOT_ALLOWED.fix,
]);

const engineOpts = (env?: NodeJS.ProcessEnv): { processEnv: NodeJS.ProcessEnv } | undefined => (env ? { processEnv: env } : undefined);
const isEngineClean = (text: string, opts?: { processEnv: NodeJS.ProcessEnv }): boolean =>
  text.length <= MAX_RAW_INPUT_CHARS && redactFindingSpans(text, opts) === text;
const isSafeFlagValue = (flag: string, value: string, opts?: { processEnv: NodeJS.ProcessEnv }): boolean => {
  const re = SAFE_VALUE_FLAGS.get(flag);
  return !!re && value.length <= MAX_COMMAND_CHARS && re.test(value) && isEngineClean(value, opts);
};
const resolveEnvelopeCode = (code: TrainEnvelopeCode): TrainEnvelopeCode =>
  typeof code === 'string' && (code === 'REPO_COMMANDS_NOT_ALLOWED' || Object.prototype.hasOwnProperty.call(TRAIN_RESULT_CODES, code))
    ? code : 'TRAIN_USAGE';

function redactTrainVersion(version: string, env?: NodeJS.ProcessEnv): string {
  if (typeof version !== 'string' || version.length > 64) return VERSION_WITHHELD;
  if (WHITESPACE_ONLY_RE.test(version)) return CMD_EMPTY;
  if (!/^[ \t\r\n]*[\x21-\x7e]+[ \t\r\n]*$/.test(version)) return VERSION_WITHHELD;
  const trimmed = version.trim();
  if (!SAFE_VERSION_RE.test(trimmed)) return VERSION_WITHHELD;
  const opts = engineOpts(env);
  const probe = `gstack ${trimmed.startsWith('v') ? trimmed.slice(1) : trimmed}`;
  const emit = `version=${trimmed}`;
  return redactFindingSpans(probe, opts) === probe && redactFindingSpans(emit, opts) === emit ? trimmed : VERSION_WITHHELD;
}

/** Fail-closed cause redaction: runs lib/redact-engine.ts first, then checks the closed positive allowlist. */
export function redactTrainCause(message: string, env?: NodeJS.ProcessEnv): string {
  if (typeof message !== 'string' || message.length > MAX_RAW_INPUT_CHARS) return CAUSE_WITHHELD;
  if (WHITESPACE_ONLY_RE.test(message)) return CAUSE_EMPTY;
  const opts = engineOpts(env);
  if (!isEngineClean(message, opts) || !PRINTABLE_ASCII_RE.test(message)) return CAUSE_WITHHELD;
  const trimmed = message.trim();
  if (trimmed.length > MAX_CAUSE_CHARS) return CAUSE_WITHHELD;
  return SAFE_CAUSE_STRINGS.has(trimmed) || SAFE_CAUSE_TEMPLATES.some((re) => re.test(trimmed)) ? trimmed : CAUSE_WITHHELD;
}

/** Fail-closed command redaction: allows only closed subcommands, boolean flags, and numeric/enum/hex flags. */
export function redactTrainCommand(command: string, env?: NodeJS.ProcessEnv): string {
  if (typeof command !== 'string' || command.length > MAX_RAW_INPUT_CHARS) return CMD_WITHHELD;
  if (WHITESPACE_ONLY_RE.test(command)) return CMD_EMPTY;
  const opts = engineOpts(env);
  if (!isEngineClean(command, opts) || !PRINTABLE_ASCII_RE.test(command)) return CMD_WITHHELD;
  const tokens = command.trim().split(/ +/);
  if (tokens.length > MAX_CALLER_FLAGS + 2) return CMD_WITHHELD;
  if (tokens.length === 1) return tokens[0] === 'gstack-merge-train' || SAFE_SUBCOMMANDS.has(tokens[0]) ? tokens[0] : CMD_WITHHELD;
  if (tokens[0] !== 'gstack-merge-train') return CMD_WITHHELD;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if ((i === 1 && SAFE_SUBCOMMANDS.has(tok)) || SAFE_BOOL_FLAGS.has(tok) || tok === '--allow-repo-commands') continue;
    const eq = tok.indexOf('=');
    if (eq > 0) { if (!isSafeFlagValue(tok.slice(0, eq), tok.slice(eq + 1), opts)) return CMD_WITHHELD; continue; }
    if (SAFE_VALUE_FLAGS.has(tok) && i + 1 < tokens.length && isSafeFlagValue(tok, tokens[i + 1], opts)) { i += 1; continue; }
    return CMD_WITHHELD;
  }
  const normalized = tokens.join(' ');
  return normalized.length <= MAX_COMMAND_CHARS && isEngineClean(normalized, opts) ? normalized : CMD_WITHHELD;
}

function redactFixOverride(fix: string, env?: NodeJS.ProcessEnv): string | undefined {
  if (typeof fix !== 'string' || fix.length > MAX_RAW_INPUT_CHARS) return FIX_WITHHELD;
  if (WHITESPACE_ONLY_RE.test(fix)) return undefined;
  const opts = engineOpts(env);
  if (!isEngineClean(fix, opts) || !PRINTABLE_ASCII_RE.test(fix)) return FIX_WITHHELD;
  const trimmed = fix.trim();
  if (trimmed.length > MAX_CAUSE_CHARS) return FIX_WITHHELD;
  if (SAFE_FIX_STRINGS.has(trimmed)) return trimmed;
  if (trimmed.startsWith('rerun with ')) {
    const cmd = redactTrainCommand(trimmed.slice('rerun with '.length), env);
    if (cmd !== CMD_EMPTY && cmd !== CMD_WITHHELD) {
      const out = `rerun with ${cmd}`;
      if (out.length <= MAX_CAUSE_CHARS && isEngineClean(out, opts)) return out;
    }
  }
  return FIX_WITHHELD;
}

/** Formats REPO_COMMANDS_NOT_ALLOWED fix: echoes only closed flags and always redacts --base/--head/--repo values. */
export function formatRepoCommandsFix(callerFlags: readonly string[], env?: NodeJS.ProcessEnv): string {
  const bareFallback = 'rerun with --allow-repo-commands to opt in to repository commands';
  if (!Array.isArray(callerFlags) || callerFlags.length === 0 || callerFlags.length > MAX_CALLER_FLAGS) return bareFallback;
  const opts = engineOpts(env);
  const sanitized: string[] = [];
  const pushRedacted = (): void => { if (sanitized[sanitized.length - 1] !== '<REDACTED-ARG>') sanitized.push('<REDACTED-ARG>'); };
  let consumeUnknownValue = false, afterEndOfOptions = false, firstKept = true;
  for (let i = 0; i < callerFlags.length; i++) {
    const arg = callerFlags[i];
    if (afterEndOfOptions) { pushRedacted(); continue; }
    if (typeof arg !== 'string' || arg.length > MAX_COMMAND_CHARS) { consumeUnknownValue = false; pushRedacted(); firstKept = false; continue; }
    if (arg === '--') { afterEndOfOptions = true; consumeUnknownValue = false; pushRedacted(); firstKept = false; continue; }
    if (arg === '--allow-repo-commands') { consumeUnknownValue = false; continue; }
    if (consumeUnknownValue) {
      consumeUnknownValue = arg.startsWith('-') && !arg.includes('=') && !SAFE_BOOL_FLAGS.has(arg) && !SAFE_VALUE_FLAGS.has(arg) && !REDACTED_VALUE_FLAGS.has(arg);
      pushRedacted(); firstKept = false; continue;
    }
    if ((firstKept && SAFE_SUBCOMMANDS.has(arg)) || SAFE_BOOL_FLAGS.has(arg)) { sanitized.push(arg); firstKept = false; continue; }
    firstKept = false;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      const flag = arg.slice(0, eq), val = arg.slice(eq + 1);
      if (REDACTED_VALUE_FLAGS.has(flag)) { sanitized.push(`${flag}=<REDACTED-ARG>`); continue; }
      if (SAFE_VALUE_FLAGS.has(flag)) { sanitized.push(isSafeFlagValue(flag, val, opts) ? `${flag}=${val}` : `${flag}=<REDACTED-ARG>`); continue; }
    }
    if (eq === -1 && (SAFE_VALUE_FLAGS.has(arg) || REDACTED_VALUE_FLAGS.has(arg))) {
      if (i + 1 < callerFlags.length) {
        const next = callerFlags[i + 1];
        if (next === '--allow-repo-commands' || next === '--') { sanitized.push(arg, '<REDACTED-ARG>'); continue; }
        const keep = SAFE_VALUE_FLAGS.has(arg) && typeof next === 'string' && isSafeFlagValue(arg, next, opts);
        sanitized.push(arg, keep ? next : '<REDACTED-ARG>'); i += 1;
      } else pushRedacted();
      continue;
    }
    pushRedacted();
    if (arg.startsWith('-') && eq === -1) consumeUnknownValue = true;
  }
  if (sanitized.length === 0) return bareFallback;
  const candidate = `rerun with ${sanitized.join(' ')} --allow-repo-commands to opt in to repository commands`;
  return candidate.length <= MAX_CAUSE_CHARS && isEngineClean(candidate, opts) ? candidate : bareFallback;
}

/** Validates and normalizes a local absolute state root, rejecting UNC, device, drive-relative, and traversal paths. */
export function normalizeStateRoot(rawRoot: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (
    typeof rawRoot !== 'string' || rawRoot.length === 0 || rawRoot.length > MAX_ROOT_CHARS
    || rawRoot.trim() !== rawRoot || !PRINTABLE_ASCII_RE.test(rawRoot)
    || rawRoot.startsWith('\\\\') || rawRoot.startsWith('//') || rawRoot.startsWith('\\')
  ) return undefined;
  if (platform === 'win32') {
    if (!WIN32_DRIVE_ROOT_RE.test(rawRoot)) return undefined;
    const rest = rawRoot.slice(2);
    if (rest.includes(':') || WIN32_BAD_CHARS_RE.test(rest)) return undefined;
    const tail = rawRoot.slice(3).replace(/[\\/]+$/, '');
    const segs = tail ? tail.split(/[\\/]/) : [];
    if (segs.length === 0 || segs.some((s) => s === '' || s === '.' || s === '..' || /[ .]$/.test(s) || WIN32_RESERVED_SEG_RE.test(s))) return undefined;
    return `${rawRoot.slice(0, 2)}\\${segs.join('\\')}`;
  }
  if (!rawRoot.startsWith('/') || rawRoot.includes('\\')) return undefined;
  const trimmed = rawRoot.replace(/\/+$/, '');
  const segs = trimmed ? trimmed.slice(1).split('/') : [];
  if (segs.length === 0 || segs.some((s) => s === '' || s === '.' || s === '..')) return undefined;
  return trimmed;
}

function hasNoSymlinkAncestor(target: string, platform: NodeJS.Platform, requireAllExist: boolean): boolean {
  const sep = platform === 'win32' ? '\\' : '/';
  let cur = platform === 'win32' ? target.slice(0, 3) : '/';
  const rest = platform === 'win32' ? target.slice(3) : target.slice(1);
  const segs = rest ? rest.split(sep) : [];
  const check = (p: string): 'ok' | 'missing' | 'bad' => {
    try { const st = fs.lstatSync(p); return st.isSymbolicLink() || !st.isDirectory() ? 'bad' : 'ok'; }
    catch (err) { return !requireAllExist && (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'bad'; }
  };
  if (check(cur) !== 'ok') return false;
  for (const seg of segs) {
    cur = cur.endsWith(sep) ? `${cur}${seg}` : `${cur}${sep}${seg}`;
    const state = check(cur);
    if (state === 'bad') return false;
    if (state === 'missing') return true;
  }
  return true;
}

/** Writes a redacted 0600 trace under resolveStateRoot() and returns only the fixed relative trace path. */
export function writeRedactedTrace(
  command: string, code: TrainEnvelopeCode, detail: string,
  env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): string | undefined {
  try {
    const safeCode = resolveEnvelopeCode(code);
    const root = normalizeStateRoot(resolveStateRoot(env, platform), platform);
    if (!root || platform !== process.platform || !path.isAbsolute(root)) return undefined;
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const parentDir = pathApi.join(root, 'merge-train');
    const dir = pathApi.join(parentDir, 'traces');
    if (!hasNoSymlinkAncestor(dir, platform, false)) return undefined;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!hasNoSymlinkAncestor(dir, platform, true)) return undefined;
    const realRoot = fs.realpathSync(root);
    const realDir = fs.realpathSync(dir);
    const expectedDir = pathApi.join(realRoot, 'merge-train', 'traces');
    const sameDir = platform === 'win32' ? realDir.toLowerCase() === expectedDir.toLowerCase() : realDir === expectedDir && realRoot === root;
    if (!sameDir) return undefined;
    if (platform !== 'win32') { fs.chmodSync(parentDir, 0o700); fs.chmodSync(dir, 0o700); }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${stamp}-p${process.pid}-r${crypto.randomBytes(6).toString('hex')}-${safeCode.toLowerCase()}.log`;
    const body = `command=${redactTrainCommand(command, env)}\ncode=${safeCode}\ncause=${redactTrainCause(detail, env)}\n`;
    const openFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(pathApi.join(dir, name), openFlags, 0o600);
    try {
      if (platform !== 'win32') fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, body, 'utf8');
    } finally { fs.closeSync(fd); }
    return `merge-train/traces/${name}`;
  } catch { return undefined; }
}

/** Builds a structured, fail-closed redacted error envelope for stderr and --json channels. */
export function buildTrainErrorEnvelope(params: {
  readonly code: TrainEnvelopeCode;
  readonly context: Omit<TrainErrorContext, 'cause'> & { readonly cause: string };
  readonly fixOverride?: string; readonly callerFlags?: readonly string[];
  readonly writeTrace?: boolean; readonly env?: NodeJS.ProcessEnv;
}): TrainErrorEnvelope {
  const safeCode = resolveEnvelopeCode(params.code);
  const opts = engineOpts(params.env);
  const safeEnvNames = (Array.isArray(params.context.env_var_names) ? params.context.env_var_names : [])
    .slice(0, MAX_ENV_VAR_NAMES)
    .map((n) => (typeof n === 'string' && ALLOWED_ENV_VAR_NAMES.has(n) && isEngineClean(n, opts) ? n : '<REDACTED-ENV-NAME>'));
  const safeContext: TrainErrorContext = {
    version: redactTrainVersion(params.context.version, params.env),
    command: redactTrainCommand(params.context.command, params.env),
    max_depth: Number.isInteger(params.context.max_depth) && params.context.max_depth >= 0 && params.context.max_depth <= 100
      ? params.context.max_depth : 0,
    merge_method: params.context.merge_method === 'merge' ? 'merge' : 'squash',
    shadow_only: params.context.shadow_only === true,
    authority_mode: params.context.authority_mode === 'read_only_replay' || params.context.authority_mode === 'serial_fallback'
      ? params.context.authority_mode : 'shadow_zero_merge_authority',
    env_var_names: safeEnvNames,
    cause: redactTrainCause(params.context.cause, params.env),
  };
  const safeFixOverride = params.fixOverride !== undefined ? redactFixOverride(params.fixOverride, params.env) : undefined;
  const tracePath = params.writeTrace === true ? writeRedactedTrace(params.context.command, safeCode, params.context.cause, params.env) : undefined;
  const base = safeCode === 'REPO_COMMANDS_NOT_ALLOWED'
    ? { ...RESULT_CODES.REPO_COMMANDS_NOT_ALLOWED, exit_code: 3 as const, side_effects: 'none' as const, recovery: 'ask_human' as const, max_retries: 0 }
    : TRAIN_RESULT_CODES[safeCode];
  const fix = safeFixOverride ?? (safeCode === 'REPO_COMMANDS_NOT_ALLOWED' ? formatRepoCommandsFix(params.callerFlags ?? [], params.env) : base.fix);
  return {
    schema_version: 1, ok: false, code: safeCode, exit_code: base.exit_code, side_effects: base.side_effects,
    recovery: base.recovery, max_retries: base.max_retries, summary: base.summary, fix,
    doc: `${base.doc}#${base.anchor}`, context: safeContext, ...(tracePath ? { trace_path: tracePath } : {}),
  };
}

/** Formats one deterministic stderr line from a TrainErrorEnvelope. */
export function formatTrainErrorStderr(env: TrainErrorEnvelope): string {
  const vars = env.context.env_var_names.length > 0 ? env.context.env_var_names.join(',') : 'none';
  const parts = [
    `${env.code} (${env.context.command})`, `version=${env.context.version}`, `depth=${env.context.max_depth}`,
    `method=${env.context.merge_method}`, `shadow=${env.context.shadow_only}`, `env=[${vars}]`,
    `side_effects=${env.side_effects}`, `recovery=${env.recovery}`, `cause=${env.context.cause}`,
    `fix: ${env.fix}`, env.doc,
  ];
  if (env.trace_path) parts.push(`trace=${env.trace_path}`);
  return parts.join(' · ');
}
