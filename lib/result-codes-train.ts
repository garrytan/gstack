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
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXACT_REDACTED_RE = /^<REDACTED(?:-[^>\s]+)?>$/;
const NON_NL_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g;
const CTRL_RE = /[\x00-\x1f\x7f]+/g;

// Linear-time shell value matcher supporting concatenated quoted/unquoted pieces (incl. ""foo, ''foo, unclosed quotes).
const DQ_STR = String.raw`"(?:\\[\s\S]|[^"\\])*(?:"|$)`;
const SQ_STR = String.raw`'[^']*(?:'|$)`;
const SHELL_ESC_OR_CHAR = String.raw`\\[\s\S]|[^\s'"\\]`;
const SHELL_VAL = `(?:${DQ_STR}|${SQ_STR}|${SHELL_ESC_OR_CHAR})+`;

const SECRET_FLAG_CORE = '[A-Za-z0-9_-]*(?:token|secret|api[-_]?key|password|passwd|authorization|auth|cookie|bearer|header|pat|key)';
const SECRET_FLAG_NAME_RE = new RegExp(`^--?${SECRET_FLAG_CORE}$`, 'i');
const SECRET_FLAG_ASSIGN_RE = new RegExp(`^(--?${SECRET_FLAG_CORE})=(.*)$`, 'is');
const INLINE_ENV_ASSIGN_RE = /^([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?KEY|PRIVATE_?KEY|ACCESS_?KEY|PAT))=(.*)$/is;

// RFC 3986 bounded scheme (O(N) linear scan) + greedy authority up to final '@' so passwords containing '@' never leak.
const URL_CRED_RE = /([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s]+)@/gi;
const JSON_KEY_PAT = '[A-Za-z0-9_.-]*(?:authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-secret|api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|private[-_]?key|password|passwd|cookie|set-cookie|bearer|token|secret|pat)';
const JSON_SECRET_RE = new RegExp(`(["'])(${JSON_KEY_PAT})\\1(\\s*:\\s*)(${DQ_STR}|${SQ_STR})`, 'gi');
const ESC_JSON_SECRET_RE = new RegExp(`\\\\"(${JSON_KEY_PAT})\\\\"(\\s*:\\s*)\\\\"(?:\\\\\\\\[\\s\\S]|\\\\[^"\\\\]|[^"\\\\])*(?:\\\\"|$)`, 'gi');
const HDR_FLAG_VAL = `${SHELL_VAL}(?:(?<=:)[ \\t]+${SHELL_VAL})?`;
const SHORT_HEADER_FLAG_RE = new RegExp(`(^|[\\s;|&(])(-H)([ \\t]*=[ \\t]*|[ \\t]+|(?=\\S))(${HDR_FLAG_VAL})`, 'g');
const SECRET_FLAG_RE = new RegExp(`(^|[\\s;|&(])(--?${SECRET_FLAG_CORE})([ \\t]*=[ \\t]*|[ \\t]+)(${HDR_FLAG_VAL})`, 'gi');
const HDR_NAMES = 'authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-secret|cookie|set-cookie';
const QUOTED_HEADER_SQ_RE = new RegExp(`'(${HDR_NAMES})([ \\t]*:[ \\t]*)([^'\\r\\n]+)'`, 'gi');
const QUOTED_HEADER_DQ_RE = new RegExp(`"(${HDR_NAMES})([ \\t]*:[ \\t]*)((?:\\\\[\\s\\S]|[^"\\\\\\r\\n])+)"`, 'gi');
const HDR_CONT = String.raw`(?:\r?\n[ \t]+[^\r\n]*)*`;
const HEADER_SECRET_RE = new RegExp(
  `\\b(${HDR_NAMES})([ \\t]*:[ \\t]*)(?:(?:\\r?\\n[ \\t]*)+(${DQ_STR}|${SQ_STR}|[^\\r\\n]+)${HDR_CONT}|((?:${DQ_STR}|${SQ_STR}|[^\\r\\n'"])+)${HDR_CONT})`,
  'gi',
);
const INLINE_ENV_SECRET_RE = new RegExp(
  `\\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?KEY|PRIVATE_?KEY|ACCESS_?KEY|PAT))([ \\t]*=[ \\t]*)(${SHELL_VAL})`,
  'gi',
);
const BEARER_RE = new RegExp(`\\b(Bearer|Basic|token)[ \\t]+(${SHELL_VAL})`, 'gi');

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

function scrubTokenScopedCredentials(text: string): string {
  return text
    .replace(URL_CRED_RE, '$1<REDACTED-CRED>@')
    .replace(ESC_JSON_SECRET_RE, (_, k: string, sep: string) => `\\"${k}\\"` + sep + `\\"<REDACTED-HEADER>\\"`)
    .replace(JSON_SECRET_RE, (m, q: string, k: string, sep: string, v: string) =>
      (isExactRedacted(v) ? m : `${q}${k}${q}${sep}${q}<REDACTED-HEADER>${q}`))
    .replace(SHORT_HEADER_FLAG_RE, (m, lead: string, flag: string, sep: string, v: string) =>
      (isExactRedacted(v) ? m : `${lead}${flag}${sep.includes('=') ? '=' : sep.length > 0 ? ' ' : ''}<REDACTED-ARG>`))
    .replace(SECRET_FLAG_RE, (m, lead: string, flag: string, _sep: string, v: string) =>
      (isExactRedacted(v) ? m : `${lead}${flag}=<REDACTED-ARG>`))
    .replace(INLINE_ENV_SECRET_RE, (m, k: string, _sep: string, v: string) =>
      (isExactRedacted(v) ? m : `${k}=<REDACTED-ENV>`))
    .replace(BEARER_RE, (m, s: string, v: string) => (isExactRedacted(v) ? m : `${s} <REDACTED-TOKEN>`));
}

function scrubInlineCredentials(text: string): string {
  return scrubTokenScopedCredentials(text)
    .replace(QUOTED_HEADER_SQ_RE, (m, h: string, _sep: string, v: string) => (isExactRedacted(v) ? m : `'${h}: <REDACTED-HEADER>'`))
    .replace(QUOTED_HEADER_DQ_RE, (m, h: string, _sep: string, v: string) => (isExactRedacted(v) ? m : `"${h}: <REDACTED-HEADER>"`))
    .replace(HEADER_SECRET_RE, (_, h: string, _sep: string, nlVal: string | undefined, sameVal: string | undefined) => {
      const val = nlVal ?? sameVal ?? '';
      return isExactRedacted(val) ? `${h}: ${val.trim()}` : `${h}: <REDACTED-HEADER>`;
    });
}

function redactFailClosed(text: string, emptyFallback: string, withheldFallback: string, limit: number, env?: NodeJS.ProcessEnv): string {
  if (!text || !text.trim()) return emptyFallback;
  const opts = env ? { processEnv: env } : undefined;
  const rawScan = redactFindingSpans(text, opts);
  if (rawScan === null) return withheldFallback;
  // Scrub URL userinfo before turning NUL/control bytes into spaces, then strip control chars BEFORE secret scrubbing.
  const normCtrl = rawScan.replace(URL_CRED_RE, '$1<REDACTED-CRED>@').replace(NON_NL_CTRL_RE, ' ');
  const collapsed = scrubInlineCredentials(normCtrl).replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
  const finalScan = redactFindingSpans(scrubTokenScopedCredentials(collapsed), opts);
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
    const norm = raw.replace(NON_NL_CTRL_RE, ' ').trim();
    if (norm === '-H' || SECRET_FLAG_NAME_RE.test(norm)) {
      sanitized.push(norm, '<REDACTED-ARG>');
      if (i + 1 < rawFiltered.length) i += 1;
      continue;
    }
    if (/^-H=/s.test(norm)) { sanitized.push('-H=<REDACTED-ARG>'); continue; }
    if (/^-H.+$/s.test(norm)) { sanitized.push('-H<REDACTED-ARG>'); continue; }
    const flagAssign = norm.match(SECRET_FLAG_ASSIGN_RE);
    if (flagAssign) { sanitized.push(`${flagAssign[1]}=<REDACTED-ARG>`); continue; }
    const envAssign = norm.match(INLINE_ENV_ASSIGN_RE);
    if (envAssign) { sanitized.push(`${envAssign[1]}=<REDACTED-ENV>`); continue; }
    nonSecretRaw.push(raw);
    const r1 = redactFindingSpans(raw, opts);
    if (r1 === null) return bareFallback;
    const step = scrubInlineCredentials(r1.replace(URL_CRED_RE, '$1<REDACTED-CRED>@').replace(NON_NL_CTRL_RE, ' '));
    const r2 = redactFindingSpans(scrubTokenScopedCredentials(step.replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim()), opts);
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
