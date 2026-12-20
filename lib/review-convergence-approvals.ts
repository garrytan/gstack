/** Authoritative approval-mirror, findings resolution, and voice-row reconciliation helpers. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { branchKey } from "./approval-record";
import { classifyFindingOpenState, findingId, mapSeverity, resolveAuthoritativeRowFindings, resolveFindingBlockingAndSeverity } from "./review-finding-state";
import { isAuthoritativeForChannel, isLabOriginatedRecord, validateApprovalSchemaVersion } from "./lab-provenance";
import { isGstackActor } from "./ruled-notes";
import { promoteCorroboratedStep9VoiceFindings, voiceClassFromLogRow } from "./review-convergence-voices";
import { resolveStateRoot } from "./state-root";
type Env = NodeJS.ProcessEnv;
import type { CaptainRoundAuthorization, Evidence, ReproducerType } from "./review-convergence-types";
export { classifyFindingOpenState, mapSeverity, resolveAuthoritativeRowFindings, resolveFindingBlockingAndSeverity };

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
  branch?: string; tool_channel?: "stable" | "lab";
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
    id, scope, decision: rawDecision as ValidatedApprovalRow["decision"],
    actor: rawActor, actor_id: actorId, rationale,
    recorded_at: recordedAt, recorded_at_ms: recordedAtMs,
    within_existing_authority: within, words_by: wordsBy,
    branch, tool_channel: isLabOriginatedRecord(obj) ? "lab" : undefined, source: filePath,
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
    const sv = validateApprovalSchemaVersion(parsed as Record<string, unknown>, filePath);
    if (!sv.ok) return { ok: false, error: sv.error };
    const row = parseApprovalRow(parsed as Record<string, unknown>, filePath);
    if (!row) return { ok: false, error: `invalid or torn approval row in ${filePath}` };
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

function matchesRoundAuthScope(scope: string, branch: string, targetHeadSha: string, round: number): boolean {
  const parts = scope.trim().split(/\s+/);
  const headLower = targetHeadSha.toLowerCase();
  const roundTag = `convergence_r${round}`;
  if (parts.length === 2 && parts[0] === roundTag) return parts[1]!.toLowerCase() === headLower;
  if (parts.length === 3 && parts[0] === roundTag) return parts[1] === branch && parts[2]!.toLowerCase() === headLower;
  if (parts[0] === "convergence_rescope") {
    const roundTok = (t: string) => t === String(round) || t.toLowerCase() === `r${round}`;
    if (parts.length === 3 && roundTok(parts[1]!)) return parts[2]!.toLowerCase() === headLower;
    if (parts.length === 4 && parts[1] === branch && roundTok(parts[2]!)) return parts[3]!.toLowerCase() === headLower;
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

export function verifyCaptainRoundAuthorizationMirror(
  _cwd: string,
  env: Env,
  branch: string,
  targetHeadSha: string,
  round: number,
  opts: { nowMs?: number; slug?: string } = {},
): R4MirrorVerificationResult {
  if (!SHA40_RE.test(targetHeadSha) || !Number.isInteger(round) || round < 3) {
    return { ok: false, authorized: false, approval: null, approvalId: null, mirrorChecked: false, sourcesChecked: 0, error: SHA40_RE.test(targetHeadSha) ? "invalid_authorized_round" : "invalid_target_head_sha" };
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
      if (!isAuthoritativeForChannel(row, env)) continue;
      if (row.branch && row.branch !== branch) continue;
      if (!matchesRoundAuthScope(row.scope, branch, targetHeadSha, round)) continue;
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
      authorized_for_round: round,
      rationale: latest.rationale,
      within_existing_authority: latest.within_existing_authority,
      authorized_at_utc: new Date(latest.recorded_at_ms).toISOString(),
      target_head_sha: targetHeadSha.toLowerCase(),
    },
  };
}

export function verifyR4ApprovalMirror(
  cwd: string,
  env: Env,
  branch: string,
  targetHeadSha: string,
  opts: { nowMs?: number; slug?: string } = {},
): R4MirrorVerificationResult {
  return verifyCaptainRoundAuthorizationMirror(cwd, env, branch, targetHeadSha, 4, opts);
}

const NUMERIC_COUNT_KEYS = ["issues_found", "issues_open", "findings_open", "findings_fixed", "unresolved", "critical", "critical_gaps", "informational", "findings_total", "blocking_count"] as const;
const VALID_REPRO_TYPES = new Set<ReproducerType>(["failing_regression_test", "deterministic_command", "trace_or_diff_proof", "none"]);

function isPlainObjLocal(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function normText(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, " ") : "";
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

export function reconcileScannedVoiceRows(shipRounds: ReconcileRoundLike[], voiceRows: ReconcileVoiceLike[], unavailableVoices: ReconcileVoiceLike[], opts?: { isStrictAncestor?: (ancestor: string, descendant: string) => boolean }): { ok: true } | { ok: false; reason: string } {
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
    const uvHead = (uv.head || uvFixHits.at(-1)?.r.head || "").toLowerCase();
    const uvMaxIdx = uvFixHits.length > 0 ? Math.max(...uvFixHits.map(({ i }) => i)) : -1;
    const supersededByDescendant = (v: ReconcileVoiceLike): boolean => shipRounds.some((r, i) => {
      if (r.readOnly || !matchesRound(r, i, v, true)) return false;
      const rHead = r.head.toLowerCase(), rTree = evalTreeOf(r, false);
      if (!uvHead || !rHead || uvHead === rHead || !uvTree || !rTree || uvTree === rTree) return false;
      return opts?.isStrictAncestor ? opts.isStrictAncestor(uvHead, rHead) : (uvMaxIdx >= 0 && i > uvMaxIdx);
    });
    const superseded = voiceRows.some((v) => v.idx > uv.idx && sameChannel(uv, v) && (
      (uvFixHits.length > 0 ? uvFixHits.some(({ r, i }) => matchesRound(r, i, v, true)) : (Boolean(uvTree && evalTreeOf(v, true) === uvTree) && shipRounds.some((r, i) => !r.readOnly && matchesRound(r, i, v, true))))
      || supersededByDescendant(v)
    ));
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

export function isValidSkippedVoiceRow(row: Record<string, unknown>): boolean {
  if (row.scope_drift_detected === true || row.risk_escalation_detected === true) return false;
  if (typeof row.findings_file === "string" && row.findings_file.trim().length > 0) return false;
  if (row.findings !== undefined && (!Array.isArray(row.findings) || row.findings.length > 0)) return false;
  return NUMERIC_COUNT_KEYS.every((k) => row[k] === undefined || row[k] === 0);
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

