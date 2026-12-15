/**
 * Result codes, error context, and secret redaction for the deterministic
 * speculative merge validator CLI (bin/gstack-merge-train, lib/merge-train/*).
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
  | 'fix_input'
  | 'retry_after_sync'
  | 'retry_after_lock'
  | 'reconcile_required'
  | 'repair_required'
  | 'fallback_serial'
  | 'ask_human';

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

export const TRAIN_RESULT_CODES = {
  TRAIN_BINDING_MISMATCH: {
    anchor: 'train-binding-mismatch',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 1,
    summary: 'one or more fields of the 6-tuple cryptographic binding proof no longer match live repository state',
    fix: 'refresh base and candidate state, or land serially via gstack-ship-queue land --pr <n> --pin <live_head_sha>',
  },
  TRAIN_REQUIRED_CHECK_MISSING: {
    anchor: 'train-required-check-missing',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 1,
    summary: 'required Tier-A ruleset checks, Tier-B full-CI checks, or workflow runs are missing, red, or from the wrong integration',
    fix: 'wait for every required Tier-A and Tier-B check on the exact PR head to finish green and rerun',
  },
  TRAIN_SPEC_OUTCOME_UNKNOWN: {
    anchor: 'train-spec-outcome-unknown',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 0,
    summary: 'speculative validation outcome is unknown and cannot be promoted to pass',
    fix: 'fall back to serial landing via gstack-ship-queue land --pr <n> --pin <live_head_sha>',
  },
  TRAIN_RELEASE_BARRIER_ACTIVE: {
    anchor: 'train-release-barrier-active',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 1,
    summary: 'an eligible release PR holds the immutable serial release barrier',
    fix: 'wait for the release PR to land and clear its barrier, then rebuild downstream slots on the release commit',
  },
  TRAIN_WRITER_LOCK_HELD: {
    anchor: 'train-writer-lock-held',
    doc: 'docs/merge-train.md',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'retry_after_lock',
    max_retries: 1,
    summary: 'the single-writer land lock is already held or carries an unreconciled pending operation',
    fix: 'inspect the active lock owner or run gstack-merge-train reconcile before retrying',
  },
  TRAIN_MERGE_OUTCOME_UNKNOWN: {
    anchor: 'train-merge-outcome-unknown',
    doc: 'docs/merge-train.md',
    exit_code: 3,
    side_effects: 'lock_retained',
    recovery: 'reconcile_required',
    max_retries: 0,
    summary: 'a merge API call timed out or returned an ambiguous status; the lock was retained without expiry',
    fix: 'run gstack-merge-train reconcile with live PR and base-branch readback to settle or release the lock',
  },
  TRAIN_LANDED_TREE_MISMATCH: {
    anchor: 'train-landed-tree-mismatch',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'frozen',
    recovery: 'repair_required',
    max_retries: 0,
    summary: 'post-merge base tree SHA disagreed with the verified expected landed tree; standard freeze engaged',
    fix: 'land a verified repair PR, confirm post-merge tree parity, then run gstack-merge-train reconcile --clear-freeze --repair-sha <sha>',
  },
  TRAIN_IDENTITY_UNCERTAIN: {
    anchor: 'train-identity-uncertain',
    doc: 'docs/merge-train.md',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'fallback_serial',
    max_retries: 1,
    summary: 'check-run pagination, ruleset identity, or writer authority could not be proved completely',
    fix: 'fall back to serial landing until full paginated API responses and repository identity recover',
  },
  TRAIN_COMPUTE_CAP_EXCEEDED: {
    anchor: 'train-compute-cap-exceeded',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fallback_serial',
    max_retries: 0,
    summary: 'rolling speculative wasted compute exceeded the 25% cap across sustained speculative slots',
    fix: 'drain serially at depth 1 until rolling waste drops below 25% and underlying CI flakes are resolved',
  },
  TRAIN_ADMISSION_REFUSED: {
    anchor: 'train-admission-refused',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'candidate PR failed pre-admission safety checks (fork, draft, control-plane file, -merge overlap, or eviction ban)',
    fix: 'resolve the reported admission reason or route the PR through serial landing',
  },
  TRAIN_DUPLICATE_WRITER_DETECTED: {
    anchor: 'train-duplicate-writer-detected',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'frozen',
    recovery: 'ask_human',
    max_retries: 0,
    summary: 'an unauthorized writer attempted a merge transition while another sole protected writer is configured',
    fix: 'stop the extra writer immediately and reconcile the freeze record under the sole protected writer',
  },
  TRAIN_LOCK_FROZEN: {
    anchor: 'train-lock-frozen',
    doc: 'docs/merge-train.md',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'repair_required',
    max_retries: 0,
    summary: 'a standard spec-train freeze record is active; new speculative work is blocked until repair clears it',
    fix: 'complete a verified repair landing and clear the freeze via gstack-merge-train reconcile --clear-freeze --repair-sha <sha>',
  },
  TRAIN_SHADOW_DEPTH_EXCEEDED: {
    anchor: 'train-shadow-depth-exceeded',
    doc: 'docs/merge-train.md',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'bounded shadow mode caps speculative depth at 2; requested depth exceeds the shadow limit',
    fix: 'rerun with --max-depth 2 (or --max-depth 1); depth 3 is restricted to offline replay',
  },
  TRAIN_LIVE_MERGE_REFUSED: {
    anchor: 'train-live-merge-refused',
    doc: 'docs/merge-train.md',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'ask_human',
    max_retries: 0,
    summary: 'live merge execution is disabled in this zero-authority shadow build',
    fix: 'pass --shadow-only for bounded zero-write observation, or leave live merges on the existing serial writer',
  },
  TRAIN_POLICY_METHOD_MISMATCH: {
    anchor: 'train-policy-method-mismatch',
    doc: 'docs/merge-train.md',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'requested merge method disagrees with the history setting committed in .gstack/ship-policy.json on the base branch',
    fix: 'align --merge-method with .gstack/ship-policy.json, or pass --reconcile-method-override to record the explicit divergence in shadow mode',
  },
  TRAIN_CORPUS_INVALID: {
    anchor: 'train-corpus-invalid',
    doc: 'docs/merge-train.md',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'replay corpus or timeline input is unreadable, malformed JSON/NDJSON, or missing required fields',
    fix: 'verify the --corpus and --timeline file paths and JSON structure, then rerun replay',
  },
  TRAIN_USAGE: {
    anchor: 'train-usage',
    doc: 'docs/merge-train.md',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'invalid CLI subcommand, unknown flag, or missing required option',
    fix: 'run gstack-merge-train --help to inspect valid commands and flags',
  },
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

function truncatePreservingMarkers(text: string, limit = MAX_CAUSE_CHARS): string {
  if (text.length <= limit) return text;
  let cut = limit;
  const openIdx = text.lastIndexOf('<REDACTED', cut);
  if (openIdx !== -1) {
    const closeIdx = text.indexOf('>', openIdx);
    if (closeIdx === -1 || closeIdx >= cut) {
      cut = openIdx;
    }
  }
  return text.slice(0, cut).trimEnd();
}

/**
 * Redacts secrets on the FULL message first (so tokens straddling offset 400
 * are never truncated into unredacted prefixes), then normalizes whitespace
 * and truncates cleanly without splitting <REDACTED-...> markers.
 */
export function redactTrainCause(
  message: string,
  env?: NodeJS.ProcessEnv,
): string {
  if (!message || !message.trim()) return '(no detail)';
  const redacted = redactFindingSpans(message, env ? { processEnv: env } : undefined);
  if (redacted === null) return '(cause withheld: it could not be redacted safely)';
  const compact = redacted.replace(/\s+/g, ' ').trim();
  if (!compact) return '(no detail)';
  return truncatePreservingMarkers(compact, MAX_CAUSE_CHARS);
}

function shellQuoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Formats REPO_COMMANDS_NOT_ALLOWED fix echoing the caller's exact mode flags
 * (shell-quoted and fully redacted so CLI secrets never leak).
 */
export function formatRepoCommandsFix(
  callerFlags: readonly string[],
  env?: NodeJS.ProcessEnv,
): string {
  const preserved = callerFlags
    .filter((f) => f !== '--allow-repo-commands')
    .map(shellQuoteArg);
  const flagStr =
    preserved.length > 0
      ? `${preserved.join(' ')} --allow-repo-commands`
      : '--allow-repo-commands';
  const rawFix = `rerun with ${flagStr} to opt in to repository commands`;
  const redacted = redactFindingSpans(rawFix, env ? { processEnv: env } : undefined);
  return redacted ?? 'rerun with --allow-repo-commands to opt in to repository commands';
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
    const safeLines = [
      `command=${redactTrainCause(command, env)}`,
      `code=${code}`,
      `cause=${redactTrainCause(detail, env)}`,
    ].join('\n') + '\n';
    fs.writeFileSync(file, safeLines, { encoding: 'utf8', mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}

/** Builds a structured error envelope for stderr and --json channels. */
export function buildTrainErrorEnvelope(params: {
  readonly code: TrainEnvelopeCode;
  readonly context: Omit<TrainErrorContext, 'cause'> & { readonly cause: string };
  readonly fixOverride?: string;
  readonly callerFlags?: readonly string[];
  readonly writeTrace?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): TrainErrorEnvelope {
  const safeCause = redactTrainCause(params.context.cause, params.env);
  const safeFixOverride = params.fixOverride
    ? (redactFindingSpans(params.fixOverride, params.env ? { processEnv: params.env } : undefined) ??
        '(fix text withheld: could not be redacted safely)')
    : undefined;

  if (params.code === 'REPO_COMMANDS_NOT_ALLOWED') {
    const base = RESULT_CODES.REPO_COMMANDS_NOT_ALLOWED;
    const fix = safeFixOverride ?? formatRepoCommandsFix(params.callerFlags ?? [], params.env);
    return {
      schema_version: 1,
      ok: false,
      code: 'REPO_COMMANDS_NOT_ALLOWED',
      exit_code: 3,
      side_effects: 'none',
      recovery: 'ask_human',
      max_retries: 0,
      summary: base.summary,
      fix,
      doc: `${base.doc}#${base.anchor}`,
      context: { ...params.context, cause: safeCause },
    };
  }
  const entry = TRAIN_RESULT_CODES[params.code];
  const tracePath = params.writeTrace
    ? writeRedactedTrace(params.context.command, params.code, safeCause, params.env)
    : undefined;
  return {
    schema_version: 1,
    ok: false,
    code: params.code,
    exit_code: entry.exit_code,
    side_effects: entry.side_effects,
    recovery: entry.recovery,
    max_retries: entry.max_retries,
    summary: entry.summary,
    fix: safeFixOverride ?? entry.fix,
    doc: `${entry.doc}#${entry.anchor}`,
    context: { ...params.context, cause: safeCause },
    ...(tracePath ? { trace_path: tracePath } : {}),
  };
}

/** Formats one deterministic stderr line from a TrainErrorEnvelope. */
export function formatTrainErrorStderr(env: TrainErrorEnvelope): string {
  const vars = env.context.env_var_names.length > 0 ? env.context.env_var_names.join(',') : 'none';
  const parts = [
    `${env.code} (${env.context.command})`,
    `v=${env.context.version}`,
    `depth=${env.context.max_depth}`,
    `method=${env.context.merge_method}`,
    `shadow=${env.context.shadow_only}`,
    `env=[${vars}]`,
    `side_effects=${env.side_effects}`,
    `recovery=${env.recovery}`,
    `cause=${env.context.cause}`,
    `fix: ${env.fix}`,
    env.doc,
  ];
  if (env.trace_path) parts.push(`trace=${env.trace_path}`);
  return parts.join(' · ');
}
