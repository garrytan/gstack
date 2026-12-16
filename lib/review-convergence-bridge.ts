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
import { deriveAuthoritativeConvergenceInput, isPersistedRollbackActive } from "./review-convergence-log";
import {
  CONVERGENCE_DISABLED_ENV,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_TOGGLE_ENV,
  DEFAULT_MAX_CUMULATIVE_COST_USD,
  DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
  TRANSIENT_OR_REVERSIBLE_REFUSAL_RE,
  type ConvergenceDecision,
  type ResolvedCapMode,
  type ShadowBranchLedger,
  type ShadowBranchStop,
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
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(prefix)) continue;
    const val = trimmed.slice(prefix.length).replace(/#.*$/, "").trim().replace(/^["']|["']$/g, "");
    if (val) lastVal = val;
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
  return {
    allowed: true,
    step: "full",
    reason: `convergence mode active (round ${args.nextPass}): evidence-gated continuation permitted pending immutable review-log verification at dispatch`,
    policy,
  };
}

export { TRANSIENT_OR_REVERSIBLE_REFUSAL_RE };

export function hasAuthoritativePriorStopLock(
  ledger: ShadowBranchLedger,
  stops: readonly ShadowBranchStop[],
  prBody?: string,
  isSupersededStop?: (s: ShadowBranchStop) => boolean,
): boolean {
  if (ledger.external_prior_stop_locked === true) return true;
  const activeStop = (s: ShadowBranchStop): boolean => {
    if (s.source === "stop") return true;
    if (s.reversible_opt_out === true) return false;
    if (s.reason && TRANSIENT_OR_REVERSIBLE_REFUSAL_RE.test(s.reason)) return false;
    return isSupersededStop ? !isSupersededStop(s) : true;
  };
  if (stops.some(activeStop) || ledger.stops.some(activeStop)) return true;
  if (prBody && receiptRuns(prBody).some((r) => r.mark === "stop")) return true;
  return false;
}

export function evaluateLiveConvergenceGate(
  cwd: string,
  env: Env,
  args: {
    summary: ShadowBranchSummary;
    ledger: ShadowBranchLedger;
    prBody?: string;
    prNumber?: number | null;
    hostedError?: string;
    isSupersededStop?: (s: ShadowBranchStop) => boolean;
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
  const persisted = isPersistedRollbackActive(env, summary.slug, summary.branch);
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

  const priorStopLocked = hasAuthoritativePriorStopLock(ledger, summary.stops, args.prBody, args.isSupersededStop);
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

function checkActiveConvergenceCeilings(
  env: Env,
  summary: ShadowBranchSummary,
  persistedState: Record<string, unknown> | null,
  nowMs: number,
): string | null {
  const nonNegNum = (v: unknown, label: string): { ok: true; value: number } | { ok: false; err: string } => {
    if (v === undefined || v === null) return { ok: true, value: 0 };
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return { ok: false, err: `invalid persisted ${label}; halting active convergence round` };
    return { ok: true, value: v };
  };
  if (persistedState?.pilot_config !== undefined && persistedState.pilot_config !== null && (typeof persistedState.pilot_config !== "object" || Array.isArray(persistedState.pilot_config))) {
    return "invalid persisted pilot_config; halting active convergence round";
  }
  const pc = persistedState && typeof persistedState.pilot_config === "object" && persistedState.pilot_config !== null
    ? (persistedState.pilot_config as Record<string, unknown>)
    : null;
  if (pc) {
    if (pc.pilot_enabled === false) return "persisted pilot_config.pilot_enabled=false; halting active convergence round";
    if (pc.review_cap_mode !== undefined && pc.review_cap_mode !== null) {
      if (typeof pc.review_cap_mode !== "string") return "invalid persisted pilot_config.review_cap_mode; halting active convergence round";
      const m = pc.review_cap_mode.trim().toLowerCase();
      if (m === "fixed2") return "persisted pilot_config.review_cap_mode=fixed2; halting active convergence round";
      if (m !== "convergence") return `invalid persisted pilot_config.review_cap_mode=${pc.review_cap_mode}; halting active convergence round`;
    }
    if (pc.max_cumulative_cost_usd !== undefined && pc.max_cumulative_cost_usd !== null && !(typeof pc.max_cumulative_cost_usd === "number" && Number.isFinite(pc.max_cumulative_cost_usd) && pc.max_cumulative_cost_usd >= 0)) {
      return "invalid persisted pilot_config.max_cumulative_cost_usd; halting active convergence round";
    }
    if (pc.max_cumulative_elapsed_hours !== undefined && pc.max_cumulative_elapsed_hours !== null && !(typeof pc.max_cumulative_elapsed_hours === "number" && Number.isFinite(pc.max_cumulative_elapsed_hours) && pc.max_cumulative_elapsed_hours >= 0)) {
      return "invalid persisted pilot_config.max_cumulative_elapsed_hours; halting active convergence round";
    }
  }
  const maxCost = typeof pc?.max_cumulative_cost_usd === "number"
    ? Math.min(DEFAULT_MAX_CUMULATIVE_COST_USD, pc.max_cumulative_cost_usd)
    : DEFAULT_MAX_CUMULATIVE_COST_USD;
  const maxHours = typeof pc?.max_cumulative_elapsed_hours === "number"
    ? Math.min(DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS, pc.max_cumulative_elapsed_hours)
    : DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS;

  if (persistedState?.lineage !== undefined && persistedState.lineage !== null && (typeof persistedState.lineage !== "object" || Array.isArray(persistedState.lineage))) {
    return "invalid persisted lineage; halting active convergence round";
  }
  const lin = persistedState && typeof persistedState.lineage === "object" && persistedState.lineage !== null
    ? (persistedState.lineage as Record<string, unknown>)
    : null;
  if (lin?.prior_r171_stop_locked === true) {
    return "persisted lineage.prior_r171_stop_locked=true prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)";
  }
  let envCost = 0;
  for (const k of ["GSTACK_OBJECTIVE_LIST_COST_USD", "GSTACK_OBJECTIVE_COST_USD", "GSTACK_OBJECTIVE_CHARGED_COST_USD"] as const) {
    const raw = env[k];
    if (raw === undefined || raw.trim() === "") continue;
    const n = Number(raw.trim());
    if (!Number.isFinite(n) || n < 0) return `invalid ${k}; halting active convergence round`;
    if (n > envCost) envCost = n;
  }
  if (lin?.predecessor_attempts !== undefined && !Array.isArray(lin.predecessor_attempts)) {
    return "invalid persisted lineage.predecessor_attempts; halting active convergence round";
  }
  const preds = Array.isArray(lin?.predecessor_attempts) ? lin.predecessor_attempts : [];
  let predCost = 0;
  let predWall = 0;
  for (const p of preds) {
    if (!p || typeof p !== "object" || Array.isArray(p)) return "invalid persisted predecessor_attempt; halting active convergence round";
    const o = p as Record<string, unknown>;
    const r = nonNegNum(o.review_cost_usd, "predecessor.review_cost_usd"); if (!r.ok) return r.err;
    const im = nonNegNum(o.implementation_cost_usd, "predecessor.implementation_cost_usd"); if (!im.ok) return im.err;
    const w = nonNegNum(o.elapsed_wall_seconds, "predecessor.elapsed_wall_seconds"); if (!w.ok) return w.err;
    predCost += r.value + im.value;
    predWall += w.value;
  }
  const curRev = nonNegNum(lin?.current_pr_review_cost_usd, "lineage.current_pr_review_cost_usd"); if (!curRev.ok) return curRev.err;
  const curImpl = nonNegNum(lin?.current_pr_implementation_cost_usd, "lineage.current_pr_implementation_cost_usd"); if (!curImpl.ok) return curImpl.err;
  const curWall = nonNegNum(lin?.current_pr_elapsed_wall_seconds, "lineage.current_pr_elapsed_wall_seconds"); if (!curWall.ok) return curWall.err;
  const totalCost = Math.max(envCost, predCost + curRev.value + curImpl.value);
  if (totalCost >= maxCost) {
    return `cumulative objective cost ($${totalCost.toFixed(2)}) reached ceiling ($${maxCost.toFixed(2)}); halting active convergence round`;
  }
  const startedMs = typeof lin?.objective_started_at_utc === "string" ? Date.parse(lin.objective_started_at_utc) : NaN;
  const liveWall = Number.isFinite(startedMs) ? Math.max(0, Math.round((nowMs - startedMs) / 1000)) : 0;
  const earliestRec = summary.records.reduce((min, r) => {
    const ms = Date.parse(r.started_at);
    return Number.isFinite(ms) && ms < min ? ms : min;
  }, nowMs);
  const recWall = Math.max(0, Math.round((nowMs - earliestRec) / 1000));
  const totalWall = Math.max(liveWall, predWall + Math.max(curWall.value, recWall));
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
    nowMs?: number;
  },
): ActiveConvergenceGuardResult {
  if (args.externalStopLocked) {
    return {
      allowed: false,
      reason: "prior PR stop lock prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)",
    };
  }
  if (args.ledger && hasAuthoritativePriorStopLock(args.ledger, args.summary.stops, args.prBody, args.isSupersededStop)) {
    return {
      allowed: false,
      reason: "prior local/PR stop lock prohibits continuing active convergence round (stop_retroactive_unlock_forbidden)",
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

  const persisted = isPersistedRollbackActive(env, args.summary.slug, args.summary.branch);
  if (persisted.active) {
    return {
      allowed: false,
      reason: `persisted convergence rollback/corrupt state (${persisted.reason ?? "rollback_active"}); halting active convergence round`,
    };
  }

  const ceilingErr = checkActiveConvergenceCeilings(env, args.summary, persisted.state, args.nowMs ?? Date.now());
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
