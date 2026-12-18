/**
 * Live default-ON convergence bridge between gstack's branch review dispatcher and
 * the deterministic convergence evaluator.
 *
 * Default mode is `convergence` (autonomously admits productive continuation rounds
 * without any numeric round-count cap or round-count approval while authoritative immutable
 * logs prove strict root-cause convergence, falling severity, zero regressions/reopenings/drift,
 * and remaining cumulative cost/elapsed budget). Reversible opt-out restores the hard 2-round cap
 * via GSTACK_REVIEW_CAP_MODE=fixed2, GSTACK_REVIEW_CONVERGENCE_PILOT=0,
 * GSTACK_REVIEW_CONVERGENCE_ROLLBACK=1, or `gstack-config set review_cap_mode fixed2`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "./spawn-sync";
import { evaluateConvergence } from "./review-convergence";
import { isAuthoritativeForChannel } from "./lab-provenance";
import { isReceiptStopPermanentWithLedger, isStopPermanentWithLedger } from "./review-convergence-voices";
import { collectMergedPredecessorAttempts, deriveAuthoritativeConvergenceInput, isPersistedRollbackActive, validatePersistedConvergenceState } from "./review-convergence-log";
import {
  CONVERGENCE_DISABLED_ENV,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_TOGGLE_ENV,
  DEFAULT_MAX_CUMULATIVE_COST_USD,
  TRANSIENT_OR_REVERSIBLE_REFUSAL_RE,
  computeActiveReviewSeconds,
  earliestRecordStartMs,
  isPreservedMachineLocalStopReason,
  isTransientOrReversibleStop,
  isTransientOrReversibleStopReason,
  resolveElapsedCapPolicy,
  type ConvergenceDecision,
  type DecisionPointInput,
  type ResolvedCapMode,
  type ShadowBranchLedger,
  type ShadowBranchStop,
  type ShadowBranchRound,
  type ShadowBranchSummary,
} from "./review-convergence-types";
import { receiptRuns } from "./ship-receipt";
import { resolveStateRoot } from "./state-root";
type Env = NodeJS.ProcessEnv;

export const REVIEW_CAP_MODE_ENV = "GSTACK_REVIEW_CAP_MODE";

/**
 * Legacy fixed two-round cap retained strictly for explicit opt-out (`fixed2` / rollback /
 * fail-closed config) and legacy migration history normalization. Live continuation under
 * default-ON convergence mode has ZERO numeric round cap and delegates solely to
 * `evaluateConvergence`.
 */
export const LEGACY_FIXED_ROUND_CAP = 2;

export interface ReviewCapModeResolution {
  mode: "convergence" | "fixed2";
  resolved: ResolvedCapMode;
  source: string;
  rollbackActive: boolean;
}

export interface ConvergencePolicyAuthority {
  capMode: ReviewCapModeResolution;
  allowsEvidenceGatedContinuation: boolean;
  /** null in default-ON convergence mode; LEGACY_FIXED_ROUND_CAP (2) only under explicit fixed2/rollback opt-out. */
  defaultMaxRounds: number | null;
  /** null in default-ON convergence mode; LEGACY_FIXED_ROUND_CAP (2) only under explicit fixed2/rollback opt-out. */
  defaultMaxFixRounds: number | null;
}

export interface StatelessContinuationDecision {
  allowed: boolean;
  step: "full" | "stop";
  reason: string;
  policy: ConvergencePolicyAuthority;
}

let cachedGstackVersion: string | null = null;

export function resolveGstackVersion(): string {
  if (cachedGstackVersion) return cachedGstackVersion;
  const gstackRoot = path.resolve(import.meta.dir, "..");
  try {
    const versionFile = path.join(gstackRoot, "VERSION");
    const st = fs.lstatSync(versionFile);
    if (st.isFile() && !st.isSymbolicLink() && st.size <= 1024) {
      const v = fs.readFileSync(versionFile, "utf8").trim();
      if (v) {
        cachedGstackVersion = v;
        return v;
      }
    }
  } catch {
    // Fall back to gstack checkout commit SHA below.
  }
  try {
    const r = spawnSync("git", ["-C", gstackRoot, "rev-parse", "--short=12", "HEAD"], {
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const sha = String(r.stdout ?? "").trim();
    if (r.status === 0 && sha) {
      cachedGstackVersion = sha;
      return sha;
    }
  } catch {
    // Best-effort version identification.
  }
  cachedGstackVersion = "unknown";
  return cachedGstackVersion;
}

export interface LiveConvergenceGateResult {
  allowed: boolean;
  optedOut: boolean;
  capMode: ReviewCapModeResolution;
  convergenceRound?: number;
  approvalId?: string;
  decision?: ConvergenceDecision;
  stopReasons: string[];
  reason: string;
  lines: string[];
}

export interface ActiveConvergenceGuardResult {
  allowed: boolean;
  reason?: string;
}

function readConfigKey(key: string, env: Env): { ok: true; value: string | null } | { ok: false; error: string } {
  const cfgPath = path.join(resolveStateRoot(env), "config.yaml");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(cfgPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { ok: true, value: null };
    return { ok: false, error: "config_unreadable" };
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > 1024 * 1024) {
    return { ok: false, error: "config_symlink_or_oversize" };
  }
  let raw = "";
  try {
    raw = fs.readFileSync(cfgPath, "utf8");
  } catch {
    return { ok: false, error: "config_unreadable" };
  }
  const prefix = `${key}:`;
  let lastVal: string | null = null;
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith(prefix)) continue;
    const val = line.slice(prefix.length).replace(/#.*$/, "").trim().replace(/^["']|["']$/g, "");
    lastVal = val || null;
  }
  return { ok: true, value: lastVal };
}

export function resolveReviewCapMode(env: Env = process.env): ReviewCapModeResolution {
  const rb = env[CONVERGENCE_ROLLBACK_ENV]?.trim().toLowerCase();
  if (rb === "1" || rb === "true" || rb === "yes") {
    return { mode: "fixed2", resolved: "rollback", source: "env:rollback", rollbackActive: true };
  }

  const disEnv = env[CONVERGENCE_DISABLED_ENV]?.trim().toLowerCase();
  if (disEnv === "1" || disEnv === "true" || disEnv === "yes") {
    return { mode: "fixed2", resolved: "pilot0", source: "env:disabled", rollbackActive: false };
  }

  const pilotEnv = env[CONVERGENCE_TOGGLE_ENV]?.trim().toLowerCase();
  if (pilotEnv === "0" || pilotEnv === "false" || pilotEnv === "off" || pilotEnv === "no") {
    return { mode: "fixed2", resolved: "pilot0", source: "env:pilot_off", rollbackActive: false };
  }

  const capEnv = env[REVIEW_CAP_MODE_ENV]?.trim().toLowerCase();
  if (capEnv) {
    if (capEnv === "fixed2") return { mode: "fixed2", resolved: "fixed2", source: "env:fixed2", rollbackActive: false };
    if (capEnv === "convergence") return { mode: "convergence", resolved: "env_convergence", source: "env:convergence", rollbackActive: false };
    return { mode: "fixed2", resolved: "invalid_fail_closed", source: "env:invalid_fail_closed", rollbackActive: false };
  }

  const cfgRes = readConfigKey("review_cap_mode", env);
  if (!cfgRes.ok) {
    return { mode: "fixed2", resolved: "invalid_fail_closed", source: "config:invalid_fail_closed", rollbackActive: false };
  }
  const cfgVal = cfgRes.value?.trim().toLowerCase();
  if (cfgVal) {
    if (cfgVal === "fixed2") return { mode: "fixed2", resolved: "config_fixed2", source: "config:fixed2", rollbackActive: false };
    if (cfgVal === "convergence") return { mode: "convergence", resolved: "config_convergence", source: "config:convergence", rollbackActive: false };
    return { mode: "fixed2", resolved: "invalid_fail_closed", source: "config:invalid_fail_closed", rollbackActive: false };
  }

  return { mode: "convergence", resolved: "default_on", source: "default", rollbackActive: false };
}

export function resolveConvergencePolicy(env: Env = process.env): ConvergencePolicyAuthority {
  const capMode = resolveReviewCapMode(env);
  const conv = capMode.mode === "convergence";
  return {
    capMode,
    allowsEvidenceGatedContinuation: conv,
    defaultMaxRounds: conv ? null : LEGACY_FIXED_ROUND_CAP,
    defaultMaxFixRounds: conv ? null : LEGACY_FIXED_ROUND_CAP,
  };
}

export function isConvergenceContinuationDecision(
  decision: Pick<ConvergenceDecision, "allow_continue" | "next_allowed_round">,
): boolean {
  return Boolean(
    decision.allow_continue
    && typeof decision.next_allowed_round === "number"
    && Number.isInteger(decision.next_allowed_round)
    && decision.next_allowed_round > LEGACY_FIXED_ROUND_CAP,
  );
}

export function isActiveConvergenceRoundRecord(rec: { convergence_mode?: boolean; convergence_round?: number }): boolean {
  return rec.convergence_mode === true
    || (typeof rec.convergence_round === "number" && rec.convergence_round > LEGACY_FIXED_ROUND_CAP);
}

export function evaluateStatelessContinuationPolicy(
  env: Env,
  args: { nextPass: number; blockingOpen?: boolean },
): StatelessContinuationDecision {
  const policy = resolveConvergencePolicy(env);
  if (!policy.allowsEvidenceGatedContinuation) {
    const why = policy.capMode.rollbackActive
      ? "convergence rollback is active; enforcing hard 2-round review cap"
      : `review_cap_mode=fixed2 (${policy.capMode.source}); enforcing hard 2-round review cap`;
    return { allowed: false, step: "stop", reason: why, policy };
  }
  let envCost = 0;
  for (const k of ["GSTACK_OBJECTIVE_LIST_COST_USD", "GSTACK_OBJECTIVE_COST_USD", "GSTACK_OBJECTIVE_CHARGED_COST_USD"] as const) {
    const raw = env[k];
    if (raw === undefined || raw.trim() === "") continue;
    const n = Number(raw.trim());
    if (!Number.isFinite(n) || n < 0) return { allowed: false, step: "stop", reason: `invalid ${k}; halting convergence continuation`, policy };
    if (n > envCost) envCost = n;
  }
  if (envCost >= DEFAULT_MAX_CUMULATIVE_COST_USD) {
    return { allowed: false, step: "stop", reason: `cumulative objective cost ($${envCost.toFixed(2)}) reached ceiling ($${DEFAULT_MAX_CUMULATIVE_COST_USD.toFixed(2)})`, policy };
  }
  const elapsedPolicy = resolveElapsedCapPolicy(env, null);
  if (!elapsedPolicy.ok) {
    return { allowed: false, step: "stop", reason: `invalid GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS; halting convergence continuation (${elapsedPolicy.reason})`, policy };
  }
  return {
    allowed: true,
    step: "full",
    reason: `convergence mode active (round ${args.nextPass}): evidence-gated continuation permitted pending immutable review-log verification at dispatch`,
    policy,
  };
}

export { TRANSIENT_OR_REVERSIBLE_REFUSAL_RE, isTransientOrReversibleStop, isTransientOrReversibleStopReason };

export function hasAuthoritativePriorStopLock(
  ledger: ShadowBranchLedger,
  stops: readonly ShadowBranchStop[],
  prBody?: string,
  isSupersededStop?: (s: ShadowBranchStop) => boolean,
  env: Env = process.env,
): boolean {
  if (ledger.external_prior_stop_locked === true) return true;
  const allStops = (ledger.stops.length > 0 ? ledger.stops : stops).filter((s) => isAuthoritativeForChannel(s, env));
  const authRounds = ledger.rounds.filter((r) => isAuthoritativeForChannel(r, env));
  const activeStop = (s: ShadowBranchStop): boolean =>
    isAuthoritativeForChannel(s, env) && isStopPermanentWithLedger(s, allStops, authRounds) && !(s.source === "cap-refusal" && isSupersededStop?.(s));
  if (stops.some(activeStop) || ledger.stops.some(activeStop)) return true;
  if (prBody && receiptRuns(prBody).some((r) => isAuthoritativeForChannel(r, env) && isReceiptStopPermanentWithLedger(r, allStops, authRounds))) return true;
  return false;
}

function findPredecessorPersistedRollback(env: Env, summary: ShadowBranchSummary, nowMs?: number): string | null {
  for (const pred of summary.carried_lineage_logs ?? []) {
    const p = isPersistedRollbackActive(env, summary.slug, pred.branch, nowMs);
    if (p.active) return p.reason ?? "persisted_rollback_active";
  }
  return null;
}

export function evaluateLiveConvergenceGate(
  cwd: string,
  env: Env,
  args: {
    summary: ShadowBranchSummary;
    ledger: ShadowBranchLedger;
    base?: string;
    prBody?: string;
    prNumber?: number | null;
    hostedError?: string;
    isSupersededStop?: (s: ShadowBranchStop) => boolean;
    postConvergenceNewHead?: boolean;
    requireNewCommitForOpenBlockers?: boolean;
    nowMs?: number;
  },
): LiveConvergenceGateResult {
  const capMode = resolveReviewCapMode(env);
  if (capMode.mode === "fixed2") {
    const why = capMode.rollbackActive
      ? "convergence rollback is active; enforcing hard 2-round review cap"
      : `review_cap_mode=fixed2 (${capMode.source}); enforcing hard 2-round review cap`;
    return {
      allowed: false,
      optedOut: true,
      capMode,
      stopReasons: [capMode.rollbackActive ? "rollback_active" : "fixed2_opt_out"],
      reason: why,
      lines: [],
    };
  }

  const { summary, ledger } = args;
  const persisted = isPersistedRollbackActive(env, summary.slug, summary.branch, args.nowMs);
  if (persisted.active) {
    return {
      allowed: false,
      optedOut: false,
      capMode,
      stopReasons: [persisted.reason ?? "persisted_rollback_active"],
      reason: `convergence fail-closed: ${persisted.reason ?? "persisted_rollback_active"}`,
      lines: [],
    };
  }
  const predRollbackReason = findPredecessorPersistedRollback(env, summary, args.nowMs);
  if (predRollbackReason) return { allowed: false, optedOut: false, capMode, stopReasons: [predRollbackReason], reason: `convergence fail-closed: predecessor ${predRollbackReason}`, lines: [] };

  if (args.hostedError) {
    return {
      allowed: false,
      optedOut: false,
      capMode,
      stopReasons: ["hosted_pr_history_unavailable"],
      reason: `convergence fail-closed: hosted PR history unavailable (${args.hostedError})`,
      lines: [],
    };
  }

  const priorStopLocked = hasAuthoritativePriorStopLock(ledger, summary.stops, args.prBody, args.isSupersededStop, env);
  if (priorStopLocked) {
    return {
      allowed: false,
      optedOut: false,
      capMode,
      stopReasons: ["stop_retroactive_unlock_forbidden"],
      reason: "convergence fail-closed: prior stop lock prohibits retroactive unlock (stop_retroactive_unlock_forbidden)",
      lines: [],
    };
  }

  const derived = deriveAuthoritativeConvergenceInput(cwd, env, {
    summary,
    ledger,
    base: args.base,
    persistedState: persisted.state,
    priorStopLocked: false,
    prNumber: args.prNumber,
    nowMs: args.nowMs,
  });
  if (!derived.ok || !derived.input) {
    return {
      allowed: false,
      optedOut: false,
      capMode,
      stopReasons: [derived.reason ?? "evidence_incomplete"],
      reason: `convergence fail-closed: ${derived.reason ?? "evidence_incomplete"}`,
      lines: [],
    };
  }

  const decision = evaluateConvergence(derived.input);
  if (isConvergenceContinuationDecision(decision)) {
    const sameUnfixedReviewedHead = args.requireNewCommitForOpenBlockers !== false
      && decision.dedup_summary.previous_deduped_open_count === 0
      && decision.dedup_summary.deduped_open_substantive_count > 0
      && (
        summary.revision.head === derived.input.current_head_sha
        || (Boolean(derived.input.current_tree_sha) && summary.revision.tree === derived.input.current_tree_sha)
      );
    if (sameUnfixedReviewedHead) {
      return {
        allowed: false,
        optedOut: false,
        capMode,
        decision,
        stopReasons: ["unfixed_blockers_on_reviewed_head"],
        reason: "convergence fail-closed: open blockers on reviewed HEAD must be fixed in a new commit before dispatching another pass",
        lines: [],
      };
    }
    const roundNum = decision.next_allowed_round!;
    return {
      allowed: true,
      optedOut: false,
      capMode,
      convergenceRound: roundNum,
      decision,
      stopReasons: [],
      reason: `convergence continuation admitted: round=${roundNum} decision=${decision.decision}`,
      lines: [
        `CONVERGENCE_CONTINUE: branch=${summary.branch} round=${roundNum} decision=${decision.decision} head=${summary.revision.head.slice(0, 12)} open_prev=${decision.dedup_summary.previous_deduped_open_count ?? "none"} open_now=${decision.dedup_summary.deduped_open_substantive_count}`,
      ],
    };
  }

  if (args.postConvergenceNewHead === true) {
    const admitted = evaluatePostConvergenceNewHeadAdmission(
      env,
      summary,
      capMode,
      decision,
      derived.input.rounds.at(-1),
      persisted.state,
      args.nowMs ?? Date.now(),
    );
    if (admitted) return admitted;
  }

  const stopCodes = decision.stop_reasons.length > 0 ? decision.stop_reasons.join(",") : decision.decision;
  return {
    allowed: false,
    optedOut: false,
    capMode,
    decision,
    stopReasons: decision.stop_reasons,
    reason: `convergence stopped (${decision.decision}: ${stopCodes})`,
    lines: [],
  };
}

function evaluatePostConvergenceNewHeadAdmission(
  env: Env,
  summary: ShadowBranchSummary,
  capMode: ReviewCapModeResolution,
  decision: ConvergenceDecision,
  latestRound: DecisionPointInput["rounds"][number] | undefined,
  persistedState: Record<string, unknown> | null,
  nowMs: number,
): LiveConvergenceGateResult | null {
  if (
    (decision.decision !== "converged_zero_blockers" && decision.decision !== "advisory_only_no_extra_pass")
    || decision.dedup_summary.deduped_open_substantive_count !== 0
  ) {
    return null;
  }
  const failStop = (stopReasons: string[], reason: string): LiveConvergenceGateResult => ({
    allowed: false,
    optedOut: false,
    capMode,
    decision,
    stopReasons,
    reason,
    lines: [],
  });
  const nextRound = Math.max(summary.rounds + 1, LEGACY_FIXED_ROUND_CAP + 1);
  const ceilingErr = checkActiveConvergenceCeilings(env, summary, persistedState, nextRound, nowMs);
  if (ceilingErr) {
    return failStop(
      [ceilingErr.includes("stop_retroactive_unlock_forbidden") ? "stop_retroactive_unlock_forbidden" : "active_convergence_ceiling_reached"],
      `convergence fail-closed: ${ceilingErr}`,
    );
  }
  if (!decision.gate_results.within_cost_ceiling) {
    return failStop(["objective_cost_ceiling_reached"], "convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached)");
  }
  if (!decision.gate_results.within_elapsed_ceiling) {
    return failStop(["objective_elapsed_time_ceiling_reached"], "convergence stopped (stop_objective_elapsed_ceiling: objective_elapsed_time_ceiling_reached)");
  }
  if (!decision.gate_results.zero_unresolved_critical) {
    return failStop(["unresolved_critical_defect"], "convergence stopped (stop_critical_defect: unresolved_critical_defect)");
  }
  if (!decision.gate_results.zero_serious_regressions) {
    return failStop(["serious_regression_detected"], "convergence stopped (stop_severe_regression: serious_regression_detected)");
  }
  if (!decision.gate_results.zero_scope_drift || latestRound?.scope_drift_detected === true) {
    return failStop(["material_scope_drift"], "convergence stopped (stop_scope_drift: material_scope_drift)");
  }
  if (latestRound?.risk_escalation_detected === true) {
    return failStop(["risk_escalation_detected"], "convergence stopped (stop_risk_escalation: risk_escalation_detected)");
  }
  return {
    allowed: true,
    optedOut: false,
    capMode,
    convergenceRound: nextRound,
    decision,
    stopReasons: [],
    reason: `post-convergence new-HEAD fix pass admitted (round=${nextRound}; prior pass clean blocking=0)`,
    lines: [
      `CONVERGENCE_CONTINUE: branch=${summary.branch} round=${nextRound} decision=post_convergence_new_head head=${summary.revision.head.slice(0, 12)}`,
    ],
  };
}

function checkActiveConvergenceCeilings(
  env: Env,
  summary: ShadowBranchSummary,
  persistedState: Record<string, unknown> | null,
  effectiveRound: number,
  nowMs: number,
  extraRecords?: readonly ShadowBranchRound[],
): string | null {
  const val = persistedState ? validatePersistedConvergenceState(persistedState, nowMs) : null;
  if (val && !val.ok) return `invalid persisted convergence state (${val.reason}); halting active convergence round`;
  const d = val ? val.data : null;
  if (d) {
    if (d.rollbackActive) return "persisted rollback_state.active=true; halting active convergence round";
    if (d.capMode === "fixed2") return "persisted pilot_config.review_cap_mode=fixed2; halting active convergence round";
    if (!d.pilotEnabled) return "persisted pilot_config.pilot_enabled=false; halting active convergence round";
    if (d.priorStopLocked) return "persisted lineage.prior_r171_stop_locked=true prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)";
    if (d.maxRounds !== null && effectiveRound > d.maxRounds) return `active convergence round ${effectiveRound} exceeds persisted max_rounds=${d.maxRounds}; halting active convergence round`;
  }
  let maxCost = d?.maxCost !== null && d?.maxCost !== undefined ? Math.min(DEFAULT_MAX_CUMULATIVE_COST_USD, d.maxCost) : DEFAULT_MAX_CUMULATIVE_COST_USD;
  let persistedMaxHours: number | null = d?.maxHours ?? null;
  let predStartedMs: number | null = null;
  const predStates: Record<string, unknown>[] = [];
  for (const pred of summary.carried_lineage_logs ?? []) {
    const predState = isPersistedRollbackActive(env, summary.slug, pred.branch, nowMs);
    if (predState.active) return `predecessor ${predState.reason ?? "persisted_rollback_active"}; halting active convergence round`;
    const predVal = predState.state ? validatePersistedConvergenceState(predState.state, nowMs) : null;
    if (predVal && !predVal.ok) return `invalid predecessor convergence state (${predVal.reason}); halting active convergence round`;
    if (predState.state) predStates.push(predState.state);
    if (predVal?.data) {
      if (predVal.data.capMode === "fixed2") return "predecessor persisted pilot_config.review_cap_mode=fixed2; halting active convergence round";
      if (!predVal.data.pilotEnabled) return "predecessor persisted pilot_config.pilot_enabled=false; halting active convergence round";
      if (predVal.data.priorStopLocked) return "predecessor persisted lineage.prior_r171_stop_locked=true prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)";
      if (predVal.data.maxRounds !== null && effectiveRound > predVal.data.maxRounds) return `active convergence round ${effectiveRound} exceeds predecessor persisted max_rounds=${predVal.data.maxRounds}; halting active convergence round`;
      if (predVal.data.maxCost !== null) maxCost = Math.min(maxCost, predVal.data.maxCost);
      if (predVal.data.maxHours !== null) persistedMaxHours = persistedMaxHours === null ? predVal.data.maxHours : Math.min(persistedMaxHours, predVal.data.maxHours);
      if (predVal.data.startedMs !== null) predStartedMs = predStartedMs === null ? predVal.data.startedMs : Math.min(predStartedMs, predVal.data.startedMs);
    }
  }
  const mergedPreds = collectMergedPredecessorAttempts([...predStates, persistedState], new Date(nowMs).toISOString(), false);
  if (!mergedPreds.ok) return `invalid merged predecessor attempts (${mergedPreds.reason}); halting active convergence round`;
  const dedupPredCost = mergedPreds.preds.reduce((a, p) => a + p.review_cost_usd + p.implementation_cost_usd, 0);
  const dedupPredWall = mergedPreds.preds.reduce((a, p) => a + p.elapsed_wall_seconds, 0);
  const elapsedPolicy = resolveElapsedCapPolicy(env, persistedMaxHours);
  if (!elapsedPolicy.ok) return "invalid GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS; halting active convergence round";
  const maxHours = elapsedPolicy.maxHours;
  let envCost = 0;
  for (const k of ["GSTACK_OBJECTIVE_LIST_COST_USD", "GSTACK_OBJECTIVE_COST_USD", "GSTACK_OBJECTIVE_CHARGED_COST_USD"] as const) {
    const raw = env[k];
    if (raw === undefined || raw.trim() === "") continue;
    const n = Number(raw.trim());
    if (!Number.isFinite(n) || n < 0) return `invalid ${k}; halting active convergence round`;
    if (n > envCost) envCost = n;
  }
  const cRev = summary.carried_costs?.review_cost_usd ?? 0, cImpl = summary.carried_costs?.implementation_cost_usd ?? 0, cWall = summary.carried_costs?.elapsed_wall_seconds ?? 0;
  const curRev = Math.max(d?.curRev ?? 0, d?.roundsRevUsd ?? 0) + cRev;
  const curImpl = Math.max(d?.curImpl ?? 0, d?.roundsImplUsd ?? 0) + cImpl;
  const totalCost = Math.max(envCost, dedupPredCost + curRev + curImpl);
  if (totalCost >= maxCost) {
    return `cumulative objective cost ($${totalCost.toFixed(2)}) reached ceiling ($${maxCost.toFixed(2)}); halting active convergence round`;
  }
  const effStartedMs = d?.startedMs !== null && d?.startedMs !== undefined ? (predStartedMs !== null ? Math.min(d.startedMs, predStartedMs) : d.startedMs) : predStartedMs;
  const liveWall = elapsedPolicy.enforceRawWallClock && effStartedMs !== null ? Math.max(0, Math.round((nowMs - effStartedMs) / 1000)) : 0;
  const allRecords = (extraRecords?.length ? [...summary.records, ...extraRecords] : summary.records).filter((r) => isAuthoritativeForChannel(r, env));
  const carriedIdSet = new Set(summary.carried_record_ids ?? []);
  const localRecords = carriedIdSet.size > 0 ? allRecords.filter((r) => !carriedIdSet.has(r.id)) : allRecords;
  const earliestRec = earliestRecordStartMs(allRecords, nowMs);
  const recWall = elapsedPolicy.enforceRawWallClock ? Math.max(0, Math.round((nowMs - earliestRec) / 1000)) : computeActiveReviewSeconds(allRecords, nowMs);
  const localRecWall = computeActiveReviewSeconds(localRecords, nowMs);
  const totalWall = Math.max(liveWall, dedupPredWall + Math.max(recWall, Math.max(d?.curWall ?? 0, localRecWall) + cWall));
  if (totalWall >= maxHours * 3600) {
    return `cumulative objective elapsed time (${totalWall}s) reached ceiling (${maxHours}h); halting active convergence round`;
  }
  return null;
}

export function checkActiveConvergenceGuard(
  cwd: string,
  env: Env,
  args: {
    summary: ShadowBranchSummary;
    ledger?: ShadowBranchLedger;
    prBody?: string;
    isSupersededStop?: (s: ShadowBranchStop) => boolean;
    effectiveRound: number;
    cleanUnchangedTree: boolean;
    externalStopLocked?: boolean;
    hostedError?: string;
    extraRecords?: readonly ShadowBranchRound[];
    nowMs?: number;
  },
): ActiveConvergenceGuardResult {
  if (args.externalStopLocked) {
    return {
      allowed: false,
      reason: "prior PR stop lock prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)",
    };
  }
  if (args.ledger && hasAuthoritativePriorStopLock(args.ledger, args.summary.stops, args.prBody, args.isSupersededStop, env)) {
    return {
      allowed: false,
      reason: "prior local/PR stop lock prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)",
    };
  }
  const guardStops = args.summary.stops.length >= (args.ledger?.stops?.length ?? 0) ? args.summary.stops : args.ledger!.stops;
  const preservedSameHeadStop = guardStops.findLast(
    s =>
      isAuthoritativeForChannel(s, env)
      && (s.head === args.summary.revision.head || (Boolean(args.summary.revision.tree) && s.tree === args.summary.revision.tree))
      && isPreservedMachineLocalStopReason(s.reason)
      && !(args.isSupersededStop?.(s)),
  );
  if (preservedSameHeadStop) {
    return {
      allowed: false,
      reason: preservedSameHeadStop.reason,
    };
  }
  if (args.hostedError) {
    return {
      allowed: false,
      reason: `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${args.hostedError})`,
    };
  }
  const policy = resolveConvergencePolicy(env);
  if (!policy.allowsEvidenceGatedContinuation) {
    return {
      allowed: false,
      reason: policy.capMode.rollbackActive
        ? "convergence rollback is active; halting active convergence round"
        : `review_cap_mode=fixed2 (${policy.capMode.source}); halting active convergence round`,
    };
  }

  const persisted = isPersistedRollbackActive(env, args.summary.slug, args.summary.branch, args.nowMs);
  if (persisted.active) {
    const why = persisted.reason ?? "persisted_rollback_active";
    return {
      allowed: false,
      reason: why === "persisted_state_corrupt_json"
        ? "persisted convergence corrupt state (persisted_state_corrupt_json); halting active convergence round"
        : `persisted convergence rollback/corrupt state (${why}); halting active convergence round`,
    };
  }

  const ceilingErr = checkActiveConvergenceCeilings(env, args.summary, persisted.state, args.effectiveRound, args.nowMs ?? Date.now(), args.extraRecords);
  if (ceilingErr) {
    return { allowed: false, reason: ceilingErr };
  }

  if (!args.cleanUnchangedTree) {
    return {
      allowed: false,
      reason: `working tree changed during active convergence round ${args.effectiveRound} (${args.summary.revision.head.slice(0, 12)}/${args.summary.revision.wtree.slice(0, 12)})`,
    };
  }

  return { allowed: true };
}
