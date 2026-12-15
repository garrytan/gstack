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
import { branchKey, locate, readRecord, type Env } from "./approval-record";
import { readVersionedSlugCache, sanitizeSlug } from "./bin-context";
import {
  buildPilotPolicyConfig,
  clampLiveCosts,
  collectShadowMissingFields,
  computeShadowCost,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_SCHEMA_VERSION,
  DEFAULT_MAX_CUMULATIVE_COST_USD,
  DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
  DEFAULT_MAX_ROUNDS,
  evaluateConvergence,
  isConvergencePilotEnabled,
  isFiniteNonNegative,
  isStructurallyValidInput,
  mergeActiveIntervalsMs,
  parsePrNumber,
  round6,
  type CaptainRoundAuthorization,
  type ConvergenceDecision,
  type DecisionPointInput,
  type ShadowBranchLedger,
  type ShadowBranchStop,
  type ShadowBranchSummary,
  type ShadowConvergenceTelemetry,
  type ShadowFindingsTelemetry,
  type ShadowReviewLogStatus,
  type ShadowTimingTelemetry,
} from "./review-convergence";
import { isGstackActor } from "./ruled-notes";
import { receiptRuns } from "./ship-receipt";
import { spawnSync } from "./spawn-sync";
import { withFileLock } from "./spend-ledger";
import { resolveStateRoot } from "./state-root";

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
const FUTURE_CLOCK_SKEW_MS = 5_000;
const SHA40_RE = /^[0-9a-f]{40,64}$/i;
const CONVERGENCE_R4_SCOPE = /^convergence_r4\s+([0-9a-f]{40})$/i;
const THREAD_ID_ENV = "GSTACK_THREAD_ID";
const MULTI_PR_SHARED_THREAD_ENV = "GSTACK_MULTI_PR_SHARED_THREAD";
const SKIP_SHADOW_ENV = "GSTACK_SKIP_SHADOW_TELEMETRY";

interface ShadowClockSummary {
  earliestStartMs: number | null;
  maxWallMs: number | null;
  maxActiveMs: number | null;
}

interface VerifiedR4Approval {
  id: string;
  by: string;
  head: string;
  words: string;
  recorded_at: string;
}

type R4AuthBinding =
  | { kind: "unchanged" }
  | { kind: "clear" }
  | { kind: "stale_head"; targetHeadSha: string }
  | { kind: "verified"; approval: VerifiedR4Approval; withinExistingAuthority: boolean };

interface ReviewLogMeta {
  status: ShadowReviewLogStatus;
  earliestTsMs: number | null;
  counts: { critical: number; high: number; medium: number; low: number; cosmetic: number; unknown: number };
  malformedLines: number;
}

const isSafeSlug = (slug: string): boolean =>
  Boolean(slug && slug !== "." && slug !== ".." && !slug.includes("/") && !slug.includes("\\") && !slug.includes("\0"));

export function isSafePathUnderProjects(stateRoot: string, targetPath: string): boolean {
  const base = path.resolve(stateRoot, "projects");
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(base + path.sep)) return false;
  let cur = resolved;
  while (cur === base || cur.startsWith(base + path.sep)) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return false;
    }
    if (cur === base) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return true;
}

export function convergenceShadowPath(env: Env, slug: string, branch: string): string {
  return path.join(resolveStateRoot(env), "projects", slug, "convergence-shadow", `${branchKey(branch)}.jsonl`);
}

export function convergenceStatePath(env: Env, slug: string, branch: string): string {
  return path.join(resolveStateRoot(env), "projects", slug, "review-convergence", `${branchKey(branch)}.json`);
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

function hasPriorLockedStop(
  ledger: Pick<ShadowBranchLedger, "stops" | "external_prior_stop_locked">,
  summaryStops: readonly ShadowBranchStop[],
  prBody?: string,
  opts: { isSupersededStop?: (s: ShadowBranchStop) => boolean } = {},
): boolean {
  if (ledger.external_prior_stop_locked === true) return true;
  const stops = ledger.stops.length > 0 ? ledger.stops : summaryStops;
  for (const s of stops) {
    if (s.source === "stop" || !opts.isSupersededStop?.(s)) return true;
  }
  return typeof prBody === "string" && prBody.trim().length > 0 && receiptRuns(prBody).some((r) => r.mark === "stop");
}

function defaultIsAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  if (!SHA40_RE.test(ancestor) || !SHA40_RE.test(descendant)) return false;
  if (ancestor.toLowerCase() === descendant.toLowerCase()) return true;
  return spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, encoding: "utf8", timeout: 10_000 }).status === 0;
}

function verifyHeadAlignment(
  cwd: string,
  raw: DecisionPointInput,
  summary: ShadowBranchSummary,
  isAncestorFn?: (ancestor: string, descendant: string) => boolean,
): { ok: true; boundHead: string; boundTree?: string } | { ok: false; reason: string } {
  const rev = summary.revision;
  const checkAnc = isAncestorFn ?? ((a: string, d: string) => defaultIsAncestor(cwd, a, d));
  const localFix = summary.records.filter((r) => !r.read_only);
  const offset = raw.rounds.length - localFix.length;
  if (offset < 0) return { ok: false, reason: "counter_reset_detected" };
  for (let i = 0; i < localFix.length; i += 1) {
    const rec = localFix[i]!;
    const sr = raw.rounds[offset + i]!;
    const srHead = sr.evaluated_head_sha.trim().toLowerCase();
    if (!SHA40_RE.test(srHead) || srHead !== rec.head.trim().toLowerCase()) return { ok: false, reason: "stale_revision_sha" };
    if (sr.evaluated_tree_sha && sr.evaluated_tree_sha.trim().toLowerCase() !== rec.tree.trim().toLowerCase()) {
      return { ok: false, reason: "stale_tree_sha" };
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
  const lastTree = latest.evaluated_tree_sha?.trim().toLowerCase();
  const rawTree = raw.current_tree_sha?.trim().toLowerCase();
  if (lastHead === liveHead) {
    if ((lastTree && lastTree !== liveTree) || (rawTree && rawTree !== liveTree)) return { ok: false, reason: "stale_tree_sha" };
    return { ok: true, boundHead: liveHead, boundTree: liveTree };
  }
  return { ok: true, boundHead: lastHead, boundTree: lastTree || undefined };
}

function hasApprovalsSourceLocal(cwd: string, stateRoot: string, slug: string, branch: string, env: Env): boolean {
  const slugs = new Set<string>();
  const add = (candidate: string | undefined) => {
    const clean = sanitizeSlug((candidate ?? "").trim());
    if (isSafeSlug(clean)) slugs.add(clean);
  };
  add(slug);
  add(env.GSTACK_PROJECT_SLUG);
  add(readVersionedSlugCache(stateRoot, cwd, { scope: "repository" }));
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 10_000 });
  add(top.status === 0 && (top.stdout ?? "").trim() ? path.basename((top.stdout ?? "").trim()) : path.basename(cwd));
  const fileName = `${branchKey(branch)}.jsonl`;
  for (const cand of slugs) {
    if (fs.existsSync(path.join(stateRoot, "projects", cand, "approvals", fileName))) return true;
    if (env.GSTACK_APPROVALS_DIR && fs.existsSync(path.join(env.GSTACK_APPROVALS_DIR, cand, fileName))) return true;
  }
  return env.GSTACK_CAPY === "1" && env.GSTACK_APPROVALS_MIRROR !== "0";
}

function readAuthorizedConvergenceR4(
  cwd: string,
  env: Env,
  slug: string,
  branch: string,
  targetHead: string,
  nowMs: number,
): VerifiedR4Approval | null {
  const trimmed = targetHead.trim();
  if (!SHA40_RE.test(trimmed)) return null;
  const target = trimmed.toLowerCase();
  if (!hasApprovalsSourceLocal(cwd, resolveStateRoot(env), slug, branch, env)) return null;
  const loc = locate({ cwd, branch, env });
  if ("code" in loc) return null;
  const indexed = readRecord(loc).rows
    .map((row, idx) => ({ row, idx, ms: Date.parse(row.recorded_at) }))
    .filter(({ row, ms }) => {
      const m = CONVERGENCE_R4_SCOPE.exec((row.scope ?? "").trim());
      if (!m || m[1]!.toLowerCase() !== target || !row.by?.trim() || isGstackActor(row.by)) return false;
      if (row.outcome === "approved" && (!Number.isFinite(ms) || ms > nowMs + FUTURE_CLOCK_SKEW_MS)) return false;
      return true;
    });
  indexed.sort((a, b) => (Number.isFinite(a.ms) && Number.isFinite(b.ms) && a.ms !== b.ms ? a.ms - b.ms : a.idx - b.idx));
  let match: VerifiedR4Approval | null = null;
  for (const { row: r, ms } of indexed) {
    const pendingNone = (r.pending ?? "").trim().toLowerCase() === "none";
    if (r.outcome === "approved" && pendingNone && r.words?.trim() && !r.words_by && Number.isFinite(ms) && ms <= nowMs + FUTURE_CLOCK_SKEW_MS) {
      match = { id: r.id, by: r.by.trim(), head: target, words: r.words.trim(), recorded_at: r.recorded_at };
    } else {
      match = null;
    }
  }
  return match;
}

function resolveVerifiedR4Authorization(
  cwd: string,
  env: Env,
  raw: DecisionPointInput,
  summary: ShadowBranchSummary,
  boundHead: string,
  nowMs: number,
): R4AuthBinding {
  if (raw.rounds.length !== 3) return { kind: "unchanged" };
  const jsonAuth = raw.captain_authorization;
  if (!jsonAuth) return { kind: "clear" };
  if (jsonAuth.authorized_for_round >= 5) return { kind: "unchanged" };
  if (jsonAuth.authorized_for_round !== 4 || isGstackActor(jsonAuth.captain_id)) return { kind: "clear" };
  const liveHead = summary.revision.head.trim().toLowerCase();
  const normalizedBound = boundHead.trim().toLowerCase();
  const jsonTarget = jsonAuth.target_head_sha.trim().toLowerCase();
  if (jsonTarget !== liveHead) return { kind: "stale_head", targetHeadSha: normalizedBound !== liveHead ? liveHead : jsonTarget };
  const approval = readAuthorizedConvergenceR4(cwd, env, summary.slug, summary.branch, liveHead, nowMs);
  return approval ? { kind: "verified", approval, withinExistingAuthority: jsonAuth.within_existing_authority } : { kind: "clear" };
}

function applyR4AuthBinding(
  rawAuth: CaptainRoundAuthorization | null | undefined,
  binding: R4AuthBinding,
  boundHead: string,
): CaptainRoundAuthorization | null {
  if (binding.kind === "unchanged") return rawAuth ? { ...rawAuth, target_head_sha: rawAuth.target_head_sha.trim().toLowerCase() } : null;
  if (binding.kind === "clear") return null;
  if (binding.kind === "stale_head") return rawAuth ? { ...rawAuth, target_head_sha: binding.targetHeadSha.trim().toLowerCase() } : null;
  const { approval } = binding;
  const appMs = Date.parse(approval.recorded_at);
  const jsonMs = rawAuth ? Date.parse(rawAuth.authorized_at_utc) : NaN;
  const effectiveAuthAt = !Number.isFinite(jsonMs) ? (rawAuth?.authorized_at_utc ?? approval.recorded_at) : (appMs >= jsonMs ? approval.recorded_at : rawAuth!.authorized_at_utc);
  return { captain_id: approval.by, authorized_for_round: 4, rationale: approval.words, authorized_at_utc: effectiveAuthAt, within_existing_authority: binding.withinExistingAuthority, target_head_sha: boundHead };
}

export function estimateCurrentPrWallSeconds(
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  raw: DecisionPointInput,
  nowMs: number,
): number {
  const branchCandidates: number[] = [];
  for (const r of [...summary.records, ...ledger.rounds]) {
    if (!r.read_only) {
      const ms = Date.parse(r.started_at);
      if (Number.isFinite(ms)) branchCandidates.push(ms);
    }
  }
  for (const r of raw.rounds) {
    const ms = Date.parse(r.evaluated_at_utc);
    if (Number.isFinite(ms)) branchCandidates.push(ms);
  }
  const branchWall = branchCandidates.length > 0 ? Math.max(0, Math.round((nowMs - Math.min(...branchCandidates, nowMs)) / 1000)) : 0;
  const predWall = raw.lineage.predecessor_attempts.reduce((acc, p) => acc + Math.max(0, p.elapsed_wall_seconds), 0);
  const startMs = Date.parse(raw.lineage.objective_started_at_utc);
  const residualWall = Number.isFinite(startMs) && startMs <= nowMs ? Math.max(0, Math.round((nowMs - startMs) / 1000) - predWall) : 0;
  return Math.max(raw.lineage.current_pr_elapsed_wall_seconds, branchWall, residualWall);
}

function bindShadowDecisionInput(
  raw: DecisionPointInput,
  env: Env,
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  opts: { prBody?: string; nowMs: number; liveWallSeconds: number; boundHeadSha: string; boundTreeSha?: string; isSupersededStop: (s: ShadowBranchStop) => boolean; r4AuthBinding: R4AuthBinding },
): { ok: true; input: DecisionPointInput } | { ok: false; reason: string } {
  const decisionMs = Date.parse(raw.decision_timestamp_utc);
  if (!Number.isFinite(decisionMs) || decisionMs > opts.nowMs + FUTURE_CLOCK_SKEW_MS) return { ok: false, reason: "anti_hindsight_violation" };
  let effectiveDecisionUtc = raw.decision_timestamp_utc;
  if (opts.r4AuthBinding.kind === "verified") {
    const appMs = Date.parse(opts.r4AuthBinding.approval.recorded_at);
    if (!Number.isFinite(appMs) || appMs > opts.nowMs + FUTURE_CLOCK_SKEW_MS) return { ok: false, reason: "anti_hindsight_violation" };
    if (appMs > decisionMs) effectiveDecisionUtc = new Date(appMs).toISOString();
  }
  const priorLocked = Boolean(raw.lineage.prior_r171_stop_locked) || hasPriorLockedStop(ledger, summary.stops, opts.prBody, { isSupersededStop: opts.isSupersededStop });
  const envRollback = env[CONVERGENCE_ROLLBACK_ENV] === "1";
  const rawCfg = raw.pilot_config;
  const rollbackActive = Boolean(rawCfg.rollback_state?.active) || envRollback;
  const boundHead = opts.boundHeadSha.trim().toLowerCase();
  const boundTree = (opts.boundTreeSha ?? summary.revision.tree)?.trim().toLowerCase();
  const costs = clampLiveCosts(raw, env);
  return {
    ok: true,
    input: {
      ...raw,
      decision_timestamp_utc: effectiveDecisionUtc,
      rounds: raw.rounds.map((r) => ({
        ...r,
        evaluated_head_sha: r.evaluated_head_sha.trim().toLowerCase(),
        evaluated_tree_sha: typeof r.evaluated_tree_sha === "string" ? r.evaluated_tree_sha.trim().toLowerCase() : r.evaluated_tree_sha,
        findings: r.findings.map((f) => (f.evidence ? { ...f, evidence: { ...f.evidence, revision_sha: f.evidence.revision_sha.trim().toLowerCase() } } : f)),
      })),
      current_head_sha: boundHead,
      current_tree_sha: boundTree,
      captain_authorization: applyR4AuthBinding(raw.captain_authorization, opts.r4AuthBinding, boundHead),
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      lineage: { ...raw.lineage, prior_r171_stop_locked: priorLocked, current_pr_elapsed_wall_seconds: Math.max(raw.lineage.current_pr_elapsed_wall_seconds, opts.liveWallSeconds), current_pr_review_cost_usd: costs.reviewUsd, current_pr_implementation_cost_usd: costs.implUsd },
      pilot_config: buildPilotPolicyConfig({
        ...rawCfg,
        pilot_enabled: true,
        max_rounds: Math.min(rawCfg.max_rounds ?? DEFAULT_MAX_ROUNDS, DEFAULT_MAX_ROUNDS),
        max_cumulative_cost_usd: Math.min(rawCfg.max_cumulative_cost_usd ?? DEFAULT_MAX_CUMULATIVE_COST_USD, DEFAULT_MAX_CUMULATIVE_COST_USD),
        max_cumulative_elapsed_hours: Math.min(rawCfg.max_cumulative_elapsed_hours ?? DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS, DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS),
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

function readShadowMetaSidecar(shadowFile: string, stateRoot: string): ShadowClockSummary | null {
  const metaFile = convergenceShadowMetaPath(shadowFile);
  if (!isSafePathUnderProjects(stateRoot, metaFile)) return null;
  try {
    const st = fs.lstatSync(metaFile);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 65_536) return null;
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Partial<ShadowClockSummary>;
    return {
      earliestStartMs: typeof parsed.earliestStartMs === "number" && Number.isFinite(parsed.earliestStartMs) ? parsed.earliestStartMs : null,
      maxWallMs: isFiniteNonNegative(parsed.maxWallMs) ? parsed.maxWallMs : null,
      maxActiveMs: isFiniteNonNegative(parsed.maxActiveMs) ? parsed.maxActiveMs : null,
    };
  } catch {
    return null;
  }
}

export function readPriorShadowSummary(shadowFile: string, stateRoot: string): ShadowClockSummary {
  const meta = readShadowMetaSidecar(shadowFile, stateRoot);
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
        const t = (JSON.parse(line) as { timing?: Partial<ShadowTimingTelemetry> }).timing;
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

export function parseReviewLogMeta(reviewLogPath: string): ReviewLogMeta {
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
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (!row || typeof row !== "object" || Array.isArray(row)) { malformedLines += 1; continue; }
      if (row.skill === "review" && row.via === "ship" && row.event !== "start") {
        shipRows.push(row);
        const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
        if (Number.isFinite(ts) && (earliestTsMs === null || ts < earliestTsMs)) earliestTsMs = ts;
      }
    } catch { malformedLines += 1; }
  }
  if (shipRows.length === 0) return { status: malformedLines > 0 ? "malformed" : "no_ship_rows", earliestTsMs, counts, malformedLines };
  const lastRow = shipRows.at(-1)!;
  if (lastRow.findings !== undefined && !Array.isArray(lastRow.findings)) return { status: "malformed", earliestTsMs, counts, malformedLines: malformedLines + 1 };
  for (const f of (lastRow.findings ?? []) as Array<Record<string, unknown>>) {
    if (!f || typeof f !== "object" || f.action === "fixed" || f.action === "resolved" || f.action === "dismissed") continue;
    const sev = typeof f.severity === "string" ? f.severity.trim().replace(/^\[|\]$/g, "").toLowerCase() : "";
    if (sev === "critical" || sev === "p0") counts.critical += 1;
    else if (sev === "high" || sev === "p1") counts.high += 1;
    else if (sev === "medium" || sev === "p2") counts.medium += 1;
    else if (sev === "low" || sev === "p3") counts.low += 1;
    else if (sev === "informational" || sev === "advisory" || sev === "info" || sev === "nit") counts.cosmetic += 1;
    else counts.unknown += 1;
  }
  return { status: "ok", earliestTsMs, counts, malformedLines };
}

export function computeObjectiveTiming(
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  state: DecisionPointInput | null,
  priorShadow: ShadowClockSummary,
  reviewLogEarliestMs: number | null,
  nowMs: number,
): ShadowTimingTelemetry {
  const candidates: number[] = [];
  if (priorShadow.earliestStartMs !== null) candidates.push(priorShadow.earliestStartMs);
  if (reviewLogEarliestMs !== null) candidates.push(reviewLogEarliestMs);
  for (const r of [...summary.records, ...ledger.rounds]) { const ms = Date.parse(r.started_at); if (Number.isFinite(ms)) candidates.push(ms); }
  for (const s of [...summary.stops, ...ledger.stops]) { const ms = Date.parse(s.at); if (Number.isFinite(ms)) candidates.push(ms); }
  if (state?.lineage?.objective_started_at_utc) { const ms = Date.parse(state.lineage.objective_started_at_utc); if (Number.isFinite(ms)) candidates.push(ms); }

  const intervals: Array<[number, number]> = [];
  const seen = new Set<string>();
  for (const r of [...summary.records, ...ledger.rounds]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const sMs = Date.parse(r.started_at);
    const eMs = r.completed_at ? Date.parse(r.completed_at) : nowMs;
    if (Number.isFinite(sMs) && Number.isFinite(eMs)) intervals.push([sMs, Math.max(sMs, eMs)]);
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

function buildShadowFindings(
  summary: ShadowBranchSummary,
  logMeta: ReviewLogMeta,
  raw: DecisionPointInput | null,
  shadowDecision: ConvergenceDecision | null,
): ShadowFindingsTelemetry {
  let staleRevision = summary.revision.dirty || summary.revision.wtree !== summary.revision.tree;
  const perRoundCounts = summary.records.map((r, idx) => ({ round: idx + 1, head: r.head.slice(0, 12), status: r.status, blocking_open: r.blocking_open.length }));
  if (raw && raw.rounds.length > 0) {
    const latest = raw.rounds[raw.rounds.length - 1]!;
    if (latest.evaluated_head_sha.trim().toLowerCase() !== summary.revision.head.trim().toLowerCase()) staleRevision = true;
    if (latest.evaluated_tree_sha && latest.evaluated_tree_sha.trim().toLowerCase() !== summary.revision.tree.trim().toLowerCase()) staleRevision = true;
    const open = (latest.findings ?? []).filter((f) => f.status === "open" || f.status === "reopened" || f.status === "new_regression");
    const missingEv = (latest.findings ?? []).filter((f) => f.classification === "substantive_blocker" && (!f.evidence || f.evidence.reproducer_type === "none" || !f.evidence.reproducer_ref?.trim() || !f.evidence.verification_receipt?.trim())).length;
    return {
      observed: true, source: "convergence_state",
      open_critical: open.filter((f) => f.classification === "substantive_blocker" && f.severity === "critical").length,
      open_high: open.filter((f) => f.classification === "substantive_blocker" && f.severity === "high").length,
      open_medium: open.filter((f) => f.classification === "substantive_blocker" && f.severity === "medium").length,
      open_low: open.filter((f) => f.classification === "substantive_blocker" && f.severity === "low").length,
      cosmetic_only_findings: open.filter((f) => f.classification === "cosmetic_advisory").length,
      unknown_severity: 0,
      closures_since_prev: shadowDecision ? shadowDecision.dedup_summary.verified_closures_count : null,
      new_substantive_since_prev: shadowDecision ? shadowDecision.dedup_summary.new_substantive_count : null,
      reopened_closed_count: shadowDecision ? shadowDecision.dedup_summary.recurring_closed_count : null,
      severe_regression_count: shadowDecision ? shadowDecision.dedup_summary.serious_regression_count : null,
      scope_drift_detected: Boolean(latest.scope_drift_detected),
      missing_evidence_blockers: missingEv,
      stale_revision: staleRevision, open_blockers_count: summary.unresolved_blockers.length, open_blocker_ids: [...summary.unresolved_blockers], per_round_counts: perRoundCounts,
    };
  }
  if (logMeta.status === "ok") {
    return {
      observed: true, source: "review_log",
      open_critical: logMeta.counts.critical, open_high: logMeta.counts.high, open_medium: logMeta.counts.medium, open_low: logMeta.counts.low,
      cosmetic_only_findings: logMeta.counts.cosmetic, unknown_severity: logMeta.counts.unknown,
      closures_since_prev: null, new_substantive_since_prev: null, reopened_closed_count: null, severe_regression_count: null, scope_drift_detected: null, missing_evidence_blockers: null,
      stale_revision: staleRevision, open_blockers_count: summary.unresolved_blockers.length, open_blocker_ids: [...summary.unresolved_blockers], per_round_counts: perRoundCounts,
    };
  }
  return {
    observed: false, source: "unavailable",
    open_critical: null, open_high: null, open_medium: null, open_low: null, cosmetic_only_findings: null, unknown_severity: null,
    closures_since_prev: null, new_substantive_since_prev: null, reopened_closed_count: null, severe_regression_count: null, scope_drift_detected: null, missing_evidence_blockers: null,
    stale_revision: staleRevision, open_blockers_count: summary.unresolved_blockers.length, open_blocker_ids: [...summary.unresolved_blockers], per_round_counts: perRoundCounts,
  };
}

function evaluateShadowOnly(
  cwd: string,
  raw: DecisionPointInput | null,
  stateStatus: "absent" | "valid" | "invalid",
  env: Env,
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  priorLocked: boolean,
  opts: { prBody?: string; nowMs: number; isSupersededStop: (s: ShadowBranchStop) => boolean; isAncestor?: (ancestor: string, descendant: string) => boolean },
): { decision: ConvergenceDecision | null; summary: ShadowConvergenceTelemetry["shadow_evaluation"] } {
  if (!raw) {
    return { decision: null, summary: { evaluated: false, would_decision: null, would_allow_continue: null, would_next_round: null, would_stop_reasons: priorLocked ? ["prior_r171_stop_locked"] : [], note: stateStatus === "invalid" ? "invalid_or_unreadable_convergence_state" : "no_structured_convergence_state" } };
  }
  try {
    if (summary.records.some((r) => !r.read_only && r.status === "stopped")) {
      return { decision: null, summary: { evaluated: true, would_decision: "stop_evidence_incomplete", would_allow_continue: false, would_next_round: null, would_stop_reasons: ["non_verified_stopped_round"] } };
    }
    if (summary.rounds > 0 && raw.rounds.length !== summary.rounds) {
      return { decision: null, summary: { evaluated: true, would_decision: "stop_lineage_violation", would_allow_continue: false, would_next_round: null, would_stop_reasons: ["counter_reset_detected"] } };
    }
    const alignment = verifyHeadAlignment(cwd, raw, summary, opts.isAncestor);
    if (!alignment.ok) {
      return { decision: null, summary: { evaluated: true, would_decision: alignment.reason === "counter_reset_detected" ? "stop_lineage_violation" : "stop_stale_revision", would_allow_continue: false, would_next_round: null, would_stop_reasons: [alignment.reason] } };
    }
    const bound = bindShadowDecisionInput(raw, env, summary, ledger, {
      prBody: opts.prBody, nowMs: opts.nowMs,
      liveWallSeconds: estimateCurrentPrWallSeconds(summary, ledger, raw, opts.nowMs),
      boundHeadSha: alignment.boundHead, boundTreeSha: alignment.boundTree,
      isSupersededStop: opts.isSupersededStop,
      r4AuthBinding: resolveVerifiedR4Authorization(cwd, env, raw, summary, alignment.boundHead, opts.nowMs),
    });
    if (!bound.ok) {
      return { decision: null, summary: { evaluated: true, would_decision: "stop_anti_hindsight_violation", would_allow_continue: false, would_next_round: null, would_stop_reasons: [bound.reason] } };
    }
    const decision = evaluateConvergence(bound.input);
    return { decision, summary: { evaluated: true, would_decision: decision.decision, would_allow_continue: decision.allow_continue, would_next_round: decision.next_allowed_round, would_stop_reasons: [...decision.stop_reasons] } };
  } catch {
    return { decision: null, summary: { evaluated: false, would_decision: null, would_allow_continue: null, would_next_round: null, would_stop_reasons: [], note: "eval_error" } };
  }
}

function persistShadowLocked(shadowFile: string, stateRoot: string, entry: ShadowConvergenceTelemetry, nowMs: number): boolean {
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
    const prev = readPriorShadowSummary(shadowFile, stateRoot);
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
      const tmp = `${metaFile}.${process.pid}.${Date.now()}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ earliestStartMs, maxWallMs, maxActiveMs }) + "\n", { mode: 0o600 });
        fs.renameSync(tmp, metaFile);
      } catch {
        // Best-effort sidecar persistence; primary JSONL record is already appended.
      } finally {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* Best-effort cleanup. */ }
      }
    }
  });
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
    const projectDir = path.join(stateRoot, "projects", summary.slug);
    const shadowFile = convergenceShadowPath(env, summary.slug, summary.branch);
    if (!isSafePathUnderProjects(stateRoot, shadowFile)) return null;

    const loaded = args.convergenceInput !== undefined
      ? (isStructurallyValidInput(args.convergenceInput) ? { status: "valid" as const, state: args.convergenceInput } : { status: "invalid" as const, state: null })
      : loadConvergenceState(env, summary.slug, summary.branch);
    const raw = loaded.state;
    const priorShadow = readPriorShadowSummary(shadowFile, stateRoot);
    const logMeta = parseReviewLogMeta(summary.review_log);
    const timing = computeObjectiveTiming(summary, ledger, raw, priorShadow, logMeta.earliestTsMs, nowMs);
    const cost = computeShadowCost(env, raw);
    const stopCheck = args.isSupersededStop ?? ((s: ShadowBranchStop) => isSupersededStopForR171Lock(s, summary));
    const priorLocked = Boolean(raw?.lineage?.prior_r171_stop_locked) || hasPriorLockedStop(ledger, summary.stops, args.prBody, { isSupersededStop: stopCheck });
    const shadowEval = evaluateShadowOnly(cwd, raw, loaded.status, env, summary, ledger, priorLocked, { prBody: args.prBody, nowMs, isSupersededStop: stopCheck, isAncestor: args.isAncestor });

    const predCount = raw?.lineage?.predecessor_attempts?.length ?? 0;
    const predRounds = (raw?.lineage?.predecessor_attempts ?? []).reduce((acc, p) => acc + p.rounds_used, 0);
    const threadId = typeof env[THREAD_ID_ENV] === "string" && env[THREAD_ID_ENV]!.trim() ? env[THREAD_ID_ENV]!.trim() : null;
    const findings = buildShadowFindings(summary, logMeta, raw, shadowEval.decision);
    const lineage: ShadowConvergenceTelemetry["lineage"] = {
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
    };
    const missingFields = collectShadowMissingFields(timing, cost, findings, lineage, shadowEval.summary, logMeta.status, logMeta.malformedLines, loaded.status);
    const entry: ShadowConvergenceTelemetry = {
      schema_version: CONVERGENCE_SCHEMA_VERSION,
      recorded_at_utc: new Date(nowMs).toISOString(),
      observation_status: missingFields.length === 0 ? "complete" : "incomplete",
      missing_fields: missingFields,
      pilot_enabled: false,
      pilot_env_requested: isConvergencePilotEnabled(env),
      shadow_only: true,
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

    if (args.allowCreateProjectDir === true || fs.existsSync(projectDir)) {
      if (!persistShadowLocked(shadowFile, stateRoot, entry, nowMs)) return null;
    }
    return entry;
  } catch {
    return null;
  }
}
