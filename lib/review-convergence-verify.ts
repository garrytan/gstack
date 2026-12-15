/**
 * review-convergence-verify — shared state-path, persisted rollback, live cost
 * clamping, and authoritative review-log / round-ledger cross-verification helpers.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { branchKey, type Env } from "./approval-record";
import type { DecisionPointInput, Finding } from "./review-convergence-types";
import { spawnSync } from "./spawn-sync";
import { resolveStateRoot } from "./state-root";

const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const SHA40_RE = /^[0-9a-f]{40,64}$/i;
const HEX_COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const OBJECTIVE_COST_ENV = "GSTACK_OBJECTIVE_COST_USD";
const OBJECTIVE_LIST_COST_ENV = "GSTACK_OBJECTIVE_LIST_COST_USD";

const SEVERITY_RANK: Record<Finding["severity"], number> = {
  advisory: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export interface VerifyBranchRound {
  id: string;
  round_kind: "full" | "scoped";
  head: string;
  tree: string;
  started_at: string;
  completed_at?: string;
  status: "in_progress" | "clean" | "issues_found" | "stopped";
  blocking_open: string[];
  unlocated_blocking?: true;
  read_only?: true;
}

export interface VerifyBranchSummary {
  branch: string;
  slug: string;
  review_log: string;
  revision: { head: string; tree: string };
  records: VerifyBranchRound[];
  unresolved_blockers: string[];
}

export interface AuthoritativeCheckFailure {
  ok: false;
  decision: string;
  reason: string;
  recoverable: boolean;
}

function finiteNonNegative(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function parseNonNegativeEnvNumber(env: Env, key: string): number | null {
  const rawVal = env[key];
  if (typeof rawVal !== "string" || !rawVal.trim()) return null;
  const n = Number(rawVal.trim());
  return finiteNonNegative(n) ? n : null;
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

/**
 * Check persisted pilot_config.rollback_state.active directly from convergence-state.json
 * without creating directories or following symlinks. Fail-safe false when absent/unreadable.
 */
export function isPersistedRollbackActive(env: Env, slug: string, branch: string): boolean {
  const stateRoot = resolveStateRoot(env);
  const file = convergenceStatePath(env, slug, branch);
  if (!isSafePathUnderProjects(stateRoot, file)) return false;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STATE_BYTES) return false;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      pilot_config?: { rollback_state?: { active?: unknown } };
    };
    return parsed?.pilot_config?.rollback_state?.active === true;
  } catch {
    return false;
  }
}

/**
 * Reconcile current-PR review and implementation costs against per-round sums and
 * live environment cost observations (used identically by live gate and shadow telemetry).
 */
export function clampLiveCosts(raw: DecisionPointInput, env: Env): { reviewUsd: number; implUsd: number } {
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

function parseLogSeverityRank(raw: unknown): number {
  const s = typeof raw === "string" ? raw.trim().replace(/^\[|\]$/g, "").toLowerCase() : "";
  if (s === "critical" || s === "p0") return SEVERITY_RANK.critical;
  if (s === "high" || s === "p1") return SEVERITY_RANK.high;
  if (s === "medium" || s === "p2") return SEVERITY_RANK.medium;
  if (s === "low" || s === "p3") return SEVERITY_RANK.low;
  return 0;
}

function logFindingBlocks(f: Record<string, unknown>): boolean {
  if (f.blocking === true) return true;
  if (f.blocking === false || f.advisory === true) return false;
  return parseLogSeverityRank(f.severity) >= SEVERITY_RANK.critical;
}

function logFindingId(f: Record<string, unknown>): string {
  for (const key of ["fingerprint", "finding_id", "id"] as const) {
    const v = f[key];
    if (typeof v === "string" && v.trim() && v.trim() !== "?::") return v.trim();
  }
  const file = typeof f.path === "string" ? f.path.trim() : (typeof f.file === "string" ? f.file.trim() : "");
  const line = typeof f.line === "number" || typeof f.line === "string" ? String(f.line).trim() : "";
  const cat = typeof f.category === "string" ? f.category.trim() : "";
  if (file && line && cat) return `${file}:${line}:${cat}`;
  if (file && cat) return `${file}::${cat}`;
  return "";
}

function resolveRowHead(
  cwd: string,
  row: Record<string, unknown>,
  cache: Map<string, string>,
): string {
  const binding = row.review_binding as Record<string, unknown> | undefined;
  const direct = [binding?.head, row.commit_full].find(
    (v): v is string => typeof v === "string" && SHA40_RE.test(v.trim()),
  );
  if (direct) return direct.trim().toLowerCase();
  const short = typeof row.commit === "string" && HEX_COMMIT_RE.test(row.commit.trim()) ? row.commit.trim() : "";
  if (!short) return "";
  if (SHA40_RE.test(short)) return short.toLowerCase();
  const hit = cache.get(short);
  if (hit !== undefined) return hit;
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${short}^{commit}`], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  });
  const resolved = r.status === 0 && SHA40_RE.test((r.stdout ?? "").trim()) ? (r.stdout ?? "").trim().toLowerCase() : "";
  cache.set(short, resolved);
  return resolved;
}

interface ReviewLogSnapshot {
  hasUnlocatedOpen: boolean;
  openById: Map<string, number>;
}

function scanAuthoritativeReviewLog(
  cwd: string,
  reviewLogPath: string,
  targetHeads: ReadonlySet<string>,
): ReviewLogSnapshot {
  const openById = new Map<string, number>();
  let hasUnlocatedOpen = false;
  try {
    const stat = fs.lstatSync(reviewLogPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_LOG_BYTES) {
      return { hasUnlocatedOpen, openById };
    }
    const text = fs.readFileSync(reviewLogPath, "utf8");
    const headCache = new Map<string, string>();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!row || typeof row !== "object" || Array.isArray(row) || row.via !== "ship") continue;
      const head = resolveRowHead(cwd, row, headCache);
      if (!head || !targetHeads.has(head)) continue;
      if (!Array.isArray(row.findings)) continue;
      for (const rawF of row.findings) {
        if (!rawF || typeof rawF !== "object" || Array.isArray(rawF)) continue;
        const f = rawF as Record<string, unknown>;
        if (!logFindingBlocks(f)) continue;
        const act = typeof f.action === "string" ? f.action.trim().toLowerCase() : "";
        const id = logFindingId(f);
        if (!act || act === "open") {
          if (!id) {
            hasUnlocatedOpen = true;
          } else {
            const norm = id.toLowerCase();
            const rank = parseLogSeverityRank(f.severity);
            openById.set(norm, Math.max(openById.get(norm) ?? 0, rank));
          }
        } else if (id) {
          openById.delete(id.toLowerCase());
        }
      }
    }
  } catch {
    return { hasUnlocatedOpen, openById };
  }
  return { hasUnlocatedOpen, openById };
}

function isOpenSubstantive(f: Finding): boolean {
  return (
    f.classification === "substantive_blocker" &&
    (f.status === "open" || f.status === "reopened" || f.status === "new_regression")
  );
}

function findMatchingOpenStateFinding(findings: readonly Finding[], normId: string): Finding | undefined {
  return findings.find(
    (f) =>
      isOpenSubstantive(f) &&
      (f.finding_id.trim().toLowerCase() === normId || f.root_cause_id.trim().toLowerCase() === normId),
  );
}

/**
 * Cross-verify latest convergence-state.json round against authoritative summary.records,
 * summary.unresolved_blockers, and <branch>-reviews.jsonl rows so stale or self-authored
 * state files can never omit or downgrade authoritative blockers or fabricate blockers on
 * a clean round.
 */
export function verifyAuthoritativeRoundFindings(
  cwd: string,
  raw: DecisionPointInput,
  summary: VerifyBranchSummary,
): { ok: true } | AuthoritativeCheckFailure {
  const latestState = raw.rounds[raw.rounds.length - 1];
  if (!latestState) {
    return { ok: false, decision: "stop_evidence_incomplete", reason: "missing_latest_round_state", recoverable: true };
  }
  const latestHead = latestState.evaluated_head_sha.trim().toLowerCase();
  const liveHead = summary.revision.head.trim().toLowerCase();
  const targetHeads = new Set<string>([latestHead, liveHead]);
  const localFix = summary.records.filter((r) => !r.read_only);
  const latestRec = localFix.at(-1);

  const hasRecordUnlocated =
    Boolean(latestRec?.unlocated_blocking) ||
    summary.records.some((r) => targetHeads.has(r.head.trim().toLowerCase()) && r.unlocated_blocking === true);
  const logSnap = scanAuthoritativeReviewLog(cwd, summary.review_log, targetHeads);
  if (hasRecordUnlocated || logSnap.hasUnlocatedOpen) {
    return {
      ok: false,
      decision: "stop_evidence_incomplete",
      reason: "authoritative_unlocated_blocking",
      recoverable: true,
    };
  }

  const realSummaryBlockers = summary.unresolved_blockers.filter((b) => b && b !== "?::");
  const latestRecRealBlockers = (latestRec?.blocking_open ?? []).filter((b) => b && b !== "?::");
  if (
    latestRec &&
    latestRec.status === "clean" &&
    latestRecRealBlockers.length === 0 &&
    realSummaryBlockers.length === 0 &&
    logSnap.openById.size === 0
  ) {
    return {
      ok: false,
      decision: "stop_evidence_incomplete",
      reason: "authoritative_round_clean_no_blockers",
      recoverable: true,
    };
  }

  const stateFindings = latestState.findings ?? [];
  for (const [normId, authRank] of logSnap.openById.entries()) {
    if (authRank >= SEVERITY_RANK.critical) {
      return {
        ok: false,
        decision: "stop_critical_unresolved",
        reason: "authoritative_critical_blocker_unresolved",
        recoverable: false,
      };
    }
    const matched = findMatchingOpenStateFinding(stateFindings, normId);
    if (!matched || SEVERITY_RANK[matched.severity] < authRank) {
      return {
        ok: false,
        decision: "stop_evidence_incomplete",
        reason: "authoritative_blocker_missing_or_downgraded",
        recoverable: true,
      };
    }
  }

  for (const rawId of realSummaryBlockers) {
    const normId = rawId.trim().toLowerCase();
    if (!findMatchingOpenStateFinding(stateFindings, normId)) {
      return {
        ok: false,
        decision: "stop_evidence_incomplete",
        reason: "authoritative_blocker_omitted_from_state",
        recoverable: true,
      };
    }
  }

  return { ok: true };
}
