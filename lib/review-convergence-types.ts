/** Shared review-finding types and the user's spending and time limits. */

export * from "./review-stop-policy";

export const FUTURE_CLOCK_SKEW_MS = 5_000;
export const OBJECTIVE_MAX_COST_ENV = "GSTACK_OBJECTIVE_MAX_COST_USD" as const;

export type StopDisposition = "implementation_rejected" | "temporarily_blocked" | "objective_invalidated";
export type FindingSeverity = "critical" | "high" | "medium" | "low" | "advisory";
export type FindingClassification = "substantive_blocker" | "cosmetic_advisory";
export type FindingStatus = "open" | "verified_closed" | "reopened" | "new_regression";
export type ReproducerType = "failing_regression_test" | "deterministic_command" | "trace_or_diff_proof" | "none";

export interface Evidence {
  revision_sha: string;
  reproducer_type: ReproducerType;
  reproducer_ref: string;
  verification_receipt: string;
}

export interface Finding {
  finding_id: string;
  root_cause_id: string;
  defect_fingerprint?: string | null;
  replaces_root_cause_id?: string | null;
  parent_root_cause_id?: string | null;
  split_from?: string | null;
  renamed_from?: string | null;
  classification: FindingClassification;
  severity: FindingSeverity;
  status: FindingStatus;
  is_regression: boolean;
  voice_class?: string | null;
  summary?: string;
  evidence: Evidence | null;
}

export interface PredecessorAttempt {
  pr_ref: string;
  head_sha: string;
  rounds_used: number;
  elapsed_wall_seconds: number;
  review_cost_usd: number;
  implementation_cost_usd: number;
  disposition: StopDisposition;
  preserved_reproducers: string[];
  closed_root_cause_ids?: string[];
  open_root_cause_ids_at_stop?: string[];
  stopped_at_utc: string;
}

export interface ShadowBranchRound {
  id: string; round_kind: "full" | "scoped"; head: string; tree: string; started_at: string; completed_at?: string;
  status: "in_progress" | "clean" | "issues_found" | "stopped"; blocking_open: string[];
  unlocated_blocking?: true; read_only?: true;
  out?: string; ledger?: string; last_activity_at?: string; superseded?: true;
  superseded_attempts?: Array<{ pass_id?: string; out?: string; ledger?: string; started_at?: string; at: string; reason: string }>;
}
export interface ShadowBranchStop {
  at: string; run?: string; head: string; tree: string; rounds: number; cap?: number; reason: string;
  unresolved_blockers: string[]; source: "stop" | "cap-refusal"; reversible_opt_out?: true; transient_refusal?: true; soft_stop_refusal?: true;
}

export interface ShadowBranchSummary {
  branch: string;
  slug: string;
  file: string;
  review_log: string;
  revision: { head: string; tree: string; wtree: string; dirty: boolean; branch: string; slug: string };
  rounds: number;
  full: number;
  records: ShadowBranchRound[];
  stops: ShadowBranchStop[];
  unresolved_blockers: string[];
  unconsumed_starts: readonly unknown[];
  evidence?: { valid: boolean; head: string; tree: string };
  carried_lineage_logs?: ReadonlyArray<{ branch: string; review_log_path: string; convergence_path: string }>;
  carried_costs?: { review_cost_usd: number; implementation_cost_usd: number; total_cost_usd: number; elapsed_wall_seconds: number };
  carried_record_ids?: readonly string[];
}

const isFinitePositive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
export const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
export const nonEmpty = (value: string | null | undefined): boolean => typeof value === "string" && value.trim().length > 0;

export function resolveExplicitCostCap(
  env: Record<string, string | undefined>,
  persistedMaxCost: number | null,
): { ok: true; maxCostUsd: number | null } | { ok: false; reason: string } {
  const raw = env[OBJECTIVE_MAX_COST_ENV];
  const envVal = typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : null;
  if (envVal !== null && !isFinitePositive(envVal)) return { ok: false, reason: "invalid_cost_env" };
  if (persistedMaxCost !== null && !isFinitePositive(persistedMaxCost)) return { ok: false, reason: "invalid_persisted_policy" };
  const cap = envVal !== null && persistedMaxCost !== null ? Math.min(envVal, persistedMaxCost) : (envVal ?? persistedMaxCost);
  return { ok: true, maxCostUsd: cap };
}

export function resolveExplicitElapsedCap(
  env: Record<string, string | undefined>,
  persistedMaxHours: number | null,
): { ok: true; maxHours: number | null; enforceRawWallClock: boolean } | { ok: false; reason: string } {
  const raw = env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS;
  const envVal = typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : null;
  if (envVal !== null && !isFinitePositive(envVal)) return { ok: false, reason: "invalid_elapsed_hours_env" };
  if (persistedMaxHours !== null && !isFinitePositive(persistedMaxHours)) return { ok: false, reason: "invalid_persisted_policy" };
  const maxHours = envVal !== null && persistedMaxHours !== null ? Math.min(envVal, persistedMaxHours) : (envVal ?? persistedMaxHours);
  return { ok: true, maxHours, enforceRawWallClock: envVal !== null || persistedMaxHours !== null || env.GSTACK_OBJECTIVE_ENFORCE_WALL_CLOCK === "1" };
}

