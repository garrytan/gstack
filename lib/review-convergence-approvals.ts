/** Authoritative approval-mirror, findings resolution, and voice-row reconciliation helpers. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { branchKey } from "./approval-record";
import { findingId } from "./branch-review-starts";
import { deriveReviewStatus } from "./headless-artifacts";
import { stampGateFindings } from "./review-evidence";
import { isVerifiedOutsideDeferred } from "./review-outside-defer";
import { isGstackActor } from "./ruled-notes";
import { promoteCorroboratedStep9VoiceFindings, voiceClassFromLogRow } from "./review-convergence-voices";
import { resolveStateRoot } from "./state-root";
type Env = NodeJS.ProcessEnv;
import type { CaptainRoundAuthorization, Evidence, FindingSeverity as Severity, ReproducerType } from "./review-convergence-types";

export const FUTURE_CLOCK_SKEW_MS = 5_000;
export const MAX_APPROVAL_LEDGER_BYTES = 8 * 1024 * 1024;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const VALID_DECISIONS = new Set(["approved", "rejected", "revoked", "pending", "standing"]);
const DISALLOWED_ACTORS = new Set(["agent", "bot", "self", "gstack"]);

export interface ValidatedApprovalRow {
  id: string;
  scope: string;
  decision: "approved" | "rejected" | "revoked" | "pending" | "standing";
  actor: string;
  actor_id: string;
  rationale: string;
  recorded_at: string;
  recorded_at_ms: number;
  within_existing_authority: boolean;
  words_by?: string;
  branch?: string;
  source: string;
}

export interface R4MirrorVerificationResult {
  ok: boolean;
  authorized: boolean;
  approval: CaptainRoundAuthorization | null;
  approvalId: string | null;
  mirrorChecked: boolean;
  sourcesChecked: number;
  error?: string;
}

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

export function convergenceStatePath(env: Env, slug: string, branch: string): string {
  return path.join(resolveStateRoot(env), "projects", slug, "review-convergence", `${branchKey(branch)}.json`);
}

export function parseIsoUtcMsStrict(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!ISO_TZ_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function isContainedIn(rootDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isFixtureRoot(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const tmp = path.resolve(os.tmpdir());
  return isContainedIn(tmp, resolved) || resolved.startsWith("/tmp/");
}

function resolveDriveRoot(env: Env, stateRoot: string): string | null {
  const explicit = env.GSTACK_DRIVE_ROOT?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (isFixtureRoot(stateRoot) && !isFixtureRoot(resolved)) return null;
    return resolved;
  }
  const home = env.HOME?.trim() || os.homedir();
  if (!home) return null;
  const drive = path.join(path.resolve(home), ".capy", "drive");
  if (isFixtureRoot(stateRoot) && !isFixtureRoot(drive)) return null;
  return drive;
}

function checkRealDirNoSymlink(
  dirPath: string,
  containerRoot?: string,
): { ok: true; exists: boolean } | { ok: false; error: string } {
  if (containerRoot && !isContainedIn(containerRoot, dirPath)) {
    return { ok: false, error: `approval mirror directory escapes root: ${dirPath}` };
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { ok: true, exists: false };
    return { ok: false, error: `approval mirror directory unreadable: ${dirPath}` };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, error: `approval mirror directory is symlink or non-directory: ${dirPath}` };
  }
  if (containerRoot) {
    try {
      const realRoot = fs.realpathSync(containerRoot);
      const realDir = fs.realpathSync(dirPath);
      if (!isContainedIn(realRoot, realDir)) {
        return { ok: false, error: `approval mirror realpath escapes root: ${dirPath}` };
      }
    } catch {
      return { ok: false, error: `approval mirror realpath verification failed: ${dirPath}` };
    }
  }
  return { ok: true, exists: true };
}

function parseApprovalRow(obj: Record<string, unknown>, filePath: string): ValidatedApprovalRow | null {
  if (obj.schema_version !== 1) return null;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const scope = typeof obj.scope === "string" ? obj.scope.trim() : "";
  const rawDecision = typeof obj.decision === "string"
    ? obj.decision.trim().toLowerCase()
    : typeof obj.outcome === "string"
      ? obj.outcome.trim().toLowerCase()
      : "";
  const rawActor = typeof obj.actor === "string"
    ? obj.actor.trim()
    : typeof obj.by === "string"
      ? obj.by.trim()
      : "";
  const recordedAt = typeof obj.recorded_at === "string" ? obj.recorded_at.trim() : "";
  const recordedAtMs = parseIsoUtcMsStrict(recordedAt);
  if (!id || !scope || !VALID_DECISIONS.has(rawDecision) || !rawActor || recordedAtMs === null) {
    return null;
  }
  const actorId = typeof obj.actor_id === "string" && obj.actor_id.trim() ? obj.actor_id.trim() : rawActor;
  const rationale = typeof obj.rationale === "string" && obj.rationale.trim()
    ? obj.rationale.trim()
    : typeof obj.words === "string" && obj.words.trim()
      ? obj.words.trim()
      : `Verified ${rawActor} R4 authorization (${id})`;
  const wordsBy = typeof obj.words_by === "string" && obj.words_by.trim() ? obj.words_by.trim() : undefined;
  const branch = typeof obj.branch === "string" && obj.branch.trim() ? obj.branch.trim() : undefined;
  const within = obj.within_existing_authority === false ? false : true;
  return {
    id,
    scope,
    decision: rawDecision as ValidatedApprovalRow["decision"],
    actor: rawActor,
    actor_id: actorId,
    rationale,
    recorded_at: recordedAt,
    recorded_at_ms: recordedAtMs,
    within_existing_authority: within,
    words_by: wordsBy,
    branch,
    source: filePath,
  };
}

function parseApprovalLedgerFile(
  filePath: string,
  containerRoot?: string,
): { ok: true; rows: ValidatedApprovalRow[]; existed: boolean } | { ok: false; error: string } {
  if (containerRoot && !isContainedIn(containerRoot, filePath)) {
    return { ok: false, error: `approval ledger escapes root: ${filePath}` };
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { ok: true, rows: [], existed: false };
    }
    return { ok: false, error: `approval ledger unreadable: ${filePath}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: `approval ledger is symlink or non-file: ${filePath}` };
  }
  if (st.size > MAX_APPROVAL_LEDGER_BYTES) {
    return { ok: false, error: `approval ledger exceeds size ceiling: ${filePath}` };
  }
  if (containerRoot) {
    try {
      const realRoot = fs.realpathSync(containerRoot);
      const realFile = fs.realpathSync(filePath);
      if (!isContainedIn(realRoot, realFile)) {
        return { ok: false, error: `approval ledger realpath escapes root: ${filePath}` };
      }
    } catch {
      return { ok: false, error: `approval ledger realpath check failed: ${filePath}` };
    }
  }
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return { ok: false, error: `approval ledger read failed: ${filePath}` };
  }
  const rows: ValidatedApprovalRow[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: `malformed JSON in approval ledger: ${filePath}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `non-object row in approval ledger: ${filePath}` };
    }
    const row = parseApprovalRow(parsed as Record<string, unknown>, filePath);
    if (!row) {
      return { ok: false, error: `invalid or torn approval row in ${filePath}` };
    }
    rows.push(row);
  }
  return { ok: true, rows, existed: true };
}

function appendDirTargets(
  approvalsDir: string,
  container: string,
  slug: string | undefined,
  bKey: string,
  out: Array<{ file: string; container?: string }>,
): { ok: true } | { ok: false; error: string } {
  const dirCheck = checkRealDirNoSymlink(approvalsDir, container);
  if (!dirCheck.ok) return dirCheck;
  if (!dirCheck.exists) return { ok: true };
  out.push({ file: path.join(approvalsDir, "ledger.jsonl"), container });
  if (slug) {
    const slugDir = path.join(approvalsDir, slug);
    const slugCheck = checkRealDirNoSymlink(slugDir, approvalsDir);
    if (!slugCheck.ok) return slugCheck;
    if (slugCheck.exists) {
      out.push({ file: path.join(slugDir, `${bKey}.jsonl`), container });
    }
  }
  return { ok: true };
}

function collectMirrorLedgerTargets(
  env: Env,
  branch: string,
  slug?: string,
): { ok: true; targets: Array<{ file: string; container?: string }>; mirrorChecked: boolean } | { ok: false; error: string } {
  const targets: Array<{ file: string; container?: string }> = [];
  const stateRoot = resolveStateRoot(env);
  const bKey = branchKey(branch);

  const flatLocal = appendDirTargets(path.join(stateRoot, "approvals"), stateRoot, slug, bKey, targets);
  if (!flatLocal.ok) return flatLocal;

  if (slug) {
    const projApprovals = path.join(stateRoot, "projects", slug, "approvals");
    const projCheck = checkRealDirNoSymlink(projApprovals, stateRoot);
    if (!projCheck.ok) return projCheck;
    if (projCheck.exists) {
      targets.push({ file: path.join(projApprovals, `${bKey}.jsonl`), container: stateRoot });
      targets.push({ file: path.join(projApprovals, "ledger.jsonl"), container: stateRoot });
    }
  }

  const explicitDir = env.GSTACK_APPROVALS_DIR?.trim();
  if (explicitDir) {
    const resolvedExplicit = path.resolve(explicitDir);
    if (isFixtureRoot(stateRoot) && !isFixtureRoot(resolvedExplicit)) {
      return { ok: false, error: `GSTACK_APPROVALS_DIR escapes fixture temp root: ${resolvedExplicit}` };
    }
    const expRes = appendDirTargets(resolvedExplicit, resolvedExplicit, slug, bKey, targets);
    if (!expRes.ok) return expRes;
  }

  if (env.GSTACK_APPROVALS_MIRROR === "0") {
    return { ok: true, targets, mirrorChecked: false };
  }

  const driveRoot = resolveDriveRoot(env, stateRoot);
  if (!driveRoot) return { ok: true, targets, mirrorChecked: true };
  const driveCheck = checkRealDirNoSymlink(driveRoot);
  if (!driveCheck.ok) return driveCheck;
  if (!driveCheck.exists) return { ok: true, targets, mirrorChecked: true };

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(driveRoot, { withFileTypes: true });
  } catch {
    return { ok: false, error: `approval mirror drive root unreadable: ${driveRoot}` };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  let captainCount = 0;
  for (const entry of entries) {
    const isCaptain = entry.name.startsWith("captain-");
    const isProjectUser = entry.name.startsWith("project-user-");
    if (!isCaptain && !isProjectUser) continue;
    const scopeDir = path.join(driveRoot, entry.name);
    const scopeCheck = checkRealDirNoSymlink(scopeDir, driveRoot);
    if (!scopeCheck.ok) return scopeCheck;
    const approvalsDir = path.join(scopeDir, "approvals");
    const appCheck = checkRealDirNoSymlink(approvalsDir, scopeDir);
    if (!appCheck.ok) return appCheck;
    if (!appCheck.exists) continue;
    if (isCaptain) {
      captainCount += 1;
      if (captainCount > 1) {
        return { ok: false, error: `multiple captain-* approval mirrors present under ${driveRoot}` };
      }
    }
    const added = appendDirTargets(approvalsDir, scopeDir, slug, bKey, targets);
    if (!added.ok) return added;
  }

  return { ok: true, targets, mirrorChecked: true };
}

function matchesR4Scope(scope: string, branch: string, targetHeadSha: string): boolean {
  const parts = scope.trim().split(/\s+/);
  const headLower = targetHeadSha.toLowerCase();
  if (parts.length === 2 && parts[0] === "convergence_r4") {
    return parts[1]!.toLowerCase() === headLower;
  }
  if (parts.length === 3 && parts[0] === "convergence_r4") {
    return parts[1] === branch && parts[2]!.toLowerCase() === headLower;
  }
  return false;
}

function isAuthorizedActor(row: ValidatedApprovalRow): boolean {
  const actorLower = row.actor.trim().toLowerCase();
  if (!actorLower || DISALLOWED_ACTORS.has(actorLower) || isGstackActor(row.actor)) return false;
  if (isGstackActor(row.actor_id)) return false;
  if (row.words_by) return false;
  return true;
}

export function verifyR4ApprovalMirror(
  _cwd: string,
  env: Env,
  branch: string,
  targetHeadSha: string,
  opts: { nowMs?: number; slug?: string } = {},
): R4MirrorVerificationResult {
  if (!SHA40_RE.test(targetHeadSha)) {
    return { ok: false, authorized: false, approval: null, approvalId: null, mirrorChecked: false, sourcesChecked: 0, error: "invalid_target_head_sha" };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const discovered = collectMirrorLedgerTargets(env, branch, opts.slug);
  if (!discovered.ok) {
    return { ok: false, authorized: false, approval: null, approvalId: null, mirrorChecked: true, sourcesChecked: 0, error: discovered.error };
  }

  const seenFiles = new Set<string>();
  const matching: ValidatedApprovalRow[] = [];
  let sourcesChecked = 0;
  for (const target of discovered.targets) {
    const resolvedFile = path.resolve(target.file);
    if (seenFiles.has(resolvedFile)) continue;
    seenFiles.add(resolvedFile);
    const parsed = parseApprovalLedgerFile(target.file, target.container);
    if (!parsed.ok) {
      return {
        ok: false,
        authorized: false,
        approval: null,
        approvalId: null,
        mirrorChecked: discovered.mirrorChecked,
        sourcesChecked,
        error: parsed.error,
      };
    }
    if (parsed.existed) sourcesChecked += 1;
    for (const row of parsed.rows) {
      if (row.branch && row.branch !== branch) continue;
      if (!matchesR4Scope(row.scope, branch, targetHeadSha)) continue;
      if (row.recorded_at_ms > nowMs + FUTURE_CLOCK_SKEW_MS) continue;
      matching.push(row);
    }
  }

  if (matching.length === 0) {
    return { ok: true, authorized: false, approval: null, approvalId: null, mirrorChecked: discovered.mirrorChecked, sourcesChecked };
  }

  const decisionOrder = (d: ValidatedApprovalRow["decision"]): number => (d === "approved" ? 0 : 1);
  matching.sort((a, b) => {
    if (a.recorded_at_ms !== b.recorded_at_ms) return a.recorded_at_ms - b.recorded_at_ms;
    const dDiff = decisionOrder(a.decision) - decisionOrder(b.decision);
    if (dDiff !== 0) return dDiff;
    return a.id.localeCompare(b.id);
  });

  const latest = matching[matching.length - 1]!;
  if (latest.decision !== "approved" || !isAuthorizedActor(latest) || !latest.within_existing_authority) {
    return { ok: true, authorized: false, approval: null, approvalId: null, mirrorChecked: discovered.mirrorChecked, sourcesChecked };
  }

  return {
    ok: true,
    authorized: true,
    approvalId: latest.id,
    mirrorChecked: discovered.mirrorChecked,
    sourcesChecked,
    approval: {
      captain_id: latest.actor_id,
      authorized_for_round: 4,
      rationale: latest.rationale,
      within_existing_authority: latest.within_existing_authority,
      authorized_at_utc: new Date(latest.recorded_at_ms).toISOString(),
      target_head_sha: targetHeadSha.toLowerCase(),
    },
  };
}

const MAX_FINDINGS_FILE_BYTES = 8 * 1024 * 1024;
const DERIVED_CHECK_KEYS = ["status", "issues_found", "findings_open", "unresolved", "critical_gaps", "findings_total"] as const;
const NUMERIC_COUNT_KEYS = ["issues_found", "issues_open", "findings_open", "findings_fixed", "unresolved", "critical", "critical_gaps", "informational", "findings_total", "blocking_count"] as const;
const VALID_REPRO_TYPES = new Set<ReproducerType>(["failing_regression_test", "deterministic_command", "trace_or_diff_proof", "none"]);
const GATE_STAMP_KINDS = new Set(["unattended", "spawned", "headless"]);

function isPlainObjLocal(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isContainedLocal(rootDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function normText(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, " ") : "";
}

const hasGateField = (item: Record<string, unknown>): boolean => (item.gate !== undefined && item.gate !== null && item.gate !== "" && item.gate !== false) || (item.gate_id !== undefined && item.gate_id !== null && item.gate_id !== "" && item.gate_id !== false);
function matchDerivedFindings(
  row: Record<string, unknown>,
  findings: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> | null {
  const rawKind = typeof row.session_kind === "string" ? row.session_kind.trim().toLowerCase() : undefined;
  if (rawKind !== undefined && !GATE_STAMP_KINDS.has(rawKind)) return null;
  const kind = (rawKind ?? "unattended") as "unattended" | "spawned" | "headless";
  const stamped = findings.map((r) => {
    const copy = { ...r };
    if (hasGateField(copy)) { copy.actor = kind; copy.action = "open"; delete copy.reason; }
    return copy;
  });
  stampGateFindings(stamped, kind);
  const derivedStamped = deriveReviewStatus(stamped) as unknown as Record<string, unknown>;
  if (DERIVED_CHECK_KEYS.every((k) => row[k] === undefined || row[k] === derivedStamped[k])) return stamped;
  return null;
}

const VERIFIED_CLOSED_DISPOSITIONS = new Set(["resolved", "fixed"]);

export function resolveFindingBlockingAndSeverity(item: Record<string, unknown>): { isBlocking: boolean; severity: Severity | null } {
  const rawTrim = typeof item.severity === "string" ? item.severity.trim().replace(/^\[|\]$/g, "") : "";
  const rawLow = rawTrim.toLowerCase();
  const isExplicitP0 = rawLow === "p0" || (rawLow === "critical" && rawTrim !== "CRITICAL");
  if (isExplicitP0) return { isBlocking: true, severity: "critical" };
  const mapped = mapSeverity(item.severity, item.severity_tier);
  if (mapped === "critical") return { isBlocking: true, severity: "critical" };
  const isRawCrit = rawLow === "critical", hasGate = hasGateField(item);
  const bad = (v: unknown) => v !== undefined && v !== null && (typeof v !== "string" || !v.trim()), openT = (v: unknown) => typeof v === "string" && ["open", "reopened", "new_regression", "unresolved", "rejected"].includes(v.trim().toLowerCase());
  const openOrBad = item.reopened === true || item.is_regression === true || bad(item.action) || bad(item.status) || bad(item.disposition) || openT(item.action) || openT(item.status) || openT(item.disposition);
  const explicitBlocking = mapped === null || item.blocking === true || (item.blocking !== undefined && item.blocking !== null && typeof item.blocking !== "boolean") || hasGate || isRawCrit || openOrBad;
  const isBlocking = explicitBlocking || (item.blocking !== false && mapped !== "advisory" && mapped !== "low");
  const severity: Severity | null = isRawCrit && mapped === "advisory" ? "high" : (isBlocking && mapped === "advisory" ? "medium" : mapped);
  return { isBlocking, severity };
}

export interface ReconcileRoundLike {
  pass: number; head: string; tree: string; bindingState: string | null; startWtree: string | null; endWtree: string | null;
  readOnly?: boolean; scopeDriftDetected?: boolean; riskEscalationDetected?: boolean; completedVoices?: Set<string>; findings: Array<Record<string, unknown>>;
}
export interface ReconcileVoiceLike {
  skill: string; idx: number; pass: number | null; head: string; tree: string;
  bindingState: string | null; startWtree: string | null; endWtree: string | null;
  source?: string | null; phase?: string | null; outsideProvider?: string | null; outsideStatus?: string | null; completed?: boolean | null;
  scopeDriftDetected?: boolean; riskEscalationDetected?: boolean; findings?: Array<Record<string, unknown>>;
}

export function reconcileScannedVoiceRows(shipRounds: ReconcileRoundLike[], voiceRows: ReconcileVoiceLike[], unavailableVoices: ReconcileVoiceLike[]): { ok: true } | { ok: false; reason: string } {
  const evalTreeOf = (x: { bindingState: string | null; startWtree: string | null; tree: string }, isVoice: boolean): string =>
    x.bindingState === "changed" && x.startWtree ? x.startWtree : (isVoice ? (x.startWtree || x.tree) : x.tree);
  const laterRoundOwnsTree = (idx: number, treeSha: string) => shipRounds.some((o, j) => j > idx && !o.readOnly && evalTreeOf(o, false) === treeSha);
  const matchesRound = (r: ReconcileRoundLike, idx: number, v: ReconcileVoiceLike, allowEnd: boolean): boolean => {
    if (v.pass !== null && r.pass !== v.pass) return false;
    const rEval = evalTreeOf(r, false), vEval = evalTreeOf(v, true);
    if (vEval && rEval) {
      if (vEval === rEval) return v.head && r.head && r.bindingState !== "changed" && v.bindingState !== "changed" ? v.head === r.head : true;
      return allowEnd && r.bindingState === "changed" && r.endWtree === vEval && !laterRoundOwnsTree(idx, vEval);
    }
    if (v.head && r.head && r.bindingState !== "changed") return v.head === r.head;
    return !v.head && !v.tree && !v.startWtree && v.pass !== null && r.pass === v.pass;
  };
  const isNativeSrc = (s?: string | null) => s === "in-host" || s === "claude";
  const isOutsideVoice = (v: ReconcileVoiceLike) => !isNativeSrc(v.source) && (v.skill === "codex-review" || Boolean(v.source) || Boolean(v.outsideProvider) || Boolean(v.outsideStatus));
  const sameChannel = (uv: ReconcileVoiceLike, v: ReconcileVoiceLike) => {
    if (v.skill !== uv.skill || v.completed === false || v.bindingState === "uncaptured") return false;
    const uvOut = isOutsideVoice(uv), vOut = isOutsideVoice(v);
    if (uvOut !== vOut) return false;
    if (vOut && (v.source === "none" || (v.outsideStatus ? v.outsideStatus !== "completed" : Boolean(uv.outsideStatus)))) return false;
    if (vOut && uv.outsideProvider && v.outsideProvider && uv.outsideProvider !== v.outsideProvider) return false;
    if (!uvOut && (uv.source ? uv.source !== v.source : Boolean(v.source))) return false;
    return !(uv.phase && v.phase && uv.phase !== v.phase);
  };
  for (const uv of unavailableVoices) {
    const uvFixHits = shipRounds.map((r, i) => ({ r, i })).filter(({ r, i }) => !r.readOnly && matchesRound(r, i, uv, true));
    if (uvFixHits.length === 0 && shipRounds.some((r, i) => r.readOnly && matchesRound(r, i, uv, false))) continue;
    const uvTree = evalTreeOf(uv, true);
    const superseded = voiceRows.some((v) => v.idx > uv.idx && sameChannel(uv, v) && (uvFixHits.length > 0 ? uvFixHits.some(({ r, i }) => matchesRound(r, i, v, true)) : (Boolean(uvTree && evalTreeOf(v, true) === uvTree) && shipRounds.some((r, i) => !r.readOnly && matchesRound(r, i, v, true)))));
    if (!superseded) return { ok: false, reason: "unavailable_authoritative_voice_row" };
  }
  for (const v of voiceRows) {
    const hits = shipRounds.filter((r, i) => !r.readOnly && matchesRound(r, i, v, true));
    if (hits.length === 0) {
      if (shipRounds.some((r, i) => r.readOnly && matchesRound(r, i, v, false))) continue;
      return { ok: false, reason: "unmatched_authoritative_voice_row" };
    }
    const vc = voiceClassFromLogRow(v);
    for (const target of hits) {
      (target.completedVoices ??= new Set(["step9"])).add(vc);
      if (v.findings) { promoteCorroboratedStep9VoiceFindings(target.findings, v.findings, vc, canonicalRootCauseKey); target.findings.push(...v.findings.map((f) => ({ ...f, _voice_class: vc }))); }
      if (v.scopeDriftDetected) target.scopeDriftDetected = true;
      if (v.riskEscalationDetected) target.riskEscalationDetected = true;
    }
  }
  return { ok: true };
}

export function classifyFindingOpenState(item: Record<string, unknown>, outsideDiff?: (p: string) => boolean): { isOpen: boolean; isClosed: boolean; isReopened: boolean; isReg: boolean } {
  const bad = (v: unknown) => v !== undefined && v !== null && (typeof v !== "string" || !v.trim());
  const act = typeof item.action === "string" ? item.action.trim().toLowerCase() : "", st = typeof item.status === "string" ? item.status.trim().toLowerCase() : "", disp = typeof item.disposition === "string" ? item.disposition.trim().toLowerCase() : "";
  const isReopened = item.reopened === true || st === "reopened" || act === "reopened", isReg = item.is_regression === true || st === "new_regression";
  if (bad(item.action) || bad(item.status) || bad(item.disposition)) return { isOpen: true, isClosed: false, isReopened, isReg };
  const explicitOpen = st === "open" || act === "open" || disp === "open";
  const inPassUnverifiedFix = act === "auto-fixed" || act === "fixed";
  const hasGate = hasGateField(item);
  const stClosed = st === "verified_closed" || st === "closed" || st === "resolved" || st === "fixed";
  const isRestoredGate = act === "restored" && typeof item.gate === "string" && item.gate.trim().length > 0 && item.actor === "interactive" && (!disp || VERIFIED_CLOSED_DISPOSITIONS.has(disp)) && (!st || stClosed);
  if (hasGate) return { isOpen: !(!isReopened && !isReg && isRestoredGate), isClosed: !isReopened && !isReg && isRestoredGate, isReopened, isReg };
  const isOutsideDef = act === "deferred" && (!disp || disp === "deferred") && (!st || st === "deferred") && isVerifiedOutsideDeferred(item, outsideDiff);
  const allClosed = (Boolean(st) || Boolean(disp) || Boolean(act)) && (!st || stClosed) && (!disp || VERIFIED_CLOSED_DISPOSITIONS.has(disp)) && (!act || act === "closed" || act === "resolved");
  const isClosed = !isReopened && !isReg && !explicitOpen && !inPassUnverifiedFix && (allClosed || isOutsideDef);
  return { isOpen: !isClosed, isClosed, isReopened, isReg };
}

export function isValidSkippedVoiceRow(row: Record<string, unknown>): boolean {
  if (row.scope_drift_detected === true || row.risk_escalation_detected === true) return false;
  if (typeof row.findings_file === "string" && row.findings_file.trim().length > 0) return false;
  if (row.findings !== undefined && (!Array.isArray(row.findings) || row.findings.length > 0)) return false;
  return NUMERIC_COUNT_KEYS.every((k) => row[k] === undefined || row[k] === 0);
}

function validateClaimedInlineFindings(row: Record<string, unknown>, list: Array<Record<string, unknown>>): boolean {
  let recordedTotal = 0;
  let openTotal = 0;
  let openBlocking = 0;
  let allCrit = 0;
  let openCrit = 0;
  for (const item of list) {
    const isOpen = classifyFindingOpenState(item).isOpen;
    const hasRec = isOpen
      || (typeof item.disposition === "string" && item.disposition.trim().length > 0)
      || (typeof item.action === "string" && item.action.trim().length > 0)
      || (typeof item.status === "string" && item.status.trim().length > 0);
    if (hasRec) recordedTotal += 1;
    const { isBlocking, severity } = resolveFindingBlockingAndSeverity(item);
    const rawTrim = typeof item.severity === "string" ? item.severity.trim().replace(/^\[|\]$/g, "") : "";
    const isCrit = severity === "critical" || rawTrim === "CRITICAL" || rawTrim.toLowerCase() === "p0";
    if (isCrit) allCrit += 1;
    if (!isOpen) continue;
    openTotal += 1;
    if (!isBlocking) continue;
    openBlocking += 1;
    if (isCrit) openCrit += 1;
  }
  if (typeof row.findings_total === "number" && row.findings_total > list.length) return false;
  if (typeof row.issues_found === "number" && row.issues_found > recordedTotal) return false;
  if (typeof row.findings_open === "number" && row.findings_open > openTotal) return false;
  if (typeof row.unresolved === "number" && row.unresolved > openTotal) return false;
  if (typeof row.blocking_count === "number" && row.blocking_count > openBlocking) return false;
  if (typeof row.critical === "number" && row.critical > allCrit) return false;
  if (typeof row.critical_gaps === "number" && row.critical_gaps > openCrit) return false;
  const rowStatus = String(row.status).trim().toLowerCase();
  if (rowStatus !== "clean" && rowStatus !== "passed" && recordedTotal === 0) return false;
  return true;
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
  if (row.findings_file !== undefined && row.findings_file !== null) {
    if (typeof row.findings_file !== "string" || !row.findings_file.trim()) return { ok: false, reason: "findings_file_invalid" };
    if (row.status_source !== "derived") return { ok: false, reason: "findings_file_not_derived" };
    if (Array.isArray(row.findings) && row.findings.length > 0) return { ok: false, reason: "hybrid_derived_findings_row" };
    const rawFp = row.findings_file.trim();
    const isAbs = path.isAbsolute(rawFp);
    const filePath = isAbs ? path.resolve(rawFp) : path.resolve(cwd, rawFp);
    const allowedRoots = isAbs ? [stateRoot, cwd, os.tmpdir()] : [cwd];
    if (!allowedRoots.some((r) => isContainedLocal(r, filePath))) return { ok: false, reason: "findings_file_escapes_roots" };
    let st: fs.Stats;
    try { st = fs.lstatSync(filePath); } catch { return { ok: false, reason: "findings_file_unreadable" }; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FINDINGS_FILE_BYTES) return { ok: false, reason: "findings_file_symlink_or_oversize" };
    try {
      const real = fs.realpathSync(filePath);
      if (!allowedRoots.some((r) => { try { return isContainedLocal(fs.realpathSync(r), real); } catch { return false; } })) return { ok: false, reason: "findings_file_escapes_roots" };
    } catch { return { ok: false, reason: "findings_file_unreadable" }; }
    let rawBuf: Buffer;
    try { rawBuf = fs.readFileSync(filePath); } catch { return { ok: false, reason: "findings_file_unreadable" }; }
    if (row.findings_sha256 !== undefined) {
      if (typeof row.findings_sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(row.findings_sha256.trim())) return { ok: false, reason: "findings_file_digest_invalid" };
      if (createHash("sha256").update(rawBuf).digest("hex") !== row.findings_sha256.trim().toLowerCase()) return { ok: false, reason: "findings_file_digest_mismatch" };
    }
    const rows: Array<Record<string, unknown>> = [];
    for (const line of rawBuf.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return { ok: false, reason: "findings_file_malformed" }; }
      if (!isPlainObjLocal(parsed)) return { ok: false, reason: "findings_file_malformed" };
      rows.push(parsed);
    }
    const matched = matchDerivedFindings(row, rows);
    if (!matched) return { ok: false, reason: "findings_file_derived_mismatch" };
    return { ok: true, findings: matched.map(({ _voice_class: _d1, voice_class: _d2, voice: _d3, ...rest }) => rest) };
  }
  if (row.findings_sha256 !== undefined && row.findings_sha256 !== null) return { ok: false, reason: "orphan_findings_sha256" };
  if (typeof row.findings === "number" && Number.isInteger(row.findings) && row.findings >= 0 && row.findings <= 200 && row.status_source !== "derived" && (row.via === null || row.via === undefined || row.via === "ship")) {
    const stLow = typeof row.status === "string" ? row.status.trim().toLowerCase() : "";
    const gateLow = typeof row.gate === "string" ? row.gate.trim().toLowerCase() : "";
    const critClaim = Math.max(Number(row.critical ?? 0), Number(row.critical_gaps ?? 0));
    const claimedMinOpen = Math.max(critClaim, Number(row.findings_open ?? 0), Number(row.issues_open ?? 0), Number(row.unresolved ?? 0), Number(row.blocking_count ?? 0));
    const fixed = typeof row.findings_fixed === "number" && Number.isInteger(row.findings_fixed) && row.findings_fixed >= 0 ? Math.min(row.findings_fixed, row.findings) : 0;
    const openCount = row.findings - fixed;
    const hasBlockingClaim = claimedMinOpen > 0 || Number(row.issues_found ?? 0) > 0 || Number(row.findings_total ?? 0) > 0;
    const isCleanScalar = !hasBlockingClaim && (stLow === "clean" || stLow === "passed" || (stLow === "completed" && (gateLow === "passed" || row.converged === true)));
    if (isCleanScalar) return { ok: true, findings: [] };
    if (row.via !== "ship" && (row.skill === undefined || row.skill === "review") && openCount > 0 && openCount >= claimedMinOpen && critClaim <= openCount) return { ok: true, findings: Array.from({ length: openCount }, (_, i) => ({ finding_id: `legacy-preupgrade-${i + 1}`, root_cause_id: `legacy-preupgrade-finding-${i + 1}`, path: "legacy-preupgrade", severity: i < critClaim ? "critical" : "high", blocking: true, status: "open", action: "open", _legacy_scalar: true, summary: `legacy pre-upgrade blocking finding #${i + 1}` })) };
  } else if (row.findings !== undefined) {
    if (!Array.isArray(row.findings)) return { ok: false, reason: "review_row_findings_not_array" };
    const list: Array<Record<string, unknown>> = [];
    for (const item of row.findings) {
      if (!isPlainObjLocal(item)) return { ok: false, reason: "review_row_finding_not_object" };
      const { _voice_class: _d1, voice_class: _d2, voice: _d3, ...clean } = item;
      list.push(clean);
    }
    if (list.length > 0) {
      if (row.status_source === "derived") {
        const matched = matchDerivedFindings(row, list);
        if (!matched) return { ok: false, reason: "review_row_derived_mismatch" };
        return { ok: true, findings: matched };
      }
      if (!validateClaimedInlineFindings(row, list)) return { ok: false, reason: "review_row_claimed_counts_mismatch" };
      return { ok: true, findings: list };
    }
  }
  if (row.status_source === "derived") {
    const matched = matchDerivedFindings(row, []);
    if (!matched) return { ok: false, reason: "review_row_derived_mismatch" };
  }
  const claimedOpen = Number(row.issues_found ?? 0) > 0 || Number(row.issues_open ?? 0) > 0 || Number(row.findings_open ?? 0) > 0 || Number(row.unresolved ?? 0) > 0 || Number(row.critical ?? 0) > 0 || Number(row.critical_gaps ?? 0) > 0 || Number(row.findings_total ?? 0) > 0 || Number(row.blocking_count ?? 0) > 0
    || (typeof row.status !== "string" || !["clean", "passed"].includes(row.status.trim().toLowerCase()));
  if (claimedOpen) return { ok: false, reason: "review_row_missing_findings_payload" };
  return { ok: true, findings: [] };
}

export function mapSeverity(raw: unknown, tierOverride?: unknown): Severity | null {
  if (tierOverride !== undefined && tierOverride !== null) {
    if (typeof tierOverride !== "string" || !tierOverride.trim()) return null;
    const t = tierOverride.trim().replace(/^\[|\]$/g, "").toLowerCase();
    if (t === "critical" || t === "p0") return "critical";
    if (t === "high" || t === "p1") return "high";
    if (t === "medium" || t === "p2") return "medium";
    if (t === "low" || t === "p3") return "low";
    if (t === "informational" || t === "advisory" || t === "info" || t === "nit" || t === "minor" || t === "non_blocking" || t === "non-blocking") return "advisory";
    return null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (trimmed === "CRITICAL") return "high";
  const s = trimmed.toLowerCase();
  if (s === "critical" || s === "p0") return "critical";
  if (s === "high" || s === "p1") return "high";
  if (s === "medium" || s === "p2") return "medium";
  if (s === "low" || s === "p3") return "low";
  if (s === "informational" || s === "advisory" || s === "info" || s === "nit" || s === "minor" || s === "non_blocking" || s === "non-blocking") return "advisory";
  return null;
}

export function mapFindingEvidence(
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
  if (!isPlainObjLocal(rawEv)) return { ok: false, reason: "invalid_finding_evidence_shape" };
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

export function canonicalRootCauseKey(raw: Record<string, unknown>): string {
  if (typeof raw.defect_fingerprint === "string" && raw.defect_fingerprint.trim()) {
    return `fp:${raw.defect_fingerprint.trim().toLowerCase()}`;
  }
  for (const k of [
    "replaces_root_cause_id",
    "parent_root_cause_id",
    "split_from",
    "renamed_from",
    "previous_root_cause_id",
    "root_cause_id",
    "root_cause",
    "canonical_root_cause",
  ] as const) {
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

