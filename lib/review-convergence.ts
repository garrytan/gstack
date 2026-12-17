/**
 * review-convergence — deterministic, anti-hindsight convergence evaluator for
 * evidence-gated, reversible review continuation.
 *
 * Strict invariants:
 * - Accepts only evidence observable at decision_timestamp_utc (anti-hindsight lock).
 * - Permission to continue review (allow_continue) never implies permission to ship (can_ship).
 * - Unbounded productive convergence by default (max_rounds: null): zero stop or approval
 *   solely due to round count; halts fail-closed on churn, severity escalation, regressions,
 *   reopenings, scope drift, missing/stale evidence, or cumulative cost/elapsed ceilings.
 * - Instant rollback to the standing two-round cap when pilot_enabled !== true or
 *   rollback_state.active is true; explicit finite max_rounds honored for legacy v1 parity.
 */
import {
  CONVERGENCE_DISABLED_ENV,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_SCHEMA_VERSION,
  CONVERGENCE_SCHEMA_VERSION_V2,
  CONVERGENCE_TOGGLE_ENV,
  DEFAULT_MAX_COST_RATIO_WITHOUT_COMPLETION_GAIN,
  DEFAULT_MAX_CUMULATIVE_COST_USD,
  DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
  DEFAULT_MAX_LATENCY_RATIO_WITHOUT_COMPLETION_GAIN,
  DEFAULT_MAX_ROUNDS,
  emptyDedupSummary,
  emptyGateResults,
  hasForbiddenHindsightKey,
  nonEmpty,
  parseIsoUtcMs,
  sortedUnique,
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
    max_rounds: overrides.max_rounds === undefined ? null : overrides.max_rounds,
    max_cumulative_cost_usd: overrides.max_cumulative_cost_usd ?? DEFAULT_MAX_CUMULATIVE_COST_USD,
    max_cumulative_elapsed_hours: overrides.max_cumulative_elapsed_hours ?? DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
    rollback_state: { active: rollbackActive, triggered_at_utc: baseRollback.triggered_at_utc ?? null, triggered_reasons: rollbackReasons, reverted_to_policy: rollbackActive || !pilotEnabled || capMode === "fixed2" ? "hard_two_round_cap" : "pilot_active" },
  };
}

function checkAntiHindsight(input: DecisionPointInput): boolean {
  if (hasForbiddenHindsightKey(input)) return false;
  const decisionMs = parseIsoUtcMs(input.decision_timestamp_utc);
  if (decisionMs === null) return false;
  if (input.lineage?.objective_started_at_utc !== undefined) {
    const startMs = parseIsoUtcMs(input.lineage.objective_started_at_utc);
    if (startMs === null || startMs > decisionMs) return false;
  }
  for (const p of input.lineage?.predecessor_attempts ?? []) {
    const stopMs = parseIsoUtcMs(p?.stopped_at_utc);
    if (stopMs === null || stopMs > decisionMs) return false;
  }
  for (const round of input.rounds ?? []) {
    const evalMs = parseIsoUtcMs(round?.evaluated_at_utc);
    if (evalMs === null || evalMs > decisionMs) return false;
  }
  if (input.captain_authorization) {
    const authMs = parseIsoUtcMs(input.captain_authorization.authorized_at_utc);
    if (authMs === null || authMs > decisionMs) return false;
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
  const totalWall = predWall + input.lineage.current_pr_elapsed_wall_seconds;
  const totalReview = predReview + curReview;
  const totalImpl = predImpl + curImpl;
  return {
    objective_id: input.lineage.objective_id,
    predecessor_count: preds.length,
    objective_total_rounds: predRounds + rounds.length,
    objective_elapsed_wall_seconds: totalWall,
    objective_elapsed_hours: Math.round((totalWall / 3600) * 1e6) / 1e6,
    objective_total_review_cost_usd: Math.round(totalReview * 1e6) / 1e6,
    objective_total_implementation_cost_usd: Math.round(totalImpl * 1e6) / 1e6,
    objective_total_cost_usd: Math.round((totalReview + totalImpl) * 1e6) / 1e6,
    lineage_chain: chain,
  };
}

interface DedupedRootCause {
  root_cause_id: string;
  is_open: boolean;
  verified_closed: boolean;
  reopened: boolean;
  max_severity: FindingSeverity;
  max_rank: number;
  is_regression: boolean;
  aliases: Set<string>;
}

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

function dedupRoundSubstantive(round: RoundSnapshot, isV2 = false): RoundDedup {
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
    const isOpen = OPEN_STATUSES.has(f.status), isReg = Boolean(f.is_regression) || f.status === "new_regression", rank = SEVERITY_RANK[f.severity];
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
        if (!existing.is_open || other.max_rank > existing.max_rank) { existing.max_severity = other.max_severity; existing.max_rank = other.max_rank; }
        existing.is_open = true; existing.verified_closed = false;
      } else if (!existing.is_open && other.max_rank > existing.max_rank) { existing.max_severity = other.max_severity; existing.max_rank = other.max_rank; }
      if (other.reopened) existing.reopened = true;
      if (other.is_regression) existing.is_regression = true;
      byRootCause.delete(otherKey);
    }
    if (!existing) {
      existing = { root_cause_id: targetKey, is_open: isOpen, verified_closed: f.status === "verified_closed" && !isOpen, reopened: f.status === "reopened", max_severity: f.severity, max_rank: rank, is_regression: isOpen && isReg, aliases: new Set(fAliases) };
      byRootCause.set(targetKey, existing);
    } else if (isOpen) {
      for (const a of fAliases) existing.aliases.add(a);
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
}

function normPriorKey(k: unknown): string {
  const s = typeof k === "string" ? k.trim() : "";
  return s.toLowerCase().startsWith("fp:") ? `fp:${s.slice(3).trim().toLowerCase()}` : s;
}

function analyzeRounds(rounds: RoundSnapshot[], predecessors: Array<{ closed_root_cause_ids?: string[] }> = [], isV2 = false): RoundAnalysis {
  const currentRound = rounds[rounds.length - 1]!;
  const prevRound = rounds.length >= 2 ? rounds[rounds.length - 2]! : null;
  const curDedup = dedupRoundSubstantive(currentRound, isV2);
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

  let verifiedClosures = 0;
  let newSubstantive = 0;
  let recurringClosed = 0;
  let reopenedSerious = 0;
  let severityEscalated = false;
  if (prevDedup) {
    if (curDedup.openHigh + curDedup.unresolvedCritical > prevDedup.openHigh + prevDedup.unresolvedCritical) severityEscalated = true;
    if (prevDedup.unresolvedCritical > 0 ? curDedup.unresolvedCritical >= prevDedup.unresolvedCritical : curDedup.unresolvedCritical > 0) severityEscalated = true;
    const matchBuckets = (rcId: string, aliases: Set<string>, target: typeof curDedup) => {
      const hits = new Set<NonNullable<ReturnType<typeof target.byRootCause.get>>>();
      const direct = target.byRootCause.get(rcId);
      if (direct) hits.add(direct);
      for (const a of aliases) {
        const byA = target.byAlias.get(a);
        if (byA) hits.add(byA);
      }
      return [...hits];
    };
    for (const [rcId, prevRc] of prevDedup.byRootCause.entries()) {
      if (!prevRc.is_open) continue;
      const curBuckets = matchBuckets(rcId, prevRc.aliases, curDedup);
      if (curBuckets.length === 0) unaccountedPriorBlocker = true;
      else if (curBuckets.every((b) => b.verified_closed && !b.is_open)) verifiedClosures += 1;
      else if (curBuckets.some((b) => b.is_open && b.max_rank > prevRc.max_rank)) severityEscalated = true;
    }
    for (const [rcId, curRc] of curDedup.byRootCause.entries()) {
      if (!curRc.is_open) continue;
      const prevBuckets = matchBuckets(rcId, curRc.aliases, prevDedup);
      if (!prevBuckets.some((b) => b.is_open)) {
        newSubstantive += 1;
        if (curRc.max_severity === "high" || curRc.max_severity === "critical") severityEscalated = true;
      }
      if (curRc.reopened || [...curRc.aliases].some((a) => previouslyClosed.has(a))) {
        recurringClosed += 1;
        if (isV2 && curRc.max_rank >= 3 && !curRc.is_regression) reopenedSerious += 1;
      }
    }
  } else {
    newSubstantive = curDedup.openCount;
    for (const [, curRc] of curDedup.byRootCause.entries()) {
      if (curRc.is_open && (curRc.reopened || [...curRc.aliases].some((a) => previouslyClosed.has(a)))) {
        recurringClosed += 1;
        if (isV2 && curRc.max_rank >= 3 && !curRc.is_regression) reopenedSerious += 1;
      }
    }
  }
  curDedup.seriousRegression += reopenedSerious;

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

function classifyUnderlyingTrajectory(
  roundNumber: number,
  maxRounds: number | null,
  gates: GateResults,
  dedupSummary: DedupSummary,
): TrajectoryClass {
  const zeroRecur = dedupSummary.recurring_closed_count === 0;
  return (maxRounds !== null && roundNumber >= maxRounds) || !gates.zero_unresolved_critical || !gates.zero_serious_regressions
    ? "architecturally_blocked"
    : gates.closures_gt_new_substantive && gates.falling_severity && gates.zero_serious_regressions && gates.zero_scope_drift && zeroRecur
      ? "converging"
      : "churning";
}

function checkCaptainR4Auth(input: DecisionPointInput): string[] {
  const auth = input.captain_authorization;
  const errors: string[] = [];
  if (!auth || !nonEmpty(auth.captain_id) || !nonEmpty(auth.rationale) || auth.authorized_for_round !== 4) {
    errors.push("missing_r4_captain_authorization");
    if (auth && auth.authorized_for_round >= 5) errors.push("r5_loop_prohibited");
    return errors;
  }
  if (auth.within_existing_authority !== true) errors.push("r4_outside_existing_authority");
  if (auth.target_head_sha !== input.current_head_sha) errors.push("r4_authorization_stale_head_sha");
  return errors;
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
  },
) => ConvergenceDecision;

function buildDecisionFactory(
  schemaVersion: DecisionPointInput["schema_version"],
  totals: ObjectiveTotals,
  pilotActive: boolean,
  withinCost: boolean,
  withinElapsed: boolean,
): DecisionBuilder {
  return (decision, trajectory, stopReasons, opts = {}) => ({
    schema_version: schemaVersion,
    decision,
    trajectory,
    allow_continue: opts.allowContinue ?? false,
    can_ship: opts.canShip ?? false,
    stop_reasons: sortedUnique(stopReasons),
    requires_captain_rationale: !NO_RATIONALE_DECISIONS.has(decision),
    rollback_triggered: opts.rollbackTriggered ?? false,
    next_allowed_round: opts.nextRound ?? null,
    pilot_active: opts.pilotActive ?? pilotActive,
    anti_hindsight_verified: opts.antiHindsight ?? true,
    r171_recommended_disposition: opts.disposition === undefined ? "implementation_rejected" : opts.disposition,
    gate_results: opts.gates ?? emptyGateResults(withinCost, withinElapsed),
    dedup_summary: opts.dedup ?? emptyDedupSummary(),
    objective_totals: totals,
  });
}

function evaluateRoundTwoPlus(
  input: DecisionPointInput,
  currentRound: RoundSnapshot,
  gates: GateResults,
  dedupSummary: DedupSummary,
  make: DecisionBuilder,
  cfg: { isV2: boolean; maxRounds: number | null; rollbackActive: boolean; withinCost: boolean; withinElapsed: boolean },
): ConvergenceDecision {
  const zeroRecur = dedupSummary.recurring_closed_count === 0;
  const riskEsc = currentRound.risk_escalation_detected === true;
  const underlying: TrajectoryClass = riskEsc ? "architecturally_blocked" : classifyUnderlyingTrajectory(currentRound.round_number, cfg.maxRounds, gates, dedupSummary);

  if (cfg.rollbackActive) return make("stop_rollback_active", underlying, ["rollback_active_reverted_to_two_round_cap"], { rollbackTriggered: true, pilotActive: false, gates, dedup: dedupSummary });
  if (input.pilot_config?.review_cap_mode === "fixed2") return make("stop_hard_two_round_cap", underlying, ["explicit_opt_out_fixed_two_round_cap"], { pilotActive: false, gates, dedup: dedupSummary });
  if (input.pilot_config?.pilot_enabled !== true) return make("stop_hard_two_round_cap", underlying, ["pilot_disabled_hard_two_round_cap"], { pilotActive: false, gates, dedup: dedupSummary });
  if (cfg.maxRounds !== null && currentRound.round_number >= cfg.maxRounds) {
    const r4Reasons = ["hard_stop_after_r4_no_r5_loop"];
    if (input.captain_authorization && input.captain_authorization.authorized_for_round >= cfg.maxRounds + 1) r4Reasons.push("r5_loop_prohibited");
    return make("hard_stop_after_r4", "architecturally_blocked", r4Reasons, { gates, dedup: dedupSummary });
  }
  if (!cfg.withinCost) {
    const cr = ["objective_cost_ceiling_reached", ...(!cfg.withinElapsed && cfg.isV2 ? ["objective_elapsed_time_ceiling_reached"] : [])];
    return make("stop_objective_cost_ceiling", "architecturally_blocked", cr, { gates, dedup: dedupSummary });
  }
  if (!cfg.withinElapsed) return make("stop_objective_elapsed_ceiling", "architecturally_blocked", ["objective_elapsed_time_ceiling_reached"], { gates, dedup: dedupSummary });
  if (!gates.zero_unresolved_critical) {
    const cr = ["unresolved_critical_defect", ...(cfg.isV2 && !gates.zero_serious_regressions ? ["serious_regression_detected"] : []), ...(cfg.isV2 && riskEsc ? ["risk_escalation_detected"] : [])];
    return make("stop_critical_defect", "architecturally_blocked", cr, { gates, dedup: dedupSummary });
  }
  if (!gates.zero_serious_regressions) {
    const rr = ["serious_regression_detected", ...(cfg.isV2 && riskEsc ? ["risk_escalation_detected"] : [])];
    return make("stop_severe_regression", "architecturally_blocked", rr, { gates, dedup: dedupSummary });
  }
  if (riskEsc) return make("stop_risk_escalation", "architecturally_blocked", ["risk_escalation_detected"], { gates, dedup: dedupSummary });

  const prevRound = input.rounds.length >= 2 ? input.rounds[input.rounds.length - 2] : undefined;
  const prevOpen = dedupSummary.previous_deduped_open_count ?? 0;
  const bothTrees = Boolean(prevRound && nonEmpty(prevRound.evaluated_tree_sha) && nonEmpty(currentRound.evaluated_tree_sha));
  const prevConvergedNewHead = prevOpen === 0
    && Boolean(prevRound && nonEmpty(prevRound.evaluated_head_sha) && nonEmpty(currentRound.evaluated_head_sha) && prevRound.evaluated_head_sha !== currentRound.evaluated_head_sha && (!bothTrees || prevRound.evaluated_tree_sha !== currentRound.evaluated_tree_sha));
  const convFail: string[] = [];
  if (!prevConvergedNewHead && !gates.closures_gt_new_substantive) convFail.push("closures_not_greater_than_new");
  if (!prevConvergedNewHead && !gates.falling_severity) convFail.push("severity_not_falling");
  if (!prevConvergedNewHead && !zeroRecur) convFail.push("resolved_defect_recurred");
  if (!gates.zero_scope_drift) convFail.push("material_scope_drift");
  if (convFail.length > 0) return make("stop_captain_rescope", "churning", convFail, { gates, dedup: dedupSummary });

  if (cfg.isV2) {
    return make("allow_converging_continue", "converging", [], { allowContinue: true, nextRound: currentRound.round_number + 1, disposition: null, gates, dedup: dedupSummary });
  }
  if (currentRound.round_number === 2) {
    return make("allow_autonomous_r3", "converging", [], { allowContinue: true, nextRound: 3, disposition: null, gates, dedup: dedupSummary });
  }
  if (cfg.maxRounds === null) {
    return make("allow_converging_continue", "converging", [], { allowContinue: true, nextRound: currentRound.round_number + 1, disposition: null, gates, dedup: dedupSummary });
  }
  if (currentRound.round_number !== 3) {
    return make("hard_stop_after_r4", "architecturally_blocked", ["hard_stop_after_r4_no_r5_loop"], { gates, dedup: dedupSummary });
  }
  const authErrors = checkCaptainR4Auth(input);
  if (authErrors.length > 0) return make("stop_captain_rescope", "converging", authErrors, { gates, dedup: dedupSummary });
  return make("allow_captain_r4", "converging", [], { allowContinue: true, nextRound: 4, disposition: null, gates, dedup: dedupSummary });
}

export function evaluateConvergence(input: DecisionPointInput): ConvergenceDecision {
  const isV2 = input.schema_version === CONVERGENCE_SCHEMA_VERSION_V2;
  const totals = computeObjectiveTotals(input);
  const pilotCfg = input.pilot_config;
  const rawMaxRounds = pilotCfg?.max_rounds;
  const maxRounds: number | null = rawMaxRounds === undefined || rawMaxRounds === null
    ? null
    : typeof rawMaxRounds === "number" && Number.isInteger(rawMaxRounds) && rawMaxRounds > 0 ? rawMaxRounds : 0;
  const rawMaxCost = pilotCfg?.max_cumulative_cost_usd ?? DEFAULT_MAX_CUMULATIVE_COST_USD;
  const maxCost = Number.isFinite(rawMaxCost) && rawMaxCost > 0 ? rawMaxCost : 0;
  const rawMaxElapsed = pilotCfg?.max_cumulative_elapsed_hours ?? DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS;
  const maxElapsed = Number.isFinite(rawMaxElapsed) && rawMaxElapsed > 0 ? rawMaxElapsed : 0;
  const rollbackActive = Boolean(pilotCfg?.rollback_state?.active);
  const pilotActive = pilotCfg?.pilot_enabled === true && !rollbackActive && pilotCfg?.review_cap_mode !== "fixed2";
  const withinCost = Number.isFinite(totals.objective_total_cost_usd) && totals.objective_total_cost_usd < maxCost;
  const withinElapsed = Number.isFinite(totals.objective_elapsed_hours) && totals.objective_elapsed_hours < maxElapsed;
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
    closures_gt_new_substantive: prevDedup ? (dedupSummary.verified_closures_count > dedupSummary.new_substantive_count && curDedup.openCount < prevDedup.openCount) : true,
    falling_severity: prevDedup
      ? curDedup.openCount === 0 ||
        (!analysis.severityEscalated &&
          curDedup.maxSeverityRank <= prevDedup.maxSeverityRank &&
          curDedup.weightedSeverity < prevDedup.weightedSeverity)
      : true,
    zero_serious_regressions: curDedup.seriousRegression === 0,
    zero_scope_drift: !currentRound.scope_drift_detected,
    fresh_evidence_and_reproducer: true,
    zero_unresolved_critical: curDedup.unresolvedCritical === 0,
    within_cost_ceiling: withinCost,
    within_elapsed_ceiling: withinElapsed,
  };

  if (maxRounds !== null && currentRound.round_number > maxRounds) {
    const capReasons = ["hard_stop_after_r4_no_r5_loop"];
    if (currentRound.round_number >= DEFAULT_MAX_ROUNDS + 1 || (input.captain_authorization && input.captain_authorization.authorized_for_round >= maxRounds + 1)) capReasons.push("r5_loop_prohibited");
    return make("hard_stop_after_r4", "architecturally_blocked", capReasons, { gates, dedup: dedupSummary });
  }
  if (currentRound.round_number > 2 && (rollbackActive || pilotCfg?.pilot_enabled !== true || pilotCfg?.review_cap_mode === "fixed2")) {
    const underlying = classifyUnderlyingTrajectory(currentRound.round_number, maxRounds, gates, dedupSummary);
    if (rollbackActive) return make("stop_rollback_active", underlying, ["rollback_active_reverted_to_two_round_cap"], { rollbackTriggered: true, pilotActive: false, gates, dedup: dedupSummary });
    const why = pilotCfg?.review_cap_mode === "fixed2" ? "explicit_opt_out_fixed_two_round_cap" : "pilot_disabled_hard_two_round_cap";
    return make("stop_hard_two_round_cap", underlying, [why], { pilotActive: false, gates, dedup: dedupSummary });
  }
  if (curDedup.openCount === 0) {
    const shipFail: string[] = [];
    if (input.ship_gates?.mandatory_reviews_complete !== true) shipFail.push("mandatory_reviews_incomplete");
    if (input.ship_gates?.exact_final_code_verified !== true) shipFail.push("exact_final_code_unverified");
    if (input.ship_gates?.required_ci_green !== true) shipFail.push("ci_not_green");
    if (input.ship_gates?.hard_holds_clear !== true) shipFail.push("hard_hold_active");
    if (input.ship_gates?.native_decisions_clear !== true) shipFail.push("native_decision_pending");
    const action = curDedup.cosmeticAdvisory > 0 ? "advisory_only_no_extra_pass" : "converged_zero_blockers";
    return make(action, "converging", shipFail, { canShip: shipFail.length === 0, disposition: null, gates, dedup: dedupSummary });
  }

  if (currentRound.round_number === 1) {
    if (maxRounds !== null && currentRound.round_number >= maxRounds) {
      const capReasons = ["hard_stop_after_r4_no_r5_loop"];
      if (input.captain_authorization && input.captain_authorization.authorized_for_round >= maxRounds + 1) capReasons.push("r5_loop_prohibited");
      return make("hard_stop_after_r4", "architecturally_blocked", capReasons, { gates, dedup: dedupSummary });
    }
    if (pilotActive && !withinCost) {
      return make("stop_objective_cost_ceiling", "architecturally_blocked", ["objective_cost_ceiling_reached"], { gates, dedup: dedupSummary });
    }
    if (pilotActive && !withinElapsed) {
      return make("stop_objective_elapsed_ceiling", "architecturally_blocked", ["objective_elapsed_time_ceiling_reached"], { gates, dedup: dedupSummary });
    }
    return make("allow_normal_r2", "converging", [], { allowContinue: true, nextRound: 2, disposition: null, gates, dedup: dedupSummary });
  }

  return evaluateRoundTwoPlus(input, currentRound, gates, dedupSummary, make, { isV2, maxRounds, rollbackActive, withinCost, withinElapsed });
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
  const maxCost = input.max_cost_ratio_without_completion_gain ?? DEFAULT_MAX_COST_RATIO_WITHOUT_COMPLETION_GAIN;
  const maxLatency = input.max_latency_ratio_without_completion_gain ?? DEFAULT_MAX_LATENCY_RATIO_WITHOUT_COMPLETION_GAIN;
  if (!Number.isFinite(maxCost) || maxCost <= 0 || !Number.isFinite(maxLatency) || maxLatency <= 0) reasons.push("invalid_rollback_metric");
  const costRatio = input.baseline_cost_per_correct_shipment_usd > 0 ? input.pilot_cost_per_correct_shipment_usd / input.baseline_cost_per_correct_shipment_usd : Infinity;
  const latencyRatio = input.baseline_median_elapsed_hours_to_safe_land > 0 ? input.pilot_median_elapsed_hours_to_safe_land / input.baseline_median_elapsed_hours_to_safe_land : Infinity;
  if (!(input.pilot_safe_completion_rate > input.baseline_safe_completion_rate) && (costRatio > maxCost || latencyRatio > maxLatency)) reasons.push("adverse_cost_or_latency_per_correct_shipment");
  const triggered = reasons.length > 0;
  return {
    rollback_triggered: triggered,
    revert_to_hard_two_round_cap: triggered,
    triggered_reasons: sortedUnique(reasons),
    recommended_toggle_value: triggered ? "0" : "1",
    ...(isV2Rb ? { recommended_cap_mode: triggered ? "fixed2" as const : "convergence" as const } : {}),
  };
}
