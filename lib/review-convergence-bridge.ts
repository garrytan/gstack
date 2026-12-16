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

export interface ReviewCapModeResolution {
  mode: "convergence" | "fixed2";
  resolved: ResolvedCapMode;
  source: string;
  rollbackActive: boolean;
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

const TRANSIENT_OR_REVERSIBLE_REFUSAL_RE = /working_tree_dirty|PR_HISTORY_UNAVAILABLE|hosted_pr_history_unavailable|hosted PR history|unconsumed_review_starts|AMBIGUOUS_REVIEW_START|review_cap_mode=fixed2|fixed2_opt_out|rollback_active|convergence rollback is active|enforcing hard 2-round review cap|--blocking-open/i;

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
  if (decision.allow_continue && typeof decision.next_allowed_round === "number" && decision.next_allowed_round >= 3) {
    const roundNum = decision.next_allowed_round;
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

export function checkActiveConvergenceGuard(
  cwd: string,
  env: Env,
  args: {
    summary: ShadowBranchSummary;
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
  if (args.hostedError) {
    return {
      allowed: false,
      reason: `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${args.hostedError})`,
    };
  }
  const capMode = resolveReviewCapMode(env);
  if (capMode.mode === "fixed2") {
    return {
      allowed: false,
      reason: capMode.rollbackActive
        ? "convergence rollback is active; halting active convergence round"
        : `review_cap_mode=fixed2 (${capMode.source}); halting active convergence round`,
    };
  }

  const persisted = isPersistedRollbackActive(env, args.summary.slug, args.summary.branch);
  if (persisted.active) {
    return {
      allowed: false,
      reason: `persisted convergence rollback/corrupt state (${persisted.reason ?? "rollback_active"}); halting active convergence round`,
    };
  }

  if (!args.cleanUnchangedTree) {
    return {
      allowed: false,
      reason: `working tree changed during active convergence round ${args.effectiveRound} (${args.summary.revision.head.slice(0, 12)}/${args.summary.revision.wtree.slice(0, 12)})`,
    };
  }

  return { allowed: true };
}
