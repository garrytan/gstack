/**
 * review-task-continuity-store — types, cryptographic digests, lab-isolated
 * storage, actor authorization, and atomic writers for cross-branch review
 * continuity.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey } from './approval-record';
import { readVersionedSlugCache, sanitizeSlug, slugFromEnvironment } from './bin-context';
import { withLedgerFileLock } from './branch-review-starts';
import { isAuthoritativeForChannel, isLabSession, stampToolProvenance, type StampedProvenanceFields } from './lab-provenance';
import { scan as scanSecrets } from './redact-engine';
import { remoteSlug } from './remote-identity';
import { isGstackActor } from './ruled-notes';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { resolveBaseBranch } from './ship-policy';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';
import type { BranchReviewRound } from './branch-review-rounds';

export type Env = NodeJS.ProcessEnv;
export const SHA40_RE = /^[0-9a-f]{40}$/i;
export const SHA64_RE = /^[0-9a-f]{64}$/i;
export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const MAX_CONTINUITY_FILE_BYTES = 2 * 1024 * 1024;
export { BIN_DIR };
export const GIT_ENV: Env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
const DISALLOWED_ACTORS = new Set(['agent', 'bot', 'self', 'gstack', 'claude', 'codex', 'assistant', 'ai', 'automation', 'auto']);

export interface TaskSnapshotSourceDigests {
  review_log_rel: string;
  review_log_sha256: string | null;
  ledger_rel: string;
  ledger_sha256: string | null;
  convergence_rel: string;
  convergence_sha256: string | null;
  approvals_rel: string;
  approvals_sha256: string | null;
}

export interface TaskSnapshotPointer extends StampedProvenanceFields {
  snapshot_id: string;
  branch: string;
  slug: string;
  head: string;
  tree: string;
  merge_base: string;
  base_ref: string;
  diff_sha256: string;
  dirty?: boolean;
  source_digests: TaskSnapshotSourceDigests;
  cost_hints?: { review_cost_usd?: number; implementation_cost_usd?: number; elapsed_wall_seconds?: number };
  captured_at: string;
  snapshot_digest: string;
}

export interface TaskBranchTransition extends StampedProvenanceFields {
  transition_id: string;
  task_id: string;
  from_branch: string;
  to_branch: string;
  snapshot_id: string;
  snapshot_digest: string;
  from_head: string;
  from_tree: string;
  from_merge_base: string;
  from_diff_sha256: string;
  to_head_at_bind: string;
  to_tree_at_bind: string;
  to_merge_base_at_bind: string;
  to_diff_sha256_at_bind: string;
  recorded_at: string;
  lineage_digest: string;
}

export interface BranchContinuityBinding extends StampedProvenanceFields {
  v: 1;
  slug: string;
  branch: string;
  task_id: string;
  transition_id: string;
  snapshot_id: string;
  lineage_digest: string;
  bound_at: string;
  binding_sha256: string;
}

export interface TaskTestReceipt extends StampedProvenanceFields {
  id: string;
  command: string;
  status: 'pass' | 'fail';
  head: string;
  tree: string;
  merge_base: string;
  diff_sha256: string;
  recorded_at: string;
  receipt_sha256: string;
}

export type TaskHoldKind = 'ship_hold' | 'stop_owner_hold';
export interface TaskHoldRecord extends StampedProvenanceFields {
  kind: TaskHoldKind;
  active: boolean;
  reason: string;
  set_by: string;
  set_at: string;
  cleared_at?: string;
  cleared_by?: string;
  hold_sha256: string;
}

export interface ExactHeadApprovalRecord extends StampedProvenanceFields {
  approval_id: string;
  scope: string;
  approved_head: string;
  approved_tree: string;
  approved_by: string;
  approved_at: string;
  approval_sha256: string;
}

export interface TaskContinuityRecord extends StampedProvenanceFields {
  v: 1;
  task_id: string;
  slug: string;
  created_at: string;
  updated_at: string;
  snapshots: TaskSnapshotPointer[];
  transitions: TaskBranchTransition[];
  test_receipts: TaskTestReceipt[];
  holds: TaskHoldRecord[];
  exact_head_approvals: ExactHeadApprovalRecord[];
}

export interface CarriedLineageLogEntry {
  branch: string;
  review_log_path: string;
  convergence_path: string;
}

export interface CarriedPredecessorHistory {
  predecessor_branch: string;
  rounds: number;
  full: number;
  scoped: number;
  records: BranchReviewRound[];
  findings_closed: number;
  test_receipts: TaskTestReceipt[];
  unresolved_blockers: string[];
  unlocated_blocking: boolean;
  permanent_stop_locked: boolean;
  hard_stop_locked: boolean;
  ruled_dispositioned: boolean;
  voice_covered: boolean;
  native_voice_covered: boolean;
  outside_voice_covered: boolean;
  targeted_covered: boolean;
  covered_targeted_classes: string[];
  latest_reviewed_head: string | null;
  latest_reviewed_tree: string | null;
  persisted_convergence_rollback: boolean;
  persisted_convergence_pilot_disabled: boolean;
  persisted_convergence_cap_mode: 'convergence' | 'fixed2' | null;
  persisted_convergence_max_rounds: number | null;
  persisted_convergence_max_cost_usd: number | null;
  persisted_convergence_max_hours: number | null;
  costs: { review_cost_usd: number; implementation_cost_usd: number; total_cost_usd: number; elapsed_wall_seconds: number };
  external_prior_rounds?: number;
  external_prior_full?: number;
  review_log_path: string;
  ledger_path: string;
  lineage_logs: CarriedLineageLogEntry[];
  transition_edges?: ReadonlyArray<{ from_head: string; to_head: string; from_tree: string; to_tree: string }>;
}

export interface TaskContinuityDelta {
  base_moved: boolean;
  predecessor_is_ancestor: boolean;
  changed_files: string[];
  affected_dependencies: string[];
  affected_tests: string[];
  delta_lines: number;
  touched_gate_or_risk: boolean;
  scan_incomplete?: boolean;
}

export interface TaskContinuityEvaluation {
  status: 'none' | 'verified_unchanged' | 'verified_changed' | 'ambiguous_fail_closed';
  reason: string;
  task_id: string | null;
  predecessor_branch: string | null;
  predecessor_head: string | null;
  predecessor_tree: string | null;
  predecessor_merge_base: string | null;
  current_branch: string;
  current_head: string;
  current_tree: string;
  current_merge_base: string | null;
  current_diff_sha256: string | null;
  exact_head_matches: boolean;
  exact_content_matches: boolean;
  carried_history: CarriedPredecessorHistory | null;
  delta: TaskContinuityDelta | null;
  active_holds: { ship_hold: TaskHoldRecord | null; stop_owner_hold: TaskHoldRecord | null; blocking_dispatch: boolean; blocking_ship: boolean };
  exact_head_approval: {
    present: boolean; valid: boolean; approved_head: string | null; approved_tree: string | null;
    approval_id: string | null; requires_refresh: boolean; reason: string;
  };
  mandatory_fresh_checks: { required: boolean; test_receipts_fresh: boolean; missing_or_stale_receipts: string[]; required_checks: string[] };
  decision: {
    review_action: 'reuse_verified_review' | 'verify_delta' | 'full_review_required' | 'blocked_by_hold';
    gratuitous_full_review_avoided: boolean;
    approval_transferred: boolean;
    ship_allowed: boolean;
  };
}

export interface GitRevSnapshot { head: string; tree: string; wtree: string; dirty: boolean; branch: string; slug: string }

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const canonicalJson = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  const obj = v as Record<string, unknown>;
  return '{' + Object.keys(obj).sort().filter(k => obj[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
};
export const isValidGovernanceActor = (by: string): boolean => {
  const trimmed = by.trim();
  if (!trimmed) return false;
  if (DISALLOWED_ACTORS.has(trimmed.toLowerCase())) return false;
  return !isGstackActor(trimmed);
};
export { branchKey };
export const hasRedactedSecret = (val: string, env?: Env): boolean => scanSecrets(val, env ? { processEnv: env } : undefined).findings.some(f => f.severity !== 'WARN');
export const sanitizeReviewBranch = (branch: string): string => sanitizeSlug(branch.replace(/\//g, '-')) || 'unknown';
export const isValidTaskId = (taskId: string | undefined): taskId is string => typeof taskId === 'string' && TASK_ID_RE.test(taskId);
export const taskKey = (taskId: string): string => `${sanitizeSlug(taskId).slice(0, 40) || 'task'}-${sha256(taskId).slice(0, 12)}`;

export function gitOut(cwd: string, args: string[]): string | null {
  const r = spawnSync('git', ['--no-replace-objects', '-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024, env: GIT_ENV });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}
export function gitRawOut(cwd: string, args: string[]): Buffer | null {
  const r = spawnSync('git', ['--no-replace-objects', '-c', 'core.quotePath=false', ...args], { cwd, timeout: 20_000, maxBuffer: 64 * 1024 * 1024, env: GIT_ENV });
  return r.status === 0 ? (Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout ?? ''), 'utf8')) : null;
}
export function gitIsAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  if (!SHA40_RE.test(ancestor) || !SHA40_RE.test(descendant)) return false;
  if (ancestor.toLowerCase() === descendant.toLowerCase()) return true;
  return spawnSync('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, descendant], { cwd, encoding: 'utf8', timeout: 15_000, env: GIT_ENV }).status === 0;
}

export function resolveSlug(cwd: string, env: Env): string {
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
export const claimSlugForWrite = (cwd: string, env: Env): string => {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  return (envSlug && envSlug !== '.' && envSlug !== '..') ? envSlug : (slugFromEnvironment(resolveStateRoot(env), cwd, { scope: 'repository' }) || resolveSlug(cwd, env));
};
export function resolveBranchName(cwd: string, explicitBranch?: string): string {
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
export function readGitRev(cwd: string, env: Env, explicitBranch?: string, targetRef?: string): GitRevSnapshot | null {
  const ref = targetRef ?? 'HEAD';
  const head = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.toLowerCase();
  const tree = head ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() : null;
  if (!head || !tree || !SHA40_RE.test(head) || !SHA40_RE.test(tree)) return null;
  const wtree = (!targetRef || targetRef === 'HEAD') ? readWorkingTreeSha(cwd, env, tree) : tree;
  return { head, tree, wtree, dirty: wtree !== tree, branch: resolveBranchName(cwd, explicitBranch), slug: resolveSlug(cwd, env) };
}
export function resolveMergeBase(cwd: string, baseRef: string, targetHead: string): string | null {
  const clean = baseRef.trim();
  if (!clean || clean.startsWith('-') || !SHA40_RE.test(targetHead)) return null;
  const branchName = clean.startsWith('origin/') ? clean.slice(7) : clean.startsWith('refs/remotes/origin/') ? clean.slice(20) : clean.startsWith('refs/heads/') ? clean.slice(11) : clean;
  if (!branchName || branchName.startsWith('-')) return null;
  if (spawnSync('git', ['check-ref-format', '--branch', branchName], { cwd, encoding: 'utf8', timeout: 5_000, env: GIT_ENV }).status !== 0) return null;
  for (const ref of [`refs/remotes/origin/${branchName}`, `refs/heads/${branchName}`]) {
    const mb = gitOut(cwd, ['merge-base', '--end-of-options', ref, targetHead])?.toLowerCase();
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

export function continuityPaths(env: Env, slug: string) {
  const stateRoot = resolveStateRoot(env);
  const projectDir = path.join(stateRoot, 'projects', slug);
  const root = path.join(projectDir, 'review-continuity');
  const suffix = isLabSession(env) ? '.lab.json' : '.json';
  return {
    stateRoot, projectDir, root,
    tasksDir: path.join(root, 'tasks'),
    branchesDir: path.join(root, 'branches'),
    taskFile: (taskId: string) => path.join(root, 'tasks', `${taskKey(taskId)}${suffix}`),
    stableTaskFile: (taskId: string) => path.join(root, 'tasks', `${taskKey(taskId)}.json`),
    branchFile: (branch: string) => path.join(root, 'branches', `${branchKey(branch)}${suffix}`),
    branchSnapshotFile: (branch: string) => path.join(root, 'branch-snapshots', `${branchKey(branch)}${suffix}`),
    stableBranchFile: (branch: string) => path.join(root, 'branches', `${branchKey(branch)}.json`),
    projectLockFile: path.join(root, '.continuity.lock'),
  };
}
export function branchSourceRels(branch: string) {
  const key = branchKey(branch);
  return {
    review_log_rel: `${sanitizeReviewBranch(branch)}-reviews.jsonl`,
    ledger_rel: path.posix.join('review-rounds', `${key}.json`),
    convergence_rel: path.posix.join('review-convergence', `${key}.json`),
    approvals_rel: path.posix.join('approvals', `${key}.jsonl`),
  };
}
export function lstatOrMissing(p: string): { exists: true; stat: fs.Stats } | { exists: false; enoent: boolean } {
  try { return { exists: true, stat: fs.lstatSync(p) }; }
  catch (e) { return { exists: false, enoent: (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' }; }
}
export function isSafeUnderRoot(rootDir: string, filePath: string): boolean {
  const rootAbs = path.resolve(rootDir), targetAbs = path.resolve(filePath);
  const rel = path.relative(rootAbs, targetAbs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let cur = rootAbs;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    const ls = lstatOrMissing(cur);
    if (!ls.exists) { if (!ls.enoent) return false; break; }
    if (ls.stat.isSymbolicLink()) return false;
  }
  return true;
}
export function readSafeJson<T>(rootDir: string, filePath: string): { ok: true; data: T } | { ok: false; reason: string } {
  if (!isSafeUnderRoot(rootDir, filePath)) return { ok: false, reason: 'unsafe_or_symlink_path' };
  const ls = lstatOrMissing(filePath);
  if (!ls.exists) return { ok: false, reason: ls.enoent ? 'missing' : 'unreadable_or_corrupt_json' };
  if (ls.stat.isSymbolicLink() || !ls.stat.isFile()) return { ok: false, reason: 'symlink_or_non_file' };
  if (ls.stat.size > MAX_CONTINUITY_FILE_BYTES) return { ok: false, reason: 'oversize_file' };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'not_object' };
    return { ok: true, data: parsed as T };
  } catch { return { ok: false, reason: 'unreadable_or_corrupt_json' }; }
}
export function writeSafeJsonAtomic(rootDir: string, filePath: string, value: unknown): void {
  if (!isSafeUnderRoot(rootDir, filePath)) throw new Error(`unsafe continuity path: ${filePath}`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
export function computeFileShaOrNull(
  rootDir: string, filePath: string, env?: Env,
  opts: { filterJsonlAuthoritative?: boolean; branchFilterId?: string; filterLedgerAuthoritative?: boolean } = {},
): { ok: true; sha: string | null } | { ok: false; reason: string } {
  if (!isSafeUnderRoot(rootDir, filePath)) return { ok: false, reason: 'unsafe_or_symlink_path' };
  const ls = lstatOrMissing(filePath);
  if (!ls.exists) return ls.enoent ? { ok: true, sha: null } : { ok: false, reason: 'unreadable_file' };
  if (ls.stat.isSymbolicLink() || !ls.stat.isFile()) return { ok: false, reason: 'symlink_or_non_file' };
  if (ls.stat.size > MAX_CONTINUITY_FILE_BYTES * 4) return { ok: false, reason: 'oversize_file' };
  try {
    const buf = fs.readFileSync(filePath);
    if (opts.filterLedgerAuthoritative && env && !isLabSession(env)) {
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>; } catch { return { ok: true, sha: sha256(buf) }; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: true, sha: sha256(buf) };
      const authArr = (a: unknown) => Array.isArray(a) ? a.filter(x => x && typeof x === 'object' && isAuthoritativeForChannel(x as StampedProvenanceFields, env)) : [];
      const proj = {
        v: parsed.v, branch: parsed.branch, slug: parsed.slug,
        external_prior_rounds: parsed.external_prior_rounds, external_prior_full: parsed.external_prior_full,
        external_prior_stop_locked: parsed.external_prior_stop_locked, external_prior_hard_stop_locked: parsed.external_prior_hard_stop_locked,
        rounds: authArr(parsed.rounds), stops: authArr(parsed.stops), voice_slots: authArr(parsed.voice_slots),
      };
      return { ok: true, sha: sha256(canonicalJson(proj)) };
    }
    if ((opts.filterJsonlAuthoritative || opts.branchFilterId) && env) {
      const kept: string[] = [];
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object') {
            if (opts.filterJsonlAuthoritative && !isLabSession(env) && !isAuthoritativeForChannel(parsed as StampedProvenanceFields, env)) continue;
            const rb = parsed.review_binding as Record<string, unknown> | undefined;
            if (opts.branchFilterId && typeof rb?.branch_id === 'string' && rb.branch_id.toLowerCase() !== opts.branchFilterId) continue;
          }
        } catch {}
        kept.push(line);
      }
      return { ok: true, sha: kept.length > 0 ? sha256(kept.join('\n')) : null };
    }
    return { ok: true, sha: sha256(buf) };
  } catch { return { ok: false, reason: 'unreadable_file' }; }
}

export const hashSnapshotPayload = (p: Omit<TaskSnapshotPointer, 'snapshot_digest' | 'snapshot_id'>): string => sha256(`gstack-continuity-snapshot:v1\0${canonicalJson(p)}`);
export const hashTransitionPayload = (p: Omit<TaskBranchTransition, 'lineage_digest' | 'transition_id'> & { slug: string }): string => sha256(`gstack-continuity-transition:v1\0${canonicalJson(p)}`);
export const hashBindingPayload = (p: Omit<BranchContinuityBinding, 'binding_sha256'>): string => sha256(`gstack-continuity-binding:v1\0${canonicalJson(p)}`);
export const hashReceiptPayload = (p: Omit<TaskTestReceipt, 'receipt_sha256'>, taskId: string): string => sha256(`gstack-continuity-receipt:v1\0${taskId}\0${canonicalJson(p)}`);
export const hashHoldPayload = (p: Omit<TaskHoldRecord, 'hold_sha256'>, taskId: string): string => sha256(`gstack-continuity-hold:v1\0${taskId}\0${canonicalJson(p)}`);
export const hashApprovalPayload = (p: Omit<ExactHeadApprovalRecord, 'approval_sha256'>, taskId: string): string => sha256(`gstack-continuity-approval:v1\0${taskId}\0${canonicalJson(p)}`);

export function mutateTask<T>(cwd: string, env: Env, taskId: string, fn: (task: TaskContinuityRecord, paths: ReturnType<typeof continuityPaths>, slug: string) => T): { ok: true; value: T; taskFile: string } | { ok: false; error: string } {
  if (!isValidTaskId(taskId)) return { ok: false, error: `invalid task_id: ${taskId}` };
  const slug = claimSlugForWrite(cwd, env);
  const paths = continuityPaths(env, slug);
  const tf = paths.taskFile(taskId);
  if (!isSafeUnderRoot(paths.stateRoot, tf)) return { ok: false, error: `unsafe continuity path: ${tf}` };
  try {
    const value = withLedgerFileLock(tf, () => {
      const now = new Date().toISOString();
      const loaded = readSafeJson<TaskContinuityRecord>(paths.stateRoot, tf);
      let task: TaskContinuityRecord;
      if (loaded.ok) {
        if (loaded.data.v !== 1 || loaded.data.task_id !== taskId || loaded.data.slug !== slug) throw new Error('corrupt task continuity record');
        task = loaded.data;
      } else if (loaded.reason === 'missing') {
        task = { v: 1, task_id: taskId, slug, created_at: now, updated_at: now, snapshots: [], transitions: [], test_receipts: [], holds: [], exact_head_approvals: [], ...stampToolProvenance(env) };
      } else { throw new Error(`cannot read task continuity record: ${loaded.reason}`); }
      const out = fn(task, paths, slug);
      task.updated_at = now;
      writeSafeJsonAtomic(paths.stateRoot, tf, task);
      return out;
    });
    return { ok: true, value, taskFile: tf };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

export function captureBranchReviewSnapshot(
  cwd: string, env: Env = process.env,
  opts: { branch?: string; base?: string; targetRef?: string; reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number; allowEmptyArtifacts?: boolean } = {},
): { ok: true; snapshot: TaskSnapshotPointer; slug: string; hasArtifacts: boolean } | { ok: false; error: string } {
  const curBranch = resolveBranchName(cwd);
  const branch = resolveBranchName(cwd, opts.branch);
  const effectiveTargetRef = opts.targetRef ?? (opts.branch?.trim() && opts.branch.trim() !== curBranch ? `refs/heads/${opts.branch.trim()}` : undefined);
  const rev = readGitRev(cwd, env, branch, effectiveTargetRef);
  if (!rev) return { ok: false, error: `unable to read git revision for snapshot (${effectiveTargetRef ?? 'HEAD'})` };
  const slug = claimSlugForWrite(cwd, env);
  const baseRef = resolveBaseBranch(cwd, opts.base);
  const mergeBase = resolveMergeBase(cwd, baseRef, rev.head);
  const diffSha = mergeBase ? computeCanonicalDiffSha256(cwd, mergeBase, rev.head, rev.tree) : null;
  if (!mergeBase || !diffSha) return { ok: false, error: `unable to resolve merge-base/diff against ${baseRef}` };
  const paths = continuityPaths(env, slug), rels = branchSourceRels(branch), branchId = sha256(branch);
  const revSha = computeFileShaOrNull(paths.projectDir, path.join(paths.projectDir, rels.review_log_rel), env, { filterJsonlAuthoritative: true, branchFilterId: branchId });
  const ledSha = computeFileShaOrNull(paths.projectDir, path.join(paths.projectDir, rels.ledger_rel), env, { filterLedgerAuthoritative: true });
  const convSha = computeFileShaOrNull(paths.projectDir, path.join(paths.projectDir, rels.convergence_rel), env);
  const apprSha = computeFileShaOrNull(paths.projectDir, path.join(paths.projectDir, rels.approvals_rel), env, { filterJsonlAuthoritative: true });
  if (!revSha.ok || !ledSha.ok || !convSha.ok || !apprSha.ok) return { ok: false, error: 'unsafe or unreadable predecessor review artifact' };
  const hasArtifacts = Boolean(revSha.sha || ledSha.sha);
  if (!hasArtifacts && !opts.allowEmptyArtifacts) return { ok: false, error: `branch ${branch} has no review artifacts to snapshot` };
  const snapFile = paths.branchSnapshotFile(branch);
  if (!isSafeUnderRoot(paths.stateRoot, snapFile)) return { ok: false, error: `unsafe snapshot path: ${snapFile}` };
  const prevAuto = readSafeJson<TaskSnapshotPointer>(paths.stateRoot, snapFile);
  const prevAutoHints = prevAuto.ok && prevAuto.data.branch === branch && isAuthoritativeForChannel(prevAuto.data, env) ? prevAuto.data.cost_hints : undefined;
  const effRev = opts.reviewCostUsd !== undefined ? opts.reviewCostUsd : prevAutoHints?.review_cost_usd;
  const effImpl = opts.implCostUsd !== undefined ? opts.implCostUsd : prevAutoHints?.implementation_cost_usd;
  const effWall = opts.elapsedWallSeconds !== undefined ? opts.elapsedWallSeconds : prevAutoHints?.elapsed_wall_seconds;
  if ((opts.reviewCostUsd !== undefined && prevAutoHints?.review_cost_usd !== undefined && opts.reviewCostUsd < prevAutoHints.review_cost_usd)
    || (opts.implCostUsd !== undefined && prevAutoHints?.implementation_cost_usd !== undefined && opts.implCostUsd < prevAutoHints.implementation_cost_usd)
    || (opts.elapsedWallSeconds !== undefined && prevAutoHints?.elapsed_wall_seconds !== undefined && opts.elapsedWallSeconds < prevAutoHints.elapsed_wall_seconds)) {
    return { ok: false, error: 'cannot lower recorded cost or elapsed hints on snapshot' };
  }
  const costHints = (effRev !== undefined || effImpl !== undefined || effWall !== undefined)
    ? { ...(effRev !== undefined ? { review_cost_usd: effRev } : {}), ...(effImpl !== undefined ? { implementation_cost_usd: effImpl } : {}), ...(effWall !== undefined ? { elapsed_wall_seconds: effWall } : {}) }
    : undefined;
  const payload: Omit<TaskSnapshotPointer, 'snapshot_digest' | 'snapshot_id'> = {
    branch, slug, head: rev.head, tree: rev.tree, merge_base: mergeBase, base_ref: baseRef, diff_sha256: diffSha,
    ...(rev.dirty ? { dirty: true } : {}),
    source_digests: { ...rels, review_log_sha256: revSha.sha, ledger_sha256: ledSha.sha, convergence_sha256: convSha.sha, approvals_sha256: apprSha.sha },
    ...(costHints ? { cost_hints: costHints } : {}),
    captured_at: new Date().toISOString(), ...stampToolProvenance(env),
  };
  const digest = hashSnapshotPayload(payload);
  const snapshot: TaskSnapshotPointer = { ...payload, snapshot_id: `snap-${digest.slice(0, 16)}`, snapshot_digest: digest };
  withLedgerFileLock(snapFile, () => { writeSafeJsonAtomic(paths.stateRoot, snapFile, snapshot); });
  return { ok: true, snapshot, slug, hasArtifacts };
}

export function priorBranchCostFloor(task: TaskContinuityRecord | null, branch: string, env: Env): { review_cost_usd?: number; implementation_cost_usd?: number; elapsed_wall_seconds?: number } {
  let rev: number | undefined, impl: number | undefined, wall: number | undefined;
  for (const s of task?.snapshots ?? []) {
    if (s.branch !== branch || !isAuthoritativeForChannel(s, env) || !s.cost_hints) continue;
    if (typeof s.cost_hints.review_cost_usd === 'number') rev = rev === undefined ? s.cost_hints.review_cost_usd : Math.max(rev, s.cost_hints.review_cost_usd);
    if (typeof s.cost_hints.implementation_cost_usd === 'number') impl = impl === undefined ? s.cost_hints.implementation_cost_usd : Math.max(impl, s.cost_hints.implementation_cost_usd);
    if (typeof s.cost_hints.elapsed_wall_seconds === 'number') wall = wall === undefined ? s.cost_hints.elapsed_wall_seconds : Math.max(wall, s.cost_hints.elapsed_wall_seconds);
  }
  return { ...(rev !== undefined ? { review_cost_usd: rev } : {}), ...(impl !== undefined ? { implementation_cost_usd: impl } : {}), ...(wall !== undefined ? { elapsed_wall_seconds: wall } : {}) };
}

export function autoCaptureBranchSnapshot(cwd: string, env: Env = process.env, opts: { branch?: string; base?: string } = {}): void {
  try {
    const branch = resolveBranchName(cwd, opts.branch);
    const slug = claimSlugForWrite(cwd, env);
    const paths = continuityPaths(env, slug);
    const bRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, paths.branchFile(branch));
    let floor: { review_cost_usd?: number; implementation_cost_usd?: number; elapsed_wall_seconds?: number } = {};
    if (bRes.ok && isValidTaskId(bRes.data.task_id)) {
      const tRes = readSafeJson<TaskContinuityRecord>(paths.stateRoot, paths.taskFile(bRes.data.task_id));
      if (tRes.ok) floor = priorBranchCostFloor(tRes.data, branch, env);
    }
    const res = captureBranchReviewSnapshot(cwd, env, {
      ...opts,
      ...(floor.review_cost_usd !== undefined ? { reviewCostUsd: floor.review_cost_usd } : {}),
      ...(floor.implementation_cost_usd !== undefined ? { implCostUsd: floor.implementation_cost_usd } : {}),
      ...(floor.elapsed_wall_seconds !== undefined ? { elapsedWallSeconds: floor.elapsed_wall_seconds } : {}),
    });
    if (!res.ok || !res.hasArtifacts) return;
    if (!bRes.ok || !isValidTaskId(bRes.data.task_id) || !lstatOrMissing(paths.taskFile(bRes.data.task_id)).exists) return;
    mutateTask(cwd, env, bRes.data.task_id, task => {
      if (!task.snapshots.some(s => s.snapshot_digest === res.snapshot.snapshot_digest)) task.snapshots.push(res.snapshot);
    });
  } catch {}
}

export function findConflictingBranchOwner(stateRoot: string, paths: ReturnType<typeof continuityPaths>, branch: string, allowedTaskId: string, env: Env): string | null {
  const bRes = readSafeJson<BranchContinuityBinding>(stateRoot, paths.branchFile(branch));
  if (bRes.ok && bRes.data.task_id !== allowedTaskId && isAuthoritativeForChannel(bRes.data, env)) return bRes.data.task_id;
  const inLab = isLabSession(env);
  const tdLs = lstatOrMissing(paths.tasksDir);
  if (!tdLs.exists) return tdLs.enoent ? null : 'tasks_dir_unreadable';
  if (tdLs.stat.isSymbolicLink() || !tdLs.stat.isDirectory()) return 'tasks_dir_unsafe';
  try {
    for (const ent of fs.readdirSync(paths.tasksDir, { withFileTypes: true })) {
      if (!ent.name.endsWith('.json')) continue;
      if (!inLab && ent.name.endsWith('.lab.json')) continue;
      if (inLab && !ent.name.endsWith('.lab.json')) continue;
      const r = readSafeJson<TaskContinuityRecord>(stateRoot, path.join(paths.tasksDir, ent.name));
      if (!r.ok || r.data.task_id === allowedTaskId || !isAuthoritativeForChannel(r.data, env)) continue;
      const trs = Array.isArray(r.data.transitions) ? r.data.transitions : [];
      const sns = Array.isArray(r.data.snapshots) ? r.data.snapshots : [];
      const owns = trs.some(t => t && typeof t === 'object' && (t.to_branch === branch || t.from_branch === branch) && isAuthoritativeForChannel(t, env))
        || sns.some(s => s && typeof s === 'object' && s.branch === branch && isAuthoritativeForChannel(s, env));
      if (owns) return r.data.task_id;
    }
  } catch { return 'tasks_dir_unreadable'; }
  return null;
}

export function recordTaskSnapshot(cwd: string, env: Env = process.env, opts: { taskId: string; branch?: string; base?: string; reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number }) {
  if (!isValidTaskId(opts.taskId)) return { ok: false as const, error: `invalid task_id: ${opts.taskId}` };
  const targetBranch = resolveBranchName(cwd, opts.branch);
  const slug = claimSlugForWrite(cwd, env);
  const paths = continuityPaths(env, slug);
  if (!isSafeUnderRoot(paths.stateRoot, paths.projectLockFile)) return { ok: false as const, error: 'unsafe continuity lock path' };
  try {
    return withLedgerFileLock(paths.projectLockFile, () => {
      const owner = findConflictingBranchOwner(paths.stateRoot, paths, targetBranch, opts.taskId, env);
      if (owner) return { ok: false as const, error: `branch ${targetBranch} is already owned by task ${owner}; cross-task snapshot is prohibited` };
      const mut = mutateTask(cwd, env, opts.taskId, task => {
        const hasPrevHop = (task.transitions ?? []).some(t => t && typeof t === 'object' && t.to_branch === targetBranch && isAuthoritativeForChannel(t, env));
        const floor = priorBranchCostFloor(task, targetBranch, env);
        if ((opts.reviewCostUsd !== undefined && floor.review_cost_usd !== undefined && opts.reviewCostUsd < floor.review_cost_usd)
          || (opts.implCostUsd !== undefined && floor.implementation_cost_usd !== undefined && opts.implCostUsd < floor.implementation_cost_usd)
          || (opts.elapsedWallSeconds !== undefined && floor.elapsed_wall_seconds !== undefined && opts.elapsedWallSeconds < floor.elapsed_wall_seconds)) {
          throw new Error('cannot lower recorded cost or elapsed hints on snapshot');
        }
        const cap = captureBranchReviewSnapshot(cwd, env, {
          ...opts,
          allowEmptyArtifacts: hasPrevHop,
          ...(opts.reviewCostUsd !== undefined ? { reviewCostUsd: opts.reviewCostUsd } : floor.review_cost_usd !== undefined ? { reviewCostUsd: floor.review_cost_usd } : {}),
          ...(opts.implCostUsd !== undefined ? { implCostUsd: opts.implCostUsd } : floor.implementation_cost_usd !== undefined ? { implCostUsd: floor.implementation_cost_usd } : {}),
          ...(opts.elapsedWallSeconds !== undefined ? { elapsedWallSeconds: opts.elapsedWallSeconds } : floor.elapsed_wall_seconds !== undefined ? { elapsedWallSeconds: floor.elapsed_wall_seconds } : {}),
        });
        if (!cap.ok) throw new Error(cap.error);
        task.snapshots.push(cap.snapshot);
        return cap.snapshot;
      });
      return mut.ok ? { ok: true as const, snapshot: mut.value, taskFile: mut.taskFile } : mut;
    });
  } catch (e) { return { ok: false as const, error: (e as Error).message }; }
}

export function recordTaskTestReceipt(cwd: string, env: Env = process.env, opts: { taskId: string; base?: string; id?: string; command: string; status: 'pass' | 'fail' }) {
  if (!opts.command.trim()) return { ok: false as const, error: 'receipt command is required' };
  if (hasRedactedSecret(opts.command, env) || (opts.id && hasRedactedSecret(opts.id, env))) return { ok: false as const, error: 'receipt metadata contains secret-like material' };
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
  if (hasRedactedSecret(opts.reason, env) || hasRedactedSecret(opts.by, env)) return { ok: false as const, error: 'hold metadata contains secret-like material' };
  if (!isValidGovernanceActor(opts.by)) return { ok: false as const, error: 'disallowed self-actor for hold' };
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
  if (hasRedactedSecret(opts.scope, env) || hasRedactedSecret(opts.by, env) || (opts.approvalId && hasRedactedSecret(opts.approvalId, env))) return { ok: false as const, error: 'approval metadata contains secret-like material' };
  if (!isValidGovernanceActor(opts.by)) return { ok: false as const, error: 'disallowed self-actor for exact-head approval' };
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

export function verifySnapshotIntegrity(
  cwd: string, env: Env, stateRoot: string, slug: string, snap: TaskSnapshotPointer, opts: { allowEmptyViaPredecessorHop?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return { ok: false, reason: 'malformed_snapshot' };
  if (!isAuthoritativeForChannel(snap, env)) return { ok: false, reason: 'lab_snapshot_non_authoritative' };
  if (snap.slug !== slug || typeof snap.branch !== 'string' || !snap.branch.trim()) return { ok: false, reason: 'snapshot_slug_or_branch_mismatch' };
  if (!snap.source_digests || typeof snap.source_digests !== 'object' || Array.isArray(snap.source_digests)) return { ok: false, reason: 'malformed_snapshot_digests' };
  if (!SHA64_RE.test(snap.snapshot_digest) || !SHA40_RE.test(snap.head) || !SHA40_RE.test(snap.tree) || !SHA40_RE.test(snap.merge_base) || !SHA64_RE.test(snap.diff_sha256)) return { ok: false, reason: 'malformed_snapshot_digests' };
  const expectedRels = branchSourceRels(snap.branch);
  if (snap.source_digests.review_log_rel !== expectedRels.review_log_rel
    || snap.source_digests.ledger_rel !== expectedRels.ledger_rel
    || snap.source_digests.convergence_rel !== expectedRels.convergence_rel
    || snap.source_digests.approvals_rel !== expectedRels.approvals_rel) {
    return { ok: false, reason: 'snapshot_source_rel_mismatch' };
  }
  const { snapshot_digest: expectedDigest, snapshot_id: snapId, ...rest } = snap;
  const recomputed = hashSnapshotPayload(rest);
  if (recomputed !== expectedDigest || snapId !== `snap-${recomputed.slice(0, 16)}`) return { ok: false, reason: 'snapshot_digest_mismatch' };
  if (gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${snap.head}^{tree}`])?.toLowerCase() !== snap.tree) return { ok: false, reason: 'snapshot_git_commit_or_tree_mismatch' };
  if (computeCanonicalDiffSha256(cwd, snap.merge_base, snap.head, snap.tree) !== snap.diff_sha256) return { ok: false, reason: 'snapshot_diff_digest_mismatch' };
  const projectDir = path.join(stateRoot, 'projects', slug);
  const branchId = sha256(snap.branch);
  for (const [rel, expectedSha, errCode, shaOpts] of [
    [snap.source_digests.review_log_rel, snap.source_digests.review_log_sha256, 'predecessor_review_log_digest_mismatch', { filterJsonlAuthoritative: true, branchFilterId: branchId }],
    [snap.source_digests.ledger_rel, snap.source_digests.ledger_sha256, 'predecessor_ledger_digest_mismatch', { filterLedgerAuthoritative: true }],
    [snap.source_digests.convergence_rel, snap.source_digests.convergence_sha256, 'predecessor_convergence_digest_mismatch', {}],
    [snap.source_digests.approvals_rel, snap.source_digests.approvals_sha256, 'predecessor_approvals_digest_mismatch', { filterJsonlAuthoritative: true }],
  ] as const) {
    const live = computeFileShaOrNull(projectDir, path.join(projectDir, rel), env, shaOpts);
    if (!live.ok || live.sha !== expectedSha) return { ok: false, reason: errCode };
  }
  if (!snap.source_digests.review_log_sha256 && !snap.source_digests.ledger_sha256 && !opts.allowEmptyViaPredecessorHop) {
    return { ok: false, reason: 'predecessor_snapshot_missing_source_artifacts' };
  }
  return { ok: true };
}

export function verifyGovernanceRecords(task: TaskContinuityRecord, env: Env):
  | { ok: true; holds: TaskHoldRecord[]; receipts: TaskTestReceipt[]; approvals: ExactHeadApprovalRecord[] }
  | { ok: false; reason: string } {
  if (task.holds !== undefined && !Array.isArray(task.holds)) return { ok: false, reason: 'holds_not_array' };
  if (task.test_receipts !== undefined && !Array.isArray(task.test_receipts)) return { ok: false, reason: 'test_receipts_not_array' };
  if (task.exact_head_approvals !== undefined && !Array.isArray(task.exact_head_approvals)) return { ok: false, reason: 'exact_head_approvals_not_array' };
  const holds: TaskHoldRecord[] = [], receipts: TaskTestReceipt[] = [], approvals: ExactHeadApprovalRecord[] = [];
  for (const h of task.holds ?? []) {
    if (!h || typeof h !== 'object' || Array.isArray(h)) return { ok: false, reason: 'hold_record_malformed' };
    if (!isAuthoritativeForChannel(h, env)) continue;
    const { hold_sha256, ...rest } = h;
    if (typeof hold_sha256 !== 'string' || !SHA64_RE.test(hold_sha256) || hashHoldPayload(rest, task.task_id) !== hold_sha256) return { ok: false, reason: 'hold_record_digest_mismatch' };
    if (typeof h.set_by !== 'string' || !isValidGovernanceActor(h.set_by) || (h.cleared_by !== undefined && (typeof h.cleared_by !== 'string' || !isValidGovernanceActor(h.cleared_by)))) return { ok: false, reason: 'hold_record_disallowed_actor' };
    holds.push(h);
  }
  for (const r of task.test_receipts ?? []) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, reason: 'test_receipt_malformed' };
    if (!isAuthoritativeForChannel(r, env)) continue;
    const { receipt_sha256, ...rest } = r;
    if (typeof receipt_sha256 !== 'string' || !SHA64_RE.test(receipt_sha256) || hashReceiptPayload(rest, task.task_id) !== receipt_sha256) return { ok: false, reason: 'test_receipt_digest_mismatch' };
    receipts.push(r);
  }
  for (const a of task.exact_head_approvals ?? []) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, reason: 'exact_head_approval_malformed' };
    if (!isAuthoritativeForChannel(a, env)) continue;
    const { approval_sha256, ...rest } = a;
    if (typeof approval_sha256 !== 'string' || !SHA64_RE.test(approval_sha256) || hashApprovalPayload(rest, task.task_id) !== approval_sha256) return { ok: false, reason: 'exact_head_approval_digest_mismatch' };
    if (typeof a.approved_by !== 'string' || !isValidGovernanceActor(a.approved_by)) return { ok: false, reason: 'exact_head_approval_disallowed_actor' };
    approvals.push(a);
  }
  return { ok: true, holds, receipts, approvals };
}

export function activeHoldState(holds: readonly TaskHoldRecord[]) {
  let ship: TaskHoldRecord | null = null, stop: TaskHoldRecord | null = null;
  for (const h of holds) {
    if (h.kind === 'ship_hold') ship = h.active ? h : null;
    else if (h.kind === 'stop_owner_hold') stop = h.active ? h : null;
  }
  return { ship_hold: ship, stop_owner_hold: stop, blocking_dispatch: Boolean(stop), blocking_ship: Boolean(ship || stop) };
}

export function parseUnifiedZeroLines(diffText: string): { added: Record<string, string[]>; removed: Record<string, string[]> } {
  const added: Record<string, string[]> = {}, removed: Record<string, string[]> = {};
  let curFile: string | null = null, prevFile: string | null = null;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('--- a/')) { prevFile = line.slice(6).trim(); continue; }
    if (line.startsWith('--- /dev/null')) { prevFile = null; continue; }
    if (line.startsWith('+++ b/')) { curFile = line.slice(6).trim(); continue; }
    if (line.startsWith('+++ /dev/null')) { curFile = prevFile; continue; }
    if (!curFile || line.startsWith('@@ ') || line.startsWith('diff --git ')) continue;
    if (line.startsWith('+')) (added[curFile] ??= []).push(line.slice(1));
    else if (line.startsWith('-')) (removed[curFile] ??= []).push(line.slice(1));
  }
  return { added, removed };
}

export function readTreeOrWorkFile(cwd: string, rev: GitRevSnapshot, rel: string, useWorkTree: boolean, maxBytes: number): { ok: true; content: string } | { ok: false; oversize?: boolean } {
  if (!useWorkTree) {
    const raw = gitRawOut(cwd, ['cat-file', '-p', `${rev.tree}:${rel}`]);
    if (!raw) return { ok: false };
    return raw.length > maxBytes ? { ok: false, oversize: true } : { ok: true, content: raw.toString('utf8') };
  }
  try {
    const full = path.join(cwd, rel), st = fs.lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false };
    if (st.size > maxBytes) return { ok: false, oversize: true };
    return { ok: true, content: fs.readFileSync(full, 'utf8') };
  } catch { return { ok: false }; }
}

export function parsePorcelainZ(buf: Buffer | null): string[] {
  if (!buf) return [];
  const out: string[] = [], parts = buf.toString('utf8').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2), filePath = entry.slice(3);
    if (filePath) out.push(filePath);
    if (xy.includes('R') || xy.includes('C')) i++;
  }
  return out;
}

export function resolveRowHexCommit(cwd: string, row: Record<string, unknown>): string {
  const full = [row.commit_full, row.commit, row.head].find((v): v is string => typeof v === 'string' && SHA40_RE.test(v.trim()));
  if (full) return full.trim().toLowerCase();
  const raw = typeof row.commit === 'string' ? row.commit.trim() : '';
  if (!/^[0-9a-f]{7,40}$/i.test(raw)) return '';
  return gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`])?.toLowerCase() ?? '';
}

export function hasAncestorBranch(task: TaskContinuityRecord, env: Env, startBranch: string, targetBranch: string): boolean {
  const seen = new Set<string>(), trs = Array.isArray(task.transitions) ? task.transitions : [];
  let cur = startBranch;
  while (cur && !seen.has(cur)) {
    if (cur === targetBranch) return true;
    seen.add(cur);
    const tr = [...trs].reverse().find(t => t && typeof t === 'object' && !Array.isArray(t) && t.to_branch === cur && isAuthoritativeForChannel(t, env));
    if (!tr) break;
    cur = tr.from_branch;
  }
  return false;
}
