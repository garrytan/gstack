/**
 * Result codes, structured error envelopes, strict safe-flag allowlisting,
 * and fail-closed secret redaction backed by lib/redact-engine.ts.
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
const MAX_CAUSE_CHARS = 400;
const MAX_COMMAND_CHARS = 160;
const MAX_CALLER_FLAGS = 64;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SECRET_CONTEXT_RE = /(?:token|secret|pass(?:word|wd)?|pwd|key|auth(?:orization)?|cookie|bearer|basic|digest|oauth|credential|session|header|hmac|hawk|ntlm|negotiate|scram|\bpat\b|[-_]pat\b)/i;
const SHORT_HEADER_FLAG_RE = /(?:^|[^A-Za-z0-9_-])-H/;
const COLON_SECRET_RE = /(?:^|[^A-Za-z0-9_-])(proxy-authorization|authorization|cookie|set-cookie|x-api-key|x-auth-token|x-access-token|x-secret|api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|private[-_]?key|password|passwd|secret|token)[ \t]*:/gi;
const SIMPLE_AUTH_BEARER_RE = /^([ \t]+Bearer[ \t]+)([^\s,;]+)[ \t]*$/i;
const SECRET_FLAG_SUFFIX_RE = /(?:token|secret|password|passwd|api[-_]?key|apikey|authorization|auth|cookie|bearer|pat|credential|key)$/;
const SECRET_FLAG_SEGS = new Set(['token', 'secret', 'password', 'passwd', 'apikey', 'auth', 'authorization', 'cookie', 'bearer', 'pat', 'credential', 'credentials', 'key']);
const UPPER_ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const UPPER_ENV_WORD_RE = /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|PAT|CREDENTIAL|COOKIE)/;
const LOWER_ENV_SECRET_RE = /(?:^|[_-])(?:token|secret|password|passwd|api_?key|auth_?key|auth_?token|access_?token|refresh_?token|private_?key|access_?key|client_?secret|cookie|pat|credential)$/i;
const AUTH_SCHEMES = new Set(['bearer', 'basic', 'token', 'digest', 'oauth', 'aws4-hmac-sha256', 'negotiate', 'ntlm', 'apikey', 'api-key', 'hmac', 'hawk', 'mac', 'pop', 'hoba', 'mutual', 'scram-sha-256']);
const SAFE_SUBCOMMANDS = new Set(['replay', 'status', 'run', 'shadow', 'reconcile']);
const SAFE_BOOL_FLAGS = new Set(['--json', '--shadow-only', '--dry-run', '--verbose', '--quiet', '--clear-freeze', '--reconcile-method-override', '--help', '-h']);
const SAFE_VALUE_FLAGS: Readonly<Record<string, RegExp>> = {
  '--max-depth': /^[1-3]$/, '--depth': /^[1-3]$/, '--merge-method': /^(?:merge|squash)$/, '--pr': /^[1-9]\d{0,7}$/,
  '--repo': /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/, '--base': /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/,
  '--head': /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/, '--pin': /^[0-9a-fA-F]{7,40}$/, '--repair-sha': /^[0-9a-fA-F]{7,40}$/,
};

const isAsciiLetter = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSchemeChar = (c: number): boolean => isAsciiLetter(c) || (c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46;
const isWordChar = (c: number): boolean => isAsciiLetter(c) || (c >= 48 && c <= 57) || c === 95;
const isFlagChar = (c: number): boolean => isWordChar(c) || c === 45;
const isSecretEnvName = (n: string): boolean => (UPPER_ENV_NAME_RE.test(n) && UPPER_ENV_WORD_RE.test(n)) || LOWER_ENV_SECRET_RE.test(n);
const isAmbiguousVal = (v: string, more: boolean): boolean => AUTH_SCHEMES.has(v.toLowerCase()) || v.endsWith(':') || (more && (v.endsWith(',') || v.endsWith(';')));

function classifyCliFlag(flagName: string): 'header' | 'secret' | 'none' {
  if (flagName.length < 2 || flagName[0] !== '-' || flagName === '-h' || flagName === '--help') return 'none';
  const low = flagName.replace(/^-+/, '').toLowerCase();
  if (!low || low === 'author' || !/^[a-z0-9_-]+$/.test(low)) return 'none';
  if (flagName.startsWith('--') && low.includes('header')) return 'header';
  return SECRET_FLAG_SUFFIX_RE.test(low) || low.split(/[-_]+/).some((s) => SECRET_FLAG_SEGS.has(s)) ? 'secret' : 'none';
}

/** Fail-closed O(n) pre-gate withholding control/ANSI/ESC/C1, non-ASCII confusables, backslashes, unclosed quotes, and quoted/structured secrets. */
function hasUnsafeRawInput(text: string): boolean {
  if (text.length > MAX_RAW_INPUT_CHARS) return true;
  let inD = false, inS = false, inB = false, hasStruct = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0d) { if (i + 1 >= text.length || text.charCodeAt(i + 1) !== 0x0a) return true; continue; }
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a) || c > 0x7e || c === 0x5c) return true;
    if (c === 0x7b || c === 0x7d || c === 0x5b || c === 0x5d) { hasStruct = true; continue; }
    if (c === 0x22) { hasStruct = true; if (!inS && !inB) inD = !inD; continue; }
    if (c === 0x60) { hasStruct = true; if (!inD && !inS) inB = !inB; continue; }
    if (c === 0x27 && !(!inS && !inD && !inB && i > 0 && i + 1 < text.length && isAsciiLetter(text.charCodeAt(i - 1)) && isAsciiLetter(text.charCodeAt(i + 1)))) {
      hasStruct = true; if (!inD && !inB) inS = !inS;
    }
  }
  return inD || inS || inB || (hasStruct && (SECRET_CONTEXT_RE.test(text) || SHORT_HEADER_FLAG_RE.test(text) || text.includes('://')));
}

/** Strict O(n) URL userinfo credential scrubber (RED02 + multi-@ passwords, zero backtracking). */
function scrubUrlCredentials(input: string): string {
  let pos = 0, lastEmit = 0, out = '';
  while (pos < input.length) {
    const sep = input.indexOf('://', pos);
    if (sep === -1) break;
    let s = sep;
    const minS = Math.max(0, sep - 32);
    while (s > minS && isSchemeChar(input.charCodeAt(s - 1))) s -= 1;
    while (s < sep && !isAsciiLetter(input.charCodeAt(s))) s += 1;
    let end = sep + 3, lastAt = -1, angles = 0;
    while (end < input.length && !'/?# \t\n'.includes(input[end])) {
      if (input[end] === '<') angles += 1;
      else if (input[end] === '>') { if (angles > 0) angles -= 1; else break; }
      else if (input[end] === '@') lastAt = end;
      end += 1;
    }
    if (s < sep && lastAt > sep + 3) { out += input.slice(lastEmit, sep + 3) + '<REDACTED-CRED>'; lastEmit = lastAt; }
    pos = Math.max(end, sep + 3);
  }
  return lastEmit === 0 ? input : out + input.slice(lastEmit);
}

/** Linear O(n) single-line scrubber for RED01/RED03/RED04; returns null (withhold) on ambiguous/complex secret constructs. */
function scrubCleanLine(rawLine: string, hasNextLine: boolean, nextIndented: boolean): string | null {
  if (SHORT_HEADER_FLAG_RE.test(rawLine)) return null;
  let line = rawLine;
  COLON_SECRET_RE.lastIndex = 0;
  const firstHdr = COLON_SECRET_RE.exec(line);
  if (firstHdr) {
    const colonEnd = COLON_SECRET_RE.lastIndex;
    const afterColon = line.slice(colonEnd);
    const bearerMatch = firstHdr[1].toLowerCase() === 'authorization' && !nextIndented && COLON_SECRET_RE.exec(line) === null
      ? SIMPLE_AUTH_BEARER_RE.exec(afterColon) : null;
    if (!bearerMatch) return null;
    line = `${line.slice(0, colonEnd)}${bearerMatch[1]}<REDACTED-TOKEN>`;
  }
  const parts = line.match(/\S+|\s+/g);
  if (!parts) return line;
  const toks: number[] = [];
  for (let i = 0; i < parts.length; i++) if (parts[i][0] !== ' ' && parts[i][0] !== '\t') toks.push(i);
  for (let ti = 0; ti < toks.length; ti++) {
    const idx = toks[ti], tok = parts[idx], more = ti + 1 < toks.length;
    if (tok === '=' && SECRET_CONTEXT_RE.test(line)) return null;
    let wStart = tok.length;
    while (wStart > 0 && isAsciiLetter(tok.charCodeAt(wStart - 1))) wStart -= 1;
    const tailWord = tok.slice(wStart);
    if ((wStart === 0 || !isWordChar(tok.charCodeAt(wStart - 1))) && (tailWord.toLowerCase() === 'bearer' || tailWord === 'Basic')) {
      if (nextIndented || ti + 2 !== toks.length) return null;
      const val = parts[toks[ti + 1]];
      if (val.endsWith(',') || val.endsWith(';')) return null;
      parts[toks[ti + 1]] = '<REDACTED-TOKEN>'; ti += 1; continue;
    }
    let handledFlag = false;
    for (let j = 0; j < tok.length; j++) {
      if (tok[j] !== '-' || (j > 0 && isFlagChar(tok.charCodeAt(j - 1)))) continue;
      let fEnd = j;
      while (fEnd < tok.length && isFlagChar(tok.charCodeAt(fEnd))) fEnd += 1;
      const flag = tok.slice(j, fEnd), kind = classifyCliFlag(flag);
      if (kind === 'header') return null;
      if (kind !== 'secret') { j = fEnd - 1; continue; }
      if (fEnd < tok.length && tok[fEnd] === '=') {
        const val = tok.slice(fEnd + 1);
        if (!val || isAmbiguousVal(val, more)) return null;
        parts[idx] = `${tok.slice(0, fEnd + 1)}<REDACTED-ARG>`; handledFlag = true; break;
      }
      if (fEnd < tok.length) return null;
      if (!more) { if (hasNextLine) return null; handledFlag = true; break; }
      const nextTok = parts[toks[ti + 1]];
      if (nextTok === '=' || isAmbiguousVal(nextTok, ti + 2 < toks.length)) return null;
      parts[toks[ti + 1]] = '<REDACTED-ARG>'; ti += 1; handledFlag = true; break;
    }
    if (handledFlag) continue;
    for (let eq = tok.indexOf('='); eq > 0; eq = tok.indexOf('=', eq + 1)) {
      let ns = eq;
      while (ns > 0 && isWordChar(tok.charCodeAt(ns - 1))) ns -= 1;
      if (isSecretEnvName(tok.slice(ns, eq))) {
        const val = tok.slice(eq + 1);
        if (!val || isAmbiguousVal(val, more)) return null;
        parts[idx] = `${tok.slice(0, eq + 1)}<REDACTED-ENV>`; break;
      }
    }
  }
  return parts.join('');
}

function redactFailClosed(text: string, emptyFallback: string, withheldFallback: string, limit: number, env?: NodeJS.ProcessEnv): string {
  if (!text || !text.trim()) return emptyFallback;
  if (hasUnsafeRawInput(text)) return withheldFallback;
  const opts = env ? { processEnv: env } : undefined;
  if (redactFindingSpans(text, opts) === null) return withheldFallback;
  const lines = scrubUrlCredentials(text.replace(/\r\n/g, '\n')).split('\n');
  const scrubbed: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const nextIndented = i + 1 < lines.length && (lines[i + 1].startsWith(' ') || lines[i + 1].startsWith('\t'));
    const clean = scrubCleanLine(lines[i], i + 1 < lines.length, nextIndented);
    if (clean === null) return withheldFallback;
    scrubbed.push(clean);
  }
  const finalScan = redactFindingSpans(scrubbed.join('\n'), opts);
  if (finalScan === null) return withheldFallback;
  const compact = finalScan.replace(/\s+/g, ' ').trim();
  if (!compact) return emptyFallback;
  if (compact.length <= limit) return compact;
  let cut = limit;
  const openIdx = compact.lastIndexOf('<REDACTED', cut);
  if (openIdx !== -1) { const closeIdx = compact.indexOf('>', openIdx); if (closeIdx === -1 || closeIdx >= cut) cut = openIdx; }
  return compact.slice(0, cut).trimEnd() || withheldFallback;
}

/** Redacts secrets on the full cause fail-closed using lib/redact-engine.ts before whitespace normalization and truncation. */
export const redactTrainCause = (message: string, env?: NodeJS.ProcessEnv): string =>
  redactFailClosed(message, '(no detail)', '(cause withheld: it could not be redacted safely)', MAX_CAUSE_CHARS, env);

/** Redacts CLI command strings fail-closed using lib/redact-engine.ts before whitespace normalization and truncation. */
export const redactTrainCommand = (command: string, env?: NodeJS.ProcessEnv): string =>
  redactFailClosed(command, '(unknown)', '(command withheld: it could not be redacted safely)', MAX_COMMAND_CHARS, env);

function isSafeAllowlistedFlagValue(flag: string, value: string, opts?: { processEnv: NodeJS.ProcessEnv }): boolean {
  const re = SAFE_VALUE_FLAGS[flag];
  return Boolean(re && re.test(value) && !value.includes('..') && !value.includes('//') && !value.endsWith('/') && redactFindingSpans(value, opts) === value);
}

/** Formats REPO_COMMANDS_NOT_ALLOWED fix using a strict finite allowlist of safe gstack-merge-train flags. */
export function formatRepoCommandsFix(callerFlags: readonly string[], env?: NodeJS.ProcessEnv): string {
  const bareFallback = 'rerun with --allow-repo-commands to opt in to repository commands';
  const rawFiltered = callerFlags.filter((f) => f !== '--allow-repo-commands');
  if (rawFiltered.length === 0 || rawFiltered.length > MAX_CALLER_FLAGS) return bareFallback;
  const opts = env ? { processEnv: env } : undefined;
  const sanitized: string[] = [];
  const pushRedacted = (): void => { if (sanitized[sanitized.length - 1] !== '<REDACTED-ARG>') sanitized.push('<REDACTED-ARG>'); };
  let consumeUnknownValue = false;
  for (let i = 0; i < rawFiltered.length; i++) {
    const arg = rawFiltered[i];
    if (consumeUnknownValue) {
      const isUnknownBareFlag = arg.startsWith('-') && !arg.includes('=') && !SAFE_BOOL_FLAGS.has(arg) && !Object.prototype.hasOwnProperty.call(SAFE_VALUE_FLAGS, arg);
      consumeUnknownValue = isUnknownBareFlag; pushRedacted(); continue;
    }
    if ((i === 0 && SAFE_SUBCOMMANDS.has(arg)) || SAFE_BOOL_FLAGS.has(arg)) { sanitized.push(arg); continue; }
    const eq = arg.indexOf('=');
    if (eq > 0 && Object.prototype.hasOwnProperty.call(SAFE_VALUE_FLAGS, arg.slice(0, eq))) {
      const flag = arg.slice(0, eq), val = arg.slice(eq + 1);
      sanitized.push(isSafeAllowlistedFlagValue(flag, val, opts) ? `${flag}=${val}` : `${flag}=<REDACTED-ARG>`); continue;
    }
    if (eq === -1 && Object.prototype.hasOwnProperty.call(SAFE_VALUE_FLAGS, arg)) {
      if (i + 1 < rawFiltered.length) {
        const next = rawFiltered[i + 1];
        sanitized.push(arg, isSafeAllowlistedFlagValue(arg, next, opts) ? next : '<REDACTED-ARG>'); i += 1;
      } else sanitized.push(arg);
      continue;
    }
    pushRedacted();
    if (arg.startsWith('-') && eq === -1) consumeUnknownValue = true;
  }
  const candidate = `rerun with ${sanitized.join(' ')} --allow-repo-commands to opt in to repository commands`;
  return candidate.length <= MAX_CAUSE_CHARS && redactFindingSpans(candidate, opts) === candidate ? candidate : bareFallback;
}

/** Writes a redacted diagnostic trace under resolveStateRoot() with 0600 permissions. */
export function writeRedactedTrace(
  command: string, code: TrainEnvelopeCode, detail: string, env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    const dir = path.join(resolveStateRoot(env), 'merge-train', 'traces');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `${stamp}-${process.pid}-${crypto.randomBytes(3).toString('hex')}-${code.toLowerCase()}.log`);
    fs.writeFileSync(file, `command=${redactTrainCommand(command, env)}\ncode=${code}\ncause=${redactTrainCause(detail, env)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    return file;
  } catch { return undefined; }
}

/** Builds a structured, fail-closed redacted error envelope for stderr and --json channels. */
export function buildTrainErrorEnvelope(params: {
  readonly code: TrainEnvelopeCode;
  readonly context: Omit<TrainErrorContext, 'cause'> & { readonly cause: string };
  readonly fixOverride?: string; readonly callerFlags?: readonly string[];
  readonly writeTrace?: boolean; readonly env?: NodeJS.ProcessEnv;
}): TrainErrorEnvelope {
  const opts = params.env ? { processEnv: params.env } : undefined;
  const safeCommand = redactTrainCommand(params.context.command, params.env);
  const safeCause = redactTrainCause(params.context.cause, params.env);
  const safeEnvNames = params.context.env_var_names.map((n) => (ENV_NAME_RE.test(n) && redactFindingSpans(n, opts) === n ? n : '<REDACTED-ENV-NAME>'));
  const safeContext: TrainErrorContext = {
    ...params.context, version: redactTrainCommand(params.context.version, params.env),
    command: safeCommand, env_var_names: safeEnvNames, cause: safeCause,
  };
  const safeFixOverride = params.fixOverride
    ? redactFailClosed(params.fixOverride, '(no fix)', '(fix text withheld: could not be redacted safely)', MAX_CAUSE_CHARS, params.env) : undefined;
  const tracePath = params.writeTrace ? writeRedactedTrace(safeCommand, params.code, safeCause, params.env) : undefined;
  if (params.code === 'REPO_COMMANDS_NOT_ALLOWED') {
    const base = RESULT_CODES.REPO_COMMANDS_NOT_ALLOWED;
    return {
      schema_version: 1, ok: false, code: 'REPO_COMMANDS_NOT_ALLOWED', exit_code: 3, side_effects: 'none', recovery: 'ask_human', max_retries: 0,
      summary: base.summary, fix: safeFixOverride ?? formatRepoCommandsFix(params.callerFlags ?? [], params.env),
      doc: `${base.doc}#${base.anchor}`, context: safeContext, ...(tracePath ? { trace_path: tracePath } : {}),
    };
  }
  const entry = TRAIN_RESULT_CODES[params.code];
  return {
    schema_version: 1, ok: false, code: params.code, exit_code: entry.exit_code, side_effects: entry.side_effects, recovery: entry.recovery,
    max_retries: entry.max_retries, summary: entry.summary, fix: safeFixOverride ?? entry.fix,
    doc: `${entry.doc}#${entry.anchor}`, context: safeContext, ...(tracePath ? { trace_path: tracePath } : {}),
  };
}

/** Formats one deterministic stderr line from a TrainErrorEnvelope. */
export function formatTrainErrorStderr(env: TrainErrorEnvelope): string {
  const vars = env.context.env_var_names.length > 0 ? env.context.env_var_names.join(',') : 'none';
  const parts = [
    `${env.code} (${env.context.command})`, `v=${env.context.version}`, `depth=${env.context.max_depth}`,
    `method=${env.context.merge_method}`, `shadow=${env.context.shadow_only}`, `env=[${vars}]`,
    `side_effects=${env.side_effects}`, `recovery=${env.recovery}`, `cause=${env.context.cause}`,
    `fix: ${env.fix}`, env.doc,
  ];
  if (env.trace_path) parts.push(`trace=${env.trace_path}`);
  return parts.join(' · ');
}
