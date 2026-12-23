/**
 * The user's explicit spending and elapsed-time limits for a review objective, and the prior stop locks
 * that no later round may lift. Nothing here counts rounds.
 */
import { isAuthoritativeForChannel } from "./lab-provenance";
import { collectMergedPredecessorAttempts, readPersistedReviewState, validatePersistedConvergenceState } from "./review-convergence-log";
import {
  computeActiveReviewSeconds,
  earliestRecordStartMs,
  isTransientOrReversibleStop,
  isTransientOrReversibleStopReason,
  OBJECTIVE_MAX_COST_ENV,
  resolveExplicitCostCap,
  resolveExplicitElapsedCap,
  type ShadowBranchRound,
  type ShadowBranchSummary
} from "./review-convergence-types";
type Env = NodeJS.ProcessEnv;

export { isTransientOrReversibleStop, isTransientOrReversibleStopReason };

const COST_READINGS = ["GSTACK_OBJECTIVE_LIST_COST_USD", "GSTACK_OBJECTIVE_COST_USD", "GSTACK_OBJECTIVE_CHARGED_COST_USD"] as const;

/** A set spending limit never stops a review because the cost is unknown; the pass says so instead. */
export function unreadCostNote(env: Env, summary: ShadowBranchSummary): string | null {
  if (COST_READINGS.some((k) => env[k]?.trim())) return null;
  const limited = Boolean(env[OBJECTIVE_MAX_COST_ENV]?.trim()) || [summary.branch, ...(summary.carried_lineage_logs ?? []).map((p) => p.branch)].some((branch) => {
    const saved = readPersistedReviewState(env, summary.slug, branch).state;
    const val = saved ? validatePersistedConvergenceState(saved, Date.now()) : null;
    return Boolean(val?.ok && val.data.maxCost !== null);
  });
  return limited
    ? "SPENDING_LIMIT_NOT_ENFORCED: the cost of these reviews cannot be read, so the spending limit set for them cannot stop them. If someone is there to answer, ask them once in this run whether to go on; otherwise go on."
    : null;
}

export function checkSpendCeilings(
  env: Env,
  summary: ShadowBranchSummary,
  extraRecords: readonly ShadowBranchRound[] = [],
  nowMs: number = Date.now(),
): string | null {
  const persisted = readPersistedReviewState(env, summary.slug, summary.branch, nowMs);
  if (persisted.unreadable) return `invalid persisted convergence state (${persisted.reason ?? "unknown"})`;
  const persistedState = persisted.state;
  const val = persistedState ? validatePersistedConvergenceState(persistedState, nowMs) : null;
  if (val && !val.ok) return `invalid persisted convergence state (${val.reason}); halting active convergence round`;
  const d = val ? val.data : null;
  if (d) {
    if (d.priorStopLocked) return "persisted lineage.prior_r171_stop_locked=true prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)";
  }
  let persistedMaxCost: number | null = d?.maxCost ?? null;
  let persistedMaxHours: number | null = d?.maxHours ?? null;
  let predStartedMs: number | null = null;
  let predListCost = d?.listCost ?? 0;
  const predStates: Record<string, unknown>[] = [];
  for (const pred of summary.carried_lineage_logs ?? []) {
    const predState = readPersistedReviewState(env, summary.slug, pred.branch, nowMs);
    if (predState.unreadable) return `predecessor ${predState.reason ?? "persisted_state_unreadable"}; halting active convergence round`;
    const predVal = predState.state ? validatePersistedConvergenceState(predState.state, nowMs) : null;
    if (predVal && !predVal.ok) return `invalid predecessor convergence state (${predVal.reason}); halting active convergence round`;
    if (predState.state) predStates.push(predState.state);
    if (predVal?.data) {
      if (predVal.data.priorStopLocked) return "predecessor persisted lineage.prior_r171_stop_locked=true prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)";
      if (predVal.data.maxCost !== null) persistedMaxCost = persistedMaxCost === null ? predVal.data.maxCost : Math.min(persistedMaxCost, predVal.data.maxCost);
      if (predVal.data.maxHours !== null) persistedMaxHours = persistedMaxHours === null ? predVal.data.maxHours : Math.min(persistedMaxHours, predVal.data.maxHours);
      if (predVal.data.startedMs !== null) predStartedMs = predStartedMs === null ? predVal.data.startedMs : Math.min(predStartedMs, predVal.data.startedMs);
      if (predVal.data.listCost > predListCost) predListCost = predVal.data.listCost;
    }
  }
  const mergedPreds = collectMergedPredecessorAttempts([...predStates, persistedState], new Date(nowMs).toISOString(), false);
  if (!mergedPreds.ok) return `invalid merged predecessor attempts (${mergedPreds.reason}); halting active convergence round`;
  const dedupPredCost = mergedPreds.preds.reduce((a, p) => a + p.review_cost_usd + p.implementation_cost_usd, 0);
  const dedupPredWall = mergedPreds.preds.reduce((a, p) => a + p.elapsed_wall_seconds, 0);
  const costPolicy = resolveExplicitCostCap(env, persistedMaxCost);
  if (!costPolicy.ok) {
    return costPolicy.reason === "invalid_persisted_policy"
      ? "invalid persisted convergence state (invalid_persisted_policy); halting active convergence round"
      : "invalid GSTACK_OBJECTIVE_MAX_COST_USD; halting active convergence round";
  }
  const elapsedPolicy = resolveExplicitElapsedCap(env, persistedMaxHours);
  if (!elapsedPolicy.ok) {
    return elapsedPolicy.reason === "invalid_persisted_policy"
      ? "invalid persisted convergence state (invalid_persisted_policy); halting active convergence round"
      : "invalid GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS; halting active convergence round";
  }
  const cRev = summary.carried_costs?.review_cost_usd ?? 0, cImpl = summary.carried_costs?.implementation_cost_usd ?? 0, cWall = summary.carried_costs?.elapsed_wall_seconds ?? 0;
  if (costPolicy.maxCostUsd !== null) {
    let envCost = 0;
    for (const k of COST_READINGS) {
      const raw = env[k];
      if (raw === undefined || raw.trim() === "") continue;
      const n = Number(raw.trim());
      if (!Number.isFinite(n) || n < 0) return `invalid ${k}; halting active convergence round`;
      if (n > envCost) envCost = n;
    }
    const curRev = Math.max(d?.curRev ?? 0, d?.roundsRevUsd ?? 0) + cRev;
    const curImpl = Math.max(d?.curImpl ?? 0, d?.roundsImplUsd ?? 0) + cImpl;
    const spent = Math.max(envCost, dedupPredCost + curRev + curImpl, predListCost);
    const totalCost = Math.max(spent, Number(spent.toFixed(6)));
    if (totalCost >= costPolicy.maxCostUsd) {
      return `spending limit reached: cumulative objective cost ($${totalCost.toFixed(2)}) reached ceiling ($${costPolicy.maxCostUsd.toFixed(2)}), the limit set for these reviews`;
    }
  }
  if (elapsedPolicy.maxHours !== null) {
    const effStartedMs = d?.startedMs !== null && d?.startedMs !== undefined ? (predStartedMs !== null ? Math.min(d.startedMs, predStartedMs) : d.startedMs) : predStartedMs;
    const liveWall = elapsedPolicy.enforceRawWallClock && effStartedMs !== null ? Math.max(0, Math.round((nowMs - effStartedMs) / 1000)) : 0;
    const allRecords = [...summary.records, ...extraRecords].filter((r) => isAuthoritativeForChannel(r, env));
    const carriedIdSet = new Set(summary.carried_record_ids ?? []);
    const localRecords = carriedIdSet.size > 0 ? allRecords.filter((r) => !carriedIdSet.has(r.id)) : allRecords;
    const earliestRec = earliestRecordStartMs(allRecords, nowMs);
    const recWall = elapsedPolicy.enforceRawWallClock ? Math.max(0, Math.round((nowMs - earliestRec) / 1000)) : computeActiveReviewSeconds(allRecords, nowMs);
    const localRecWall = computeActiveReviewSeconds(localRecords, nowMs);
    const totalWall = Math.max(liveWall, dedupPredWall + Math.max(recWall, Math.max(d?.curWall ?? 0, localRecWall) + cWall));
    if (totalWall >= elapsedPolicy.maxHours * 3600) {
      return `time limit reached: cumulative objective elapsed time (${totalWall}s) reached ceiling (${elapsedPolicy.maxHours}h), the limit set for these reviews`;
    }
  }
  return null;
}
