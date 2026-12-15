/**
 * Result codes, structured error envelopes, and fail-closed secret redaction
 * for deterministic speculative merge-train primitives.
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

const MAX_CAUSE_CHARS = 400;
const MAX_COMMAND_CHARS = 160;
const MAX_SCAN_DEPTH = 4;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXACT_REDACTED_RE = /^<REDACTED(?:-[^>\s]+)?>$/;
const NON_NL_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g;
const CTRL_RE = /[\x00-\x1f\x7f]+/g;

const SECRET_FLAG_CORE = '[A-Za-z0-9_-]*(?:token|secret|api[-_]?key|password|passwd|authorization|auth|cookie|bearer|header|pat|key)';
const SECRET_FLAG_NAME_RE = new RegExp(`^--?${SECRET_FLAG_CORE}$`, 'i');
const SECRET_FLAG_ASSIGN_RE = new RegExp(`^(--?${SECRET_FLAG_CORE})\\s*=(.*)$`, 'is');
const INLINE_ENV_NAME_RE = /^[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?KEY|PRIVATE_?KEY|ACCESS_?KEY|PAT)$/i;
const INLINE_ENV_ASSIGN_RE = /^([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?KEY|PRIVATE_?KEY|ACCESS_?KEY|PAT))\s*=(.*)$/is;
const JSON_KEY_RE = /^[A-Za-z0-9_.-]*(?:authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-secret|api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|private[-_]?key|password|passwd|cookie|set-cookie|bearer|token|secret|pat)$/i;
const HEADER_NAMES = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'x-auth-token', 'x-access-token', 'x-secret', 'cookie', 'set-cookie',
]);
const AUTH_SCHEMES = new Set([
  'bearer', 'basic', 'token', 'digest', 'oauth', 'aws4-hmac-sha256', 'negotiate',
  'ntlm', 'apikey', 'api-key', 'hmac', 'hawk', 'mac', 'pop', 'hoba', 'mutual', 'scram-sha-256',
]);
const BEARER_SCHEMES = new Set(['bearer', 'basic', 'token']);

const isAlphaCode = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigitCode = (c: number): boolean => c >= 48 && c <= 57;
const isWordCode = (c: number): boolean => isAlphaCode(c) || isDigitCode(c) || c === 95;
const isFlagCode = (c: number): boolean => isWordCode(c) || c === 45;
const isSchemeCode = (c: number): boolean => isAlphaCode(c) || isDigitCode(c) || c === 43 || c === 45 || c === 46;
const isNonNlCtrl = (c: number): boolean => (c >= 0 && c <= 8) || c === 11 || c === 12 || (c >= 14 && c <= 31) || c === 127;
const isHorizSpace = (ch: string): boolean => ch === ' ' || ch === '\t';
const isNewline = (ch: string): boolean => ch === '\r' || ch === '\n';
const isWhitespace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
const isUrlStop = (ch: string): boolean =>
  ch === '/' || isWhitespace(ch) || ch === "'" || ch === '"' || ch === '<' || ch === '>' || ch === '`' || ch === '{' || ch === '}';

function isFlagLead(prev: string): boolean {
  if (!prev) return true;
  if (isWhitespace(prev) || prev === ';' || prev === '|' || prev === '&' || prev === '(') return true;
  return isNonNlCtrl(prev.charCodeAt(0));
}

function skipAnsiEscape(s: string, start: number): number {
  const n = s.length;
  if (start >= n || s.charCodeAt(start) !== 0x1b) return start;
  if (start + 1 >= n) return start + 1;
  const next = s[start + 1];
  if (next === '[') {
    let j = start + 2;
    while (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j += 1;
    while (j < n && s.charCodeAt(j) >= 0x21 && s.charCodeAt(j) <= 0x2f) j += 1;
    if (j < n && s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e) return j + 1;
    return start + 1;
  }
  if (next === ']') {
    let j = start + 2;
    while (j < n) {
      if (s.charCodeAt(j) === 0x07) return j + 1;
      if (s.charCodeAt(j) === 0x1b && j + 1 < n && s[j + 1] === '\\') return j + 2;
      if (isNewline(s[j])) break;
      j += 1;
    }
    return start + 1;
  }
  return start + 1;
}

function skipHorizSep(s: string, start: number): number {
  let i = start;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (isHorizSpace(ch)) { i += 1; continue; }
    const code = s.charCodeAt(i);
    if (code === 0x1b) { const end = skipAnsiEscape(s, i); i = end > i ? end : i + 1; continue; }
    if (isNonNlCtrl(code)) { i += 1; continue; }
    break;
  }
  return i;
}

function skipSpacesAndNewlines(s: string, start: number): number {
  let i = start;
  while (i < s.length && isWhitespace(s[i])) i += 1;
  return i;
}

function readQuotedString(s: string, start: number): { readonly end: number; readonly closed: boolean } {
  const n = s.length;
  if (s[start] === "'") {
    const close = s.indexOf("'", start + 1);
    return close === -1 ? { end: n, closed: false } : { end: close + 1, closed: true };
  }
  let j = start + 1;
  while (j < n) {
    if (s[j] === '\\') { j += j + 1 < n ? 2 : 1; continue; }
    if (s[j] === '"') return { end: j + 1, closed: true };
    j += 1;
  }
  return { end: n, closed: false };
}

/**
 * Reads an escaped JSON string delimited by `d` backslashes + `"` (d=1 for JSON-in-JSON `\"`,
 * d=3 for double-escaped `\\\"`), distinguishing closing quotes (`bs % (2*(d+1)) === d`)
 * from embedded escaped quotes (`bs % (2*(d+1)) === 2*d+1`) in linear time.
 */
function readEscapedQuotedString(
  s: string, start: number, d: 1 | 3,
): { readonly end: number; readonly contentEnd: number; readonly closed: boolean } {
  const n = s.length;
  const step = 2 * (d + 1);
  let j = start + d + 1;
  while (j < n) {
    if (s[j] === '"') return { end: j, contentEnd: j, closed: false };
    if (s[j] === '\\') {
      let k = j;
      while (k < n && s[k] === '\\') k += 1;
      const bs = k - j;
      if (k < n && s[k] === '"') {
        if (bs % step === d) return { end: k + 1, contentEnd: k - d, closed: true };
        if (bs % 2 === 0) return { end: k, contentEnd: k, closed: false };
        if (d === 3 && bs % 4 === 1) return { end: k - 1, contentEnd: k - 1, closed: false };
        j = k + 1;
        continue;
      }
      j = k;
      continue;
    }
    j += 1;
  }
  return { end: n, contentEnd: n, closed: false };
}

function readShellToken(s: string, start: number): number {
  let j = start;
  const n = s.length;
  while (j < n) {
    const ch = s[j];
    if (isWhitespace(ch)) break;
    if (ch === '"' || ch === "'") { j = readQuotedString(s, j).end; continue; }
    if (ch === '\\' && j + 1 < n) { j += 2; continue; }
    j += 1;
  }
  return j;
}

const stripOuterQuotes = (tok: string): string =>
  (tok.length >= 2 && ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'")))
    ? tok.slice(1, -1)
    : tok);

function looksLikeFlagOrUrl(tok: string): boolean {
  if (!tok) return true;
  if (tok === '-h' || tok === '--help' || /^--[A-Za-z]/.test(tok)) return true;
  return /^[a-z][a-z0-9+.-]{0,31}:\/\//i.test(tok);
}

function consumeHeaderParamContinuation(s: string, end: number, prevTok: string): number {
  const n = s.length;
  let curEnd = end;
  let lastTok = prevTok;
  while (lastTok.endsWith(',') || lastTok.endsWith(';')) {
    const sep = skipHorizSep(s, curEnd);
    if (sep <= curEnd || sep >= n || isNewline(s[sep])) break;
    const nextEnd = readShellToken(s, sep);
    const nextTok = s.slice(sep, nextEnd);
    if (!nextTok || looksLikeFlagOrUrl(nextTok)) break;
    curEnd = nextEnd;
    lastTok = nextTok;
  }
  return curEnd;
}

function readFlagValue(s: string, valStart: number): number {
  const n = s.length;
  let end = readShellToken(s, valStart);
  if (end === valStart) return valStart;
  const tok1 = s.slice(valStart, end);
  const tok1Stripped = stripOuterQuotes(tok1);
  if (tok1.endsWith(':') || tok1Stripped.endsWith(':')) {
    const sep2 = skipHorizSep(s, end);
    if (sep2 > end && sep2 < n && !isNewline(s[sep2])) {
      const end2 = readShellToken(s, sep2);
      const tok2 = s.slice(sep2, end2);
      if (tok2 && !looksLikeFlagOrUrl(tok2)) {
        end = end2;
        if (AUTH_SCHEMES.has(stripOuterQuotes(tok2).toLowerCase())) {
          const sep3 = skipHorizSep(s, end);
          if (sep3 > end && sep3 < n && !isNewline(s[sep3])) {
            const end3 = readShellToken(s, sep3);
            const tok3 = s.slice(sep3, end3);
            if (tok3 && !looksLikeFlagOrUrl(tok3)) end = consumeHeaderParamContinuation(s, end3, tok3);
          }
        } else if (tok2.endsWith(',') || tok2.endsWith(';')) {
          end = consumeHeaderParamContinuation(s, end, tok2);
        }
      }
    }
    return end;
  }
  if (AUTH_SCHEMES.has(tok1Stripped.toLowerCase())) {
    const sep2 = skipHorizSep(s, end);
    if (sep2 > end && sep2 < n && !isNewline(s[sep2])) {
      const end2 = readShellToken(s, sep2);
      const tok2 = s.slice(sep2, end2);
      if (tok2 && !looksLikeFlagOrUrl(tok2)) end = consumeHeaderParamContinuation(s, end2, tok2);
    }
  }
  return end;
}

function scanHeaderValueLines(s: string, start: number): number {
  const n = s.length;
  let i = skipHorizSep(s, start);
  if (i < n && isNewline(s[i])) {
    while (i < n && (isNewline(s[i]) || isHorizSpace(s[i]) || isNonNlCtrl(s.charCodeAt(i)))) i += 1;
    if (i >= n) return start;
  }
  const scanOneLine = (from: number): number => {
    let j = from;
    while (j < n && !isNewline(s[j])) {
      if (s[j] === '"' || (s[j] === "'" && (j === from || !isWordCode(s.charCodeAt(j - 1))))) {
        j = readQuotedString(s, j).end;
      } else {
        j += 1;
      }
    }
    return j;
  };
  i = scanOneLine(i);
  while (i < n) {
    let nl = i;
    if (s[nl] === '\r') nl += 1;
    if (nl < n && s[nl] === '\n') nl += 1;
    else break;
    if (nl < n && isHorizSpace(s[nl])) i = scanOneLine(nl);
    else break;
  }
  return i;
}

function truncatePreservingMarkers(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let cut = limit;
  const openIdx = text.lastIndexOf('<REDACTED', cut);
  if (openIdx !== -1) {
    const closeIdx = text.indexOf('>', openIdx);
    if (closeIdx === -1 || closeIdx >= cut) cut = openIdx;
  }
  return text.slice(0, cut).trimEnd();
}

const isExactRedacted = (v: string): boolean => {
  const t = v.trim();
  if (EXACT_REDACTED_RE.test(t)) return true;
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return EXACT_REDACTED_RE.test(t.slice(1, -1).trim());
  }
  return false;
};

function tryScanUrlWithCreds(s: string, i: number): { readonly end: number; readonly replacement: string } | null {
  const n = s.length;
  if (i > 0 && isSchemeCode(s.charCodeAt(i - 1))) return null;
  let j = i + 1;
  const limit = Math.min(n, i + 32);
  while (j < limit && isSchemeCode(s.charCodeAt(j))) j += 1;
  if (j + 2 >= n || s[j] !== ':' || s[j + 1] !== '/' || s[j + 2] !== '/') return null;
  const authStart = j + 3;
  const schemePrefix = s.slice(i, authStart);
  if (s.startsWith('<REDACTED', authStart)) {
    const gt = s.indexOf('>', authStart);
    if (gt !== -1 && gt - authStart <= 40 && !/[\s]/.test(s.slice(authStart, gt))) {
      let k = gt + 1;
      let lastAt = -1;
      while (k < n && !isUrlStop(s[k])) { if (s[k] === '@') lastAt = k; k += 1; }
      if (lastAt !== -1) {
        if (lastAt === gt + 1 && s[gt + 1] === '@') return { end: lastAt + 1, replacement: s.slice(i, lastAt + 1) };
        return { end: lastAt + 1, replacement: `${schemePrefix}<REDACTED-CRED>@` };
      }
      return { end: authStart, replacement: schemePrefix };
    }
  }
  let k = authStart;
  let lastAt = -1;
  while (k < n && !isUrlStop(s[k])) { if (s[k] === '@') lastAt = k; k += 1; }
  if (lastAt > authStart) return { end: lastAt + 1, replacement: `${schemePrefix}<REDACTED-CRED>@` };
  return { end: authStart, replacement: schemePrefix };
}

function tryScanEscapedJson(
  s: string, i: number, mode: 'full' | 'token', depth: number,
): { readonly end: number; readonly replacement: string } {
  const n = s.length;
  let bsEnd = i;
  while (bsEnd < n && s[bsEnd] === '\\') bsEnd += 1;
  const bs = bsEnd - i;
  if ((bs === 1 || bs === 3) && bsEnd < n && s[bsEnd] === '"') {
    const d = bs as 1 | 3;
    const span = readEscapedQuotedString(s, i, d);
    if (span.closed) {
      const keyRaw = s.slice(i + d + 1, span.contentEnd);
      const afterKey = skipSpacesAndNewlines(s, span.end);
      if (afterKey < n && s[afterKey] === ':') {
        const valStart = skipSpacesAndNewlines(s, afterKey + 1);
        const delim = '\\'.repeat(d) + '"';
        if (JSON_KEY_RE.test(keyRaw) && s.startsWith(delim, valStart)) {
          const valSpan = readEscapedQuotedString(s, valStart, d);
          const valRaw = s.slice(valStart + d + 1, valSpan.contentEnd);
          const repl = isExactRedacted(valRaw)
            ? s.slice(i, valSpan.end)
            : `${s.slice(i, valStart)}${delim}<REDACTED-HEADER>${delim}`;
          return { end: valSpan.end, replacement: repl };
        }
        if (depth < MAX_SCAN_DEPTH) {
          const scrubbedKey = scanAndScrub(keyRaw, mode, depth + 1);
          return { end: afterKey + 1, replacement: `${s.slice(i, i + d + 1)}${scrubbedKey}${s.slice(span.contentEnd, afterKey + 1)}` };
        }
        return { end: afterKey + 1, replacement: s.slice(i, afterKey + 1) };
      }
      if (depth < MAX_SCAN_DEPTH) {
        const inner = s.slice(i + d + 1, span.contentEnd);
        const scrubbed = scanAndScrub(inner, mode, depth + 1);
        return { end: span.end, replacement: `${s.slice(i, i + d + 1)}${scrubbed}${s.slice(span.contentEnd, span.end)}` };
      }
    }
    return { end: bsEnd + 1, replacement: s.slice(i, bsEnd + 1) };
  }
  return { end: bsEnd, replacement: s.slice(i, bsEnd) };
}

function tryScanQuoted(
  s: string, i: number, mode: 'full' | 'token', depth: number,
): { readonly end: number; readonly replacement: string } {
  const n = s.length;
  const q = s[i];
  if (i > 0 && isWordCode(s.charCodeAt(i - 1))) return { end: i + 1, replacement: q };
  const span = readQuotedString(s, i);
  if (span.closed) {
    const afterKey = skipSpacesAndNewlines(s, span.end);
    if (afterKey < n && s[afterKey] === ':') {
      const keyRaw = s.slice(i + 1, span.end - 1);
      const valStart = skipSpacesAndNewlines(s, afterKey + 1);
      if (JSON_KEY_RE.test(keyRaw) && valStart < n && (s[valStart] === '"' || s[valStart] === "'")) {
        const vq = s[valStart];
        const valSpan = readQuotedString(s, valStart);
        const valRaw = s.slice(valStart, valSpan.end);
        const repl = isExactRedacted(valRaw)
          ? s.slice(i, valSpan.end)
          : `${s.slice(i, valStart)}${vq}<REDACTED-HEADER>${vq}`;
        return { end: valSpan.end, replacement: repl };
      }
      if (depth < MAX_SCAN_DEPTH) {
        const scrubbedKey = scanAndScrub(keyRaw, mode, depth + 1);
        return { end: afterKey + 1, replacement: `${q}${scrubbedKey}${q}${s.slice(span.end, afterKey + 1)}` };
      }
      return { end: afterKey + 1, replacement: s.slice(i, afterKey + 1) };
    }
    if (span.end < n && isWordCode(s.charCodeAt(span.end))) return { end: i + 1, replacement: q };
  }
  if (depth < MAX_SCAN_DEPTH) {
    const innerEnd = span.closed ? span.end - 1 : span.end;
    const scrubbed = scanAndScrub(s.slice(i + 1, innerEnd), mode, depth + 1);
    return { end: span.end, replacement: `${q}${scrubbed}${span.closed ? q : ''}` };
  }
  return { end: i + 1, replacement: q };
}

function tryScanCliFlag(s: string, i: number): { readonly end: number; readonly replacement: string } | null {
  const n = s.length;
  if (!isFlagLead(i > 0 ? s[i - 1] : '')) return null;
  if (i + 1 < n && s[i + 1] === 'H') {
    const afterH = i + 2;
    if (afterH >= n || isNewline(s[afterH])) return null;
    const sep1 = skipHorizSep(s, afterH);
    const hasEq = sep1 < n && s[sep1] === '=';
    const valStart = hasEq ? skipHorizSep(s, sep1 + 1) : sep1;
    if (valStart >= n || isNewline(s[valStart])) return null;
    const valEnd = readFlagValue(s, valStart);
    if (valEnd <= valStart) return null;
    const val = s.slice(valStart, valEnd);
    const sepOut = hasEq ? '=' : sep1 > afterH ? ' ' : '';
    return { end: valEnd, replacement: isExactRedacted(val) ? s.slice(i, valEnd) : `-H${sepOut}<REDACTED-ARG>` };
  }
  let nameEnd = i + 1;
  if (nameEnd < n && s[nameEnd] === '-') nameEnd += 1;
  const identStart = nameEnd;
  while (nameEnd < n && isFlagCode(s.charCodeAt(nameEnd))) nameEnd += 1;
  if (nameEnd === identStart) return null;
  const flagName = s.slice(i, nameEnd);
  if (!SECRET_FLAG_NAME_RE.test(flagName)) return null;
  const sep1 = skipHorizSep(s, nameEnd);
  let valStart = -1;
  if (sep1 < n && s[sep1] === '=') valStart = skipHorizSep(s, sep1 + 1);
  else if (sep1 > nameEnd) valStart = sep1;
  if (valStart === -1 || valStart >= n || isNewline(s[valStart])) return null;
  const valEnd = readFlagValue(s, valStart);
  if (valEnd <= valStart) return null;
  const val = s.slice(valStart, valEnd);
  return { end: valEnd, replacement: isExactRedacted(val) ? s.slice(i, valEnd) : `${flagName}=<REDACTED-ARG>` };
}

function tryScanWordConstruct(
  s: string, i: number, mode: 'full' | 'token',
): { readonly end: number; readonly replacement: string } {
  const n = s.length;
  const prevCode = i > 0 ? s.charCodeAt(i - 1) : 0;
  const prevIsWord = i > 0 && isWordCode(prevCode);
  const prevIsDash = i > 0 && prevCode === 45;
  if (mode === 'full' && !prevIsWord && !prevIsDash) {
    let hdrEnd = i;
    while (hdrEnd < n && (isAlphaCode(s.charCodeAt(hdrEnd)) || s[hdrEnd] === '-')) hdrEnd += 1;
    const hdr = s.slice(i, hdrEnd);
    if (HEADER_NAMES.has(hdr.toLowerCase())) {
      const colonIdx = skipHorizSep(s, hdrEnd);
      if (colonIdx < n && s[colonIdx] === ':') {
        const valEnd = scanHeaderValueLines(s, colonIdx + 1);
        if (valEnd > colonIdx + 1) {
          const rawVal = s.slice(colonIdx + 1, valEnd);
          const repl = isExactRedacted(rawVal) ? `${hdr}: ${rawVal.trim()}` : `${hdr}: <REDACTED-HEADER>`;
          return { end: valEnd, replacement: repl };
        }
      }
    }
  }
  let wordEnd = i;
  while (wordEnd < n && isWordCode(s.charCodeAt(wordEnd))) wordEnd += 1;
  const word = s.slice(i, wordEnd);
  if (!prevIsWord && INLINE_ENV_NAME_RE.test(word)) {
    const eqIdx = skipHorizSep(s, wordEnd);
    if (eqIdx < n && s[eqIdx] === '=') {
      const valStart = skipHorizSep(s, eqIdx + 1);
      if (valStart < n && !isNewline(s[valStart])) {
        const valEnd = readShellToken(s, valStart);
        if (valEnd > valStart) {
          const val = s.slice(valStart, valEnd);
          return { end: valEnd, replacement: isExactRedacted(val) ? s.slice(i, valEnd) : `${word}=<REDACTED-ENV>` };
        }
      }
    }
  }
  if (!prevIsWord && !prevIsDash && BEARER_SCHEMES.has(word.toLowerCase())) {
    const valStart = skipHorizSep(s, wordEnd);
    if (valStart > wordEnd && valStart < n && !isNewline(s[valStart])) {
      const valEnd = readShellToken(s, valStart);
      if (valEnd > valStart) {
        const val = s.slice(valStart, valEnd);
        return { end: valEnd, replacement: isExactRedacted(val) ? s.slice(i, valEnd) : `${word} <REDACTED-TOKEN>` };
      }
    }
  }
  return { end: wordEnd > i ? wordEnd : i + 1, replacement: wordEnd > i ? word : s[i] };
}

/** Deterministic single-pass O(N) lexical credential scrubber (shell tokens, JSON, escaped JSON, URLs, flags, headers). */
function scanAndScrub(s: string, mode: 'full' | 'token', depth = 0): string {
  const n = s.length;
  const out: string[] = [];
  let i = 0;
  while (i < n) {
    const ch = s[i];
    if (ch === '\\') {
      const res = tryScanEscapedJson(s, i, mode, depth);
      out.push(res.replacement);
      i = res.end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const res = tryScanQuoted(s, i, mode, depth);
      out.push(res.replacement);
      i = res.end;
      continue;
    }
    if (ch === '-') {
      const res = tryScanCliFlag(s, i);
      if (res) { out.push(res.replacement); i = res.end; continue; }
      out.push(ch);
      i += 1;
      continue;
    }
    const code = s.charCodeAt(i);
    if (isAlphaCode(code)) {
      const urlRes = tryScanUrlWithCreds(s, i);
      if (urlRes) { out.push(urlRes.replacement); i = urlRes.end; continue; }
      const wordRes = tryScanWordConstruct(s, i, mode);
      out.push(wordRes.replacement);
      i = wordRes.end;
      continue;
    }
    if (code === 95) {
      const wordRes = tryScanWordConstruct(s, i, mode);
      out.push(wordRes.replacement);
      i = wordRes.end;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function redactFailClosed(text: string, emptyFallback: string, withheldFallback: string, limit: number, env?: NodeJS.ProcessEnv): string {
  if (!text || !text.trim()) return emptyFallback;
  const opts = env ? { processEnv: env } : undefined;
  const rawScan = redactFindingSpans(text, opts);
  if (rawScan === null) return withheldFallback;
  // Scrub BEFORE turning NON_NL_CTRL into spaces so ANSI/NUL bytes inside unquoted tokens cannot split them,
  // then normalize control bytes and run a second pass to catch boundaries revealed after normalization.
  const preNorm = scanAndScrub(rawScan, 'full');
  const normCtrl = preNorm.replace(NON_NL_CTRL_RE, ' ');
  const collapsed = scanAndScrub(normCtrl, 'full').replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
  const finalScan = redactFindingSpans(scanAndScrub(collapsed, 'token'), opts);
  if (finalScan === null) return withheldFallback;
  const compact = finalScan.replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
  return compact ? truncatePreservingMarkers(compact, limit) : emptyFallback;
}

/** Redacts secrets on the full cause before whitespace normalization and truncation. */
export const redactTrainCause = (message: string, env?: NodeJS.ProcessEnv): string =>
  redactFailClosed(message, '(no detail)', '(cause withheld: it could not be redacted safely)', MAX_CAUSE_CHARS, env);

/** Redacts CLI command strings fail-closed (URL userinfo, secret flag values, bearer tokens, env secrets). */
export const redactTrainCommand = (command: string, env?: NodeJS.ProcessEnv): string =>
  redactFailClosed(command, '(unknown)', '(command withheld: it could not be redacted safely)', MAX_COMMAND_CHARS, env);

const shellQuoteArg = (arg: string): string =>
  (/^[A-Za-z0-9_./:=+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`);

function consumeSplitHeaderArgv(args: readonly string[], idx: number, headerToken: string): number {
  let i = idx;
  if (!stripOuterQuotes(headerToken.trim()).endsWith(':') || i + 1 >= args.length) return i;
  const valArg = args[i + 1].replace(CTRL_RE, ' ').trim();
  if (!valArg || looksLikeFlagOrUrl(valArg)) return i;
  i += 1;
  let last = valArg;
  if (AUTH_SCHEMES.has(stripOuterQuotes(valArg).toLowerCase()) && i + 1 < args.length) {
    const credArg = args[i + 1].replace(CTRL_RE, ' ').trim();
    if (credArg && !looksLikeFlagOrUrl(credArg)) { i += 1; last = credArg; }
  }
  while ((last.endsWith(',') || last.endsWith(';')) && i + 1 < args.length) {
    const nextArg = args[i + 1].replace(CTRL_RE, ' ').trim();
    if (!nextArg || looksLikeFlagOrUrl(nextArg)) break;
    i += 1;
    last = nextArg;
  }
  return i;
}

/** Formats REPO_COMMANDS_NOT_ALLOWED fix echoing caller flags (redacted raw before quoting, fail-closed). */
export function formatRepoCommandsFix(callerFlags: readonly string[], env?: NodeJS.ProcessEnv): string {
  const bareFallback = 'rerun with --allow-repo-commands to opt in to repository commands';
  const rawFiltered = callerFlags.filter((f) => f !== '--allow-repo-commands');
  if (rawFiltered.length === 0) return bareFallback;
  const opts = env ? { processEnv: env } : undefined;
  const sanitized: string[] = [];
  const nonSecretRaw: string[] = [];
  for (let i = 0; i < rawFiltered.length; i++) {
    const raw = rawFiltered[i];
    const norm = raw.replace(CTRL_RE, ' ').trim();
    if (norm === '-H' || SECRET_FLAG_NAME_RE.test(norm)) {
      sanitized.push(norm, '<REDACTED-ARG>');
      if (i + 1 < rawFiltered.length) {
        const nextNorm = rawFiltered[i + 1].replace(CTRL_RE, ' ').trim();
        i += 1;
        if (norm === '-H' || /^--header$/i.test(norm)) i = consumeSplitHeaderArgv(rawFiltered, i, nextNorm);
      }
      continue;
    }
    if (/^-H\s*=/s.test(norm)) { sanitized.push('-H=<REDACTED-ARG>'); i = consumeSplitHeaderArgv(rawFiltered, i, norm.replace(/^-H\s*=/s, '')); continue; }
    if (/^-H.+$/s.test(norm)) { sanitized.push('-H<REDACTED-ARG>'); i = consumeSplitHeaderArgv(rawFiltered, i, norm.slice(2)); continue; }
    const flagAssign = norm.match(SECRET_FLAG_ASSIGN_RE);
    if (flagAssign) {
      sanitized.push(`${flagAssign[1]}=<REDACTED-ARG>`);
      if (/^--header$/i.test(flagAssign[1])) i = consumeSplitHeaderArgv(rawFiltered, i, flagAssign[2]);
      continue;
    }
    const envAssign = norm.match(INLINE_ENV_ASSIGN_RE);
    if (envAssign) { sanitized.push(`${envAssign[1]}=<REDACTED-ENV>`); continue; }
    nonSecretRaw.push(raw);
    const r1 = redactFindingSpans(raw, opts);
    if (r1 === null) return bareFallback;
    const preNorm = scanAndScrub(r1, 'full');
    const step = scanAndScrub(preNorm.replace(NON_NL_CTRL_RE, ' '), 'full');
    const r2 = redactFindingSpans(scanAndScrub(step.replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim(), 'token'), opts);
    if (r2 === null) return bareFallback;
    sanitized.push(shellQuoteArg(r2.replace(CTRL_RE, ' ').trim()));
  }
  if (nonSecretRaw.length > 0 && redactFindingSpans(nonSecretRaw.join('\n'), opts) === null) return bareFallback;
  return redactFailClosed(
    `rerun with ${sanitized.join(' ')} --allow-repo-commands to opt in to repository commands`,
    bareFallback, bareFallback, MAX_CAUSE_CHARS, env,
  );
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
  } catch {
    return undefined;
  }
}

/** Builds a structured, fail-closed redacted error envelope for stderr and --json channels. */
export function buildTrainErrorEnvelope(params: {
  readonly code: TrainEnvelopeCode;
  readonly context: Omit<TrainErrorContext, 'cause'> & { readonly cause: string };
  readonly fixOverride?: string; readonly callerFlags?: readonly string[];
  readonly writeTrace?: boolean; readonly env?: NodeJS.ProcessEnv;
}): TrainErrorEnvelope {
  const safeCommand = redactTrainCommand(params.context.command, params.env);
  const safeCause = redactTrainCause(params.context.cause, params.env);
  const safeEnvNames = params.context.env_var_names.map((n) => (
    ENV_NAME_RE.test(n) && redactFindingSpans(n, params.env ? { processEnv: params.env } : undefined) === n ? n : '<REDACTED-ENV-NAME>'
  ));
  const safeContext: TrainErrorContext = {
    ...params.context, version: redactTrainCommand(params.context.version, params.env),
    command: safeCommand, env_var_names: safeEnvNames, cause: safeCause,
  };
  const safeFixOverride = params.fixOverride
    ? redactFailClosed(params.fixOverride, '(no fix)', '(fix text withheld: could not be redacted safely)', MAX_CAUSE_CHARS, params.env)
    : undefined;
  const tracePath = params.writeTrace ? writeRedactedTrace(safeCommand, params.code, safeCause, params.env) : undefined;

  if (params.code === 'REPO_COMMANDS_NOT_ALLOWED') {
    const base = RESULT_CODES.REPO_COMMANDS_NOT_ALLOWED;
    return {
      schema_version: 1, ok: false, code: 'REPO_COMMANDS_NOT_ALLOWED', exit_code: 3,
      side_effects: 'none', recovery: 'ask_human', max_retries: 0,
      summary: base.summary, fix: safeFixOverride ?? formatRepoCommandsFix(params.callerFlags ?? [], params.env),
      doc: `${base.doc}#${base.anchor}`, context: safeContext, ...(tracePath ? { trace_path: tracePath } : {}),
    };
  }
  const entry = TRAIN_RESULT_CODES[params.code];
  return {
    schema_version: 1, ok: false, code: params.code, exit_code: entry.exit_code,
    side_effects: entry.side_effects, recovery: entry.recovery, max_retries: entry.max_retries,
    summary: entry.summary, fix: safeFixOverride ?? entry.fix,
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
