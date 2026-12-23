/** Reads the state saved for a branch's review: the user's limits, recorded costs and prior stop locks. */
import * as fs from "node:fs";
import { FUTURE_CLOCK_SKEW_MS, convergenceStatePath, isSafePathUnderProjects, parseIsoUtcMsStrict, resolveAuthoritativeRowFindings } from "./review-convergence-approvals";
export { resolveAuthoritativeRowFindings };
import { type PredecessorAttempt, type StopDisposition } from "./review-convergence-types";
import { resolveStateRoot } from "./state-root";
type Env = NodeJS.ProcessEnv;

export const MAX_REVIEW_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_CONVERGENCE_STATE_BYTES = 2 * 1024 * 1024;

export interface PersistedStateCheck { unreadable: boolean; reason?: string; state: Record<string, unknown> | null }
const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+$/;
const isSafeSlug = (slug: string): boolean => SAFE_SLUG_RE.test(slug) && slug !== "." && slug !== "..";

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export interface ValidatedPersistedState {
  maxCost: number | null; maxHours: number | null;
  startedMs: number | null; priorStopLocked: boolean;
  predCost: number; predWall: number; curRev: number; curImpl: number; curWall: number; listCost: number; roundsRevUsd: number; roundsImplUsd: number;
}
const optNonNeg = (v: unknown): number | null =>
  v === undefined || v === null ? 0 : (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** The user's own limits. Fields an older gstack saved for its round limit are ignored, whatever they hold. */
function readPersistedLimits(pc: Record<string, unknown> | null): { maxCost: number | null; maxHours: number | null } | null {
  const limits: Array<number | null> = [];
  for (const raw of [pc?.max_cumulative_cost_usd, pc?.max_cumulative_elapsed_hours]) {
    if (raw !== undefined && raw !== null && (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)) return null;
    limits.push(raw ?? null);
  }
  return { maxCost: limits[0]!, maxHours: limits[1]! };
}

export function validatePersistedConvergenceState(
  state: Record<string, unknown>,
  nowMs: number,
): { ok: true; data: ValidatedPersistedState } | { ok: false; reason: string } {
  if (state.pilot_config !== undefined && state.pilot_config !== null && !isPlainObj(state.pilot_config)) return { ok: false, reason: "invalid_persisted_pilot_config" };
  const cfg = readPersistedLimits(isPlainObj(state.pilot_config) ? state.pilot_config : null);
  if (!cfg) return { ok: false, reason: "invalid_persisted_policy" };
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

export function readPersistedReviewState(env: Env, slug: string, branch: string, nowMs = Date.now()): PersistedStateCheck {
  if (!isSafeSlug(slug)) return { unreadable: true, reason: "invalid_project_slug", state: null };
  const stateRoot = resolveStateRoot(env);
  const stateFile = convergenceStatePath(env, slug, branch);
  if (!isSafePathUnderProjects(stateRoot, stateFile)) return { unreadable: true, reason: "persisted_state_path_unsafe", state: null };
  let st: fs.Stats;
  try { st = fs.lstatSync(stateFile); } catch (err) { return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? { unreadable: false, state: null } : { unreadable: true, reason: "persisted_state_unreadable", state: null }; }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONVERGENCE_STATE_BYTES) return { unreadable: true, reason: "persisted_state_symlink_or_oversize", state: null };
  let raw = "";
  try { raw = fs.readFileSync(stateFile, "utf8"); } catch { return { unreadable: true, reason: "persisted_state_unreadable", state: null }; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { unreadable: true, reason: "persisted_state_corrupt_json", state: null }; }
  if (!isPlainObj(parsed)) return { unreadable: true, reason: "persisted_state_not_object", state: null };
  const validated = validatePersistedConvergenceState(parsed, nowMs);
  if (!validated.ok) return { unreadable: true, reason: validated.reason, state: null };
  return { unreadable: false, state: parsed };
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
