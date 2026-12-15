/**
 * review-convergence-pilot — default-OFF decision-path bridge connecting
 * branch-review-rounds and gstack-review-plan to the deterministic convergence evaluator.
 *
 * Strict invariants:
 * - Default-OFF: when GSTACK_REVIEW_CONVERGENCE_PILOT !== "1", never alters any
 *   dispatch gate result, plan step, exit code, or stdout/JSON contract.
 * - No self-exemption: any branch with an existing non-superseded stop record in
 *   ledger.stops, external_prior_stop_locked, or a stop receipt run in PR body is
 *   permanently locked (prior_r171_stop_locked=true).
 * - Fail-closed on missing/malformed state, in-progress rounds, stale/unaligned
 *   revision, dirty tree, future clock, round-count mismatch, unverified R4 approval,
 *   or any round >= 4.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { branchKey, locate, readRecord, type Env } from "./approval-record";
import { readVersionedSlugCache, sanitizeSlug } from "./bin-context";
import {
  buildPilotPolicyConfig,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_SCHEMA_VERSION,
  CONVERGENCE_TOGGLE_ENV,
  DEFAULT_MAX_CUMULATIVE_COST_USD,
  DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
  DEFAULT_MAX_ROUNDS,
  evaluateConvergence,
  isConvergencePilotEnabled,
  type CaptainRoundAuthorization,
  type ConvergenceDecision,
  type DecisionPointInput,
} from "./review-convergence";
import { isGstackActor } from "./ruled-notes";
import { receiptRuns } from "./ship-receipt";
import { spawnSync } from "./spawn-sync";
import { resolveStateRoot } from "./state-root";

export { isConvergencePilotEnabled } from "./review-convergence";

const MAX_STATE_BYTES = 2 * 1024 * 1024;
const FUTURE_CLOCK_SKEW_MS = 5_000;
const SHA40_RE = /^[0-9a-f]{40,64}$/i;
const CONVERGENCE_R4_SCOPE = /^convergence_r4\s+([0-9a-f]{40})$/i;
const OBJECTIVE_COST_ENV = "GSTACK_OBJECTIVE_COST_USD";
const OBJECTIVE_LIST_COST_ENV = "GSTACK_OBJECTIVE_LIST_COST_USD";

const VALID_CLASSIFICATIONS = new Set(["substantive_blocker", "cosmetic_advisory"]);
const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low", "advisory"]);
const VALID_STATUSES = new Set(["open", "verified_closed", "reopened", "new_regression"]);
const VALID_REPRODUCER_TYPES = new Set([
  "failing_regression_test",
  "deterministic_command",
  "trace_or_diff_proof",
  "none",
]);

const RECOVERABLE_STOP_REASONS = new Set([
  "dirty_working_tree",
  "unconsumed_review_starts",
  "in_progress_round_incomplete",
  "missing_or_invalid_convergence_state",
  "stale_revision_sha",
  "stale_tree_sha",
  "stale_evidence_sha",
  "missing_evidence_or_reproducer",
  "unaccounted_prior_blocker",
  "invalid_finding_enum",
  "missing_r4_captain_authorization",
  "r4_outside_existing_authority",
  "r4_authorization_stale_head_sha",
  "rollback_active_reverted_to_two_round_cap",
]);

export interface PilotBranchRound {
  id: string;
  round_kind: "full" | "scoped";
  head: string;
  tree: string;
  started_at: string;
  completed_at?: string;
  status: "in_progress" | "clean" | "issues_found" | "stopped";
  blocking_open: string[];
  read_only?: true;
}

export interface PilotBranchStop {
  at: string;
  run?: string;
  head: string;
  tree: string;
  rounds: number;
  cap: number;
  reason: string;
  unresolved_blockers: string[];
  source: "stop" | "cap-refusal";
}

export interface PilotBranchLedger {
  branch: string;
  slug: string;
  rounds: PilotBranchRound[];
  stops: PilotBranchStop[];
  external_prior_rounds?: number;
  external_prior_full?: number;
  external_prior_stop_locked?: true;
}

export interface PilotBranchSummary {
  branch: string;
  slug: string;
  file: string;
  review_log: string;
  revision: { head: string; tree: string; wtree: string; dirty: boolean; branch: string; slug: string };
  cap: number;
  rounds: number;
  full: number;
  records: PilotBranchRound[];
  stops: PilotBranchStop[];
  unresolved_blockers: string[];
  unconsumed_starts: readonly unknown[];
  evidence?: { valid: boolean; head: string; tree: string };
}

export interface BranchConvergencePilotResult {
  pilotEnabled: boolean;
  allowContinue: boolean;
  recoverable?: boolean;
  decision: ConvergenceDecision | null;
  lines: string[];
  reason?: string;
}

export function isSafePathUnderProjects(stateRoot: string, targetPath: string): boolean {
  const base = path.resolve(stateRoot, "projects");
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(base + path.sep)) return false;
  let cur = resolved;
  while (cur.startsWith(base + path.sep)) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return false;
    } catch {
      // Missing leaf or parent before creation is allowed.
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return true;
}

export function convergenceStatePath(env: Env, slug: string, branch: string): string {
  return path.join(resolveStateRoot(env), "projects", slug, "review-convergence", `${branchKey(branch)}.json`);
}

export function isSupersededStopForR171Lock(
  stop: Pick<PilotBranchStop, "source" | "unresolved_blockers">,
  summary: Pick<PilotBranchSummary, "rounds" | "cap">,
): boolean {
  return (
    stop.source === "cap-refusal" &&
    !stop.unresolved_blockers.some((b) => Boolean(b && b !== "?::")) &&
    summary.rounds < summary.cap
  );
}

export function hasPriorLockedStop(
  ledger: Pick<PilotBranchLedger, "stops" | "external_prior_stop_locked">,
  prBody?: string,
  opts: { isSupersededStop?: (s: PilotBranchStop) => boolean } = {},
): boolean {
  if (ledger.external_prior_stop_locked === true) return true;
  if (Array.isArray(ledger.stops)) {
    for (const s of ledger.stops) {
      if (s.source === "stop") return true;
      if (!opts.isSupersededStop?.(s)) return true;
    }
  }
  if (typeof prBody === "string" && prBody.trim().length > 0) {
    if (receiptRuns(prBody).some((r) => r.mark === "stop")) return true;
  }
  return false;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function finiteNonNegative(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function finitePositive(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function isValidFindingShape(f: unknown): boolean {
  if (!isPlainObj(f)) return false;
  if (!isNonEmptyString(f.finding_id) || !isNonEmptyString(f.root_cause_id)) return false;
  if (typeof f.classification !== "string" || !VALID_CLASSIFICATIONS.has(f.classification)) return false;
  if (typeof f.severity !== "string" || !VALID_SEVERITIES.has(f.severity)) return false;
  if (typeof f.status !== "string" || !VALID_STATUSES.has(f.status)) return false;
  if (f.is_regression !== undefined && typeof f.is_regression !== "boolean") return false;
  if (f.evidence !== undefined && f.evidence !== null) {
    if (!isPlainObj(f.evidence)) return false;
    if (typeof f.evidence.revision_sha !== "string") return false;
    if (typeof f.evidence.reproducer_type !== "string" || !VALID_REPRODUCER_TYPES.has(f.evidence.reproducer_type)) return false;
    if (f.evidence.reproducer_ref !== undefined && f.evidence.reproducer_ref !== null && typeof f.evidence.reproducer_ref !== "string") return false;
    if (f.evidence.verification_receipt !== undefined && f.evidence.verification_receipt !== null && typeof f.evidence.verification_receipt !== "string") return false;
  }
  return true;
}

function isValidRoundShape(r: unknown): boolean {
  if (!isPlainObj(r)) return false;
  if (typeof r.round_number !== "number" || !Number.isInteger(r.round_number) || r.round_number < 1) return false;
  if (!isNonEmptyString(r.evaluated_head_sha) || !isNonEmptyString(r.evaluated_at_utc)) return false;
  if (r.evaluated_tree_sha !== undefined && r.evaluated_tree_sha !== null && typeof r.evaluated_tree_sha !== "string") return false;
  if (typeof r.scope_drift_detected !== "boolean") return false;
  if (r.round_review_cost_usd !== undefined && !finiteNonNegative(r.round_review_cost_usd)) return false;
  if (r.round_implementation_cost_usd !== undefined && !finiteNonNegative(r.round_implementation_cost_usd)) return false;
  if (!Array.isArray(r.findings) || !r.findings.every(isValidFindingShape)) return false;
  return true;
}

export function isStructurallyValidInput(raw: unknown): raw is DecisionPointInput {
  if (!isPlainObj(raw)) return false;
  if (raw.schema_version !== CONVERGENCE_SCHEMA_VERSION) return false;
  if (!isNonEmptyString(raw.decision_timestamp_utc) || !isNonEmptyString(raw.current_head_sha)) return false;
  if (raw.current_tree_sha !== undefined && raw.current_tree_sha !== null && typeof raw.current_tree_sha !== "string") return false;

  const lin = raw.lineage;
  if (!isPlainObj(lin) || !isNonEmptyString(lin.objective_id) || !isNonEmptyString(lin.current_pr_ref)) return false;
  if (!isNonEmptyString(lin.objective_started_at_utc) || !Number.isFinite(Date.parse(lin.objective_started_at_utc))) return false;
  if (!finiteNonNegative(lin.current_pr_elapsed_wall_seconds)) return false;
  if (!finiteNonNegative(lin.current_pr_review_cost_usd) || !finiteNonNegative(lin.current_pr_implementation_cost_usd)) return false;
  if (lin.claimed_cumulative_rounds !== undefined && lin.claimed_cumulative_rounds !== null && !finiteNonNegative(lin.claimed_cumulative_rounds)) return false;
  if (lin.inherited_reproducers !== undefined && !isStringArray(lin.inherited_reproducers)) return false;
  if (!Array.isArray(lin.predecessor_attempts)) return false;
  for (const p of lin.predecessor_attempts) {
    if (!isPlainObj(p) || !isNonEmptyString(p.pr_ref) || !isNonEmptyString(p.stopped_at_utc)) return false;
    if (!finiteNonNegative(p.rounds_used) || !finiteNonNegative(p.elapsed_wall_seconds)) return false;
    if (!finiteNonNegative(p.review_cost_usd) || !finiteNonNegative(p.implementation_cost_usd)) return false;
    if (p.preserved_reproducers !== undefined && !isStringArray(p.preserved_reproducers)) return false;
  }

  if (!Array.isArray(raw.rounds) || raw.rounds.length === 0 || !raw.rounds.every(isValidRoundShape)) return false;

  const gates = raw.ship_gates;
  if (
    !isPlainObj(gates) ||
    typeof gates.mandatory_reviews_complete !== "boolean" ||
    typeof gates.exact_final_code_verified !== "boolean" ||
    typeof gates.required_ci_green !== "boolean" ||
    typeof gates.hard_holds_clear !== "boolean" ||
    typeof gates.native_decisions_clear !== "boolean"
  ) return false;

  const cfg = raw.pilot_config;
  if (!isPlainObj(cfg) || typeof cfg.pilot_enabled !== "boolean") return false;
  if (cfg.max_rounds !== undefined && !finitePositive(cfg.max_rounds)) return false;
  if (cfg.max_cumulative_cost_usd !== undefined && !finitePositive(cfg.max_cumulative_cost_usd)) return false;
  if (cfg.max_cumulative_elapsed_hours !== undefined && !finitePositive(cfg.max_cumulative_elapsed_hours)) return false;
  if (cfg.rollback_state !== undefined && cfg.rollback_state !== null) {
    if (!isPlainObj(cfg.rollback_state) || typeof cfg.rollback_state.active !== "boolean") return false;
    if (cfg.rollback_state.triggered_reasons !== undefined && !isStringArray(cfg.rollback_state.triggered_reasons)) return false;
  }

  if (raw.captain_authorization !== undefined && raw.captain_authorization !== null) {
    const auth = raw.captain_authorization;
    if (!isPlainObj(auth)) return false;
    if (typeof auth.captain_id !== "string" || typeof auth.rationale !== "string") return false;
    if (typeof auth.authorized_for_round !== "number" || !Number.isInteger(auth.authorized_for_round)) return false;
    if (typeof auth.within_existing_authority !== "boolean") return false;
    if (typeof auth.authorized_at_utc !== "string" || typeof auth.target_head_sha !== "string") return false;
  }
  return true;
}

export function readConvergenceStateFile(env: Env, slug: string, branch: string): DecisionPointInput | null {
  const stateRoot = resolveStateRoot(env);
  const file = convergenceStatePath(env, slug, branch);
  if (!isSafePathUnderProjects(stateRoot, file)) return null;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_STATE_BYTES) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return isStructurallyValidInput(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface VerifiedR4Approval {
  id: string;
  by: string;
  head: string;
  words: string;
  recorded_at: string;
}

export type R4AuthBinding =
  | { kind: "unchanged" }
  | { kind: "clear" }
  | { kind: "stale_head"; targetHeadSha: string }
  | { kind: "verified"; approval: VerifiedR4Approval; withinExistingAuthority: boolean };

function candidateApprovalSlugs(cwd: string, env: Env, summarySlug: string): string[] {
  const slugs = new Set<string>();
  const add = (candidate: string | undefined) => {
    const clean = sanitizeSlug((candidate ?? "").trim());
    if (clean && clean !== "." && clean !== ".." && !clean.includes("/")) slugs.add(clean);
  };
  add(summarySlug);
  add(env.GSTACK_PROJECT_SLUG);
  add(readVersionedSlugCache(resolveStateRoot(env), cwd, { scope: "repository" }));
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 10_000 });
  add(top.status === 0 && (top.stdout ?? "").trim() ? path.basename((top.stdout ?? "").trim()) : path.basename(cwd));
  return [...slugs];
}

function hasApprovalsSourceLocal(cwd: string, stateRoot: string, slug: string, branch: string, env: Env): boolean {
  const fileName = `${branchKey(branch)}.jsonl`;
  for (const cand of candidateApprovalSlugs(cwd, env, slug)) {
    if (fs.existsSync(path.join(stateRoot, "projects", cand, "approvals", fileName))) return true;
    if (env.GSTACK_APPROVALS_DIR && fs.existsSync(path.join(env.GSTACK_APPROVALS_DIR, cand, fileName))) return true;
  }
  return env.GSTACK_CAPY === "1" && env.GSTACK_APPROVALS_MIRROR !== "0";
}

export function readAuthorizedConvergenceR4(
  cwd: string,
  env: Env,
  slug: string,
  branch: string,
  targetHead: string,
): VerifiedR4Approval | null {
  const trimmed = targetHead.trim();
  if (!SHA40_RE.test(trimmed)) return null;
  const target = trimmed.toLowerCase();
  if (!hasApprovalsSourceLocal(cwd, resolveStateRoot(env), slug, branch, env)) return null;
  const loc = locate({ cwd, branch, env });
  if ("code" in loc) return null;
  const indexed = readRecord(loc).rows.map((row, idx) => ({ row, idx, ms: Date.parse(row.recorded_at) }));
  indexed.sort((a, b) => {
    if (Number.isFinite(a.ms) && Number.isFinite(b.ms) && a.ms !== b.ms) return a.ms - b.ms;
    return a.idx - b.idx;
  });
  let match: VerifiedR4Approval | null = null;
  for (const { row: r, ms } of indexed) {
    const m = CONVERGENCE_R4_SCOPE.exec((r.scope ?? "").trim());
    if (!m || m[1]!.toLowerCase() !== target) continue;
    if (!r.by?.trim() || isGstackActor(r.by)) continue;
    const pendingNone = (r.pending ?? "").trim().toLowerCase() === "none";
    if (r.outcome === "approved" && pendingNone && r.words?.trim() && !r.words_by && Number.isFinite(ms)) {
      match = { id: r.id, by: r.by.trim(), head: target, words: r.words.trim(), recorded_at: r.recorded_at };
    } else {
      match = null;
    }
  }
  return match;
}

export function resolveVerifiedR4Authorization(
  cwd: string,
  env: Env,
  raw: DecisionPointInput,
  summary: PilotBranchSummary,
  boundHead: string,
): R4AuthBinding {
  if (raw.rounds.length !== 3) return { kind: "unchanged" };
  const jsonAuth = raw.captain_authorization;
  if (!jsonAuth) return { kind: "clear" };
  if (jsonAuth.authorized_for_round >= 5) return { kind: "unchanged" };
  if (jsonAuth.authorized_for_round !== 4 || isGstackActor(jsonAuth.captain_id)) return { kind: "clear" };
  const liveHead = summary.revision.head.trim().toLowerCase();
  const normalizedBound = boundHead.trim().toLowerCase();
  const jsonTarget = jsonAuth.target_head_sha.trim().toLowerCase();
  if (jsonTarget !== liveHead) {
    const mismatchHead = normalizedBound !== liveHead ? liveHead : jsonTarget;
    return { kind: "stale_head", targetHeadSha: mismatchHead };
  }
  const approval = readAuthorizedConvergenceR4(cwd, env, summary.slug, summary.branch, liveHead);
  if (!approval) return { kind: "clear" };
  return { kind: "verified", approval, withinExistingAuthority: jsonAuth.within_existing_authority };
}

function defaultIsAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  if (!SHA40_RE.test(ancestor) || !SHA40_RE.test(descendant)) return false;
  if (ancestor.toLowerCase() === descendant.toLowerCase()) return true;
  return (
    spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
    }).status === 0
  );
}

/**
 * Compute current-PR elapsed wall seconds without ever reading shadow telemetry files
 * and without double-counting predecessor attempt wall seconds.
 */
export function estimateCurrentPrWallSeconds(
  summary: PilotBranchSummary,
  ledger: PilotBranchLedger,
  raw: DecisionPointInput,
  nowMs: number,
): number {
  const branchCandidates: number[] = [];
  for (const r of [...summary.records, ...ledger.rounds]) {
    if (r.read_only) continue;
    const ms = Date.parse(r.started_at);
    if (Number.isFinite(ms)) branchCandidates.push(ms);
  }
  for (const r of raw.rounds) {
    const ms = Date.parse(r.evaluated_at_utc);
    if (Number.isFinite(ms)) branchCandidates.push(ms);
  }
  const branchWall =
    branchCandidates.length > 0
      ? Math.max(0, Math.round((nowMs - Math.min(...branchCandidates, nowMs)) / 1000))
      : 0;
  const predWall = raw.lineage.predecessor_attempts.reduce(
    (acc, p) => acc + Math.max(0, p.elapsed_wall_seconds),
    0,
  );
  let residualWall = 0;
  if (raw.lineage.objective_started_at_utc) {
    const startMs = Date.parse(raw.lineage.objective_started_at_utc);
    if (Number.isFinite(startMs) && startMs <= nowMs) {
      residualWall = Math.max(0, Math.round((nowMs - startMs) / 1000) - predWall);
    }
  }
  return Math.max(raw.lineage.current_pr_elapsed_wall_seconds, branchWall, residualWall);
}

export function verifyHeadAlignment(
  cwd: string,
  raw: DecisionPointInput,
  summary: PilotBranchSummary,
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
    if (!SHA40_RE.test(srHead) || srHead !== rec.head.trim().toLowerCase()) {
      return { ok: false, reason: "stale_revision_sha" };
    }
    if (sr.evaluated_tree_sha && sr.evaluated_tree_sha.trim().toLowerCase() !== rec.tree.trim().toLowerCase()) {
      return { ok: false, reason: "stale_tree_sha" };
    }
  }
  const latest = raw.rounds[raw.rounds.length - 1]!;
  const lastHead = latest.evaluated_head_sha.trim().toLowerCase();
  const liveHead = rev.head.trim().toLowerCase();
  const liveTree = rev.tree.trim().toLowerCase();
  const rawHead = raw.current_head_sha.trim().toLowerCase();
  if (!SHA40_RE.test(lastHead) || !SHA40_RE.test(rawHead)) {
    return { ok: false, reason: "stale_revision_sha" };
  }
  const headMatchesOrAncestor = lastHead === liveHead || checkAnc(lastHead, liveHead);
  if (!headMatchesOrAncestor) return { ok: false, reason: "stale_revision_sha" };
  if (rawHead !== liveHead && rawHead !== lastHead) {
    return { ok: false, reason: "stale_revision_sha" };
  }
  const lastTree = latest.evaluated_tree_sha?.trim().toLowerCase();
  if (lastHead === liveHead) {
    if (lastTree && lastTree !== liveTree) {
      return { ok: false, reason: "stale_tree_sha" };
    }
    return { ok: true, boundHead: liveHead, boundTree: liveTree };
  }
  return {
    ok: true,
    boundHead: lastHead,
    boundTree: lastTree || undefined,
  };
}

function parseNonNegativeEnvNumber(env: Env, key: string): number | null {
  const rawVal = env[key];
  if (typeof rawVal !== "string" || !rawVal.trim()) return null;
  const n = Number(rawVal.trim());
  return finiteNonNegative(n) ? n : null;
}

function clampLiveCosts(raw: DecisionPointInput, env: Env): { reviewUsd: number; implUsd: number } {
  let sumReview = 0;
  let sumImpl = 0;
  for (const r of raw.rounds) {
    if (finiteNonNegative(r.round_review_cost_usd)) sumReview += r.round_review_cost_usd;
    if (finiteNonNegative(r.round_implementation_cost_usd)) sumImpl += r.round_implementation_cost_usd;
  }
  let reviewUsd = Math.max(raw.lineage.current_pr_review_cost_usd, sumReview);
  const implUsd = Math.max(raw.lineage.current_pr_implementation_cost_usd, sumImpl);
  const listEnv = parseNonNegativeEnvNumber(env, OBJECTIVE_LIST_COST_ENV);
  const genericEnv = parseNonNegativeEnvNumber(env, OBJECTIVE_COST_ENV);
  const envTotal = listEnv !== null && genericEnv !== null ? Math.max(listEnv, genericEnv) : (listEnv ?? genericEnv);
  if (envTotal !== null) {
    const predCost = raw.lineage.predecessor_attempts.reduce(
      (acc, p) => acc + p.review_cost_usd + p.implementation_cost_usd,
      0,
    );
    const shortfall = envTotal - (predCost + reviewUsd + implUsd);
    if (shortfall > 0) reviewUsd = Math.round((reviewUsd + shortfall) * 1e6) / 1e6;
  }
  return { reviewUsd, implUsd };
}

function normalizeRoundShas(rounds: DecisionPointInput["rounds"]): DecisionPointInput["rounds"] {
  return rounds.map((r) => ({
    ...r,
    evaluated_head_sha: r.evaluated_head_sha.trim().toLowerCase(),
    evaluated_tree_sha: typeof r.evaluated_tree_sha === "string" ? r.evaluated_tree_sha.trim().toLowerCase() : r.evaluated_tree_sha,
    findings: r.findings.map((f) =>
      f.evidence
        ? { ...f, evidence: { ...f.evidence, revision_sha: f.evidence.revision_sha.trim().toLowerCase() } }
        : f,
    ),
  }));
}

function applyR4AuthBinding(
  rawAuth: CaptainRoundAuthorization | null | undefined,
  binding: R4AuthBinding | undefined,
  boundHead: string,
): CaptainRoundAuthorization | null {
  if (!binding || binding.kind === "unchanged") {
    return rawAuth ? { ...rawAuth, target_head_sha: rawAuth.target_head_sha.trim().toLowerCase() } : null;
  }
  if (binding.kind === "clear") return null;
  if (binding.kind === "stale_head") {
    return rawAuth ? { ...rawAuth, target_head_sha: binding.targetHeadSha.trim().toLowerCase() } : null;
  }
  const approval = binding.approval;
  const appMs = Date.parse(approval.recorded_at);
  const jsonMs = rawAuth ? Date.parse(rawAuth.authorized_at_utc) : NaN;
  const effectiveAuthAt = !Number.isFinite(jsonMs)
    ? rawAuth?.authorized_at_utc ?? approval.recorded_at
    : appMs >= jsonMs
      ? approval.recorded_at
      : rawAuth!.authorized_at_utc;
  return {
    captain_id: approval.by,
    authorized_for_round: 4,
    rationale: approval.words,
    authorized_at_utc: effectiveAuthAt,
    within_existing_authority: binding.withinExistingAuthority,
    target_head_sha: boundHead,
  };
}

export function bindLiveDecisionInput(
  raw: DecisionPointInput,
  env: Env,
  summary: PilotBranchSummary,
  ledger: PilotBranchLedger,
  opts: {
    prBody?: string;
    nowMs: number;
    forcePilotEnabled?: boolean;
    liveWallSeconds: number;
    boundHeadSha?: string;
    boundTreeSha?: string;
    isSupersededStop?: (s: PilotBranchStop) => boolean;
    r4AuthBinding?: R4AuthBinding;
  },
): { ok: true; input: DecisionPointInput } | { ok: false; reason: string } {
  const decisionMs = Date.parse(raw.decision_timestamp_utc);
  if (!Number.isFinite(decisionMs) || decisionMs > opts.nowMs + FUTURE_CLOCK_SKEW_MS) {
    return { ok: false, reason: "anti_hindsight_violation" };
  }
  const priorLocked =
    Boolean(raw.lineage.prior_r171_stop_locked) ||
    hasPriorLockedStop(ledger, opts.prBody, {
      isSupersededStop: opts.isSupersededStop ?? ((s) => isSupersededStopForR171Lock(s, summary)),
    });
  const pilotEnabled =
    opts.forcePilotEnabled !== undefined ? opts.forcePilotEnabled : isConvergencePilotEnabled(env);
  const envRollback = env[CONVERGENCE_ROLLBACK_ENV] === "1";
  const rawCfg = raw.pilot_config;
  const maxRounds = Math.min(rawCfg.max_rounds ?? DEFAULT_MAX_ROUNDS, DEFAULT_MAX_ROUNDS);
  const maxCost = Math.min(rawCfg.max_cumulative_cost_usd ?? DEFAULT_MAX_CUMULATIVE_COST_USD, DEFAULT_MAX_CUMULATIVE_COST_USD);
  const maxElapsed = Math.min(
    rawCfg.max_cumulative_elapsed_hours ?? DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
    DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
  );
  const rollbackActive = Boolean(rawCfg.rollback_state?.active) || envRollback;
  const boundHead = (opts.boundHeadSha ?? summary.revision.head).trim().toLowerCase();
  const boundTree = (opts.boundTreeSha ?? summary.revision.tree)?.trim().toLowerCase();
  const costs = clampLiveCosts(raw, env);
  const captainAuth = applyR4AuthBinding(raw.captain_authorization, opts.r4AuthBinding, boundHead);

  const bound: DecisionPointInput = {
    ...raw,
    rounds: normalizeRoundShas(raw.rounds),
    current_head_sha: boundHead,
    current_tree_sha: boundTree,
    captain_authorization: captainAuth,
    ship_gates: {
      mandatory_reviews_complete: false,
      exact_final_code_verified: false,
      required_ci_green: false,
      hard_holds_clear: false,
      native_decisions_clear: false,
    },
    lineage: {
      ...raw.lineage,
      prior_r171_stop_locked: priorLocked,
      current_pr_elapsed_wall_seconds: Math.max(raw.lineage.current_pr_elapsed_wall_seconds, opts.liveWallSeconds),
      current_pr_review_cost_usd: costs.reviewUsd,
      current_pr_implementation_cost_usd: costs.implUsd,
    },
    pilot_config: buildPilotPolicyConfig(
      {
        ...rawCfg,
        pilot_enabled: pilotEnabled,
        max_rounds: maxRounds,
        max_cumulative_cost_usd: maxCost,
        max_cumulative_elapsed_hours: maxElapsed,
        rollback_state: {
          active: rollbackActive,
          triggered_at_utc: rawCfg.rollback_state?.triggered_at_utc ?? (envRollback ? new Date(opts.nowMs).toISOString() : null),
          triggered_reasons: envRollback
            ? [...new Set([...(rawCfg.rollback_state?.triggered_reasons ?? []), "rollback_env_active"])]
            : [...(rawCfg.rollback_state?.triggered_reasons ?? [])],
          reverted_to_policy: rollbackActive || !pilotEnabled ? "hard_two_round_cap" : "pilot_active",
        },
      },
      env,
    ),
  };
  return { ok: true, input: bound };
}

function isDecisionRecoverable(decision: ConvergenceDecision): boolean {
  return decision.stop_reasons.length > 0 && decision.stop_reasons.every((r) => RECOVERABLE_STOP_REASONS.has(r));
}

export function evaluateBranchConvergencePilot(
  cwd: string,
  env: Env,
  summary: PilotBranchSummary,
  ledger: PilotBranchLedger,
  opts: {
    prBody?: string;
    convergenceInput?: DecisionPointInput;
    nowMs?: number;
    isAncestor?: (ancestor: string, descendant: string) => boolean;
    isSupersededStop?: (s: PilotBranchStop) => boolean;
  } = {},
): BranchConvergencePilotResult {
  if (!isConvergencePilotEnabled(env)) {
    return { pilotEnabled: false, allowContinue: false, decision: null, lines: [] };
  }
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const rev = summary.revision;

    const stopCheck = opts.isSupersededStop ?? ((s: PilotBranchStop) => isSupersededStopForR171Lock(s, summary));
    if (hasPriorLockedStop(ledger, opts.prBody, { isSupersededStop: stopCheck })) {
      const reason =
        "CONVERGENCE_PILOT_STOP: decision=stop_retroactive_unlock_forbidden reasons=prior_r171_stop_locked (prior stopped branch cannot self-exempt)";
      return { pilotEnabled: true, allowContinue: false, recoverable: false, decision: null, lines: [reason], reason };
    }
    if (rev.dirty || rev.wtree !== rev.tree) {
      const reason = `CONVERGENCE_PILOT_STOP: decision=stop_stale_revision reasons=dirty_working_tree (${rev.head.slice(0, 12)})`;
      return { pilotEnabled: true, allowContinue: false, recoverable: true, decision: null, lines: [reason], reason };
    }
    if (summary.unconsumed_starts.length > 0) {
      const reason = "CONVERGENCE_PILOT_STOP: decision=stop_evidence_incomplete reasons=unconsumed_review_starts";
      return { pilotEnabled: true, allowContinue: false, recoverable: true, decision: null, lines: [reason], reason };
    }
    if (summary.records.some((r) => (r.status === "in_progress" && !r.completed_at) || (!r.read_only && r.status === "in_progress"))) {
      const reason = "CONVERGENCE_PILOT_STOP: decision=stop_evidence_incomplete reasons=in_progress_round_incomplete";
      return { pilotEnabled: true, allowContinue: false, recoverable: true, decision: null, lines: [reason], reason };
    }
    if (summary.records.some((r) => !r.read_only && r.status === "stopped")) {
      const reason = "CONVERGENCE_PILOT_STOP: decision=stop_evidence_incomplete reasons=non_verified_stopped_round";
      return { pilotEnabled: true, allowContinue: false, recoverable: false, decision: null, lines: [reason], reason };
    }
    if (summary.rounds >= DEFAULT_MAX_ROUNDS) {
      const reason = `CONVERGENCE_PILOT_STOP: decision=hard_stop_after_r4 reasons=hard_stop_after_r4_no_r5_loop (rounds=${summary.rounds}/${DEFAULT_MAX_ROUNDS})`;
      return { pilotEnabled: true, allowContinue: false, recoverable: false, decision: null, lines: [reason], reason };
    }

    const raw = opts.convergenceInput
      ? isStructurallyValidInput(opts.convergenceInput)
        ? opts.convergenceInput
        : null
      : readConvergenceStateFile(env, summary.slug, summary.branch);
    if (!raw) {
      const reason = "CONVERGENCE_PILOT_STOP: decision=stop_evidence_incomplete reasons=missing_or_invalid_convergence_state";
      return { pilotEnabled: true, allowContinue: false, recoverable: true, decision: null, lines: [reason], reason };
    }
    if (raw.rounds.length !== summary.rounds) {
      const reason = `CONVERGENCE_PILOT_STOP: decision=stop_lineage_violation reasons=counter_reset_detected (state_rounds=${raw.rounds.length} != ledger_rounds=${summary.rounds})`;
      return { pilotEnabled: true, allowContinue: false, recoverable: false, decision: null, lines: [reason], reason };
    }

    const alignment = verifyHeadAlignment(cwd, raw, summary, opts.isAncestor);
    if (!alignment.ok) {
      const reason = `CONVERGENCE_PILOT_STOP: decision=stop_stale_revision reasons=${alignment.reason} (${rev.head.slice(0, 12)})`;
      return {
        pilotEnabled: true,
        allowContinue: false,
        recoverable: RECOVERABLE_STOP_REASONS.has(alignment.reason),
        decision: null,
        lines: [reason],
        reason,
      };
    }

    const r4AuthBinding = resolveVerifiedR4Authorization(cwd, env, raw, summary, alignment.boundHead);
    const liveWallSeconds = estimateCurrentPrWallSeconds(summary, ledger, raw, nowMs);
    const bound = bindLiveDecisionInput(raw, env, summary, ledger, {
      prBody: opts.prBody,
      nowMs,
      liveWallSeconds,
      boundHeadSha: alignment.boundHead,
      boundTreeSha: alignment.boundTree,
      isSupersededStop: stopCheck,
      r4AuthBinding,
    });
    if (!bound.ok) {
      const reason = `CONVERGENCE_PILOT_STOP: decision=stop_anti_hindsight_violation reasons=${bound.reason}`;
      return { pilotEnabled: true, allowContinue: false, recoverable: false, decision: null, lines: [reason], reason };
    }

    const decision = evaluateConvergence(bound.input);
    const expectedNext = summary.rounds + 1;
    const permittedAction = decision.decision === "allow_autonomous_r3" || decision.decision === "allow_captain_r4";
    const allowContinue =
      decision.allow_continue === true &&
      permittedAction &&
      decision.next_allowed_round === expectedNext &&
      (expectedNext === 3 || expectedNext === 4);

    if (allowContinue) {
      const line = `CONVERGENCE_PILOT: decision=${decision.decision} next_round=${decision.next_allowed_round} head=${rev.head.slice(0, 12)} tree=${rev.tree.slice(0, 12)} open=${decision.dedup_summary.deduped_open_substantive_count} closures=${decision.dedup_summary.verified_closures_count}`;
      return { pilotEnabled: true, allowContinue: true, decision, lines: [line] };
    }

    const reasonsText = decision.stop_reasons.length > 0 ? decision.stop_reasons.join(",") : decision.decision;
    const line = `CONVERGENCE_PILOT_STOP: decision=${decision.decision} reasons=${reasonsText} head=${rev.head.slice(0, 12)} tree=${rev.tree.slice(0, 12)}`;
    return {
      pilotEnabled: true,
      allowContinue: false,
      recoverable: isDecisionRecoverable(decision),
      decision,
      lines: [line],
      reason: line,
    };
  } catch {
    const reason = "CONVERGENCE_PILOT_STOP: decision=stop_evidence_incomplete reasons=pilot_evaluation_error";
    return { pilotEnabled: true, allowContinue: false, recoverable: true, decision: null, lines: [reason], reason };
  }
}

export function convergenceEnvName(): typeof CONVERGENCE_TOGGLE_ENV {
  return CONVERGENCE_TOGGLE_ENV;
}
