/**
 * review-convergence-shadow — unconditional, strictly fail-open read-only shadow
 * telemetry for review objectives (including ordinary 1-2 round clean merges).
 *
 * Strict invariants:
 * - Zero live enforcement path: never mutates BranchRoundLedger, review plans,
 *   dispatch gates, stdout/stderr, or exit codes (pilot_enabled is always false;
 *   shadow_only and non_mutating are always true).
 * - Explicit observation completeness: missing or unparseable inputs stay null with
 *   observation_status="incomplete" and exact missing_fields entries (never faked).
 * - Never creates unclaimed projects/<slug>/ buckets before slug identity is claimed.
 * - Preserves cumulative wall-clock hours and active execution hours separately
 *   via a locked monotonic meta sidecar so rotation never resets objective start age.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { branchKey, type Env } from "./approval-record";
import { isAuthoritativeForChannel, isLabSession } from "./lab-provenance";
import { readVersionedSlugCache, sanitizeSlug } from "./bin-context";
import {
  buildPilotPolicyConfig,
  clampLiveCosts,
  collectShadowMissingFields,
  computeShadowCost,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_SCHEMA_VERSION,
  CONVERGENCE_TOGGLE_ENV,
  evaluateConvergence,
  resolveExplicitCostCap,
  resolveExplicitElapsedCap,
  hasForbiddenHindsightKey,
  isRollbackEnvActive,
  isFiniteNonNegative,
  isStructurallyValidInput,
  mergeActiveIntervalsMs,
  parsePrNumber,
  round6,
  type ConvergenceDecision,
  type DecisionPointInput,
  type ShadowBranchLedger,
  type ShadowBranchStop,
  type ShadowBranchSummary,
  type ShadowConvergenceTelemetry,
  type ShadowTimingTelemetry,
} from "./review-convergence";
import { isOpenFinding } from "./headless-artifacts";
import {
  buildShadowFindings,
  FUTURE_CLOCK_SKEW_MS,
  type ShadowBranchRound,
  parseIsoUtcMs,
  TELEMETRY_CUTOVER,
  type ShadowReviewLogMeta,
} from "./review-convergence-types";
import {
  convergenceStatePath,
  isSafePathUnderProjects,
  isValidSkippedVoiceRow,
} from "./review-convergence-approvals";
import { resolveGstackVersion, resolveReviewCapMode } from "./review-convergence-bridge";
import { isReceiptStopPermanentWithLedger, isStopPermanentWithLedger } from "./review-convergence-voices";
import { resolveAuthoritativeRowFindings } from "./review-finding-state";
import { isAncestorCached } from "./review-stop-clearing";
import { receiptRuns } from "./ship-receipt";
import { spawnSync } from "./spawn-sync";
import { withFileLock } from "./spend-ledger";
import { resolveStateRoot } from "./state-root";

export { convergenceStatePath, isSafePathUnderProjects };

export {
  clampLiveCosts,
  isStructurallyValidInput,
  type ShadowBranchLedger,
  type ShadowBranchRound,
  type ShadowBranchStop,
  type ShadowBranchSummary,
  type ShadowConvergenceTelemetry,
  type ShadowCostTelemetry,
  type ShadowFindingsTelemetry,
  type ShadowLineageTelemetry,
  type ShadowObservationStatus,
  type ShadowTimingTelemetry,
} from "./review-convergence-types";

const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_SHADOW_READ_BYTES = 4 * 1024 * 1024;
const MAX_SHADOW_ROTATE_BYTES = 2 * 1024 * 1024;
const SHA40_RE = /^[0-9a-f]{40,64}$/i;
const THREAD_ID_ENV = "GSTACK_THREAD_ID";
const MULTI_PR_SHARED_THREAD_ENV = "GSTACK_MULTI_PR_SHARED_THREAD";
const SKIP_SHADOW_ENV = "GSTACK_SKIP_SHADOW_TELEMETRY";
const REJECTED_STATE_DECISIONS = new Set([
  "stop_anti_hindsight_violation",
  "stop_lineage_violation",
  "stop_stale_revision",
  "stop_retroactive_unlock_forbidden",
]);

interface ShadowClockSummary {
  earliestStartMs: number | null;
  maxWallMs: number | null;
  maxActiveMs: number | null;
}

const isSafeSlug = (slug: string): boolean =>
  Boolean(slug && slug !== "." && slug !== ".." && !slug.includes("/") && !slug.includes("\\") && !slug.includes("\0"));

function isOwnedProjectBucket(
  stateRoot: string,
  cwd: string,
  slug: string,
  env: Env,
  allowCreateProjectDir?: boolean,
): boolean {
  if (allowCreateProjectDir === true) return true;
  try {
    if (!fs.lstatSync(path.join(stateRoot, "projects", slug)).isDirectory()) return false;
  } catch {
    return false;
  }
  const explicit = sanitizeSlug((env.GSTACK_PROJECT_SLUG ?? "").trim());
  if (explicit) return explicit === slug;
  return readVersionedSlugCache(stateRoot, cwd, { scope: "repository" }) === slug;
}

export function convergenceShadowPath(env: Env, slug: string, branch: string): string {
  return path.join(resolveStateRoot(env), "projects", slug, "convergence-shadow", `${branchKey(branch)}.jsonl`);
}

function convergenceShadowMetaPath(shadowFile: string): string {
  return shadowFile.replace(/\.jsonl$/, ".meta.json");
}

function loadConvergenceState(
  env: Env,
  slug: string,
  branch: string,
): { status: "absent" | "valid" | "invalid"; state: DecisionPointInput | null } {
  if (!isSafeSlug(slug)) return { status: "invalid", state: null };
  const stateRoot = resolveStateRoot(env);
  const file = convergenceStatePath(env, slug, branch);
  if (!isSafePathUnderProjects(stateRoot, file)) return { status: "invalid", state: null };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
      ? { status: "absent", state: null }
      : { status: "invalid", state: null };
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_STATE_BYTES) return { status: "invalid", state: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return isStructurallyValidInput(parsed) ? { status: "valid", state: parsed } : { status: "invalid", state: null };
  } catch {
    return { status: "invalid", state: null };
  }
}

function isSupersededStopForR171Lock(
  stop: Pick<ShadowBranchStop, "source" | "unresolved_blockers">,
  summary: Pick<ShadowBranchSummary, "rounds" | "cap">,
): boolean {
  return stop.source === "cap-refusal" && !stop.unresolved_blockers.some((b) => Boolean(b && b !== "?::")) && summary.rounds < summary.cap;
}

export function hasPriorLockedStop(
  ledger: Pick<ShadowBranchLedger, "stops" | "external_prior_stop_locked"> & { rounds?: readonly ShadowBranchRound[] },
  summaryStops: readonly ShadowBranchStop[],
  prBody?: string,
  opts: { isSupersededStop?: (s: ShadowBranchStop) => boolean; isStrictAncestor?: (a: string, d: string) => boolean; records?: readonly ShadowBranchRound[]; env?: Env } = {},
): boolean {
  if (ledger.external_prior_stop_locked === true) return true;
  const stops = (ledger.stops.length > 0 ? ledger.stops : summaryStops).filter((s) => isAuthoritativeForChannel(s, opts.env));
  const authRounds = [...(ledger.rounds ?? []), ...(opts.records ?? [])].filter((r) => isAuthoritativeForChannel(r, opts.env));
  for (const s of stops) {
    if (isStopPermanentWithLedger(s, stops, authRounds, opts.isStrictAncestor) && !(s.source === "cap-refusal" && opts.isSupersededStop?.(s))) return true;
  }
  return typeof prBody === "string" && prBody.trim().length > 0 && receiptRuns(prBody).some((r) => isAuthoritativeForChannel(r, opts.env) && isReceiptStopPermanentWithLedger(r, stops, authRounds, opts.isStrictAncestor));
}

const defaultIsAncestor = (cwd: string, ancestor: string, descendant: string): boolean =>
  SHA40_RE.test(ancestor) && SHA40_RE.test(descendant) && isAncestorCached(cwd, ancestor, descendant);

function verifyHeadAlignment(
  cwd: string,
  raw: DecisionPointInput,
  summary: ShadowBranchSummary,
  isAncestorFn?: (ancestor: string, descendant: string) => boolean,
  env: Env = process.env,
): { ok: true; boundHead: string; boundTree?: string; isAncestorHead: boolean } | { ok: false; reason: string } {
  const rev = summary.revision;
  const checkAnc = isAncestorFn ?? ((a: string, d: string) => defaultIsAncestor(cwd, a, d));
  const localFix = summary.records.filter((r) => !r.read_only && isAuthoritativeForChannel(r, env));
  const offset = raw.rounds.length - localFix.length;
  if (offset < 0) return { ok: false, reason: "counter_reset_detected" };
  for (let i = 0; i < localFix.length; i += 1) {
    const rec = localFix[i]!;
    const sr = raw.rounds[offset + i]!;
    const srHead = sr.evaluated_head_sha.trim().toLowerCase();
    if (!SHA40_RE.test(srHead) || srHead !== rec.head.trim().toLowerCase()) return { ok: false, reason: "stale_revision_sha" };
    if (sr.evaluated_tree_sha !== undefined && sr.evaluated_tree_sha !== null) {
      const srTree = sr.evaluated_tree_sha.trim().toLowerCase();
      if (!SHA40_RE.test(srTree) || srTree !== rec.tree.trim().toLowerCase()) return { ok: false, reason: "stale_tree_sha" };
    }
  }
  const latest = raw.rounds[raw.rounds.length - 1]!;
  const lastHead = latest.evaluated_head_sha.trim().toLowerCase();
  const liveHead = rev.head.trim().toLowerCase();
  const liveTree = rev.tree.trim().toLowerCase();
  const rawHead = raw.current_head_sha.trim().toLowerCase();
  if (!SHA40_RE.test(lastHead) || !SHA40_RE.test(rawHead)) return { ok: false, reason: "stale_revision_sha" };
  if (lastHead !== liveHead && !checkAnc(lastHead, liveHead)) return { ok: false, reason: "stale_revision_sha" };
  if (rawHead !== liveHead && rawHead !== lastHead) return { ok: false, reason: "stale_revision_sha" };

  const cleanTree = !rev.dirty && rev.wtree.trim().toLowerCase() === liveTree;
  if (!cleanTree) return { ok: false, reason: "stale_tree_sha" };

  let lastTree: string | undefined;
  if (latest.evaluated_tree_sha !== undefined && latest.evaluated_tree_sha !== null) {
    const trimmed = latest.evaluated_tree_sha.trim().toLowerCase();
    if (!SHA40_RE.test(trimmed)) return { ok: false, reason: "stale_tree_sha" };
    lastTree = trimmed;
  }
  let rawTree: string | undefined;
  if (raw.current_tree_sha !== undefined && raw.current_tree_sha !== null) {
    const trimmed = raw.current_tree_sha.trim().toLowerCase();
    if (!SHA40_RE.test(trimmed)) return { ok: false, reason: "stale_tree_sha" };
    rawTree = trimmed;
  }
  if (lastHead === liveHead) {
    if ((lastTree && lastTree !== liveTree) || (rawTree && rawTree !== liveTree)) return { ok: false, reason: "stale_tree_sha" };
    return { ok: true, boundHead: liveHead, boundTree: liveTree, isAncestorHead: false };
  }
  const authLocalTree = localFix.at(-1)?.tree?.trim().toLowerCase() || undefined;
  const authGitTree =
    !authLocalTree && !isAncestorFn && (lastTree || rawTree)
      ? spawnSync("git", ["rev-parse", "--verify", "--quiet", `${lastHead}^{tree}`], { cwd, encoding: "utf8", timeout: 10_000 }).stdout?.trim().toLowerCase() || undefined
      : undefined;
  const authoritativeLastTree = authLocalTree || authGitTree;
  if (lastTree) {
    if (authoritativeLastTree && lastTree !== authoritativeLastTree) return { ok: false, reason: "stale_tree_sha" };
    if (!authoritativeLastTree && !isAncestorFn) return { ok: false, reason: "stale_tree_sha" };
  }
  const expectedLastTree = authoritativeLastTree || (isAncestorFn ? lastTree : undefined);
  if (rawHead === liveHead) {
    if (rawTree && rawTree !== liveTree) return { ok: false, reason: "stale_tree_sha" };
  } else if (rawTree && (!expectedLastTree || rawTree !== expectedLastTree)) {
    return { ok: false, reason: "stale_tree_sha" };
  }
  return { ok: true, boundHead: lastHead, boundTree: expectedLastTree || undefined, isAncestorHead: true };
}

function estimateCurrentPrWallSeconds(
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  raw: DecisionPointInput,
  priorShadow: ShadowClockSummary,
  reviewLogEarliestMs: number | null,
  nowMs: number,
  env?: Env,
): number {
  const predWall = raw.lineage.predecessor_attempts.reduce((acc, p) => acc + Math.max(0, p.elapsed_wall_seconds), 0);
  const branchCandidates: number[] = [];
  for (const r of [...summary.records, ...ledger.rounds]) {
    if (!r.read_only && isAuthoritativeForChannel(r, env)) { const ms = Date.parse(r.started_at); if (Number.isFinite(ms)) branchCandidates.push(ms); }
  }
  for (const r of raw.rounds) { const ms = Date.parse(r.evaluated_at_utc); if (Number.isFinite(ms)) branchCandidates.push(ms); }
  const branchWall = branchCandidates.length > 0 ? Math.max(0, Math.round((nowMs - Math.min(...branchCandidates, nowMs)) / 1000)) : 0;
  const objCandidates: number[] = [];
  if (priorShadow.earliestStartMs !== null) objCandidates.push(priorShadow.earliestStartMs);
  if (reviewLogEarliestMs !== null) objCandidates.push(reviewLogEarliestMs);
  for (const s of [...summary.stops, ...ledger.stops]) { if (!isAuthoritativeForChannel(s, env)) continue; const ms = Date.parse(s.at); if (Number.isFinite(ms)) objCandidates.push(ms); }
  const startMs = Date.parse(raw.lineage.objective_started_at_utc);
  if (Number.isFinite(startMs) && startMs <= nowMs) objCandidates.push(startMs);
  const residualWall = objCandidates.length > 0 ? Math.max(0, Math.round((nowMs - Math.min(...objCandidates, nowMs)) / 1000) - predWall) : 0;
  const priorWall = priorShadow.maxWallMs !== null ? Math.max(0, Math.round(priorShadow.maxWallMs / 1000) - predWall) : 0;
  return Math.max(raw.lineage.current_pr_elapsed_wall_seconds, branchWall, residualWall, priorWall);
}

function bindShadowDecisionInput(
  cwd: string,
  raw: DecisionPointInput,
  env: Env,
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  opts: { prBody?: string; nowMs: number; liveWallSeconds: number; boundHeadSha: string; boundTreeSha?: string; isSupersededStop: (s: ShadowBranchStop) => boolean },
): { ok: true; input: DecisionPointInput; costEnvClamped: boolean; r4MirrorError?: string } | { ok: false; reason: string } {
  if (hasForbiddenHindsightKey(raw)) return { ok: false, reason: "anti_hindsight_violation" };
  const decisionMs = parseIsoUtcMs(raw.decision_timestamp_utc);
  if (decisionMs === null || decisionMs > opts.nowMs + FUTURE_CLOCK_SKEW_MS) return { ok: false, reason: "anti_hindsight_violation" };
  const maxAllowedMs = decisionMs + FUTURE_CLOCK_SKEW_MS;
  const objStartMs = parseIsoUtcMs(raw.lineage.objective_started_at_utc);
  if (objStartMs === null || objStartMs > maxAllowedMs) return { ok: false, reason: "anti_hindsight_violation" };
  for (const p of raw.lineage.predecessor_attempts ?? []) {
    const pMs = parseIsoUtcMs(p.stopped_at_utc);
    if (pMs === null || pMs > maxAllowedMs) return { ok: false, reason: "anti_hindsight_violation" };
  }
  for (const r of raw.rounds) {
    const rMs = parseIsoUtcMs(r.evaluated_at_utc);
    if (rMs === null || rMs > maxAllowedMs) return { ok: false, reason: "anti_hindsight_violation" };
  }
  if (raw.captain_authorization) {
    const authMs = parseIsoUtcMs(raw.captain_authorization.authorized_at_utc);
    if (authMs === null || authMs > maxAllowedMs) return { ok: false, reason: "anti_hindsight_violation" };
  }
  const strictAnc = (a: string, d: string) => SHA40_RE.test(a) && SHA40_RE.test(d) && a.toLowerCase() !== d.toLowerCase() && defaultIsAncestor(cwd, a, d);
  const priorLocked = Boolean(raw.lineage.prior_r171_stop_locked) || hasPriorLockedStop(ledger, summary.stops, opts.prBody, { isSupersededStop: opts.isSupersededStop, isStrictAncestor: strictAnc, records: summary.records, env });
  const resolvedCap = resolveReviewCapMode(env);
  const envRollback = isRollbackEnvActive(env) || resolvedCap.rollbackActive;
  const rawCfg = raw.pilot_config;
  const rollbackActive = Boolean(rawCfg.rollback_state?.active) || envRollback;
  const boundHead = opts.boundHeadSha.trim().toLowerCase();
  const liveHead = summary.revision.head.trim().toLowerCase();
  const latestEvalTree = raw.rounds[raw.rounds.length - 1]?.evaluated_tree_sha;
  const rawSpecifiesTree = (raw.current_tree_sha !== undefined && raw.current_tree_sha !== null) || (latestEvalTree !== undefined && latestEvalTree !== null);
  const boundTree = rawSpecifiesTree
    ? (opts.boundTreeSha ? opts.boundTreeSha.trim().toLowerCase() : (boundHead === liveHead ? summary.revision.tree.trim().toLowerCase() : null))
    : null;
  const costCap = resolveExplicitCostCap(env, rawCfg.max_cumulative_cost_usd ?? null);
  const elapsedCap = resolveExplicitElapsedCap(env, rawCfg.max_cumulative_elapsed_hours ?? null);
  const costParseErrors: string[] = [];
  const costs = clampLiveCosts(raw, env, costParseErrors);
  const costEnvClamped = costParseErrors.length > 0;
  if (!costCap.ok) return { ok: false, reason: costCap.reason };
  if (!elapsedCap.ok) return { ok: false, reason: elapsedCap.reason };
  if (costEnvClamped) return { ok: false, reason: "invalid_cost_env" };
  const effectiveReviewUsd = costs.reviewUsd;
  const boundCaptainAuth = raw.captain_authorization
    ? { ...raw.captain_authorization, target_head_sha: raw.captain_authorization.target_head_sha.trim().toLowerCase() }
    : null;
  return {
    ok: true,
    costEnvClamped,
    input: {
      ...raw,
      rounds: raw.rounds.map((r) => ({
        ...r,
        evaluated_head_sha: r.evaluated_head_sha.trim().toLowerCase(),
        evaluated_tree_sha: typeof r.evaluated_tree_sha === "string" ? r.evaluated_tree_sha.trim().toLowerCase() : r.evaluated_tree_sha,
        findings: r.findings.map((f) => (f.evidence ? { ...f, evidence: { ...f.evidence, revision_sha: f.evidence.revision_sha.trim().toLowerCase() } } : f)),
      })),
      current_head_sha: boundHead,
      current_tree_sha: boundTree,
      captain_authorization: boundCaptainAuth,
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      lineage: { ...raw.lineage, prior_r171_stop_locked: priorLocked, current_pr_elapsed_wall_seconds: Math.max(raw.lineage.current_pr_elapsed_wall_seconds, opts.liveWallSeconds), current_pr_review_cost_usd: effectiveReviewUsd, current_pr_implementation_cost_usd: costs.implUsd, objective_list_cost_usd: costs.listOnlyUsd },
      pilot_config: buildPilotPolicyConfig({
        ...rawCfg,
        pilot_enabled: true,
        max_rounds: null,
        max_cumulative_cost_usd: costCap.ok ? costCap.maxCostUsd : 0,
        max_cumulative_elapsed_hours: elapsedCap.ok ? elapsedCap.maxHours : 0,
        rollback_state: {
          active: rollbackActive,
          triggered_at_utc: rawCfg.rollback_state?.triggered_at_utc ?? (envRollback ? new Date(opts.nowMs).toISOString() : null),
          triggered_reasons: envRollback ? [...new Set([...(rawCfg.rollback_state?.triggered_reasons ?? []), "rollback_env_active"])] : [...(rawCfg.rollback_state?.triggered_reasons ?? [])],
          reverted_to_policy: rollbackActive ? "hard_two_round_cap" : "pilot_active",
        },
      }, env),
    },
  };
}

function shadowLineageKey(objectiveId: string, prNumber: number | null): string {
  return prNumber != null ? `pr:${prNumber}` : `obj:${objectiveId}`;
}

function readShadowMetaSidecar(shadowFile: string, stateRoot: string, lineageKey?: string, fallbackKey?: string): ShadowClockSummary | null {
  const metaFile = convergenceShadowMetaPath(shadowFile);
  if (!isSafePathUnderProjects(stateRoot, metaFile)) return null;
  try {
    const st = fs.lstatSync(metaFile);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 65_536) return null;
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Partial<ShadowClockSummary & { lineageKey?: string }>;
    if (lineageKey && typeof parsed.lineageKey === "string" && parsed.lineageKey !== lineageKey && (!fallbackKey || parsed.lineageKey !== fallbackKey)) return null;
    return {
      earliestStartMs: typeof parsed.earliestStartMs === "number" && Number.isFinite(parsed.earliestStartMs) ? parsed.earliestStartMs : null,
      maxWallMs: isFiniteNonNegative(parsed.maxWallMs) ? parsed.maxWallMs : null,
      maxActiveMs: isFiniteNonNegative(parsed.maxActiveMs) ? parsed.maxActiveMs : null,
    };
  } catch {
    return null;
  }
}

function readPriorShadowSummary(shadowFile: string, stateRoot: string, lineageKey?: string, fallbackKey?: string): ShadowClockSummary {
  const meta = readShadowMetaSidecar(shadowFile, stateRoot, lineageKey, fallbackKey);
  let earliestStartMs: number | null = meta?.earliestStartMs ?? null;
  let maxWallMs: number | null = meta?.maxWallMs ?? null;
  let maxActiveMs: number | null = meta?.maxActiveMs ?? null;
  if (!isSafePathUnderProjects(stateRoot, shadowFile)) return { earliestStartMs, maxWallMs, maxActiveMs };
  try {
    const st = fs.lstatSync(shadowFile);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_SHADOW_READ_BYTES) return { earliestStartMs, maxWallMs, maxActiveMs };
    for (const line of fs.readFileSync(shadowFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as { timing?: Partial<ShadowTimingTelemetry>; lineage?: { objective_id?: string; pr_number?: number | null } };
        if (lineageKey && rec.lineage) {
          const recKey = shadowLineageKey(rec.lineage.objective_id ?? "", rec.lineage.pr_number ?? null);
          if (recKey !== lineageKey && (!fallbackKey || recKey !== fallbackKey)) continue;
        }
        const t = rec.timing;
        if (!t) continue;
        const startMs = typeof t.objective_started_at_utc === "string" ? Date.parse(t.objective_started_at_utc) : NaN;
        if (Number.isFinite(startMs) && (earliestStartMs === null || startMs < earliestStartMs)) earliestStartMs = startMs;
        if (isFiniteNonNegative(t.wall_clock_elapsed_ms) && (maxWallMs === null || t.wall_clock_elapsed_ms > maxWallMs)) maxWallMs = t.wall_clock_elapsed_ms;
        if (isFiniteNonNegative(t.active_execution_ms) && (maxActiveMs === null || t.active_execution_ms > maxActiveMs)) maxActiveMs = t.active_execution_ms;
      } catch {
        // Skip corrupt shadow line.
      }
    }
  } catch {
    // Missing or unreadable shadow log.
  }
  return { earliestStartMs, maxWallMs, maxActiveMs };
}

const SHADOW_VOICE_SKILLS = new Set(["adversarial-review", "edge-case-audit", "codex-review"]);

function resolveReviewRowFindings(
  lastRow: Record<string, unknown>,
  stateRoot: string,
  cwd: string,
): { ok: true; findings: Array<Record<string, unknown>> } | { ok: false; status: "malformed" | "unreadable" } {
  const res = resolveAuthoritativeRowFindings(lastRow, stateRoot, cwd);
  if (res.ok) return res;
  const malformed = res.reason.includes("invalid") || res.reason.includes("malformed") || res.reason.includes("not_array") || res.reason.includes("not_object");
  return { ok: false, status: malformed ? "malformed" : "unreadable" };
}

function parseReviewLogMeta(reviewLogPath: string, stateRoot: string, cwd: string, env: Env = process.env): ShadowReviewLogMeta {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, cosmetic: 0, unknown: 0 };
  if (!reviewLogPath) return { status: "missing", earliestTsMs: null, counts, malformedLines: 0 };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(reviewLogPath);
  } catch (err) {
    return { status: (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "missing" : "unreadable", earliestTsMs: null, counts, malformedLines: 0 };
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_SHADOW_READ_BYTES) return { status: "unreadable", earliestTsMs: null, counts, malformedLines: 0 };
  let text = "";
  try { text = fs.readFileSync(reviewLogPath, "utf8"); } catch { return { status: "unreadable", earliestTsMs: null, counts, malformedLines: 0 }; }
  let earliestTsMs: number | null = null;
  let malformedLines = 0;
  const shipRows: Record<string, unknown>[] = [];
  const voiceRows: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (!row || typeof row !== "object" || Array.isArray(row)) { malformedLines += 1; continue; }
      const isShipOrUnscoped = row.via === "ship" || row.via === undefined;
      if (isShipOrUnscoped && row.event !== "start" && isAuthoritativeForChannel(row, env)) {
        if (row.skill === "review") {
          shipRows.push(row);
          const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
          if (Number.isFinite(ts) && (earliestTsMs === null || ts < earliestTsMs)) earliestTsMs = ts;
        } else if (typeof row.skill === "string" && SHADOW_VOICE_SKILLS.has(row.skill)) {
          voiceRows.push(row);
        }
      }
    } catch { malformedLines += 1; }
  }
  if (shipRows.length === 0) return { status: malformedLines > 0 ? "malformed" : "no_ship_rows", earliestTsMs, counts, malformedLines };
  const lastRow = shipRows.at(-1)!;
  const resolved = resolveReviewRowFindings(lastRow, stateRoot, cwd);
  if (!resolved.ok) return { status: resolved.status, earliestTsMs, counts, malformedLines: malformedLines + (resolved.status === "malformed" ? 1 : 0) };
  const allFindings = [...resolved.findings];
  const lastHeadKey = typeof lastRow.commit_full === "string" ? lastRow.commit_full.trim().toLowerCase() : "";
  const lastPass = typeof lastRow.pass === "number" ? lastRow.pass : null;
  for (const vr of voiceRows) {
    const vStatus = typeof vr.status === "string" ? vr.status.trim().toLowerCase() : "";
    if (vStatus === "skipped") {
      if (!isValidSkippedVoiceRow(vr)) return { status: "malformed", earliestTsMs, counts, malformedLines: malformedLines + 1 };
      continue;
    }
    const vHead = typeof vr.commit_full === "string" ? vr.commit_full.trim().toLowerCase() : "";
    const vPass = typeof vr.pass === "number" ? vr.pass : null;
    if (vHead ? (lastHeadKey !== "" && vHead === lastHeadKey) : (lastPass !== null && vPass === lastPass)) {
      const vRes = resolveReviewRowFindings(vr, stateRoot, cwd);
      if (!vRes.ok) return { status: vRes.status, earliestTsMs, counts, malformedLines: malformedLines + (vRes.status === "malformed" ? 1 : 0) };
      allFindings.push(...vRes.findings);
    }
  }
  for (const f of allFindings) {
    if (!isOpenFinding(f)) continue;
    const sev = typeof f.severity === "string" ? f.severity.trim().replace(/^\[|\]$/g, "").toLowerCase() : "";
    if (sev === "critical" || sev === "p0") counts.critical += 1;
    else if (sev === "high" || sev === "p1") counts.high += 1;
    else if (sev === "medium" || sev === "p2") counts.medium += 1;
    else if (sev === "low" || sev === "p3") counts.low += 1;
    else if (sev === "informational" || sev === "advisory" || sev === "info" || sev === "nit") counts.cosmetic += 1;
    else counts.unknown += 1;
  }
  const binding =
    lastRow.review_binding && typeof lastRow.review_binding === "object" && !Array.isArray(lastRow.review_binding)
      ? (lastRow.review_binding as Record<string, unknown>)
      : null;
  const lastHeadSha =
    typeof lastRow.commit_full === "string" && SHA40_RE.test(lastRow.commit_full.trim())
      ? lastRow.commit_full.trim().toLowerCase()
      : null;
  const lastTreeSha =
    typeof binding?.end_wtree === "string" && SHA40_RE.test(binding.end_wtree.trim())
      ? binding.end_wtree.trim().toLowerCase()
      : typeof lastRow.tree === "string" && SHA40_RE.test(lastRow.tree.trim())
        ? lastRow.tree.trim().toLowerCase()
        : null;
  const lastBindingState =
    typeof binding?.state === "string" && binding.state.trim().length > 0
      ? binding.state.trim().toLowerCase()
      : null;
  return { status: "ok", earliestTsMs, counts, malformedLines, lastHeadSha, lastTreeSha, lastBindingState };
}

export function computeObjectiveTiming(
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  state: DecisionPointInput | null,
  priorShadow: ShadowClockSummary,
  reviewLogEarliestMs: number | null,
  nowMs: number,
  env?: Env,
): ShadowTimingTelemetry {
  const candidates: number[] = [];
  if (priorShadow.earliestStartMs !== null) candidates.push(priorShadow.earliestStartMs);
  if (reviewLogEarliestMs !== null) candidates.push(reviewLogEarliestMs);
  for (const r of [...summary.records, ...ledger.rounds]) { if (!isAuthoritativeForChannel(r, env)) continue; const ms = Date.parse(r.started_at); if (Number.isFinite(ms)) candidates.push(ms); }
  for (const s of [...summary.stops, ...ledger.stops]) { if (!isAuthoritativeForChannel(s, env)) continue; const ms = Date.parse(s.at); if (Number.isFinite(ms)) candidates.push(ms); }
  if (state?.lineage?.objective_started_at_utc) { const ms = Date.parse(state.lineage.objective_started_at_utc); if (Number.isFinite(ms)) candidates.push(ms); }

  const authRecs = summary.records.filter((r) => isAuthoritativeForChannel(r, env));
  const intervals: Array<[number, number]> = [];
  for (let i = 0; i < authRecs.length; i += 1) {
    const r = authRecs[i]!;
    const sMs = Date.parse(r.started_at);
    if (!Number.isFinite(sMs)) continue;
    const eMs = r.completed_at ? Date.parse(r.completed_at) : (r.status === "in_progress" && i === authRecs.length - 1 ? nowMs : NaN);
    if (Number.isFinite(eMs)) intervals.push([sMs, Math.max(sMs, eMs)]);
  }
  const activeCandidates = [intervals.length > 0 ? mergeActiveIntervalsMs(intervals) : null, priorShadow.maxActiveMs].filter(isFiniteNonNegative);
  const activeMs = activeCandidates.length > 0 ? Math.max(...activeCandidates) : null;
  if (candidates.length === 0) {
    return { observed: false, objective_started_at_utc: null, cumulative_wall_clock_hours: null, cumulative_active_execution_hours: activeMs !== null ? round6(activeMs / 3_600_000) : null, wall_clock_elapsed_ms: null, active_execution_ms: activeMs !== null ? Math.round(activeMs) : null };
  }
  const startMs = Math.min(...candidates, nowMs);
  const predWallMs = (state?.lineage?.predecessor_attempts ?? []).reduce((acc, p) => acc + Math.max(0, p.elapsed_wall_seconds * 1000), 0);
  const stateCurWallMs = state ? Math.max(0, state.lineage.current_pr_elapsed_wall_seconds * 1000) : 0;
  const wallMs = Math.max(nowMs - startMs, predWallMs + stateCurWallMs, priorShadow.maxWallMs ?? 0, 0);
  return { observed: true, objective_started_at_utc: new Date(startMs).toISOString(), cumulative_wall_clock_hours: round6(wallMs / 3_600_000), cumulative_active_execution_hours: activeMs !== null ? round6(activeMs / 3_600_000) : null, wall_clock_elapsed_ms: Math.round(wallMs), active_execution_ms: activeMs !== null ? Math.round(activeMs) : null };
}



function evaluateShadowOnly(
  cwd: string,
  raw: DecisionPointInput | null,
  stateStatus: "absent" | "valid" | "invalid",
  env: Env,
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  priorLocked: boolean,
  opts: { prBody?: string; nowMs: number; priorShadow: ShadowClockSummary; reviewLogEarliestMs: number | null; isSupersededStop: (s: ShadowBranchStop) => boolean; isAncestor?: (ancestor: string, descendant: string) => boolean },
): { decision: ConvergenceDecision | null; summary: ShadowConvergenceTelemetry["shadow_evaluation"] } {
  if (!raw) {
    return { decision: null, summary: { evaluated: false, would_decision: null, would_allow_continue: null, would_next_round: null, would_stop_reasons: priorLocked ? ["prior_r171_stop_locked"] : [], note: stateStatus === "invalid" ? "invalid_or_unreadable_convergence_state" : "no_structured_convergence_state" } };
  }
  try {
    if (hasForbiddenHindsightKey(raw)) {
      return { decision: null, summary: { evaluated: true, would_decision: "stop_anti_hindsight_violation", would_allow_continue: false, would_next_round: null, would_stop_reasons: ["anti_hindsight_violation"] } };
    }
    if (summary.unconsumed_starts.length > 0) {
      return { decision: null, summary: { evaluated: true, would_decision: "stop_evidence_incomplete", would_allow_continue: false, would_next_round: null, would_stop_reasons: ["unconsumed_review_starts"] } };
    }
    const nonVerified = summary.records.find((r) => !r.read_only && isAuthoritativeForChannel(r, env) && (r.unlocated_blocking === true || (r.status !== "clean" && r.status !== "issues_found")));
    if (nonVerified) {
      const reason = nonVerified.unlocated_blocking === true ? "unlocated_blocking_finding" : nonVerified.status === "stopped" ? "non_verified_stopped_round" : "non_verified_in_progress_round";
      return { decision: null, summary: { evaluated: true, would_decision: "stop_evidence_incomplete", would_allow_continue: false, would_next_round: null, would_stop_reasons: [reason] } };
    }
    if (summary.rounds <= 0 || raw.rounds.length !== summary.rounds) {
      return { decision: null, summary: { evaluated: true, would_decision: "stop_lineage_violation", would_allow_continue: false, would_next_round: null, would_stop_reasons: ["counter_reset_detected"] } };
    }
    const alignment = verifyHeadAlignment(cwd, raw, summary, opts.isAncestor, env);
    if (!alignment.ok) {
      return { decision: null, summary: { evaluated: true, would_decision: alignment.reason === "counter_reset_detected" ? "stop_lineage_violation" : "stop_stale_revision", would_allow_continue: false, would_next_round: null, would_stop_reasons: [alignment.reason] } };
    }
    const bound = bindShadowDecisionInput(cwd, raw, env, summary, ledger, {
      prBody: opts.prBody, nowMs: opts.nowMs,
      liveWallSeconds: estimateCurrentPrWallSeconds(summary, ledger, raw, opts.priorShadow, opts.reviewLogEarliestMs, opts.nowMs, env),
      boundHeadSha: alignment.boundHead, boundTreeSha: alignment.boundTree,
      isSupersededStop: opts.isSupersededStop,
    });
    if (!bound.ok) {
      const dec = bound.reason === "invalid_cost_env" ? "stop_objective_cost_ceiling"
        : bound.reason === "invalid_elapsed_hours_env" ? "stop_objective_elapsed_ceiling"
        : bound.reason === "invalid_persisted_policy" ? "stop_evidence_incomplete"
        : "stop_anti_hindsight_violation";
      const note = bound.reason === "invalid_cost_env" ? "cost_env_parse_error_clamped" : undefined;
      return { decision: null, summary: { evaluated: true, would_decision: dec, would_allow_continue: false, would_next_round: null, would_stop_reasons: [bound.reason], ...(note ? { note } : {}) } };
    }
    const decision = evaluateConvergence(bound.input);
    if (alignment.isAncestorHead && (decision.decision === "converged_zero_blockers" || decision.decision === "advisory_only_no_extra_pass")) {
      return { decision: null, summary: { evaluated: true, would_decision: "stop_stale_revision", would_allow_continue: false, would_next_round: null, would_stop_reasons: ["stale_revision_sha"] } };
    }
    if (summary.unresolved_blockers.length > 0 && (decision.decision === "converged_zero_blockers" || decision.decision === "advisory_only_no_extra_pass")) {
      return { decision: null, summary: { evaluated: true, would_decision: "stop_evidence_incomplete", would_allow_continue: false, would_next_round: null, would_stop_reasons: ["unresolved_blockers_mismatch"] } };
    }
    const note = bound.costEnvClamped
      ? "cost_env_parse_error_clamped"
      : bound.r4MirrorError
        ? "r4_approval_mirror_error"
        : undefined;
    return { decision, summary: { evaluated: true, would_decision: decision.decision, would_allow_continue: decision.allow_continue, would_next_round: decision.next_allowed_round, would_stop_reasons: [...decision.stop_reasons], ...(note ? { note } : {}) } };
  } catch {
    return { decision: null, summary: { evaluated: false, would_decision: null, would_allow_continue: null, would_next_round: null, would_stop_reasons: [], note: "eval_error" } };
  }
}

function persistShadowLocked(shadowFile: string, stateRoot: string, entry: ShadowConvergenceTelemetry, nowMs: number, lineageKey: string): boolean {
  if (!isSafePathUnderProjects(stateRoot, shadowFile)) return false;
  fs.mkdirSync(path.dirname(shadowFile), { recursive: true, mode: 0o700 });
  if (!isSafePathUnderProjects(stateRoot, shadowFile)) return false;
  let persisted = false;
  withFileLock(shadowFile, () => {
    if (!isSafePathUnderProjects(stateRoot, shadowFile)) return;
    try {
      const existing = fs.lstatSync(shadowFile);
      if (!existing.isFile() || existing.isSymbolicLink()) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return;
    }
    const fallbackKey = entry.lineage.pr_number != null ? shadowLineageKey(entry.lineage.objective_id, null) : undefined;
    const prev = readPriorShadowSummary(shadowFile, stateRoot, lineageKey, fallbackKey);
    const entryStartMs = entry.timing.objective_started_at_utc ? Date.parse(entry.timing.objective_started_at_utc) : NaN;
    const earliestStartMs = prev.earliestStartMs !== null && Number.isFinite(entryStartMs) ? Math.min(prev.earliestStartMs, entryStartMs) : (prev.earliestStartMs ?? (Number.isFinite(entryStartMs) ? entryStartMs : null));
    const wallCandidates = [prev.maxWallMs, entry.timing.wall_clock_elapsed_ms].filter(isFiniteNonNegative);
    if (earliestStartMs !== null && Number.isFinite(nowMs) && nowMs >= earliestStartMs) wallCandidates.push(Math.round(nowMs - earliestStartMs));
    const maxWallMs = wallCandidates.length > 0 ? Math.max(...wallCandidates) : null;
    const activeCandidates = [prev.maxActiveMs, entry.timing.active_execution_ms].filter(isFiniteNonNegative);
    const maxActiveMs = activeCandidates.length > 0 ? Math.max(...activeCandidates) : null;

    if (earliestStartMs !== null && maxWallMs !== null) {
      entry.timing.observed = true;
      entry.timing.objective_started_at_utc = new Date(earliestStartMs).toISOString();
      entry.timing.wall_clock_elapsed_ms = maxWallMs;
      entry.timing.cumulative_wall_clock_hours = round6(maxWallMs / 3_600_000);
      entry.missing_fields = entry.missing_fields.filter((f) => f !== "timing.objective_started_at_utc");
    }
    if (maxActiveMs !== null) {
      entry.timing.active_execution_ms = maxActiveMs;
      entry.timing.cumulative_active_execution_hours = round6(maxActiveMs / 3_600_000);
      entry.missing_fields = entry.missing_fields.filter((f) => f !== "timing.active_execution_ms");
    }
    entry.observation_status = entry.missing_fields.length === 0 ? "complete" : "incomplete";

    try {
      const st = fs.lstatSync(shadowFile);
      if (st.isFile() && !st.isSymbolicLink() && st.size >= MAX_SHADOW_ROTATE_BYTES) {
        const rotated = `${shadowFile}.1`;
        if (isSafePathUnderProjects(stateRoot, rotated)) fs.renameSync(shadowFile, rotated);
      }
    } catch { /* File may not exist yet. */ }

    fs.appendFileSync(shadowFile, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    persisted = true;
    const metaFile = convergenceShadowMetaPath(shadowFile);
    if (isSafePathUnderProjects(stateRoot, metaFile)) {
      const tmp = `${metaFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      if (isSafePathUnderProjects(stateRoot, tmp)) try {
        fs.writeFileSync(tmp, JSON.stringify({ lineageKey, earliestStartMs, maxWallMs, maxActiveMs }) + "\n", { mode: 0o600, flag: "wx" });
        fs.renameSync(tmp, metaFile);
      } catch {
        // Best-effort sidecar persistence; primary JSONL record is already appended.
      } finally {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* Best-effort cleanup. */ }
      }
    }
  }, { timeoutMs: 250 });
  return persisted;
}

export function recordShadowConvergenceTelemetry(
  cwd: string,
  env: Env,
  args: {
    summary: ShadowBranchSummary;
    ledger: ShadowBranchLedger;
    eventKind: "plan" | "pass" | "stop" | "dispatch";
    nextStep?: string | null;
    standingAllowed: boolean;
    standingMode: string;
    prBody?: string;
    prNumber?: number | null;
    convergenceInput?: DecisionPointInput;
    nowMs?: number;
    allowCreateProjectDir?: boolean;
    liveEnforcementActive?: boolean;
    capMode?: "convergence" | "fixed2";
    isSupersededStop?: (s: ShadowBranchStop) => boolean;
    isAncestor?: (ancestor: string, descendant: string) => boolean;
  },
): ShadowConvergenceTelemetry | null {
  if (env[SKIP_SHADOW_ENV] === "1") return null;
  try {
    const nowMs = args.nowMs ?? Date.now();
    const { summary, ledger } = args;
    if (!isSafeSlug(summary.slug)) return null;
    const stateRoot = resolveStateRoot(env);
    const shadowFile = convergenceShadowPath(env, summary.slug, summary.branch);
    if (!isSafePathUnderProjects(stateRoot, shadowFile)) return null;
    if (!isOwnedProjectBucket(stateRoot, cwd, summary.slug, env, args.allowCreateProjectDir)) return null;

    const loaded = args.convergenceInput !== undefined
      ? (isStructurallyValidInput(args.convergenceInput) ? { status: "valid" as const, state: args.convergenceInput } : { status: "invalid" as const, state: null })
      : loadConvergenceState(env, summary.slug, summary.branch);
    const raw = loaded.state;
    const provisionalObjId = raw?.lineage?.objective_id ?? `${summary.slug}:${summary.branch}`;
    const provisionalPrNum = parsePrNumber(raw?.lineage?.current_pr_ref, args.prNumber);
    const lineageKey = shadowLineageKey(provisionalObjId, provisionalPrNum);
    const fallbackKey = provisionalPrNum != null ? shadowLineageKey(provisionalObjId, null) : undefined;
    const priorShadow = readPriorShadowSummary(shadowFile, stateRoot, lineageKey, fallbackKey);
    const logMeta = parseReviewLogMeta(summary.review_log, stateRoot, cwd, env);
    const stopCheck = args.isSupersededStop ?? ((s: ShadowBranchStop) => isSupersededStopForR171Lock(s, summary));
    const strictAnc = (a: string, d: string) => SHA40_RE.test(a) && SHA40_RE.test(d) && a.toLowerCase() !== d.toLowerCase() && (args.isAncestor ? args.isAncestor(a, d) : defaultIsAncestor(cwd, a, d));
    const authoritativePriorLocked = hasPriorLockedStop(ledger, summary.stops, args.prBody, { isSupersededStop: stopCheck, isStrictAncestor: strictAnc, records: summary.records, env });
    const shadowEval = evaluateShadowOnly(cwd, raw, loaded.status, env, summary, ledger, authoritativePriorLocked, { prBody: args.prBody, nowMs, priorShadow, reviewLogEarliestMs: logMeta.earliestTsMs, isSupersededStop: stopCheck, isAncestor: args.isAncestor });
    const validatedState = raw && shadowEval.decision && !REJECTED_STATE_DECISIONS.has(shadowEval.decision.decision) ? raw : null;
    const priorLocked = authoritativePriorLocked || shadowEval.decision?.decision === "stop_retroactive_unlock_forbidden";

    const timing = computeObjectiveTiming(summary, ledger, validatedState, priorShadow, logMeta.earliestTsMs, nowMs, env);
    const cost = computeShadowCost(env, validatedState);
    const predCount = validatedState?.lineage?.predecessor_attempts?.length ?? 0;
    const predRounds = (validatedState?.lineage?.predecessor_attempts ?? []).reduce((acc, p) => acc + p.rounds_used, 0);
    const threadId = typeof env[THREAD_ID_ENV] === "string" && env[THREAD_ID_ENV]!.trim() ? env[THREAD_ID_ENV]!.trim() : null;
    const findings = buildShadowFindings({ ...summary, records: summary.records.filter((r) => isAuthoritativeForChannel(r, env)) }, logMeta, validatedState, validatedState ? shadowEval.decision : null);
    const lineage: ShadowConvergenceTelemetry["lineage"] = {
      objective_id: validatedState?.lineage?.objective_id ?? `${summary.slug}:${summary.branch}`,
      repo: summary.slug,
      pr_number: parsePrNumber(validatedState?.lineage?.current_pr_ref, args.prNumber),
      attempt_index: predCount + 1,
      round_index: summary.rounds,
      supersedes_pr: validatedState?.lineage?.supersedes_ref ?? null,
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
    };
    const missingFields = collectShadowMissingFields(timing, cost, findings, lineage, shadowEval.summary, logMeta.status, logMeta.malformedLines, loaded.status);
    const resolvedCap = resolveReviewCapMode(env);
    const liveActive = args.liveEnforcementActive === true;
    const entry: ShadowConvergenceTelemetry = {
      schema_version: CONVERGENCE_SCHEMA_VERSION,
      shadow_schema_version: 2,
      telemetry_cutover: TELEMETRY_CUTOVER,
      gstack_version: resolveGstackVersion(),
      cap_mode: args.capMode ?? resolvedCap.mode,
      resolved_cap_mode: resolvedCap.resolved,
      cap_mode_source: resolvedCap.source,
      head_sha: summary.revision.head,
      round_index: summary.rounds,
      recorded_at_utc: new Date(nowMs).toISOString(),
      observation_status: missingFields.length === 0 ? "complete" : "incomplete",
      missing_fields: missingFields,
      pilot_enabled: liveActive,
      pilot_env_requested: env[CONVERGENCE_TOGGLE_ENV] === "1",
      shadow_only: !liveActive,
      non_mutating: true,
      event_kind: args.eventKind,
      next_step: args.nextStep ?? null,
      standing_allowed: args.standingAllowed,
      standing_mode: args.standingMode,
      standing_cap: summary.cap,
      completed_rounds: summary.rounds,
      timing,
      cost,
      findings,
      lineage,
      outcome_accounting: { first_attempt_clean_land: null, eventual_safe_land: null, soak_maturity: "in_progress" },
      shadow_evaluation: shadowEval.summary,
    };

    if (isLabSession(env)) return entry;
    const finalKey = shadowLineageKey(lineage.objective_id, lineage.pr_number);
    if (!persistShadowLocked(shadowFile, stateRoot, entry, nowMs, finalKey)) return null;
    return entry;
  } catch {
    return null;
  }
}
