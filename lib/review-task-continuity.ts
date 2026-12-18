/**
 * review-task-continuity — thin cryptographically verified cross-branch lineage
 * binding that reuses existing predecessor evidence files (review-rounds,
 * reviews.jsonl, review-convergence, approvals) directly without duplicating
 * review ledgers.
 *
 * Design invariant:
 *   Review history follows proven work identity, while shipping approval remains
 *   bound to the evidence it actually verified.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey, type Env } from './approval-record';
import { readVersionedSlugCache, sanitizeSlug, slugFromEnvironment } from './bin-context';
import {
  classifyReviewLogRowStatus, findingId, readShipReviewRows,
  rowHasAnonymousOpenBlocker, rowOpenBlockers, withLedgerFileLock,
} from './branch-review-starts';
import { gateKey, readGateDispositions } from './gate-dispositions';
import { isAuthoritativeForChannel, stampToolProvenance, type ToolChannel } from './lab-provenance';
import { remoteSlug } from './remote-identity';
import { convergenceStatePath, isSafePathUnderProjects } from './review-convergence-approvals';
import { isPermanentStopLock } from './review-stop-policy';
import { readRuledNotes, shiftedFinding } from './ruled-notes';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { resolveBaseBranch } from './ship-policy';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

const SHA40_RE = /^[0-9a-f]{40}$/i;
const SHA64_RE = /^[0-9a-f]{64}$/i;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_CONTINUITY_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DEP_SCAN_FILES = 4000;
const MAX_DEP_FILE_BYTES = 256 * 1024;
const DELTA_SCOPED_MAX_LINES = 500;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rb|sh|bash)$/i;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const GATE_RISK_PATH_RE = /^(?:\.github\/|\.gstack\/|bin\/gstack-ship-|lib\/ship-policy|lib\/approval-)/;

export type TaskHoldKind = 'ship_hold' | 'stop_owner_hold';
export interface TaskHoldRecord {
  kind: TaskHoldKind; active: boolean; reason: string; set_by: string; set_at: string;
  cleared_at?: string; cleared_by?: string; hold_sha256: string;
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}
export interface TaskTestReceipt {
  id: string; command: string; status: 'pass' | 'fail';
  head: string; tree: string; merge_base: string; diff_sha256: string;
  recorded_at: string; receipt_sha256: string;
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}
export interface ExactHeadApprovalRecord {
  approval_id: string; scope: string; approved_head: string; approved_tree: string;
  approved_by: string; approved_at: string; approval_sha256: string;
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}
export interface TaskContinuityCosts {
  review_cost_usd: number; implementation_cost_usd: number; total_cost_usd: number; elapsed_wall_seconds: number;
}
export interface TaskSnapshotRound {
  id: string; round_kind: 'full' | 'scoped'; source: 'dispatch' | 'review-log' | 'stop' | 'receipt';
  run?: string; pass_id?: string; head: string; tree: string; wtree?: string; base?: string;
  started_at: string; completed_at?: string; status: 'in_progress' | 'clean' | 'issues_found' | 'stopped';
  blocking_open: string[]; unlocated_blocking?: true; ruled_certifiable?: true; evidence_paths: string[];
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}
export interface TaskSourceDigests {
  ledger_rel: string; ledger_sha256: string | null;
  review_log_rel: string; review_log_sha256: string | null;
  convergence_rel: string; convergence_sha256: string | null;
  approvals_rel: string; approvals_sha256: string | null;
}
/** Thin verifiable pointer to a predecessor branch's existing evidence files (no duplicated round ledger). */
export interface TaskSnapshotPointer {
  snapshot_id: string; branch: string; head: string; tree: string; wtree: string;
  base_ref: string; merge_base: string; diff_sha256: string;
  source_digests: TaskSourceDigests; cost_hints?: TaskContinuityCosts;
  captured_at: string; snapshot_digest: string;
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}
export interface TaskBranchTransition {
  transition_id: string; task_id: string; from_branch: string; to_branch: string;
  snapshot_id: string; snapshot_digest: string;
  from_head: string; from_tree: string; from_merge_base: string; from_diff_sha256: string;
  to_head_at_bind: string; to_tree_at_bind: string; to_merge_base_at_bind: string; to_diff_sha256_at_bind: string;
  recorded_at: string; lineage_digest: string;
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}
export interface TaskContinuityRecord {
  v: 1; task_id: string; slug: string; created_at: string; updated_at: string;
  snapshots: TaskSnapshotPointer[]; transitions: TaskBranchTransition[];
  test_receipts: TaskTestReceipt[]; holds: TaskHoldRecord[]; exact_head_approvals: ExactHeadApprovalRecord[];
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}
export interface BranchContinuityBinding {
  v: 1; slug: string; branch: string; task_id: string; transition_id: string;
  snapshot_id: string; lineage_digest: string; bound_at: string; binding_sha256: string;
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}
export interface TaskContinuityDelta {
  base_moved: boolean; predecessor_is_ancestor: boolean;
  changed_files: string[]; affected_dependencies: string[]; affected_tests: string[];
  delta_lines: number; touched_gate_or_risk: boolean;
}
export interface CarriedTaskHistory {
  rounds: number; full: number; scoped: number; records: TaskSnapshotRound[];
  review_log_path: string; ledger_path: string;
  findings_total: number; findings_closed: number; unresolved_blockers: string[];
  unlocated_blocking: boolean; latest_status: 'clean' | 'issues_found' | 'stopped' | 'in_progress' | 'none';
  costs: TaskContinuityCosts; test_receipts: TaskTestReceipt[]; permanent_stop_locked: boolean;
}
export interface TaskContinuityEvaluation {
  status: 'none' | 'verified_unchanged' | 'verified_changed' | 'ambiguous_fail_closed';
  reason: string; task_id: string | null; predecessor_branch: string | null;
  predecessor_head: string | null; predecessor_tree: string | null; predecessor_merge_base: string | null;
  current_branch: string; current_head: string; current_tree: string;
  current_merge_base: string | null; current_diff_sha256: string | null;
  exact_head_matches: boolean; exact_content_matches: boolean;
  carried_history: CarriedTaskHistory | null; delta: TaskContinuityDelta | null;
  active_holds: { ship_hold: TaskHoldRecord | null; stop_owner_hold: TaskHoldRecord | null; blocking_dispatch: boolean; blocking_ship: boolean };
  exact_head_approval: { present: boolean; valid: boolean; approved_head: string | null; approved_tree: string | null; approval_id: string | null; requires_refresh: boolean; reason: string };
  mandatory_fresh_checks: { required: boolean; test_receipts_fresh: boolean; missing_or_stale_receipts: string[]; required_checks: string[] };
  decision: { review_action: 'reuse_verified_review' | 'verify_delta' | 'full_review_required' | 'blocked_by_hold'; gratuitous_full_review_avoided: boolean; approval_transferred: boolean; ship_allowed: boolean };
}
interface GitRevSnapshot { head: string; tree: string; wtree: string; dirty: boolean; branch: string; slug: string; }

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
function canonicalValue(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(canonicalValue);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v as Record<string, unknown>).sort()) {
    const val = (v as Record<string, unknown>)[k];
    if (val !== undefined) out[k] = canonicalValue(val);
  }
  return out;
}
const canonicalJson = (v: unknown): string => JSON.stringify(canonicalValue(v));
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
function gitOut(cwd: string, args: string[], timeout = 15_000): string | null {
  const r = spawnSync('git', ['--no-replace-objects', ...args], { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, env: GIT_ENV });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}
function gitRawOut(cwd: string, args: string[], timeout = 20_000): Buffer | null {
  const r = spawnSync('git', ['--no-replace-objects', ...args], { cwd, timeout, maxBuffer: 64 * 1024 * 1024, env: GIT_ENV });
  return r.status === 0 && Buffer.isBuffer(r.stdout) ? r.stdout : null;
}
function gitIsAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  if (!SHA40_RE.test(ancestor) || !SHA40_RE.test(descendant)) return false;
  if (ancestor.toLowerCase() === descendant.toLowerCase()) return true;
  return spawnSync('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, descendant], { cwd, encoding: 'utf8', timeout: 15_000, env: GIT_ENV }).status === 0;
}

const sanitizeReviewBranch = (branch: string) => sanitizeSlug(branch.replace(/\//g, '-')) || 'unknown';
export const isValidTaskId = (taskId: string | undefined): taskId is string => typeof taskId === 'string' && TASK_ID_RE.test(taskId);
export const taskKey = (taskId: string): string => `${sanitizeSlug(taskId).slice(0, 40) || 'task'}-${sha256(taskId).slice(0, 12)}`;

function resolveSlug(cwd: string, env: Env): string {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  if (envSlug && envSlug !== '.' && envSlug !== '..') return envSlug;
  const cached = readVersionedSlugCache(resolveStateRoot(env), cwd, { scope: 'repository' });
  if (cached && cached !== '.' && cached !== '..') return cached;
  const origin = gitOut(cwd, ['remote', 'get-url', 'origin']);
  if (origin) { const rs = remoteSlug(origin); if (rs && rs !== '.' && rs !== '..' && !rs.includes('/')) return rs; }
  const common = gitOut(cwd, ['rev-parse', '--git-common-dir']);
  if (common) {
    const abs = path.resolve(cwd, common);
    if (path.basename(abs) === '.git') { const b = sanitizeSlug(path.basename(path.dirname(abs))); if (b && b !== '.' && b !== '..') return b; }
  }
  return sanitizeSlug(path.basename(gitOut(cwd, ['rev-parse', '--show-toplevel']) || cwd)) || 'unknown';
}
const claimSlugForWrite = (cwd: string, env: Env): string => {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  return (envSlug && envSlug !== '.' && envSlug !== '..') ? envSlug : (slugFromEnvironment(resolveStateRoot(env), cwd, { scope: 'repository' }) || resolveSlug(cwd, env));
};
function resolveBranchName(cwd: string, explicitBranch?: string): string {
  if (explicitBranch?.trim()) return explicitBranch.trim();
  const sym = gitOut(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (sym) return sym;
  const head = gitOut(cwd, ['rev-parse', 'HEAD']);
  return head ? `detached-${head.slice(0, 12).toLowerCase()}` : 'unknown';
}
function readWorkingTreeSha(cwd: string, env: Env, headTree: string): string {
  const clean = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd, encoding: 'utf8', timeout: 10_000, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } });
  if (clean.status === 0 && !(clean.stdout ?? '').trim()) return headTree;
  const tmpDir = fs.mkdtempSync(path.join(env.TMPDIR || os.tmpdir(), 'gstack-cont-wtree-'));
  try {
    if (process.platform !== 'win32') { try { fs.chmodSync(tmpDir, 0o700); } catch { return 'dirty'; } }
    const r = runScriptSync(path.join(BIN_DIR, 'gstack-wtree'), ['--review'], { cwd, encoding: 'utf8', timeout: 30_000, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GSTACK_WTREE_OBJECT_DIR: tmpDir } });
    const out = (r.stdout ?? '').trim().toLowerCase();
    return r.status === 0 && SHA40_RE.test(out) ? out : 'dirty';
  } finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
}
function readGitRev(cwd: string, env: Env, explicitBranch?: string, targetRef?: string): GitRevSnapshot | null {
  const ref = targetRef ?? 'HEAD';
  const head = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.toLowerCase();
  const tree = head ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() : null;
  if (!head || !tree || !SHA40_RE.test(head) || !SHA40_RE.test(tree)) return null;
  const wtree = (!targetRef || targetRef === 'HEAD') ? readWorkingTreeSha(cwd, env, tree) : tree;
  return { head, tree, wtree, dirty: wtree !== tree, branch: resolveBranchName(cwd, explicitBranch), slug: resolveSlug(cwd, env) };
}
function resolveMergeBase(cwd: string, baseRef: string, targetHead: string): string | null {
  for (const ref of baseRef.startsWith('origin/') ? [baseRef, baseRef.slice(7)] : [baseRef, `origin/${baseRef}`]) {
    const mb = gitOut(cwd, ['merge-base', ref, targetHead])?.toLowerCase();
    if (mb && SHA40_RE.test(mb)) return mb;
  }
  return null;
}
export function computeCanonicalDiffSha256(cwd: string, mergeBase: string, head: string, headTree: string): string | null {
  if (!SHA40_RE.test(mergeBase) || !SHA40_RE.test(head) || !SHA40_RE.test(headTree)) return null;
  const nameStatus = gitRawOut(cwd, ['diff', '--name-status', '--no-renames', mergeBase, head]);
  const patch = gitRawOut(cwd, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-renames', mergeBase, head]);
  if (!nameStatus || !patch) return null;
  return createHash('sha256').update(`v1\0${mergeBase.toLowerCase()}\0${headTree.toLowerCase()}\0`).update(nameStatus).update('\0').update(patch).digest('hex');
}
function continuityPaths(env: Env, slug: string) {
  const stateRoot = resolveStateRoot(env);
  const projectDir = path.join(stateRoot, 'projects', slug);
  const root = path.join(projectDir, 'review-continuity');
  return {
    stateRoot, projectDir, root,
    tasksDir: path.join(root, 'tasks'),
    branchesDir: path.join(root, 'branches'),
    taskFile: (taskId: string) => path.join(root, 'tasks', `${taskKey(taskId)}.json`),
    branchFile: (branch: string) => path.join(root, 'branches', `${branchKey(branch)}.json`),
    branchSnapshotFile: (branch: string) => path.join(root, 'branch-snapshots', `${branchKey(branch)}.json`),
  };
}
function readSafeFileBytes(stateRoot: string, filePath: string): { ok: true; bytes: Buffer } | { ok: false; missing?: true; reason: string } {
  if (!isSafePathUnderProjects(stateRoot, filePath)) return { ok: false, reason: 'unsafe_continuity_path' };
  let st: fs.Stats;
  try { st = fs.lstatSync(filePath); } catch (e: unknown) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { ok: false, missing: true, reason: 'missing' } : { ok: false, reason: 'unreadable_file' };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONTINUITY_FILE_BYTES) return { ok: false, reason: 'symlink_or_oversize_file' };
  try { return { ok: true, bytes: fs.readFileSync(filePath) }; } catch { return { ok: false, reason: 'read_error' }; }
}
function readSafeJson<T>(stateRoot: string, filePath: string): { ok: true; data: T } | { ok: false; missing?: true; reason: string } {
  const raw = readSafeFileBytes(stateRoot, filePath);
  if (!raw.ok) return raw;
  try {
    const parsed = JSON.parse(raw.bytes.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ok: true, data: parsed as T } : { ok: false, reason: 'invalid_json_object' };
  } catch { return { ok: false, reason: 'corrupt_json' }; }
}
function writeSafeJsonAtomic(stateRoot: string, filePath: string, data: unknown): void {
  if (!isSafePathUnderProjects(stateRoot, filePath)) throw new Error(`continuity write path escapes projects root: ${filePath}`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

const hashSnapshotPayload = (s: Omit<TaskSnapshotPointer, 'snapshot_digest' | 'snapshot_id'>): string => sha256(canonicalJson(s));
const hashTransitionPayload = (t: Omit<TaskBranchTransition, 'lineage_digest' | 'transition_id'> & { slug: string }): string => sha256(canonicalJson(t));
const hashBindingPayload = (b: Omit<BranchContinuityBinding, 'binding_sha256'>): string => sha256(canonicalJson(b));
const hashReceiptPayload = (r: Omit<TaskTestReceipt, 'receipt_sha256'>, taskId: string): string => sha256(canonicalJson({ ...r, task_id: taskId }));
const hashHoldPayload = (h: Omit<TaskHoldRecord, 'hold_sha256'>, taskId: string): string => sha256(canonicalJson({ ...h, task_id: taskId }));
const hashApprovalPayload = (a: Omit<ExactHeadApprovalRecord, 'approval_sha256'>, taskId: string): string => sha256(canonicalJson({ ...a, task_id: taskId }));

function computeFileShaOrNull(stateRoot: string, filePath: string): { ok: true; sha: string | null } | { ok: false; reason: string } {
  const res = readSafeFileBytes(stateRoot, filePath);
  return res.ok ? { ok: true, sha: sha256(res.bytes) } : res.missing ? { ok: true, sha: null } : { ok: false, reason: res.reason };
}
function readPersistedCosts(stateRoot: string, slug: string, branch: string, hints?: TaskContinuityCosts): TaskContinuityCosts {
  const res = readSafeJson<Record<string, unknown>>(stateRoot, convergenceStatePath({ GSTACK_STATE_ROOT: stateRoot }, slug, branch));
  const lin = res.ok && res.data.lineage && typeof res.data.lineage === 'object' ? res.data.lineage as Record<string, unknown> : null;
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0;
  let reviewUsd = num(lin?.current_pr_review_cost_usd), implUsd = num(lin?.current_pr_implementation_cost_usd), elapsedSec = num(lin?.current_pr_elapsed_wall_seconds);
  for (const p of Array.isArray(lin?.predecessor_attempts) ? lin!.predecessor_attempts : []) {
    if (!p || typeof p !== 'object') continue;
    const rec = p as Record<string, unknown>;
    reviewUsd += num(rec.review_cost_usd); implUsd += num(rec.implementation_cost_usd); elapsedSec += num(rec.elapsed_wall_seconds);
  }
  const rUsd = Math.max(reviewUsd, hints?.review_cost_usd ?? 0), iUsd = Math.max(implUsd, hints?.implementation_cost_usd ?? 0);
  return { review_cost_usd: rUsd, implementation_cost_usd: iUsd, total_cost_usd: Number((rUsd + iUsd).toFixed(6)), elapsed_wall_seconds: Math.round(Math.max(elapsedSec, hints?.elapsed_wall_seconds ?? 0)) };
}
function computeSourceDigests(env: Env, slug: string, branch: string) {
  const stateRoot = resolveStateRoot(env);
  const projectDir = path.join(stateRoot, 'projects', slug);
  const ledgerRel = path.join('review-rounds', `${branchKey(branch)}.json`);
  const reviewLogRel = `${sanitizeReviewBranch(branch)}-reviews.jsonl`;
  const convergenceRel = path.join('review-convergence', `${branchKey(branch)}.json`);
  const approvalsRel = path.join('approvals', `${branchKey(branch)}.jsonl`);
  const [ledgerAbs, reviewLogAbs, convergenceAbs, approvalsAbs] = [ledgerRel, reviewLogRel, convergenceRel, approvalsRel].map(rel => path.join(projectDir, rel)) as [string, string, string, string];
  const [ledgerSha, logSha, convSha, apprSha] = [ledgerAbs, reviewLogAbs, convergenceAbs, approvalsAbs].map(p => computeFileShaOrNull(stateRoot, p)) as [ReturnType<typeof computeFileShaOrNull>, ReturnType<typeof computeFileShaOrNull>, ReturnType<typeof computeFileShaOrNull>, ReturnType<typeof computeFileShaOrNull>];
  if (!ledgerSha.ok || !logSha.ok || !convSha.ok || !apprSha.ok) throw new Error('predecessor review artifact failed safety check (symlink/oversize/unreadable)');
  return {
    stateRoot, ledgerAbs, reviewLogAbs, convergenceAbs, approvalsAbs,
    digests: { ledger_rel: ledgerRel, ledger_sha256: ledgerSha.sha, review_log_rel: reviewLogRel, review_log_sha256: logSha.sha, convergence_rel: convergenceRel, convergence_sha256: convSha.sha, approvals_rel: approvalsRel, approvals_sha256: apprSha.sha } satisfies TaskSourceDigests,
  };
}
function readLivePredecessorEvidence(cwd: string, env: Env, slug: string, branch: string, baseRef: string, targetHead: string, hints?: TaskContinuityCosts) {
  const { stateRoot, ledgerAbs, reviewLogAbs, digests } = computeSourceDigests(env, slug, branch);
  const ledgerSha = { sha: digests.ledger_sha256 }, logSha = { sha: digests.review_log_sha256 }, apprSha = { sha: digests.approvals_sha256 };

  const ledgerJson = ledgerSha.sha ? readSafeJson<Record<string, unknown>>(stateRoot, ledgerAbs) : null;
  const rawRounds = ledgerJson?.ok && Array.isArray(ledgerJson.data.rounds) ? (ledgerJson.data.rounds as TaskSnapshotRound[]).filter(r => isAuthoritativeForChannel(r, env)) : [];
  const rawStops = ledgerJson?.ok && Array.isArray(ledgerJson.data.stops) ? (ledgerJson.data.stops as Array<Record<string, unknown>>).filter(s => isAuthoritativeForChannel(s, env)) : [];
  const permanentStopLocked = Boolean((ledgerJson?.ok && ledgerJson.data.external_prior_stop_locked === true) || rawStops.some(s => isPermanentStopLock(s as Parameters<typeof isPermanentStopLock>[0])));
  const shipRows = logSha.sha ? readShipReviewRows(reviewLogAbs).filter(r => isAuthoritativeForChannel(r, env)) : [];

  const records: TaskSnapshotRound[] = rawRounds.map(r => ({ ...r, blocking_open: [...(r.blocking_open ?? [])], evidence_paths: [...(r.evidence_paths ?? [])] }));
  const covered = new Set(records.map(r => `${r.head.toLowerCase()}|${r.pass_id ?? ''}`));
  const allFindings = new Set<string>(), closedFindings = new Set<string>();
  let idx = 0;
  for (const row of shipRows) {
    idx++;
    const head = (typeof row.commit === 'string' && SHA40_RE.test(row.commit) ? row.commit : typeof row.head === 'string' && SHA40_RE.test(row.head) ? row.head : '').toLowerCase();
    const tree = head ? (gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() ?? '') : '';
    const wtree = typeof row.wtree === 'string' && SHA40_RE.test(row.wtree) ? row.wtree.toLowerCase() : tree || undefined;
    const passLabel = row.pass !== undefined ? `p${row.pass}` : `r${idx}`;
    const openBlockers = rowOpenBlockers(row);
    const classified = classifyReviewLogRowStatus(row, openBlockers);
    for (const f of Array.isArray(row.findings) ? row.findings : []) {
      if (!f || typeof f !== 'object') continue;
      const rec = f as Record<string, unknown>;
      const fid = findingId(rec) || String(rec.id ?? `finding-${allFindings.size + 1}`);
      allFindings.add(fid);
      const act = typeof rec.action === 'string' ? rec.action.toLowerCase() : '', st = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
      if (act === 'fixed' || act === 'resolved' || act === 'ruled' || st === 'fixed' || st === 'verified_closed') closedFindings.add(fid);
    }
    const key = `${head}|${passLabel}`;
    if (!covered.has(key)) {
      covered.add(key);
      const status: TaskSnapshotRound['status'] = classified === 'clean' ? 'clean' : classified === 'issues_found' ? 'issues_found' : row.completed === false ? 'in_progress' : 'issues_found';
      records.push({
        id: `log-${idx}-${sha256(`${head}:${passLabel}:${row.timestamp ?? ''}`).slice(0, 8)}`,
        round_kind: row.review_scope === 'scoped' ? 'scoped' : 'full', source: 'review-log', pass_id: passLabel,
        head: head || '0'.repeat(40), tree: tree || wtree || '0'.repeat(40), ...(wtree ? { wtree } : {}), base: baseRef,
        started_at: typeof row.timestamp === 'string' ? row.timestamp : new Date().toISOString(),
        ...(row.completed !== false ? { completed_at: typeof row.timestamp === 'string' ? row.timestamp : new Date().toISOString() } : {}),
        status, blocking_open: openBlockers, ...(rowHasAnonymousOpenBlocker(row) ? { unlocated_blocking: true as const } : {}), evidence_paths: [reviewLogAbs],
      });
    }
  }
  const completed = records.filter(r => r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped');
  const latestSub = completed.findLast(r => r.status === 'clean' || r.status === 'issues_found');
  const openSet = new Set<string>();
  if (latestSub && (latestSub.status !== 'clean' || latestSub.blocking_open.length > 0)) for (const b of latestSub.blocking_open) if (b && b !== '?::') openSet.add(b);
  for (let i = (latestSub ? completed.lastIndexOf(latestSub) + 1 : completed.length); i < completed.length; i++) {
    for (const b of completed[i]!.blocking_open) if (b && b !== '?::') openSet.add(b);
  }
  if (openSet.size > 0 && apprSha.sha) {
    const ruled = readRuledNotes(cwd, env, branch), gated = readGateDispositions(cwd, env, branch);
    for (const b of [...openSet]) {
      const closedByRule = ruled.some(n => gitIsAncestor(cwd, n.head, targetHead) && (n.finding === b || shiftedFinding(cwd, n.finding, n.head, targetHead) === b))
        || gated.some(d => gitIsAncestor(cwd, d.head, targetHead) && (d.finding === b || gateKey(d.finding, d.gate_id) === b));
      if (closedByRule) { openSet.delete(b); closedFindings.add(b); }
    }
  }
  const latestStatus: CarriedTaskHistory['latest_status'] = latestSub ? latestSub.status : (records.at(-1)?.status ?? 'none');
  return {
    records, rounds: records.length, full: records.filter(r => r.round_kind === 'full').length, scoped: records.filter(r => r.round_kind === 'scoped').length,
    ledgerAbs, reviewLogAbs, findings_total: allFindings.size, findings_closed: closedFindings.size,
    unresolved_blockers: [...openSet].sort(), unlocated_blocking: Boolean(latestSub?.unlocated_blocking),
    latest_status: latestStatus, ruled_dispositioned: Boolean((latestSub?.ruled_certifiable || apprSha.sha) && openSet.size === 0 && !latestSub?.unlocated_blocking && records.length > 0),
    costs: readPersistedCosts(stateRoot, slug, branch, hints), permanent_stop_locked: permanentStopLocked,
    source_digests: digests,
  };
}
function mutateTask<T>(cwd: string, env: Env, taskId: string, fn: (task: TaskContinuityRecord, paths: ReturnType<typeof continuityPaths>, slug: string) => T): { ok: true; value: T; taskFile: string } | { ok: false; error: string } {
  if (!isValidTaskId(taskId)) return { ok: false, error: `invalid task id: ${taskId}` };
  const slug = claimSlugForWrite(cwd, env);
  const paths = continuityPaths(env, slug);
  const taskFile = paths.taskFile(taskId);
  try {
    let out!: T;
    withLedgerFileLock(taskFile, () => {
      let task: TaskContinuityRecord;
      if (fs.existsSync(taskFile)) {
        const ex = readSafeJson<TaskContinuityRecord>(paths.stateRoot, taskFile);
        if (!ex.ok) throw new Error(`existing task continuity record is unreadable: ${ex.reason}`);
        if (ex.data.task_id !== taskId || ex.data.slug !== slug) throw new Error(`task continuity record mismatch for ${taskId}`);
        task = ex.data;
      } else {
        const now = new Date().toISOString();
        task = { v: 1, task_id: taskId, slug, created_at: now, updated_at: now, snapshots: [], transitions: [], test_receipts: [], holds: [], exact_head_approvals: [], ...stampToolProvenance(env) };
      }
      out = fn(task, paths, slug);
      task.updated_at = new Date().toISOString();
      writeSafeJsonAtomic(paths.stateRoot, taskFile, task);
    });
    return { ok: true, value: out, taskFile };
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}
export function captureBranchReviewSnapshot(
  cwd: string, env: Env = process.env,
  opts: { branch?: string; base?: string; targetRef?: string; reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number } = {},
): { ok: true; snapshot: TaskSnapshotPointer; slug: string; rounds: number } | { ok: false; error: string } {
  const rev = readGitRev(cwd, env, opts.branch, opts.targetRef);
  if (!rev) return { ok: false, error: 'unable to read git revision for continuity snapshot' };
  const baseRef = resolveBaseBranch(cwd, opts.base);
  const mergeBase = resolveMergeBase(cwd, baseRef, rev.head);
  if (!mergeBase) return { ok: false, error: `unable to resolve merge-base against ${baseRef}` };
  const diffSha = computeCanonicalDiffSha256(cwd, mergeBase, rev.head, rev.tree);
  if (!diffSha) return { ok: false, error: 'unable to compute canonical diff digest' };
  const slug = claimSlugForWrite(cwd, env);
  const paths = continuityPaths(env, slug);
  const hasHints = opts.reviewCostUsd !== undefined || opts.implCostUsd !== undefined || opts.elapsedWallSeconds !== undefined;
  const costHints: TaskContinuityCosts | undefined = hasHints ? {
    review_cost_usd: Math.max(0, opts.reviewCostUsd ?? 0), implementation_cost_usd: Math.max(0, opts.implCostUsd ?? 0),
    total_cost_usd: Number((Math.max(0, opts.reviewCostUsd ?? 0) + Math.max(0, opts.implCostUsd ?? 0)).toFixed(6)),
    elapsed_wall_seconds: Math.max(0, Math.round(opts.elapsedWallSeconds ?? 0)),
  } : undefined;
  let src: ReturnType<typeof computeSourceDigests>;
  try { src = computeSourceDigests(env, slug, rev.branch); }
  catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
  const hasArtifacts = Boolean(src.digests.review_log_sha256 || src.digests.ledger_sha256);
  const payload: Omit<TaskSnapshotPointer, 'snapshot_digest' | 'snapshot_id'> = {
    branch: rev.branch, head: rev.head, tree: rev.tree, wtree: rev.wtree, base_ref: baseRef, merge_base: mergeBase, diff_sha256: diffSha,
    source_digests: src.digests, ...(costHints ? { cost_hints: costHints } : {}), captured_at: new Date().toISOString(), ...stampToolProvenance(env),
  };
  const digest = hashSnapshotPayload(payload);
  const snapshot: TaskSnapshotPointer = { ...payload, snapshot_id: `snap-${digest.slice(0, 16)}`, snapshot_digest: digest };
  const snapFile = paths.branchSnapshotFile(rev.branch);
  withLedgerFileLock(snapFile, () => { writeSafeJsonAtomic(paths.stateRoot, snapFile, snapshot); });
  return { ok: true, snapshot, slug, rounds: hasArtifacts ? 1 : 0 };
}
export function autoCaptureBranchSnapshot(cwd: string, env: Env = process.env, opts: { branch?: string; base?: string } = {}): void {
  try {
    const res = captureBranchReviewSnapshot(cwd, env, opts);
    if (!res.ok || res.rounds === 0) return;
    const paths = continuityPaths(env, res.slug);
    const bRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, paths.branchFile(res.snapshot.branch));
    if (!bRes.ok || !isValidTaskId(bRes.data.task_id) || !fs.existsSync(paths.taskFile(bRes.data.task_id))) return;
    mutateTask(cwd, env, bRes.data.task_id, task => {
      if (!task.snapshots.some(s => s.snapshot_digest === res.snapshot.snapshot_digest)) task.snapshots.push(res.snapshot);
    });
  } catch {}
}
export function recordTaskSnapshot(cwd: string, env: Env = process.env, opts: { taskId: string; branch?: string; base?: string; reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number }) {
  const cap = captureBranchReviewSnapshot(cwd, env, opts);
  if (!cap.ok) return cap;
  const mut = mutateTask(cwd, env, opts.taskId, task => { task.snapshots.push(cap.snapshot); return cap.snapshot; });
  return mut.ok ? { ok: true as const, snapshot: mut.value, taskFile: mut.taskFile } : mut;
}
export function recordTaskTestReceipt(cwd: string, env: Env = process.env, opts: { taskId: string; base?: string; id?: string; command: string; status: 'pass' | 'fail' }) {
  if (!opts.command.trim()) return { ok: false as const, error: 'receipt command is required' };
  const rev = readGitRev(cwd, env);
  if (!rev) return { ok: false as const, error: 'unable to read git revision for test receipt' };
  if (opts.status === 'pass' && rev.dirty) return { ok: false as const, error: 'cannot record a passing test receipt on a dirty working tree' };
  const baseRef = resolveBaseBranch(cwd, opts.base);
  const mergeBase = resolveMergeBase(cwd, baseRef, rev.head);
  const diffSha = mergeBase ? computeCanonicalDiffSha256(cwd, mergeBase, rev.head, rev.tree) : null;
  if (!mergeBase || !diffSha) return { ok: false as const, error: `unable to resolve merge-base/diff against ${baseRef}` };
  const recordedAt = new Date().toISOString();
  const payload: Omit<TaskTestReceipt, 'receipt_sha256'> = {
    id: opts.id?.trim() || `receipt-${sha256(`${opts.command}:${rev.head}:${recordedAt}`).slice(0, 12)}`,
    command: opts.command.trim(), status: opts.status, head: rev.head, tree: rev.tree, merge_base: mergeBase, diff_sha256: diffSha,
    recorded_at: recordedAt, ...stampToolProvenance(env),
  };
  const receipt: TaskTestReceipt = { ...payload, receipt_sha256: hashReceiptPayload(payload, opts.taskId) };
  const mut = mutateTask(cwd, env, opts.taskId, task => { task.test_receipts.push(receipt); return receipt; });
  return mut.ok ? { ok: true as const, receipt: mut.value } : mut;
}
export function recordTaskHold(cwd: string, env: Env = process.env, opts: { taskId: string; kind: TaskHoldKind; reason: string; by: string; clear?: boolean }) {
  if (opts.kind !== 'ship_hold' && opts.kind !== 'stop_owner_hold') return { ok: false as const, error: `invalid hold kind: ${opts.kind}` };
  if (!opts.reason.trim() || !opts.by.trim()) return { ok: false as const, error: 'hold requires non-empty --reason and --by' };
  const now = new Date().toISOString();
  const payload: Omit<TaskHoldRecord, 'hold_sha256'> = {
    kind: opts.kind, active: !opts.clear, reason: opts.reason.trim(), set_by: opts.by.trim(), set_at: now,
    ...(opts.clear ? { cleared_at: now, cleared_by: opts.by.trim() } : {}), ...stampToolProvenance(env),
  };
  const hold: TaskHoldRecord = { ...payload, hold_sha256: hashHoldPayload(payload, opts.taskId) };
  const mut = mutateTask(cwd, env, opts.taskId, task => { task.holds.push(hold); return hold; });
  return mut.ok ? { ok: true as const, hold: mut.value } : mut;
}
export function recordExactHeadApproval(cwd: string, env: Env = process.env, opts: { taskId: string; approvalId?: string; scope: string; by: string }) {
  if (!opts.scope.trim() || !opts.by.trim()) return { ok: false as const, error: 'exact-head approval requires --scope and --by' };
  const rev = readGitRev(cwd, env);
  if (!rev) return { ok: false as const, error: 'unable to read git revision for approval' };
  if (rev.dirty) return { ok: false as const, error: 'exact-head approval requires a clean working tree' };
  const now = new Date().toISOString();
  const payload: Omit<ExactHeadApprovalRecord, 'approval_sha256'> = {
    approval_id: opts.approvalId?.trim() || `appr-${sha256(`${opts.taskId}:${rev.head}:${now}`).slice(0, 12)}`,
    scope: opts.scope.trim(), approved_head: rev.head, approved_tree: rev.tree, approved_by: opts.by.trim(), approved_at: now, ...stampToolProvenance(env),
  };
  const approval: ExactHeadApprovalRecord = { ...payload, approval_sha256: hashApprovalPayload(payload, opts.taskId) };
  const mut = mutateTask(cwd, env, opts.taskId, task => { task.exact_head_approvals.push(approval); return approval; });
  return mut.ok ? { ok: true as const, approval: mut.value } : mut;
}
function verifySnapshotIntegrity(cwd: string, env: Env, stateRoot: string, slug: string, snap: TaskSnapshotPointer): { ok: true } | { ok: false; reason: string } {
  if (!isAuthoritativeForChannel(snap, env)) return { ok: false, reason: 'lab_snapshot_non_authoritative' };
  if (!SHA64_RE.test(snap.snapshot_digest) || !SHA40_RE.test(snap.head) || !SHA40_RE.test(snap.tree) || !SHA40_RE.test(snap.merge_base) || !SHA64_RE.test(snap.diff_sha256)) return { ok: false, reason: 'malformed_snapshot_digests' };
  const { snapshot_digest: expectedDigest, snapshot_id: snapId, ...rest } = snap;
  const recomputed = hashSnapshotPayload(rest);
  if (recomputed !== expectedDigest || snapId !== `snap-${recomputed.slice(0, 16)}`) return { ok: false, reason: 'snapshot_digest_mismatch' };
  if (gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${snap.head}^{tree}`])?.toLowerCase() !== snap.tree) return { ok: false, reason: 'snapshot_git_commit_or_tree_mismatch' };
  if (computeCanonicalDiffSha256(cwd, snap.merge_base, snap.head, snap.tree) !== snap.diff_sha256) return { ok: false, reason: 'snapshot_diff_digest_mismatch' };
  const projectDir = path.join(stateRoot, 'projects', slug);
  for (const [rel, expectedSha, errCode] of [
    [snap.source_digests.review_log_rel, snap.source_digests.review_log_sha256, 'predecessor_review_log_digest_mismatch'],
    [snap.source_digests.ledger_rel, snap.source_digests.ledger_sha256, 'predecessor_ledger_digest_mismatch'],
    [snap.source_digests.convergence_rel, snap.source_digests.convergence_sha256, 'predecessor_convergence_digest_mismatch'],
    [snap.source_digests.approvals_rel, snap.source_digests.approvals_sha256, 'predecessor_approvals_digest_mismatch'],
  ] as const) {
    const live = computeFileShaOrNull(stateRoot, path.join(projectDir, rel));
    if (!live.ok || live.sha !== expectedSha) return { ok: false, reason: errCode };
  }
  if (!snap.source_digests.review_log_sha256 && !snap.source_digests.ledger_sha256) return { ok: false, reason: 'predecessor_snapshot_missing_source_artifacts' };
  return { ok: true };
}
function resolvePredecessorSnapshot(
  cwd: string, env: Env, task: TaskContinuityRecord, slug: string, fromBranch: string, baseRef: string,
  costs: { reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number },
): { ok: true; snapshot: TaskSnapshotPointer } | { ok: false; error: string } {
  const paths = continuityPaths(env, slug);
  const refHead = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${fromBranch}^{commit}`])?.toLowerCase() ?? null;
  const existing = [...task.snapshots].reverse().find(s => s.branch === fromBranch);
  if (existing && verifySnapshotIntegrity(cwd, env, paths.stateRoot, slug, existing).ok && (!refHead || refHead === existing.head)) return { ok: true, snapshot: existing };
  const autoRes = readSafeJson<TaskSnapshotPointer>(paths.stateRoot, paths.branchSnapshotFile(fromBranch));
  if (autoRes.ok && autoRes.data.branch === fromBranch && verifySnapshotIntegrity(cwd, env, paths.stateRoot, slug, autoRes.data).ok && (!refHead || refHead === autoRes.data.head)) {
    return { ok: true, snapshot: autoRes.data };
  }
  if (refHead) {
    const cap = captureBranchReviewSnapshot(cwd, env, { branch: fromBranch, base: baseRef, targetRef: `refs/heads/${fromBranch}`, ...costs });
    if (!cap.ok) return cap;
    if (cap.rounds === 0) return { ok: false, error: `predecessor branch ${fromBranch} has no verified review rounds to carry` };
    const verifiedLive = readLivePredecessorEvidence(cwd, env, slug, fromBranch, baseRef, cap.snapshot.head, cap.snapshot.cost_hints);
    return verifiedLive.rounds > 0 ? { ok: true, snapshot: cap.snapshot } : { ok: false, error: `predecessor branch ${fromBranch} has no verified review rounds to carry` };
  }
  return { ok: false, error: `no verified predecessor snapshot found for branch ${fromBranch}` };
}
export function recordTaskBranchTransition(
  cwd: string, env: Env = process.env,
  opts: { taskId: string; fromBranch: string; toBranch?: string; base?: string; reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number },
): { ok: true; transition: TaskBranchTransition; binding: BranchContinuityBinding } | { ok: false; error: string } {
  const fromBranch = opts.fromBranch.trim(), toBranch = resolveBranchName(cwd, opts.toBranch);
  if (!fromBranch || !toBranch || fromBranch === toBranch) return { ok: false, error: 'transition requires distinct non-empty --from and --to branches' };
  const targetRev = readGitRev(cwd, env, toBranch);
  if (!targetRev) return { ok: false, error: 'unable to read current git revision for transition target' };
  const baseRef = resolveBaseBranch(cwd, opts.base);
  const toMergeBase = resolveMergeBase(cwd, baseRef, targetRev.head);
  const toDiffSha = toMergeBase ? computeCanonicalDiffSha256(cwd, toMergeBase, targetRev.head, targetRev.tree) : null;
  if (!toMergeBase || !toDiffSha) return { ok: false, error: `unable to resolve merge-base/diff against ${baseRef}` };
  const mut = mutateTask(cwd, env, opts.taskId, (task, paths, slug) => {
    const bindingFile = paths.branchFile(toBranch);
    const existingBinding = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bindingFile);
    if (existingBinding.ok && existingBinding.data.task_id !== opts.taskId) throw new Error(`branch ${toBranch} is already bound to task ${existingBinding.data.task_id}`);
    const snapRes = resolvePredecessorSnapshot(cwd, env, task, slug, fromBranch, baseRef, opts);
    if (!snapRes.ok) throw new Error(snapRes.error);
    const snap = snapRes.snapshot;
    if (!task.snapshots.some(s => s.snapshot_id === snap.snapshot_id && s.snapshot_digest === snap.snapshot_digest)) task.snapshots.push(snap);
    const recordedAt = new Date().toISOString(), prov = stampToolProvenance(env);
    const transPayload: Omit<TaskBranchTransition, 'lineage_digest' | 'transition_id'> = {
      task_id: opts.taskId, from_branch: fromBranch, to_branch: toBranch, snapshot_id: snap.snapshot_id, snapshot_digest: snap.snapshot_digest,
      from_head: snap.head, from_tree: snap.tree, from_merge_base: snap.merge_base, from_diff_sha256: snap.diff_sha256,
      to_head_at_bind: targetRev.head, to_tree_at_bind: targetRev.tree, to_merge_base_at_bind: toMergeBase, to_diff_sha256_at_bind: toDiffSha,
      recorded_at: recordedAt, ...prov,
    };
    const lineageDigest = hashTransitionPayload({ ...transPayload, slug });
    const transition: TaskBranchTransition = { ...transPayload, transition_id: `tr-${lineageDigest.slice(0, 16)}`, lineage_digest: lineageDigest };
    task.transitions.push(transition);
    const bindPayload: Omit<BranchContinuityBinding, 'binding_sha256'> = {
      v: 1, slug, branch: toBranch, task_id: opts.taskId, transition_id: transition.transition_id,
      snapshot_id: snap.snapshot_id, lineage_digest: lineageDigest, bound_at: recordedAt, ...prov,
    };
    const binding: BranchContinuityBinding = { ...bindPayload, binding_sha256: hashBindingPayload(bindPayload) };
    writeSafeJsonAtomic(paths.stateRoot, bindingFile, binding);
    return { transition, binding };
  });
  return mut.ok ? { ok: true, ...mut.value } : mut;
}
function computeDeltaAndAffectedDependencies(cwd: string, snap: TaskSnapshotPointer, rev: GitRevSnapshot, currentMergeBase: string): TaskContinuityDelta {
  const baseMoved = currentMergeBase !== snap.merge_base, predIsAncestor = gitIsAncestor(cwd, snap.head, rev.head);
  const [diffFrom, diffTo] = predIsAncestor && !baseMoved ? [snap.head, rev.head] : [snap.tree, rev.tree];
  const changedSet = new Set<string>();
  for (const line of (gitOut(cwd, ['diff', '--name-only', '--no-renames', diffFrom, diffTo]) ?? '').split('\n')) if (line.trim()) changedSet.add(line.trim());
  if (rev.dirty) for (const line of (gitOut(cwd, ['status', '--porcelain', '--untracked-files=normal']) ?? '').split('\n')) if (line.slice(3).trim()) changedSet.add(line.slice(3).trim());
  let deltaLines = 0;
  for (const line of (gitOut(cwd, ['diff', '--numstat', '--no-renames', diffFrom, diffTo]) ?? '').split('\n')) {
    const [a, d] = line.split('\t');
    if (Number.isFinite(Number(a))) deltaLines += Number(a);
    if (Number.isFinite(Number(d))) deltaLines += Number(d);
  }
  if (rev.dirty && deltaLines === 0) deltaLines = Math.max(1, changedSet.size);
  const changedFiles = [...changedSet].sort();
  const trackedFiles = (gitOut(cwd, ['ls-files']) ?? '').split('\n').map(s => s.trim()).filter(Boolean);
  const trackedSet = new Set(trackedFiles);
  const reverseGraph = new Map<string, Set<string>>();
  const resolveImport = (importer: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null;
    const j = path.posix.normalize(path.posix.join(path.posix.dirname(importer), spec));
    for (const c of [j, `${j}.ts`, `${j}.tsx`, `${j}.js`, `${j}.jsx`, `${j}.mjs`, `${j}.cjs`, `${j}.mts`, `${j}/index.ts`, `${j}/index.tsx`, `${j}/index.js`]) if (trackedSet.has(c)) return c;
    return null;
  };
  let scanned = 0;
  for (const rel of trackedFiles) {
    if (scanned >= MAX_DEP_SCAN_FILES || !CODE_EXT_RE.test(rel)) continue;
    scanned++;
    try {
      const full = path.join(cwd, rel), st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_DEP_FILE_BYTES) continue;
      const content = fs.readFileSync(full, 'utf8');
      for (const re of [/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g, /\b(?:require|import)\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g]) {
        for (const m of content.matchAll(re)) {
          const target = m[1] ? resolveImport(rel, m[1]) : null;
          if (!target) continue;
          let callers = reverseGraph.get(target);
          if (!callers) { callers = new Set<string>(); reverseGraph.set(target, callers); }
          callers.add(rel);
        }
      }
    } catch {}
  }
  const visited = new Set<string>(changedFiles), queue = [...changedFiles], depSet = new Set<string>(), testSet = new Set<string>(changedFiles.filter(f => TEST_PATH_RE.test(f)));
  while (queue.length > 0) {
    for (const caller of reverseGraph.get(queue.shift()!) ?? []) {
      if (visited.has(caller)) continue;
      visited.add(caller);
      if (TEST_PATH_RE.test(caller)) testSet.add(caller); else depSet.add(caller);
      queue.push(caller);
    }
  }
  return { base_moved: baseMoved, predecessor_is_ancestor: predIsAncestor, changed_files: changedFiles, affected_dependencies: [...depSet].sort(), affected_tests: [...testSet].sort(), delta_lines: deltaLines, touched_gate_or_risk: changedFiles.some(f => GATE_RISK_PATH_RE.test(f)) };
}
function emptyEvaluation(rev: GitRevSnapshot, status: 'none' | 'ambiguous_fail_closed', reason: string, taskId: string | null = null, mergeBase: string | null = null, diffSha: string | null = null): TaskContinuityEvaluation {
  return {
    status, reason, task_id: taskId, predecessor_branch: null, predecessor_head: null, predecessor_tree: null, predecessor_merge_base: null,
    current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: mergeBase, current_diff_sha256: diffSha,
    exact_head_matches: false, exact_content_matches: false, carried_history: null, delta: null,
    active_holds: { ship_hold: null, stop_owner_hold: null, blocking_dispatch: false, blocking_ship: false },
    exact_head_approval: { present: false, valid: false, approved_head: null, approved_tree: null, approval_id: null, requires_refresh: false, reason: 'no verified continuity binding' },
    mandatory_fresh_checks: { required: true, test_receipts_fresh: false, missing_or_stale_receipts: [], required_checks: ['full_review', 'tests'] },
    decision: { review_action: 'full_review_required', gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: false },
  };
}
function verifyBindingAndSnapshot(cwd: string, env: Env, rev: GitRevSnapshot, claimedTask: string | undefined) {
  const paths = continuityPaths(env, rev.slug);
  const bindRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, paths.branchFile(rev.branch));
  if (!bindRes.ok) return { ok: false as const, reason: `branch_binding_unreadable: ${bindRes.reason}`, taskId: claimedTask ?? null };
  const b = bindRes.data;
  if (!isAuthoritativeForChannel(b, env)) return { ok: false as const, reason: 'lab_binding_non_authoritative', taskId: b.task_id ?? null };
  if (b.v !== 1 || b.slug !== rev.slug || b.branch !== rev.branch || !isValidTaskId(b.task_id)) return { ok: false as const, reason: 'branch_binding_metadata_mismatch', taskId: b.task_id ?? null };
  if (claimedTask && claimedTask !== b.task_id) return { ok: false as const, reason: `claimed_task_mismatch: expected ${b.task_id}, got ${claimedTask}`, taskId: claimedTask };
  const { binding_sha256, ...bindRest } = b;
  if (!SHA64_RE.test(binding_sha256) || hashBindingPayload(bindRest) !== binding_sha256) return { ok: false as const, reason: 'branch_binding_digest_mismatch', taskId: b.task_id };
  if (fs.existsSync(paths.tasksDir)) {
    try {
      for (const ent of fs.readdirSync(paths.tasksDir, { withFileTypes: true })) {
        if (!ent.name.endsWith('.json')) continue;
        const r = readSafeJson<TaskContinuityRecord>(paths.stateRoot, path.join(paths.tasksDir, ent.name));
        if (r.ok && r.data.task_id !== b.task_id && isAuthoritativeForChannel(r.data, env) && (r.data.transitions ?? []).some(t => t.to_branch === rev.branch && isAuthoritativeForChannel(t, env))) {
          return { ok: false as const, reason: 'conflicting_task_bindings_for_branch', taskId: b.task_id };
        }
      }
    } catch { return { ok: false as const, reason: 'tasks_dir_unreadable', taskId: b.task_id }; }
  }
  const taskRes = readSafeJson<TaskContinuityRecord>(paths.stateRoot, paths.taskFile(b.task_id));
  if (!taskRes.ok) return { ok: false as const, reason: `task_record_unreadable: ${taskRes.reason}`, taskId: b.task_id };
  const task = taskRes.data;
  if (!isAuthoritativeForChannel(task, env) || task.v !== 1 || task.task_id !== b.task_id || task.slug !== rev.slug) return { ok: false as const, reason: 'task_record_identity_or_channel_mismatch', taskId: b.task_id };
  const tr = (task.transitions ?? []).find(t => t.transition_id === b.transition_id);
  if (!tr || !isAuthoritativeForChannel(tr, env)) return { ok: false as const, reason: 'missing_or_non_authoritative_transition', taskId: b.task_id };
  const { lineage_digest: td, transition_id: tid, ...trRest } = tr;
  const expLin = hashTransitionPayload({ ...trRest, slug: rev.slug });
  if (expLin !== td || td !== b.lineage_digest || tid !== `tr-${expLin.slice(0, 16)}` || tr.to_branch !== rev.branch || tr.snapshot_id !== b.snapshot_id) return { ok: false as const, reason: 'lineage_digest_mismatch', taskId: b.task_id };
  const snap = (task.snapshots ?? []).find(s => s.snapshot_id === b.snapshot_id);
  if (!snap || snap.snapshot_digest !== tr.snapshot_digest) return { ok: false as const, reason: 'missing_or_mismatched_predecessor_snapshot', taskId: b.task_id };
  const sc = verifySnapshotIntegrity(cwd, env, paths.stateRoot, rev.slug, snap);
  if (!sc.ok) return { ok: false as const, reason: sc.reason, taskId: b.task_id };
  const holds: TaskHoldRecord[] = [], receipts: TaskTestReceipt[] = [], approvals: ExactHeadApprovalRecord[] = [];
  for (const h of task.holds ?? []) {
    if (!isAuthoritativeForChannel(h, env)) continue;
    const { hold_sha256, ...rest } = h;
    if (!SHA64_RE.test(hold_sha256) || hashHoldPayload(rest, task.task_id) !== hold_sha256) return { ok: false as const, reason: 'hold_record_digest_mismatch', taskId: b.task_id };
    holds.push(h);
  }
  for (const r of task.test_receipts ?? []) {
    if (!isAuthoritativeForChannel(r, env)) continue;
    const { receipt_sha256, ...rest } = r;
    if (!SHA64_RE.test(receipt_sha256) || hashReceiptPayload(rest, task.task_id) !== receipt_sha256) return { ok: false as const, reason: 'test_receipt_digest_mismatch', taskId: b.task_id };
    receipts.push(r);
  }
  for (const a of task.exact_head_approvals ?? []) {
    if (!isAuthoritativeForChannel(a, env)) continue;
    const { approval_sha256, ...rest } = a;
    if (!SHA64_RE.test(approval_sha256) || hashApprovalPayload(rest, task.task_id) !== approval_sha256) return { ok: false as const, reason: 'exact_head_approval_digest_mismatch', taskId: b.task_id };
    approvals.push(a);
  }
  return { ok: true as const, task, snap, gov: { holds, receipts, approvals } };
}
export function evaluateTaskContinuity(cwd: string, env: Env = process.env, opts: { base?: string; branch?: string; claimedTaskId?: string; rev?: GitRevSnapshot } = {}): TaskContinuityEvaluation | null {
  const rev = opts.rev ?? readGitRev(cwd, env, opts.branch);
  if (!rev) return null;
  const claimedTask = opts.claimedTaskId?.trim() || (env.GSTACK_REVIEW_TASK_ID || '').trim() || undefined;
  const paths = continuityPaths(env, rev.slug);
  if (!fs.existsSync(paths.branchFile(rev.branch))) {
    return claimedTask
      ? emptyEvaluation(rev, 'ambiguous_fail_closed', `unbound_branch_for_claimed_task (${claimedTask}): task name alone never transfers review continuity or approval`, claimedTask)
      : emptyEvaluation(rev, 'none', 'no cross-branch task continuity binding for this branch');
  }
  const baseRef = resolveBaseBranch(cwd, opts.base);
  const currentMergeBase = resolveMergeBase(cwd, baseRef, rev.head);
  const currentDiffSha = currentMergeBase ? computeCanonicalDiffSha256(cwd, currentMergeBase, rev.head, rev.tree) : null;
  const verified = verifyBindingAndSnapshot(cwd, env, rev, claimedTask);
  if (!verified.ok) return emptyEvaluation(rev, 'ambiguous_fail_closed', verified.reason, verified.taskId, currentMergeBase, currentDiffSha);
  if (!currentMergeBase || !currentDiffSha) return emptyEvaluation(rev, 'ambiguous_fail_closed', 'current_merge_base_or_diff_unavailable', verified.task.task_id, currentMergeBase, currentDiffSha);

  const { task, snap, gov } = verified;
  let live: ReturnType<typeof readLivePredecessorEvidence>;
  try { live = readLivePredecessorEvidence(cwd, env, rev.slug, snap.branch, snap.base_ref, rev.head, snap.cost_hints); }
  catch { return emptyEvaluation(rev, 'ambiguous_fail_closed', 'predecessor_evidence_unreadable', task.task_id, currentMergeBase, currentDiffSha); }

  const latestHold = (kind: TaskHoldKind) => { const m = [...gov.holds].reverse().find(h => h.kind === kind); return m && m.active ? m : null; };
  const shipHold = latestHold('ship_hold'), stopOwnerHold = latestHold('stop_owner_hold');
  const blockingDispatch = Boolean(stopOwnerHold) || live.permanent_stop_locked;
  const blockingShip = Boolean(shipHold || stopOwnerHold || live.permanent_stop_locked);
  const exactHeadMatches = !rev.dirty && rev.head === snap.head && rev.tree === snap.tree;
  const exactContentMatches = !rev.dirty && rev.tree === snap.tree && currentMergeBase === snap.merge_base && currentDiffSha === snap.diff_sha256;
  const latestApproval = gov.approvals.at(-1) ?? null;
  const matchingApproval = !rev.dirty ? [...gov.approvals].reverse().find(a => a.approved_head === rev.head && a.approved_tree === rev.tree) ?? null : null;
  const exactHeadApproval = {
    present: gov.approvals.length > 0, valid: Boolean(matchingApproval),
    approved_head: matchingApproval?.approved_head ?? latestApproval?.approved_head ?? null,
    approved_tree: matchingApproval?.approved_tree ?? latestApproval?.approved_tree ?? null,
    approval_id: matchingApproval?.approval_id ?? latestApproval?.approval_id ?? null,
    requires_refresh: gov.approvals.length > 0 && !matchingApproval,
    reason: matchingApproval ? `exact-head approval ${matchingApproval.approval_id} verified for ${rev.head.slice(0, 12)}` : latestApproval ? `prior approval ${latestApproval.approval_id} bound to ${latestApproval.approved_head.slice(0, 12)} does not transfer to ${rev.head.slice(0, 12)}` : 'no exact-head approval recorded',
  };
  const matchingPass = !rev.dirty ? gov.receipts.filter(r => r.status === 'pass' && r.tree === rev.tree && r.merge_base === currentMergeBase && r.diff_sha256 === currentDiffSha) : [];
  const matchingFail = !rev.dirty ? gov.receipts.filter(r => r.status === 'fail' && r.tree === rev.tree && r.merge_base === currentMergeBase && r.diff_sha256 === currentDiffSha) : [];
  const staleReceipts = gov.receipts.filter(r => !(r.status === 'pass' && !rev.dirty && r.tree === rev.tree && r.merge_base === currentMergeBase && r.diff_sha256 === currentDiffSha)).map(r => r.id);
  const testReceiptsFresh = matchingPass.length > 0 && matchingFail.length === 0;
  const predClean = live.rounds > 0 && (live.latest_status === 'clean' || live.ruled_dispositioned) && live.unresolved_blockers.length === 0 && !live.unlocated_blocking;

  const carriedHistory: CarriedTaskHistory = {
    rounds: live.rounds, full: live.full, scoped: live.scoped, records: live.records,
    review_log_path: live.reviewLogAbs, ledger_path: live.ledgerAbs,
    findings_total: live.findings_total, findings_closed: live.findings_closed,
    unresolved_blockers: live.unresolved_blockers, unlocated_blocking: live.unlocated_blocking,
    latest_status: live.latest_status, costs: live.costs, test_receipts: [...gov.receipts], permanent_stop_locked: live.permanent_stop_locked,
  };
  const delta = exactContentMatches ? null : computeDeltaAndAffectedDependencies(cwd, snap, rev, currentMergeBase);
  const status: TaskContinuityEvaluation['status'] = exactContentMatches ? 'verified_unchanged' : 'verified_changed';
  let reviewAction: TaskContinuityEvaluation['decision']['review_action'];
  let gratuitousAvoided = false, reason: string;
  const requiredChecks: string[] = [];
  if (blockingDispatch) {
    reviewAction = 'blocked_by_hold';
    reason = stopOwnerHold ? `explicit stop_owner_hold active (${stopOwnerHold.reason}; by ${stopOwnerHold.set_by})` : 'predecessor permanent stop lock carried across branch rename';
    requiredChecks.push('owner_hold_clearance');
  } else if (exactContentMatches && predClean) {
    reviewAction = 'reuse_verified_review'; gratuitousAvoided = true;
    reason = `verified unchanged task ${task.task_id} renamed from ${snap.branch} (${live.rounds} prior rounds, matching tree/base/diff; no gratuitous full review)`;
    if (!testReceiptsFresh) requiredChecks.push('tests');
  } else if (exactContentMatches) {
    reviewAction = 'full_review_required';
    reason = `task ${task.task_id} renamed from ${snap.branch} has unresolved blockers or non-clean predecessor state (${live.unresolved_blockers.length} open blockers)`;
    requiredChecks.push('review_open_blockers');
    if (!testReceiptsFresh) requiredChecks.push('tests');
  } else {
    const canScopeDelta = Boolean(delta && !rev.dirty && !delta.base_moved && delta.predecessor_is_ancestor && delta.changed_files.length > 0 && delta.delta_lines <= DELTA_SCOPED_MAX_LINES && !delta.touched_gate_or_risk);
    reviewAction = canScopeDelta ? 'verify_delta' : 'full_review_required';
    gratuitousAvoided = canScopeDelta;
    reason = canScopeDelta
      ? `verified changed work on renamed task ${task.task_id} (${delta!.changed_files.length} changed file(s), ${delta!.affected_dependencies.length} affected dep(s), ${carriedHistory.unresolved_blockers.length} retained blocker(s)); verifying delta + affected dependencies`
      : `verified changed work on renamed task ${task.task_id} requires full review (base_moved=${delta?.base_moved}, ancestor=${delta?.predecessor_is_ancestor}, dirty=${rev.dirty}, gate_risk=${delta?.touched_gate_or_risk})`;
    requiredChecks.push(canScopeDelta ? 'delta_review' : 'full_review');
    if (!testReceiptsFresh) requiredChecks.push('tests');
    if (exactHeadApproval.requires_refresh) requiredChecks.push('exact_head_approval');
  }
  const approvalTransferred = Boolean(exactHeadMatches && exactHeadApproval.valid && !blockingShip && !blockingDispatch && predClean);
  const shipAllowed = Boolean(exactContentMatches && predClean && testReceiptsFresh && !blockingShip && !blockingDispatch && !exactHeadApproval.requires_refresh);
  return {
    status, reason, task_id: task.task_id, predecessor_branch: snap.branch, predecessor_head: snap.head, predecessor_tree: snap.tree, predecessor_merge_base: snap.merge_base,
    current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: currentMergeBase, current_diff_sha256: currentDiffSha,
    exact_head_matches: exactHeadMatches, exact_content_matches: exactContentMatches, carried_history: carriedHistory, delta,
    active_holds: { ship_hold: shipHold, stop_owner_hold: stopOwnerHold, blocking_dispatch: blockingDispatch, blocking_ship: blockingShip },
    exact_head_approval: exactHeadApproval,
    mandatory_fresh_checks: { required: requiredChecks.length > 0, test_receipts_fresh: testReceiptsFresh, missing_or_stale_receipts: staleReceipts, required_checks: requiredChecks },
    decision: { review_action: reviewAction, gratuitous_full_review_avoided: gratuitousAvoided, approval_transferred: approvalTransferred, ship_allowed: shipAllowed },
  };
}
export function formatTaskContinuityLine(ev: TaskContinuityEvaluation): string {
  const holds = [ev.active_holds.ship_hold ? 'ship_hold' : null, ev.active_holds.stop_owner_hold ? 'stop_owner_hold' : null].filter(Boolean);
  const parts = [
    `status=${ev.status}`, `action=${ev.decision.review_action}`, `task=${ev.task_id ?? 'none'}`, `from=${ev.predecessor_branch ?? 'none'}`,
    `rounds=${ev.carried_history?.rounds ?? 0}`, `blockers=${ev.carried_history?.unresolved_blockers.length ?? 0}`,
    `holds=${holds.length ? holds.join(',') : 'none'}`,
    `fresh_checks=${ev.mandatory_fresh_checks.required ? ev.mandatory_fresh_checks.required_checks.join(',') : 'none'}`,
    `approval_transferred=${ev.decision.approval_transferred}`, `ship_allowed=${ev.decision.ship_allowed}`,
  ];
  if (ev.delta) parts.push(`delta_files=${ev.delta.changed_files.length}`, `affected_deps=${ev.delta.affected_dependencies.length}`);
  return `TASK_CONTINUITY: ${parts.join(' ')} (${ev.reason})`;
}
