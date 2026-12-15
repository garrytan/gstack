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

const isAfterJsonEscapedWs = (s: string, i: number): boolean =>
  i >= 2 && (s[i - 1] === 'n' || s[i - 1] === 'r' || s[i - 1] === 't') && s[i - 2] === '\\';

function jsonEscapedWsEnd(s: string, pos: number, kind: 'tab' | 'nl' | 'any'): number {
  const n = s.length;
  if (pos >= n || s[pos] !== '\\') return -1;
  let k = pos;
  while (k < n && s[k] === '\\') k += 1;
  const bs = k - pos;
  if (bs < 1 || bs > 3 || k >= n) return -1;
  const ch = s[k];
  if (kind === 'tab') return ch === 't' ? k + 1 : -1;
  if (kind === 'nl') return ch === 'n' || ch === 'r' ? k + 1 : -1;
  return ch === 'n' || ch === 'r' || ch === 't' ? k + 1 : -1;
}

function isFlagLead(s: string, i: number): boolean {
  if (i <= 0 || isAfterJsonEscapedWs(s, i)) return true;
  const c = s.charCodeAt(i - 1);
  return !isWordCode(c) && c !== 45;
}

function stripAnsiEscapes(s: string, repl = ''): string {
  if (!s.includes('\x1b') && !s.includes('\x9b') && !s.includes('\x9d')) return s;
  const n = s.length;
  const out: string[] = [];
  let noOscTerm = -1;
  for (let i = 0; i < n;) {
    const code = s.charCodeAt(i);
    if ((code === 0x1b && i + 1 < n && s[i + 1] === '[') || code === 0x9b) {
      let j = code === 0x1b ? i + 2 : i + 1;
      while (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j += 1;
      while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j += 1;
      if (j < n && s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e) { if (repl) out.push(repl); i = j + 1; continue; }
      if (repl) out.push(repl); i += 1; continue;
    }
    if ((code === 0x1b && i + 1 < n && s[i + 1] === ']') || code === 0x9d) {
      const start = code === 0x1b ? i + 2 : i + 1;
      if (i >= noOscTerm) {
        let j = start, end = -1;
        while (j < n && !isNewline(s[j])) {
          const c = s.charCodeAt(j);
          if (c === 0x07 || c === 0x9c) { end = j + 1; break; }
          if (c === 0x1b && j + 1 < n && s[j + 1] === '\\') { end = j + 2; break; }
          j += 1;
        }
        if (end !== -1) { if (repl) out.push(repl); i = end; continue; }
        noOscTerm = j;
      }
      if (repl) out.push(repl); i += 1; continue;
    }
    if (code === 0x1b && i + 2 < n && '()*+'.includes(s[i + 1]) && isWordCode(s.charCodeAt(i + 2))
      && (i + 3 >= n || !isAlphaCode(s.charCodeAt(i + 3)))) { if (repl) out.push(repl); i += 3; continue; }
    out.push(s[i]); i += 1;
  }
  return out.join('');
}

function skipHorizSep(s: string, start: number): number {
  let i = start;
  const n = s.length;
  while (i < n) {
    if (isHorizSpace(s[i]) || isNonNlCtrl(s.charCodeAt(i))) { i += 1; continue; }
    const escTab = jsonEscapedWsEnd(s, i, 'tab');
    if (escTab !== -1) { i = escTab; continue; }
    break;
  }
  return i;
}

function skipSpacesAndNewlines(s: string, start: number): number {
  let i = start;
  while (i < s.length) {
    if (isWhitespace(s[i]) || isNonNlCtrl(s.charCodeAt(i))) { i += 1; continue; }
    const escWs = jsonEscapedWsEnd(s, i, 'any');
    if (escWs !== -1) { i = escWs; continue; }
    break;
  }
  return i;
}

function readQuotedString(s: string, start: number, maxEnd = s.length): { readonly end: number; readonly closed: boolean } {
  const n = Math.min(s.length, maxEnd);
  if (s[start] === "'") {
    const close = s.indexOf("'", start + 1);
    return close === -1 || close >= n ? { end: n, closed: false } : { end: close + 1, closed: true };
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
  s: string, start: number, d: 1 | 3, maxEnd = s.length,
): { readonly end: number; readonly contentEnd: number; readonly closed: boolean } {
  const n = Math.min(s.length, maxEnd);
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
        j = k + 1; continue;
      }
      j = k; continue;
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
    if (ch === '\\') {
      if (jsonEscapedWsEnd(s, j, 'any') !== -1) break;
      let k = j;
      while (k < n && s[k] === '\\') k += 1;
      const bs = k - j;
      if ((bs === 1 || bs === 3) && k < n && s[k] === '"') {
        const span = readEscapedQuotedString(s, j, bs as 1 | 3);
        if (span.closed) { j = span.end; continue; }
        const after = k + 1 < n ? s[k + 1] : '';
        if (j > start && (!after || isWhitespace(after) || after === ',' || after === '}' || after === ']')) break;
        j = k + 1; continue;
      }
      j = k < n ? k + 1 : k; continue;
    }
    j += 1;
  }
  return j;
}

function stripOuterQuotes(tok: string): string {
  if (tok.length >= 8 && tok.startsWith('\\\\\\"') && tok.endsWith('\\\\\\"')) return tok.slice(4, -4);
  if (tok.length >= 4 && tok.startsWith('\\"') && tok.endsWith('\\"')) return tok.slice(2, -2);
  if (tok.length >= 2 && ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'")))) return tok.slice(1, -1);
  return tok;
}

const hasHeaderColonScheme = (tok: string): boolean => {
  const colon = tok.indexOf(':');
  return colon > 0 && AUTH_SCHEMES.has(tok.slice(colon + 1).trim().toLowerCase());
};

const looksLikeFlagOrUrl = (tok: string): boolean =>
  !tok || tok === '-h' || tok === '--help' || /^--[A-Za-z]/.test(tok) || /^[a-z][a-z0-9+.-]{0,31}:\/\//i.test(tok);

function readNextArgToken(s: string, curEnd: number): { readonly end: number; readonly tok: string } | null {
  const sep = skipHorizSep(s, curEnd);
  if (sep <= curEnd || sep >= s.length || isNewline(s[sep])) return null;
  const end = readShellToken(s, sep);
  const tok = s.slice(sep, end);
  return tok && !looksLikeFlagOrUrl(tok) ? { end, tok } : null;
}

function consumeHeaderParamContinuation(s: string, end: number, prevTok: string): number {
  let curEnd = end;
  let lastTok = prevTok;
  while (lastTok.endsWith(',') || lastTok.endsWith(';')) {
    const next = readNextArgToken(s, curEnd);
    if (!next) break;
    curEnd = next.end; lastTok = next.tok;
  }
  return curEnd;
}

function readFlagValue(s: string, valStart: number): number {
  let end = readShellToken(s, valStart);
  if (end === valStart) return valStart;
  const tok1 = s.slice(valStart, end);
  const t1 = stripOuterQuotes(tok1);
  if (tok1.endsWith(':') || t1.endsWith(':')) {
    const next2 = readNextArgToken(s, end);
    if (!next2) return end;
    end = next2.end;
    if (AUTH_SCHEMES.has(stripOuterQuotes(next2.tok).toLowerCase())) {
      const next3 = readNextArgToken(s, end);
      if (next3) end = consumeHeaderParamContinuation(s, next3.end, next3.tok);
    } else if (next2.tok.endsWith(',') || next2.tok.endsWith(';')) {
      end = consumeHeaderParamContinuation(s, end, next2.tok);
    }
    return end;
  }
  if (AUTH_SCHEMES.has(t1.toLowerCase()) || hasHeaderColonScheme(t1)) {
    const next2 = readNextArgToken(s, end);
    if (next2) end = consumeHeaderParamContinuation(s, next2.end, next2.tok);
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
    while (j < n && !isNewline(s[j]) && jsonEscapedWsEnd(s, j, 'nl') === -1) {
      if (s[j] === '"' || (s[j] === "'" && (j === from || !isWordCode(s.charCodeAt(j - 1))))) {
        j = readQuotedString(s, j).end;
      } else { j += 1; }
    }
    return j;
  };
  i = scanOneLine(i);
  while (i < n) {
    let nl = i;
    const escR = jsonEscapedWsEnd(s, nl, 'nl');
    if (escR !== -1) {
      nl = escR;
      const escN = jsonEscapedWsEnd(s, nl, 'nl');
      if (escN !== -1) nl = escN;
      if (nl < n && (isHorizSpace(s[nl]) || jsonEscapedWsEnd(s, nl, 'tab') !== -1)) { i = scanOneLine(nl); continue; }
      break;
    }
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

function decodeJsonKey(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let cur = raw;
  for (let pass = 0; pass < 3 && cur.includes('\\'); pass++) {
    cur = cur.replace(/\\(?:u([0-9a-fA-F]{4})|([\\/"bfnrt]))/g, (_, hex: string | undefined, esc: string | undefined) => {
      if (hex) return String.fromCharCode(parseInt(hex, 16));
      return esc === 'b' ? '\b' : esc === 'f' ? '\f' : esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc === 't' ? '\t' : (esc ?? '');
    });
  }
  return cur;
}

function tryScanUrlWithCreds(s: string, i: number): { readonly end: number; readonly replacement: string } | null {
  const n = s.length;
  if (i > 0 && !isAfterJsonEscapedWs(s, i) && (isAlphaCode(s.charCodeAt(i - 1)) || isDigitCode(s.charCodeAt(i - 1)))) return null;
  let j = i + 1;
  const limit = Math.min(n, i + 32);
  while (j < limit && isSchemeCode(s.charCodeAt(j))) j += 1;
  if (j + 2 >= n || s[j] !== ':' || s[j + 1] !== '/' || s[j + 2] !== '/') return null;
  const authStart = j + 3;
  const schemePrefix = s.slice(i, authStart);
  let k = authStart;
  let lastAt = -1;
  let firstRedacted = -1;
  while (k < n) {
    if (s[k] === '<' && s.startsWith('<REDACTED', k)) {
      const gt = s.indexOf('>', k);
      if (gt !== -1 && gt - k <= 64 && !/\s/.test(s.slice(k, gt))) {
        if (firstRedacted === -1 && EXACT_REDACTED_RE.test(s.slice(k, gt + 1))) firstRedacted = k;
        k = gt + 1; continue;
      }
    }
    if (isUrlStop(s[k]) || jsonEscapedWsEnd(s, k, 'any') !== -1) break;
    if (s[k] === '@') lastAt = k;
    k += 1;
  }
  if (lastAt > authStart) {
    const userinfo = s.slice(authStart, lastAt);
    if (EXACT_REDACTED_RE.test(userinfo)) return { end: lastAt + 1, replacement: s.slice(i, lastAt + 1) };
    return { end: lastAt + 1, replacement: `${schemePrefix}<REDACTED-CRED>@` };
  }
  if (firstRedacted > authStart) return { end: firstRedacted, replacement: `${schemePrefix}<REDACTED-CRED>` };
  return { end: authStart, replacement: schemePrefix };
}

interface ScanMemo { noEsc1: number; noEsc3: number; }

function tryScanEscapedJson(s: string, i: number, mode: 'full' | 'token', depth: number, memo: ScanMemo): { readonly end: number; readonly replacement: string } {
  const n = s.length;
  let bsEnd = i;
  while (bsEnd < n && s[bsEnd] === '\\') bsEnd += 1;
  const bs = bsEnd - i;
  if ((bs === 1 || bs === 3) && bsEnd < n && s[bsEnd] === '"') {
    const d = bs as 1 | 3;
    if (i >= (d === 1 ? memo.noEsc1 : memo.noEsc3)) {
      const span = readEscapedQuotedString(s, i, d, depth >= MAX_SCAN_DEPTH ? Math.min(n, i + 128) : n);
      if (!span.closed && depth < MAX_SCAN_DEPTH) { if (d === 1) memo.noEsc1 = span.end; else memo.noEsc3 = span.end; }
      if (span.closed) {
        const keyRaw = s.slice(i + d + 1, span.contentEnd);
        const afterKey = skipSpacesAndNewlines(s, span.end);
        if (afterKey < n && s[afterKey] === ':') {
          const valStart = skipSpacesAndNewlines(s, afterKey + 1);
          const delim = '\\'.repeat(d) + '"';
          if (JSON_KEY_RE.test(decodeJsonKey(keyRaw)) && s.startsWith(delim, valStart)) {
            const valSpan = readEscapedQuotedString(s, valStart, d);
            const valRaw = s.slice(valStart + d + 1, valSpan.contentEnd);
            return { end: valSpan.end, replacement: isExactRedacted(valRaw) ? s.slice(i, valSpan.end) : `${s.slice(i, valStart)}${delim}<REDACTED-HEADER>${delim}` };
          }
          return depth < MAX_SCAN_DEPTH
            ? { end: afterKey + 1, replacement: `${s.slice(i, i + d + 1)}${scanAndScrub(keyRaw, mode, depth + 1)}${s.slice(span.contentEnd, afterKey + 1)}` }
            : { end: afterKey + 1, replacement: s.slice(i, afterKey + 1) };
        }
        if (depth < MAX_SCAN_DEPTH) {
          return { end: span.end, replacement: `${s.slice(i, i + d + 1)}${scanAndScrub(s.slice(i + d + 1, span.contentEnd), mode, depth + 1)}${s.slice(span.contentEnd, span.end)}` };
        }
      }
    }
    return { end: bsEnd + 1, replacement: s.slice(i, bsEnd + 1) };
  }
  if (bs >= 1 && bsEnd < n && ((bs % 2 === 1 && s[bsEnd] === '"') || (bs <= 3 && (s[bsEnd] === 'n' || s[bsEnd] === 'r' || s[bsEnd] === 't')))) {
    return { end: bsEnd + 1, replacement: s.slice(i, bsEnd + 1) };
  }
  return { end: bsEnd, replacement: s.slice(i, bsEnd) };
}

function tryScanQuoted(s: string, i: number, mode: 'full' | 'token', depth: number): { readonly end: number; readonly replacement: string } {
  const n = s.length;
  const q = s[i];
  if (i > 0 && !isAfterJsonEscapedWs(s, i) && isWordCode(s.charCodeAt(i - 1))) return { end: i + 1, replacement: q };
  const span = readQuotedString(s, i, depth >= MAX_SCAN_DEPTH ? Math.min(n, i + 128) : n);
  if (span.closed) {
    const afterKey = skipSpacesAndNewlines(s, span.end);
    if (afterKey < n && s[afterKey] === ':') {
      const keyRaw = s.slice(i + 1, span.end - 1);
      const valStart = skipSpacesAndNewlines(s, afterKey + 1);
      if (JSON_KEY_RE.test(decodeJsonKey(keyRaw)) && valStart < n && (s[valStart] === '"' || s[valStart] === "'")) {
        const vq = s[valStart];
        const valSpan = readQuotedString(s, valStart);
        return { end: valSpan.end, replacement: isExactRedacted(s.slice(valStart, valSpan.end)) ? s.slice(i, valSpan.end) : `${s.slice(i, valStart)}${vq}<REDACTED-HEADER>${vq}` };
      }
      return depth < MAX_SCAN_DEPTH
        ? { end: afterKey + 1, replacement: `${q}${scanAndScrub(keyRaw, mode, depth + 1)}${q}${s.slice(span.end, afterKey + 1)}` }
        : { end: afterKey + 1, replacement: s.slice(i, afterKey + 1) };
    }
    if (span.end < n && isWordCode(s.charCodeAt(span.end))) return { end: i + 1, replacement: q };
  }
  if (depth < MAX_SCAN_DEPTH) {
    const innerEnd = span.closed ? span.end - 1 : span.end;
    return { end: span.end, replacement: `${q}${scanAndScrub(s.slice(i + 1, innerEnd), mode, depth + 1)}${span.closed ? q : ''}` };
  }
  return { end: i + 1, replacement: q };
}

function tryScanCliFlag(s: string, i: number): { readonly end: number; readonly replacement: string } | null {
  const n = s.length;
  if (!isFlagLead(s, i)) return null;
  let flagName: string, sepOut: string, valStart = -1;
  if (i + 1 < n && s[i + 1] === 'H') {
    const afterH = i + 2;
    if (afterH >= n || isNewline(s[afterH])) return null;
    const sep1 = skipHorizSep(s, afterH);
    const hasEq = sep1 < n && s[sep1] === '=';
    valStart = hasEq ? skipHorizSep(s, sep1 + 1) : sep1;
    flagName = '-H';
    sepOut = hasEq ? '=' : sep1 > afterH ? ' ' : '';
  } else {
    let nameEnd = i + 1 + (i + 1 < n && s[i + 1] === '-' ? 1 : 0);
    const identStart = nameEnd;
    while (nameEnd < n && isFlagCode(s.charCodeAt(nameEnd))) nameEnd += 1;
    if (nameEnd === identStart) return null;
    flagName = s.slice(i, nameEnd);
    if (!SECRET_FLAG_NAME_RE.test(flagName)) return null;
    const sep1 = skipHorizSep(s, nameEnd);
    valStart = sep1 < n && s[sep1] === '=' ? skipHorizSep(s, sep1 + 1) : sep1 > nameEnd ? sep1 : -1;
    sepOut = '=';
  }
  if (valStart === -1 || valStart >= n || isNewline(s[valStart])) return null;
  const valEnd = readFlagValue(s, valStart);
  if (valEnd <= valStart) return null;
  return { end: valEnd, replacement: isExactRedacted(s.slice(valStart, valEnd)) ? s.slice(i, valEnd) : `${flagName}${sepOut}<REDACTED-ARG>` };
}

function tryScanWordConstruct(
  s: string, i: number, mode: 'full' | 'token',
): { readonly end: number; readonly replacement: string } {
  const n = s.length;
  const afterEscWs = isAfterJsonEscapedWs(s, i);
  const prevCode = i > 0 ? s.charCodeAt(i - 1) : 0;
  const prevIsWord = i > 0 && !afterEscWs && isWordCode(prevCode);
  const prevIsDash = i > 0 && !afterEscWs && prevCode === 45;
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
  const memo: ScanMemo = { noEsc1: -1, noEsc3: -1 };
  for (let i = 0; i < n;) {
    const ch = s[i];
    if (ch === '\\') { const r = tryScanEscapedJson(s, i, mode, depth, memo); out.push(r.replacement); i = r.end; continue; }
    if (ch === '"' || ch === "'") { const r = tryScanQuoted(s, i, mode, depth); out.push(r.replacement); i = r.end; continue; }
    if (ch === '-') { const r = tryScanCliFlag(s, i); if (r) { out.push(r.replacement); i = r.end; continue; } out.push(ch); i += 1; continue; }
    const code = s.charCodeAt(i);
    if (isAlphaCode(code)) {
      const u = tryScanUrlWithCreds(s, i);
      if (u) { out.push(u.replacement); i = u.end; continue; }
      const w = tryScanWordConstruct(s, i, mode); out.push(w.replacement); i = w.end; continue;
    }
    if (code === 95) { const w = tryScanWordConstruct(s, i, mode); out.push(w.replacement); i = w.end; continue; }
    out.push(ch); i += 1;
  }
  return out.join('');
}

function redactFailClosed(text: string, emptyFallback: string, withheldFallback: string, limit: number, env?: NodeJS.ProcessEnv): string {
  if (!text || !text.trim()) return emptyFallback;
  const clean = stripAnsiEscapes(text, '\x01');
  const opts = env ? { processEnv: env } : undefined;
  const rawScan = redactFindingSpans(clean, opts);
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

const normArgv = (a: string): string => stripAnsiEscapes(a).replace(CTRL_RE, ' ').trim();

function consumeSecretArgvTail(args: readonly string[], idx: number, firstVal: string): number {
  let i = idx;
  let cur = stripOuterQuotes(firstVal.trim());
  if (!cur && i + 1 < args.length) {
    const nextArg = normArgv(args[i + 1]);
    if (nextArg && !looksLikeFlagOrUrl(nextArg)) { i += 1; cur = stripOuterQuotes(nextArg); }
    else return i;
  }
  const needsNext = cur.endsWith(':') || AUTH_SCHEMES.has(cur.toLowerCase()) || hasHeaderColonScheme(cur);
  if (!needsNext || i + 1 >= args.length) return i;
  const valArg = normArgv(args[i + 1]);
  if (!valArg || looksLikeFlagOrUrl(valArg)) return i;
  i += 1;
  let last = valArg;
  if (cur.endsWith(':') && AUTH_SCHEMES.has(stripOuterQuotes(valArg).toLowerCase()) && i + 1 < args.length) {
    const credArg = normArgv(args[i + 1]);
    if (credArg && !looksLikeFlagOrUrl(credArg)) { i += 1; last = credArg; }
  }
  while ((last.endsWith(',') || last.endsWith(';')) && i + 1 < args.length) {
    const nextArg = normArgv(args[i + 1]);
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
    const raw = stripAnsiEscapes(rawFiltered[i]);
    const norm = raw.replace(CTRL_RE, ' ').trim();
    if (norm === '-H' || SECRET_FLAG_NAME_RE.test(norm)) {
      sanitized.push(norm, '<REDACTED-ARG>');
      if (i + 1 < rawFiltered.length) { i += 1; i = consumeSecretArgvTail(rawFiltered, i, normArgv(rawFiltered[i])); }
      continue;
    }
    if (/^-H\s*=/s.test(norm)) { sanitized.push('-H=<REDACTED-ARG>'); i = consumeSecretArgvTail(rawFiltered, i, norm.replace(/^-H\s*=/s, '')); continue; }
    if (/^-H.+$/s.test(norm)) { sanitized.push('-H<REDACTED-ARG>'); i = consumeSecretArgvTail(rawFiltered, i, norm.slice(2)); continue; }
    const flagAssign = norm.match(SECRET_FLAG_ASSIGN_RE);
    if (flagAssign) {
      sanitized.push(`${flagAssign[1]}=<REDACTED-ARG>`);
      i = consumeSecretArgvTail(rawFiltered, i, flagAssign[2]);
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
