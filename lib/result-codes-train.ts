/**
 * Result codes, structured error envelopes, and fail-closed secret redaction
 * for the deterministic speculative merge-train planner and replay engine.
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
  readonly anchor: string;
  readonly doc: 'docs/merge-train.md';
  readonly exit_code: TrainExitCode;
  readonly side_effects: TrainSideEffects;
  readonly recovery: TrainRecovery;
  readonly max_retries: number;
  readonly summary: string;
  readonly fix: string;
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
    'a standard spec-train freeze record is active; new speculative work is blocked until repair clears it',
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
  readonly version: string;
  readonly command: string;
  readonly max_depth: number;
  readonly merge_method: 'merge' | 'squash';
  readonly shadow_only: boolean;
  readonly authority_mode: 'read_only_replay' | 'shadow_zero_merge_authority' | 'serial_fallback';
  readonly env_var_names: readonly string[];
  readonly cause: string;
}

export interface TrainErrorEnvelope {
  readonly schema_version: 1;
  readonly ok: false;
  readonly code: TrainEnvelopeCode;
  readonly exit_code: TrainExitCode;
  readonly side_effects: TrainSideEffects;
  readonly recovery: TrainRecovery;
  readonly max_retries: number;
  readonly summary: string;
  readonly fix: string;
  readonly doc: string;
  readonly context: TrainErrorContext;
  readonly trace_path?: string;
}

const MAX_CAUSE_CHARS = 400;
const MAX_COMMAND_CHARS = 160;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXACT_REDACTED_RE = /^<REDACTED(?:-[^>\s]+)?>$/;
const SECRET_FLAG_NAME_RE = /^(?:-H|--?(?:token|secret|api[-_]?key|password|passwd|auth|authorization|cookie|bearer|header|pat|key))$/i;
const SECRET_FLAG_ASSIGN_RE = /^(--?(?:token|secret|api[-_]?key|password|passwd|auth|authorization|cookie|bearer|header|pat|key))=(.*)$/is;
const INLINE_ENV_ASSIGN_RE = /^([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?KEY|PRIVATE_?KEY|PAT))=(.*)$/is;
const SECRET_FLAG_RE = /(--?(?:token|secret|api[-_]?key|password|passwd|auth|authorization|cookie|bearer|header|pat|key))(?:\s*=\s*|\s+)((?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s'"])+)/gi;
const URL_CRED_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;
const HEADER_SECRET_RE = /\b(authorization|x-api-key|x-auth-token|cookie|set-cookie)\s*:\s*([^\r\n'"]+)/gi;
const INLINE_ENV_SECRET_RE = /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_?KEY|PRIVATE_?KEY|PAT))\s*=\s*((?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s'"])+)/gi;
const BEARER_RE = /\b(Bearer|Basic|token)\s+([^\s'"]+)/gi;
const CTRL_RE = /[\x00-\x1f\x7f]+/g;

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

const isExactRedacted = (v: string): boolean => EXACT_REDACTED_RE.test(v.trim());

function scrubInlineCredentials(text: string): string {
  return text
    .replace(URL_CRED_RE, '$1<REDACTED-CRED>@')
    .replace(HEADER_SECRET_RE, (_, h: string, v: string) => (isExactRedacted(v) ? `${h}: ${v}` : `${h}: <REDACTED-HEADER>`))
    .replace(SECRET_FLAG_RE, (_, f: string, v: string) => (isExactRedacted(v) ? `${f}=${v}` : `${f}=<REDACTED-ARG>`))
    .replace(INLINE_ENV_SECRET_RE, (_, k: string, v: string) => (isExactRedacted(v) ? `${k}=${v}` : `${k}=<REDACTED-ENV>`))
    .replace(BEARER_RE, (_, s: string, v: string) => (isExactRedacted(v) ? `${s} ${v}` : `${s} <REDACTED-TOKEN>`));
}

function redactFailClosed(text: string, emptyFallback: string, withheldFallback: string, limit: number, env?: NodeJS.ProcessEnv): string {
  if (!text || !text.trim()) return emptyFallback;
  const redactedFirst = redactFindingSpans(text, env ? { processEnv: env } : undefined);
  if (redactedFirst === null) return withheldFallback;
  const scrubbed = scrubInlineCredentials(redactedFirst);
  const redacted = redactFindingSpans(scrubbed, env ? { processEnv: env } : undefined);
  if (redacted === null) return withheldFallback;
  const compact = redacted.replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
  return compact ? truncatePreservingMarkers(compact, limit) : emptyFallback;
}

/** Redacts secrets on the full cause before whitespace normalization and truncation. */
export function redactTrainCause(message: string, env?: NodeJS.ProcessEnv): string {
  return redactFailClosed(message, '(no detail)', '(cause withheld: it could not be redacted safely)', MAX_CAUSE_CHARS, env);
}

/** Redacts CLI command strings fail-closed (URL userinfo, secret flag values, bearer tokens, env secrets). */
export function redactTrainCommand(command: string, env?: NodeJS.ProcessEnv): string {
  return redactFailClosed(command, '(unknown)', '(command withheld: it could not be redacted safely)', MAX_COMMAND_CHARS, env);
}

function shellQuoteArg(arg: string): string {
  return /^[A-Za-z0-9_./:=+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Formats REPO_COMMANDS_NOT_ALLOWED fix echoing caller flags (redacted raw before quoting, fail-closed). */
export function formatRepoCommandsFix(callerFlags: readonly string[], env?: NodeJS.ProcessEnv): string {
  const bareFallback = 'rerun with --allow-repo-commands to opt in to repository commands';
  const rawFiltered = callerFlags.filter((f) => f !== '--allow-repo-commands');
  if (rawFiltered.length === 0) return bareFallback;
  const preScan = redactFindingSpans(rawFiltered.join('\n'), env ? { processEnv: env } : undefined);
  if (preScan === null) return bareFallback;

  const sanitized: string[] = [];
  for (let i = 0; i < rawFiltered.length; i++) {
    const raw = rawFiltered[i];
    if (SECRET_FLAG_NAME_RE.test(raw)) {
      sanitized.push(raw);
      if (i + 1 < rawFiltered.length) {
        sanitized.push('<REDACTED-ARG>');
        i += 1;
      }
      continue;
    }
    const flagAssign = raw.match(SECRET_FLAG_ASSIGN_RE);
    if (flagAssign) {
      sanitized.push(`${flagAssign[1]}=<REDACTED-ARG>`);
      continue;
    }
    const envAssign = raw.match(INLINE_ENV_ASSIGN_RE);
    if (envAssign) {
      sanitized.push(`${envAssign[1]}=<REDACTED-ENV>`);
      continue;
    }
    const r1 = redactFindingSpans(raw, env ? { processEnv: env } : undefined);
    if (r1 === null) return bareFallback;
    const r2 = redactFindingSpans(scrubInlineCredentials(r1), env ? { processEnv: env } : undefined);
    if (r2 === null) return bareFallback;
    sanitized.push(shellQuoteArg(r2.replace(CTRL_RE, ' ').trim()));
  }
  const joined = `rerun with ${sanitized.join(' ')} --allow-repo-commands to opt in to repository commands`;
  return redactFailClosed(joined, bareFallback, bareFallback, MAX_CAUSE_CHARS, env);
}

/** Writes a redacted diagnostic trace under resolveStateRoot() with 0600 permissions. */
export function writeRedactedTrace(
  command: string,
  code: TrainEnvelopeCode,
  detail: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    const dir = path.join(resolveStateRoot(env), 'merge-train', 'traces');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const uniq = `${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    const file = path.join(dir, `${stamp}-${uniq}-${code.toLowerCase()}.log`);
    const safeLines = `command=${redactTrainCommand(command, env)}\ncode=${code}\ncause=${redactTrainCause(detail, env)}\n`;
    fs.writeFileSync(file, safeLines, { encoding: 'utf8', mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}

/** Builds a structured, fail-closed redacted error envelope for stderr and --json channels. */
export function buildTrainErrorEnvelope(params: {
  readonly code: TrainEnvelopeCode;
  readonly context: Omit<TrainErrorContext, 'cause'> & { readonly cause: string };
  readonly fixOverride?: string;
  readonly callerFlags?: readonly string[];
  readonly writeTrace?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): TrainErrorEnvelope {
  const safeCommand = redactTrainCommand(params.context.command, params.env);
  const safeCause = redactTrainCause(params.context.cause, params.env);
  const safeVersion = redactTrainCommand(params.context.version, params.env);
  const safeEnvNames = params.context.env_var_names.map((n) => {
    if (!ENV_NAME_RE.test(n)) return '<REDACTED-ENV-NAME>';
    const checked = redactFindingSpans(n, params.env ? { processEnv: params.env } : undefined);
    return checked === n ? n : '<REDACTED-ENV-NAME>';
  });
  const safeContext: TrainErrorContext = {
    ...params.context,
    version: safeVersion,
    command: safeCommand,
    env_var_names: safeEnvNames,
    cause: safeCause,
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
      doc: `${base.doc}#${base.anchor}`, context: safeContext,
      ...(tracePath ? { trace_path: tracePath } : {}),
    };
  }
  const codeEntry = TRAIN_RESULT_CODES[params.code];
  return {
    schema_version: 1, ok: false, code: params.code, exit_code: codeEntry.exit_code,
    side_effects: codeEntry.side_effects, recovery: codeEntry.recovery, max_retries: codeEntry.max_retries,
    summary: codeEntry.summary, fix: safeFixOverride ?? codeEntry.fix,
    doc: `${codeEntry.doc}#${codeEntry.anchor}`, context: safeContext,
    ...(tracePath ? { trace_path: tracePath } : {}),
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
