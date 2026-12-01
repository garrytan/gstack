/**
 * crew-local-types — durable state schema, safety caps and input validation
 * for Phase 1 local git-worktree lanes (`crew/bin/gstack-crew`).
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

export interface LaneRecord {
  id: string;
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
  supervisor_pid: number | null;
  session_id: string | null;
  attempts: number;
  log_file: string;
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
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  crewBinPath?: string;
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
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  crewBinPath?: string;
}

export interface LaneRunResult {
  lane: LaneRecord;
  exit_code: number | null;
  stopped_by_cap: boolean;
  detached: boolean;
}

const LANE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const CLOUD_HARNESS_RE = /(?:^|[-_])(?:cloud|web|remote)(?:$|[-_])|^(?:capy|background|hosted)$/i;

export class CrewValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CrewValidationError';
    this.code = code;
  }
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

export function laneLogPath(stateDir: string, laneId: string): string {
  return path.join(stateDir, 'logs', `${laneId}.jsonl`);
}

export function isActiveStatus(status: LaneStatus): boolean {
  return status === 'starting' || status === 'running';
}
