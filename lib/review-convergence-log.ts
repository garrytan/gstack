/**
 * Authoritative immutable review-log derivation for live convergence dispatch.
 *
 * Derives every round snapshot (rounds[0..n-1]) strictly from <branch>-reviews.jsonl
 * (plus verified derived findings_file and sibling Step 11 voice rows) and git ancestry.
 * Never trusts mutable self-authored convergence-state.json for round findings or closures;
 * reads convergence-state.json fail-closed ONLY for persisted rollback detection and
 * strictly monotonic successor-lineage constraints.
 */
import { spawnSync } from "./spawn-sync";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findingId } from "./branch-review-starts";
import { deriveReviewStatus, isOpenFinding } from "./headless-artifacts";
import { stampGateFindings } from "./review-evidence";
import {
  convergenceStatePath,
  isSafePathUnderProjects,
  parseIsoUtcMsStrict,
} from "./review-convergence-approvals";
import type { ShadowReviewLogMeta } from "./review-convergence-types";
import {
  CONVERGENCE_SCHEMA_VERSION,
  CONVERGENCE_TOGGLE_ENV,
  DEFAULT_MAX_CUMULATIVE_COST_USD,
  DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
  clampLiveCosts,
  parseEnvUsdStrict,
  type DecisionPointInput,
  type Evidence,
  type Finding,
  type ObjectiveLineage,
  type PredecessorAttempt,
  type ReproducerType,
  type RoundSnapshot,
  type FindingSeverity as Severity,
  type StopDisposition,
  type ShadowBranchLedger,
  type ShadowBranchRound,
  type ShadowBranchSummary,
} from "./review-convergence-types";
import { resolveStateRoot } from "./state-root";
type Env = NodeJS.ProcessEnv;

export const MAX_REVIEW_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_CONVERGENCE_STATE_BYTES = 2 * 1024 * 1024;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const VOICE_SKILLS = new Set(["adversarial-review", "edge-case-audit", "codex-review"]);
const DERIVED_CHECK_KEYS = ["status", "issues_found", "findings_open", "unresolved", "critical", "critical_gaps", "informational", "findings_total"] as const;
const NUMERIC_COUNT_KEYS = ["issues_found", "findings_open", "unresolved", "critical", "critical_gaps", "informational", "findings_total", "blocking_count"] as const;
const VALID_REPRO_TYPES = new Set<ReproducerType>(["failing_regression_test", "deterministic_command", "trace_or_diff_proof", "none"]);

export interface PersistedRollbackCheck {
  active: boolean;
  reason?: string;
  state: Record<string, unknown> | null;
}

export interface ScannedReviewRound {
  pass: number;
  head: string;
  tree: string;
  timestamp: string;
  completed: boolean;
  bindingState: string | null;
  startWtree: string | null;
  endWtree: string | null;
  scopeDriftDetected?: boolean;
  status: string;
  findings: Array<Record<string, unknown>>;
}

export interface AuthoritativeLogScan {
  ok: boolean;
  reason?: string;
  rounds: ScannedReviewRound[];
  earliestTsMs: number | null;
}

export interface AuthoritativeDerivationResult {
  ok: boolean;
  reason?: string;
  input?: DecisionPointInput;
  r4ApprovalId?: string | null;
  r4MirrorError?: string;
}

const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+$/;
const isSafeSlug = (slug: string): boolean => SAFE_SLUG_RE.test(slug) && slug !== "." && slug !== "..";

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isContainedIn(rootDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function gitTreeOf(cwd: string, sha: string, env: Env): string | null {
  if (!SHA40_RE.test(sha)) return null;
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
  });
  const out = String(r.stdout ?? "").trim().toLowerCase();
  return r.status === 0 && SHA40_RE.test(out) ? out : null;
}

function gitIsAncestor(cwd: string, anc: string, desc: string, env: Env): boolean {
  if (!SHA40_RE.test(anc) || !SHA40_RE.test(desc)) return false;
  if (anc.toLowerCase() === desc.toLowerCase()) return true;
  const r = spawnSync("git", ["merge-base", "--is-ancestor", anc.toLowerCase(), desc.toLowerCase()], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
  });
  return r.status === 0;
}

export function isPersistedRollbackActive(env: Env, slug: string, branch: string): PersistedRollbackCheck {
  if (!isSafeSlug(slug)) return { active: true, reason: "invalid_project_slug", state: null };
  const stateRoot = resolveStateRoot(env);
  const stateFile = convergenceStatePath(env, slug, branch);
  if (!isSafePathUnderProjects(stateRoot, stateFile)) {
    return { active: true, reason: "persisted_state_path_unsafe", state: null };
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(stateFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { active: false, state: null };
    }
    return { active: true, reason: "persisted_state_unreadable", state: null };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONVERGENCE_STATE_BYTES) {
    return { active: true, reason: "persisted_state_symlink_or_oversize", state: null };
  }
  let raw = "";
  try {
    raw = fs.readFileSync(stateFile, "utf8");
  } catch {
    return { active: true, reason: "persisted_state_unreadable", state: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { active: true, reason: "persisted_state_corrupt_json", state: null };
  }
  if (!isPlainObj(parsed)) {
    return { active: true, reason: "persisted_state_not_object", state: null };
  }
  const pc = isPlainObj(parsed.pilot_config) ? parsed.pilot_config : null;
  const rb = pc && isPlainObj(pc.rollback_state) ? pc.rollback_state : null;
  if (rb && rb.active === true) {
    return { active: true, reason: "persisted_rollback_active", state: parsed };
  }
  return { active: false, state: parsed };
}

function matchDerivedFindings(
  row: Record<string, unknown>,
  findings: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> | null {
  const unstamped = findings.map((r) => ({ ...r }));
  const derivedPlain = deriveReviewStatus(unstamped) as unknown as Record<string, unknown>;
  if (DERIVED_CHECK_KEYS.every((k) => row[k] === undefined || row[k] === derivedPlain[k])) {
    return unstamped;
  }
  if (row.session_kind !== undefined && row.session_kind !== "unattended") return null;
  const stamped = findings.map((r) => ({ ...r }));
  stampGateFindings(stamped, "unattended");
  const derivedUnattended = deriveReviewStatus(stamped) as unknown as Record<string, unknown>;
  if (DERIVED_CHECK_KEYS.every((k) => row[k] === undefined || row[k] === derivedUnattended[k])) {
    return stamped;
  }
  return null;
}

function validateRowNumericFields(row: Record<string, unknown>): boolean {
  if (typeof row.status !== "string" || !row.status.trim()) return false;
  for (const key of NUMERIC_COUNT_KEYS) {
    if (row[key] === undefined) continue;
    const val = row[key];
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) return false;
  }
  return true;
}

export function resolveAuthoritativeRowFindings(
  row: Record<string, unknown>,
  stateRoot: string,
  cwd: string,
): { ok: true; findings: Array<Record<string, unknown>> } | { ok: false; reason: string } {
  if (!validateRowNumericFields(row)) return { ok: false, reason: "review_row_invalid_status_or_counts" };
  if (row.findings !== undefined) {
    if (!Array.isArray(row.findings)) return { ok: false, reason: "review_row_findings_not_array" };
    const list: Array<Record<string, unknown>> = [];
    for (const item of row.findings) {
      if (!isPlainObj(item)) return { ok: false, reason: "review_row_finding_not_object" };
      list.push(item);
    }
    if (list.length > 0) {
      if (row.status_source === "derived") {
        const matched = matchDerivedFindings(row, list);
        if (!matched) return { ok: false, reason: "review_row_derived_mismatch" };
        return { ok: true, findings: matched };
      }
      return { ok: true, findings: list };
    }
  }
  if (typeof row.findings_file === "string" && row.findings_file.trim()) {
    if (row.status_source !== "derived") return { ok: false, reason: "findings_file_not_derived" };
    const filePath = path.resolve(row.findings_file.trim());
    const tmpRoot = os.tmpdir();
    if (!isContainedIn(stateRoot, filePath) && !isContainedIn(cwd, filePath) && !isContainedIn(tmpRoot, filePath)) {
      return { ok: false, reason: "findings_file_escapes_roots" };
    }
    let st: fs.Stats;
    try { st = fs.lstatSync(filePath); } catch { return { ok: false, reason: "findings_file_unreadable" }; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_REVIEW_LOG_BYTES) {
      return { ok: false, reason: "findings_file_symlink_or_oversize" };
    }
    try {
      const real = fs.realpathSync(filePath);
      const okReal = [stateRoot, cwd, tmpRoot].some((r) => {
        try { return isContainedIn(fs.realpathSync(r), real); } catch { return false; }
      });
      if (!okReal) return { ok: false, reason: "findings_file_escapes_roots" };
    } catch { return { ok: false, reason: "findings_file_unreadable" }; }
    let text = "";
    try { text = fs.readFileSync(filePath, "utf8"); } catch { return { ok: false, reason: "findings_file_unreadable" }; }
    const rows: Array<Record<string, unknown>> = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return { ok: false, reason: "findings_file_malformed" }; }
      if (!isPlainObj(parsed)) return { ok: false, reason: "findings_file_malformed" };
      rows.push(parsed);
    }
    const matched = matchDerivedFindings(row, rows);
    if (!matched) return { ok: false, reason: "findings_file_derived_mismatch" };
    return { ok: true, findings: matched };
  }
  const claimedOpen = Number(row.issues_found ?? 0) > 0
    || Number(row.findings_open ?? 0) > 0
    || Number(row.unresolved ?? 0) > 0
    || Number(row.critical ?? 0) > 0
    || Number(row.blocking_count ?? 0) > 0
    || row.status !== "clean";
  if (claimedOpen) return { ok: false, reason: "review_row_missing_findings_payload" };
  return { ok: true, findings: [] };
}

export function scanAuthoritativeReviewLog(
  reviewLogPath: string,
  stateRoot: string,
  cwd: string,
): AuthoritativeLogScan {
  if (!reviewLogPath || !isSafePathUnderProjects(stateRoot, reviewLogPath)) {
    return { ok: false, reason: "review_log_path_unsafe", rounds: [], earliestTsMs: null };
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(reviewLogPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, reason: code === "ENOENT" ? "review_log_missing" : "review_log_unreadable", rounds: [], earliestTsMs: null };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_REVIEW_LOG_BYTES) {
    return { ok: false, reason: "review_log_symlink_or_oversize", rounds: [], earliestTsMs: null };
  }
  let raw = "";
  try {
    raw = fs.readFileSync(reviewLogPath, "utf8");
  } catch {
    return { ok: false, reason: "review_log_unreadable", rounds: [], earliestTsMs: null };
  }

  let earliestTsMs: number | null = null;
  const shipRounds: ScannedReviewRound[] = [];
  const voiceRows: Array<{ pass: number | null; head: string; tree: string; findings: Array<Record<string, unknown>> }> = [];

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch {
      return { ok: false, reason: "review_log_malformed_json", rounds: [], earliestTsMs };
    }
    if (!isPlainObj(parsed)) {
      return { ok: false, reason: "review_log_row_not_object", rounds: [], earliestTsMs };
    }
    if (parsed.event === "start") continue;
    if (parsed.via !== undefined && parsed.via !== "ship") continue;
    const ts = typeof parsed.timestamp === "string" ? parsed.timestamp.trim() : "";
    const tsMs = parseIsoUtcMsStrict(ts);
    if (tsMs !== null && (earliestTsMs === null || tsMs < earliestTsMs)) earliestTsMs = tsMs;

    const skill = typeof parsed.skill === "string" ? parsed.skill.trim() : "";
    if (skill !== "review" && !VOICE_SKILLS.has(skill)) continue;

    const head = typeof parsed.commit_full === "string" && SHA40_RE.test(parsed.commit_full.trim())
      ? parsed.commit_full.trim().toLowerCase()
      : "";
    const tree = typeof parsed.tree === "string" && SHA40_RE.test(parsed.tree.trim())
      ? parsed.tree.trim().toLowerCase()
      : "";
    const binding = isPlainObj(parsed.review_binding) ? parsed.review_binding : null;
    const bindingState = typeof binding?.state === "string" ? binding.state.trim().toLowerCase() : null;
    const startWtree = typeof binding?.start_wtree === "string" ? binding.start_wtree.trim().toLowerCase() : null;
    const endWtree = typeof binding?.end_wtree === "string" ? binding.end_wtree.trim().toLowerCase() : null;
    const resolved = resolveAuthoritativeRowFindings(parsed, stateRoot, cwd);
    if (!resolved.ok) return { ok: false, reason: resolved.reason, rounds: [], earliestTsMs };

    const passNum = typeof parsed.pass === "number" && Number.isInteger(parsed.pass) && parsed.pass > 0 ? parsed.pass : null;
    if (skill === "review") {
      shipRounds.push({
        pass: passNum ?? shipRounds.length + 1,
        head,
        tree,
        timestamp: ts,
        completed: parsed.completed === true,
        bindingState,
        startWtree,
        endWtree,
        scopeDriftDetected: parsed.scope_drift_detected === true,
        status: String(parsed.status),
        findings: resolved.findings,
      });
    } else {
      voiceRows.push({ pass: passNum, head, tree, findings: resolved.findings });
    }
  }

  for (const v of voiceRows) {
    const target = [...shipRounds].reverse().find((r) =>
      (v.head && r.head === v.head && (!v.tree || r.tree === v.tree)) || (v.pass !== null && r.pass === v.pass),
    );
    if (target) target.findings.push(...v.findings);
  }

  return { ok: true, rounds: shipRounds, earliestTsMs };
}

function mapSeverity(raw: unknown): Severity | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (s === "critical" || s === "p0") return "critical";
  if (s === "high" || s === "p1") return "high";
  if (s === "medium" || s === "p2") return "medium";
  if (s === "low" || s === "p3") return "low";
  if (s === "informational" || s === "advisory" || s === "info" || s === "nit") return "advisory";
  return null;
}

function mapFindingEvidence(
  rawEv: unknown,
  roundHead: string,
  roundNumber: number,
  fallbackRef: string,
): { ok: true; evidence: Evidence | null } | { ok: false; reason: string } {
  if (rawEv === null) return { ok: true, evidence: null };
  if (rawEv === undefined) {
    return {
      ok: true,
      evidence: {
        revision_sha: roundHead,
        reproducer_type: "trace_or_diff_proof",
        reproducer_ref: fallbackRef,
        verification_receipt: `review-log:pass-${roundNumber}:${roundHead.slice(0, 12)}`,
      },
    };
  }
  if (!isPlainObj(rawEv)) return { ok: false, reason: "invalid_finding_evidence_shape" };
  const rawType = typeof rawEv.reproducer_type === "string" ? rawEv.reproducer_type.trim() : "";
  const mappedType: ReproducerType | null = rawType === "test_case"
    ? "failing_regression_test"
    : VALID_REPRO_TYPES.has(rawType as ReproducerType)
      ? (rawType as ReproducerType)
      : null;
  if (!mappedType) return { ok: false, reason: "invalid_evidence_reproducer_type" };
  const ref = typeof rawEv.reproducer_ref === "string" && rawEv.reproducer_ref.trim()
    ? rawEv.reproducer_ref.trim()
    : typeof rawEv.reference === "string" && rawEv.reference.trim()
      ? rawEv.reference.trim()
      : "";
  const revSha = typeof rawEv.revision_sha === "string" && rawEv.revision_sha.trim()
    ? rawEv.revision_sha.trim().toLowerCase()
    : roundHead;
  const receipt = typeof rawEv.verification_receipt === "string" && rawEv.verification_receipt.trim()
    ? rawEv.verification_receipt.trim()
    : `review-log:pass-${roundNumber}:${roundHead.slice(0, 12)}`;
  if (!ref) return { ok: true, evidence: null };
  return {
    ok: true,
    evidence: {
      revision_sha: revSha,
      reproducer_type: mappedType,
      reproducer_ref: ref,
      verification_receipt: receipt,
    },
  };
}

const SEV_ORDER: Record<Severity, number> = { advisory: 0, low: 1, medium: 2, high: 3, critical: 4 };
interface PrevOpenMeta { severity: Severity; ref: string; titleNorm: string; pathNorm: string; categoryNorm: string }

function normText(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, " ") : "";
}

function canonicalRootCauseKey(raw: Record<string, unknown>): string {
  for (const k of ["parent_root_cause_id", "split_from", "renamed_from", "previous_root_cause_id", "root_cause_id", "root_cause", "canonical_root_cause"] as const) {
    const v = raw[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  for (const k of ["fingerprint", "ledger_id", "id"] as const) {
    const v = raw[k];
    if (typeof v === "string" && v.trim() && v.trim() !== "?::") return v.trim();
  }
  const loc = normText(raw.path) || normText(raw.file);
  const label = normText(raw.category) || normText(raw.title) || normText(raw.summary);
  if (loc && loc !== "?" && label) return `${loc}::${label}`;
  return findingId(raw).trim();
}

function mapLogFindingsForRound(
  scanned: ScannedReviewRound,
  roundNumber: number,
  prevOpenIds: Map<string, PrevOpenMeta>,
  treeChangedFromPrev: boolean,
): { ok: true; findings: Finding[]; openMap: Map<string, PrevOpenMeta> } | { ok: false; reason: string } {
  const mapped: Finding[] = [];
  const seenIds = new Set<string>();
  const nextOpen = new Map<string, PrevOpenMeta>();
  const directIds = new Set<string>(scanned.findings.map((r) => canonicalRootCauseKey(r)));

  for (let idx = 0; idx < scanned.findings.length; idx += 1) {
    const raw = scanned.findings[idx]!;
    const sev = mapSeverity(raw.severity);
    const isBlocking = raw.blocking !== false && sev !== "advisory";
    let rootCauseId = canonicalRootCauseKey(raw);
    if (isBlocking && (!rootCauseId || rootCauseId === "?::")) return { ok: false, reason: "unlocated_blocking_finding" };
    if (!rootCauseId) rootCauseId = `advisory-${roundNumber}-${idx + 1}`;
    const titleNorm = normText(raw.summary) || normText(raw.title);
    const pathNorm = normText(raw.path) || normText(raw.file);
    const categoryNorm = normText(raw.category);
    if (isBlocking && !prevOpenIds.has(rootCauseId) && prevOpenIds.size > 0) {
      for (const [prevId, meta] of prevOpenIds.entries()) {
        if (directIds.has(prevId)) continue;
        if (titleNorm.length >= 8 && meta.titleNorm === titleNorm) { rootCauseId = prevId; break; }
      }
    }
    const rawSevLower = typeof raw.severity === "string" ? raw.severity.trim().replace(/^\[|\]$/g, "").toLowerCase() : "";
    const isAdvisorySev = rawSevLower === "informational" || rawSevLower === "advisory" || rawSevLower === "info" || rawSevLower === "nit";
    if (sev === null && !isAdvisorySev) {
      if (isBlocking) return { ok: false, reason: "unknown_blocking_severity" };
      continue;
    }
    if (!isBlocking || isAdvisorySev || sev === null) {
      mapped.push({
        finding_id: `r${roundNumber}-${rootCauseId}-${idx + 1}`,
        root_cause_id: rootCauseId,
        classification: "cosmetic_advisory",
        severity: "advisory",
        status: isOpenFinding(raw as Record<string, unknown>) ? "open" : "verified_closed",
        is_regression: false,
        evidence: null,
      });
      continue;
    }
    const action = typeof raw.action === "string" ? raw.action.trim().toLowerCase() : "";
    const statusStr = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "";
    const dispStr = typeof raw.disposition === "string" ? raw.disposition.trim().toLowerCase() : "";
    const isReopened = raw.reopened === true || statusStr === "reopened" || action === "reopened";
    const isReg = raw.is_regression === true || statusStr === "new_regression";
    const isExplicitClosed = action !== "open" && (
      action === "fixed" || action === "auto-fixed" || action === "closed" || action === "resolved"
      || statusStr === "verified_closed" || statusStr === "fixed" || statusStr === "closed" || statusStr === "resolved"
      || dispStr === "fixed" || dispStr === "resolved"
    );
    const isOpen = isReopened || isReg || action === "open" || (!isExplicitClosed && isOpenFinding(raw as Record<string, unknown>));
    const isClosed = !isOpen && isExplicitClosed;
    if (!isOpen && !isClosed) return { ok: false, reason: "ambiguous_finding_status" };
    if (isClosed && roundNumber > 1 && !treeChangedFromPrev && prevOpenIds.has(rootCauseId)) {
      return { ok: false, reason: "same_tree_closure_unverified" };
    }

    const fallbackRef = typeof raw.path === "string" && raw.path.trim() ? `${raw.path.trim()}:${raw.line ?? ""}` : rootCauseId;
    const evRes = mapFindingEvidence(raw.evidence, scanned.head, roundNumber, fallbackRef);
    if (!evRes.ok) return evRes;

    seenIds.add(rootCauseId);
    if (isOpen) {
      const prev = nextOpen.get(rootCauseId);
      const maxSev = prev && SEV_ORDER[prev.severity] > SEV_ORDER[sev] ? prev.severity : sev;
      nextOpen.set(rootCauseId, { severity: maxSev, ref: prev?.ref ?? fallbackRef, titleNorm: titleNorm || prev?.titleNorm || "", pathNorm: pathNorm || prev?.pathNorm || "", categoryNorm: categoryNorm || prev?.categoryNorm || "" });
    }
    const fid = typeof raw.finding_id === "string" && raw.finding_id.trim() ? raw.finding_id.trim() : `r${roundNumber}-${rootCauseId}-${idx + 1}`;
    mapped.push({
      finding_id: fid,
      root_cause_id: rootCauseId,
      classification: "substantive_blocker",
      severity: sev,
      status: isReopened ? "reopened" : isReg ? "new_regression" : isOpen ? "open" : "verified_closed",
      is_regression: isReg,
      evidence: evRes.evidence,
    });
  }

  // Implicit closure of prior open blockers ONLY when this verified full round reviewed a new committed tree
  if (roundNumber > 1 && treeChangedFromPrev) {
    for (const [rcId, prevInfo] of prevOpenIds.entries()) {
      if (seenIds.has(rcId)) continue;
      mapped.push({
        finding_id: `r${roundNumber}-closed-${rcId}`,
        root_cause_id: rcId,
        classification: "substantive_blocker",
        severity: prevInfo.severity,
        status: "verified_closed",
        is_regression: false,
        evidence: {
          revision_sha: scanned.head,
          reproducer_type: "trace_or_diff_proof",
          reproducer_ref: prevInfo.ref,
          verification_receipt: `review-log:pass-${roundNumber}:verified-full-clean-delta`,
        },
      });
    }
  }

  return { ok: true, findings: mapped, openMap: nextOpen };
}

function mergeMonotonicLineage(
  env: Env,
  summary: ShadowBranchSummary,
  ledger: ShadowBranchLedger,
  persistedState: Record<string, unknown> | null,
  earliestMs: number,
  nowMs: number,
  priorStopLocked: boolean,
  prNumber?: number | null,
): { ok: true; lineage: ObjectiveLineage } | { ok: false; reason: string } {
  const rawLin = persistedState && isPlainObj(persistedState.lineage) ? persistedState.lineage : null;
  const rawPreds = Array.isArray(rawLin?.predecessor_attempts) ? rawLin!.predecessor_attempts : [];
  const preds: PredecessorAttempt[] = [];
  for (const item of rawPreds) {
    if (!isPlainObj(item)) return { ok: false, reason: "invalid_predecessor_attempt" };
    const roundsUsed = typeof item.rounds_used === "number"
      ? item.rounds_used
      : typeof item.rounds_completed === "number"
        ? item.rounds_completed
        : NaN;
    const elapsedSec = typeof item.elapsed_wall_seconds === "number"
      ? item.elapsed_wall_seconds
      : typeof item.wall_time_seconds === "number"
        ? item.wall_time_seconds
        : 0;
    const revUsd = typeof item.review_cost_usd === "number"
      ? item.review_cost_usd
      : typeof item.cumulative_cost_usd === "number"
        ? item.cumulative_cost_usd
        : 0;
    const implUsd = typeof item.implementation_cost_usd === "number" ? item.implementation_cost_usd : 0;
    if (!Number.isInteger(roundsUsed) || roundsUsed < 0 || !Number.isFinite(elapsedSec) || elapsedSec < 0 || !Number.isFinite(revUsd) || revUsd < 0 || !Number.isFinite(implUsd) || implUsd < 0) {
      return { ok: false, reason: "invalid_predecessor_metrics" };
    }
    const prRef = typeof item.pr_ref === "string" && item.pr_ref.trim()
      ? item.pr_ref.trim()
      : typeof item.attempt_id === "string" && item.attempt_id.trim()
        ? item.attempt_id.trim()
        : `pred-${preds.length + 1}`;
    const preserved = Array.isArray(item.preserved_reproducers)
      ? item.preserved_reproducers.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const predHead = typeof item.head_sha === "string" && item.head_sha.trim()
      ? item.head_sha.trim().toLowerCase()
      : typeof item.terminal_head_sha === "string" && item.terminal_head_sha.trim()
        ? item.terminal_head_sha.trim().toLowerCase()
        : "0".repeat(40);
    const rawDisp = typeof item.disposition === "string" ? item.disposition.trim() : "implementation_rejected";
    const disposition: StopDisposition = rawDisp === "temporarily_blocked" || rawDisp === "objective_invalidated" ? rawDisp : "implementation_rejected";
    const stoppedAt = typeof item.stopped_at_utc === "string" && parseIsoUtcMsStrict(item.stopped_at_utc) !== null
      ? item.stopped_at_utc.trim()
      : new Date(Math.min(earliestMs, nowMs)).toISOString();
    preds.push({
      pr_ref: prRef,
      head_sha: predHead,
      rounds_used: roundsUsed,
      elapsed_wall_seconds: elapsedSec,
      review_cost_usd: revUsd,
      implementation_cost_usd: implUsd,
      disposition,
      preserved_reproducers: preserved,
      stopped_at_utc: stoppedAt,
    });
  }

  let inheritedReproducers: string[] | undefined;
  if (Array.isArray(rawLin?.inherited_reproducers)) {
    const out: string[] = [];
    for (const item of rawLin!.inherited_reproducers) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim());
      } else if (isPlainObj(item) && typeof item.id === "string" && item.id.trim()) {
        if (item.required === true && (item.present === false || item.passing === false)) {
          return { ok: false, reason: "missing_inherited_reproducers" };
        }
        out.push(item.id.trim());
      }
    }
    inheritedReproducers = out;
  }

  const rawStartMs = typeof rawLin?.objective_started_at_utc === "string" ? parseIsoUtcMsStrict(rawLin.objective_started_at_utc) : null;
  const startMs = rawStartMs !== null ? Math.min(earliestMs, rawStartMs) : earliestMs;
  const liveElapsedSec = Math.max(0, Math.round((nowMs - startMs) / 1000));
  const rawElapsedSec = typeof rawLin?.current_pr_elapsed_wall_seconds === "number" && Number.isFinite(rawLin.current_pr_elapsed_wall_seconds)
    ? Math.max(0, rawLin.current_pr_elapsed_wall_seconds)
    : 0;
  const parseErrors: string[] = [];
  const envCost = [
    parseEnvUsdStrict(env, "GSTACK_OBJECTIVE_LIST_COST_USD", parseErrors),
    parseEnvUsdStrict(env, "GSTACK_OBJECTIVE_COST_USD", parseErrors),
    parseEnvUsdStrict(env, "GSTACK_OBJECTIVE_CHARGED_COST_USD", parseErrors),
  ].filter((v): v is number => v !== null);
  if (parseErrors.length > 0) return { ok: false, reason: "invalid_cost_env" };

  const rawRevUsd = typeof rawLin?.current_pr_review_cost_usd === "number" && Number.isFinite(rawLin.current_pr_review_cost_usd) ? Math.max(0, rawLin.current_pr_review_cost_usd) : 0;
  const rawImplUsd = typeof rawLin?.current_pr_implementation_cost_usd === "number" && Number.isFinite(rawLin.current_pr_implementation_cost_usd) ? Math.max(0, rawLin.current_pr_implementation_cost_usd) : 0;
  const predCost = preds.reduce((a, p) => a + p.review_cost_usd + p.implementation_cost_usd, 0);
  const envTotal = envCost.length > 0 ? Math.max(...envCost) : 0;
  const shortfall = Math.max(0, envTotal - (predCost + rawRevUsd + rawImplUsd));

  const lineage: ObjectiveLineage = {
    objective_id: typeof rawLin?.objective_id === "string" && rawLin.objective_id.trim() ? rawLin.objective_id.trim() : `${summary.slug}:${summary.branch}`,
    owner_captain: typeof rawLin?.owner_captain === "string" && rawLin.owner_captain.trim() ? rawLin.owner_captain.trim() : "captain",
    current_pr_ref: prNumber != null ? `pr#${prNumber}` : typeof rawLin?.current_pr_ref === "string" && rawLin.current_pr_ref.trim() ? rawLin.current_pr_ref.trim() : `branch:${summary.branch}`,
    supersedes_ref: typeof rawLin?.supersedes_ref === "string" && rawLin.supersedes_ref.trim() ? rawLin.supersedes_ref.trim() : null,
    objective_started_at_utc: new Date(startMs).toISOString(),
    current_pr_elapsed_wall_seconds: Math.max(liveElapsedSec, rawElapsedSec),
    current_pr_review_cost_usd: rawRevUsd + shortfall,
    current_pr_implementation_cost_usd: rawImplUsd,
    predecessor_attempts: preds,
    material_redesign_declared: rawLin?.material_redesign_declared === true,
    material_redesign_rationale: typeof rawLin?.material_redesign_rationale === "string" ? rawLin.material_redesign_rationale : null,
    architectural_delta_summary: typeof rawLin?.architectural_delta_summary === "string" ? rawLin.architectural_delta_summary : null,
    inherited_reproducers: inheritedReproducers ?? [],
    prior_r171_stop_locked: priorStopLocked || rawLin?.prior_r171_stop_locked === true || ledger.external_prior_stop_locked === true,
    prior_stopped_attempt_exists: rawLin?.prior_stopped_attempt_exists === true || undefined,
    claimed_cumulative_rounds: typeof rawLin?.claimed_cumulative_rounds === "number" ? rawLin.claimed_cumulative_rounds : undefined,
  };
  return { ok: true, lineage };
}

function buildAuthoritativeSnapshots(
  cwd: string,
  env: Env,
  fixRecords: ShadowBranchRound[],
  scannedRounds: ScannedReviewRound[],
  initEarliestMs: number,
  nowMs: number,
  prRef: string,
  liveHead: string,
): { ok: true; snapshots: RoundSnapshot[]; prevHead: string; prevTree: string; earliestMs: number } | { ok: false; reason: string } {
  const matchedRows: ScannedReviewRound[] = [];
  const usedIdx = new Set<number>();
  for (const rec of fixRecords) {
    let foundIdx = -1;
    for (let i = scannedRounds.length - 1; i >= 0; i -= 1) {
      if (usedIdx.has(i)) continue;
      const cand = scannedRounds[i]!;
      if (cand.head === rec.head.toLowerCase() && cand.tree === rec.tree.toLowerCase()) { foundIdx = i; break; }
    }
    if (foundIdx < 0) return { ok: false, reason: "missing_authoritative_review_log_row" };
    usedIdx.add(foundIdx);
    matchedRows.push(scannedRounds[foundIdx]!);
  }
  const snapshots: RoundSnapshot[] = [];
  let prevOpen = new Map<string, PrevOpenMeta>();
  let prevHead = "";
  let prevTree = "";
  let earliestMs = initEarliestMs;
  for (let i = 0; i < matchedRows.length; i += 1) {
    const row = matchedRows[i]!;
    const rec = fixRecords[i]!;
    if (!row.completed || row.bindingState !== "verified") return { ok: false, reason: "unverified_review_binding" };
    if (!SHA40_RE.test(row.head) || !SHA40_RE.test(row.tree)) return { ok: false, reason: "invalid_round_commit_or_tree" };
    if (row.startWtree !== row.tree || row.endWtree !== row.tree) return { ok: false, reason: "review_binding_wtree_mismatch" };
    const gitTree = gitTreeOf(cwd, row.head, env);
    if (!gitTree || gitTree !== row.tree) return { ok: false, reason: "git_tree_mismatch" };
    if (i > 0 && !gitIsAncestor(cwd, prevHead, row.head, env)) return { ok: false, reason: "non_monotonic_git_ancestry" };
    const roundNumber = i + 1;
    const treeChanged = i > 0 && row.tree !== prevTree && row.head !== prevHead;
    const mapped = mapLogFindingsForRound(row, roundNumber, prevOpen, treeChanged);
    if (!mapped.ok) return { ok: false, reason: mapped.reason };
    const recStartMs = Date.parse(rec.started_at);
    if (Number.isFinite(recStartMs) && recStartMs < earliestMs) earliestMs = recStartMs;
    const evalTsMs = parseIsoUtcMsStrict(row.timestamp) ?? (Number.isFinite(Date.parse(rec.completed_at ?? "")) ? Date.parse(rec.completed_at!) : nowMs);
    if (evalTsMs > nowMs + 5_000) return { ok: false, reason: "future_round_timestamp" };
    snapshots.push({ round_number: roundNumber, pr_ref: prRef, evaluated_head_sha: row.head, evaluated_tree_sha: row.tree, evaluated_at_utc: new Date(evalTsMs).toISOString(), scope_drift_detected: row.scopeDriftDetected === true, findings: mapped.findings });
    prevOpen = mapped.openMap;
    prevHead = row.head;
    prevTree = row.tree;
  }
  if (!gitIsAncestor(cwd, prevHead, liveHead, env)) return { ok: false, reason: "live_head_not_descendant_of_reviewed_head" };
  return { ok: true, snapshots, prevHead, prevTree, earliestMs };
}

export function deriveAuthoritativeConvergenceInput(
  cwd: string,
  env: Env,
  args: {
    summary: ShadowBranchSummary;
    ledger: ShadowBranchLedger;
    persistedState: Record<string, unknown> | null;
    priorStopLocked: boolean;
    prNumber?: number | null;
    nowMs?: number;
  },
): AuthoritativeDerivationResult {
  const nowMs = args.nowMs ?? Date.now();
  const { summary, ledger } = args;
  const rev = summary.revision;
  if (rev.dirty || rev.wtree !== rev.tree) return { ok: false, reason: "working_tree_dirty" };
  if (summary.unconsumed_starts.length > 0) return { ok: false, reason: "unconsumed_review_starts" };

  const fixRecords = summary.records.filter((r) => !r.read_only);
  if (fixRecords.length !== summary.rounds || fixRecords.length < 2) {
    return { ok: false, reason: "authoritative_round_count_mismatch" };
  }
  if (fixRecords.some((r) => r.unlocated_blocking === true || (r.status !== "clean" && r.status !== "issues_found"))) {
    return { ok: false, reason: "incomplete_or_unlocated_round_record" };
  }

  const stateRoot = resolveStateRoot(env);
  const scan = scanAuthoritativeReviewLog(summary.review_log, stateRoot, cwd);
  if (!scan.ok) return { ok: false, reason: scan.reason };

  const snapRes = buildAuthoritativeSnapshots(cwd, env, fixRecords, scan.rounds, scan.earliestTsMs ?? nowMs, nowMs, args.prNumber != null ? `pr#${args.prNumber}` : `branch:${summary.branch}`, rev.head);
  if (!snapRes.ok) return snapRes;
  const { snapshots, prevHead, prevTree, earliestMs } = snapRes;

  const lineageRes = mergeMonotonicLineage(env, summary, ledger, args.persistedState, earliestMs, nowMs, args.priorStopLocked, args.prNumber);
  if (!lineageRes.ok) return { ok: false, reason: lineageRes.reason };

  const input: DecisionPointInput = {
    schema_version: CONVERGENCE_SCHEMA_VERSION,
    decision_timestamp_utc: new Date(nowMs).toISOString(),
    current_head_sha: prevHead,
    current_tree_sha: prevTree,
    lineage: lineageRes.lineage,
    rounds: snapshots,
    captain_authorization: null,
    ship_gates: {
      mandatory_reviews_complete: false,
      exact_final_code_verified: false,
      required_ci_green: false,
      hard_holds_clear: false,
      native_decisions_clear: false,
    },
    pilot_config: {
      pilot_enabled: true,
      toggle_env_var: CONVERGENCE_TOGGLE_ENV,
      max_rounds: null,
      max_cumulative_cost_usd: DEFAULT_MAX_CUMULATIVE_COST_USD,
      max_cumulative_elapsed_hours: DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS,
      rollback_state: { active: false, triggered_reasons: [] },
    },
  };

  // Re-clamp live costs cleanly against env
  const costErrors: string[] = [];
  const clamped = clampLiveCosts(input, env, costErrors);
  if (costErrors.length > 0) return { ok: false, reason: "invalid_cost_env" };
  input.lineage.current_pr_review_cost_usd = clamped.reviewUsd;
  input.lineage.current_pr_implementation_cost_usd = clamped.implUsd;

  return { ok: true, input, r4ApprovalId: null };
}
