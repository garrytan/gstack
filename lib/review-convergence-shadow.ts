/**
 * review-convergence-shadow — unconditional, strictly read-only shadow telemetry
 * for review objectives (including ordinary 1-2 round clean merges).
 *
 * Strict invariants:
 * - Never mutates BranchRoundLedger, review plans, dispatch gates, or exit codes.
 * - Never creates unclaimed projects/<slug>/ buckets before slug identity is claimed.
 * - Preserves cumulative wall-clock hours and active execution hours separately
 *   via a locked monotonic meta sidecar so rotation never resets objective start age.
 * - Captures honest timestamped decision-point cost (null when unobserved, never
 *   fabricated), structured findings, lineage, and anti-hindsight soak accounting.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { branchKey, type Env } from "./approval-record";
import {
  CONVERGENCE_SCHEMA_VERSION,
  evaluateConvergence,
  isConvergencePilotEnabled,
  type ConvergenceDecision,
  type DecisionPointInput,
} from "./review-convergence";
import {
  bindLiveDecisionInput,
  estimateCurrentPrWallSeconds,
  hasPriorLockedStop,
  isSafePathUnderProjects,
  isStructurallyValidInput,
  isSupersededStopForR171Lock,
  readConvergenceStateFile,
  resolveVerifiedR4Authorization,
  verifyHeadAlignment,
  type PilotBranchLedger,
  type PilotBranchStop,
  type PilotBranchSummary,
} from "./review-convergence-pilot";
import { withFileLock } from "./spend-ledger";
import { resolveStateRoot } from "./state-root";

const MAX_SHADOW_READ_BYTES = 4 * 1024 * 1024;
const MAX_SHADOW_ROTATE_BYTES = 2 * 1024 * 1024;
const OBJECTIVE_COST_ENV = "GSTACK_OBJECTIVE_COST_USD";
const OBJECTIVE_LIST_COST_ENV = "GSTACK_OBJECTIVE_LIST_COST_USD";
const OBJECTIVE_CHARGED_COST_ENV = "GSTACK_OBJECTIVE_CHARGED_COST_USD";
const THREAD_ID_ENV = "GSTACK_THREAD_ID";
const MULTI_PR_SHARED_THREAD_ENV = "GSTACK_MULTI_PR_SHARED_THREAD";
const SKIP_SHADOW_ENV = "GSTACK_SKIP_SHADOW_TELEMETRY";

export interface ShadowTimingTelemetry {
  objective_started_at_utc: string;
  cumulative_wall_clock_hours: number;
  cumulative_active_execution_hours: number;
  wall_clock_elapsed_ms: number;
  active_execution_ms: number;
}

export interface ShadowCostTelemetry {
  observed: boolean;
  source: "convergence_state" | "env" | "unavailable";
  decision_point_cumulative_list_usd: number | null;
  decision_point_cumulative_charged_usd: number | null;
  round_review_cost_usd: number | null;
  round_implementation_cost_usd: number | null;
}

export interface ShadowFindingsTelemetry {
  open_critical: number;
  open_high: number;
  open_medium: number;
  open_low: number;
  cosmetic_only_findings: number;
  unknown_severity: number;
  closures_since_prev: number | null;
  new_substantive_since_prev: number | null;
  reopened_closed_count: number;
  severe_regression_count: number;
  scope_drift_detected: boolean;
  missing_evidence_blockers: number;
  stale_revision: boolean;
  open_blockers_count: number;
  open_blocker_ids: string[];
  per_round_counts: Array<{ round: number; head: string; status: string; blocking_open: number }>;
}

export interface ShadowLineageTelemetry {
  objective_id: string;
  repo: string;
  pr_number: number | null;
  attempt_index: number;
  round_index: number;
  supersedes_pr: string | null;
  head_sha: string;
  verified_head_sha: string | null;
  tree_sha: string;
  wtree_sha: string;
  dirty: boolean;
  branch: string;
  thread_id: string | null;
  multi_pr_shared_thread: boolean;
  predecessor_count: number;
  objective_rounds_total: number;
  prior_stop_locked: boolean;
}

export interface ShadowConvergenceTelemetry {
  schema_version: typeof CONVERGENCE_SCHEMA_VERSION;
  recorded_at_utc: string;
  pilot_enabled: boolean;
  shadow_only: boolean;
  non_mutating: true;
  event_kind: "plan" | "pass" | "stop" | "dispatch";
  next_step: string | null;
  standing_allowed: boolean;
  standing_mode: string;
  standing_cap: number;
  completed_rounds: number;
  timing: ShadowTimingTelemetry;
  cost: ShadowCostTelemetry;
  findings: ShadowFindingsTelemetry;
  lineage: ShadowLineageTelemetry;
  outcome_accounting: {
    first_attempt_clean_land: boolean | null;
    eventual_safe_land: boolean | null;
    soak_maturity: "in_progress" | "provisional" | "mature";
  };
  shadow_evaluation: {
    evaluated: boolean;
    would_decision: string | null;
    would_allow_continue: boolean | null;
    would_next_round: number | null;
    would_stop_reasons: string[];
    note?: string;
  };
}

interface ShadowClockSummary {
  earliestStartMs: number | null;
  maxWallMs: number;
  maxActiveMs: number;
}

export function convergenceShadowPath(env: Env, slug: string, branch: string): string {
  return path.join(resolveStateRoot(env), "projects", slug, "convergence-shadow", `${branchKey(branch)}.jsonl`);
}

function convergenceShadowMetaPath(shadowFile: string): string {
  return shadowFile.replace(/\.jsonl$/, ".meta.json");
}

function finiteNonNegative(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function parsePrNumber(ref: string | null | undefined, explicit?: number | null): number | null {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit > 0) return explicit;
  if (typeof ref !== "string") return null;
  const m = /#(\d+)\b/.exec(ref) ?? /^(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function readShadowMetaSidecar(shadowFile: string, stateRoot: string): ShadowClockSummary | null {
  const metaFile = convergenceShadowMetaPath(shadowFile);
  if (!isSafePathUnderProjects(stateRoot, metaFile)) return null;
  try {
    const st = fs.lstatSync(metaFile);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 65_536) return null;
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Partial<ShadowClockSummary>;
    return {
      earliestStartMs: typeof parsed.earliestStartMs === "number" && Number.isFinite(parsed.earliestStartMs) ? parsed.earliestStartMs : null,
      maxWallMs: finiteNonNegative(parsed.maxWallMs) ? parsed.maxWallMs : 0,
      maxActiveMs: finiteNonNegative(parsed.maxActiveMs) ? parsed.maxActiveMs : 0,
    };
  } catch {
    return null;
  }
}

export function readPriorShadowSummary(shadowFile: string, stateRoot: string): ShadowClockSummary {
  const meta = readShadowMetaSidecar(shadowFile, stateRoot);
  let earliestStartMs: number | null = meta?.earliestStartMs ?? null;
  let maxWallMs = meta?.maxWallMs ?? 0;
  let maxActiveMs = meta?.maxActiveMs ?? 0;
  if (!isSafePathUnderProjects(stateRoot, shadowFile)) return { earliestStartMs, maxWallMs, maxActiveMs };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(shadowFile);
  } catch {
    return { earliestStartMs, maxWallMs, maxActiveMs };
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_SHADOW_READ_BYTES) {
    return { earliestStartMs, maxWallMs, maxActiveMs };
  }
  let text = "";
  try {
    text = fs.readFileSync(shadowFile, "utf8");
  } catch {
    return { earliestStartMs, maxWallMs, maxActiveMs };
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { timing?: Partial<ShadowTimingTelemetry> };
      const t = row.timing;
      if (!t) continue;
      const startMs = typeof t.objective_started_at_utc === "string" ? Date.parse(t.objective_started_at_utc) : NaN;
      if (Number.isFinite(startMs) && (earliestStartMs === null || startMs < earliestStartMs)) earliestStartMs = startMs;
      if (finiteNonNegative(t.wall_clock_elapsed_ms) && t.wall_clock_elapsed_ms > maxWallMs) maxWallMs = t.wall_clock_elapsed_ms;
      if (finiteNonNegative(t.active_execution_ms) && t.active_execution_ms > maxActiveMs) maxActiveMs = t.active_execution_ms;
    } catch {
      // Skip corrupt shadow line.
    }
  }
  return { earliestStartMs, maxWallMs, maxActiveMs };
}

function mergeActiveIntervalsMs(intervals: Array<[number, number]>): number {
  const sorted = intervals
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a)
    .sort((x, y) => x[0] - y[0]);
  if (sorted.length === 0) return 0;
  let total = 0;
  let [curStart, curEnd] = sorted[0]!;
  for (let i = 1; i < sorted.length; i += 1) {
    const [nextStart, nextEnd] = sorted[i]!;
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  total += curEnd - curStart;
  return Math.max(0, Math.round(total));
}

export function parseReviewLogMeta(reviewLogPath: string): {
  earliestTsMs: number | null;
  counts: { critical: number; high: number; medium: number; low: number; cosmetic: number; unknown: number };
} {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, cosmetic: 0, unknown: 0 };
  let earliestTsMs: number | null = null;
  if (!reviewLogPath || !fs.existsSync(reviewLogPath)) return { earliestTsMs, counts };
  let text = "";
  try {
    const st = fs.lstatSync(reviewLogPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_SHADOW_READ_BYTES) return { earliestTsMs, counts };
    text = fs.readFileSync(reviewLogPath, "utf8");
  } catch {
    return { earliestTsMs, counts };
  }
  const shipRows: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (!row || typeof row !== "object") continue;
      if (row.skill === "review" && row.via === "ship") {
        shipRows.push(row);
        const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
        if (Number.isFinite(ts) && (earliestTsMs === null || ts < earliestTsMs)) earliestTsMs = ts;
      }
    } catch {
      // Skip malformed log row.
    }
  }
  const lastRow = shipRows.at(-1);
  if (lastRow && Array.isArray(lastRow.findings)) {
    for (const f of lastRow.findings as Array<Record<string, unknown>>) {
      if (!f || typeof f !== "object") continue;
      if (f.action === "fixed" || f.action === "resolved" || f.action === "dismissed") continue;
      const sev = typeof f.severity === "string" ? f.severity.trim().toLowerCase() : "";
      if (sev === "critical") counts.critical += 1;
      else if (sev === "high") counts.high += 1;
      else if (sev === "medium") counts.medium += 1;
      else if (sev === "low") counts.low += 1;
      else if (sev === "informational" || sev === "advisory" || sev === "info") counts.cosmetic += 1;
      else counts.unknown += 1;
    }
  }
  return { earliestTsMs, counts };
}

export function computeObjectiveTiming(
  summary: PilotBranchSummary,
  ledger: PilotBranchLedger,
  state: DecisionPointInput | null,
  priorShadow: ShadowClockSummary,
  reviewLogEarliestMs: number | null,
  nowMs: number,
): ShadowTimingTelemetry {
  const candidates: number[] = [];
  if (priorShadow.earliestStartMs !== null) candidates.push(priorShadow.earliestStartMs);
  if (reviewLogEarliestMs !== null) candidates.push(reviewLogEarliestMs);
  for (const r of [...summary.records, ...ledger.rounds]) {
    const ms = Date.parse(r.started_at);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  for (const s of [...summary.stops, ...ledger.stops]) {
    const ms = Date.parse(s.at);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  if (state?.lineage?.objective_started_at_utc) {
    const ms = Date.parse(state.lineage.objective_started_at_utc);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  const startMs = candidates.length > 0 ? Math.min(...candidates, nowMs) : nowMs;
  const predWallMs = (state?.lineage?.predecessor_attempts ?? []).reduce(
    (acc, p) => acc + Math.max(0, p.elapsed_wall_seconds * 1000),
    0,
  );
  const stateCurWallMs = state ? Math.max(0, state.lineage.current_pr_elapsed_wall_seconds * 1000) : 0;
  const wallMs = Math.max(nowMs - startMs, predWallMs + stateCurWallMs, priorShadow.maxWallMs, 0);

  const intervals: Array<[number, number]> = [];
  const seen = new Set<string>();
  for (const r of [...summary.records, ...ledger.rounds]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const sMs = Date.parse(r.started_at);
    if (!Number.isFinite(sMs)) continue;
    const eMs = r.completed_at ? Date.parse(r.completed_at) : nowMs;
    if (!Number.isFinite(eMs)) continue;
    intervals.push([sMs, Math.max(sMs, eMs)]);
  }
  const activeMs = Math.max(mergeActiveIntervalsMs(intervals), priorShadow.maxActiveMs, 0);

  return {
    objective_started_at_utc: new Date(startMs).toISOString(),
    cumulative_wall_clock_hours: Math.round((wallMs / 3_600_000) * 1e6) / 1e6,
    cumulative_active_execution_hours: Math.round((activeMs / 3_600_000) * 1e6) / 1e6,
    wall_clock_elapsed_ms: Math.round(wallMs),
    active_execution_ms: Math.round(activeMs),
  };
}

function parseEnvUsd(env: Env, key: string): number | null {
  const raw = env[key];
  if (typeof raw !== "string" || !raw.trim()) return null;
  const n = Number(raw.trim());
  return finiteNonNegative(n) ? Math.round(n * 1e6) / 1e6 : null;
}

function computeShadowCost(env: Env, state: DecisionPointInput | null): ShadowCostTelemetry {
  const envCharged = parseEnvUsd(env, OBJECTIVE_CHARGED_COST_ENV);
  if (state) {
    const predReview = state.lineage.predecessor_attempts.reduce((acc, p) => acc + p.review_cost_usd, 0);
    const predImpl = state.lineage.predecessor_attempts.reduce((acc, p) => acc + p.implementation_cost_usd, 0);
    const listTotal = Math.round((predReview + predImpl + state.lineage.current_pr_review_cost_usd + state.lineage.current_pr_implementation_cost_usd) * 1e6) / 1e6;
    const latest = state.rounds[state.rounds.length - 1];
    return {
      observed: true,
      source: "convergence_state",
      decision_point_cumulative_list_usd: listTotal,
      decision_point_cumulative_charged_usd: envCharged,
      round_review_cost_usd: finiteNonNegative(latest?.round_review_cost_usd) ? latest!.round_review_cost_usd! : null,
      round_implementation_cost_usd: finiteNonNegative(latest?.round_implementation_cost_usd) ? latest!.round_implementation_cost_usd! : null,
    };
  }
  const envListVal = parseEnvUsd(env, OBJECTIVE_LIST_COST_ENV);
  const envGenericVal = parseEnvUsd(env, OBJECTIVE_COST_ENV);
  const envList = envListVal !== null && envGenericVal !== null ? Math.max(envListVal, envGenericVal) : (envListVal ?? envGenericVal);
  if (envList !== null || envCharged !== null) {
    return {
      observed: true,
      source: "env",
      decision_point_cumulative_list_usd: envList,
      decision_point_cumulative_charged_usd: envCharged,
      round_review_cost_usd: null,
      round_implementation_cost_usd: null,
    };
  }
  return {
    observed: false,
    source: "unavailable",
    decision_point_cumulative_list_usd: null,
    decision_point_cumulative_charged_usd: null,
    round_review_cost_usd: null,
    round_implementation_cost_usd: null,
  };
}

function buildShadowFindings(
  summary: PilotBranchSummary,
  logCounts: { critical: number; high: number; medium: number; low: number; cosmetic: number; unknown: number },
  raw: DecisionPointInput | null,
  shadowDecision: ConvergenceDecision | null,
): ShadowFindingsTelemetry {
  let openCritical = logCounts.critical;
  let openHigh = logCounts.high;
  let openMedium = logCounts.medium;
  let openLow = logCounts.low;
  let cosmeticOnly = logCounts.cosmetic;
  let missingEvidenceBlockers = 0;
  let scopeDriftDetected = false;
  let staleRevision = summary.revision.dirty || summary.revision.wtree !== summary.revision.tree;

  if (raw && raw.rounds.length > 0) {
    const latest = raw.rounds[raw.rounds.length - 1]!;
    scopeDriftDetected = Boolean(latest.scope_drift_detected);
    if (latest.evaluated_head_sha.trim().toLowerCase() !== summary.revision.head.trim().toLowerCase()) staleRevision = true;
    if (latest.evaluated_tree_sha && latest.evaluated_tree_sha.trim().toLowerCase() !== summary.revision.tree.trim().toLowerCase()) staleRevision = true;
    const openFindings = (latest.findings ?? []).filter(
      (f) => f.status === "open" || f.status === "reopened" || f.status === "new_regression",
    );
    openCritical = openFindings.filter((f) => f.classification === "substantive_blocker" && f.severity === "critical").length;
    openHigh = openFindings.filter((f) => f.classification === "substantive_blocker" && f.severity === "high").length;
    openMedium = openFindings.filter((f) => f.classification === "substantive_blocker" && f.severity === "medium").length;
    openLow = openFindings.filter((f) => f.classification === "substantive_blocker" && f.severity === "low").length;
    cosmeticOnly = openFindings.filter((f) => f.classification === "cosmetic_advisory").length;
    missingEvidenceBlockers = (latest.findings ?? []).filter(
      (f) => f.classification === "substantive_blocker" && (!f.evidence || f.evidence.reproducer_type === "none" || !f.evidence.reproducer_ref?.trim() || !f.evidence.verification_receipt?.trim()),
    ).length;
  }

  return {
    open_critical: openCritical,
    open_high: openHigh,
    open_medium: openMedium,
    open_low: openLow,
    cosmetic_only_findings: cosmeticOnly,
    unknown_severity: raw ? 0 : logCounts.unknown,
    closures_since_prev: shadowDecision ? shadowDecision.dedup_summary.verified_closures_count : null,
    new_substantive_since_prev: shadowDecision ? shadowDecision.dedup_summary.new_substantive_count : null,
    reopened_closed_count: shadowDecision ? shadowDecision.dedup_summary.recurring_closed_count : 0,
    severe_regression_count: shadowDecision ? shadowDecision.dedup_summary.serious_regression_count : 0,
    scope_drift_detected: scopeDriftDetected,
    missing_evidence_blockers: missingEvidenceBlockers,
    stale_revision: staleRevision,
    open_blockers_count: summary.unresolved_blockers.length,
    open_blocker_ids: [...summary.unresolved_blockers],
    per_round_counts: summary.records.map((r, idx) => ({
      round: idx + 1,
      head: r.head.slice(0, 12),
      status: r.status,
      blocking_open: r.blocking_open.length,
    })),
  };
}

function evaluateShadowOnly(
  cwd: string,
  raw: DecisionPointInput | null,
  env: Env,
  summary: PilotBranchSummary,
  ledger: PilotBranchLedger,
  priorLocked: boolean,
  opts: { prBody?: string; nowMs: number; isSupersededStop?: (s: PilotBranchStop) => boolean; isAncestor?: (ancestor: string, descendant: string) => boolean },
): { decision: ConvergenceDecision | null; summary: ShadowConvergenceTelemetry["shadow_evaluation"] } {
  if (!raw) {
    return {
      decision: null,
      summary: {
        evaluated: false,
        would_decision: null,
        would_allow_continue: null,
        would_next_round: null,
        would_stop_reasons: priorLocked ? ["prior_r171_stop_locked"] : [],
        note: "no_structured_convergence_state",
      },
    };
  }
  try {
    if (summary.records.some((r) => !r.read_only && r.status === "stopped")) {
      return {
        decision: null,
        summary: {
          evaluated: true,
          would_decision: "stop_evidence_incomplete",
          would_allow_continue: false,
          would_next_round: null,
          would_stop_reasons: ["non_verified_stopped_round"],
        },
      };
    }
    if (summary.rounds > 0 && raw.rounds.length !== summary.rounds) {
      return {
        decision: null,
        summary: {
          evaluated: true,
          would_decision: "stop_lineage_violation",
          would_allow_continue: false,
          would_next_round: null,
          would_stop_reasons: ["counter_reset_detected"],
        },
      };
    }
    const alignment = verifyHeadAlignment(cwd, raw, summary, opts.isAncestor);
    if (!alignment.ok) {
      return {
        decision: null,
        summary: {
          evaluated: true,
          would_decision: alignment.reason === "counter_reset_detected" ? "stop_lineage_violation" : "stop_stale_revision",
          would_allow_continue: false,
          would_next_round: null,
          would_stop_reasons: [alignment.reason],
        },
      };
    }
    const r4AuthBinding = resolveVerifiedR4Authorization(cwd, env, raw, summary, alignment.boundHead);
    const liveWallSeconds = estimateCurrentPrWallSeconds(summary, ledger, raw, opts.nowMs);
    const bound = bindLiveDecisionInput(raw, env, summary, ledger, {
      prBody: opts.prBody,
      nowMs: opts.nowMs,
      forcePilotEnabled: true,
      liveWallSeconds,
      boundHeadSha: alignment.boundHead,
      boundTreeSha: alignment.boundTree,
      isSupersededStop: opts.isSupersededStop ?? ((s) => isSupersededStopForR171Lock(s, summary)),
      r4AuthBinding,
    });
    if (!bound.ok) {
      return {
        decision: null,
        summary: {
          evaluated: true,
          would_decision: "stop_anti_hindsight_violation",
          would_allow_continue: false,
          would_next_round: null,
          would_stop_reasons: [bound.reason],
        },
      };
    }
    const decision = evaluateConvergence(bound.input);
    return {
      decision,
      summary: {
        evaluated: true,
        would_decision: decision.decision,
        would_allow_continue: decision.allow_continue,
        would_next_round: decision.next_allowed_round,
        would_stop_reasons: [...decision.stop_reasons],
      },
    };
  } catch {
    return {
      decision: null,
      summary: {
        evaluated: false,
        would_decision: null,
        would_allow_continue: null,
        would_next_round: null,
        would_stop_reasons: [],
        note: "eval_error",
      },
    };
  }
}

function persistShadowLocked(shadowFile: string, stateRoot: string, entry: ShadowConvergenceTelemetry): void {
  fs.mkdirSync(path.dirname(shadowFile), { recursive: true, mode: 0o700 });
  if (!isSafePathUnderProjects(stateRoot, shadowFile)) return;
  withFileLock(shadowFile, () => {
    const prev = readPriorShadowSummary(shadowFile, stateRoot);
    const entryStartMs = Date.parse(entry.timing.objective_started_at_utc);
    const earliestStartMs =
      prev.earliestStartMs !== null && Number.isFinite(entryStartMs)
        ? Math.min(prev.earliestStartMs, entryStartMs)
        : prev.earliestStartMs ?? (Number.isFinite(entryStartMs) ? entryStartMs : null);
    const maxWallMs = Math.max(prev.maxWallMs, entry.timing.wall_clock_elapsed_ms);
    const maxActiveMs = Math.max(prev.maxActiveMs, entry.timing.active_execution_ms);
    if (earliestStartMs !== null) entry.timing.objective_started_at_utc = new Date(earliestStartMs).toISOString();
    entry.timing.wall_clock_elapsed_ms = maxWallMs;
    entry.timing.active_execution_ms = maxActiveMs;
    entry.timing.cumulative_wall_clock_hours = Math.round((maxWallMs / 3_600_000) * 1e6) / 1e6;
    entry.timing.cumulative_active_execution_hours = Math.round((maxActiveMs / 3_600_000) * 1e6) / 1e6;

    try {
      const st = fs.lstatSync(shadowFile);
      if (st.isFile() && !st.isSymbolicLink() && st.size >= MAX_SHADOW_ROTATE_BYTES) {
        const rotated = `${shadowFile}.1`;
        if (isSafePathUnderProjects(stateRoot, rotated)) fs.renameSync(shadowFile, rotated);
      }
    } catch {
      // File may not exist yet.
    }

    fs.appendFileSync(shadowFile, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    const metaFile = convergenceShadowMetaPath(shadowFile);
    if (isSafePathUnderProjects(stateRoot, metaFile)) {
      const tmp = `${metaFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ earliestStartMs, maxWallMs, maxActiveMs }) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, metaFile);
    }
  });
}

export function recordShadowConvergenceTelemetry(
  cwd: string,
  env: Env,
  args: {
    summary: PilotBranchSummary;
    ledger: PilotBranchLedger;
    eventKind: "plan" | "pass" | "stop" | "dispatch";
    nextStep?: string | null;
    standingAllowed: boolean;
    standingMode: string;
    prBody?: string;
    prNumber?: number | null;
    convergenceInput?: DecisionPointInput;
    nowMs?: number;
    allowCreateProjectDir?: boolean;
    isSupersededStop?: (s: PilotBranchStop) => boolean;
    isAncestor?: (ancestor: string, descendant: string) => boolean;
  },
): ShadowConvergenceTelemetry | null {
  if (env[SKIP_SHADOW_ENV] === "1") return null;
  try {
    const nowMs = args.nowMs ?? Date.now();
    const { summary, ledger } = args;
    const stateRoot = resolveStateRoot(env);
    const projectDir = path.join(stateRoot, "projects", summary.slug);
    const shadowFile = convergenceShadowPath(env, summary.slug, summary.branch);
    if (!isSafePathUnderProjects(stateRoot, shadowFile)) return null;

    const raw = args.convergenceInput
      ? isStructurallyValidInput(args.convergenceInput)
        ? args.convergenceInput
        : null
      : readConvergenceStateFile(env, summary.slug, summary.branch);
    const priorShadow = readPriorShadowSummary(shadowFile, stateRoot);
    const logMeta = parseReviewLogMeta(summary.review_log);
    const timing = computeObjectiveTiming(summary, ledger, raw, priorShadow, logMeta.earliestTsMs, nowMs);
    const cost = computeShadowCost(env, raw);
    const stopCheck = args.isSupersededStop ?? ((s: PilotBranchStop) => isSupersededStopForR171Lock(s, summary));
    const priorLocked =
      Boolean(raw?.lineage?.prior_r171_stop_locked) ||
      hasPriorLockedStop(ledger, args.prBody, { isSupersededStop: stopCheck });
    const pilotEnabled = isConvergencePilotEnabled(env);
    const shadowEval = evaluateShadowOnly(cwd, raw, env, summary, ledger, priorLocked, {
      prBody: args.prBody,
      nowMs,
      isSupersededStop: stopCheck,
      isAncestor: args.isAncestor,
    });

    const predCount = raw?.lineage?.predecessor_attempts?.length ?? 0;
    const predRounds = (raw?.lineage?.predecessor_attempts ?? []).reduce((acc, p) => acc + p.rounds_used, 0);
    const threadId = typeof env[THREAD_ID_ENV] === "string" && env[THREAD_ID_ENV]!.trim() ? env[THREAD_ID_ENV]!.trim() : null;
    const entry: ShadowConvergenceTelemetry = {
      schema_version: CONVERGENCE_SCHEMA_VERSION,
      recorded_at_utc: new Date(nowMs).toISOString(),
      pilot_enabled: pilotEnabled,
      shadow_only: !pilotEnabled,
      non_mutating: true,
      event_kind: args.eventKind,
      next_step: args.nextStep ?? null,
      standing_allowed: args.standingAllowed,
      standing_mode: args.standingMode,
      standing_cap: summary.cap,
      completed_rounds: summary.rounds,
      timing,
      cost,
      findings: buildShadowFindings(summary, logMeta.counts, raw, shadowEval.decision),
      lineage: {
        objective_id: raw?.lineage?.objective_id ?? `${summary.slug}:${summary.branch}`,
        repo: summary.slug,
        pr_number: parsePrNumber(raw?.lineage?.current_pr_ref, args.prNumber),
        attempt_index: predCount + 1,
        round_index: summary.rounds,
        supersedes_pr: raw?.lineage?.supersedes_ref ?? null,
        head_sha: summary.revision.head,
        verified_head_sha: summary.evidence?.valid ? summary.evidence.head : null,
        tree_sha: summary.revision.tree,
        wtree_sha: summary.revision.wtree,
        dirty: summary.revision.dirty,
        branch: summary.branch,
        thread_id: threadId,
        multi_pr_shared_thread: env[MULTI_PR_SHARED_THREAD_ENV] === "1",
        predecessor_count: predCount,
        objective_rounds_total: predRounds + summary.rounds,
        prior_stop_locked: priorLocked,
      },
      outcome_accounting: {
        first_attempt_clean_land: null,
        eventual_safe_land: null,
        soak_maturity: "in_progress",
      },
      shadow_evaluation: shadowEval.summary,
    };

    if (args.allowCreateProjectDir === true || fs.existsSync(projectDir)) {
      persistShadowLocked(shadowFile, stateRoot, entry);
    }
    return entry;
  } catch {
    return null;
  }
}
