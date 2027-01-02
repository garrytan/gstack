/**
 * crew-local-types — durable state schema, safety caps, CLI flag parser and
 * input validation for Phase 1 local git-worktree lanes (`crew/bin/gstack-crew`).
 *
 * Phase 1 runs strictly on the local machine using `claude -p` or `codex exec`
 * inside isolated git worktrees; cloud task runners are rejected explicitly.
 */
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { resolveStateRoot, type StateRootEnv } from '../../lib/state-root';

export const CREW_STATE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_SPEND_CAP_USD = 10;
export const MAX_SPEND_CAP_USD = 10_000;
export const DEFAULT_TIMEOUT_SECONDS = 1800;
export const MAX_TIMEOUT_SECONDS = 21_600;
export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 16;

export const SUPPORTED_HARNESSES = ['claude', 'codex'] as const;
export type LocalHarness = (typeof SUPPORTED_HARNESSES)[number];

export type LaneStatus =
  | 'pending'
  | 'starting'
  | 'running'
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'crashed'
  | 'landed';

export type StopReason =
  | 'completed'
  | 'spend_cap'
  | 'timeout'
  | 'stopped'
  | 'crashed'
  | 'failed'
  | 'landed';

export interface ProcessIdentity {
  boot_id: string | null;
  start_token: string | null;
}

export interface LaneRecord {
  id: string;
  run_id: string;
  harness: LocalHarness;
  model: string | null;
  branch: string;
  base: string;
  worktree: string;
  planned: string[];
  prompt: string;
  allow_bash: string[];
  spend_cap_usd: number;
  spent_usd: number;
  spend_unknown: boolean;
  timeout_seconds: number;
  status: LaneStatus;
  stop_reason: StopReason | null;
  stop_detail: string | null;
  pid: number | null;
  pgid: number | null;
  pid_identity: ProcessIdentity | null;
  supervisor_pid: number | null;
  supervisor_identity: ProcessIdentity | null;
  supervisor_dedicated?: boolean;
  batch_id?: string | null;
  starting_owner_pid: number | null;
  starting_owner_identity: ProcessIdentity | null;
  session_id: string | null;
  attempts: number;
  /** The attempt whose early end `gstack-crew wait` has already reported. */
  told_attempt?: number;
  attempt_prior_spent_usd: number;
  attempt_log_offset: number;
  log_file: string;
  stderr_log_file: string;
  pr: number | null;
  head_sha: string | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  stopped_at: string | null;
  exit_code: number | null;
}

export interface CrewStateFile {
  schema_version: 1;
  repo_root: string;
  base: string;
  created_at: string;
  updated_at: string;
  cancelled_batches?: string[];
  captain?: { pid: number; identity: ProcessIdentity | null; harness?: LocalHarness; since: string; last_at: string };
  captain_sessions?: Array<{ id: string; harness?: LocalHarness; since: string; last_at: string }>;
  lanes: Record<string, LaneRecord>;
}

export interface LaneWorktreeInspect {
  exists: boolean;
  branch: string | null;
  head_sha: string | null;
  dirty: boolean;
}

export interface LaneStatusView {
  lane: LaneRecord;
  worktree: LaneWorktreeInspect;
  alive: boolean;
}

export interface LaneManifestEntry {
  lane: string;
  harness: LocalHarness;
  prompt: string;
  planned?: string[];
  branch?: string;
  model?: string;
  spend_cap?: number;
  timeout?: number;
  allow_bash?: string[];
}

export interface LaneStartOptions {
  repoRoot: string;
  stateDir: string;
  id: string;
  harness: LocalHarness;
  prompt: string;
  planned?: string[];
  branch?: string;
  base?: string;
  model?: string;
  spendCapUsd?: number;
  timeoutSeconds?: number;
  allowBash?: string[];
  detach?: boolean;
  takeOver?: boolean;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  crewBinPath?: string;
  signal?: AbortSignal;
  batchId?: string;
}

export interface LaneResumeOptions {
  repoRoot: string;
  stateDir: string;
  id: string;
  prompt?: string;
  spendCapUsd?: number;
  timeoutSeconds?: number;
  freshSession?: boolean;
  detach?: boolean;
  takeOver?: boolean;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  crewBinPath?: string;
  signal?: AbortSignal;
}

export interface LaneRunResult {
  lane: LaneRecord;
  exit_code: number | null;
  stopped_by_cap: boolean;
  detached: boolean;
}

const LANE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const CLOUD_HARNESS_RE = /(?:^|[-_])(?:cloud|web|remote)(?:$|[-_])|^(?:capy|background|hosted)$/i;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const SAFE_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class CrewValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CrewValidationError';
    this.code = code;
  }
}

export function generateRunId(): string {
  return crypto.randomBytes(6).toString('hex');
}

export function hasLane(lanes: Record<string, LaneRecord> | null | undefined, id: string): boolean {
  return Boolean(lanes) && Object.prototype.hasOwnProperty.call(lanes, id);
}

export function getLane(lanes: Record<string, LaneRecord> | null | undefined, id: string): LaneRecord | undefined {
  return hasLane(lanes, id) ? lanes![id] : undefined;
}

export function validateLaneId(id: string): string {
  const trimmed = id.trim();
  if (!LANE_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new CrewValidationError(
      'INVALID_LANE_ID',
      `lane id ${JSON.stringify(id)} must match ^[a-z0-9][a-z0-9._-]{0,62}$ and contain no '..'`,
    );
  }
  return trimmed;
}

export function validateHarness(raw: string): LocalHarness {
  const value = raw.trim().toLowerCase();
  if (value === 'claude' || value === 'codex') return value;
  if (CLOUD_HARNESS_RE.test(value)) {
    throw new CrewValidationError(
      'CLOUD_HARNESS_UNSUPPORTED',
      `harness ${JSON.stringify(raw)} is not supported in Phase 1: gstack-crew runs local git-worktree lanes only (use 'claude' or 'codex')`,
    );
  }
  throw new CrewValidationError(
    'UNKNOWN_HARNESS',
    `unknown harness ${JSON.stringify(raw)}; expected 'claude' or 'codex'`,
  );
}

export function validateCaps(spendCapUsd: number, timeoutSeconds: number): { spendCapUsd: number; timeoutSeconds: number } {
  if (!Number.isFinite(spendCapUsd) || spendCapUsd <= 0 || spendCapUsd > MAX_SPEND_CAP_USD) {
    throw new CrewValidationError(
      'INVALID_SPEND_CAP',
      `--spend-cap must be a finite number > 0 and <= ${MAX_SPEND_CAP_USD}, got ${spendCapUsd}`,
    );
  }
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
    throw new CrewValidationError(
      'INVALID_TIMEOUT',
      `--timeout must be between 1 and ${MAX_TIMEOUT_SECONDS} seconds, got ${timeoutSeconds}`,
    );
  }
  return {
    spendCapUsd: Math.round(spendCapUsd * 1e6) / 1e6,
    timeoutSeconds: Math.floor(timeoutSeconds),
  };
}

export function validateBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    /[\s~^:?*\\[\x00-\x1f]/.test(trimmed)
  ) {
    throw new CrewValidationError('INVALID_BRANCH', `invalid git branch name ${JSON.stringify(branch)}`);
  }
  return trimmed;
}

export function validateBaseRefSyntax(base: string): string {
  const trimmed = base.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    /[\s*?\\[\x00-\x1f]/.test(trimmed)
  ) {
    throw new CrewValidationError('INVALID_BASE', `invalid git base ref ${JSON.stringify(base)}`);
  }
  return trimmed;
}

export function validateModelId(model: string | null | undefined): string | null {
  if (model === undefined || model === null || model === '') return null;
  const trimmed = model.trim();
  if (!SAFE_MODEL_RE.test(trimmed)) {
    throw new CrewValidationError('INVALID_MODEL', `invalid model identifier ${JSON.stringify(model)}`);
  }
  return trimmed;
}

export function validateSessionId(sessionId: string | null | undefined): string | null {
  if (sessionId === undefined || sessionId === null || sessionId === '') return null;
  const trimmed = sessionId.trim();
  if (!SAFE_SESSION_RE.test(trimmed)) {
    throw new CrewValidationError('INVALID_SESSION_ID', `invalid session identifier ${JSON.stringify(sessionId)}`);
  }
  return trimmed;
}

export function repoStateSlug(repoRoot: string): string {
  const resolved = path.resolve(repoRoot);
  const base = path.basename(resolved).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 32) || 'repo';
  const hash = crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 8);
  return `${base}-${hash}`;
}

/** Durable state directory for this repo under GSTACK_STATE_ROOT (or an explicit override). */
export function resolveCrewStateDir(
  repoRoot: string,
  env: StateRootEnv = process.env,
  explicitStateDir?: string,
): string {
  if (explicitStateDir && explicitStateDir.trim()) return path.resolve(explicitStateDir.trim());
  return path.join(resolveStateRoot(env), 'crew-local', repoStateSlug(repoRoot));
}

export function stateFilePath(stateDir: string): string {
  return path.join(stateDir, 'state.json');
}

export function spendFilePath(stateDir: string): string {
  return path.join(stateDir, 'spend.json');
}

export function worktreesRootPath(stateDir: string): string {
  return path.join(stateDir, 'worktrees');
}

export function laneLogPath(stateDir: string, laneId: string, runId?: string): string {
  const suffix = runId ? `-${runId}` : '';
  return path.join(stateDir, 'logs', `${laneId}${suffix}.jsonl`);
}

export function laneStderrLogPath(stateDir: string, laneId: string, runId?: string): string {
  const suffix = runId ? `-${runId}` : '';
  return path.join(stateDir, 'logs', `${laneId}${suffix}.stderr.log`);
}

export function isActiveStatus(status: LaneStatus): boolean {
  return status === 'starting' || status === 'running';
}

export interface ParsedCliArgs {
  command: string;
  flags: Record<string, string>;
  multi: Record<string, string[]>;
  bools: Set<string>;
}

const CLI_BOOL_FLAGS = new Set([
  '--first', '--detach', '--all', '--finished', '--delete-branch', '--force',
  '--fresh-session', '--take-over', '--asked', '--workers', '--screen', '--no-screen', '--dry-run', '--json', '--help', '-h',
]);
const CLI_MULTI_FLAGS = new Set(['--planned', '--allow-bash']);
const CLI_COMMON_FLAGS = ['--repo', '--state-dir', '--json', '--help', '-h'] as const;
const CLI_ALLOWED_BY_CMD: Record<string, Set<string>> = {
  start: new Set([
    ...CLI_COMMON_FLAGS, '--lane', '--harness', '--prompt', '--prompt-file',
    '--planned', '--branch', '--base', '--model', '--spend-cap', '--timeout',
    '--allow-bash', '--detach', '--take-over', '--grace-ms',
  ]),
  captain: new Set([...CLI_COMMON_FLAGS, '--take-over', '--asked', '--workers']),
  limit: new Set([...CLI_COMMON_FLAGS, '--day', '--take-over']),
  wait: new Set([...CLI_COMMON_FLAGS, '--first']),
  backlog: new Set([...CLI_COMMON_FLAGS, '--board', '--take', '--done', '--cost', '--give-back', '--check', '--merged']),
  run: new Set([...CLI_COMMON_FLAGS, '--manifest', '--concurrency', '--base', '--take-over', '--grace-ms']),
  status: new Set([...CLI_COMMON_FLAGS, '--lane']),
  resume: new Set([
    ...CLI_COMMON_FLAGS, '--lane', '--prompt', '--prompt-file',
    '--spend-cap', '--timeout', '--fresh-session', '--detach', '--take-over', '--grace-ms',
  ]),
  stop: new Set([...CLI_COMMON_FLAGS, '--lane', '--all', '--take-over', '--grace-ms']),
  ready: new Set([...CLI_COMMON_FLAGS, '--lane', '--pr', '--screen', '--no-screen']),
  land: new Set([...CLI_COMMON_FLAGS, '--lane', '--pr', '--pin', '--dry-run']),
  clean: new Set([...CLI_COMMON_FLAGS, '--lane', '--finished', '--delete-branch', '--force']),
  _supervise: new Set([...CLI_COMMON_FLAGS, '--lane', '--base', '--grace-ms']),
};

/** Strict CLI parser supporting --flag=value and rejecting unrecognized flags per subcommand. */
export function parseCli(argv: string[]): ParsedCliArgs {
  const command = argv[0] ?? 'help';
  const flags: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  const bools = new Set<string>();
  const allowed = CLI_ALLOWED_BY_CMD[command];

  for (let i = 1; i < argv.length; i++) {
    const raw = argv[i]!;
    let arg = raw;
    let inlineVal: string | undefined;
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    if (eq !== -1) {
      arg = raw.slice(0, eq);
      inlineVal = raw.slice(eq + 1);
    }
    if (allowed && !allowed.has(arg)) {
      throw new CrewValidationError('USAGE', `unknown option ${JSON.stringify(arg)} for '${command}'`);
    }
    if (CLI_BOOL_FLAGS.has(arg)) {
      if (inlineVal !== undefined) {
        throw new CrewValidationError('USAGE', `boolean flag ${arg} does not take a value`);
      }
      bools.add(arg);
      continue;
    }
    if (!arg.startsWith('-')) {
      throw new CrewValidationError('USAGE', `unexpected positional argument ${JSON.stringify(arg)}`);
    }
    const val = inlineVal !== undefined ? inlineVal : argv[++i];
    if (val === undefined) {
      throw new CrewValidationError('USAGE', `option ${arg} requires a value`);
    }
    if (CLI_MULTI_FLAGS.has(arg)) (multi[arg] ??= []).push(val);
    else flags[arg] = val;
  }
  return { command, flags, multi, bools };
}
