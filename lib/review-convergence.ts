/**
 * review-convergence — deterministic, anti-hindsight convergence evaluator for
 * evidence-gated, reversible review continuation.
 *
 * Strict invariants:
 * - Accepts only evidence observable at decision_timestamp_utc (anti-hindsight lock).
 * - Permission to continue review (allow_continue) never implies permission to ship (can_ship).
 * - Zero default heuristic ceilings (no default round cap, cost cap, elapsed cap, or ratio-based
 *   auto-rollback to fixed2); explicit caller-supplied spending or elapsed limits remain honored.
 * - Crossing the $1,000 list-USD audit threshold emits a non-stopping async advisory signal only.
 * - Severity trend, reopened findings, and regressions surface as non-blocking advisory_signals,
 *   while open blockers (can_ship=false), closures_not_greater_than_new, unresolved_critical_defect,
 *   material_scope_drift, and exact-head/evidence/lineage/anti-hindsight checks remain fail-closed.
 */
import { collectPriorVoiceClasses, computeMatchedVoiceTrend, isFirstTimeVoiceFinding, type CanonicalVoiceClass, type TrendRootCause } from "./review-convergence-voices";
import {
  CONVERGENCE_DISABLED_ENV,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_SCHEMA_VERSION,
  CONVERGENCE_SCHEMA_VERSION_V2,
  CONVERGENCE_TOGGLE_ENV,
  DEFAULT_ASYNC_AUDIT_THRESHOLD_LIST_USD,
  FUTURE_CLOCK_SKEW_MS,
  emptyDedupSummary,
  emptyGateResults,
  evaluateAsyncAuditSignal,
  hasForbiddenHindsightKey,
  nonEmpty,
  parseIsoUtcMs,
  sortedUnique,
  type AsyncAuditHook,
  type AsyncAuditSignal,
  type ConvergenceDecision,
  type DecisionAction,
  type DecisionPointInput,
  type DedupSummary,
  type Evidence,
  type FindingClassification,
  type FindingSeverity,
  type FindingStatus,
  type GateResults,
  type ObjectiveTotals,
  type PilotPolicyConfig,
  type ReproducerType,
  type RollbackDecision,
  type RollbackEvaluationInput,
  type RoundSnapshot,
  type StopDisposition,
  type TrajectoryClass,
} from "./review-convergence-types";

export * from "./review-convergence-types";

const SEVERITY_RANK: Record<FindingSeverity, number> = { advisory: 0, low: 1, medium: 2, high: 3, critical: 4 };
const VALID_CLASSIFICATIONS: ReadonlySet<FindingClassification> = new Set(["substantive_blocker", "cosmetic_advisory"]);
const VALID_SEVERITIES: ReadonlySet<FindingSeverity> = new Set(["critical", "high", "medium", "low", "advisory"]);
const VALID_STATUSES: ReadonlySet<FindingStatus> = new Set(["open", "verified_closed", "reopened", "new_regression"]);
const VALID_REPRODUCER_TYPES: ReadonlySet<ReproducerType> = new Set(["failing_regression_test", "deterministic_command", "trace_or_diff_proof"]);
const OPEN_STATUSES: ReadonlySet<FindingStatus> = new Set(["open", "reopened", "new_regression"]);
const NO_RATIONALE_DECISIONS: ReadonlySet<DecisionAction> = new Set(["allow_normal_r2", "allow_autonomous_r3", "allow_converging_continue", "converged_zero_blockers", "advisory_only_no_extra_pass"]);
const NUM_EPS = 1e-6;

export function isConvergencePilotEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const dis = env[CONVERGENCE_DISABLED_ENV]?.trim().toLowerCase();
  if (dis === "1" || dis === "true" || dis === "yes") return false;
  const pilot = env[CONVERGENCE_TOGGLE_ENV]?.trim().toLowerCase();
  if (pilot === "0" || pilot === "false" || pilot === "off" || pilot === "no") return false;
  const cap = env.GSTACK_REVIEW_CAP_MODE?.trim().toLowerCase();
  if (cap && cap !== "convergence") return false;
  return true;
}

export function isRollbackEnvActive(env: Record<string, string | undefined> = process.env): boolean {
  const rb = env[CONVERGENCE_ROLLBACK_ENV]?.trim().toLowerCase();
  return rb === "1" || rb === "true" || rb === "yes";
}

export function buildPilotPolicyConfig(
  overrides: Partial<PilotPolicyConfig> = {},
  env: Record<string, string | undefined> = process.env,
): PilotPolicyConfig {
  const pilotEnabled = overrides.pilot_enabled !== undefined ? overrides.pilot_enabled : isConvergencePilotEnabled(env);
  const envRollback = isRollbackEnvActive(env);
  const capEnv = env.GSTACK_REVIEW_CAP_MODE?.trim().toLowerCase();
  const capMode: "convergence" | "fixed2" = overrides.review_cap_mode ?? (capEnv && capEnv !== "convergence" ? "fixed2" : "convergence");
  const baseRollback = overrides.rollback_state ?? { active: false, triggered_at_utc: null, triggered_reasons: [], reverted_to_policy: pilotEnabled ? "pilot_active" : "hard_two_round_cap" };
  const rollbackActive = Boolean(baseRollback.active) || envRollback;
  const rollbackReasons = envRollback ? sortedUnique([...(baseRollback.triggered_reasons ?? []), "rollback_env_active"]) : [...(baseRollback.triggered_reasons ?? [])];
  return {
    pilot_enabled: pilotEnabled,
    toggle_env_var: CONVERGENCE_TOGGLE_ENV,
    review_cap_mode: capMode,
    pilot_activated_at_utc: overrides.pilot_activated_at_utc ?? null,
    max_rounds: null,
    max_cumulative_cost_usd: overrides.max_cumulative_cost_usd ?? null,
    max_cumulative_elapsed_hours: overrides.max_cumulative_elapsed_hours ?? null,
    async_audit_threshold_list_usd: overrides.async_audit_threshold_list_usd === undefined ? DEFAULT_ASYNC_AUDIT_THRESHOLD_LIST_USD : overrides.async_audit_threshold_list_usd,
    rollback_state: { active: rollbackActive, triggered_at_utc: baseRollback.triggered_at_utc ?? null, triggered_reasons: rollbackReasons, reverted_to_policy: rollbackActive || !pilotEnabled || capMode === "fixed2" ? "hard_two_round_cap" : "pilot_active" },
  };
}

function checkAntiHindsight(input: DecisionPointInput): boolean {
  if (hasForbiddenHindsightKey(input)) return false;
  const decisionMs = parseIsoUtcMs(input.decision_timestamp_utc);
  if (decisionMs === null) return false;
  if (input.lineage?.objective_started_at_utc !== undefined) {
    const startMs = parseIsoUtcMs(input.lineage.objective_started_at_utc);
    if (startMs === null || startMs > decisionMs + FUTURE_CLOCK_SKEW_MS) return false;
  }
  for (const p of input.lineage?.predecessor_attempts ?? []) {
    const stopMs = parseIsoUtcMs(p?.stopped_at_utc);
    if (stopMs === null || stopMs > decisionMs + FUTURE_CLOCK_SKEW_MS) return false;
  }
  for (const round of input.rounds ?? []) {
    const evalMs = parseIsoUtcMs(round?.evaluated_at_utc);
    if (evalMs === null || evalMs > decisionMs + FUTURE_CLOCK_SKEW_MS) return false;
  }
  if (input.captain_authorization) {
    const authMs = parseIsoUtcMs(input.captain_authorization.authorized_at_utc);
    if (authMs === null || authMs > decisionMs + FUTURE_CLOCK_SKEW_MS) return false;
  }
  return true;
}

function computeObjectiveTotals(input: DecisionPointInput): ObjectiveTotals {
  const preds = input.lineage?.predecessor_attempts ?? [];
  const rounds = input.rounds ?? [];
  let predRounds = 0;
  let predWall = 0;
  let predReview = 0;
  let predImpl = 0;
  const chain: string[] = [];
  for (const p of preds) {
    predRounds += typeof p?.rounds_used === "number" && Number.isFinite(p.rounds_used) && p.rounds_used >= 0 ? p.rounds_used : Number.NaN;
    predWall += typeof p?.elapsed_wall_seconds === "number" && Number.isFinite(p.elapsed_wall_seconds) && p.elapsed_wall_seconds >= 0 ? p.elapsed_wall_seconds : Number.NaN;
    predReview += typeof p?.review_cost_usd === "number" && Number.isFinite(p.review_cost_usd) && p.review_cost_usd >= 0 ? p.review_cost_usd : Number.NaN;
    predImpl += typeof p?.implementation_cost_usd === "number" && Number.isFinite(p.implementation_cost_usd) && p.implementation_cost_usd >= 0 ? p.implementation_cost_usd : Number.NaN;
    chain.push(p.pr_ref);
  }
  chain.push(input.lineage.current_pr_ref);
  let roundReview = 0;
  let roundImpl = 0;
  for (const r of rounds) {
    if (r?.round_review_cost_usd !== undefined && r.round_review_cost_usd !== null) {
      roundReview = typeof r.round_review_cost_usd === "number" && Number.isFinite(r.round_review_cost_usd) && r.round_review_cost_usd >= 0
        ? roundReview + r.round_review_cost_usd
        : Number.NaN;
    }
    if (r?.round_implementation_cost_usd !== undefined && r.round_implementation_cost_usd !== null) {
      roundImpl = typeof r.round_implementation_cost_usd === "number" && Number.isFinite(r.round_implementation_cost_usd) && r.round_implementation_cost_usd >= 0
        ? roundImpl + r.round_implementation_cost_usd
        : Number.NaN;
    }
  }
  const linReview = input.lineage.current_pr_review_cost_usd;
  const linImpl = input.lineage.current_pr_implementation_cost_usd;
  const curReview = typeof linReview === "number" && Number.isFinite(linReview) && linReview >= 0 ? Math.max(linReview, roundReview) : Number.NaN;
  const curImpl = typeof linImpl === "number" && Number.isFinite(linImpl) && linImpl >= 0 ? Math.max(linImpl, roundImpl) : Number.NaN;
  const linList = input.lineage.objective_list_cost_usd;
  const objListCost = linList === undefined || linList === null ? 0 : (typeof linList === "number" && Number.isFinite(linList) && linList >= 0 ? linList : Number.NaN);
  const totalWall = predWall + input.lineage.current_pr_elapsed_wall_seconds;
  const totalReview = predReview + curReview;
  const totalImpl = predImpl + curImpl;
  const totalCost = Math.max(totalReview + totalImpl, objListCost);
  return {
    objective_id: input.lineage.objective_id,
    predecessor_count: preds.length,
    objective_total_rounds: predRounds + rounds.length,
    objective_elapsed_wall_seconds: totalWall,
    objective_elapsed_hours: Math.round((totalWall / 3600) * 1e6) / 1e6,
    objective_total_review_cost_usd: Math.round(totalReview * 1e6) / 1e6,
    objective_total_implementation_cost_usd: Math.round(totalImpl * 1e6) / 1e6,
    objective_total_cost_usd: Math.round(totalCost * 1e6) / 1e6,
    lineage_chain: chain,
  };
}

type DedupedRootCause = TrendRootCause;

interface RoundDedup {
  rawSubstantive: number;
  cosmeticAdvisory: number;
  byRootCause: Map<string, DedupedRootCause>;
  byAlias: Map<string, DedupedRootCause>;
  openCount: number;
  openHigh: number;
  maxSeverityRank: number;
  weightedSeverity: number;
  unresolvedCritical: number;
  seriousRegression: number;
  invalidEnum: boolean;
}

function dedupRoundSubstantive(round: RoundSnapshot, isV2 = false, priorVoices: Set<CanonicalVoiceClass> | null = null): RoundDedup {
  const byRootCause = new Map<string, DedupedRootCause>();
  const byAlias = new Map<string, DedupedRootCause>();
  const aliasToKey = new Map<string, string>();
  let rawSubstantive = 0, cosmeticAdvisory = 0, invalidEnum = false;
  for (const f of round.findings ?? []) {
    if (!f || !nonEmpty(f.finding_id) || !nonEmpty(f.root_cause_id) || !VALID_CLASSIFICATIONS.has(f.classification) || !VALID_SEVERITIES.has(f.severity) || !VALID_STATUSES.has(f.status) || (f.is_regression !== undefined && typeof f.is_regression !== "boolean")) {
      invalidEnum = true; continue;
    }
    if (f.classification === "cosmetic_advisory") {
      if (f.severity !== "advisory" || f.is_regression === true || f.status === "new_regression") { invalidEnum = true; continue; }
      if (OPEN_STATUSES.has(f.status)) cosmeticAdvisory += 1;
      continue;
    }
    if (f.severity === "advisory") { invalidEnum = true; continue; }
    rawSubstantive += 1;
    const isOpen = OPEN_STATUSES.has(f.status), isReg = Boolean(f.is_regression) || f.status === "new_regression", rank = SEVERITY_RANK[f.severity], fFirstTime = isOpen && isFirstTimeVoiceFinding(f, priorVoices);
    const fp = typeof f.defect_fingerprint === "string" && f.defect_fingerprint.trim() ? `fp:${f.defect_fingerprint.trim().toLowerCase()}` : null;
    const aliasVals = [f.replaces_root_cause_id, f.parent_root_cause_id, f.split_from, f.renamed_from].filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
    const rcId = fp ?? aliasVals[0] ?? f.root_cause_id.trim();
    const fAliases = [...new Set([rcId, f.root_cause_id.trim(), ...(fp ? [fp] : []), ...aliasVals])];
    const matchedKeys = [...new Set(fAliases.map((a) => aliasToKey.get(a)).filter((k): k is string => typeof k === "string" && byRootCause.has(k)))];
    const targetKey = matchedKeys[0] ?? rcId;
    let existing = byRootCause.get(targetKey);
    for (const otherKey of matchedKeys.slice(1)) {
      const other = byRootCause.get(otherKey);
      if (!other || !existing) continue;
      for (const a of other.aliases) { existing.aliases.add(a); aliasToKey.set(a, targetKey); }
      if (other.is_open) {
        existing.allOpenFromFirstTimeVoice = existing.is_open ? Boolean(existing.allOpenFromFirstTimeVoice) && Boolean(other.allOpenFromFirstTimeVoice) : Boolean(other.allOpenFromFirstTimeVoice);
        if (!existing.is_open || other.max_rank > existing.max_rank) { existing.max_severity = other.max_severity; existing.max_rank = other.max_rank; }
        existing.is_open = true; existing.verified_closed = false;
      } else if (!existing.is_open && other.max_rank > existing.max_rank) { existing.max_severity = other.max_severity; existing.max_rank = other.max_rank; }
      if (other.reopened) existing.reopened = true;
      if (other.is_regression) existing.is_regression = true;
      byRootCause.delete(otherKey);
    }
    if (!existing) {
      existing = { root_cause_id: targetKey, is_open: isOpen, verified_closed: f.status === "verified_closed" && !isOpen, reopened: f.status === "reopened", max_severity: f.severity, max_rank: rank, is_regression: isOpen && isReg, aliases: new Set(fAliases), allOpenFromFirstTimeVoice: fFirstTime };
      byRootCause.set(targetKey, existing);
    } else if (isOpen) {
      for (const a of fAliases) existing.aliases.add(a);
      existing.allOpenFromFirstTimeVoice = existing.is_open ? Boolean(existing.allOpenFromFirstTimeVoice) && fFirstTime : fFirstTime;
      if (!existing.is_open || rank > existing.max_rank) { existing.max_severity = f.severity; existing.max_rank = rank; }
      existing.is_open = true; existing.verified_closed = false;
      if (f.status === "reopened") existing.reopened = true;
      if (isReg) existing.is_regression = true;
    } else {
      for (const a of fAliases) existing.aliases.add(a);
      if (!existing.is_open && rank > existing.max_rank) { existing.max_severity = f.severity; existing.max_rank = rank; }
    }
    for (const a of existing.aliases) aliasToKey.set(a, targetKey);
  }

  let openCount = 0;
  let openHigh = 0;
  let maxSeverityRank = 0;
  let weightedSeverity = 0;
  let unresolvedCritical = 0;
  let seriousRegression = 0;
  for (const rc of byRootCause.values()) {
    for (const a of rc.aliases) byAlias.set(a, rc);
    if (!rc.is_open) continue;
    openCount += 1;
    if (rc.max_severity === "high") openHigh += 1;
    if (rc.max_rank > maxSeverityRank) maxSeverityRank = rc.max_rank;
    weightedSeverity += rc.max_rank;
    if (rc.max_severity === "critical") unresolvedCritical += 1;
    if (rc.is_regression && (rc.max_severity === "high" || rc.max_severity === "critical" || (!isV2 && rc.max_severity === "medium"))) {
      seriousRegression += 1;
    }
  }
  return {
    rawSubstantive,
    cosmeticAdvisory,
    byRootCause,
    byAlias,
    openCount,
    openHigh,
    maxSeverityRank,
    weightedSeverity,
    unresolvedCritical,
    seriousRegression,
    invalidEnum,
  };
}

function hasValidEvidence(e: Evidence | null | undefined): boolean {
  return Boolean(
    e &&
      nonEmpty(e.revision_sha) &&
      VALID_REPRODUCER_TYPES.has(e.reproducer_type) &&
      nonEmpty(e.reproducer_ref) &&
      nonEmpty(e.verification_receipt),
  );
}

function checkLineageViolations(input: DecisionPointInput, totals: ObjectiveTotals): string[] {
  const reasons: string[] = [];
  const rounds = input.rounds ?? [];
  const lineageNums: unknown[] = [input.lineage.current_pr_review_cost_usd, input.lineage.current_pr_implementation_cost_usd, input.lineage.current_pr_elapsed_wall_seconds];
  if (input.lineage.objective_list_cost_usd !== undefined && input.lineage.objective_list_cost_usd !== null) lineageNums.push(input.lineage.objective_list_cost_usd);
  let nonIntegerRounds = false;
  for (const p of input.lineage.predecessor_attempts ?? []) {
    if (typeof p.rounds_used !== "number" || !Number.isInteger(p.rounds_used) || p.rounds_used < 0) nonIntegerRounds = true;
    lineageNums.push(p.rounds_used, p.elapsed_wall_seconds, p.review_cost_usd, p.implementation_cost_usd);
  }
  for (const r of rounds) {
    if (r?.round_review_cost_usd !== undefined && r.round_review_cost_usd !== null) lineageNums.push(r.round_review_cost_usd);
    if (r?.round_implementation_cost_usd !== undefined && r.round_implementation_cost_usd !== null) lineageNums.push(r.round_implementation_cost_usd);
  }
  const claimed = input.lineage.claimed_cumulative_rounds;
  const claimedCost = input.lineage.claimed_cumulative_cost_usd;
  const claimedWall = input.lineage.claimed_cumulative_elapsed_wall_seconds;
  if (claimed !== undefined && claimed !== null && (typeof claimed !== "number" || !Number.isInteger(claimed) || claimed < 0)) nonIntegerRounds = true;
  if (nonIntegerRounds || lineageNums.some((n) => typeof n !== "number" || !Number.isFinite(n) || n < 0)) reasons.push("invalid_lineage_metrics");
  if (rounds.length === 0 || !rounds.every((r, idx) => r?.round_number === idx + 1)) reasons.push("counter_reset_detected");
  if (typeof claimed === "number" && Number.isFinite(claimed) && claimed < totals.objective_total_rounds) reasons.push("counter_reset_detected");
  if (typeof claimedCost === "number" && Number.isFinite(claimedCost) && claimedCost + NUM_EPS < totals.objective_total_cost_usd) reasons.push("cost_reset_detected");
  if (typeof claimedWall === "number" && Number.isFinite(claimedWall) && claimedWall + NUM_EPS < totals.objective_elapsed_wall_seconds) reasons.push("elapsed_reset_detected");
  if (totals.predecessor_count > 0 || Boolean(input.lineage.prior_stopped_attempt_exists)) {
    if (!nonEmpty(input.lineage.supersedes_ref)) reasons.push("missing_supersedes_lineage");
    if (
      input.lineage.material_redesign_declared !== true ||
      !nonEmpty(input.lineage.material_redesign_rationale) ||
      !nonEmpty(input.lineage.architectural_delta_summary)
    ) {
      reasons.push("missing_material_redesign");
    }
    const inherited = new Set(input.lineage.inherited_reproducers ?? []);
    const missingRepro = (input.lineage.predecessor_attempts ?? []).some((p) =>
      (p.preserved_reproducers ?? []).some((r) => !inherited.has(r)),
    );
    if (missingRepro) reasons.push("missing_inherited_reproducers");
  }
  return reasons;
}

interface RoundAnalysis {
  curDedup: RoundDedup;
  prevDedup: RoundDedup | null;
  dedupSummary: DedupSummary;
  missingEvidence: boolean;
  staleEvidenceSha: boolean;
  unaccountedPriorBlocker: boolean;
  invalidFindingEnum: boolean;
  severityEscalated: boolean;
  trendNewSubstantive: number;
  trendOpenCount: number;
  trendMaxSeverityRank: number;
  trendWeightedSeverity: number;
}

function normPriorKey(k: unknown): string {
  const s = typeof k === "string" ? k.trim() : "";
  return s.toLowerCase().startsWith("fp:") ? `fp:${s.slice(3).trim().toLowerCase()}` : s;
}

function analyzeRounds(rounds: RoundSnapshot[], predecessors: Array<{ closed_root_cause_ids?: string[] }> = [], isV2 = false): RoundAnalysis {
  const currentRound = rounds[rounds.length - 1]!;
  const prevRound = rounds.length >= 2 ? rounds[rounds.length - 2]! : null;
  const priorVoices = collectPriorVoiceClasses(rounds);
  const curDedup = dedupRoundSubstantive(currentRound, isV2, priorVoices);
  const prevDedup = prevRound ? dedupRoundSubstantive(prevRound, isV2) : null;

  let invalidFindingEnum = curDedup.invalidEnum || Boolean(prevDedup?.invalidEnum);
  let unaccountedPriorBlocker = false;
  let missingEvidence = false;
  let staleEvidenceSha = false;
  const previouslyClosed = new Set<string>();
  for (const p of predecessors) for (const k of p?.closed_root_cause_ids ?? []) { const nk = normPriorKey(k); if (nk) previouslyClosed.add(nk); }
  let priorOpen: Array<Set<string>> = [];
  for (let i = 0; i < rounds.length - 1; i += 1) {
    const round = rounds[i]!;
    const rd = dedupRoundSubstantive(round, isV2);
    if (rd.invalidEnum) invalidFindingEnum = true;
    const invalidClosedRcs = new Set<string>();
    for (const f of round.findings ?? []) {
      if (!f || f.classification === "cosmetic_advisory" || f.status !== "verified_closed") continue;
      const fp = typeof f.defect_fingerprint === "string" && f.defect_fingerprint.trim() ? `fp:${f.defect_fingerprint.trim().toLowerCase()}` : null;
      const aliasRc = fp ?? [f.replaces_root_cause_id, f.parent_root_cause_id, f.split_from, f.renamed_from].find((v) => typeof v === "string" && v.trim().length > 0);
      const trimmedRc = aliasRc ? aliasRc.trim() : (typeof f.root_cause_id === "string" ? f.root_cause_id.trim() : "");
      if (!hasValidEvidence(f.evidence)) { missingEvidence = true; invalidClosedRcs.add(trimmedRc); }
      else if (f.evidence!.revision_sha !== round.evaluated_head_sha) { staleEvidenceSha = true; invalidClosedRcs.add(trimmedRc); }
    }
    const stillOpen: Array<Set<string>> = [];
    for (const cls of priorOpen) {
      const hits = new Set<NonNullable<ReturnType<typeof rd.byRootCause.get>>>();
      for (const a of cls) { const b = rd.byRootCause.get(a) ?? rd.byAlias.get(a); if (b) hits.add(b); }
      if (hits.size === 0) { unaccountedPriorBlocker = true; stillOpen.push(cls); continue; }
      const arr = [...hits];
      if (arr.every((b) => b.verified_closed && !b.is_open && !invalidClosedRcs.has(b.root_cause_id))) {
        for (const a of cls) previouslyClosed.add(a);
        for (const b of arr) for (const a of b.aliases) previouslyClosed.add(a);
        continue;
      }
      for (const b of arr) for (const a of b.aliases) cls.add(a);
      stillOpen.push(cls);
    }
    priorOpen = stillOpen;
    for (const rc of rd.byRootCause.values()) {
      if (rc.verified_closed && !invalidClosedRcs.has(rc.root_cause_id)) for (const a of rc.aliases) previouslyClosed.add(a);
      if (rc.is_open) {
        const overlapping = priorOpen.filter((cls) => [...rc.aliases].some((a) => cls.has(a)));
        if (overlapping.length) {
          const merged = overlapping[0]!;
          for (const extra of overlapping.slice(1)) { for (const a of extra) merged.add(a); priorOpen.splice(priorOpen.indexOf(extra), 1); }
          for (const a of rc.aliases) merged.add(a);
        } else priorOpen.push(new Set(rc.aliases));
      }
    }
  }
  for (const cls of priorOpen) {
    if (![...cls].some((a) => curDedup.byRootCause.has(a) || curDedup.byAlias.has(a))) unaccountedPriorBlocker = true;
  }

  const trend = computeMatchedVoiceTrend(prevDedup, curDedup, previouslyClosed, isV2);
  if (trend.unaccountedPriorBlocker) unaccountedPriorBlocker = true;
  const { verifiedClosures, newSubstantive, recurringClosed, severityEscalated } = trend;
  curDedup.seriousRegression += trend.reopenedSerious;

  let failingTestRepros = 0;
  let evidenceChecked = 0;
  for (const f of currentRound.findings ?? []) {
    if (!f || f.classification === "cosmetic_advisory") continue;
    evidenceChecked += 1;
    if (!hasValidEvidence(f.evidence)) {
      missingEvidence = true;
    } else {
      if (f.evidence!.reproducer_type === "failing_regression_test") failingTestRepros += 1;
      if (f.evidence!.revision_sha !== currentRound.evaluated_head_sha) staleEvidenceSha = true;
    }
  }

  return {
    curDedup,
    prevDedup,
    missingEvidence,
    staleEvidenceSha,
    unaccountedPriorBlocker,
    invalidFindingEnum,
    severityEscalated,
    trendNewSubstantive: trend.trendNewSubstantive,
    trendOpenCount: trend.trendOpenCount,
    trendMaxSeverityRank: trend.trendMaxSeverityRank,
    trendWeightedSeverity: trend.trendWeightedSeverity,
    dedupSummary: {
      raw_substantive_count: curDedup.rawSubstantive,
      deduped_open_substantive_count: curDedup.openCount,
      previous_deduped_open_count: prevDedup ? prevDedup.openCount : null,
      verified_closures_count: verifiedClosures,
      new_substantive_count: newSubstantive,
      recurring_closed_count: recurringClosed,
      serious_regression_count: curDedup.seriousRegression,
      unresolved_critical_count: curDedup.unresolvedCritical,
      cosmetic_advisory_count: curDedup.cosmeticAdvisory,
      current_max_severity_rank: curDedup.maxSeverityRank,
      previous_max_severity_rank: prevDedup ? prevDedup.maxSeverityRank : null,
      current_weighted_severity: curDedup.weightedSeverity,
      previous_weighted_severity: prevDedup ? prevDedup.weightedSeverity : null,
      failing_regression_test_reproducer_count: failingTestRepros,
      total_substantive_evidence_checked: evidenceChecked,
    },
  };
}

function classifyUnderlyingTrajectory(gates: GateResults): TrajectoryClass {
  return !gates.zero_unresolved_critical
    ? "architecturally_blocked"
    : gates.closures_gt_new_substantive && gates.zero_scope_drift
      ? "converging"
      : "churning";
}

type DecisionBuilder = (
  decision: DecisionAction,
  trajectory: TrajectoryClass,
  stopReasons: string[],
  opts?: {
    allowContinue?: boolean;
    canShip?: boolean;
    rollbackTriggered?: boolean;
    nextRound?: number | null;
    pilotActive?: boolean;
    antiHindsight?: boolean;
    disposition?: StopDisposition | null;
    gates?: GateResults;
    dedup?: DedupSummary;
    advisorySignals?: string[];
    asyncAuditSignal?: AsyncAuditSignal | null;
  },
) => ConvergenceDecision;

function buildDecisionFactory(
  schemaVersion: DecisionPointInput["schema_version"],
  totals: ObjectiveTotals,
  pilotActive: boolean,
  withinCost: boolean,
  withinElapsed: boolean,
): DecisionBuilder {
  return (decision, trajectory, stopReasons, opts = {}) => {
    const auditSig = opts.asyncAuditSignal ?? null;
    const advisories = [
      ...(opts.advisorySignals ?? []),
      ...(auditSig ? ["async_audit_list_usd_threshold_crossed"] : []),
    ];
    return {
      schema_version: schemaVersion,
      decision,
      trajectory,
      allow_continue: opts.allowContinue ?? false,
      can_ship: opts.canShip ?? false,
      stop_reasons: sortedUnique(stopReasons),
      advisory_signals: sortedUnique(advisories),
      async_audit_signal: auditSig,
      requires_captain_rationale: !NO_RATIONALE_DECISIONS.has(decision),
      rollback_triggered: opts.rollbackTriggered ?? false,
      next_allowed_round: opts.nextRound ?? null,
      pilot_active: opts.pilotActive ?? pilotActive,
      anti_hindsight_verified: opts.antiHindsight ?? true,
      r171_recommended_disposition: opts.disposition === undefined ? "implementation_rejected" : opts.disposition,
      gate_results: opts.gates ?? emptyGateResults(withinCost, withinElapsed),
      dedup_summary: opts.dedup ?? emptyDedupSummary(),
      objective_totals: totals,
    };
  };
}

function evaluateRoundTwoPlus(
  input: DecisionPointInput,
  currentRound: RoundSnapshot,
  gates: GateResults,
  dedupSummary: DedupSummary,
  make: DecisionBuilder,
  cfg: { isV2: boolean; rollbackActive: boolean; withinCost: boolean; withinElapsed: boolean; asyncAuditSignal: AsyncAuditSignal | null },
): ConvergenceDecision {
  const zeroRecur = dedupSummary.recurring_closed_count === 0;
  const underlying: TrajectoryClass = classifyUnderlyingTrajectory(gates);
  const advisorySignals: string[] = [];
  if (!gates.zero_serious_regressions) advisorySignals.push("serious_regression_detected");
  if (!zeroRecur) advisorySignals.push("resolved_defect_recurred");

  const prevRound = input.rounds.length >= 2 ? input.rounds[input.rounds.length - 2] : undefined;
  const prevOpen = dedupSummary.previous_deduped_open_count ?? 0;
  const bothTrees = Boolean(prevRound && nonEmpty(prevRound.evaluated_tree_sha) && nonEmpty(currentRound.evaluated_tree_sha));
  // Count prior clean->issues transitions so a 2nd+ clean->issues oscillation cannot bypass closures_not_greater_than_new
  let priorCleanToIssues = 0;
  let prevClean = false;
  for (let i = 0; i < input.rounds.length - 1; i++) {
    const hasOpen = input.rounds[i]!.findings.some((f) => f.classification === "substantive_blocker" && f.status !== "verified_closed");
    if (!hasOpen) prevClean = true;
    else if (prevClean) { priorCleanToIssues += 1; prevClean = false; }
  }
  const prevConvergedNewHead = prevOpen === 0
    && priorCleanToIssues === 0
    && Boolean(
      prevRound
      && prevRound.scope_drift_detected !== true
      && nonEmpty(prevRound.evaluated_head_sha)
      && nonEmpty(currentRound.evaluated_head_sha)
      && prevRound.evaluated_head_sha !== currentRound.evaluated_head_sha
      && (!bothTrees || prevRound.evaluated_tree_sha !== currentRound.evaluated_tree_sha),
    );
  if (!prevConvergedNewHead && !gates.falling_severity) advisorySignals.push("severity_not_falling");
  const baseOpts = { gates, dedup: dedupSummary, advisorySignals, asyncAuditSignal: cfg.asyncAuditSignal };

  if (cfg.rollbackActive) return make("stop_rollback_active", underlying, ["rollback_active_reverted_to_two_round_cap"], { ...baseOpts, rollbackTriggered: true, pilotActive: false });
  if (input.pilot_config?.review_cap_mode === "fixed2") return make("stop_hard_two_round_cap", underlying, ["explicit_opt_out_fixed_two_round_cap"], { ...baseOpts, pilotActive: false });
  if (input.pilot_config?.pilot_enabled !== true) return make("stop_hard_two_round_cap", underlying, ["pilot_disabled_hard_two_round_cap"], { ...baseOpts, pilotActive: false });
  if (!cfg.withinCost) {
    const cr = ["objective_cost_ceiling_reached", ...(!cfg.withinElapsed && cfg.isV2 ? ["objective_elapsed_time_ceiling_reached"] : [])];
    return make("stop_objective_cost_ceiling", "architecturally_blocked", cr, baseOpts);
  }
  if (!cfg.withinElapsed) return make("stop_objective_elapsed_ceiling", "architecturally_blocked", ["objective_elapsed_time_ceiling_reached"], baseOpts);
  if (!gates.zero_unresolved_critical) {
    return make("stop_critical_defect", "architecturally_blocked", ["unresolved_critical_defect"], baseOpts);
  }

  const convFail: string[] = [];
  if (!prevConvergedNewHead && !gates.closures_gt_new_substantive) convFail.push("closures_not_greater_than_new");
  if (!gates.zero_scope_drift) convFail.push("material_scope_drift");
  if (convFail.length > 0) {
    const auth = input.captain_authorization;
    const rescopeAuthorized = Boolean(
      cfg.isV2 && gates.zero_scope_drift && auth && auth.within_existing_authority === true
      && auth.authorized_for_round === currentRound.round_number + 1
      && nonEmpty(auth.captain_id) && nonEmpty(auth.rationale)
      && nonEmpty(auth.target_head_sha) && auth.target_head_sha.trim().toLowerCase() === currentRound.evaluated_head_sha.trim().toLowerCase()
      && prevRound && nonEmpty(prevRound.evaluated_head_sha) && prevRound.evaluated_head_sha !== currentRound.evaluated_head_sha
      && bothTrees && prevRound.evaluated_tree_sha !== currentRound.evaluated_tree_sha,
    );
    if (!rescopeAuthorized) return make("stop_captain_rescope", "churning", convFail, baseOpts);
    advisorySignals.push(...convFail);
  }

  if (cfg.isV2) {
    return make("allow_converging_continue", "converging", [], { ...baseOpts, allowContinue: true, nextRound: currentRound.round_number + 1, disposition: null });
  }
  if (currentRound.round_number === 2) {
    return make("allow_autonomous_r3", "converging", [], { ...baseOpts, allowContinue: true, nextRound: 3, disposition: null });
  }
  return make("allow_converging_continue", "converging", [], { ...baseOpts, allowContinue: true, nextRound: currentRound.round_number + 1, disposition: null });
}

export interface EvaluateConvergenceOptions {
  onAsyncAudit?: AsyncAuditHook;
  auditLatch?: Set<string>;
}

export function evaluateConvergence(input: DecisionPointInput, opts?: EvaluateConvergenceOptions): ConvergenceDecision {
  const isV2 = input.schema_version === CONVERGENCE_SCHEMA_VERSION_V2;
  const totals = computeObjectiveTotals(input);
  const pilotCfg = input.pilot_config;
  const rawMaxCost = pilotCfg?.max_cumulative_cost_usd;
  const hasExplicitCostCap = rawMaxCost !== undefined && rawMaxCost !== null;
  const maxCost = hasExplicitCostCap ? (typeof rawMaxCost === "number" && Number.isFinite(rawMaxCost) && rawMaxCost > 0 ? rawMaxCost : 0) : null;
  const rawMaxElapsed = pilotCfg?.max_cumulative_elapsed_hours;
  const hasExplicitElapsedCap = rawMaxElapsed !== undefined && rawMaxElapsed !== null;
  const maxElapsed = hasExplicitElapsedCap ? (typeof rawMaxElapsed === "number" && Number.isFinite(rawMaxElapsed) && rawMaxElapsed > 0 ? rawMaxElapsed : 0) : null;
  const rollbackActive = Boolean(pilotCfg?.rollback_state?.active);
  const pilotActive = pilotCfg?.pilot_enabled === true && !rollbackActive && pilotCfg?.review_cap_mode !== "fixed2";
  const withinCost = Number.isFinite(totals.objective_total_cost_usd) && (maxCost === null || totals.objective_total_cost_usd < maxCost);
  const withinElapsed = Number.isFinite(totals.objective_elapsed_hours) && (maxElapsed === null || totals.objective_elapsed_hours < maxElapsed);
  const make = buildDecisionFactory(input.schema_version ?? CONVERGENCE_SCHEMA_VERSION, totals, pilotActive, withinCost, withinElapsed);

  if (!checkAntiHindsight(input)) {
    return make("stop_anti_hindsight_violation", "architecturally_blocked", ["anti_hindsight_violation"], { antiHindsight: false, disposition: "temporarily_blocked" });
  }
  if (input.lineage.prior_r171_stop_locked) {
    return make("stop_retroactive_unlock_forbidden", "architecturally_blocked", ["prior_r171_stop_locked"], { rollbackTriggered: isV2 ? rollbackActive : false });
  }
  const lineageReasons = checkLineageViolations(input, totals);
  if (lineageReasons.length > 0) {
    const resetHit = lineageReasons.includes("counter_reset_detected") || lineageReasons.includes("cost_reset_detected") || lineageReasons.includes("elapsed_reset_detected");
    return make("stop_lineage_violation", "architecturally_blocked", lineageReasons, { rollbackTriggered: resetHit || (isV2 && rollbackActive) });
  }

  const currentRound = input.rounds[input.rounds.length - 1]!;
  const analysis = analyzeRounds(input.rounds, input.lineage.predecessor_attempts ?? [], isV2);
  const { curDedup, prevDedup, dedupSummary } = analysis;
  const partialGates = (): GateResults => ({
    ...emptyGateResults(withinCost, withinElapsed),
    root_cause_dedup_applied: true,
    zero_serious_regressions: curDedup.seriousRegression === 0,
    zero_scope_drift: !currentRound.scope_drift_detected,
    zero_unresolved_critical: curDedup.unresolvedCritical === 0,
  });

  const staleReasons: string[] = [];
  if (
    !nonEmpty(input.current_head_sha) ||
    !nonEmpty(currentRound.evaluated_head_sha) ||
    currentRound.evaluated_head_sha !== input.current_head_sha
  ) {
    staleReasons.push("stale_revision_sha");
  }
  const hasCurTree = input.current_tree_sha !== undefined && input.current_tree_sha !== null;
  const hasEvalTree = currentRound.evaluated_tree_sha !== undefined && currentRound.evaluated_tree_sha !== null;
  if (
    (hasCurTree && !nonEmpty(input.current_tree_sha)) ||
    (hasEvalTree && !nonEmpty(currentRound.evaluated_tree_sha)) ||
    (hasCurTree && (!hasEvalTree || currentRound.evaluated_tree_sha !== input.current_tree_sha))
  ) {
    staleReasons.push("stale_tree_sha");
  }
  if (analysis.staleEvidenceSha) staleReasons.push("stale_evidence_sha");
  if (staleReasons.length > 0) {
    return make("stop_stale_revision", "churning", staleReasons, {
      disposition: "temporarily_blocked",
      dedup: dedupSummary,
      gates: partialGates(),
    });
  }

  const evidenceReasons: string[] = [];
  if (analysis.invalidFindingEnum) evidenceReasons.push("invalid_finding_enum");
  if (analysis.missingEvidence) evidenceReasons.push("missing_evidence_or_reproducer");
  if (analysis.unaccountedPriorBlocker) evidenceReasons.push("unaccounted_prior_blocker");
  if (evidenceReasons.length > 0) {
    return make("stop_evidence_incomplete", "churning", evidenceReasons, {
      disposition: "temporarily_blocked",
      dedup: dedupSummary,
      gates: partialGates(),
    });
  }

  const gates: GateResults = {
    root_cause_dedup_applied: true,
    closures_gt_new_substantive: prevDedup ? (dedupSummary.verified_closures_count > analysis.trendNewSubstantive && analysis.trendOpenCount < prevDedup.openCount) : true,
    falling_severity: prevDedup
      ? analysis.trendOpenCount === 0 ||
        (!analysis.severityEscalated &&
          analysis.trendMaxSeverityRank <= prevDedup.maxSeverityRank &&
          analysis.trendWeightedSeverity < prevDedup.weightedSeverity)
      : true,
    zero_serious_regressions: curDedup.seriousRegression === 0,
    zero_scope_drift: !currentRound.scope_drift_detected,
    fresh_evidence_and_reproducer: true,
    zero_unresolved_critical: curDedup.unresolvedCritical === 0,
    within_cost_ceiling: withinCost,
    within_elapsed_ceiling: withinElapsed,
  };

  const predAndRoundUsd = (input.lineage.predecessor_attempts ?? []).reduce((a, p) => a + p.review_cost_usd + p.implementation_cost_usd, 0)
    + (input.rounds ?? []).reduce((a, r) => a + (r.round_review_cost_usd ?? 0) + (r.round_implementation_cost_usd ?? 0), 0);
  const listOnlyUsd = typeof input.lineage?.objective_list_cost_usd === "number" && Number.isFinite(input.lineage.objective_list_cost_usd)
    ? Math.max(input.lineage.objective_list_cost_usd, predAndRoundUsd)
    : (Number.isFinite(totals.objective_total_cost_usd) ? totals.objective_total_cost_usd : null);
  const asyncAuditSignal = evaluateAsyncAuditSignal({
    objectiveId: totals.objective_id,
    roundNumber: currentRound.round_number,
    listUsd: listOnlyUsd,
    thresholdListUsd: pilotCfg?.async_audit_threshold_list_usd,
    auditLatch: opts?.auditLatch,
    onAsyncAudit: opts?.onAsyncAudit,
  });

  if (currentRound.round_number > 2 && (rollbackActive || pilotCfg?.pilot_enabled !== true || pilotCfg?.review_cap_mode === "fixed2")) {
    const underlying = classifyUnderlyingTrajectory(gates);
    if (rollbackActive) return make("stop_rollback_active", underlying, ["rollback_active_reverted_to_two_round_cap"], { rollbackTriggered: true, pilotActive: false, gates, dedup: dedupSummary, asyncAuditSignal });
    const why = pilotCfg?.review_cap_mode === "fixed2" ? "explicit_opt_out_fixed_two_round_cap" : "pilot_disabled_hard_two_round_cap";
    return make("stop_hard_two_round_cap", underlying, [why], { pilotActive: false, gates, dedup: dedupSummary, asyncAuditSignal });
  }
  if (curDedup.openCount === 0) {
    const shipFail: string[] = [];
    if (input.ship_gates?.mandatory_reviews_complete !== true) shipFail.push("mandatory_reviews_incomplete");
    if (input.ship_gates?.exact_final_code_verified !== true) shipFail.push("exact_final_code_unverified");
    if (input.ship_gates?.required_ci_green !== true) shipFail.push("ci_not_green");
    if (input.ship_gates?.hard_holds_clear !== true) shipFail.push("hard_hold_active");
    if (input.ship_gates?.native_decisions_clear !== true) shipFail.push("native_decision_pending");
    const action = curDedup.cosmeticAdvisory > 0 ? "advisory_only_no_extra_pass" : "converged_zero_blockers";
    return make(action, "converging", shipFail, { canShip: shipFail.length === 0, disposition: null, gates, dedup: dedupSummary, asyncAuditSignal });
  }

  if (currentRound.round_number === 1) {
    if (pilotActive && !withinCost) {
      return make("stop_objective_cost_ceiling", "architecturally_blocked", ["objective_cost_ceiling_reached"], { gates, dedup: dedupSummary, asyncAuditSignal });
    }
    if (pilotActive && !withinElapsed) {
      return make("stop_objective_elapsed_ceiling", "architecturally_blocked", ["objective_elapsed_time_ceiling_reached"], { gates, dedup: dedupSummary, asyncAuditSignal });
    }
    return make("allow_normal_r2", "converging", [], { allowContinue: true, nextRound: 2, disposition: null, gates, dedup: dedupSummary, asyncAuditSignal });
  }

  return evaluateRoundTwoPlus(input, currentRound, gates, dedupSummary, make, { isV2, rollbackActive, withinCost, withinElapsed, asyncAuditSignal });
}

export function evaluateRollback(input: RollbackEvaluationInput): RollbackDecision {
  const reasons: string[] = [];
  const isV2Rb = input.r3_plus_post_merge_escapes !== undefined || input.r3_plus_post_merge_reverts !== undefined || input.runaway_unstopped_loops !== undefined;
  const escapes = input.r3_plus_post_merge_escapes ?? input.r3_r4_post_merge_escapes;
  const reverts = input.r3_plus_post_merge_reverts ?? input.r3_r4_post_merge_reverts;
  if ((input.r3_plus_post_merge_escapes !== undefined && input.r3_r4_post_merge_escapes !== undefined && input.r3_plus_post_merge_escapes !== input.r3_r4_post_merge_escapes)
    || (input.r3_plus_post_merge_reverts !== undefined && input.r3_r4_post_merge_reverts !== undefined && input.r3_plus_post_merge_reverts !== input.r3_r4_post_merge_reverts)) {
    reasons.push("invalid_rollback_metric");
  }
  const runaways = input.runaway_unstopped_loops ?? 0;
  const metrics = [escapes, reverts, runaways, input.merges_with_unresolved_verified_blockers, input.counter_reset_bypasses, input.pilot_cost_per_correct_shipment_usd, input.baseline_cost_per_correct_shipment_usd, input.pilot_median_elapsed_hours_to_safe_land, input.baseline_median_elapsed_hours_to_safe_land, input.pilot_safe_completion_rate, input.baseline_safe_completion_rate];
  if (metrics.some((m) => typeof m !== "number" || !Number.isFinite(m) || m < 0)) reasons.push("invalid_rollback_metric");
  if ((escapes ?? 0) > 0 || (reverts ?? 0) > 0) reasons.push(isV2Rb ? "r3_plus_post_merge_escape_or_revert" : "r3_r4_post_merge_escape_or_revert");
  if (input.merges_with_unresolved_verified_blockers > 0) reasons.push("merge_with_unresolved_verified_blocker");
  if (input.counter_reset_bypasses > 0) reasons.push("counter_reset_bypass_detected");
  if (runaways > 0) reasons.push("runaway_loop_unstopped");
  // Safety and integrity breaches trigger rollback; 1.25x cost / 1.20x latency ratios never auto-revert to fixed2.
  const triggered = reasons.length > 0;
  return {
    rollback_triggered: triggered,
    revert_to_hard_two_round_cap: triggered,
    triggered_reasons: sortedUnique(reasons),
    recommended_toggle_value: triggered ? "0" : "1",
    ...(isV2Rb ? { recommended_cap_mode: (triggered ? "fixed2" : "convergence") as "fixed2" | "convergence" } : {}),
  };
}
