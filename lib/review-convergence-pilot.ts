/**
 * review-convergence-pilot — default-OFF decision-path bridge connecting
 * branch-review-rounds and gstack-review-plan to the deterministic convergence evaluator.
 *
 * Strict invariants:
 * - Default-OFF: when GSTACK_REVIEW_CONVERGENCE_PILOT !== "1", never alters any
 *   dispatch gate result, plan step, exit code, or stdout/JSON contract.
 * - No self-exemption: any branch with an existing stop record in ledger.stops or
 *   a stop receipt run in PR body is permanently locked (prior_r171_stop_locked=true).
 * - Fail-closed on missing/malformed state, in-progress rounds, stale revision,
 *   dirty tree, future clock, round-count mismatch, or any round >= 4.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { branchKey, type Env } from "./approval-record";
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
  type ConvergenceDecision,
  type DecisionPointInput,
} from "./review-convergence";
import { receiptRuns } from "./ship-receipt";
import { resolveStateRoot } from "./state-root";

export { isConvergencePilotEnabled } from "./review-convergence";

const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_SHADOW_SCAN_BYTES = 4 * 1024 * 1024;
const FUTURE_CLOCK_SKEW_MS = 5_000;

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

export function hasPriorLockedStop(ledger: Pick<PilotBranchLedger, "stops">, prBody?: string): boolean {
  if (Array.isArray(ledger.stops) && ledger.stops.length > 0) return true;
  if (typeof prBody === "string" && prBody.trim().length > 0) {
    if (receiptRuns(prBody).some((r) => r.mark === "stop")) return true;
  }
  return false;
}

function finiteNonNegative(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function finitePositive(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

export function isStructurallyValidInput(raw: unknown): raw is DecisionPointInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== CONVERGENCE_SCHEMA_VERSION) return false;
  if (typeof obj.decision_timestamp_utc !== "string" || !obj.decision_timestamp_utc.trim()) return false;
  if (typeof obj.current_head_sha !== "string" || !obj.current_head_sha.trim()) return false;
  const lin = obj.lineage as Record<string, unknown> | null;
  if (!lin || typeof lin !== "object" || Array.isArray(lin)) return false;
  if (typeof lin.objective_id !== "string" || !lin.objective_id.trim()) return false;
  if (!finiteNonNegative(lin.current_pr_elapsed_wall_seconds)) return false;
  if (!finiteNonNegative(lin.current_pr_review_cost_usd)) return false;
  if (!finiteNonNegative(lin.current_pr_implementation_cost_usd)) return false;
  if (!Array.isArray(lin.predecessor_attempts)) return false;
  for (const p of lin.predecessor_attempts as Record<string, unknown>[]) {
    if (!p || typeof p !== "object") return false;
    if (!finiteNonNegative(p.rounds_used) || !finiteNonNegative(p.elapsed_wall_seconds)) return false;
    if (!finiteNonNegative(p.review_cost_usd) || !finiteNonNegative(p.implementation_cost_usd)) return false;
  }
  if (!Array.isArray(obj.rounds) || obj.rounds.length === 0) return false;
  const gates = obj.ship_gates as Record<string, unknown> | null;
  if (!gates || typeof gates !== "object" || Array.isArray(gates)) return false;
  const cfg = obj.pilot_config as Record<string, unknown> | null;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return false;
  if (cfg.max_rounds !== undefined && !finitePositive(cfg.max_rounds)) return false;
  if (cfg.max_cumulative_cost_usd !== undefined && !finitePositive(cfg.max_cumulative_cost_usd)) return false;
  if (cfg.max_cumulative_elapsed_hours !== undefined && !finitePositive(cfg.max_cumulative_elapsed_hours)) return false;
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

function estimateLiveWallSeconds(
  env: Env,
  summary: PilotBranchSummary,
  ledger: PilotBranchLedger,
  raw: DecisionPointInput,
  nowMs: number,
): number {
  const candidates: number[] = [];
  for (const r of [...summary.records, ...ledger.rounds]) {
    const ms = Date.parse(r.started_at);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  if (raw.lineage.objective_started_at_utc) {
    const ms = Date.parse(raw.lineage.objective_started_at_utc);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  const stateRoot = resolveStateRoot(env);
  const shadowFile = path.join(stateRoot, "projects", summary.slug, "convergence-shadow", `${branchKey(summary.branch)}.jsonl`);
  if (isSafePathUnderProjects(stateRoot, shadowFile)) {
    try {
      const st = fs.lstatSync(shadowFile);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= MAX_SHADOW_SCAN_BYTES) {
        for (const line of fs.readFileSync(shadowFile, "utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line) as { timing?: { objective_started_at_utc?: string } };
            const ms = typeof row.timing?.objective_started_at_utc === "string" ? Date.parse(row.timing.objective_started_at_utc) : NaN;
            if (Number.isFinite(ms)) candidates.push(ms);
          } catch {
            // Skip malformed shadow line.
          }
        }
      }
    } catch {
      // Missing shadow file is normal before first telemetry write.
    }
  }
  const startMs = candidates.length > 0 ? Math.min(...candidates, nowMs) : nowMs;
  return Math.max(0, Math.round((nowMs - startMs) / 1000));
}

export function bindLiveDecisionInput(
  raw: DecisionPointInput,
  env: Env,
  summary: PilotBranchSummary,
  ledger: PilotBranchLedger,
  opts: { prBody?: string; nowMs: number; forcePilotEnabled?: boolean; liveWallSeconds: number },
): { ok: true; input: DecisionPointInput } | { ok: false; reason: string } {
  const decisionMs = Date.parse(raw.decision_timestamp_utc);
  if (!Number.isFinite(decisionMs) || decisionMs > opts.nowMs + FUTURE_CLOCK_SKEW_MS) {
    return { ok: false, reason: "anti_hindsight_violation" };
  }
  const priorLocked = Boolean(raw.lineage.prior_r171_stop_locked) || hasPriorLockedStop(ledger, opts.prBody);
  const pilotEnabled = opts.forcePilotEnabled !== undefined ? opts.forcePilotEnabled : isConvergencePilotEnabled(env);
  const envRollback = env[CONVERGENCE_ROLLBACK_ENV] === "1";
  const rawCfg = raw.pilot_config;
  const maxRounds = Math.min(rawCfg.max_rounds ?? DEFAULT_MAX_ROUNDS, DEFAULT_MAX_ROUNDS);
  const maxCost = Math.min(rawCfg.max_cumulative_cost_usd ?? DEFAULT_MAX_CUMULATIVE_COST_USD, DEFAULT_MAX_CUMULATIVE_COST_USD);
  const maxElapsed = Math.min(rawCfg.max_cumulative_elapsed_hours ?? DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS, DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS);
  const rollbackActive = Boolean(rawCfg.rollback_state?.active) || envRollback;

  const bound: DecisionPointInput = {
    ...raw,
    current_head_sha: summary.revision.head,
    current_tree_sha: summary.revision.tree,
    lineage: {
      ...raw.lineage,
      prior_r171_stop_locked: priorLocked,
      current_pr_elapsed_wall_seconds: Math.max(raw.lineage.current_pr_elapsed_wall_seconds, opts.liveWallSeconds),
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

export function evaluateBranchConvergencePilot(
  _cwd: string,
  env: Env,
  summary: PilotBranchSummary,
  ledger: PilotBranchLedger,
  opts: { prBody?: string; convergenceInput?: DecisionPointInput; nowMs?: number } = {},
): BranchConvergencePilotResult {
  if (!isConvergencePilotEnabled(env)) {
    return { pilotEnabled: false, allowContinue: false, decision: null, lines: [] };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const rev = summary.revision;

  if (hasPriorLockedStop(ledger, opts.prBody)) {
    const reason = "CONVERGENCE_PILOT_STOP: decision=stop_retroactive_unlock_forbidden reasons=prior_r171_stop_locked (prior stopped branch cannot self-exempt)";
    return { pilotEnabled: true, allowContinue: false, decision: null, lines: [reason], reason };
  }
  if (rev.dirty || rev.wtree !== rev.tree) {
    const reason = `CONVERGENCE_PILOT_STOP: decision=stop_stale_revision reasons=dirty_working_tree (${rev.head.slice(0, 12)})`;
    return { pilotEnabled: true, allowContinue: false, decision: null, lines: [reason], reason };
  }
  if (summary.unconsumed_starts.length > 0) {
    const reason = "CONVERGENCE_PILOT_STOP: decision=stop_evidence_incomplete reasons=unconsumed_review_starts";
    return { pilotEnabled: true, allowContinue: false, decision: null, lines: [reason], reason };
  }
  if (summary.records.some((r) => r.status === "in_progress" && !r.completed_at)) {
    const reason = "CONVERGENCE_PILOT_STOP: decision=stop_evidence_incomplete reasons=in_progress_round_incomplete";
    return { pilotEnabled: true, allowContinue: false, decision: null, lines: [reason], reason };
  }
  if (summary.rounds >= DEFAULT_MAX_ROUNDS) {
    const reason = `CONVERGENCE_PILOT_STOP: decision=hard_stop_after_r4 reasons=hard_stop_after_r4_no_r5_loop (rounds=${summary.rounds}/${DEFAULT_MAX_ROUNDS})`;
    return { pilotEnabled: true, allowContinue: false, decision: null, lines: [reason], reason };
  }

  const raw = opts.convergenceInput
    ? (isStructurallyValidInput(opts.convergenceInput) ? opts.convergenceInput : null)
    : readConvergenceStateFile(env, summary.slug, summary.branch);
  if (!raw) {
    const reason = "CONVERGENCE_PILOT_STOP: decision=stop_evidence_incomplete reasons=missing_or_invalid_convergence_state";
    return { pilotEnabled: true, allowContinue: false, decision: null, lines: [reason], reason };
  }
  if (raw.rounds.length !== summary.rounds) {
    const reason = `CONVERGENCE_PILOT_STOP: decision=stop_lineage_violation reasons=counter_reset_detected (state_rounds=${raw.rounds.length} != ledger_rounds=${summary.rounds})`;
    return { pilotEnabled: true, allowContinue: false, decision: null, lines: [reason], reason };
  }

  const liveWallSeconds = estimateLiveWallSeconds(env, summary, ledger, raw, nowMs);
  const bound = bindLiveDecisionInput(raw, env, summary, ledger, {
    prBody: opts.prBody,
    nowMs,
    liveWallSeconds,
  });
  if (!bound.ok) {
    const reason = `CONVERGENCE_PILOT_STOP: decision=stop_anti_hindsight_violation reasons=${bound.reason}`;
    return { pilotEnabled: true, allowContinue: false, decision: null, lines: [reason], reason };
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
  return { pilotEnabled: true, allowContinue: false, decision, lines: [line], reason: line };
}

export function convergenceEnvName(): typeof CONVERGENCE_TOGGLE_ENV {
  return CONVERGENCE_TOGGLE_ENV;
}
