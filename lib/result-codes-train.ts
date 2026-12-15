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
const HTML_ENTITY_RE = /&(?:quot|apos|lt|gt|amp|#\d{1,7}|#x[0-9a-f]{1,6});/i;
const CANONICAL_MARKERS = ['<REDACTED-TOKEN>', '<REDACTED-ARG>', '<REDACTED-ENV>', '<REDACTED-CRED>', '<REDACTED-ENV-NAME>'] as const;
const SECRET_CONTEXT_RE = /(?:token|secret|pass(?:word|wd)?|pwd|key|auth(?:orization)?|cookie|bearer|basic|digest|oauth|credential|session|header|hmac|hawk|ntlm|negotiate|scram|jwt|apikey|login|user(?:name)?|proxy-user|\bpat\b|[-_.]pat\b)/i;
const SHORT_CRED_FLAG_RE = /(?:^|[^A-Za-z0-9_-])-(?:H|u|U|p|b|K)/;
const SIMPLE_AUTH_BEARER_RE = /^([ \t]+Bearer[ \t]+)([^\s,;]+)[ \t]*$/i;
const SECRET_IDENT_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'pwd', 'pass', 'key', 'apikey', 'auth', 'authorization',
  'cookie', 'bearer', 'basic', 'digest', 'oauth', 'pat', 'credential', 'credentials',
  'session', 'jwt', 'hmac', 'hawk', 'ntlm', 'negotiate', 'scram', 'signature', 'user', 'username', 'login',
]);
const SECRET_SUFFIX_RE = /(?:token|secret|password|passwd|apikey|authorization|cookie|bearer|credential)$/;
const AUTH_SCHEMES = new Set(['bearer', 'basic', 'token', 'digest', 'oauth', 'aws4-hmac-sha256', 'negotiate', 'ntlm', 'apikey', 'api-key', 'hmac', 'hawk', 'mac', 'pop', 'hoba', 'mutual', 'scram-sha-256']);
const SAFE_SUBCOMMANDS = new Set(['replay', 'status', 'run', 'shadow', 'reconcile']);
const SAFE_BOOL_FLAGS = new Set(['--json', '--shadow-only', '--dry-run', '--verbose', '--quiet', '--clear-freeze', '--reconcile-method-override', '--help', '-h']);
const SAFE_VALUE_FLAGS: Readonly<Record<string, RegExp>> = {
  '--max-depth': /^[1-3]$/, '--depth': /^[1-3]$/, '--merge-method': /^(?:merge|squash)$/, '--pr': /^[1-9]\d{0,7}$/,
  '--repo': /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/, '--base': /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/,
  '--head': /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/, '--pin': /^[0-9a-fA-F]{7,40}$/, '--repair-sha': /^[0-9a-fA-F]{7,40}$/,
};

const isUpper = (c: number): boolean => c >= 65 && c <= 90;
const isLower = (c: number): boolean => c >= 97 && c <= 122;
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isAsciiLetter = (c: number): boolean => isUpper(c) || isLower(c);
const isSchemeChar = (c: number): boolean => isAsciiLetter(c) || isDigit(c) || c === 43 || c === 45 || c === 46;
const isWordChar = (c: number): boolean => isAsciiLetter(c) || isDigit(c) || c === 95;
const isFlagChar = (c: number): boolean => isWordChar(c) || c === 45;
const isParamChar = (c: number): boolean => isWordChar(c) || c === 45 || c === 46;
const isAmbiguousVal = (v: string, more: boolean): boolean => AUTH_SCHEMES.has(v.toLowerCase()) || v.endsWith(':') || (more && (v.endsWith(',') || v.endsWith(';')));

/** Linear O(n) identifier-word splitter handling snake_case, kebab-case, dotted.names, and camelCase/PascalCase. */
function hasSecretWord(name: string): boolean {
  if (!name || name === 'REDACTED') return false;
  const words: string[] = [];
  let start = 0;
  for (let i = 0; i <= name.length; i++) {
    const ch = i < name.length ? name.charCodeAt(i) : 0;
    const isSep = i === name.length || ch === 45 || ch === 95 || ch === 46;
    const isCamel = !isSep && i > start && isUpper(ch)
      && (isLower(name.charCodeAt(i - 1)) || isDigit(name.charCodeAt(i - 1)) || (i + 1 < name.length && isLower(name.charCodeAt(i + 1))));
    if (isSep || isCamel) {
      if (i > start) words.push(name.slice(start, i).toLowerCase().replace(/\d+$/, ''));
      start = isSep ? i + 1 : i;
    }
  }
  if (words.some((w) => SECRET_IDENT_WORDS.has(w))) return true;
  const flat = name.replace(/[-_.]/g, '').toLowerCase().replace(/\d+$/, '');
  return flat !== 'author' && SECRET_SUFFIX_RE.test(flat);
}

function classifyCliFlag(flagName: string): 'header' | 'secret' | 'none' {
  if (flagName.length < 2 || flagName[0] !== '-' || flagName === '-h' || flagName === '--help') return 'none';
  const raw = flagName.replace(/^-+/, '');
  const low = raw.toLowerCase();
  if (!raw || low === 'author' || !/^[A-Za-z0-9_-]+$/.test(raw)) return 'none';
  if (flagName.startsWith('--') && low.includes('header')) return 'header';
  return hasSecretWord(raw) ? 'secret' : 'none';
}

function matchCanonicalMarker(text: string, pos: number): number {
  for (const m of CANONICAL_MARKERS) if (text.startsWith(m, pos)) return m.length;
  return 0;
}

/** Fail-closed O(n) pre-gate withholding control/ANSI/ESC/C1, non-ASCII, backslashes, unclosed quotes, HTML entities, XML tags, and quoted/structured secrets. */
function hasUnsafeRawInput(text: string): boolean {
  if (text.length > MAX_RAW_INPUT_CHARS) return true;
  let inD = false, inS = false, inB = false, hasStruct = HTML_ENTITY_RE.test(text);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0d) { if (i + 1 >= text.length || text.charCodeAt(i + 1) !== 0x0a) return true; continue; }
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a) || c > 0x7e || c === 0x5c) return true;
    if (c === 0x3c) {
      const mLen = matchCanonicalMarker(text, i);
      if (mLen > 0) { i += mLen - 1; continue; }
      hasStruct = true; continue;
    }
    if (c === 0x3e || c === 0x7b || c === 0x7d || c === 0x5b || c === 0x5d) { hasStruct = true; continue; }
    if (c === 0x22) { hasStruct = true; if (!inS && !inB) inD = !inD; continue; }
    if (c === 0x60) { hasStruct = true; if (!inD && !inS) inB = !inB; continue; }
    if (c === 0x27 && !(!inS && !inD && !inB && i > 0 && i + 1 < text.length && isAsciiLetter(text.charCodeAt(i - 1)) && isAsciiLetter(text.charCodeAt(i + 1)))) {
      hasStruct = true; if (!inD && !inB) inS = !inS;
    }
  }
  return inD || inS || inB || (hasStruct && (SECRET_CONTEXT_RE.test(text) || SHORT_CRED_FLAG_RE.test(text) || text.includes('://') || text.includes('=')));
}

/** Strict O(n) URL userinfo credential scrubber (RED02 + multi-@ + overlapping engine-span fail-closed). */
function scrubUrlCredentials(input: string): string | null {
  let pos = 0, lastEmit = 0, out = '';
  while (pos < input.length) {
    const sep = input.indexOf('://', pos);
    if (sep === -1) break;
    let s = sep;
    const minS = Math.max(0, sep - 32);
    while (s > minS && isSchemeChar(input.charCodeAt(s - 1))) s -= 1;
    while (s < sep && !isAsciiLetter(input.charCodeAt(s))) s += 1;
    const openedByAngle = s > 0 && input[s - 1] === '<';
    let end = sep + 3, lastAt = -1, angles = 0;
    while (end < input.length && !'/?# \t\n'.includes(input[end])) {
      if (input[end] === '<') angles += 1;
      else if (input[end] === '>') { if (angles > 0) angles -= 1; else if (openedByAngle) break; }
      else if (input[end] === '@') lastAt = end;
      end += 1;
    }
    if (s < sep && lastAt === -1 && input.slice(sep + 3, end).includes('<REDACTED-')) return null;
    if (s < sep && lastAt > sep + 3) { out += input.slice(lastEmit, sep + 3) + '<REDACTED-CRED>'; lastEmit = lastAt; }
    pos = Math.max(end, sep + 3);
  }
  return lastEmit === 0 ? input : out + input.slice(lastEmit);
}

function findSecretColonHeaders(line: string): Array<{ readonly name: string; readonly nameStart: number; readonly colonIdx: number }> {
  const hits: Array<{ readonly name: string; readonly nameStart: number; readonly colonIdx: number }> = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== ':' || line.startsWith('://', i)) continue;
    let nameEnd = i;
    while (nameEnd > 0 && (line[nameEnd - 1] === ' ' || line[nameEnd - 1] === '\t')) nameEnd -= 1;
    let nameStart = nameEnd;
    while (nameStart > 0 && isParamChar(line.charCodeAt(nameStart - 1))) nameStart -= 1;
    const name = line.slice(nameStart, nameEnd);
    if (name && hasSecretWord(name)) hits.push({ name, nameStart, colonIdx: i });
  }
  return hits;
}

function isSafeAllowlistedFlagValue(flag: string, value: string, opts?: { processEnv: NodeJS.ProcessEnv }): boolean {
  const re = SAFE_VALUE_FLAGS[flag];
  return Boolean(re && re.test(value) && !value.includes('..') && !value.includes('//') && !value.endsWith('/') && redactFindingSpans(value, opts) === value);
}

function scrubCommandTokens(parts: string[], toks: number[], opts?: { processEnv: NodeJS.ProcessEnv }): string | null | undefined {
  if (toks.length === 1) {
    const t = parts[toks[0]];
    const stripped = t.replace(/<REDACTED-[A-Za-z0-9_.+-]+>/g, '');
    if (/^[0-9A-Za-z._+:-]{0,64}$/.test(stripped) && !t.includes('://') && !t.includes('=') && !hasSecretWord(stripped)) return parts.join('');
    return undefined;
  }
  if (parts[toks[0]] === 'gstack-merge-train') {
    for (let ti = 1; ti < toks.length; ti++) {
      const idx = toks[ti], tok = parts[idx], more = ti + 1 < toks.length;
      if ((ti === 1 && SAFE_SUBCOMMANDS.has(tok)) || SAFE_BOOL_FLAGS.has(tok)) continue;
      if (tok === '--token') {
        if (!more) return null;
        const next = parts[toks[ti + 1]];
        if (next === '<REDACTED-ARG>') { ti += 1; continue; }
        if (next.startsWith('-') || next.includes('=') || isAmbiguousVal(next, ti + 2 < toks.length)) return null;
        parts[toks[ti + 1]] = '<REDACTED-ARG>'; ti += 1; continue;
      }
      if (tok.startsWith('--token=')) {
        const val = tok.slice(8);
        if (val === '<REDACTED-ARG>') continue;
        if (!val || val.includes('=') || val.includes(',') || val.includes(';') || isAmbiguousVal(val, more)) return null;
        parts[idx] = '--token=<REDACTED-ARG>'; continue;
      }
      const eq = tok.indexOf('=');
      if (eq > 0 && Object.prototype.hasOwnProperty.call(SAFE_VALUE_FLAGS, tok.slice(0, eq))) {
        if (isSafeAllowlistedFlagValue(tok.slice(0, eq), tok.slice(eq + 1), opts)) continue;
        return null;
      }
      if (eq === -1 && Object.prototype.hasOwnProperty.call(SAFE_VALUE_FLAGS, tok) && more) {
        if (isSafeAllowlistedFlagValue(tok, parts[toks[ti + 1]], opts)) { ti += 1; continue; }
        return null;
      }
      return null;
    }
    return parts.join('');
  }
  return null;
}

/** Linear O(n) single-line scrubber for RED01/RED03/RED04; returns null (withhold) on ambiguous/complex secret constructs. */
function scrubCleanLine(rawLine: string, hasNextLine: boolean, nextIndented: boolean, isCommand: boolean, opts?: { processEnv: NodeJS.ProcessEnv }): string | null {
  if (SHORT_CRED_FLAG_RE.test(rawLine)) return null;
  const colonHits = findSecretColonHeaders(rawLine);
  if (colonHits.length > 1) return null;
  if (colonHits.length === 1) {
    const hit = colonHits[0];
    const prefix = rawLine.slice(0, hit.nameStart);
    const afterColon = rawLine.slice(hit.colonIdx + 1);
    const bearerMatch = hit.name.toLowerCase() === 'authorization' && !nextIndented
      && !prefix.includes('=') && !prefix.includes('--') ? SIMPLE_AUTH_BEARER_RE.exec(afterColon) : null;
    if (!bearerMatch) return null;
    const cleanPrefix = prefix.trim() ? scrubCleanLine(prefix, false, false, false, opts) : prefix;
    if (cleanPrefix === null || cleanPrefix !== prefix) return null;
    return `${rawLine.slice(0, hit.colonIdx + 1)}${bearerMatch[1]}<REDACTED-TOKEN>`;
  }
  const parts = rawLine.match(/\S+|\s+/g);
  if (!parts) return rawLine;
  const toks: number[] = [];
  for (let i = 0; i < parts.length; i++) if (parts[i][0] !== ' ' && parts[i][0] !== '\t') toks.push(i);
  if (isCommand) {
    const cmdRes = scrubCommandTokens(parts, toks, opts);
    if (cmdRes !== undefined) return cmdRes;
  }
  for (let ti = 0; ti < toks.length; ti++) {
    const idx = toks[ti], tok = parts[idx], more = ti + 1 < toks.length;
    if (tok.startsWith('=') && SECRET_CONTEXT_RE.test(rawLine)) return null;
    let handledEq = false;
    for (let eq = tok.indexOf('='); eq > 0; eq = tok.indexOf('=', eq + 1)) {
      let ns = eq;
      while (ns > 0 && isParamChar(tok.charCodeAt(ns - 1))) ns -= 1;
      const lhs = tok.slice(ns, eq);
      if (lhs.startsWith('-')) continue;
      if (hasSecretWord(lhs)) {
        const val = tok.slice(eq + 1);
        if (!val || tok.includes(',') || tok.includes(';') || tok.includes('&') || tok.includes('--')
          || tok.indexOf('=', eq + 1) !== -1 || isAmbiguousVal(val, more)) return null;
        parts[idx] = `${tok.slice(0, eq + 1)}<REDACTED-ENV>`; handledEq = true; break;
      }
    }
    if (handledEq) continue;
    let wStart = tok.length;
    while (wStart > 0 && (isAsciiLetter(tok.charCodeAt(wStart - 1)) || isDigit(tok.charCodeAt(wStart - 1)) || tok[wStart - 1] === '-')) wStart -= 1;
    const tailWord = tok.slice(wStart), lowTail = tailWord.toLowerCase();
    if (lowTail === 'bearer' || tailWord === 'Basic') {
      if (wStart > 0 || nextIndented || ti + 2 !== toks.length) return null;
      const val = parts[toks[ti + 1]];
      if (val.endsWith(',') || val.endsWith(';') || val.startsWith('-')) return null;
      parts[toks[ti + 1]] = '<REDACTED-TOKEN>'; ti += 1; continue;
    }
    if (AUTH_SCHEMES.has(lowTail) && (wStart === 0 || !isWordChar(tok.charCodeAt(wStart - 1))) && more) return null;
    for (let j = 0; j < tok.length; j++) {
      if (tok[j] !== '-' || (j > 0 && isFlagChar(tok.charCodeAt(j - 1)))) continue;
      let fEnd = j;
      while (fEnd < tok.length && isFlagChar(tok.charCodeAt(fEnd))) fEnd += 1;
      const flag = tok.slice(j, fEnd), kind = classifyCliFlag(flag);
      if (kind === 'header') return null;
      if (kind !== 'secret') { j = fEnd - 1; continue; }
      if (j > 0) return null;
      if (fEnd < tok.length && tok[fEnd] === '=') {
        const val = tok.slice(fEnd + 1);
        if (!val || val.includes('=') || val.includes(',') || val.includes(';') || isAmbiguousVal(val, more)) return null;
        parts[idx] = `${tok.slice(0, fEnd + 1)}<REDACTED-ARG>`; break;
      }
      if (fEnd < tok.length) return null;
      if (!more) { if (hasNextLine) return null; break; }
      const nextTok = parts[toks[ti + 1]];
      if (nextTok === '=' || nextTok.startsWith('-') || isAmbiguousVal(nextTok, ti + 2 < toks.length)) return null;
      parts[toks[ti + 1]] = '<REDACTED-ARG>'; ti += 1; break;
    }
  }
  return parts.join('');
}

function redactFailClosed(text: string, emptyFallback: string, withheldFallback: string, limit: number, env: NodeJS.ProcessEnv | undefined, isCommand: boolean): string {
  if (!text || !text.trim()) return emptyFallback;
  if (hasUnsafeRawInput(text)) return withheldFallback;
  const opts = env ? { processEnv: env } : undefined;
  const engineFirst = redactFindingSpans(text, opts);
  if (engineFirst === null) return withheldFallback;
  const urlScrubbed = scrubUrlCredentials(engineFirst.replace(/\r\n/g, '\n'));
  if (urlScrubbed === null) return withheldFallback;
  const lines = urlScrubbed.split('\n');
  const scrubbed: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const nextIndented = i + 1 < lines.length && (lines[i + 1].startsWith(' ') || lines[i + 1].startsWith('\t'));
    const clean = scrubCleanLine(lines[i], i + 1 < lines.length, nextIndented, isCommand, opts);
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
  redactFailClosed(message, '(no detail)', '(cause withheld: it could not be redacted safely)', MAX_CAUSE_CHARS, env, false);

/** Redacts CLI command strings fail-closed using strict flag allowlisting + lib/redact-engine.ts before normalization and truncation. */
export const redactTrainCommand = (command: string, env?: NodeJS.ProcessEnv): string =>
  redactFailClosed(command, '(unknown)', '(command withheld: it could not be redacted safely)', MAX_COMMAND_CHARS, env, true);

/** Formats REPO_COMMANDS_NOT_ALLOWED fix using a strict finite allowlist of safe gstack-merge-train flags. */
export function formatRepoCommandsFix(callerFlags: readonly string[], env?: NodeJS.ProcessEnv): string {
  const bareFallback = 'rerun with --allow-repo-commands to opt in to repository commands';
  if (callerFlags.length === 0 || callerFlags.length > MAX_CALLER_FLAGS) return bareFallback;
  const opts = env ? { processEnv: env } : undefined;
  const sanitized: string[] = [];
  const pushRedacted = (): void => { if (sanitized[sanitized.length - 1] !== '<REDACTED-ARG>') sanitized.push('<REDACTED-ARG>'); };
  let consumeUnknownValue = false, afterEndOfOptions = false, firstKept = true;
  for (let i = 0; i < callerFlags.length; i++) {
    const arg = callerFlags[i];
    if (afterEndOfOptions) { pushRedacted(); continue; }
    if (arg === '--') { afterEndOfOptions = true; consumeUnknownValue = false; pushRedacted(); continue; }
    if (arg === '--allow-repo-commands') { consumeUnknownValue = false; continue; }
    if (consumeUnknownValue) {
      const isUnknownBareFlag = arg.startsWith('-') && !arg.includes('=') && !SAFE_BOOL_FLAGS.has(arg) && !Object.prototype.hasOwnProperty.call(SAFE_VALUE_FLAGS, arg);
      consumeUnknownValue = isUnknownBareFlag; pushRedacted(); firstKept = false; continue;
    }
    if ((firstKept && SAFE_SUBCOMMANDS.has(arg)) || SAFE_BOOL_FLAGS.has(arg)) { sanitized.push(arg); firstKept = false; continue; }
    firstKept = false;
    const eq = arg.indexOf('=');
    if (eq > 0 && Object.prototype.hasOwnProperty.call(SAFE_VALUE_FLAGS, arg.slice(0, eq))) {
      const flag = arg.slice(0, eq), val = arg.slice(eq + 1);
      sanitized.push(isSafeAllowlistedFlagValue(flag, val, opts) ? `${flag}=${val}` : `${flag}=<REDACTED-ARG>`); continue;
    }
    if (eq === -1 && Object.prototype.hasOwnProperty.call(SAFE_VALUE_FLAGS, arg)) {
      if (i + 1 < callerFlags.length) {
        const next = callerFlags[i + 1];
        if (next === '--allow-repo-commands' || next === '--') { sanitized.push(arg, '<REDACTED-ARG>'); continue; }
        sanitized.push(arg, isSafeAllowlistedFlagValue(arg, next, opts) ? next : '<REDACTED-ARG>'); i += 1;
      } else sanitized.push(arg);
      continue;
    }
    pushRedacted();
    if (arg.startsWith('-') && eq === -1) consumeUnknownValue = true;
  }
  if (sanitized.length === 0) return bareFallback;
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
  const safeMergeMethod: 'merge' | 'squash' = params.context.merge_method === 'merge' ? 'merge' : 'squash';
  const safeAuthorityMode: TrainErrorContext['authority_mode'] = params.context.authority_mode === 'read_only_replay' || params.context.authority_mode === 'serial_fallback'
    ? params.context.authority_mode : 'shadow_zero_merge_authority';
  const safeContext: TrainErrorContext = {
    version: redactTrainCommand(params.context.version, params.env),
    command: safeCommand,
    max_depth: Number.isInteger(params.context.max_depth) ? params.context.max_depth : 0,
    merge_method: safeMergeMethod,
    shadow_only: params.context.shadow_only === true,
    authority_mode: safeAuthorityMode,
    env_var_names: safeEnvNames,
    cause: safeCause,
  };
  const safeFixOverride = params.fixOverride
    ? redactFailClosed(params.fixOverride, '(no fix)', '(fix text withheld: could not be redacted safely)', MAX_CAUSE_CHARS, params.env, false) : undefined;
  const tracePath = params.writeTrace ? writeRedactedTrace(params.context.command, params.code, params.context.cause, params.env) : undefined;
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
