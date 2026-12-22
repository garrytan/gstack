/** Strict fail-closed exact-tree cross-branch review continuity with O(1) branch-keyed lookup. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey } from './approval-record';
import { sanitizeSlug, slugFromEnvironment } from './bin-context';
import { hasBlockingOrUnlocatedVoiceRow, hasUnlocatedVoiceBlockerAt, makeLazyOutsideDiff, readVoiceOpenBlockersAt, withLedgerFileLock, type LedgerLockOptions, type UnconsumedReviewStart } from './branch-review-starts';
import { isAuthoritativeForChannel, isLabOriginatedRecord, isLabSession, stampToolProvenance, type StampedProvenanceFields } from './lab-provenance';
import { scan as scanSecrets } from './redact-engine';
import { validatePersistedConvergenceState } from './review-convergence-log';
import { isStopPermanentWithLedger, voiceClassFromLogRow } from './review-convergence-voices';
import { isHardPermanentStopLock, isPreservedMachineLocalStopReason } from './review-stop-policy';
import { isGstackActor } from './ruled-notes';
import { resolveBaseBranch } from './ship-policy';
import { spawnSync } from './spawn-sync';
import { resolveBase } from './gate-diff/git';
import { resolveStateRoot } from './state-root';
import { branchRoundsPath, hasAnchoredFullPrior, isVerifiedResolvedRound, readBranchRoundLedger, readBranchRoundSummary, readExactRevision, type BranchReviewRound, type BranchRoundLedger, type BranchRoundStop, type ExactRevision } from './branch-review-rounds';
import { buildRescopePredecessorHint, computeRescopeApprovalBinding, evaluateRescopeSuccessor, verifyRescopeApprovalStore, type InheritedReproducerRef, type RescopePredecessorHint, type RescopeSuccessorEvaluation, type RescopeSuccessorSpec } from './review-rescope-successor';

type Env = NodeJS.ProcessEnv;
const SHA40_RE = /^[0-9a-f]{40}$/i, SHA64_RE = /^[0-9a-f]{64}$/i, TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_FILE_BYTES = 2 * 1024 * 1024, MAX_VOICE_LOG_BYTES = 8 * 1024 * 1024;
const GIT_ENV: Env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
const DISALLOWED_ACTORS = new Set(['agent', 'bot', 'self', 'gstack', 'claude', 'codex', 'gemini', 'assistant', 'ai', 'llm', 'automation', 'auto']);
const ALL_VOICE_SKILLS = new Set(['adversarial-review', 'edge-case-audit', 'codex-review']), VOICE_PASS_IDS = new Set(['adversarial-review', 'codex-review', 'edge-case-audit', 'outside-voice']), NATIVE_SOURCES = new Set(['in-host', 'claude']), isVoiceRec = (r: BranchReviewRound) => Boolean(r.voices_only || (r.source === 'review-log' && ((typeof r.log_skill === 'string' && VOICE_PASS_IDS.has(r.log_skill)) || (typeof r.pass_id === 'string' && VOICE_PASS_IDS.has(r.pass_id)))));

export type TaskHoldKind = 'ship_hold' | 'stop_owner_hold';
export type TaskContinuityStatus = 'none' | 'verified_unchanged' | 'verified_changed' | 'ambiguous_fail_closed';
export interface TaskSnapshotPointer extends StampedProvenanceFields { snapshot_id: string; branch: string; slug: string; head: string; tree: string; merge_base: string; base_ref: string; diff_sha256: string; diff_digest_version?: 2; dirty?: true; source_digests: { review_log_rel: string; review_log_sha256: string | null; ledger_rel: string; ledger_sha256: string | null; convergence_rel: string; convergence_sha256: string | null; approvals_rel: string; approvals_sha256: string | null }; cost_hints?: { review_cost_usd?: number; implementation_cost_usd?: number; elapsed_wall_seconds?: number }; captured_at: string; snapshot_digest: string }
export interface TaskBranchTransition extends StampedProvenanceFields { transition_id: string; from_branch: string; to_branch: string; snapshot_id: string; snapshot_digest: string; from_head: string; from_tree: string; from_merge_base: string; from_diff_sha256: string; to_head_at_bind: string; to_tree_at_bind: string; kind?: 'continuity' | 'rescope_successor'; rescope?: RescopeSuccessorSpec; lineage_digest: string; recorded_at: string }
export interface TaskTestReceipt extends StampedProvenanceFields { id: string; command: string; status: 'pass' | 'fail'; head: string; tree: string; merge_base: string; diff_sha256: string; recorded_at: string; receipt_sha256: string }
export interface TaskHoldRecord extends StampedProvenanceFields { kind: TaskHoldKind; active: boolean; reason: string; set_by: string; set_at: string; cleared_at?: string; cleared_by?: string; hold_sha256: string }
export interface ExactHeadApprovalRecord extends StampedProvenanceFields { approval_id: string; scope: string; approved_head: string; approved_tree: string; approved_by: string; approved_at: string; approval_sha256: string }
export interface TaskContinuityRecord extends StampedProvenanceFields { v: 1; task_id: string; slug: string; created_at: string; updated_at: string; snapshots: TaskSnapshotPointer[]; transitions: TaskBranchTransition[]; test_receipts: TaskTestReceipt[]; holds: TaskHoldRecord[]; exact_head_approvals: ExactHeadApprovalRecord[] }
export interface BranchContinuityBinding extends StampedProvenanceFields { v: 1; task_id: string; slug: string; branch: string; transition_id: string; snapshot_id: string; lineage_digest: string; origin?: true; bound_at: string; binding_sha256: string }
export interface CarriedPredecessorHistory { predecessor_branch: string; review_log_path: string; ledger_path: string; lineage_logs: Array<{ branch: string; review_log_path: string; convergence_path: string }>; rounds: number; full: number; scoped: number; external_prior_rounds: number; external_prior_full: number; records: BranchReviewRound[]; stops?: BranchRoundStop[]; unresolved_blockers: string[]; unlocated_blocking: boolean; findings_closed: number; permanent_stop_locked: boolean; hard_stop_locked: boolean; persisted_convergence_rollback: boolean; costs: { review_cost_usd: number; implementation_cost_usd: number; total_cost_usd: number; elapsed_wall_seconds: number }; test_receipts: TaskTestReceipt[]; unconsumed_starts?: UnconsumedReviewStart[]; native_voice_covered: boolean; outside_voice_covered: boolean; voice_covered: boolean; latest_reviewed_head: string | null; latest_reviewed_tree: string | null; latest_certified: boolean }
export interface TaskContinuityEvaluation { status: TaskContinuityStatus; reason: string; task_id: string | null; predecessor_branch: string | null; predecessor_head: string | null; predecessor_tree: string | null; predecessor_merge_base: string | null; current_branch: string; current_head: string; current_tree: string; current_merge_base: string | null; current_diff_sha256: string | null; exact_head_matches: boolean; exact_content_matches: boolean; carried_history: CarriedPredecessorHistory | null; changed_files: string[]; rescope_successor?: RescopeSuccessorEvaluation; rescope_predecessor_hint?: RescopePredecessorHint; active_holds: { ship_hold: TaskHoldRecord | null; stop_owner_hold: TaskHoldRecord | null; blocking_dispatch: boolean; blocking_ship: boolean }; exact_head_approval: { present: boolean; valid: boolean; approved_head: string | null; approved_tree: string | null; approval_id: string | null; requires_refresh: boolean; reason: string }; mandatory_fresh_checks: { required: boolean; test_receipts_fresh: boolean; missing_or_stale_receipts: string[]; required_checks: string[] }; decision: { review_action: 'reuse_verified_review' | 'full_review_required' | 'blocked_by_hold'; gratuitous_full_review_avoided: boolean; approval_transferred: boolean; ship_allowed: boolean } }

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const isValidTaskId = (id: string): boolean => TASK_ID_RE.test(id) && id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\\');
const hasSecret = (text: string, env: Env): boolean => scanSecrets(text, { processEnv: env }).findings.some(f => f.severity !== 'WARN');
const canonicalJson = (v: unknown): string => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? '[' + v.map(canonicalJson).join(',') + ']' : '{' + Object.keys(v as Record<string, unknown>).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonicalJson((v as Record<string, unknown>)[k])).join(',') + '}';
const isValidActor = (by: string): boolean => { const t = by.trim(); if (!t || isGstackActor(t)) return false; const toks = t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean); return toks.length > 0 && !toks.some(x => x !== 'gstack' && DISALLOWED_ACTORS.has(x)); };
const gitOut = (cwd: string, args: string[]): string | null => { const r = spawnSync('git', ['--no-replace-objects', '-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, env: GIT_ENV }); return r.status === 0 ? (r.stdout ?? '').trim() : null; };
const gitRawOut = (cwd: string, args: string[]): Buffer | null => { const r = spawnSync('git', ['--no-replace-objects', '-c', 'core.quotePath=false', ...args], { cwd, timeout: 20_000, maxBuffer: 64 * 1024 * 1024, env: GIT_ENV }); return r.status === 0 ? (Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout ?? ''), 'utf8')) : null; };
const claimSlug = (cwd: string, env: Env): string => { const s = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim()); return (s && s !== '.' && s !== '..') ? s : (slugFromEnvironment(resolveStateRoot(env), cwd, { scope: 'repository', env }) || branchRoundsPath(cwd, env).slug); };
const taskKey = (id: string): string => `${sanitizeSlug(id).slice(0, 40) || 'task'}-${sha256(id).slice(0, 12)}`;
function readTargetRev(cwd: string, env: Env, explicitBranch?: string, targetRef?: string): ExactRevision | null {
  if (!targetRef || targetRef === 'HEAD') return readExactRevision(cwd, env, explicitBranch);
  const head = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`])?.toLowerCase(), tree = head ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() : null;
  if (!head || !tree || !SHA40_RE.test(head) || !SHA40_RE.test(tree)) return null;
  const loc = branchRoundsPath(cwd, env, explicitBranch); return { head, tree, wtree: tree, dirty: false, branch: loc.branch, slug: loc.slug };
}
function resolveMergeBase(cwd: string, baseRef: string, head: string): string | null {
  const b = baseRef.trim(); if (!b || b.startsWith('-') || b === 'HEAD' || SHA40_RE.test(b) || !SHA40_RE.test(head)) return null;
  const isFullRef = b.startsWith('refs/heads/') || b.startsWith('refs/remotes/'); if ((!isFullRef && b.startsWith('refs/')) || spawnSync('git', isFullRef ? ['check-ref-format', b] : ['check-ref-format', '--branch', b], { cwd, encoding: 'utf8', timeout: 5_000, env: GIT_ENV }).status !== 0) return null;
  const rb = resolveBase(b, cwd, head), spec = rb ? (rb.ref.startsWith('refs/') ? rb.ref : (gitOut(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/${rb.ref}^{commit}`]) ? `refs/remotes/${rb.ref}` : `refs/heads/${rb.ref}`)) : null, ref = spec ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${spec}^{commit}`])?.toLowerCase() : null, mb = ref && SHA40_RE.test(ref) ? gitOut(cwd, ['merge-base', '--end-of-options', ref, head])?.toLowerCase() : null; return mb && SHA40_RE.test(mb) ? mb : null;
}
function canonicalDiffSha(cwd: string, mb: string, head: string, tree: string, legacy = false): string | null {
  if (!SHA40_RE.test(mb) || !SHA40_RE.test(head) || !SHA40_RE.test(tree)) return null;
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null', ns = gitRawOut(cwd, legacy ? ['diff', '--name-status', '--no-renames', mb, head] : ['-c', 'diff.ignoreSubmodules=none', '-c', `diff.orderFile=${nullDev}`, '-c', 'diff.relative=false', 'diff', '--ignore-submodules=none', '--no-relative', '--name-status', '--no-renames', '--no-color', mb, head]), patch = gitRawOut(cwd, legacy ? ['-c', 'diff.algorithm=default', 'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', mb, head] : ['-c', 'diff.ignoreSubmodules=none', '-c', 'diff.submodule=short', '-c', 'diff.algorithm=default', '-c', 'diff.context=3', '-c', 'diff.interHunkContext=0', '-c', 'diff.suppressBlankEmpty=false', '-c', 'diff.indentHeuristic=true', '-c', `diff.orderFile=${nullDev}`, '-c', 'diff.relative=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'color.diff=never', 'diff', '--ignore-submodules=none', '--submodule=short', '-U3', '--no-relative', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', mb, head]);
  return ns && patch ? createHash('sha256').update(`v1\0${mb.toLowerCase()}\0${tree.toLowerCase()}\0`).update(ns).update('\0').update(patch).digest('hex') : null;
}
export function continuityPaths(env: Env, slug: string) {
  const stateRoot = resolveStateRoot(env), projectDir = path.join(stateRoot, 'projects', slug), root = path.join(projectDir, 'review-continuity'), ext = isLabSession(env) ? '.lab.json' : '.json', tasksDir = path.join(root, 'tasks'), branchesDir = path.join(root, 'branches');
  return { stateRoot, projectDir, root, tasksDir, branchesDir, projectLockFile: path.join(root, '.continuity.lock'), taskFile: (id: string) => path.join(tasksDir, `${taskKey(id)}${ext}`), stableTaskFile: (id: string) => path.join(tasksDir, `${taskKey(id)}.json`), branchFile: (b: string) => path.join(branchesDir, `${branchKey(b)}${ext}`), stableBranchFile: (b: string) => path.join(branchesDir, `${branchKey(b)}.json`) };
}
export function withContinuityProjectLock<T>(cwd: string, env: Env, fn: () => T, lockOpts?: LedgerLockOptions): T {
  const paths = continuityPaths(env, claimSlug(cwd, env));
  if (!isSafeUnderRoot(paths.stateRoot, paths.projectLockFile)) throw new Error('unsafe continuity lock path');
  return withLedgerFileLock(paths.projectLockFile, fn, lockOpts);
}
const branchRels = (b: string) => { const s = sanitizeSlug(b.replace(/\//g, '-')) || 'unknown', k = branchKey(b); return { review_log_rel: `${s}-reviews.jsonl`, ledger_rel: path.join('review-rounds', `${k}.json`), convergence_rel: path.join('review-convergence', `${k}.json`), approvals_rel: path.join('approvals', `${k}.jsonl`) }; };
const lstatSafe = (p: string): { exists: true; stat: fs.Stats } | { exists: false; enoent: boolean } => { try { return { exists: true, stat: fs.lstatSync(p) }; } catch (e) { return { exists: false, enoent: (e as NodeJS.ErrnoException)?.code === 'ENOENT' }; } };
function isSafeUnderRoot(rootDir: string, targetPath: string): boolean {
  const absRoot = path.resolve(rootDir), absTarget = path.resolve(targetPath), rel = path.relative(absRoot, absTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let realRoot = absRoot; try { realRoot = fs.realpathSync(absRoot); } catch {}
  for (let cur = absRoot, parts = rel.split(path.sep), i = 0; i < parts.length; i++) { cur = path.join(cur, parts[i]!); const ls = lstatSafe(cur); if (!ls.exists) { if (!ls.enoent) return false; break; } if (ls.stat.isSymbolicLink()) return false; }
  if (lstatSafe(absTarget).exists) { try { const rr = path.relative(realRoot, fs.realpathSync(absTarget)); if (!rr || rr.startsWith('..') || path.isAbsolute(rr)) return false; } catch { return false; } }
  return true;
}
function readSafeJson<T>(rootDir: string, filePath: string): { ok: true; data: T } | { ok: false; reason: string } {
  if (!isSafeUnderRoot(rootDir, filePath)) return { ok: false, reason: 'unsafe_or_symlink_path' };
  const ls = lstatSafe(filePath);
  if (!ls.exists) return { ok: false, reason: ls.enoent ? 'missing' : 'unreadable_file' };
  if (ls.stat.isSymbolicLink() || !ls.stat.isFile() || ls.stat.size > MAX_FILE_BYTES) return { ok: false, reason: 'symlink_or_oversize' };
  try { const p = JSON.parse(fs.readFileSync(filePath, 'utf8')); return p && typeof p === 'object' && !Array.isArray(p) ? { ok: true, data: p as T } : { ok: false, reason: 'not_object' }; } catch { return { ok: false, reason: 'unreadable_or_corrupt_json' }; }
}
function writeSafeJsonAtomic(rootDir: string, filePath: string, value: unknown): void {
  if (!isSafeUnderRoot(rootDir, filePath)) throw new Error(`unsafe continuity path: ${filePath}`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, filePath); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
const rowBidOf = (row: Record<string, unknown>): string | undefined => { const rb = row.review_binding && typeof row.review_binding === 'object' ? row.review_binding as Record<string, unknown> : undefined; return typeof rb?.branch_id === 'string' ? rb.branch_id.toLowerCase() : typeof row.logged_branch_id === 'string' ? row.logged_branch_id.toLowerCase() : undefined; };
function fileShaOrNull(rootDir: string, filePath: string, env: Env, opts: { filterJsonl?: boolean; branchFilterId?: string; filterLedger?: boolean; filterAsStable?: boolean } = {}): { ok: true; sha: string | null } | { ok: false; reason: string } {
  if (!isSafeUnderRoot(rootDir, filePath)) return { ok: false, reason: 'unsafe_or_symlink_path' };
  const ls = lstatSafe(filePath);
  if (!ls.exists) return ls.enoent ? { ok: true, sha: null } : { ok: false, reason: 'unreadable_file' };
  if (ls.stat.isSymbolicLink() || !ls.stat.isFile() || ls.stat.size > MAX_FILE_BYTES * 4) return { ok: false, reason: 'symlink_or_oversize' };
  try {
    const buf = fs.readFileSync(filePath), stableMode = opts.filterAsStable ?? !isLabSession(env);
    const okRec = (r: StampedProvenanceFields) => stableMode ? !isLabOriginatedRecord(r) : isAuthoritativeForChannel(r, env);
    if (opts.filterLedger && stableMode) {
      let p: Record<string, unknown>; try { p = JSON.parse(buf.toString('utf8')) as Record<string, unknown>; } catch { return { ok: true, sha: sha256(buf) }; }
      if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: true, sha: sha256(buf) };
      const f = (a: unknown) => Array.isArray(a) ? a.filter(x => x && typeof x === 'object' && okRec(x as StampedProvenanceFields)) : [];
      const rs = f(p.rounds), ss = f(p.stops), vs = f(p.voice_slots);
      if (!rs.length && !ss.length && !vs.length && !p.external_prior_rounds && !p.external_prior_full && !p.external_prior_stop_locked && !p.external_prior_hard_stop_locked) return { ok: true, sha: null };
      return { ok: true, sha: sha256(canonicalJson({ v: p.v, branch: p.branch, slug: p.slug, external_prior_rounds: p.external_prior_rounds, external_prior_full: p.external_prior_full, external_prior_stop_locked: p.external_prior_stop_locked, external_prior_hard_stop_locked: p.external_prior_hard_stop_locked, rounds: rs, stops: ss, voice_slots: vs })) };
    }
    if (opts.filterJsonl || opts.branchFilterId) {
      const kept: string[] = [];
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const p = JSON.parse(line) as Record<string, unknown>; if (p && typeof p === 'object') { if (opts.filterJsonl && stableMode && !okRec(p as StampedProvenanceFields)) continue; const bid = rowBidOf(p); if (opts.branchFilterId && bid && bid !== opts.branchFilterId) continue; } } catch {}
        kept.push(line);
      }
      return { ok: true, sha: kept.length ? sha256(kept.join('\n')) : null };
    }
    return { ok: true, sha: sha256(buf) };
  } catch { return { ok: false, reason: 'unreadable_file' }; }
}
const hashTagged = (tag: string, p: unknown) => sha256(`gstack-continuity-${tag}:v1\0${canonicalJson(p)}`);
const hashGov = (kind: string, tid: string, p: unknown) => sha256(`gstack-continuity-${kind}:v1\0${tid}\0${canonicalJson(p)}`);
const mergeBy = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined, key: (x: T) => string): T[] => { const seen = new Set<string>(), out: T[] = []; for (const x of [...(a ?? []), ...(b ?? [])]) { const k = key(x); if (!seen.has(k)) { seen.add(k); out.push(x); } } return out; };
const tsOf = (s?: string) => { const t = Date.parse(s ?? ''); return Number.isFinite(t) ? t : 0; };
const mergeTasks = (st: TaskContinuityRecord, lab: TaskContinuityRecord): TaskContinuityRecord => ({
  ...lab, created_at: st.created_at || lab.created_at, snapshots: mergeBy(st.snapshots, lab.snapshots, s => s?.snapshot_digest ?? canonicalJson(s)), transitions: mergeBy(st.transitions, lab.transitions, t => t?.lineage_digest ?? canonicalJson(t)),
  test_receipts: mergeBy(st.test_receipts, lab.test_receipts, r => r?.receipt_sha256 ?? canonicalJson(r)).sort((a, b) => { const d = tsOf(a?.recorded_at) - tsOf(b?.recorded_at); return d !== 0 ? d : (a?.status === 'fail' ? 1 : 0) - (b?.status === 'fail' ? 1 : 0); }),
  exact_head_approvals: mergeBy(st.exact_head_approvals, lab.exact_head_approvals, a => a?.approval_sha256 ?? canonicalJson(a)).sort((a, b) => tsOf(a?.approved_at) - tsOf(b?.approved_at)),
  holds: mergeBy(st.holds, lab.holds, h => h?.hold_sha256 ?? canonicalJson(h)).sort((a, b) => { const d = tsOf(a?.cleared_at ?? a?.set_at) - tsOf(b?.cleared_at ?? b?.set_at); return d !== 0 ? d : (a?.active ? 1 : 0) - (b?.active ? 1 : 0); }),
});
function resolveBindingFile(paths: ReturnType<typeof continuityPaths>, branch: string, env: Env): { state: 'none' } | { state: 'file'; file: string } | { state: 'error'; reason: string } {
  const labF = paths.branchFile(branch), stF = paths.stableBranchFile(branch);
  if (!isLabSession(env)) { if (!isSafeUnderRoot(paths.stateRoot, labF)) return { state: 'error', reason: 'unsafe_or_symlink_path' }; const ls = lstatSafe(labF); return !ls.exists && ls.enoent ? { state: 'none' } : { state: 'file', file: labF }; }
  if (!isSafeUnderRoot(paths.stateRoot, labF) || !isSafeUnderRoot(paths.stateRoot, stF)) return { state: 'error', reason: 'unsafe_or_symlink_path' };
  const lLs = lstatSafe(labF), sLs = lstatSafe(stF), lMiss = !lLs.exists && lLs.enoent, sMiss = !sLs.exists && sLs.enoent;
  if (lMiss && sMiss) return { state: 'none' }; if (lMiss) return { state: 'file', file: stF }; if (sMiss) return { state: 'file', file: labF };
  const lr = readSafeJson<BranchContinuityBinding>(paths.stateRoot, labF), sr = readSafeJson<BranchContinuityBinding>(paths.stateRoot, stF);
  if (!sr.ok) return { state: 'error', reason: sr.reason }; if (!lr.ok) return { state: 'error', reason: lr.reason };
  const lb = lr.data, sb = sr.data; return lb.task_id === sb.task_id && lb.transition_id === sb.transition_id && lb.snapshot_id === sb.snapshot_id && lb.lineage_digest === sb.lineage_digest && Boolean(lb.origin) === Boolean(sb.origin) ? { state: 'file', file: stF } : { state: 'error', reason: 'lab_stable_binding_conflict' };
}
function loadTaskRecord(paths: ReturnType<typeof continuityPaths>, taskId: string, slug: string, env: Env): { ok: true; data: TaskContinuityRecord } | { ok: false; reason: string } {
  const valid = (d: TaskContinuityRecord) => isAuthoritativeForChannel(d, env) && d.v === 1 && d.task_id === taskId && d.slug === slug && Array.isArray(d.snapshots) && Array.isArray(d.transitions) && Array.isArray(d.test_receipts) && Array.isArray(d.holds) && Array.isArray(d.exact_head_approvals);
  const r = readSafeJson<TaskContinuityRecord>(paths.stateRoot, paths.taskFile(taskId));
  if (!isLabSession(env)) return !r.ok ? r : valid(r.data) ? r : { ok: false, reason: 'identity_mismatch' };
  const s = readSafeJson<TaskContinuityRecord>(paths.stateRoot, paths.stableTaskFile(taskId));
  if ((!r.ok && r.reason !== 'missing') || (!s.ok && s.reason !== 'missing')) return !r.ok && r.reason !== 'missing' ? r : s;
  if ((r.ok && !valid(r.data)) || (s.ok && !valid(s.data))) return { ok: false, reason: 'identity_mismatch' };
  return r.ok && s.ok ? { ok: true, data: mergeTasks(s.data, r.data) } : r.ok ? r : s.ok ? s : { ok: false, reason: 'missing' };
}
function mutateTask<T>(cwd: string, env: Env, taskId: string, fn: (task: TaskContinuityRecord, paths: ReturnType<typeof continuityPaths>, slug: string) => T): { ok: true; value: T; taskFile: string } | { ok: false; error: string } {
  if (!isValidTaskId(taskId) || hasSecret(taskId, env)) return { ok: false, error: 'invalid or secret-like task_id' };
  const slug = claimSlug(cwd, env), paths = continuityPaths(env, slug), tf = paths.taskFile(taskId);
  if (!isSafeUnderRoot(paths.stateRoot, paths.projectLockFile) || !isSafeUnderRoot(paths.stateRoot, tf)) return { ok: false, error: `unsafe continuity path: ${tf}` };
  try {
    const value = withLedgerFileLock(paths.projectLockFile, () => withLedgerFileLock(tf, () => {
      const now = new Date().toISOString(), loaded = loadTaskRecord(paths, taskId, slug, env);
      let task: TaskContinuityRecord;
      if (loaded.ok) task = { ...loaded.data, snapshots: [...loaded.data.snapshots], transitions: [...loaded.data.transitions], test_receipts: [...loaded.data.test_receipts], holds: [...loaded.data.holds], exact_head_approvals: [...loaded.data.exact_head_approvals], ...stampToolProvenance(env) };
      else if (loaded.reason === 'missing') task = { v: 1, task_id: taskId, slug, created_at: now, updated_at: now, snapshots: [], transitions: [], test_receipts: [], holds: [], exact_head_approvals: [], ...stampToolProvenance(env) };
      else throw new Error(`cannot read task continuity record: ${loaded.reason}`);
      const out = fn(task, paths, slug); task.updated_at = now; writeSafeJsonAtomic(paths.stateRoot, tf, task); return out;
    }));
    return { ok: true, value, taskFile: tf };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
function findArtifactCommit(cwd: string, env: Env, projectDir: string, branch: string): string | null {
  const rels = branchRels(branch), bid = sha256(branch), logAbs = path.join(projectDir, rels.review_log_rel);
  const ls = isSafeUnderRoot(projectDir, logAbs) ? lstatSafe(logAbs) : null;
  if (ls?.exists && !ls.stat.isSymbolicLink() && ls.stat.isFile() && ls.stat.size <= MAX_VOICE_LOG_BYTES) {
    let best: string | null = null;
    for (const line of fs.readFileSync(logAbs, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line) as Record<string, unknown>; if (r && typeof r === 'object' && !Array.isArray(r) && r.via === 'ship' && isAuthoritativeForChannel(r, env)) { const rb = rowBidOf(r); if ((!rb || rb === bid) && typeof r.commit_full === 'string' && SHA40_RE.test(r.commit_full)) best = r.commit_full.toLowerCase(); } } catch {}
    }
    if (best && gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${best}^{commit}`])) return best;
  }
  const led = readSafeJson<BranchRoundLedger>(projectDir, path.join(projectDir, rels.ledger_rel));
  const last = led.ok ? (led.data.rounds ?? []).filter(r => isAuthoritativeForChannel(r, env) && SHA40_RE.test(r.head)).at(-1)?.head.toLowerCase() : null;
  return last && gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${last}^{commit}`]) ? last : null;
}
function buildSnapshot(cwd: string, env: Env, branch: string, base: string | undefined, opts: { reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number; allowMissingRef?: boolean } = {}): { ok: true; snapshot: TaskSnapshotPointer; slug: string } | { ok: false; error: string } {
  const curBranch = branchRoundsPath(cwd, env).branch, slug = claimSlug(cwd, env), paths = continuityPaths(env, slug);
  let targetRef: string | undefined;
  if (branch !== curBranch) {
    if (gitOut(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])) targetRef = `refs/heads/${branch}`;
    else if (opts.allowMissingRef) { targetRef = findArtifactCommit(cwd, env, paths.projectDir, branch) ?? undefined; if (!targetRef) return { ok: false, error: `predecessor branch ${branch} not found and has no verified commit in review artifacts` }; }
    else return { ok: false, error: `branch ${branch} ref does not exist` };
  }
  const rev = readTargetRev(cwd, env, branch, targetRef);
  if (!rev) return { ok: false, error: `unable to read git revision for ${branch}` };
  const baseRef = resolveBaseBranch(cwd, base), mb = resolveMergeBase(cwd, baseRef, rev.head), dsha = mb ? canonicalDiffSha(cwd, mb, rev.head, rev.tree) : null;
  if (!mb || !dsha) return { ok: false, error: `unable to resolve merge-base/diff against ${baseRef}` };
  const rels = branchRels(branch), bid = sha256(branch);
  const rSha = fileShaOrNull(paths.projectDir, path.join(paths.projectDir, rels.review_log_rel), env, { filterJsonl: true, branchFilterId: bid }), lSha = fileShaOrNull(paths.projectDir, path.join(paths.projectDir, rels.ledger_rel), env, { filterLedger: true });
  const cSha = fileShaOrNull(paths.projectDir, path.join(paths.projectDir, rels.convergence_rel), env), aSha = fileShaOrNull(paths.projectDir, path.join(paths.projectDir, rels.approvals_rel), env, { filterJsonl: true });
  const ledValid = readSafeJson<BranchRoundLedger>(paths.projectDir, path.join(paths.projectDir, rels.ledger_rel));
  if (!rSha.ok || !lSha.ok || !cSha.ok || !aSha.ok || (!ledValid.ok && ledValid.reason !== 'missing')) return { ok: false, error: 'unsafe, corrupt, or unreadable predecessor review artifact' };
  if (!rSha.sha && !lSha.sha) return { ok: false, error: `branch ${branch} has no review artifacts to snapshot` };
  const costHints = (opts.reviewCostUsd !== undefined || opts.implCostUsd !== undefined || opts.elapsedWallSeconds !== undefined) ? { ...(opts.reviewCostUsd !== undefined ? { review_cost_usd: opts.reviewCostUsd } : {}), ...(opts.implCostUsd !== undefined ? { implementation_cost_usd: opts.implCostUsd } : {}), ...(opts.elapsedWallSeconds !== undefined ? { elapsed_wall_seconds: opts.elapsedWallSeconds } : {}) } : undefined;
  const payload: Omit<TaskSnapshotPointer, 'snapshot_digest' | 'snapshot_id'> = { branch, slug, head: rev.head, tree: rev.tree, merge_base: mb, base_ref: baseRef, diff_sha256: dsha, diff_digest_version: 2, ...(rev.dirty ? { dirty: true } : {}), source_digests: { ...rels, review_log_sha256: rSha.sha, ledger_sha256: lSha.sha, convergence_sha256: cSha.sha, approvals_sha256: aSha.sha }, ...(costHints ? { cost_hints: costHints } : {}), captured_at: new Date().toISOString(), ...stampToolProvenance(env) };
  const d = hashTagged('snapshot', payload);
  return { ok: true, slug, snapshot: { ...payload, snapshot_id: `snap-${d.slice(0, 16)}`, snapshot_digest: d } };
}
function readOwnerBinding(paths: ReturnType<typeof continuityPaths>, branch: string, env: Env): { state: 'none' } | { state: 'error' } | { state: 'bound'; binding: BranchContinuityBinding } {
  const rb = resolveBindingFile(paths, branch, env); if (rb.state !== 'file') return rb.state === 'none' ? { state: 'none' } : { state: 'error' };
  const r = readSafeJson<BranchContinuityBinding>(paths.stateRoot, rb.file); if (!r.ok) return { state: 'error' };
  return isAuthoritativeForChannel(r.data, env) ? { state: 'bound', binding: r.data } : rb.file.endsWith('.lab.json') ? { state: 'none' } : { state: 'error' };
}
function ensureOriginBinding(paths: ReturnType<typeof continuityPaths>, slug: string, taskId: string, branch: string, snapId: string, env: Env): void {
  const bf = paths.branchFile(branch), ls = lstatSafe(bf);
  if (ls.exists || !ls.enoent) return;
  const bP: Omit<BranchContinuityBinding, 'binding_sha256'> = { v: 1, task_id: taskId, slug, branch, transition_id: 'origin', snapshot_id: snapId, lineage_digest: sha256(`origin:${slug}:${taskId}:${branch}`), origin: true, bound_at: new Date().toISOString(), ...stampToolProvenance(env) };
  writeSafeJsonAtomic(paths.stateRoot, bf, { ...bP, binding_sha256: hashTagged('binding', bP) });
}
function assertNonLowering(task: TaskContinuityRecord, branch: string, env: Env, opts: { reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number }) {
  for (const v of [opts.reviewCostUsd, opts.implCostUsd, opts.elapsedWallSeconds]) if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) throw new Error('invalid non-finite or negative cost/elapsed hint');
  let rev: number | undefined, impl: number | undefined, wall: number | undefined;
  for (const s of task.snapshots ?? []) {
    if (s.branch !== branch || !isAuthoritativeForChannel(s, env) || !s.cost_hints) continue;
    if (typeof s.cost_hints.review_cost_usd === 'number') rev = Math.max(rev ?? 0, s.cost_hints.review_cost_usd); if (typeof s.cost_hints.implementation_cost_usd === 'number') impl = Math.max(impl ?? 0, s.cost_hints.implementation_cost_usd); if (typeof s.cost_hints.elapsed_wall_seconds === 'number') wall = Math.max(wall ?? 0, s.cost_hints.elapsed_wall_seconds);
  }
  if ((opts.reviewCostUsd !== undefined && rev !== undefined && opts.reviewCostUsd < rev) || (opts.implCostUsd !== undefined && impl !== undefined && opts.implCostUsd < impl) || (opts.elapsedWallSeconds !== undefined && wall !== undefined && opts.elapsedWallSeconds < wall)) throw new Error('cannot lower recorded cost or elapsed hints');
  return { reviewCostUsd: opts.reviewCostUsd ?? rev, implCostUsd: opts.implCostUsd ?? impl, elapsedWallSeconds: opts.elapsedWallSeconds ?? wall };
}
export function recordTaskSnapshot(cwd: string, env: Env = process.env, opts: { taskId: string; branch?: string; base?: string; reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number }) {
  if (!isValidTaskId(opts.taskId) || hasSecret(opts.taskId, env)) return { ok: false as const, error: 'invalid or secret-like task_id' };
  const branch = branchRoundsPath(cwd, env, opts.branch).branch, slug = claimSlug(cwd, env), paths = continuityPaths(env, slug);
  if (!isSafeUnderRoot(paths.stateRoot, paths.projectLockFile)) return { ok: false as const, error: 'unsafe continuity lock path' };
  try {
    return withLedgerFileLock(paths.projectLockFile, () => {
      const own = readOwnerBinding(paths, branch, env);
      if (own.state === 'error' || (own.state === 'bound' && own.binding.task_id !== opts.taskId)) return { ok: false as const, error: `branch ${branch} is already owned by another task` };
      const mut = mutateTask(cwd, env, opts.taskId, task => {
        const cap = buildSnapshot(cwd, env, branch, opts.base, assertNonLowering(task, branch, env, opts));
        if (!cap.ok) throw new Error(cap.error);
        task.snapshots.push(cap.snapshot);
        return cap.snapshot;
      });
      if (!mut.ok) return mut;
      if (own.state === 'none') ensureOriginBinding(paths, slug, opts.taskId, branch, mut.value.snapshot_id, env);
      return { ok: true as const, snapshot: mut.value, taskFile: mut.taskFile };
    });
  } catch (e) { return { ok: false as const, error: (e as Error).message }; }
}
export function recordTaskBranchTransition(cwd: string, env: Env = process.env, opts: {
  taskId: string; fromBranch: string; toBranch?: string; base?: string;
  reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number;
  kind?: 'continuity' | 'rescope_successor';
  rescope?: Omit<RescopeSuccessorSpec, 'approval_binding_sha256'>;
}) {
  if (!isValidTaskId(opts.taskId) || hasSecret(opts.taskId, env)) return { ok: false as const, error: 'invalid or secret-like task_id' };
  const fromBranch = opts.fromBranch.trim(), curBranch = branchRoundsPath(cwd, env).branch, toBranch = opts.toBranch?.trim() || curBranch;
  if (!fromBranch || !toBranch || fromBranch === toBranch) return { ok: false as const, error: 'transition requires distinct --from and --to branches' };
  const toRev = readTargetRev(cwd, env, toBranch, toBranch !== curBranch ? `refs/heads/${toBranch}` : undefined);
  if (!toRev) return { ok: false as const, error: 'unable to read current git revision for target branch' };
  const isRescope = opts.kind === 'rescope_successor';
  if (isRescope && !opts.rescope) return { ok: false as const, error: 'rescope_successor transition requires redesign metadata, scope summary, rejection reason, and inherited reproducers' };
  const slug = claimSlug(cwd, env), paths = continuityPaths(env, slug), bf = paths.branchFile(toBranch);
  if (!isSafeUnderRoot(paths.stateRoot, paths.projectLockFile) || !isSafeUnderRoot(paths.stateRoot, bf)) return { ok: false as const, error: 'unsafe continuity path' };
  try {
    return withLedgerFileLock(paths.projectLockFile, () => {
      const fromOwn = readOwnerBinding(paths, fromBranch, env);
      if (fromOwn.state === 'error' || (fromOwn.state === 'bound' && fromOwn.binding.task_id !== opts.taskId)) return { ok: false as const, error: `source branch ${fromBranch} belongs to another task` };
      if (fromOwn.state === 'bound' && fromOwn.binding.origin !== true) return { ok: false as const, error: `multi-hop transition from already-bound branch ${fromBranch} prohibited` };
      const toOwn = readOwnerBinding(paths, toBranch, env);
      if (toOwn.state !== 'none') return { ok: false as const, error: `target branch ${toBranch} is already bound (rebinding prohibited)` };
      const mut = mutateTask(cwd, env, opts.taskId, task => {
        if ((task.transitions ?? []).some(t => t && typeof t === 'object' && t.from_branch === toBranch && isAuthoritativeForChannel(t, env))) throw new Error(`cyclic branch transition (${fromBranch} -> ${toBranch}) prohibited`);
        const costs = assertNonLowering(task, fromBranch, env, opts);
        let snap = [...(task.snapshots ?? [])].reverse().find(s => s && typeof s === 'object' && s.branch === fromBranch && isAuthoritativeForChannel(s, env)) ?? null;
        const cap = buildSnapshot(cwd, env, fromBranch, opts.base, { ...costs, allowMissingRef: true });
        const hasNewCosts = (opts.reviewCostUsd ?? 0) > (snap?.cost_hints?.review_cost_usd ?? 0) || (opts.implCostUsd ?? 0) > (snap?.cost_hints?.implementation_cost_usd ?? 0) || (opts.elapsedWallSeconds ?? 0) > (snap?.cost_hints?.elapsed_wall_seconds ?? 0);
        if (cap.ok) { snap = cap.snapshot; task.snapshots.push(snap); } else if (!snap || !/^(?:unable to read git revision for |predecessor branch .+ not found and has no verified commit)/.test(cap.error) || hasNewCosts) throw new Error(cap.error);
        let rescopeSpec: RescopeSuccessorSpec | undefined;
        if (isRescope && opts.rescope) {
          const baseRef = resolveBaseBranch(cwd, opts.base);
          const toMb = resolveMergeBase(cwd, baseRef, toRev.head);
          const toDiffSha = toMb ? canonicalDiffSha(cwd, toMb, toRev.head, toRev.tree) : null;
          if (!toMb || !toDiffSha) throw new Error(`unable to resolve merge-base/diff against ${baseRef} for rescope_successor`);
          const bindingSha = computeRescopeApprovalBinding({ task_id: opts.taskId, slug, from_branch: fromBranch, from_head: snap.head, from_tree: snap.tree, to_branch: toBranch, to_head: toRev.head, to_tree: toRev.tree, scope_summary: opts.rescope.scope_summary, rejection_reason: opts.rescope.original_rejection_reason });
          rescopeSpec = { ...opts.rescope, approval_binding_sha256: bindingSha };
          const carried = readPredecessorEvidence(cwd, env, slug, snap, baseRef, toBranch, toRev.head, toRev.tree);
          const predSummary = readBranchRoundSummary(cwd, env, { branch: fromBranch, head: snap.head, base: baseRef, skipContinuity: true });
          const predLoc = branchRoundsPath(cwd, env, fromBranch);
          const predLedger = readBranchRoundLedger(predLoc.file, fromBranch, predLoc.slug);
          const gov = verifyGovernance(task, env);
          if (!gov.ok) throw new Error(`cannot verify task governance for rescope_successor: ${gov.reason}`);
          const ev = evaluateRescopeSuccessor(cwd, env, { taskId: opts.taskId, slug, baseRef, snap, toBranch, toHeadAtBind: toRev.head, toTreeAtBind: toRev.tree, liveRev: toRev, mergeBase: toMb, diffSha256: toDiffSha, spec: rescopeSpec, carried, predSummary, predLedger, receipts: gov.receipts, hasLocalRoundAtBind: false });
          if (!ev.verified) throw new Error(`rescope_successor refused: ${ev.reason}`);
        }
        const now = new Date().toISOString();
        const trP: Omit<TaskBranchTransition, 'lineage_digest' | 'transition_id'> = { from_branch: fromBranch, to_branch: toBranch, snapshot_id: snap.snapshot_id, snapshot_digest: snap.snapshot_digest, from_head: snap.head, from_tree: snap.tree, from_merge_base: snap.merge_base, from_diff_sha256: snap.diff_sha256, to_head_at_bind: toRev.head, to_tree_at_bind: toRev.tree, ...(isRescope && rescopeSpec ? { kind: 'rescope_successor' as const, rescope: rescopeSpec } : {}), recorded_at: now, ...stampToolProvenance(env) };
        const lin = hashTagged('transition', { ...trP, slug }), transition: TaskBranchTransition = { ...trP, transition_id: `tr-${lin.slice(0, 16)}`, lineage_digest: lin };
        task.transitions.push(transition);
        const bP: Omit<BranchContinuityBinding, 'binding_sha256'> = { v: 1, task_id: opts.taskId, slug, branch: toBranch, transition_id: transition.transition_id, snapshot_id: snap.snapshot_id, lineage_digest: lin, bound_at: now, ...stampToolProvenance(env) };
        return { transition, binding: { ...bP, binding_sha256: hashTagged('binding', bP) } as BranchContinuityBinding, snapshot: snap };
      });
      if (!mut.ok) return mut;
      if (fromOwn.state === 'none') ensureOriginBinding(paths, slug, opts.taskId, fromBranch, mut.value.snapshot.snapshot_id, env);
      writeSafeJsonAtomic(paths.stateRoot, bf, mut.value.binding);
      return { ok: true as const, ...mut.value };
    });
  } catch (e) { return { ok: false as const, error: (e as Error).message }; }
}
export function recordTaskTestReceipt(cwd: string, env: Env = process.env, opts: { taskId: string; base?: string; id?: string; command: string; status: 'pass' | 'fail' }) {
  if (!opts.command.trim() || hasSecret(opts.command, env) || (opts.id && hasSecret(opts.id, env))) return { ok: false as const, error: 'invalid or secret-like receipt metadata' };
  const rev = readExactRevision(cwd, env), baseRef = resolveBaseBranch(cwd, opts.base), mb = rev ? resolveMergeBase(cwd, baseRef, rev.head) : null, dsha = rev && mb ? canonicalDiffSha(cwd, mb, rev.head, rev.tree) : null;
  if (!rev || (opts.status === 'pass' && rev.dirty) || !mb || !dsha) return { ok: false as const, error: rev && opts.status === 'pass' && rev.dirty ? 'cannot record a passing test receipt on a dirty working tree' : `unable to resolve git revision or merge-base against ${baseRef}` };
  const now = new Date().toISOString(), p: Omit<TaskTestReceipt, 'receipt_sha256'> = { id: opts.id?.trim() || `receipt-${sha256(`${opts.command}:${rev.head}:${now}`).slice(0, 12)}`, command: opts.command.trim(), status: opts.status, head: rev.head, tree: rev.tree, merge_base: mb, diff_sha256: dsha, recorded_at: now, ...stampToolProvenance(env) };
  const mut = mutateTask(cwd, env, opts.taskId, t => { const r: TaskTestReceipt = { ...p, receipt_sha256: hashGov('receipt', opts.taskId, p) }; t.test_receipts.push(r); return r; }); return mut.ok ? { ok: true as const, receipt: mut.value } : mut;
}
export function recordTaskHold(cwd: string, env: Env = process.env, opts: { taskId: string; kind: TaskHoldKind; reason: string; by: string; clear?: boolean }) {
  if ((opts.kind !== 'ship_hold' && opts.kind !== 'stop_owner_hold') || !opts.reason.trim() || !opts.by.trim() || !isValidActor(opts.by) || hasSecret(opts.reason, env) || hasSecret(opts.by, env)) return { ok: false as const, error: 'invalid hold parameters or disallowed actor' };
  const now = new Date().toISOString(), p: Omit<TaskHoldRecord, 'hold_sha256'> = { kind: opts.kind, active: !opts.clear, reason: opts.reason.trim(), set_by: opts.by.trim(), set_at: now, ...(opts.clear ? { cleared_at: now, cleared_by: opts.by.trim() } : {}), ...stampToolProvenance(env) };
  const mut = mutateTask(cwd, env, opts.taskId, t => { const h: TaskHoldRecord = { ...p, hold_sha256: hashGov('hold', opts.taskId, p) }; t.holds.push(h); return h; }); return mut.ok ? { ok: true as const, hold: mut.value } : mut;
}
export function recordExactHeadApproval(cwd: string, env: Env = process.env, opts: { taskId: string; approvalId?: string; scope: string; by: string }) {
  if (!opts.scope.trim() || !opts.by.trim() || !isValidActor(opts.by) || hasSecret(opts.scope, env) || hasSecret(opts.by, env) || (opts.approvalId && hasSecret(opts.approvalId, env))) return { ok: false as const, error: 'invalid approval parameters or disallowed actor' };
  const rev = readExactRevision(cwd, env); if (!rev || rev.dirty) return { ok: false as const, error: 'exact-head approval requires a clean working tree' };
  const now = new Date().toISOString(), p: Omit<ExactHeadApprovalRecord, 'approval_sha256'> = { approval_id: opts.approvalId?.trim() || `appr-${sha256(`${opts.taskId}:${rev.head}:${now}`).slice(0, 12)}`, scope: opts.scope.trim(), approved_head: rev.head, approved_tree: rev.tree, approved_by: opts.by.trim(), approved_at: now, ...stampToolProvenance(env) };
  const mut = mutateTask(cwd, env, opts.taskId, t => { const a: ExactHeadApprovalRecord = { ...p, approval_sha256: hashGov('approval', opts.taskId, p) }; t.exact_head_approvals.push(a); return a; }); return mut.ok ? { ok: true as const, approval: mut.value } : mut;
}
function verifyGovList<T extends StampedProvenanceFields>(arr: unknown, env: Env, kind: string, tid: string, shaKey: keyof T, checkActor?: (item: T) => boolean): T[] | null {
  if (!Array.isArray(arr)) return null;
  const out: T[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>, sig = rec[shaKey as string], rest = { ...rec }; delete rest[shaKey as string];
    if (typeof sig !== 'string' || !SHA64_RE.test(sig) || hashGov(kind, tid, rest) !== sig || (checkActor && !checkActor(item as T))) return null;
    if (!isAuthoritativeForChannel(item as T, env)) { if (!isLabSession(env)) return null; continue; }
    out.push(item as T);
  }
  return out;
}
function verifyGovernance(task: TaskContinuityRecord, env: Env) {
  const holds = verifyGovList<TaskHoldRecord>(task.holds, env, 'hold', task.task_id, 'hold_sha256', h => isValidActor(String(h.set_by ?? '')) && (h.cleared_by === undefined || isValidActor(String(h.cleared_by ?? '')))), receipts = verifyGovList<TaskTestReceipt>(task.test_receipts, env, 'receipt', task.task_id, 'receipt_sha256'), approvals = verifyGovList<ExactHeadApprovalRecord>(task.exact_head_approvals, env, 'approval', task.task_id, 'approval_sha256', a => isValidActor(String(a.approved_by ?? '')));
  return holds && receipts && approvals ? { ok: true as const, holds, receipts, approvals } : { ok: false as const, reason: 'governance_invalid' };
}
function activeHoldsOf(holds: readonly TaskHoldRecord[]) {
  let ship: TaskHoldRecord | null = null, stop: TaskHoldRecord | null = null;
  for (const h of holds) { if (h.kind === 'ship_hold') ship = h.active ? h : null; if (h.kind === 'stop_owner_hold') stop = h.active ? h : null; }
  return { ship_hold: ship, stop_owner_hold: stop, blocking_dispatch: Boolean(stop), blocking_ship: Boolean(ship || stop) };
}
function verifySnapshotFiles(env: Env, stateRoot: string, slug: string, snap: TaskSnapshotPointer): { ok: true } | { ok: false; reason: string } {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap) || !isAuthoritativeForChannel(snap, env) || snap.slug !== slug || !snap.branch?.trim()) return { ok: false, reason: 'snapshot_invalid' };
  const { snapshot_digest: d, snapshot_id: id, ...rest } = snap, sd = snap.source_digests, expRels = branchRels(snap.branch);
  if (typeof d !== 'string' || !SHA64_RE.test(d) || hashTagged('snapshot', rest) !== d || id !== `snap-${d.slice(0, 16)}`) return { ok: false, reason: 'snapshot_digest_mismatch' };
  if (!SHA40_RE.test(String(snap.head ?? '')) || !SHA40_RE.test(String(snap.tree ?? '')) || !SHA40_RE.test(String(snap.merge_base ?? '')) || !SHA64_RE.test(String(snap.diff_sha256 ?? '')) || (snap.diff_digest_version !== undefined && snap.diff_digest_version !== 2)) return { ok: false, reason: 'snapshot_invalid' };
  if (!sd || typeof sd !== 'object' || Array.isArray(sd) || sd.review_log_rel !== expRels.review_log_rel || sd.ledger_rel !== expRels.ledger_rel || sd.convergence_rel !== expRels.convergence_rel || sd.approvals_rel !== expRels.approvals_rel) return { ok: false, reason: 'snapshot_source_digests_invalid' };
  const pDir = path.join(stateRoot, 'projects', slug), bid = sha256(snap.branch), st = !isLabOriginatedRecord(snap);
  const checks = [[fileShaOrNull(pDir, path.join(pDir, sd.review_log_rel), env, { filterJsonl: true, branchFilterId: bid, filterAsStable: st }), sd.review_log_sha256], [fileShaOrNull(pDir, path.join(pDir, sd.ledger_rel), env, { filterLedger: true, filterAsStable: st }), sd.ledger_sha256], [fileShaOrNull(pDir, path.join(pDir, sd.convergence_rel), env), sd.convergence_sha256], [fileShaOrNull(pDir, path.join(pDir, sd.approvals_rel), env, { filterJsonl: true, filterAsStable: st }), sd.approvals_sha256]] as const;
  if (checks.some(([r]) => !r.ok)) return { ok: false, reason: 'predecessor_artifact_unsafe' };
  if (checks.some(([r, exp]) => r.ok && r.sha !== exp)) return { ok: false, reason: 'predecessor_artifact_modified_after_snapshot' };
  return (checks[0][0].ok && !checks[0][0].sha && checks[1][0].ok && !checks[1][0].sha) ? { ok: false, reason: 'predecessor_has_no_review_artifacts' } : { ok: true };
}
function verifySnapshot(cwd: string, env: Env, stateRoot: string, slug: string, snap: TaskSnapshotPointer): { ok: true; legacyDigest?: true } | { ok: false; reason: string } {
  const f = verifySnapshotFiles(env, stateRoot, slug, snap); if (!f.ok) return f;
  const sTree = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${snap.head}^{tree}`])?.toLowerCase(), sDiff = canonicalDiffSha(cwd, snap.merge_base, snap.head, snap.tree), lDiff = snap.diff_digest_version !== 2 ? canonicalDiffSha(cwd, snap.merge_base, snap.head, snap.tree, true) : null; return sTree && sTree === snap.tree && sDiff && sDiff === snap.diff_sha256 ? { ok: true } : (sTree && sTree === snap.tree && lDiff && lDiff === snap.diff_sha256 ? { ok: true, legacyDigest: true } : { ok: false, reason: 'snapshot_git_integrity_mismatch' });
}
export function scanLogVoicesAndClosed(cwd: string, env: Env, stateRoot: string, logAbs: string, branch: string, targetHead: string, targetTree: string, baseRef: string) {
  let nativeVoice = false, outsideVoice = false, findingsClosed = 0;
  const ls = isSafeUnderRoot(stateRoot, logAbs) ? lstatSafe(logAbs) : null;
  if (!ls?.exists || ls.stat.isSymbolicLink() || !ls.stat.isFile() || ls.stat.size > MAX_VOICE_LOG_BYTES) return { nativeVoice, outsideVoice, findingsClosed };
  const bid = sha256(branch), outDiff = makeLazyOutsideDiff(cwd, baseRef, env, targetHead);
  let raw = ''; try { raw = fs.readFileSync(logAbs, 'utf8'); } catch { return { nativeVoice, outsideVoice, findingsClosed }; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let p: Record<string, unknown>; try { p = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (!p || typeof p !== 'object' || Array.isArray(p) || !isAuthoritativeForChannel(p, env) || p.via !== 'ship') continue;
    const rBid = rowBidOf(p); if (rBid && rBid !== bid) continue;
    for (const f of Array.isArray(p.findings) ? p.findings as Array<Record<string, unknown>> : []) if (['closed', 'fixed', 'verified_closed', 'resolved'].includes(String(f?.status ?? '').toLowerCase()) || ['fixed', 'closed'].includes(String(f?.action ?? '').toLowerCase())) findingsClosed++;
    const sk = typeof p.skill === 'string' ? p.skill.trim() : '';
    if (!ALL_VOICE_SKILLS.has(sk) || p.completed !== true) continue;
    const rb = p.review_binding && typeof p.review_binding === 'object' ? p.review_binding as Record<string, unknown> : undefined;
    if (p.dirty === true || p.converged !== true || rb?.state !== 'verified' || String(p.status ?? '').trim().toLowerCase() !== 'clean' || hasBlockingOrUnlocatedVoiceRow(p, outDiff, { stateRoot, cwd })) continue;
    const rh = typeof p.commit_full === 'string' && SHA40_RE.test(p.commit_full) ? p.commit_full.toLowerCase() : (typeof p.commit === 'string' && /^[0-9a-f]{7,40}$/i.test(p.commit.trim()) ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${p.commit.trim()}^{commit}`])?.toLowerCase() ?? '' : '');
    const rt = typeof p.tree === 'string' && SHA40_RE.test(p.tree) ? p.tree.toLowerCase() : (rh ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${rh}^{tree}`])?.toLowerCase() ?? '' : '');
    const rw = typeof p.wtree === 'string' && SHA40_RE.test(p.wtree) ? p.wtree.toLowerCase() : '', sw = typeof rb.start_wtree === 'string' && SHA40_RE.test(rb.start_wtree) ? rb.start_wtree.toLowerCase() : '', ew = typeof rb.end_wtree === 'string' && SHA40_RE.test(rb.end_wtree) ? rb.end_wtree.toLowerCase() : '';
    if (rt !== targetTree || sw !== targetTree || ew !== targetTree || (rw && rw !== targetTree)) continue;
    const vSrc = String(p.source ?? '').trim().toLowerCase(), vOutSt = String(p.outside_status ?? '').trim().toLowerCase(), vOutProv = String(p.outside_provider ?? '').trim().toLowerCase();
    const vc = voiceClassFromLogRow({ skill: sk, source: vSrc || null, outsideProvider: vOutProv || null, outsideStatus: vOutSt || null });
    if (vc === 'outside-voice') { if (vSrc !== 'none' && (vOutSt === 'completed' || (sk === 'codex-review' && !vOutSt))) outsideVoice = true; }
    else if (vc === 'adversarial-native' && vSrc !== 'none' && (NATIVE_SOURCES.has(vSrc) || (!vOutSt || (vOutSt !== 'unavailable' && vOutSt !== 'failed' && vOutSt !== 'skipped')))) nativeVoice = true;
  }
  return { nativeVoice, outsideVoice, findingsClosed };
}
function readPredecessorEvidence(cwd: string, env: Env, slug: string, snap: TaskSnapshotPointer, baseRef: string, curBranch: string, curHead: string, curTree: string): CarriedPredecessorHistory {
  const paths = continuityPaths(env, slug), rels = branchRels(snap.branch), logAbs = path.join(paths.projectDir, rels.review_log_rel), ledAbs = path.join(paths.projectDir, rels.ledger_rel), convAbs = path.join(paths.projectDir, rels.convergence_rel);
  const ledCheck = readSafeJson<BranchRoundLedger>(paths.stateRoot, ledAbs); let ledCorrupt = !ledCheck.ok && ledCheck.reason !== 'missing', s: ReturnType<typeof readBranchRoundSummary> = null;
  if (!ledCorrupt) { try { s = readBranchRoundSummary(cwd, env, { branch: snap.branch, head: snap.head, base: baseRef, skipContinuity: true }); } catch { s = null; ledCorrupt = true; } }
  const convCheck = readSafeJson<Record<string, unknown>>(paths.stateRoot, convAbs), convVal = convCheck.ok ? validatePersistedConvergenceState(convCheck.data, Date.now()) : null, convCorrupt = (!convCheck.ok && convCheck.reason !== 'missing') || Boolean(convVal && !convVal.ok), vd = convVal?.ok ? convVal.data : null;
  const authStops = (s?.stops ?? []).filter(x => isAuthoritativeForChannel(x, env)), authRecs = (s?.records ?? []).filter(x => isAuthoritativeForChannel(x, env));
  const preservedAtCur = curTree === snap.tree && authStops.some(x => isPreservedMachineLocalStopReason(x.reason) && (x.head === snap.head || x.tree === snap.tree));
  const permStop = ledCorrupt || convCorrupt || preservedAtCur || Boolean(s?.external_prior_stop_locked || vd?.priorStopLocked || authStops.some(x => isStopPermanentWithLedger(x, authStops, authRecs))), hardStop = ledCorrupt || convCorrupt || Boolean(s?.external_prior_hard_stop_locked || vd?.priorStopLocked || authStops.some(x => isHardPermanentStopLock(x)));
  const implUsd = Math.max(vd?.curImpl ?? 0, vd?.roundsImplUsd ?? 0, snap.cost_hints?.implementation_cost_usd ?? 0), revUsd = Math.max(vd?.curRev ?? 0, vd?.roundsRevUsd ?? 0, snap.cost_hints?.review_cost_usd ?? 0, Math.max(0, (vd?.listCost ?? 0) - (vd?.predCost ?? 0) - implUsd)), wallSec = Math.max(vd?.curWall ?? 0, snap.cost_hints?.elapsed_wall_seconds ?? 0);
  const vc = scanLogVoicesAndClosed(cwd, env, paths.stateRoot, logAbs, snap.branch, snap.head, snap.tree, baseRef);
  const curVc = curTree === snap.tree ? scanLogVoicesAndClosed(cwd, env, paths.stateRoot, path.join(paths.projectDir, branchRels(curBranch).review_log_rel), curBranch, curHead, curTree, baseRef) : null;
  const fixRecs = authRecs.filter(r => !r.read_only && !isVoiceRec(r));
  const snapGateIds = s?.gate_blocker_ids?.length ? new Set(s.gate_blocker_ids) : undefined;
  const lastFix = fixRecs.at(-1), hasFullCleanAtSnap = Boolean(lastFix && (lastFix.round_kind !== 'scoped' || hasAnchoredFullPrior(cwd, fixRecs, lastFix, baseRef)) && lastFix.tree === snap.tree && (!lastFix.wtree || lastFix.wtree === snap.tree) && isVerifiedResolvedRound(cwd, env, snap.branch, snap.head, lastFix, snapGateIds) && !lastFix.unlocated_blocking && (s?.unresolved_blockers.length ?? 0) === 0 && !s?.unlocated_blocking);
  const nativeVoice = vc.nativeVoice || Boolean(curVc?.nativeVoice), outsideVoice = vc.outsideVoice || Boolean(curVc?.outsideVoice);
  const unloc = Boolean(s && !s.evidence.valid && s.unresolved_blockers.length === 0 && authRecs.some(r => r.unlocated_blocking || (r.status === 'issues_found' && r.blocking_open.length === 0 && !isVerifiedResolvedRound(cwd, env, snap.branch, snap.head, r, snapGateIds))));
  return {
    predecessor_branch: snap.branch, review_log_path: logAbs, ledger_path: ledAbs, lineage_logs: [{ branch: snap.branch, review_log_path: logAbs, convergence_path: convAbs }], rounds: fixRecs.length + (s?.external_prior_rounds ?? 0), full: fixRecs.filter(r => r.round_kind === 'full').length + (s?.external_prior_full ?? 0), scoped: fixRecs.filter(r => r.round_kind === 'scoped').length,
    external_prior_rounds: s?.external_prior_rounds ?? 0, external_prior_full: s?.external_prior_full ?? 0, records: authRecs, stops: authStops, unresolved_blockers: [...new Set(s?.unresolved_blockers ?? [])].sort(), unlocated_blocking: unloc, findings_closed: vc.findingsClosed, permanent_stop_locked: permStop, hard_stop_locked: hardStop, persisted_convergence_rollback: convCorrupt || Boolean(vd?.rollbackActive),
    costs: { review_cost_usd: Number(revUsd.toFixed(4)), implementation_cost_usd: Number(implUsd.toFixed(4)), total_cost_usd: Number((revUsd + implUsd).toFixed(4)), elapsed_wall_seconds: Math.round(wallSec) }, test_receipts: [], unconsumed_starts: s?.unconsumed_starts ?? [], native_voice_covered: nativeVoice, outside_voice_covered: outsideVoice, voice_covered: nativeVoice && outsideVoice, latest_reviewed_head: s?.evidence.reviewed_head ?? null, latest_reviewed_tree: s?.evidence.reviewed_tree ?? null, latest_certified: Boolean(s?.evidence.valid && hasFullCleanAtSnap && !(s?.unconsumed_starts?.length)),
  };
}
const emptyEval = (rev: ExactRevision, status: TaskContinuityStatus, reason: string, extra: Partial<TaskContinuityEvaluation> = {}): TaskContinuityEvaluation => ({
  status, reason, task_id: null, predecessor_branch: null, predecessor_head: null, predecessor_tree: null, predecessor_merge_base: null, current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: null, current_diff_sha256: null, exact_head_matches: false, exact_content_matches: false, carried_history: null, changed_files: [],
  active_holds: { ship_hold: null, stop_owner_hold: null, blocking_dispatch: false, blocking_ship: false }, exact_head_approval: { present: false, valid: false, approved_head: null, approved_tree: null, approval_id: null, requires_refresh: false, reason }, mandatory_fresh_checks: { required: true, test_receipts_fresh: false, missing_or_stale_receipts: [], required_checks: ['full_review', 'tests'] }, decision: { review_action: 'full_review_required', gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: false }, ...extra,
});
function loadBound(cwd: string, env: Env, rev: ExactRevision, bindFile: string, claimedTask: string | undefined) {
  const paths = continuityPaths(env, rev.slug), bRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bindFile);
  if (!bRes.ok) return { ok: false as const, reason: `branch_binding_unreadable: ${bRes.reason}`, taskId: claimedTask ?? null, tamper: true, task: null, snap: null };
  const b = bRes.data; if (!isAuthoritativeForChannel(b, env)) return { ok: false as const, reason: 'lab_binding_non_authoritative', taskId: b.task_id ?? null, tamper: !bindFile.endsWith('.lab.json'), task: null, snap: null };
  const tRes = b.slug === rev.slug && b.branch === rev.branch && isValidTaskId(b.task_id) ? loadTaskRecord(paths, b.task_id, rev.slug, env) : null, task = tRes?.ok ? tRes.data : null;
  const snap = task && b.origin !== true ? (task.snapshots ?? []).find(s => s && typeof s === 'object' && s.snapshot_id === b.snapshot_id && s.slug === rev.slug && s.branch?.trim() && s.branch !== rev.branch && isAuthoritativeForChannel(s, env)) ?? null : null;
  const { binding_sha256, ...bRest } = b;
  if (b.v !== 1 || b.slug !== rev.slug || b.branch !== rev.branch || !isValidTaskId(b.task_id) || typeof binding_sha256 !== 'string' || !SHA64_RE.test(binding_sha256) || hashTagged('binding', bRest) !== binding_sha256) return { ok: false as const, reason: 'branch_binding_digest_mismatch', taskId: b.task_id ?? null, tamper: true, task, snap };
  if (!task) return { ok: false as const, reason: `task_record_invalid: ${tRes && !tRes.ok ? tRes.reason : 'identity_mismatch'}`, taskId: b.task_id, tamper: true, task: null, snap: null };
  if (b.origin === true) {
    if (b.transition_id !== 'origin' || b.lineage_digest !== sha256(`origin:${rev.slug}:${b.task_id}:${rev.branch}`)) return { ok: false as const, reason: 'origin_binding_mismatch', taskId: b.task_id, tamper: true, task, snap: null };
    const gov = verifyGovernance(task, env);
    if (!gov.ok) return { ok: false as const, reason: gov.reason, taskId: b.task_id, tamper: true, task, snap: null };
    return claimedTask && claimedTask !== b.task_id ? { ok: false as const, reason: `claimed_task_mismatch: expected ${b.task_id}, got ${claimedTask}`, taskId: claimedTask, tamper: false, task, snap: null } : { ok: true as const, origin: true as const, task, snap: null, gov };
  }
  const tr = (task.transitions ?? []).find(t => t && typeof t === 'object' && t.transition_id === b.transition_id);
  if (!tr || !isAuthoritativeForChannel(tr, env)) return { ok: false as const, reason: 'missing_transition', taskId: b.task_id, tamper: true, task, snap };
  const { lineage_digest: ld, transition_id: tid, ...trRest } = tr, expLin = hashTagged('transition', { ...trRest, slug: rev.slug });
  if (expLin !== ld || ld !== b.lineage_digest || tid !== `tr-${expLin.slice(0, 16)}` || tr.to_branch !== rev.branch || tr.from_branch === rev.branch || tr.snapshot_id !== b.snapshot_id) return { ok: false as const, reason: 'lineage_digest_mismatch', taskId: b.task_id, tamper: true, task, snap };
  if (!snap || snap.snapshot_digest !== tr.snapshot_digest || snap.branch !== tr.from_branch) return { ok: false as const, reason: 'missing_predecessor_snapshot', taskId: b.task_id, tamper: true, task, snap: null };
  const sc = verifySnapshot(cwd, env, paths.stateRoot, rev.slug, snap);
  if (!sc.ok) return { ok: false as const, reason: sc.reason, taskId: b.task_id, tamper: true, task, snap };
  const gov = verifyGovernance(task, env);
  if (!gov.ok) return { ok: false as const, reason: gov.reason, taskId: b.task_id, tamper: true, task, snap };
  return claimedTask && claimedTask !== b.task_id ? { ok: false as const, reason: `claimed_task_mismatch: expected ${b.task_id}, got ${claimedTask}`, taskId: claimedTask, tamper: false, task, snap } : { ok: true as const, origin: false as const, task, snap, tr, gov, legacyDigest: sc.legacyDigest };
}
export function evaluateTaskContinuity(
  cwd: string, env: Env = process.env,
  opts: { base?: string; branch?: string; claimedTaskId?: string; rev?: ExactRevision; localFullCleanAtHead?: boolean; localHasOpen?: boolean } = {},
): TaskContinuityEvaluation | null {
  const curBranch = branchRoundsPath(cwd, env).branch;
  const rev = opts.rev ?? readTargetRev(cwd, env, opts.branch, !opts.rev && opts.branch?.trim() && opts.branch.trim() !== curBranch ? `refs/heads/${opts.branch.trim()}` : undefined);
  if (!rev) return null;
  const claimedTask = opts.claimedTaskId?.trim() || (env.GSTACK_REVIEW_TASK_ID || '').trim() || undefined;
  const paths = continuityPaths(env, rev.slug), rb = resolveBindingFile(paths, rev.branch, env);
  if (rb.state === 'error') return emptyEval(rev, 'ambiguous_fail_closed', `branch_binding_unreadable: ${rb.reason}`, { task_id: claimedTask ?? null, active_holds: { ship_hold: null, stop_owner_hold: null, blocking_dispatch: true, blocking_ship: true }, decision: { review_action: 'blocked_by_hold', gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: false } });
  if (rb.state === 'none') return claimedTask ? emptyEval(rev, 'ambiguous_fail_closed', `unbound_branch_for_claimed_task (${claimedTask}): task name alone never transfers review continuity or approval`, { task_id: claimedTask }) : emptyEval(rev, 'none', 'no cross-branch task continuity binding for this branch');
  const baseRef = resolveBaseBranch(cwd, opts.base), mb = resolveMergeBase(cwd, baseRef, rev.head), dsha = mb ? canonicalDiffSha(cwd, mb, rev.head, rev.tree) : null;
  const curRels = branchRels(rev.branch), curConv = readSafeJson<Record<string, unknown>>(paths.stateRoot, path.join(paths.projectDir, curRels.convergence_rel)), curConvVal = curConv.ok ? validatePersistedConvergenceState(curConv.data, Date.now()) : null;
  const curConvBlocked = (!curConv.ok && curConv.reason !== 'missing') || Boolean(curConvVal && (!curConvVal.ok || curConvVal.data.rollbackActive || curConvVal.data.priorStopLocked));
  const localState = (() => { try { const ls = readBranchRoundSummary(cwd, env, { branch: rev.branch, head: rev.head, base: baseRef, skipContinuity: true }); if (!ls) return { open: false, stopLocked: false }; const lAuthStops = ls.stops.filter(x => isAuthoritativeForChannel(x, env)), lAuthRecs = ls.records.filter(x => isAuthoritativeForChannel(x, env)); const stopLocked = Boolean(ls.external_prior_stop_locked || lAuthStops.some(x => isHardPermanentStopLock(x) || (isPreservedMachineLocalStopReason(x.reason) && (x.head === rev.head || x.tree === rev.tree)))); const lsSubClean = opts.localFullCleanAtHead === true || Boolean(ls.evidence.valid && lAuthRecs.some(r => !r.read_only && !isVoiceRec(r) && r.head === rev.head && r.tree === rev.tree && r.round_kind !== 'scoped' && (r.status === 'clean' || (r.status === 'issues_found' && r.ruled_certifiable === true)) && r.blocking_open.length === 0 && !r.unlocated_blocking)); const resC = (c: string) => { const h = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`])?.toLowerCase() ?? ''; return { head: h, tree: h ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${h}^{tree}`])?.toLowerCase() ?? '' : '' }; }; const curLogAbs = path.join(paths.projectDir, curRels.review_log_rel), fCtx = { stateRoot: paths.stateRoot, cwd, base: baseRef }, bHex = sha256(rev.branch); const voiceTreeFail = !lsSubClean && (readVoiceOpenBlockersAt(curLogAbs, { head: rev.head, tree: rev.tree }, resC, fCtx, env, bHex, 'amended-tree').length > 0 || hasUnlocatedVoiceBlockerAt(curLogAbs, { head: rev.head, tree: rev.tree }, resC, fCtx, env, bHex, 'tree')); const lsGateIds = ls.gate_blocker_ids?.length ? new Set(ls.gate_blocker_ids) : undefined; const recFail = lAuthRecs.some(r => r.tree === rev.tree && (r.head === rev.head ? (r.status === 'stopped' || r.unlocated_blocking || (r.status === 'issues_found' && r.blocking_open.length === 0 && !isVerifiedResolvedRound(cwd, env, rev.branch, rev.head, r, lsGateIds))) : (!lsSubClean && (r.status === 'stopped' || r.unlocated_blocking || r.blocking_open.length > 0 || r.status === 'issues_found')))); const open = Boolean(ls.unresolved_blockers.length > 0 || ls.unconsumed_starts.length > 0 || ls.rejected_ship_holds.length > 0 || voiceTreeFail || recFail); return { open, stopLocked }; } catch { return { open: true, stopLocked: true }; } })();
  const v = loadBound(cwd, env, rev, rb.file, claimedTask);
  if (v.ok && v.origin) {
    const ah = activeHoldsOf(v.gov.holds), bd = ah.blocking_dispatch || curConvBlocked || localState.stopLocked, bs = ah.blocking_ship || curConvBlocked || localState.open || localState.stopLocked;
    return emptyEval(rev, 'none', bd ? (ah.stop_owner_hold && !curConvBlocked && !localState.stopLocked ? 'stop_owner_hold active' : 'persisted convergence rollback or stop lock active') : bs ? 'ship_hold active' : 'origin branch owned by task continuity', {
      task_id: v.task.task_id, current_merge_base: mb, current_diff_sha256: dsha, active_holds: { ...ah, blocking_dispatch: bd, blocking_ship: bs },
      decision: { review_action: bd ? 'blocked_by_hold' : 'full_review_required', gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: false },
    });
  }
  if (!v.ok || !mb || !dsha) {
    const isTamper = !v.ok && v.tamper;
    const holds = { ship_hold: null as TaskHoldRecord | null, stop_owner_hold: null as TaskHoldRecord | null, blocking_dispatch: isTamper || curConvBlocked || localState.stopLocked, blocking_ship: isTamper || curConvBlocked || localState.open || localState.stopLocked };
    let carried: CarriedPredecessorHistory | null = null;
    if (v.task) {
      const rg = verifyGovernance(v.task, env);
      if (rg.ok) { const ah = activeHoldsOf(rg.holds); holds.ship_hold = ah.ship_hold; holds.stop_owner_hold = ah.stop_owner_hold; holds.blocking_dispatch ||= ah.blocking_dispatch; holds.blocking_ship ||= ah.blocking_ship; }
      else { holds.blocking_dispatch = true; holds.blocking_ship = true; }
      if (v.snap) try { carried = readPredecessorEvidence(cwd, env, rev.slug, v.snap, baseRef, rev.branch, rev.head, rev.tree); if (carried.permanent_stop_locked || carried.persisted_convergence_rollback) { holds.blocking_dispatch = true; holds.blocking_ship = true; } if (opts.localFullCleanAtHead !== true && (carried.unresolved_blockers.length > 0 || carried.unlocated_blocking || (carried.unconsumed_starts?.length ?? 0) > 0)) holds.blocking_ship = true; } catch { holds.blocking_dispatch = true; holds.blocking_ship = true; }
    }
    return emptyEval(rev, 'ambiguous_fail_closed', !v.ok ? v.reason : `unable_to_resolve_current_merge_base_or_diff (${baseRef})`, {
      task_id: !v.ok ? v.taskId : v.task.task_id, current_merge_base: mb, current_diff_sha256: dsha, carried_history: carried, active_holds: holds,
      decision: { review_action: holds.blocking_dispatch ? 'blocked_by_hold' : 'full_review_required', gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: false },
    });
  }
  const { task, snap, tr, gov, legacyDigest } = v, carried = readPredecessorEvidence(cwd, env, rev.slug, snap, baseRef, rev.branch, rev.head, rev.tree), holds = activeHoldsOf(gov.holds); carried.test_receipts = gov.receipts;
  const localOpen = (opts.localHasOpen ?? false) || localState.open || localState.stopLocked || curConvBlocked;
  if (tr.kind === 'rescope_successor') {
    const predSummary = readBranchRoundSummary(cwd, env, { branch: snap.branch, head: snap.head, base: baseRef, skipContinuity: true });
    const predLoc = branchRoundsPath(cwd, env, snap.branch);
    const predLedger = readBranchRoundLedger(predLoc.file, snap.branch, predLoc.slug);
    const localCurSummary = readBranchRoundSummary(cwd, env, { branch: rev.branch, head: rev.head, base: baseRef, skipContinuity: true });
    const hasLocalRoundAtBind = Boolean(localCurSummary?.records.some(r => isAuthoritativeForChannel(r, env) && !r.read_only && !isVoiceRec(r) && (r.status === 'clean' || r.status === 'issues_found') && Boolean(r.completed_at) && r.head === tr.to_head_at_bind && r.tree === tr.to_tree_at_bind));
    const rescopeEval: RescopeSuccessorEvaluation = tr.rescope
      ? evaluateRescopeSuccessor(cwd, env, { taskId: task.task_id, slug: rev.slug, baseRef, snap, toBranch: rev.branch, toHeadAtBind: tr.to_head_at_bind, toTreeAtBind: tr.to_tree_at_bind, liveRev: rev, mergeBase: mb, diffSha256: dsha, spec: tr.rescope, carried, predSummary, predLedger, receipts: gov.receipts, hasLocalRoundAtBind })
      : { declared: true, eligible: false, verified: false, reason: 'rescope_missing_spec', approval_id: null, approved_by: null, original_rejection_reason: '', scope_summary: '', failure_surface_files: [], overlapping_substantive_files: [], inherited_reproducers_verified: false, predecessor_rounds_carried: carried.rounds, fresh_review_only: true };
    if (!rescopeEval.verified) {
      return emptyEval(rev, 'ambiguous_fail_closed', `rescope_successor_rejected: ${rescopeEval.reason}`, {
        task_id: task.task_id, predecessor_branch: snap.branch, predecessor_head: snap.head, predecessor_tree: snap.tree, predecessor_merge_base: snap.merge_base,
        current_merge_base: mb, current_diff_sha256: dsha, carried_history: carried, rescope_successor: rescopeEval,
        active_holds: { ship_hold: holds.ship_hold, stop_owner_hold: holds.stop_owner_hold, blocking_dispatch: true, blocking_ship: true },
        decision: { review_action: 'blocked_by_hold', gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: false },
      });
    }
    const blockingDispatchR = holds.blocking_dispatch || carried.persisted_convergence_rollback || curConvBlocked || localState.stopLocked;
    const blockingShipBaseR = holds.blocking_ship || carried.persisted_convergence_rollback || localOpen || opts.localFullCleanAtHead !== true;
    const trMs = tsOf(tr.recorded_at);
    const succReceipts = gov.receipts.filter(r => (r.head === tr.to_head_at_bind && r.tree === tr.to_tree_at_bind) || (r.head !== snap.head && r.tree !== snap.tree && tsOf(r.recorded_at) >= trMs));
    const latestByCmdR = new Map<string, TaskTestReceipt>(); for (const r of succReceipts) latestByCmdR.set(r.command, r);
    const latestRecsR = [...latestByCmdR.values()], staleIdsR = latestRecsR.filter(r => !(r.status === 'pass' && !rev.dirty && r.tree === rev.tree && r.merge_base === mb && r.diff_sha256 === dsha)).map(r => r.id), receiptsFreshR = latestRecsR.length > 0 && staleIdsR.length === 0;
    const succApprs = gov.approvals.filter(a => a.approved_head !== snap.head && tsOf(a.approved_at) >= trMs);
    const latestApprR = succApprs.at(-1) ?? null;
    const apprValidR = Boolean(latestApprR && !rev.dirty && latestApprR.approved_head === rev.head && latestApprR.approved_tree === rev.tree && !blockingShipBaseR && !blockingDispatchR && opts.localFullCleanAtHead === true);
    const blockingShipR = blockingShipBaseR || !receiptsFreshR || !apprValidR;
    const apprReasonR = !latestApprR ? 'rescope_successor transfers no approval; fresh exact-head approval required after clean review' : !apprValidR ? 'fresh exact-head approval on successor requires clean full review and zero holds' : 'fresh exact-head approval verified for successor HEAD+tree';
    const shipHoldReasonR = !receiptsFreshR ? 'rescope_successor requires fresh passing test receipts at HEAD before shipping' : apprReasonR;
    const changedFilesR = (gitOut(cwd, ['-c', 'diff.ignoreSubmodules=none', '-c', `diff.orderFile=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'diff.relative=false', 'diff', '--ignore-submodules=none', '--no-relative', '--name-only', '--no-renames', snap.tree, rev.tree]) ?? '').split('\n').map(s => s.trim()).filter(Boolean);
    const stopWhyR = holds.stop_owner_hold && !carried.persisted_convergence_rollback && !curConvBlocked && !localState.stopLocked ? 'stop_owner_hold active' : (curConvBlocked || carried.persisted_convergence_rollback) ? 'persisted convergence rollback or stop lock active' : 'local permanent stop lock active (stop_retroactive_unlock_forbidden)';
    const actionR = blockingDispatchR ? 'blocked_by_hold' : 'full_review_required';
    return {
      status: 'verified_changed', reason: blockingDispatchR ? stopWhyR : (opts.localFullCleanAtHead === true && blockingShipR ? shipHoldReasonR : rescopeEval.reason), task_id: task.task_id,
      predecessor_branch: snap.branch, predecessor_head: snap.head, predecessor_tree: snap.tree, predecessor_merge_base: snap.merge_base,
      current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: mb, current_diff_sha256: dsha,
      exact_head_matches: false, exact_content_matches: false, carried_history: carried, changed_files: changedFilesR,
      rescope_successor: rescopeEval, rescope_predecessor_hint: buildRescopePredecessorHint(snap.branch, snap.head, carried, tr.rescope!, snap.captured_at),
      active_holds: { ship_hold: holds.ship_hold, stop_owner_hold: holds.stop_owner_hold, blocking_dispatch: blockingDispatchR, blocking_ship: blockingShipR },
      exact_head_approval: { present: Boolean(latestApprR), valid: apprValidR, approved_head: latestApprR?.approved_head ?? null, approved_tree: latestApprR?.approved_tree ?? null, approval_id: latestApprR?.approval_id ?? null, requires_refresh: true, reason: apprReasonR },
      mandatory_fresh_checks: { required: true, test_receipts_fresh: receiptsFreshR, missing_or_stale_receipts: staleIdsR, required_checks: ['full_review', 'tests', 'refresh_exact_head_approval'] },
      decision: { review_action: actionR, gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: Boolean(opts.localFullCleanAtHead === true && apprValidR && receiptsFreshR && !blockingShipR && !blockingDispatchR) },
    };
  }
  const blockingDispatch = holds.blocking_dispatch || carried.permanent_stop_locked || carried.persisted_convergence_rollback || curConvBlocked || localState.stopLocked;
  const blockingShip = holds.blocking_ship || carried.permanent_stop_locked || carried.persisted_convergence_rollback || localOpen || (opts.localFullCleanAtHead !== true && (carried.unresolved_blockers.length > 0 || carried.unlocated_blocking || (carried.unconsumed_starts?.length ?? 0) > 0));
  const exactContent = !rev.dirty && rev.tree === snap.tree && mb === snap.merge_base && dsha === snap.diff_sha256, exactHead = exactContent && rev.head === snap.head;
  const latestByCmd = new Map<string, TaskTestReceipt>(); for (const r of gov.receipts) latestByCmd.set(r.command, r);
  const latestRecs = [...latestByCmd.values()], staleIds = latestRecs.filter(r => !(r.status === 'pass' && !rev.dirty && r.tree === rev.tree && r.merge_base === mb && r.diff_sha256 === dsha)).map(r => r.id), receiptsFresh = latestRecs.length > 0 && staleIds.length === 0;
  const latestAppr = gov.approvals.at(-1) ?? null, apprValid = Boolean(latestAppr && !rev.dirty && latestAppr.approved_head === rev.head && latestAppr.approved_tree === rev.tree && !blockingShip && !blockingDispatch);
  const apprReason = !latestAppr ? 'no exact-head approval recorded' : rev.dirty ? 'working tree is dirty; exact-head approval requires clean tree' : latestAppr.approved_head !== rev.head ? `approval bound to ${latestAppr.approved_head.slice(0, 12)}, current HEAD is ${rev.head.slice(0, 12)}; approval does not transfer across changed commits` : latestAppr.approved_tree !== rev.tree ? 'approved tree differs from current tree' : blockingShip ? 'active hold, stop lock, or open blocker prevents shipping approval' : 'exact-head approval verified for HEAD+tree';
  const predClean = !localOpen && !legacyDigest && !snap.dirty && carried.rounds > 0 && carried.unresolved_blockers.length === 0 && !carried.unlocated_blocking && !carried.permanent_stop_locked && !carried.persisted_convergence_rollback && carried.latest_certified === true && carried.latest_reviewed_tree === snap.tree;
  const stopWhy = holds.stop_owner_hold && !carried.permanent_stop_locked && !carried.persisted_convergence_rollback && !curConvBlocked && !localState.stopLocked ? 'stop_owner_hold active' : (curConvBlocked || carried.persisted_convergence_rollback) ? 'persisted convergence rollback or stop lock active' : 'permanent stop lock active (stop_retroactive_unlock_forbidden)';
  const changedFiles = exactContent ? [] : (gitOut(cwd, ['-c', 'diff.ignoreSubmodules=none', '-c', `diff.orderFile=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'diff.relative=false', 'diff', '--ignore-submodules=none', '--no-relative', '--name-only', '--no-renames', snap.tree, rev.tree]) ?? '').split('\n').map(s => s.trim()).filter(Boolean);
  const action = blockingDispatch ? 'blocked_by_hold' : (exactContent && predClean) ? 'reuse_verified_review' : 'full_review_required';
  const reason = blockingDispatch ? stopWhy : exactContent ? (predClean ? `verified identical task ${task.task_id} (${snap.branch} -> ${rev.branch}): ${carried.rounds} verified round(s) retained on unchanged tree+diff` : `verified task ${task.task_id} unchanged on ${rev.branch} but predecessor has unreviewed head, open blockers, or unverified status`) : `verified task ${task.task_id} changed (${changedFiles.length} file(s), dirty=${rev.dirty}, base_moved=${mb !== snap.merge_base}): retaining ${carried.rounds} prior round(s) and blockers; full review and fresh approval required`;
  return {
    status: exactContent ? 'verified_unchanged' : 'verified_changed', reason, task_id: task.task_id, predecessor_branch: snap.branch, predecessor_head: snap.head, predecessor_tree: snap.tree, predecessor_merge_base: snap.merge_base, current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: mb, current_diff_sha256: dsha, exact_head_matches: exactHead, exact_content_matches: exactContent, carried_history: carried, changed_files: changedFiles,
    active_holds: { ship_hold: holds.ship_hold, stop_owner_hold: holds.stop_owner_hold, blocking_dispatch: blockingDispatch, blocking_ship: blockingShip }, exact_head_approval: { present: Boolean(latestAppr), valid: apprValid, approved_head: latestAppr?.approved_head ?? null, approved_tree: latestAppr?.approved_tree ?? null, approval_id: latestAppr?.approval_id ?? null, requires_refresh: Boolean(latestAppr && !apprValid), reason: apprReason },
    mandatory_fresh_checks: exactContent ? { required: !receiptsFresh || !exactHead, test_receipts_fresh: receiptsFresh, missing_or_stale_receipts: staleIds, required_checks: [...(!receiptsFresh ? ['tests'] : []), ...(latestAppr && !apprValid ? ['refresh_exact_head_approval'] : [])] } : { required: true, test_receipts_fresh: receiptsFresh, missing_or_stale_receipts: staleIds, required_checks: ['full_review', 'tests', ...(latestAppr && !apprValid ? ['refresh_exact_head_approval'] : [])] },
    decision: { review_action: action, gratuitous_full_review_avoided: action === 'reuse_verified_review', approval_transferred: exactContent && apprValid && exactHead, ship_allowed: exactContent && apprValid && predClean && receiptsFresh && !blockingShip },
  };
}
export function inspectBoundContinuityOutsideRepo(env: Env, slug: string, branch: string, rev?: { head?: string; tree?: string; cwd?: string }): { predecessorBranch: string | null; holdReason: string | null; isRescopeSuccessor?: boolean; error?: string } {
  if (!slug || !branch.trim()) return { predecessorBranch: null, holdReason: null };
  const paths = continuityPaths(env, slug), rb = resolveBindingFile(paths, branch, env);
  if (rb.state === 'error') return { predecessorBranch: null, holdReason: null, error: `continuity_binding_unreadable: ${rb.reason}` };
  if (rb.state === 'none') return { predecessorBranch: null, holdReason: null };
  const bf = rb.file, bRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bf); if (!bRes.ok) return { predecessorBranch: null, holdReason: null, error: `continuity_binding_unreadable: ${bRes.reason}` };
  const b = bRes.data, { binding_sha256, ...bRest } = b;
  if (!isAuthoritativeForChannel(b, env)) return bf.endsWith('.lab.json') ? { predecessorBranch: null, holdReason: null } : { predecessorBranch: null, holdReason: null, error: 'continuity_binding_non_authoritative' };
  if (b.v !== 1 || b.slug !== slug || b.branch !== branch || !isValidTaskId(b.task_id) || typeof binding_sha256 !== 'string' || !SHA64_RE.test(binding_sha256) || hashTagged('binding', bRest) !== binding_sha256) return { predecessorBranch: null, holdReason: null, error: 'continuity_binding_digest_mismatch' };
  const tRes = loadTaskRecord(paths, b.task_id, slug, env), task = tRes.ok ? tRes.data : null;
  if (!task) return { predecessorBranch: null, holdReason: null, error: `task_record_invalid: ${tRes.ok ? 'identity_mismatch' : tRes.reason}` };
  const gov = verifyGovernance(task, env); if (!gov.ok) return { predecessorBranch: null, holdReason: null, error: gov.reason };
  const ah = activeHoldsOf(gov.holds), holdReason = ah.stop_owner_hold ? 'TASK_CONTINUITY_HOLD (stop_owner_hold): stop_owner_hold active' : ah.ship_hold ? 'TASK_CONTINUITY_HOLD (ship_hold): ship_hold active' : null;
  if (b.origin === true) return b.transition_id === 'origin' && b.lineage_digest === sha256(`origin:${slug}:${b.task_id}:${branch}`) ? { predecessorBranch: null, holdReason } : { predecessorBranch: null, holdReason, error: 'origin_binding_mismatch' };
  const tr = (task.transitions ?? []).find(t => t && typeof t === 'object' && t.transition_id === b.transition_id && isAuthoritativeForChannel(t, env));
  const snap = tr ? (task.snapshots ?? []).find(s => s && typeof s === 'object' && s.snapshot_id === b.snapshot_id && s.snapshot_digest === tr.snapshot_digest && s.branch === tr.from_branch && s.slug === slug && isAuthoritativeForChannel(s, env)) : null;
  if (!tr || !snap || tr.to_branch !== branch || !tr.from_branch?.trim() || tr.from_branch === branch) return { predecessorBranch: null, holdReason, error: 'continuity_transition_invalid' };
  const { lineage_digest: ld, transition_id: tid, ...trRest } = tr, exp = hashTagged('transition', { ...trRest, slug }); if (exp !== ld || ld !== b.lineage_digest || tid !== `tr-${exp.slice(0, 16)}`) return { predecessorBranch: null, holdReason, error: 'continuity_lineage_digest_mismatch' };
  const sf = verifySnapshotFiles(env, paths.stateRoot, slug, snap);
  if (!sf.ok) return { predecessorBranch: null, holdReason, error: sf.reason };
  if (tr.kind === 'rescope_successor') {
    if (!tr.rescope || !Array.isArray(tr.rescope.inherited_reproducers) || tr.rescope.inherited_reproducers.length === 0) return { predecessorBranch: null, holdReason, error: 'rescope_missing_spec' };
    const apprCheck = verifyRescopeApprovalStore(rev?.cwd ?? process.cwd(), env, {
      taskId: task.task_id, slug, fromBranch: snap.branch, fromHead: snap.head, fromTree: snap.tree,
      toBranch: branch, toHeadAtBind: tr.to_head_at_bind, toTreeAtBind: tr.to_tree_at_bind,
      scopeSummary: tr.rescope.scope_summary, rejectionReason: tr.rescope.original_rejection_reason,
      expectedBindingSha256: tr.rescope.approval_binding_sha256,
    });
    if (!apprCheck.ok) return { predecessorBranch: null, holdReason, error: apprCheck.reason };
    let rescopeHold = holdReason;
    if (!rescopeHold) {
      const shaEq = (a: string, x: string) => a === x || (x.length >= 12 && a.startsWith(x)) || (a.length >= 12 && x.startsWith(a));
      const trMs = tsOf(tr.recorded_at), rHead = rev?.head?.trim().toLowerCase() || '', rTree = rev?.tree?.trim().toLowerCase() || '';
      const succReceipts = gov.receipts.filter(r => (r.head === tr.to_head_at_bind && r.tree === tr.to_tree_at_bind) || (r.head !== snap.head && r.tree !== snap.tree && tsOf(r.recorded_at) >= trMs));
      const latestByCmd = new Map<string, TaskTestReceipt>(); for (const r of succReceipts) latestByCmd.set(r.command, r);
      const latestRecs = [...latestByCmd.values()];
      const receiptsOk = latestRecs.length > 0 && latestRecs.every(r => r.status === 'pass' && (!rHead || shaEq(r.head.toLowerCase(), rHead)) && (!rTree || shaEq(r.tree.toLowerCase(), rTree)));
      const latestAppr = gov.approvals.filter(a => a.approved_head !== snap.head && tsOf(a.approved_at) >= trMs).at(-1) ?? null;
      const apprOk = Boolean(latestAppr && (!rHead || shaEq(latestAppr.approved_head.toLowerCase(), rHead)) && (!rTree || shaEq(latestAppr.approved_tree.toLowerCase(), rTree)));
      if (!receiptsOk) rescopeHold = 'TASK_CONTINUITY_HOLD (rescope_successor): rescope_successor requires fresh passing test receipts at HEAD before shipping';
      else if (!apprOk) rescopeHold = 'TASK_CONTINUITY_HOLD (rescope_successor): rescope_successor transfers no approval; fresh exact-head approval required after clean review';
    }
    return { predecessorBranch: tr.from_branch, holdReason: rescopeHold, isRescopeSuccessor: true };
  }
  return { predecessorBranch: tr.from_branch, holdReason };
}
export const formatTaskContinuityLine = (ev: TaskContinuityEvaluation): string => `TASK_CONTINUITY: ${[`status=${ev.status}`, `action=${ev.decision.review_action}`, ...(ev.task_id ? [`task=${ev.task_id}`] : []), ...(ev.predecessor_branch ? [`from=${ev.predecessor_branch}`] : []), ...(ev.rescope_successor ? [`rescope=${ev.rescope_successor.verified ? 'verified' : 'rejected'}`] : []), ...(ev.carried_history ? [`carried_rounds=${ev.carried_history.rounds}`] : []), ...(ev.changed_files.length ? [`changed_files=${ev.changed_files.length}`] : []), `approval_valid=${ev.exact_head_approval.valid}`, `blocking_ship=${ev.active_holds.blocking_ship}`].join(' ')} (${ev.reason})`;
