/** Authoritative immutable review-log derivation for live convergence dispatch. */
import { spawnSync } from "./spawn-sync";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeLazyOutsideDiff } from "./branch-review-starts";
import { isAuthoritativeForChannel } from "./lab-provenance";
import { hasGateTag, isAuthorizedNonBlockingNote, isCatastrophicOrOneWayFinding, isGateFinding, isOpenFinding, isReopenedFinding, isVerifiedInteractiveGateAcceptance } from "./review-finding-state";
import { fingerprintPath } from "./review-hunks";
import { FUTURE_CLOCK_SKEW_MS, canonicalRootCauseKey, classifyFindingOpenState, convergenceStatePath, isSafePathUnderProjects, isValidSkippedVoiceRow, mapFindingEvidence, normText, parseIsoUtcMsStrict, reconcileScannedVoiceRows, resolveAuthoritativeRowFindings, resolveFindingBlockingAndSeverity, type ReconcileVoiceLike } from "./review-convergence-approvals";
export { resolveAuthoritativeRowFindings };
import { CONVERGENCE_SCHEMA_VERSION_V2, CONVERGENCE_TOGGLE_ENV, clampLiveCosts, computeActiveReviewSeconds, earliestRecordStartMs, parseEnvUsdStrict, resolveExplicitCostCap, resolveExplicitElapsedCap, type DecisionPointInput, type Finding, type ObjectiveLineage, type PilotPolicyConfig, type PredecessorAttempt, type RoundSnapshot, type FindingSeverity as Severity, type StopDisposition, type ShadowBranchLedger, type ShadowBranchRound, type ShadowBranchSummary } from "./review-convergence-types";
import { inferRawFindingVoiceClass, normalizeVoiceClass, pinStep9FindingsVoiceClass } from "./review-convergence-voices";
import { resolveStateRoot } from "./state-root";
type Env = NodeJS.ProcessEnv;

export const MAX_REVIEW_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_CONVERGENCE_STATE_BYTES = 2 * 1024 * 1024;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const VOICE_SKILLS = new Set(["adversarial-review", "edge-case-audit", "codex-review"]);

export interface PersistedRollbackCheck { active: boolean; reason?: string; state: Record<string, unknown> | null }
export interface ScannedReviewRound {
  pass: number; head: string; tree: string; timestamp: string; completed: boolean;
  bindingState: string | null; startWtree: string | null; endWtree: string | null;
  scopeDriftDetected?: boolean; riskEscalationDetected?: boolean; isScoped?: boolean;
  rangeBase?: string | null; reviewScope?: string | null; readOnly?: boolean; legacyPreUpgrade?: boolean; completedVoices?: Set<string>;
  status: string; findings: Array<Record<string, unknown>>;
}
export interface AuthoritativeLogScan { ok: boolean; reason?: string; rounds: ScannedReviewRound[]; earliestTsMs: number | null }
export interface AuthoritativeDerivationResult { ok: boolean; reason?: string; input?: DecisionPointInput; r4ApprovalId?: string | null; r4MirrorError?: string }

const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+$/;
const isSafeSlug = (slug: string): boolean => SAFE_SLUG_RE.test(slug) && slug !== "." && slug !== "..";

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function gitRevParseHex(cwd: string, ref: string, env: Env): string | null {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd, encoding: "utf8", timeout: 10_000, env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
  const out = String(r.stdout ?? "").trim().toLowerCase();
  return r.status === 0 && SHA40_RE.test(out) ? out : null;
}
const gitTreeOf = (cwd: string, sha: string, env: Env): string | null => (SHA40_RE.test(sha) ? gitRevParseHex(cwd, `${sha}^{tree}`, env) : null);
const gitResolveCommit = (cwd: string, sha: string, env: Env): string | null => (HEX_SHA_RE.test(sha) ? gitRevParseHex(cwd, `${sha}^{commit}`, env) : null);
function gitIsAncestor(cwd: string, anc: string, desc: string, env: Env): boolean {
  if (!SHA40_RE.test(anc) || !SHA40_RE.test(desc)) return false;
  if (anc.toLowerCase() === desc.toLowerCase()) return true;
  return spawnSync("git", ["merge-base", "--is-ancestor", anc.toLowerCase(), desc.toLowerCase()], { cwd, encoding: "utf8", timeout: 10_000, env: { ...env, GIT_TERMINAL_PROMPT: "0" } }).status === 0;
}
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
function gitChangedFiles(cwd: string, fromRef: string, toSha: string, prevHead: string, env: Env): Set<string> | null {
  const f = fromRef.trim();
  if (!HEX_SHA_RE.test(f) || !SHA40_RE.test(toSha)) return null;
  const gEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  const rev = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${f}^{commit}`], { cwd, encoding: "utf8", timeout: 10_000, env: gEnv });
  const fromCommit = String(rev.stdout ?? "").trim().toLowerCase();
  if (rev.status !== 0 || !SHA40_RE.test(fromCommit)) return null;
  if (!gitIsAncestor(cwd, prevHead, fromCommit, env) || !gitIsAncestor(cwd, fromCommit, toSha, env)) return null;
  const r = spawnSync("git", ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", fromCommit, toSha.toLowerCase(), "--"], { cwd, encoding: "utf8", timeout: 10_000, env: gEnv });
  if (r.status !== 0) return null;
  const files = new Set<string>();
  for (const l of String(r.stdout ?? "").split("\n")) { const t = l.trim().replace(/^\.\//, ""); if (t) files.add(t); }
  return files;
}

export interface ValidatedPersistedState {
  rollbackActive: boolean; pilotEnabled: boolean; capMode: "convergence" | "fixed2";
  maxRounds: number | null; maxCost: number | null; maxHours: number | null; asyncAuditThresholdListUsd?: number | null;
  startedMs: number | null; priorStopLocked: boolean;
  predCost: number; predWall: number; curRev: number; curImpl: number; curWall: number; listCost: number; roundsRevUsd: number; roundsImplUsd: number;
}
const optNonNeg = (v: unknown): number | null =>
  v === undefined || v === null ? 0 : (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

function validatePersistedPilotCfg(pc: Record<string, unknown> | null):
  | { ok: true; rollbackActive: boolean; pilotEnabled: boolean; capMode: "convergence" | "fixed2"; maxRounds: number | null; maxCost: number | null; maxHours: number | null; asyncAuditThresholdListUsd?: number | null }
  | { ok: false; reason: string } {
  let rollbackActive = false; let capMode: "convergence" | "fixed2" = "convergence"; let pilotEnabled = true;
  let maxRounds: number | null = null; let maxCost: number | null = null; let maxHours: number | null = null; let asyncAuditThresholdListUsd: number | null | undefined;
  if (!pc) return { ok: true, rollbackActive, pilotEnabled, capMode, maxRounds, maxCost, maxHours };
  if (pc.rollback_state !== undefined && pc.rollback_state !== null) {
    if (!isPlainObj(pc.rollback_state) || (pc.rollback_state.active !== undefined && typeof pc.rollback_state.active !== "boolean")) return { ok: false, reason: "invalid_persisted_rollback_state" };
    rollbackActive = pc.rollback_state.active === true;
  }
  if (pc.pilot_enabled !== undefined && typeof pc.pilot_enabled !== "boolean") return { ok: false, reason: "invalid_persisted_policy" };
  if (pc.review_cap_mode !== undefined && pc.review_cap_mode !== null) {
    if (typeof pc.review_cap_mode !== "string") return { ok: false, reason: "invalid_persisted_policy" };
    const m = pc.review_cap_mode.trim().toLowerCase();
    if (m !== "convergence" && m !== "fixed2") return { ok: false, reason: "invalid_persisted_policy" };
    capMode = m;
  }
  pilotEnabled = pc.pilot_enabled !== false && capMode !== "fixed2";
  if (pc.max_rounds !== undefined && pc.max_rounds !== null) {
    if (typeof pc.max_rounds !== "number" || !Number.isInteger(pc.max_rounds) || pc.max_rounds < 1) return { ok: false, reason: "invalid_persisted_policy" };
    maxRounds = pc.max_rounds;
  }
  if (pc.max_cumulative_cost_usd !== undefined && pc.max_cumulative_cost_usd !== null) {
    if (typeof pc.max_cumulative_cost_usd !== "number" || !Number.isFinite(pc.max_cumulative_cost_usd) || pc.max_cumulative_cost_usd <= 0) return { ok: false, reason: "invalid_persisted_policy" };
    maxCost = pc.max_cumulative_cost_usd;
  }
  if (pc.max_cumulative_elapsed_hours !== undefined && pc.max_cumulative_elapsed_hours !== null) {
    if (typeof pc.max_cumulative_elapsed_hours !== "number" || !Number.isFinite(pc.max_cumulative_elapsed_hours) || pc.max_cumulative_elapsed_hours <= 0) return { ok: false, reason: "invalid_persisted_policy" };
    maxHours = pc.max_cumulative_elapsed_hours;
  }
  if (pc.async_audit_threshold_list_usd !== undefined) {
    if (pc.async_audit_threshold_list_usd !== null && (typeof pc.async_audit_threshold_list_usd !== "number" || !Number.isFinite(pc.async_audit_threshold_list_usd) || pc.async_audit_threshold_list_usd <= 0)) return { ok: false, reason: "invalid_persisted_policy" };
    asyncAuditThresholdListUsd = pc.async_audit_threshold_list_usd;
  }
  return { ok: true, rollbackActive, pilotEnabled, capMode, maxRounds, maxCost, maxHours, asyncAuditThresholdListUsd };
}

export function validatePersistedConvergenceState(
  state: Record<string, unknown>,
  nowMs: number,
): { ok: true; data: ValidatedPersistedState } | { ok: false; reason: string } {
  if (state.pilot_config !== undefined && state.pilot_config !== null && !isPlainObj(state.pilot_config)) return { ok: false, reason: "invalid_persisted_pilot_config" };
  const cfg = validatePersistedPilotCfg(isPlainObj(state.pilot_config) ? state.pilot_config : null);
  if (!cfg.ok) return cfg;
  if (state.lineage !== undefined && state.lineage !== null && !isPlainObj(state.lineage)) return { ok: false, reason: "invalid_persisted_lineage" };
  const lin = isPlainObj(state.lineage) ? state.lineage : null;
  let startedMs: number | null = null; let priorStopLocked = false;
  let predCost = 0; let predWall = 0; let curRev = 0; let curImpl = 0; let curWall = 0; let listCost = 0;
  if (lin) {
    if (lin.prior_r171_stop_locked !== undefined && typeof lin.prior_r171_stop_locked !== "boolean") return { ok: false, reason: "invalid_persisted_lineage" };
    priorStopLocked = lin.prior_r171_stop_locked === true;
    if (lin.objective_started_at_utc !== undefined && lin.objective_started_at_utc !== null) {
      if (typeof lin.objective_started_at_utc !== "string") return { ok: false, reason: "invalid_objective_started_at" };
      const parsedMs = parseIsoUtcMsStrict(lin.objective_started_at_utc);
      if (parsedMs === null || parsedMs > nowMs + FUTURE_CLOCK_SKEW_MS) return { ok: false, reason: "invalid_objective_started_at" };
      startedMs = parsedMs;
    }
    const r0 = optNonNeg(lin.current_pr_review_cost_usd); const i0 = optNonNeg(lin.current_pr_implementation_cost_usd); const w0 = optNonNeg(lin.current_pr_elapsed_wall_seconds); const l0 = optNonNeg(lin.objective_list_cost_usd);
    if (r0 === null || i0 === null || w0 === null || l0 === null) return { ok: false, reason: "invalid_lineage_metrics" };
    curRev = r0; curImpl = i0; curWall = w0; listCost = l0;
    if (lin.predecessor_attempts !== undefined && lin.predecessor_attempts !== null) {
      if (!Array.isArray(lin.predecessor_attempts)) return { ok: false, reason: "invalid_predecessor_attempt" };
      for (const item of lin.predecessor_attempts) {
        if (!isPlainObj(item)) return { ok: false, reason: "invalid_predecessor_attempt" };
        if (item.stopped_at_utc !== undefined && item.stopped_at_utc !== null && (typeof item.stopped_at_utc !== "string" || parseIsoUtcMsStrict(item.stopped_at_utc) === null)) return { ok: false, reason: "invalid_predecessor_metrics" };
        for (const k of ["rounds_used", "rounds_completed"] as const) {
          if (item[k] !== undefined && item[k] !== null && (typeof item[k] !== "number" || !Number.isInteger(item[k]) || (item[k] as number) < 0)) return { ok: false, reason: "invalid_predecessor_metrics" };
        }
        const pRev = optNonNeg(item.review_cost_usd); const pCum = optNonNeg(item.cumulative_cost_usd); const pImpl = optNonNeg(item.implementation_cost_usd);
        const pEl = optNonNeg(item.elapsed_wall_seconds); const pWt = optNonNeg(item.wall_time_seconds);
        if (pRev === null || pCum === null || pImpl === null || pEl === null || pWt === null) return { ok: false, reason: "invalid_predecessor_metrics" };
        predCost += (item.review_cost_usd !== undefined && item.review_cost_usd !== null ? pRev : pCum) + pImpl;
        predWall += item.elapsed_wall_seconds !== undefined && item.elapsed_wall_seconds !== null ? pEl : pWt;
      }
    }
  }
  let roundsRevUsd = 0; let roundsImplUsd = 0;
  if (state.rounds !== undefined && state.rounds !== null) {
    if (!Array.isArray(state.rounds)) return { ok: false, reason: "invalid_persisted_rounds" };
    for (const r of state.rounds) {
      if (!isPlainObj(r)) return { ok: false, reason: "invalid_persisted_rounds" };
      const rr = optNonNeg(r.round_review_cost_usd); const ri = optNonNeg(r.round_implementation_cost_usd);
      if (rr === null || ri === null) return { ok: false, reason: "invalid_persisted_rounds" };
      roundsRevUsd += rr; roundsImplUsd += ri;
    }
  }
  return { ok: true, data: { ...cfg, startedMs, priorStopLocked, predCost, predWall, curRev, curImpl, curWall, listCost, roundsRevUsd, roundsImplUsd } };
}

export function isPersistedRollbackActive(env: Env, slug: string, branch: string, nowMs = Date.now()): PersistedRollbackCheck {
  if (!isSafeSlug(slug)) return { active: true, reason: "invalid_project_slug", state: null };
  const stateRoot = resolveStateRoot(env);
  const stateFile = convergenceStatePath(env, slug, branch);
  if (!isSafePathUnderProjects(stateRoot, stateFile)) return { active: true, reason: "persisted_state_path_unsafe", state: null };
  let st: fs.Stats;
  try { st = fs.lstatSync(stateFile); } catch (err) { return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? { active: false, state: null } : { active: true, reason: "persisted_state_unreadable", state: null }; }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONVERGENCE_STATE_BYTES) return { active: true, reason: "persisted_state_symlink_or_oversize", state: null };
  let raw = "";
  try { raw = fs.readFileSync(stateFile, "utf8"); } catch { return { active: true, reason: "persisted_state_unreadable", state: null }; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { active: true, reason: "persisted_state_corrupt_json", state: null }; }
  if (!isPlainObj(parsed)) return { active: true, reason: "persisted_state_not_object", state: null };
  const validated = validatePersistedConvergenceState(parsed, nowMs);
  if (!validated.ok) return { active: true, reason: validated.reason, state: null };
  if (validated.data.rollbackActive) return { active: true, reason: "persisted_rollback_active", state: parsed };
  return { active: false, state: parsed };
}

interface LogScanOpts {
  expectedBranchId?: string; allowedBranchIds?: ReadonlySet<string>; readOnlyKeys?: ReadonlySet<string>; fixKeys?: ReadonlySet<string>;
  fixCommits?: ReadonlySet<string>; fixTrees?: ReadonlySet<string>; roWindowByKey?: ReadonlyMap<string, { startMs: number; completedMs?: number }>; env?: Env;
  voiceSink?: { voices: ReconcileVoiceLike[]; unavailable: ReconcileVoiceLike[]; offset: number };
}
function markTrailingReadOnlyOverlaps(shipRounds: ScannedReviewRound[], opts?: LogScanOpts): void {
  if (!opts?.readOnlyKeys || !opts?.fixKeys) return;
  const byKey = new Map<string, number[]>();
  for (let i = 0; i < shipRounds.length; i += 1) {
    const k = `${shipRounds[i]!.head}:${shipRounds[i]!.tree}`;
    if (opts.readOnlyKeys.has(k) && opts.fixKeys.has(k)) { const a = byKey.get(k) ?? []; a.push(i); byKey.set(k, a); }
  }
  for (const [k, idxs] of byKey.entries()) {
    if (idxs.length < 2 || idxs.some((i) => shipRounds[i]!.readOnly)) continue;
    const win = opts.roWindowByKey?.get(k);
    let pick: ScannedReviewRound | null = null;
    if (win) {
      const cands = idxs.map((idx) => shipRounds[idx]!).filter((c) => c.bindingState !== "changed").map((c) => ({ c, ts: parseIsoUtcMsStrict(c.timestamp) }));
      const post = cands.filter((x) => x.ts !== null && x.ts >= win.startMs);
      if (post.length > 0) {
        pick = win.completedMs !== undefined ? post.reduce((b, x) => (Math.abs(x.ts! - win.completedMs!) <= Math.abs(b.ts! - win.completedMs!) ? x : b)).c : post[post.length - 1]!.c;
      } else {
        const skew = cands.filter((x) => x.ts !== null && x.ts >= win.startMs - FUTURE_CLOCK_SKEW_MS);
        if (skew.length > 0) pick = skew[skew.length - 1]!.c;
      }
    } else {
      const last = shipRounds[idxs[idxs.length - 1]!]!;
      if (last.bindingState !== "changed") pick = last;
    }
    if (pick) pick.readOnly = true;
  }
}
export function scanAuthoritativeReviewLog(
  reviewLogPath: string,
  stateRoot: string,
  cwd: string,
  opts?: LogScanOpts,
): AuthoritativeLogScan {
  if (!reviewLogPath || !isSafePathUnderProjects(stateRoot, reviewLogPath)) return { ok: false, reason: "review_log_path_unsafe", rounds: [], earliestTsMs: null };
  let st: fs.Stats;
  try { st = fs.lstatSync(reviewLogPath); } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, reason: code === "ENOENT" ? "review_log_missing" : "review_log_unreadable", rounds: [], earliestTsMs: null };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_REVIEW_LOG_BYTES) return { ok: false, reason: "review_log_symlink_or_oversize", rounds: [], earliestTsMs: null };
  let raw = "";
  try { raw = fs.readFileSync(reviewLogPath, "utf8"); } catch { return { ok: false, reason: "review_log_unreadable", rounds: [], earliestTsMs: null }; }

  let earliestTsMs: number | null = null;
  const indexedShipRounds: Array<{ idx: number; round: ScannedReviewRound }> = [];
  const legacyCandidates: Array<{ idx: number; round: ScannedReviewRound; tsMs: number | null }> = [];
  const shipReviewKeys = new Set<string>();
  const voiceRows: ReconcileVoiceLike[] = [];
  const unavailableVoices: ReconcileVoiceLike[] = [];
  const lines = raw.split("\n");
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!;
    if (!line.trim()) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return { ok: false, reason: "review_log_malformed_json", rounds: [], earliestTsMs }; }
    if (!isPlainObj(parsed)) return { ok: false, reason: "review_log_row_not_object", rounds: [], earliestTsMs };
    if (parsed.event === "start" || !isAuthoritativeForChannel(parsed, opts?.env)) continue;
    const skill = typeof parsed.skill === "string" ? parsed.skill.trim() : "";
    const rawStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
    const isShipVia = parsed.via === "ship";
    const isLegacyNullVia = !isShipVia && skill === "review" && parsed.completed !== false
      && (parsed.via === null || (parsed.via === undefined && (!isPlainObj(parsed.review_binding) || typeof parsed.findings === "number")))
      && (parsed.completed === true || (typeof parsed.findings === "number" && Number.isInteger(parsed.findings) && parsed.findings >= 0) || ["clean", "passed", "issues_found"].includes(rawStatus));
    if (!isShipVia && !isLegacyNullVia) continue;
    if (skill !== "review" && !VOICE_SKILLS.has(skill)) continue;

    const binding = isPlainObj(parsed.review_binding) ? parsed.review_binding : null;
    const rowBranchId = typeof binding?.branch_id === "string" ? binding.branch_id.trim().toLowerCase() : (typeof parsed.logged_branch_id === "string" ? parsed.logged_branch_id.trim().toLowerCase() : "");
    if (rowBranchId && (opts?.allowedBranchIds ? !opts.allowedBranchIds.has(rowBranchId) : (opts?.expectedBranchId && rowBranchId !== opts.expectedBranchId))) continue;

    const ts = typeof parsed.timestamp === "string" ? parsed.timestamp.trim() : "";
    const tsMs = parseIsoUtcMsStrict(ts);
    const rawLegacyCommit = isLegacyNullVia && typeof parsed.commit === "string" ? parsed.commit.trim() : "";
    const head = typeof parsed.commit_full === "string" && SHA40_RE.test(parsed.commit_full.trim())
      ? parsed.commit_full.trim().toLowerCase()
      : (rawLegacyCommit ? (SHA40_RE.test(rawLegacyCommit) ? rawLegacyCommit.toLowerCase() : (gitResolveCommit(cwd, rawLegacyCommit, opts?.env ?? process.env) ?? "")) : "");
    const tree = typeof parsed.tree === "string" && SHA40_RE.test(parsed.tree.trim())
      ? parsed.tree.trim().toLowerCase()
      : (isLegacyNullVia && head ? (gitTreeOf(cwd, head, opts?.env ?? process.env) ?? "") : "");
    const bindingState = typeof binding?.state === "string" ? binding.state.trim().toLowerCase() : null;
    const startWtree = typeof binding?.start_wtree === "string" ? binding.start_wtree.trim().toLowerCase() : null;
    const endWtree = typeof binding?.end_wtree === "string" ? binding.end_wtree.trim().toLowerCase() : null;
    if (isLegacyNullVia && (opts?.fixCommits || opts?.fixTrees)) {
      const matchesFix = Boolean(opts.fixCommits?.has(head) || (tree && opts.fixTrees?.has(tree)) || (startWtree && opts.fixTrees?.has(startWtree)));
      if (!matchesFix) continue;
    }
    if (isShipVia && tsMs !== null && (earliestTsMs === null || tsMs < earliestTsMs)) earliestTsMs = tsMs;
    const passNum = typeof parsed.pass === "number" && Number.isInteger(parsed.pass) && parsed.pass > 0 ? parsed.pass : null;
    const vSource = typeof parsed.source === "string" && parsed.source.trim() ? parsed.source.trim().toLowerCase() : null;
    const vPhase = typeof parsed.phase === "string" && parsed.phase.trim() ? parsed.phase.trim().toLowerCase() : null;
    const vOutProv = typeof parsed.outside_provider === "string" && parsed.outside_provider.trim() ? parsed.outside_provider.trim().toLowerCase() : null;
    const vOutSt = typeof parsed.outside_status === "string" && parsed.outside_status.trim() ? parsed.outside_status.trim().toLowerCase() : null;
    const vComp = typeof parsed.completed === "boolean" ? parsed.completed : null;
    if (skill !== "review") {
      const isNonNativeOut = vSource !== "in-host" && vSource !== "claude" && (skill === "codex-review" || Boolean(vOutProv) || Boolean(vSource) || Boolean(vOutSt));
      const outFailedStatus = isNonNativeOut && vOutSt !== null && vOutSt !== "completed" && vOutSt !== "disabled" && vOutSt !== "skipped";
      if (rawStatus === "unavailable" || outFailedStatus) {
        if (!isValidSkippedVoiceRow(parsed)) return { ok: false, reason: "tainted_unavailable_voice_row", rounds: [], earliestTsMs };
        unavailableVoices.push({ skill, idx: lineIdx, pass: passNum, head, tree, bindingState, startWtree, endWtree, source: vSource, phase: vPhase, outsideProvider: vOutProv, outsideStatus: vOutSt, completed: vComp });
        continue;
      }
      if (rawStatus === "skipped") {
        if (!isValidSkippedVoiceRow(parsed)) return { ok: false, reason: "tainted_skipped_voice_row", rounds: [], earliestTsMs };
        continue;
      }
      if (vComp === false || bindingState === "uncaptured") return { ok: false, reason: "incomplete_authoritative_voice_row", rounds: [], earliestTsMs };
    }
    const resolved = resolveAuthoritativeRowFindings(parsed, stateRoot, cwd);
    if (!resolved.ok) return { ok: false, reason: resolved.reason, rounds: [], earliestTsMs };

    if (skill === "review") {
      const isScoped = parsed.scope === "scoped" || parsed.scope === "fix-range" || (typeof parsed.fix_base === "string" && parsed.fix_base.trim().length > 0);
      const rangeBase = typeof parsed.range_base === "string" && parsed.range_base.trim() ? parsed.range_base.trim() : null;
      if (rangeBase && !HEX_SHA_RE.test(rangeBase)) return { ok: false, reason: "invalid_range_base", rounds: [], earliestTsMs };
      const reviewScope = typeof parsed.review_scope === "string" && parsed.review_scope.trim() ? parsed.review_scope.trim().toLowerCase() : null;
      const k1 = `${head}:${tree}`;
      const explicitRo = typeof parsed.read_only === "boolean" ? parsed.read_only : null;
      const isChangedFix = bindingState === "changed" && Boolean(startWtree && startWtree !== tree && opts?.fixTrees?.has(startWtree));
      const keyHasFix = isChangedFix || Boolean(opts?.fixKeys?.has(k1));
      const keyHasRo = Boolean(opts?.readOnlyKeys?.has(k1) || (bindingState === "changed" && startWtree && opts?.readOnlyKeys?.has(`${head}:${startWtree}`)));
      const readOnly = explicitRo !== null ? explicitRo : (bindingState === "changed" ? false : (keyHasRo && !keyHasFix));
      const legacyPreUpgrade = Boolean(isLegacyNullVia || typeof parsed.findings === "number");
      const completedVoices = new Set<string>(["step9", ...(Array.isArray(parsed.review_roles_completed) ? parsed.review_roles_completed.map(normalizeVoiceClass) : [])]);
      const entry: ScannedReviewRound = { pass: passNum ?? 0, head, tree, timestamp: ts, completed: parsed.completed === true || (isLegacyNullVia && parsed.completed !== false), bindingState, startWtree, endWtree, scopeDriftDetected: parsed.scope_drift_detected === true, riskEscalationDetected: parsed.risk_escalation_detected === true, isScoped, rangeBase, reviewScope, readOnly, legacyPreUpgrade, completedVoices, status: String(parsed.status), findings: pinStep9FindingsVoiceClass(resolved.findings) };
      if (isShipVia) {
        shipReviewKeys.add(k1);
        indexedShipRounds.push({ idx: lineIdx, round: entry });
      } else {
        legacyCandidates.push({ idx: lineIdx, round: entry, tsMs });
      }
    } else {
      voiceRows.push({ skill, idx: lineIdx, pass: passNum, head, tree, bindingState, startWtree, endWtree, source: vSource, phase: vPhase, outsideProvider: vOutProv, outsideStatus: vOutSt, completed: vComp, scopeDriftDetected: parsed.scope_drift_detected === true, riskEscalationDetected: parsed.risk_escalation_detected === true, findings: resolved.findings });
    }
  }
  for (const cand of legacyCandidates) {
    if (shipReviewKeys.has(`${cand.round.head}:${cand.round.tree}`)) continue;
    indexedShipRounds.push({ idx: cand.idx, round: cand.round });
    if (cand.tsMs !== null && (earliestTsMs === null || cand.tsMs < earliestTsMs)) earliestTsMs = cand.tsMs;
  }
  indexedShipRounds.sort((a, b) => a.idx - b.idx);
  const shipRounds = indexedShipRounds.map((x, idx) => (x.round.pass > 0 ? x.round : { ...x.round, pass: idx + 1 }));
  markTrailingReadOnlyOverlaps(shipRounds, opts);
  if (opts?.voiceSink) {
    const off = opts.voiceSink.offset; opts.voiceSink.offset += lines.length + 1;
    for (const v of voiceRows) opts.voiceSink.voices.push({ ...v, idx: off + v.idx });
    for (const u of unavailableVoices) opts.voiceSink.unavailable.push({ ...u, idx: off + u.idx });
    return { ok: true, rounds: shipRounds, earliestTsMs };
  }
  const reconciled = reconcileScannedVoiceRows(shipRounds, voiceRows, unavailableVoices);
  if (!reconciled.ok) return { ok: false, reason: reconciled.reason, rounds: [], earliestTsMs };
  return { ok: true, rounds: shipRounds, earliestTsMs };
}

const SEV_ORDER: Record<Severity, number> = { advisory: 0, low: 1, medium: 2, high: 3, critical: 4 };
interface PrevOpenMeta {
  severity: Severity; ref: string; titleNorm: string; pathNorm: string; pathExact: string; categoryNorm: string;
  rawRcId: string; aliases: string[]; defectFingerprint?: string; catastrophic?: boolean; gate?: boolean; gateTag?: boolean; reopened?: boolean;
  replaces?: string; parent?: string; splitFrom?: string; renamedFrom?: string;
}

function mapLogFindingsForRound(
  scanned: ScannedReviewRound,
  roundNumber: number,
  prevOpenIds: Map<string, PrevOpenMeta>,
  treeChangedFromPrev: boolean,
  evalHead: string,
  allowedImplicitFiles: Set<string> | null,
  outsideDiff?: (p: string) => boolean,
): { ok: true; findings: Finding[]; openMap: Map<string, PrevOpenMeta> } | { ok: false; reason: string } {
  const mapped: Finding[] = [];
  const seenIds = new Set<string>();
  const nextOpen = new Map<string, PrevOpenMeta>();
  const directIds = new Set<string>(scanned.findings.map((r) => canonicalRootCauseKey(r)));

  for (let idx = 0; idx < scanned.findings.length; idx += 1) {
    const raw = scanned.findings[idx]!;
    let { isBlocking, severity: sev } = resolveFindingBlockingAndSeverity(raw);
    const rawRcId = typeof raw.root_cause_id === "string" && raw.root_cause_id.trim() ? raw.root_cause_id.trim() : null;
    const fp = typeof raw.defect_fingerprint === "string" && raw.defect_fingerprint.trim() ? raw.defect_fingerprint.trim() : undefined;
    const rep = typeof raw.replaces_root_cause_id === "string" && raw.replaces_root_cause_id.trim() ? raw.replaces_root_cause_id.trim() : undefined;
    const par = typeof raw.parent_root_cause_id === "string" && raw.parent_root_cause_id.trim() ? raw.parent_root_cause_id.trim() : undefined;
    const sp = typeof raw.split_from === "string" && raw.split_from.trim() ? raw.split_from.trim() : undefined;
    const rn = typeof raw.renamed_from === "string" && raw.renamed_from.trim() ? raw.renamed_from.trim() : undefined;
    const prevRcField = typeof raw.previous_root_cause_id === "string" && raw.previous_root_cause_id.trim() ? raw.previous_root_cause_id.trim() : undefined;
    let rootCauseId = canonicalRootCauseKey(raw);
    if (isBlocking && (!rootCauseId || rootCauseId === "?::")) return { ok: false, reason: "unlocated_blocking_finding" };
    if (!rootCauseId) rootCauseId = `advisory-${roundNumber}-${idx + 1}`;
    const titleNorm = normText(raw.summary) || normText(raw.title);
    const fpPath = fingerprintPath(raw.fingerprint);
    const rawFile = (typeof raw.path === "string" && raw.path.trim()) || (typeof raw.file === "string" && raw.file.trim()) || (fpPath && fpPath !== "?" ? fpPath.trim() : "");
    const pathExact = rawFile ? rawFile.replace(/^\.\//, "") : "";
    const pathNorm = normText(pathExact);
    const categoryNorm = normText(raw.category);
    const effectiveRenamedFrom = rn ?? prevRcField;
    let allAliases = [...new Set([rawRcId, rootCauseId, fp ? `fp:${fp.toLowerCase()}` : null, rep, par, sp, rn, prevRcField].filter((v): v is string => Boolean(v)))];
    const allMatched: Array<{ key: string; meta: PrevOpenMeta }> = [], matchedKeys = new Set<string>();
    for (const a of allAliases) {
      const direct = prevOpenIds.get(a);
      if (direct && !matchedKeys.has(a)) { matchedKeys.add(a); allMatched.push({ key: a, meta: direct }); }
      for (const [k, m] of prevOpenIds.entries()) if (!matchedKeys.has(k) && m.aliases.includes(a)) { matchedKeys.add(k); allMatched.push({ key: k, meta: m }); }
    }
    let matchedPrevByTitle = false;
    if (allMatched.length === 0 && prevOpenIds.size > 0) {
      for (const [prevId, meta] of prevOpenIds.entries()) {
        if (directIds.has(prevId)) continue;
        const pathsCompat = pathExact && meta.pathExact ? pathExact === meta.pathExact : (!pathNorm || pathNorm === "?" || !meta.pathNorm || meta.pathNorm === "?" || pathNorm === meta.pathNorm);
        if (titleNorm.length >= 8 && meta.titleNorm === titleNorm && pathsCompat) { rootCauseId = prevId; allMatched.push({ key: prevId, meta }); matchedPrevByTitle = true; break; }
      }
    }
    for (const { key, meta } of allMatched) allAliases = [...new Set([...allAliases, key, ...meta.aliases])];
    const anyCat = allMatched.some(({ meta }) => Boolean(meta.catastrophic)), anyGate = allMatched.some(({ meta }) => Boolean(meta.gate)), anyGateTag = allMatched.some(({ meta }) => Boolean(meta.gateTag)), anyReopened = allMatched.some(({ meta }) => Boolean(meta.reopened));
    const maxPrevSev = allMatched.reduce<Severity | null>((acc, { meta }) => (!acc || SEV_ORDER[meta.severity] > SEV_ORDER[acc] ? meta.severity : acc), null);
    if (sev === null) { if (isBlocking || classifyFindingOpenState(raw, outsideDiff).isOpen || allMatched.length > 0) return { ok: false, reason: "unknown_blocking_severity" }; continue; }
    const fallbackRef = pathExact ? `${pathExact}:${raw.line ?? ""}` : rootCauseId;
    const rawSt = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "", rawAct = typeof raw.action === "string" ? raw.action.trim().toLowerCase() : "";
    if (!isBlocking) {
      if (allMatched.length === 0) {
        mapped.push({ finding_id: `r${roundNumber}-${rootCauseId}-${idx + 1}`, root_cause_id: rawRcId ?? rootCauseId, classification: "cosmetic_advisory", severity: "advisory", status: isOpenFinding(raw as Record<string, unknown>) ? "open" : "verified_closed", is_regression: false, evidence: null });
        continue;
      }
      if (treeChangedFromPrev && allMatched.length === 1 && raw.blocking === false && rawAct === "noted" && isAuthorizedNonBlockingNote(raw) && !anyCat && !anyGate && !anyReopened) {
        for (const a of allAliases) seenIds.add(a);
        mapped.push({ finding_id: `r${roundNumber}-${rootCauseId}-${idx + 1}`, root_cause_id: matchedPrevByTitle ? rootCauseId : (rawRcId ?? rootCauseId), ...(fp ? { defect_fingerprint: fp } : {}), ...(rep ? { replaces_root_cause_id: rep } : {}), ...(par ? { parent_root_cause_id: par } : {}), ...(sp ? { split_from: sp } : {}), ...(effectiveRenamedFrom ? { renamed_from: effectiveRenamedFrom } : {}), classification: "substantive_blocker", severity: maxPrevSev!, status: "verified_closed", is_regression: false, evidence: { revision_sha: evalHead, reproducer_type: "trace_or_diff_proof", reproducer_ref: fallbackRef, verification_receipt: `review-log:pass-${roundNumber}:authorized-nonblocking-note` } });
        continue;
      }
      isBlocking = true;
      sev = sev !== "advisory" && SEV_ORDER[sev] > SEV_ORDER[maxPrevSev!] ? sev : maxPrevSev!;
    }
    const { isOpen: rawIsOpen, isClosed: rawIsClosed, isReopened, isReg } = classifyFindingOpenState(raw, outsideDiff);
    const matchesPriorOpen = allMatched.length > 0, verifiedInteractiveGate = isVerifiedInteractiveGateAcceptance(raw);
    if (rawIsClosed && roundNumber > 1 && !treeChangedFromPrev && matchesPriorOpen && !verifiedInteractiveGate) return { ok: false, reason: "same_tree_closure_unverified" };
    const explicitVerifiedClose = rawSt === "verified_closed" || rawAct === "closed";
    const gateClosedOk = !anyGateTag || verifiedInteractiveGate || (rawAct === "restored" && typeof raw.gate === "string" && raw.gate.trim().length > 0 && raw.actor === "interactive");
    const canVerifyClose = gateClosedOk && ((rawIsClosed && (rawAct === "restored" || rawAct === "deferred" || verifiedInteractiveGate))
      || (explicitVerifiedClose ? (roundNumber === 1 || (treeChangedFromPrev && matchesPriorOpen)) : (roundNumber > 1 && treeChangedFromPrev && matchesPriorOpen && scanned.bindingState !== "changed")));
    const isOpen = rawIsOpen || !rawIsClosed || !canVerifyClose;
    const evRes = mapFindingEvidence(raw.evidence, evalHead, roundNumber, fallbackRef);
    if (!evRes.ok) return evRes;
    for (const a of allAliases) seenIds.add(a);
    const emittedRcId = matchedPrevByTitle ? rootCauseId : (rawRcId ?? rootCauseId);
    if (isOpen) {
      const prev = nextOpen.get(rootCauseId);
      const maxSev = prev && SEV_ORDER[prev.severity] > SEV_ORDER[sev] ? prev.severity : sev;
      const mergedAliases = [...new Set([...(prev?.aliases ?? []), ...allAliases])];
      nextOpen.set(rootCauseId, {
        severity: maxSev, ref: prev?.ref ?? fallbackRef, titleNorm: titleNorm || prev?.titleNorm || "",
        pathNorm: pathNorm || prev?.pathNorm || "", pathExact: pathExact || prev?.pathExact || "", categoryNorm: categoryNorm || prev?.categoryNorm || "",
        rawRcId: prev?.rawRcId ?? emittedRcId, aliases: mergedAliases, defectFingerprint: prev?.defectFingerprint ?? fp,
        catastrophic: Boolean(prev?.catastrophic) || anyCat || isCatastrophicOrOneWayFinding(raw),
        gate: Boolean(prev?.gate) || anyGate || isGateFinding(raw), gateTag: Boolean(prev?.gateTag) || anyGateTag || hasGateTag(raw),
        reopened: Boolean(prev?.reopened) || anyReopened || isReopenedFinding(raw),
        replaces: prev?.replaces ?? rep, parent: prev?.parent ?? par, splitFrom: prev?.splitFrom ?? sp, renamedFrom: prev?.renamedFrom ?? effectiveRenamedFrom,
      });
    }
    const fid = typeof raw.finding_id === "string" && raw.finding_id.trim() ? raw.finding_id.trim() : `r${roundNumber}-${rootCauseId}-${idx + 1}`;
    const vc = inferRawFindingVoiceClass(raw);
    mapped.push({
      finding_id: fid,
      root_cause_id: emittedRcId,
      ...(fp ? { defect_fingerprint: fp } : {}),
      ...(rep ? { replaces_root_cause_id: rep } : {}),
      ...(par ? { parent_root_cause_id: par } : {}),
      ...(sp ? { split_from: sp } : {}),
      ...(effectiveRenamedFrom ? { renamed_from: effectiveRenamedFrom } : {}),
      ...(vc !== "step9" ? { voice_class: vc } : {}),
      classification: "substantive_blocker",
      severity: sev,
      status: isReopened ? "reopened" : isReg ? "new_regression" : isOpen ? "open" : "verified_closed",
      is_regression: isReg,
      evidence: evRes.evidence,
    });
  }

  // Implicit closure of prior open blockers ONLY when this verified round reviewed a new committed tree (and within changed files for range_base / diff-plus-blocking passes)
  if (roundNumber > 1 && treeChangedFromPrev && !scanned.isScoped) {
    for (const [rcId, prevInfo] of prevOpenIds.entries()) {
      if (seenIds.has(rcId) || prevInfo.aliases.some((a) => seenIds.has(a))) continue;
      if (allowedImplicitFiles !== null) {
        const exact = prevInfo.pathExact;
        if (exact === "legacy-preupgrade") { if (Boolean(scanned.rangeBase) || scanned.reviewScope === "diff-plus-blocking" || allowedImplicitFiles.size === 0) continue; }
        else if (!exact || exact === "?" || !allowedImplicitFiles.has(exact)) continue;
      }
      mapped.push({
        finding_id: `r${roundNumber}-closed-${rcId}`, root_cause_id: prevInfo.rawRcId,
        ...(prevInfo.defectFingerprint ? { defect_fingerprint: prevInfo.defectFingerprint } : {}),
        ...(prevInfo.replaces ? { replaces_root_cause_id: prevInfo.replaces } : {}),
        ...(prevInfo.parent ? { parent_root_cause_id: prevInfo.parent } : {}),
        ...(prevInfo.splitFrom ? { split_from: prevInfo.splitFrom } : {}),
        ...(prevInfo.renamedFrom ? { renamed_from: prevInfo.renamedFrom } : {}),
        classification: "substantive_blocker", severity: prevInfo.severity, status: "verified_closed", is_regression: false,
        evidence: { revision_sha: evalHead, reproducer_type: "trace_or_diff_proof", reproducer_ref: prevInfo.ref, verification_receipt: `review-log:pass-${roundNumber}:verified-full-clean-delta` },
      });
    }
  }

  return { ok: true, findings: mapped, openMap: nextOpen };
}

export function collectMergedPredecessorAttempts(
  states: ReadonlyArray<Record<string, unknown> | null | undefined>,
  defaultStoppedAtIso: string,
  requireRoundsUsed = true,
): { ok: true; preds: PredecessorAttempt[] } | { ok: false; reason: string } {
  const byKey = new Map<string, PredecessorAttempt>();
  for (let stateIdx = 0; stateIdx < states.length; stateIdx++) {
    const st = states[stateIdx], rawLin = st && isPlainObj(st.lineage) ? st.lineage : null;
    const rawPreds = Array.isArray(rawLin?.predecessor_attempts) ? rawLin!.predecessor_attempts : [];
    const stateOcc = new Map<string, number>();
    for (let idx = 0; idx < rawPreds.length; idx++) {
      const item = rawPreds[idx];
      if (!isPlainObj(item)) return { ok: false, reason: "invalid_predecessor_attempt" };
      const rawR = typeof item.rounds_used === "number" ? item.rounds_used : typeof item.rounds_completed === "number" ? item.rounds_completed : (requireRoundsUsed ? NaN : 0);
      const elapsedSec = typeof item.elapsed_wall_seconds === "number" ? item.elapsed_wall_seconds : typeof item.wall_time_seconds === "number" ? item.wall_time_seconds : 0;
      const revUsd = typeof item.review_cost_usd === "number" ? item.review_cost_usd : typeof item.cumulative_cost_usd === "number" ? item.cumulative_cost_usd : 0;
      const implUsd = typeof item.implementation_cost_usd === "number" ? item.implementation_cost_usd : 0;
      if (!Number.isInteger(rawR) || rawR < 0 || !Number.isFinite(elapsedSec) || elapsedSec < 0 || !Number.isFinite(revUsd) || revUsd < 0 || !Number.isFinite(implUsd) || implUsd < 0) return { ok: false, reason: "invalid_predecessor_metrics" };
      const explicitRef = typeof item.pr_ref === "string" && item.pr_ref.trim() ? item.pr_ref.trim() : typeof item.attempt_id === "string" && item.attempt_id.trim() ? item.attempt_id.trim() : null;
      const prRef = explicitRef ?? `pred-${byKey.size + 1}`;
      const preserved = Array.isArray(item.preserved_reproducers) ? item.preserved_reproducers.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
      const predHead = typeof item.head_sha === "string" && item.head_sha.trim() ? item.head_sha.trim().toLowerCase() : typeof item.terminal_head_sha === "string" && item.terminal_head_sha.trim() ? item.terminal_head_sha.trim().toLowerCase() : "0".repeat(40);
      const rawDisp = typeof item.disposition === "string" ? item.disposition.trim() : "implementation_rejected";
      const disposition: StopDisposition = rawDisp === "temporarily_blocked" || rawDisp === "objective_invalidated" ? rawDisp : "implementation_rejected";
      const stoppedAt = typeof item.stopped_at_utc === "string" && parseIsoUtcMsStrict(item.stopped_at_utc) !== null ? item.stopped_at_utc.trim() : defaultStoppedAtIso;
      const closedIds = Array.isArray(item.closed_root_cause_ids) ? item.closed_root_cause_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : undefined;
      const openAtStop = Array.isArray(item.open_root_cause_ids_at_stop) ? item.open_root_cause_ids_at_stop.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : undefined;
      const baseKey = explicitRef ? `${explicitRef}:${predHead}` : null;
      const occ = baseKey ? (stateOcc.get(baseKey) ?? 0) + 1 : 0;
      if (baseKey) stateOcc.set(baseKey, occ);
      const key = baseKey ? `${baseKey}#${occ}` : `anon:${stateIdx}:${idx}`, prev = byKey.get(key);
      if (prev) {
        prev.rounds_used = Math.max(prev.rounds_used, rawR); prev.elapsed_wall_seconds = Math.max(prev.elapsed_wall_seconds, elapsedSec);
        prev.review_cost_usd = Math.max(prev.review_cost_usd, revUsd); prev.implementation_cost_usd = Math.max(prev.implementation_cost_usd, implUsd);
        prev.preserved_reproducers = [...new Set([...prev.preserved_reproducers, ...preserved])];
        if (closedIds?.length) prev.closed_root_cause_ids = [...new Set([...(prev.closed_root_cause_ids ?? []), ...closedIds])];
        if (openAtStop?.length) prev.open_root_cause_ids_at_stop = [...new Set([...(prev.open_root_cause_ids_at_stop ?? []), ...openAtStop])];
      } else byKey.set(key, { pr_ref: prRef, head_sha: predHead, rounds_used: rawR, elapsed_wall_seconds: elapsedSec, review_cost_usd: revUsd, implementation_cost_usd: implUsd, disposition, preserved_reproducers: preserved, ...(closedIds ? { closed_root_cause_ids: closedIds } : {}), ...(openAtStop ? { open_root_cause_ids_at_stop: openAtStop } : {}), stopped_at_utc: stoppedAt });
    }
  }
  return { ok: true, preds: [...byKey.values()] };
}

function mergeMonotonicLineage(
  env: Env, summary: ShadowBranchSummary, ledger: ShadowBranchLedger, persistedState: Record<string, unknown> | null,
  earliestMs: number, nowMs: number, priorStopLocked: boolean, prNumber?: number | null,
  predOverrides?: { maxHours: number | null; startedMs: number | null; predStates?: Record<string, unknown>[] },
): { ok: true; lineage: ObjectiveLineage } | { ok: false; reason: string } {
  const persistedVal = persistedState ? validatePersistedConvergenceState(persistedState, nowMs) : null;
  if (persistedVal && !persistedVal.ok) return { ok: false, reason: persistedVal.reason };
  const pData = persistedVal ? persistedVal.data : null;
  const rawLin = persistedState && isPlainObj(persistedState.lineage) ? persistedState.lineage : null;
  const predLins = (predOverrides?.predStates ?? []).map((s) => (isPlainObj(s.lineage) ? s.lineage : null)).filter((x): x is Record<string, unknown> => x !== null);
  const predsRes = collectMergedPredecessorAttempts([...(predOverrides?.predStates ?? []), persistedState], new Date(Math.min(earliestMs, nowMs)).toISOString(), true);
  if (!predsRes.ok) return predsRes;
  const preds = predsRes.preds;
  const inhOut: string[] = [];
  for (const lin of [...predLins, ...(rawLin ? [rawLin] : [])]) {
    if (!Array.isArray(lin.inherited_reproducers)) continue;
    for (const item of lin.inherited_reproducers) {
      if (typeof item === "string" && item.trim()) inhOut.push(item.trim());
      else if (isPlainObj(item) && typeof item.id === "string" && item.id.trim()) {
        if (item.present === false || item.passing === false) { if (item.required === true) return { ok: false, reason: "missing_inherited_reproducers" }; continue; }
        inhOut.push(item.id.trim());
      }
    }
  }
  const inheritedReproducers = [...new Set(inhOut)];

  const rawStartMs = pData?.startedMs !== null && pData?.startedMs !== undefined ? (predOverrides?.startedMs !== null && predOverrides?.startedMs !== undefined ? Math.min(pData.startedMs, predOverrides.startedMs) : pData.startedMs) : (predOverrides?.startedMs ?? null);
  const startMs = rawStartMs !== null ? Math.min(earliestMs, rawStartMs) : earliestMs;
  const effMaxHours = pData?.maxHours !== null && pData?.maxHours !== undefined ? (predOverrides?.maxHours !== null && predOverrides?.maxHours !== undefined ? Math.min(pData.maxHours, predOverrides.maxHours) : pData.maxHours) : (predOverrides?.maxHours ?? null);
  const elapsedPolicy = resolveExplicitElapsedCap(env, effMaxHours);
  if (!elapsedPolicy.ok) return { ok: false, reason: elapsedPolicy.reason };
  const authRecs = summary.records.filter((r) => isAuthoritativeForChannel(r, env));
  const carriedIdSet = new Set(summary.carried_record_ids ?? []);
  const activeRoundsSec = computeActiveReviewSeconds(authRecs, nowMs);
  const localActiveSec = carriedIdSet.size > 0 ? computeActiveReviewSeconds(authRecs.filter((r) => !carriedIdSet.has(r.id)), nowMs) : activeRoundsSec;
  const liveElapsedSec = elapsedPolicy.enforceRawWallClock ? Math.max(0, Math.round((nowMs - startMs) / 1000)) : activeRoundsSec;
  const branchWallSec = elapsedPolicy.enforceRawWallClock ? Math.max(0, Math.round((nowMs - earliestMs) / 1000)) : activeRoundsSec;
  const rawElapsedSec = pData?.curWall ?? 0;
  const parseErrors: string[] = [];
  const listEnvVals = [parseEnvUsdStrict(env, "GSTACK_OBJECTIVE_LIST_COST_USD", parseErrors), parseEnvUsdStrict(env, "GSTACK_OBJECTIVE_COST_USD", parseErrors)].filter((v): v is number => v !== null);
  const chargedEnv = parseEnvUsdStrict(env, "GSTACK_OBJECTIVE_CHARGED_COST_USD", parseErrors);
  if (parseErrors.length > 0) return { ok: false, reason: "invalid_cost_env" };
  const cRev = summary.carried_costs?.review_cost_usd ?? 0, cImpl = summary.carried_costs?.implementation_cost_usd ?? 0, carriedWallSec = summary.carried_costs?.elapsed_wall_seconds ?? 0;
  const rawRevUsd = Math.max(pData?.curRev ?? 0, pData?.roundsRevUsd ?? 0) + cRev, rawImplUsd = Math.max(pData?.curImpl ?? 0, pData?.roundsImplUsd ?? 0) + cImpl;
  const predCost = preds.reduce((a, p) => a + p.review_cost_usd + p.implementation_cost_usd, 0), predWall = preds.reduce((a, p) => a + p.elapsed_wall_seconds, 0);
  const residualWallSec = Math.max(0, liveElapsedSec - predWall), listEnvMax = listEnvVals.length > 0 ? Math.max(...listEnvVals) : 0;
  const envTotal = chargedEnv !== null ? Math.max(listEnvMax, chargedEnv) : listEnvMax, baseCost = predCost + rawRevUsd + rawImplUsd, shortfall = Math.max(0, envTotal - baseCost);
  const allLins = [...(rawLin ? [rawLin] : []), ...predLins];
  const firstStr = (k: string) => { for (const l of allLins) if (typeof l[k] === "string" && (l[k] as string).trim()) return (l[k] as string).trim(); return null; };
  const listOnlyUsd = Math.max(listEnvMax, baseCost, ...allLins.map((l) => typeof l.objective_list_cost_usd === "number" && Number.isFinite(l.objective_list_cost_usd) && l.objective_list_cost_usd >= 0 ? l.objective_list_cost_usd : 0));
  const claimedCost = typeof rawLin?.claimed_cumulative_cost_usd === "number" && Number.isFinite(rawLin.claimed_cumulative_cost_usd) ? rawLin.claimed_cumulative_cost_usd : undefined;
  const claimedWall = typeof rawLin?.claimed_cumulative_elapsed_wall_seconds === "number" && Number.isFinite(rawLin.claimed_cumulative_elapsed_wall_seconds) ? rawLin.claimed_cumulative_elapsed_wall_seconds : undefined;
  const lineage: ObjectiveLineage = {
    objective_id: firstStr("objective_id") ?? `${summary.slug}:${summary.branch}`,
    owner_captain: firstStr("owner_captain") ?? "captain",
    current_pr_ref: prNumber != null ? `pr#${prNumber}` : typeof rawLin?.current_pr_ref === "string" && rawLin.current_pr_ref.trim() ? rawLin.current_pr_ref.trim() : `branch:${summary.branch}`,
    supersedes_ref: typeof rawLin?.supersedes_ref === "string" && rawLin.supersedes_ref.trim() ? rawLin.supersedes_ref.trim() : null,
    objective_started_at_utc: new Date(startMs).toISOString(),
    current_pr_elapsed_wall_seconds: Math.max(residualWallSec, branchWallSec, Math.max(rawElapsedSec, localActiveSec) + carriedWallSec),
    current_pr_review_cost_usd: rawRevUsd + shortfall, current_pr_implementation_cost_usd: rawImplUsd, objective_list_cost_usd: listOnlyUsd, predecessor_attempts: preds,
    material_redesign_declared: rawLin?.material_redesign_declared === true,
    material_redesign_rationale: typeof rawLin?.material_redesign_rationale === "string" ? rawLin.material_redesign_rationale : null,
    architectural_delta_summary: typeof rawLin?.architectural_delta_summary === "string" ? rawLin.architectural_delta_summary : null,
    inherited_reproducers: inheritedReproducers,
    prior_r171_stop_locked: priorStopLocked || allLins.some((l) => l.prior_r171_stop_locked === true) || ledger.external_prior_stop_locked === true,
    prior_stopped_attempt_exists: allLins.some((l) => l.prior_stopped_attempt_exists === true) || undefined,
    claimed_cumulative_rounds: typeof rawLin?.claimed_cumulative_rounds === "number" ? rawLin.claimed_cumulative_rounds : undefined,
    ...(claimedCost !== undefined ? { claimed_cumulative_cost_usd: claimedCost } : {}), ...(claimedWall !== undefined ? { claimed_cumulative_elapsed_wall_seconds: claimedWall } : {}),
  };
  return { ok: true, lineage };
}

function buildAuthoritativeSnapshots(
  cwd: string, env: Env, fixRecords: ShadowBranchRound[], scannedRounds: ScannedReviewRound[],
  initEarliestMs: number, nowMs: number, prRef: string, liveHead: string, base?: string,
): { ok: true; snapshots: RoundSnapshot[]; prevHead: string; prevTree: string; earliestMs: number } | { ok: false; reason: string } {
  const rowMatchesRec = (cand: ScannedReviewRound, rec: ShadowBranchRound): boolean => {
    const rH = rec.head.toLowerCase(); const rT = rec.tree.toLowerCase();
    if (cand.bindingState === "changed") {
      if (cand.startWtree === rT && cand.endWtree === cand.tree && SHA40_RE.test(cand.head) && gitIsAncestor(cwd, rH, cand.head, env)) return true;
      return cand.head === rH && cand.tree === rT && cand.startWtree === rT && cand.endWtree !== null && SHA40_RE.test(cand.endWtree);
    }
    return cand.head === rH && cand.tree === rT;
  };
  const fixScanned = scannedRounds.filter((r) => !r.readOnly);
  const matchedIdx = new Array<number>(fixRecords.length);
  let bound = fixScanned.length - 1;
  for (let i = fixRecords.length - 1; i >= 0; i -= 1) {
    let found = -1;
    for (let j = bound; j >= 0; j -= 1) {
      if (rowMatchesRec(fixScanned[j]!, fixRecords[i]!)) { found = j; break; }
    }
    if (found < 0) return { ok: false, reason: "missing_authoritative_review_log_row" };
    matchedIdx[i] = found;
    bound = found - 1;
  }
  const matchedRows = matchedIdx.map((idx) => ({ ...fixScanned[idx]!, findings: [...fixScanned[idx]!.findings], completedVoices: new Set(fixScanned[idx]!.completedVoices ?? ["step9"]) }));
  const consumed = new Set<number>(matchedIdx);
  for (let j = 0; j < fixScanned.length; j += 1) {
    if (consumed.has(j)) continue;
    const dup = fixScanned[j]!;
    let target = fixRecords.findIndex((r, i) => matchedIdx[i]! >= j && rowMatchesRec(dup, r));
    if (target < 0) for (let i = fixRecords.length - 1; i >= 0; i -= 1) if (rowMatchesRec(dup, fixRecords[i]!)) { target = i; break; }
    if (target < 0) return { ok: false, reason: "unaccounted_review_log_row" };
    consumed.add(j);
    const base = matchedRows[target]!;
    base.findings.push(...dup.findings);
    if (dup.completedVoices) for (const vc of dup.completedVoices) base.completedVoices.add(vc);
    if (dup.scopeDriftDetected) base.scopeDriftDetected = true;
    if (dup.riskEscalationDetected) base.riskEscalationDetected = true;
    if (dup.isScoped) base.isScoped = true;
    if (dup.rangeBase && !base.rangeBase) base.rangeBase = dup.rangeBase;
    if (dup.reviewScope === "diff-plus-blocking" || (dup.reviewScope === "frozen" && base.reviewScope !== "diff-plus-blocking")) base.reviewScope = dup.reviewScope;
  }
  const snapshots: RoundSnapshot[] = [];
  let prevOpen = new Map<string, PrevOpenMeta>();
  let prevHead = "";
  let prevTree = "";
  let lastRowHead = "";
  let prevEvalTsMs = -Infinity;
  let prevWasLegacyScalar = false;
  let earliestMs = initEarliestMs;
  for (let i = 0; i < matchedRows.length; i += 1) {
    const row = matchedRows[i]!;
    const rec = fixRecords[i]!;
    const recHead = rec.head.toLowerCase();
    const recTree = rec.tree.toLowerCase();
    const isStep94ChangedPass = row.bindingState === "changed";
    const isStep94CommitThenLog = isStep94ChangedPass && row.startWtree === recTree && row.startWtree !== row.tree;
    const rowHasLegacyScalar = row.findings.some((f) => f._legacy_scalar === true);
    if (i === matchedRows.length - 1 && (row.legacyPreUpgrade === true || rowHasLegacyScalar)) return { ok: false, reason: "legacy_scalar_latest_round_unverified" };
    if (prevWasLegacyScalar && rowHasLegacyScalar) return { ok: false, reason: "consecutive_legacy_scalar_rounds_unverified" };
    prevWasLegacyScalar = rowHasLegacyScalar;
    const isPriorLegacy = row.legacyPreUpgrade === true && i < matchedRows.length - 1;
    const missingBindingLegacy = isPriorLegacy && !row.bindingState;
    if (!row.completed || (!missingBindingLegacy && row.bindingState !== "verified" && row.bindingState !== "incomplete" && !isStep94ChangedPass)) return { ok: false, reason: "unverified_review_binding" };
    if ((rec.status === "stopped" && !isStep94ChangedPass && !(isPriorLegacy && row.status.toLowerCase() !== "stopped")) || (rec.unlocated_blocking === true && !(isPriorLegacy && rowHasLegacyScalar))) return { ok: false, reason: "incomplete_or_unlocated_round_record" };
    const evalHead = isStep94CommitThenLog ? recHead : row.head;
    const evalTree = isStep94CommitThenLog ? recTree : row.tree;
    if (!SHA40_RE.test(row.head) || !SHA40_RE.test(row.tree) || !SHA40_RE.test(evalHead) || !SHA40_RE.test(evalTree)) return { ok: false, reason: "invalid_round_commit_or_tree" };
    const wtreeOk = missingBindingLegacy
      ? true
      : isStep94CommitThenLog
        ? (row.startWtree === evalTree && row.endWtree === row.tree && gitIsAncestor(cwd, evalHead, row.head, env))
        : isStep94ChangedPass
          ? (row.startWtree === row.tree && row.endWtree !== null && SHA40_RE.test(row.endWtree))
          : (row.startWtree === row.tree && row.endWtree === row.tree);
    if (!wtreeOk) return { ok: false, reason: "review_binding_wtree_mismatch" };
    const rowGitTree = gitTreeOf(cwd, row.head, env);
    if (!rowGitTree || rowGitTree !== row.tree) return { ok: false, reason: "git_tree_mismatch" };
    if (isStep94CommitThenLog && gitTreeOf(cwd, evalHead, env) !== evalTree) return { ok: false, reason: "git_tree_mismatch" };
    if (i > 0 && !gitIsAncestor(cwd, prevHead, evalHead, env)) return { ok: false, reason: "non_monotonic_git_ancestry" };
    const roundNumber = i + 1;
    const treeChanged = i > 0 && evalTree !== prevTree && evalHead !== prevHead;
    const effectiveRow = rec.round_kind === "scoped" && !row.isScoped ? { ...row, isScoped: true } : row;
    const needsRangeFiles = roundNumber > 1 && treeChanged && !effectiveRow.isScoped && (Boolean(effectiveRow.rangeBase) || effectiveRow.reviewScope === "frozen" || effectiveRow.reviewScope === "diff-plus-blocking");
    let allowedImplicitFiles: Set<string> | null = null;
    if (needsRangeFiles) {
      const diffFiles = gitChangedFiles(cwd, effectiveRow.rangeBase ?? prevHead, evalHead, prevHead, env);
      if (diffFiles === null && effectiveRow.rangeBase) return { ok: false, reason: "invalid_range_base" };
      allowedImplicitFiles = diffFiles ?? new Set<string>();
    }
    const mapped = mapLogFindingsForRound(effectiveRow, roundNumber, prevOpen, treeChanged, evalHead, allowedImplicitFiles, makeLazyOutsideDiff(cwd, base, env));
    if (!mapped.ok) return { ok: false, reason: mapped.reason };
    const recStartMs = earliestRecordStartMs([rec], earliestMs);
    if (recStartMs < earliestMs) earliestMs = recStartMs;
    const evalTsMs = parseIsoUtcMsStrict(row.timestamp) ?? (Number.isFinite(Date.parse(rec.completed_at ?? "")) ? Date.parse(rec.completed_at!) : nowMs);
    if (evalTsMs > nowMs + FUTURE_CLOCK_SKEW_MS) return { ok: false, reason: "future_round_timestamp" };
    if (evalTsMs < prevEvalTsMs) return { ok: false, reason: "non_monotonic_round_timestamps" };
    prevEvalTsMs = evalTsMs;
    const roles = new Set<string>(row.completedVoices ?? ["step9"]);
    roles.add("step9");
    for (const rf of row.findings) roles.add(inferRawFindingVoiceClass(rf));
    snapshots.push({ round_number: roundNumber, pr_ref: prRef, evaluated_head_sha: evalHead, evaluated_tree_sha: evalTree, evaluated_at_utc: new Date(evalTsMs).toISOString(), review_roles_completed: [...roles].sort(), scope_drift_detected: row.scopeDriftDetected === true, risk_escalation_detected: row.riskEscalationDetected === true, findings: mapped.findings });
    prevOpen = mapped.openMap;
    prevHead = evalHead;
    prevTree = evalTree;
    lastRowHead = row.head;
  }
  if (!gitIsAncestor(cwd, prevHead, liveHead, env) || (lastRowHead && !gitIsAncestor(cwd, lastRowHead, liveHead, env))) return { ok: false, reason: "live_head_not_descendant_of_reviewed_head" };
  return { ok: true, snapshots, prevHead, prevTree, earliestMs };
}

export function deriveAuthoritativeConvergenceInput(
  cwd: string, env: Env,
  args: { summary: ShadowBranchSummary; ledger: ShadowBranchLedger; base?: string; persistedState: Record<string, unknown> | null; priorStopLocked: boolean; prNumber?: number | null; nowMs?: number },
): AuthoritativeDerivationResult {
  const nowMs = args.nowMs ?? Date.now();
  const { summary, ledger } = args;
  const rev = summary.revision;
  if (rev.dirty || rev.wtree !== rev.tree) return { ok: false, reason: "working_tree_dirty" };
  if (summary.unconsumed_starts.length > 0) return { ok: false, reason: "unconsumed_review_starts" };
  const fixRecords = summary.records.filter((r) => !r.read_only && isAuthoritativeForChannel(r, env));
  if (fixRecords.length !== summary.rounds || fixRecords.length < 2) return { ok: false, reason: "authoritative_round_count_mismatch" };
  const stateRoot = resolveStateRoot(env);
  const expectedBranchId = createHash("sha256").update(summary.branch).digest("hex");
  const readOnlyKeys = new Set<string>();
  const roWindowByKey = new Map<string, { startMs: number; completedMs?: number }>();
  for (const r of summary.records) {
    if (!r.read_only || !isAuthoritativeForChannel(r, env)) continue;
    const k = `${r.head.toLowerCase()}:${r.tree.toLowerCase()}`;
    readOnlyKeys.add(k);
    const sMs = Date.parse(r.started_at), cMs = r.completed_at ? Date.parse(r.completed_at) : NaN;
    if (Number.isFinite(sMs) && (!roWindowByKey.has(k) || sMs >= roWindowByKey.get(k)!.startMs)) roWindowByKey.set(k, { startMs: sMs, ...(Number.isFinite(cMs) ? { completedMs: cMs } : {}) });
  }
  const fixKeys = new Set(fixRecords.map((r) => `${r.head.toLowerCase()}:${r.tree.toLowerCase()}`));
  const fixCommits = new Set(fixRecords.map((r) => r.head.toLowerCase()));
  const fixTrees = new Set(fixRecords.map((r) => r.tree.toLowerCase()));
  const logExists = (p: string) => { try { fs.lstatSync(p); return true; } catch (e) { return (e as NodeJS.ErrnoException | undefined)?.code !== "ENOENT"; } };
  const logGroups = new Map<string, Set<string>>();
  for (const e of summary.carried_lineage_logs ?? []) {
    if (!logExists(e.review_log_path)) continue;
    (logGroups.get(e.review_log_path) ?? logGroups.set(e.review_log_path, new Set()).get(e.review_log_path)!).add(createHash("sha256").update(e.branch).digest("hex"));
  }
  if (logExists(summary.review_log) || logGroups.size === 0) (logGroups.get(summary.review_log) ?? logGroups.set(summary.review_log, new Set()).get(summary.review_log)!).add(expectedBranchId);
  const voiceSink = { voices: [] as ReconcileVoiceLike[], unavailable: [] as ReconcileVoiceLike[], offset: 0 };
  const scan: AuthoritativeLogScan = { ok: true, rounds: [], earliestTsMs: null };
  for (const [p, allowedBranchIds] of logGroups) {
    const s = scanAuthoritativeReviewLog(p, stateRoot, cwd, { allowedBranchIds, readOnlyKeys, fixKeys, fixCommits, fixTrees, roWindowByKey, env, voiceSink });
    if (!s.ok) return { ok: false, reason: s.reason };
    scan.rounds.push(...s.rounds); if (s.earliestTsMs !== null && (scan.earliestTsMs === null || s.earliestTsMs < scan.earliestTsMs)) scan.earliestTsMs = s.earliestTsMs;
  }
  if (logGroups.size > 1) scan.rounds.sort((a, b) => (parseIsoUtcMsStrict(a.timestamp) ?? 0) - (parseIsoUtcMsStrict(b.timestamp) ?? 0));
  const recon = reconcileScannedVoiceRows(scan.rounds, voiceSink.voices, voiceSink.unavailable);
  if (!recon.ok) return { ok: false, reason: recon.reason };
  for (let i = 0; i < fixRecords.length; i += 1) {
    const r = fixRecords[i]!;
    if (r.status === "clean" || r.status === "issues_found" || r.status === "stopped") continue;
    const legacyOk = i < fixRecords.length - 1 && scan.rounds.some((sr) => sr.legacyPreUpgrade === true && sr.completed && sr.head === r.head.toLowerCase() && sr.tree === r.tree.toLowerCase());
    if (!legacyOk) return { ok: false, reason: "incomplete_or_unlocated_round_record" };
  }
  const snapRes = buildAuthoritativeSnapshots(cwd, env, fixRecords, scan.rounds, scan.earliestTsMs ?? nowMs, nowMs, args.prNumber != null ? `pr#${args.prNumber}` : `branch:${summary.branch}`, rev.head, args.base);
  if (!snapRes.ok) return snapRes;
  const { snapshots, prevHead, prevTree, earliestMs } = snapRes;
  const persistedCheck = args.persistedState ? validatePersistedConvergenceState(args.persistedState, nowMs) : null;
  if (persistedCheck && !persistedCheck.ok) return { ok: false, reason: persistedCheck.reason };
  const pCfg = persistedCheck ? persistedCheck.data : null;
  let pilotEnabled = pCfg ? pCfg.pilotEnabled : true, capMode: "convergence" | "fixed2" = pCfg ? pCfg.capMode : "convergence", rollbackActive = pCfg ? pCfg.rollbackActive : false;
  let maxCost: number | null = pCfg?.maxCost ?? null, maxHours: number | null = pCfg?.maxHours ?? null, predStartedMs: number | null = null, predPriorStopLocked = args.priorStopLocked, auditThr = pCfg?.asyncAuditThresholdListUsd;
  const predStates: Record<string, unknown>[] = [];
  for (const pred of summary.carried_lineage_logs ?? []) {
    const pr = isPersistedRollbackActive(env, summary.slug, pred.branch, nowMs); if (pr.active) return { ok: false, reason: pr.reason ?? "persisted_rollback_active" };
    const pv = pr.state ? validatePersistedConvergenceState(pr.state, nowMs) : null; if (pv && !pv.ok) return { ok: false, reason: pv.reason };
    if (pr.state) predStates.push(pr.state);
    const pd = pv?.data; if (!pd) continue;
    if (pd.rollbackActive) rollbackActive = true; if (!pd.pilotEnabled) pilotEnabled = false; if (pd.capMode === "fixed2") capMode = "fixed2"; if (pd.priorStopLocked) predPriorStopLocked = true;
    if (pd.maxCost !== null) maxCost = maxCost === null ? pd.maxCost : Math.min(maxCost, pd.maxCost);
    if (pd.maxHours !== null) maxHours = maxHours === null ? pd.maxHours : Math.min(maxHours, pd.maxHours);
    if (pd.startedMs !== null) predStartedMs = predStartedMs === null ? pd.startedMs : Math.min(predStartedMs, pd.startedMs);
    if (pd.asyncAuditThresholdListUsd !== undefined && (auditThr === undefined || (pd.asyncAuditThresholdListUsd !== null && (auditThr === null || pd.asyncAuditThresholdListUsd < auditThr)))) auditThr = pd.asyncAuditThresholdListUsd;
  }
  const lineageRes = mergeMonotonicLineage(env, summary, ledger, args.persistedState, earliestMs, nowMs, predPriorStopLocked, args.prNumber, { maxHours, startedMs: predStartedMs, predStates });
  if (!lineageRes.ok) return { ok: false, reason: lineageRes.reason };
  const costPolicy = resolveExplicitCostCap(env, maxCost); if (!costPolicy.ok) return { ok: false, reason: costPolicy.reason };
  const elapsedPolicy = resolveExplicitElapsedCap(env, maxHours); if (!elapsedPolicy.ok) return { ok: false, reason: elapsedPolicy.reason };
  const mergedPilotConfig: PilotPolicyConfig = {
    pilot_enabled: pilotEnabled, toggle_env_var: CONVERGENCE_TOGGLE_ENV, review_cap_mode: capMode, max_rounds: null,
    max_cumulative_cost_usd: costPolicy.maxCostUsd, max_cumulative_elapsed_hours: elapsedPolicy.maxHours,
    ...(auditThr !== undefined ? { async_audit_threshold_list_usd: auditThr } : {}), rollback_state: { active: rollbackActive, triggered_reasons: [] },
  };
  const input: DecisionPointInput = {
    schema_version: CONVERGENCE_SCHEMA_VERSION_V2, decision_timestamp_utc: new Date(nowMs).toISOString(),
    current_head_sha: prevHead, current_tree_sha: prevTree, lineage: lineageRes.lineage, rounds: snapshots, captain_authorization: null,
    ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false }, pilot_config: mergedPilotConfig,
  };
  const costErrors: string[] = [];
  const clamped = clampLiveCosts(input, env, costErrors);
  if (costErrors.length > 0) return { ok: false, reason: "invalid_cost_env" };
  input.lineage.current_pr_review_cost_usd = clamped.reviewUsd; input.lineage.current_pr_implementation_cost_usd = clamped.implUsd;
  return { ok: true, input, r4ApprovalId: null };
}
