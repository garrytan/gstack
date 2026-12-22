/**
 * Bounded rescope_successor transition policy, independent approval binding,
 * substantive redesign + failure-surface verification, inherited reproducer
 * receipt verification, and exact-head read_only_review readback verification.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CAPS, locate, probeCapyDriveApprovalMirrors, type ApprovalRow, type StoreLocation } from './approval-record';
import { isAuthoritativeForChannel, isLabOriginatedRecord, validateApprovalSchemaVersion } from './lab-provenance';
import { scan as scanSecrets } from './redact-engine';
import { evaluateLiveConvergenceGate } from './review-convergence-bridge';
import { isPersistedRollbackActive, validatePersistedConvergenceState } from './review-convergence-log';
import { classifyFindingState, findingBlocks, hydrateRowFindings } from './review-finding-state';
import { isHardPermanentStopLock, isPreservedMachineLocalStopReason } from './review-stop-policy';
import { isGstackActor } from './ruled-notes';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';
import type { BranchRoundLedger, BranchRoundStop, BranchRoundSummary, ExactRevision } from './branch-review-rounds';
import type { CarriedPredecessorHistory, TaskSnapshotPointer, TaskTestReceipt } from './review-task-continuity';
import { computeActiveReviewSeconds, earliestRecordStartMs, type PredecessorAttempt } from './review-convergence-types';

type Env = NodeJS.ProcessEnv;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const READ_ONLY_REVIEW_SCOPE_RE = /^read_only_review\s+([0-9a-f]{40})$/i;
export const RESCOPE_SUCCESSOR_SCOPE_PREFIX_RE = /^rescope_successor(?:\s|$)/i;
export const RESCOPE_SUCCESSOR_SCOPE_RE = /^rescope_successor\s+task=([^\s]+)\s+from=([0-9a-f]{40})\s+to=([0-9a-f]{40})\s+bind=([0-9a-f]{64})$/i;
export const RESCOPE_SUCCESSOR_SOURCE_PREFIX = 'rescope_successor:';
const DISALLOWED_RESCOPE_ACTORS = new Set(['agent', 'bot', 'self', 'gstack', 'claude', 'codex', 'gemini', 'assistant', 'ai', 'llm', 'automation', 'auto']);
const STOP_CAPTAIN_RESCOPE_RE = /\bstop_captain_rescope\b/i;
const MACHINE_RESCOPE_STOP_RE = /^(?:PR_ROUND_CAP:\s*(?:branch=\S+\s+rounds=\d+\/\d+(?:\s+(?:head|tree|wtree|dirty)=\S+)*\s*\()?)?(?:convergence stopped\s*\(\s*)?stop_captain_rescope(?:\s*:\s*[a-z0-9_]+(?:\s*[,;]\s*[a-z0-9_]+)*)?\s*\)?\)?$/i;
const DISQUALIFYING_CONV_REASON_RE = /critical_defect|severe_regression|scope_drift|anti_hindsight|reset_detected|ceiling|rollback|prior_r171|explicit_human|stop_churning/i;
const NON_PRODUCT_PATH_RE = /(?:^|\/)(?:__tests__|tests?|spec|docs?|changelog\.d)(?:\/|$)|\.(?:md|markdown|txt|rst|test\.[a-z0-9]+|spec\.[a-z0-9]+)$/i;
const GIT_ENV: Env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_APPROVAL_BYTES = 8 * 1024 * 1024;

export interface InheritedReproducerRef { id: string; test_path: string; receipt_id: string }
export interface RescopeSuccessorSpec {
  original_rejection_reason: string; scope_summary: string; redesign_rationale: string;
  architectural_delta_summary: string; inherited_reproducers: InheritedReproducerRef[]; approval_binding_sha256: string;
}
export interface RescopeSuccessorEvaluation {
  declared: true; eligible: boolean; verified: boolean; reason: string; approval_id: string | null; approved_by: string | null;
  original_rejection_reason: string; scope_summary: string; failure_surface_files: string[]; overlapping_substantive_files: string[];
  inherited_reproducers_verified: boolean; predecessor_rounds_carried: number; fresh_review_only: true;
}
export interface RescopePredecessorHint {
  attempt: PredecessorAttempt; supersedes_ref: string; material_redesign_rationale: string;
  architectural_delta_summary: string; inherited_reproducers: string[]; predecessor_started_at_utc?: string | null;
}
export interface RescopeApprovalBindingInput {
  task_id: string; slug: string; from_branch: string; from_head: string; from_tree: string;
  to_branch: string; to_head: string; to_tree: string; scope_summary: string; rejection_reason: string;
}
export type ReadOnlyApprovalVerifyResult =
  | { ok: true; id: string; by: string; head: string; branch: string; words: string; persisted_local: boolean; persisted_mirror: boolean }
  | { ok: false; code: 'READ_ONLY_APPROVAL_MISSING' | 'APPROVAL_RECORD_INVALID' | 'APPROVAL_RECORD_UNAVAILABLE'; reason: string };

const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex');
const canonicalJson = (v: unknown): string => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? '[' + v.map(canonicalJson).join(',') + ']' : '{' + Object.keys(v as Record<string, unknown>).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonicalJson((v as Record<string, unknown>)[k])).join(',') + '}';
const hasSecret = (text: string, env: Env): boolean => scanSecrets(text, { processEnv: env }).findings.some(f => f.severity !== 'WARN');
const normalizeRelPath = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const isSafeRepoRelPath = (p: string): boolean => { const n = normalizeRelPath(p); return Boolean(n && !n.startsWith('/') && !n.startsWith('..') && !/(?:^|\/)\.\.(?:\/|$)/.test(n) && !/[\x00-\x1f\x7f]/.test(n)); };
const gitOut = (cwd: string, args: string[]): string | null => { const r = spawnSync('git', ['--no-replace-objects', '-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, env: GIT_ENV }); return r.status === 0 ? (r.stdout ?? '').trim() : null; };
const isGitAncestor = (cwd: string, anc: string, desc: string): boolean => { if (!SHA40_RE.test(anc) || !SHA40_RE.test(desc)) return false; if (anc.toLowerCase() === desc.toLowerCase()) return true; return spawnSync('git', ['merge-base', '--is-ancestor', anc, desc], { cwd, encoding: 'utf8', timeout: 10_000, env: GIT_ENV }).status === 0; };

export function isValidRescopeActor(by: string): boolean {
  const t = by.trim();
  if (!t || /[\x00-\x1f\x7f]/.test(t) || isGstackActor(t)) return false;
  const toks = t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return toks.length > 0 && !toks.some(x => x !== 'gstack' && DISALLOWED_RESCOPE_ACTORS.has(x));
}

export function computeRescopeApprovalBinding(input: RescopeApprovalBindingInput): string {
  return sha256('gstack-rescope-successor-approval:v1\0' + canonicalJson({
    task_id: input.task_id.trim(), slug: input.slug.trim(),
    from_branch: input.from_branch.trim(), from_head: input.from_head.trim().toLowerCase(), from_tree: input.from_tree.trim().toLowerCase(),
    to_branch: input.to_branch.trim(), to_head: input.to_head.trim().toLowerCase(), to_tree: input.to_tree.trim().toLowerCase(),
    scope_summary: input.scope_summary.trim(), rejection_reason: input.rejection_reason.trim(),
  }));
}

export function buildRescopeApprovalRowInput(input: RescopeApprovalBindingInput): { ask: string; scope: string; source: string; digest: string } {
  const binding = computeRescopeApprovalBinding(input);
  const fromShort = input.from_head.trim().toLowerCase().slice(0, 8);
  const toShort = input.to_head.trim().toLowerCase().slice(0, 8);
  const rawAsk = `Authorize rescope_successor ${input.task_id.trim()} (${input.from_branch.trim()}@${fromShort} -> ${input.to_branch.trim()}@${toShort}): ${input.scope_summary.trim()}`;
  const ask = rawAsk.length > CAPS.ask ? rawAsk.slice(0, CAPS.ask - 1).trimEnd() + '…' : rawAsk;
  const scope = `rescope_successor task=${input.task_id.trim()} from=${input.from_head.trim().toLowerCase()} to=${input.to_head.trim().toLowerCase()} bind=${binding}`;
  return { ask, scope, source: `${RESCOPE_SUCCESSOR_SOURCE_PREFIX}${binding}`, digest: binding };
}

function locateWithEnvSlug(cwd: string, env: Env, branch: string): StoreLocation | { code: string; message: string } {
  const needSync = env !== process.env && (env.GSTACK_PROJECT_SLUG ?? '') !== (process.env.GSTACK_PROJECT_SLUG ?? '');
  if (!needSync) return locate({ cwd, env, branch });
  const prev = process.env.GSTACK_PROJECT_SLUG;
  try {
    if (env.GSTACK_PROJECT_SLUG === undefined) delete process.env.GSTACK_PROJECT_SLUG;
    else process.env.GSTACK_PROJECT_SLUG = env.GSTACK_PROJECT_SLUG;
    return locate({ cwd, env, branch });
  } finally {
    if (prev === undefined) delete process.env.GSTACK_PROJECT_SLUG;
    else process.env.GSTACK_PROJECT_SLUG = prev;
  }
}

function readStrictApprovalFiles(
  loc: StoreLocation,
  extraFiles: readonly string[] = [],
  revocationOnlyFiles: readonly string[] = [],
): { ok: true; rows: ApprovalRow[]; localIds: Set<string>; mirrorIds: Set<string> } | { ok: false; error: string } {
  const revOnlySet = new Set(revocationOnlyFiles.filter(Boolean));
  const mirrorSet = new Set([loc.mirror, ...extraFiles].filter((f): f is string => Boolean(f)));
  const orderedFiles = [...new Set([...revocationOnlyFiles, ...extraFiles, ...(loc.read_also ?? []), loc.mirror, loc.file].filter((f): f is string => Boolean(f)))];
  const localIds = new Set<string>(), mirrorIds = new Set<string>();
  const byId = new Map<string, ApprovalRow>();
  for (const file of orderedFiles) {
    let st: fs.Stats;
    try { st = fs.lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue; return { ok: false, error: `approval store unreadable: ${file}` }; }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_APPROVAL_BYTES) return { ok: false, error: `approval store symlink, non-file, or oversize: ${file}` };
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, error: `approval store read failed: ${file}` }; }
    const revOnly = revOnlySet.has(file) && !mirrorSet.has(file) && file !== loc.file && !(loc.read_also ?? []).includes(file);
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { return { ok: false, error: `malformed JSON in approval store: ${file}` }; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: `non-object row in approval store: ${file}` };
      const obj = parsed as Record<string, unknown>;
      const sv = validateApprovalSchemaVersion(obj, file);
      if (!sv.ok) return { ok: false, error: sv.error };
      if (typeof obj.id !== 'string' || !obj.id.trim() || typeof obj.recorded_at !== 'string' || !obj.recorded_at.trim()) {
        return { ok: false, error: `approval row missing valid string id or recorded_at in ${file}` };
      }
      const row = obj as unknown as ApprovalRow;
      if (revOnly && row.outcome !== 'rejected') continue;
      if (file === loc.file) localIds.add(row.id);
      if (mirrorSet.has(file)) mirrorIds.add(row.id);
      const prev = byId.get(row.id);
      if (prev && !isLabOriginatedRecord(prev) && isLabOriginatedRecord(row)) continue;
      if (prev && prev.outcome === 'rejected' && row.outcome !== 'rejected') continue;
      byId.set(row.id, row);
    }
  }
  const rows = [...byId.values()].sort((a, b) => String(a.recorded_at).localeCompare(String(b.recorded_at)));
  return { ok: true, rows, localIds, mirrorIds };
}

function predecessorStopDisqualificationReason(s: BranchRoundStop): string | null {
  if (s.explicit_human_stop === true) return 'rescope_disqualified_explicit_human_stop';
  const reason = (s.reason ?? '').trim();
  if (s.source === 'stop' && !STOP_CAPTAIN_RESCOPE_RE.test(reason)) return 'rescope_disqualified_receipt_stop';
  const stripped = reason.replace(/\bstop_captain_rescope\b/gi, '');
  if (isPreservedMachineLocalStopReason(stripped)) return 'rescope_disqualified_cost_or_preserved_stop';
  if (DISQUALIFYING_CONV_REASON_RE.test(stripped)) return 'rescope_disqualified_reason';
  if (s.source === 'stop' && !MACHINE_RESCOPE_STOP_RE.test(reason)) return 'rescope_disqualified_receipt_stop';
  const checkStop = s.source === 'stop' ? { ...s, source: 'cap-refusal' as const, reason: stripped } : { ...s, reason: stripped };
  if (isHardPermanentStopLock(checkStop)) return 'rescope_disqualified_permanent_stop';
  return null;
}

/** True when a predecessor stop row disqualifies a rescope_successor (strips stop_captain_rescope only). */
export function isPredecessorStopDisqualifyingForRescope(s: BranchRoundStop): boolean {
  return predecessorStopDisqualificationReason(s) !== null;
}

/** Refinement 1: Narrow predecessor eligibility to explicit stop_captain_rescope ONLY. */
export function checkPredecessorRescopeEligibility(
  cwd: string, env: Env,
  ctx: { slug: string; predBranch: string; snapHead: string; snapTree: string; baseRef: string; carried: CarriedPredecessorHistory; predSummary: BranchRoundSummary | null; predLedger: BranchRoundLedger | null },
): { eligible: true; source: 'persisted_stop' | 'derived_convergence' } | { eligible: false; reason: string } {
  const { slug, predBranch, snapHead, snapTree, baseRef, carried, predSummary, predLedger } = ctx;
  if (carried.persisted_convergence_rollback) return { eligible: false, reason: 'rescope_disqualified_persisted_rollback' };
  const persisted = isPersistedRollbackActive(env, slug, predBranch);
  if (persisted.active) return { eligible: false, reason: `rescope_disqualified_persisted_rollback (${persisted.reason ?? 'persisted_rollback_active'})` };
  if (persisted.state) {
    const val = validatePersistedConvergenceState(persisted.state, Date.now());
    if (!val.ok || val.data.rollbackActive || val.data.priorStopLocked) {
      return { eligible: false, reason: !val.ok ? `rescope_disqualified_corrupt_convergence (${val.reason})` : 'rescope_disqualified_prior_r171_or_rollback_lock' };
    }
  }
  const extHard = predSummary?.external_prior_hard_stop_locked === true
    || (predSummary?.external_prior_stop_locked === true && predSummary.external_prior_hard_stop_locked !== false)
    || predLedger?.external_prior_hard_stop_locked === true
    || (predLedger?.external_prior_stop_locked === true && predLedger.external_prior_hard_stop_locked !== false);
  if (extHard) return { eligible: false, reason: 'rescope_disqualified_external_hard_stop' };
  const authStops: BranchRoundStop[] = (carried.stops ?? []).filter(s => isAuthoritativeForChannel(s, env));
  let hasCorroboratingRescopeStop = false;
  for (const s of authStops) {
    const disq = predecessorStopDisqualificationReason(s);
    if (disq) return { eligible: false, reason: disq };
    if (s.source !== 'stop' && STOP_CAPTAIN_RESCOPE_RE.test(s.reason ?? '')) hasCorroboratingRescopeStop = true;
  }
  if (hasCorroboratingRescopeStop) return { eligible: true, source: 'persisted_stop' };
  if (predSummary && predLedger && carried.rounds >= 2 && !carried.permanent_stop_locked) {
    const snapSummary: BranchRoundSummary = { ...predSummary, revision: { ...predSummary.revision, head: snapHead.toLowerCase(), tree: snapTree.toLowerCase(), wtree: snapTree.toLowerCase(), dirty: false, branch: predBranch } };
    const conv = evaluateLiveConvergenceGate(cwd, env, { summary: snapSummary, ledger: predLedger, base: baseRef, requireNewCommitForOpenBlockers: false, auditLatch: new Set<string>() });
    if (!conv.allowed && !conv.optedOut && conv.decision?.decision === 'stop_captain_rescope' && conv.stopReasons.length > 0 && conv.stopReasons.every(r => !DISQUALIFYING_CONV_REASON_RE.test(r))) {
      return { eligible: true, source: 'derived_convergence' };
    }
  }
  return { eligible: false, reason: 'predecessor_not_stop_captain_rescope' };
}

/** Refinement 2: Independent gstack-approvals authentication bound to exact task/branches/revisions/scope. */
export function verifyRescopeSuccessorApproval(
  cwd: string, env: Env,
  params: {
    taskId: string; slug: string; fromBranch: string; fromHead: string; fromTree: string;
    toBranch: string; toHeadAtBind: string; toTreeAtBind: string; liveRev: ExactRevision;
    scopeSummary: string; rejectionReason: string; expectedBindingSha256?: string; hasLocalRoundAtBind: boolean;
  },
): { ok: true; approvalId: string; approvedBy: string; bindingSha256: string } | { ok: false; reason: string } {
  const { taskId, slug, fromBranch, fromHead, fromTree, toBranch, toHeadAtBind, toTreeAtBind, liveRev, scopeSummary, rejectionReason, expectedBindingSha256, hasLocalRoundAtBind } = params;
  if (liveRev.dirty) return { ok: false, reason: 'rescope_working_tree_dirty' };
  if (!hasLocalRoundAtBind) {
    if (liveRev.head !== toHeadAtBind.toLowerCase() || liveRev.tree !== toTreeAtBind.toLowerCase()) return { ok: false, reason: 'rescope_successor_revision_mismatch' };
  } else if (liveRev.head !== toHeadAtBind.toLowerCase() && !isGitAncestor(cwd, toHeadAtBind, liveRev.head)) {
    return { ok: false, reason: 'rescope_successor_non_descendant_revision' };
  }
  return verifyRescopeApprovalStore(cwd, env, { taskId, slug, fromBranch, fromHead, fromTree, toBranch, toHeadAtBind, toTreeAtBind, scopeSummary, rejectionReason, expectedBindingSha256 });
}

/** Git-free rescope_successor approval binding + store check (shared across in-repo and outside-repo verification). */
export function verifyRescopeApprovalStore(
  cwd: string, env: Env,
  params: {
    taskId: string; slug: string; fromBranch: string; fromHead: string; fromTree: string;
    toBranch: string; toHeadAtBind: string; toTreeAtBind: string;
    scopeSummary: string; rejectionReason: string; expectedBindingSha256?: string;
  },
): { ok: true; approvalId: string; approvedBy: string; bindingSha256: string } | { ok: false; reason: string } {
  const { taskId, slug, fromBranch, fromHead, fromTree, toBranch, toHeadAtBind, toTreeAtBind, scopeSummary, rejectionReason, expectedBindingSha256 } = params;
  const computedBinding = computeRescopeApprovalBinding({ task_id: taskId, slug, from_branch: fromBranch, from_head: fromHead, from_tree: fromTree, to_branch: toBranch, to_head: toHeadAtBind, to_tree: toTreeAtBind, scope_summary: scopeSummary, rejection_reason: rejectionReason });
  if (expectedBindingSha256 && expectedBindingSha256.toLowerCase() !== computedBinding) return { ok: false, reason: 'rescope_approval_binding_digest_mismatch' };
  const loc = locateWithEnvSlug(cwd, { ...env, GSTACK_PROJECT_SLUG: slug }, toBranch);
  if ('code' in loc) return { ok: false, reason: `rescope_approval_store_unavailable: ${loc.message}` };
  const probe = probeCapyDriveApprovalMirrors(cwd, env, loc.slug || slug, toBranch);
  if ('error' in probe) return { ok: false, reason: `rescope_approval_store_unavailable: ${probe.error}` };
  const strict = readStrictApprovalFiles(loc, probe.files, probe.revocationCaptainFiles);
  if (!strict.ok) return { ok: false, reason: `rescope_approval_store_corrupt: ${strict.error}` };

  const targetFrom = fromHead.toLowerCase(), targetTo = toHeadAtBind.toLowerCase();
  const expectedSource = `${RESCOPE_SUCCESSOR_SOURCE_PREFIX}${computedBinding}`;
  let latest: { outcome: 'approved' | 'rejected'; ts: number; row: ApprovalRow } | null = null;
  for (const r of strict.rows) {
    if (!isAuthoritativeForChannel(r, env) || r.branch !== toBranch || !isValidRescopeActor(r.by ?? '')) continue;
    const m = RESCOPE_SUCCESSOR_SCOPE_RE.exec((r.scope ?? '').trim());
    if (!m || m[1] !== taskId || m[2]!.toLowerCase() !== targetFrom || m[3]!.toLowerCase() !== targetTo) continue;
    const exactBind = m[4]!.toLowerCase() === computedBinding && r.source === expectedSource && r.digest === computedBinding;
    if (r.outcome === 'approved' && (!exactBind || !r.words?.trim() || r.words_by)) continue;
    if (r.outcome !== 'approved' && r.outcome !== 'rejected') continue;
    const rawTs = Date.parse(r.recorded_at ?? r.date ?? '');
    const ts = Number.isFinite(rawTs) ? rawTs : (r.outcome === 'rejected' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY);
    if (!latest || ts > latest.ts || (ts === latest.ts && (r.outcome === 'rejected' || latest.outcome !== 'rejected'))) latest = { outcome: r.outcome, ts, row: r };
  }
  if (!latest) return { ok: false, reason: 'rescope_approval_missing_or_unbound' };
  if (latest.outcome === 'rejected') return { ok: false, reason: 'rescope_approval_rejected' };
  return { ok: true, approvalId: latest.row.id, approvedBy: latest.row.by.trim(), bindingSha256: computedBinding };
}

function pathFromBlockerToken(token: string): string | null {
  const idx = token.indexOf(':');
  if (idx <= 0) return null;
  const candidate = normalizeRelPath(token.slice(0, idx));
  return candidate && candidate !== '?' && isSafeRepoRelPath(candidate) ? candidate : null;
}

/** Extract authoritative failure-surface file paths from predecessor blockers and review log. */
export function extractPredecessorFailureFiles(cwd: string, env: Env, stateRoot: string, slug: string, snap: TaskSnapshotPointer, carried: CarriedPredecessorHistory): string[] {
  const files = new Set<string>();
  for (const b of carried.unresolved_blockers) { const p = pathFromBlockerToken(b); if (p) files.add(p); }
  for (const rec of carried.records) for (const b of rec.blocking_open ?? []) { const p = pathFromBlockerToken(b); if (p) files.add(p); }
  const logAbs = path.join(stateRoot, 'projects', slug, snap.source_digests.review_log_rel), predBranchId = sha256(snap.branch);
  try {
    const st = fs.lstatSync(logAbs);
    if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_LOG_BYTES) {
      for (const line of fs.readFileSync(logAbs, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let row: Record<string, unknown>;
        try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (!row || typeof row !== 'object' || Array.isArray(row) || row.via !== 'ship' || !isAuthoritativeForChannel(row, env)) continue;
        const rb = row.review_binding && typeof row.review_binding === 'object' ? row.review_binding as Record<string, unknown> : undefined;
        const bid = typeof rb?.branch_id === 'string' ? rb.branch_id.toLowerCase() : typeof row.logged_branch_id === 'string' ? row.logged_branch_id.toLowerCase() : undefined;
        if (bid && bid !== predBranchId) continue;
        const hydrated = hydrateRowFindings(row, { stateRoot, cwd });
        const list = hydrated.ok ? hydrated.findings : (Array.isArray(row.findings) ? row.findings as Array<Record<string, unknown>> : []);
        for (const f of list) {
          if (!f || typeof f !== 'object' || !findingBlocks(f) || !classifyFindingState(f, { mode: 'disposition' }).isOpen) continue;
          const fPath = typeof f.file === 'string' && f.file.trim() ? normalizeRelPath(f.file) : typeof f.fingerprint === 'string' ? pathFromBlockerToken(f.fingerprint) : null;
          if (fPath && isSafeRepoRelPath(fPath)) files.add(fPath);
        }
      }
    }
  } catch { /* snapshot integrity check fails closed elsewhere */ }
  return [...files].sort();
}

const HASH_COMMENT_FILE_RE = /(?:^|\/)(?:Makefile|Dockerfile|Containerfile|Brewfile|Gemfile|Rakefile|Procfile|\.env(?:\..*)?)$|\.(?:sh|bash|zsh|fish|py|pyi|rb|pl|pm|r|yaml|yml|toml|ini|cfg|conf|mk|cmake|dockerfile|gitignore|gitattributes|editorconfig|properties)$/i;
const DASH_COMMENT_FILE_RE = /\.(?:sql|lua|hs|elm|ada|vhd|vhdl)$/i;
const HTML_COMMENT_FILE_RE = /\.(?:html|htm|xml|svg|vue|svelte)$/i;

function commentStyleFor(file: string, src: string): { cStyle: boolean; hash: boolean; dash: boolean; html: boolean } {
  if (HTML_COMMENT_FILE_RE.test(file)) return { cStyle: true, hash: false, dash: false, html: true };
  if (DASH_COMMENT_FILE_RE.test(file)) return { cStyle: /\.sql$/i.test(file), hash: false, dash: true, html: false };
  if (HASH_COMMENT_FILE_RE.test(file) || (!path.extname(file) && src.startsWith('#!'))) return { cStyle: false, hash: true, dash: false, html: false };
  return { cStyle: true, hash: false, dash: false, html: false };
}

function stripCommentsAndNormalize(src: string, file = ''): string {
  const style = commentStyleFor(file, src);
  let out = '', inBlock = false, inHtml = false, quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!, nxt = src[i + 1] ?? '';
    if (inBlock) { if (ch === '*' && nxt === '/') { inBlock = false; i++; out += ' '; } continue; }
    if (inHtml) { if (ch === '-' && nxt === '-' && src[i + 2] === '>') { inHtml = false; i += 2; out += ' '; } continue; }
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) { out += src[++i]!; continue; }
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || (style.cStyle && ch === '`')) { quote = ch; out += ch; continue; }
    if (style.html && ch === '<' && nxt === '!' && src[i + 2] === '-' && src[i + 3] === '-') { inHtml = true; i += 3; continue; }
    if (style.cStyle && ch === '/' && nxt === '*') { inBlock = true; i++; continue; }
    if ((style.cStyle && ch === '/' && nxt === '/') || (style.dash && ch === '-' && nxt === '-') || (style.hash && ch === '#')) {
      while (i < src.length && src[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function fileHasSubstantiveCodeDelta(cwd: string, fromTree: string, toTree: string, file: string): boolean {
  const diff = gitOut(cwd, ['-c', 'diff.ignoreSubmodules=none', '-c', 'diff.relative=false', 'diff', '--no-renames', '--no-color', '-U0', fromTree, toTree, '--', file]);
  if (!diff) return false;
  if (/^Binary files .* differ$/m.test(diff)) return true;
  const before = gitOut(cwd, ['show', `${fromTree}:${file}`]) ?? '';
  const after = gitOut(cwd, ['show', `${toTree}:${file}`]) ?? '';
  return stripCommentsAndNormalize(before, file) !== stripCommentsAndNormalize(after, file);
}

/** Refinement 3a/3b: Substantive non-cosmetic redesign overlapping predecessor failure surface. */
export function verifySubstantiveRedesign(cwd: string, snap: TaskSnapshotPointer, rev: ExactRevision, failureFiles: readonly string[]): { ok: true; overlappingFiles: string[]; substantiveFiles: string[] } | { ok: false; reason: string } {
  if (rev.dirty) return { ok: false, reason: 'rescope_working_tree_dirty' };
  if (rev.tree === snap.tree) return { ok: false, reason: 'rescope_cosmetic_unchanged_tree' };
  const changedFiles = (gitOut(cwd, ['-c', 'diff.ignoreSubmodules=none', '-c', 'diff.relative=false', 'diff', '--no-renames', '--name-only', snap.tree, rev.tree]) ?? '').split('\n').map(normalizeRelPath).filter(Boolean);
  if (changedFiles.length === 0) return { ok: false, reason: 'rescope_cosmetic_unchanged_tree' };
  const substantiveFiles = changedFiles.filter(f => fileHasSubstantiveCodeDelta(cwd, snap.tree, rev.tree, f));
  if (substantiveFiles.length === 0) return { ok: false, reason: 'rescope_cosmetic_no_substantive_delta' };
  if (failureFiles.length > 0) {
    const productFailureFiles = failureFiles.filter(f => !NON_PRODUCT_PATH_RE.test(f));
    const substantiveProductFiles = substantiveFiles.filter(f => !NON_PRODUCT_PATH_RE.test(f));
    const targetFailureFiles = productFailureFiles.length > 0 ? productFailureFiles : failureFiles;
    const targetPool = productFailureFiles.length > 0 ? substantiveProductFiles : substantiveFiles;
    const failSet = new Set(targetFailureFiles);
    const overlapping = targetPool.filter(f => failSet.has(f));
    if (overlapping.length > 0) return { ok: true, overlappingFiles: overlapping, substantiveFiles };
    const touchedCosmetically = changedFiles.some(f => failSet.has(f));
    return {
      ok: false,
      reason: touchedCosmetically
        ? `rescope_cosmetic_only_on_failure_surface: comments/whitespace only on failure-surface files (${targetFailureFiles.slice(0, 5).join(', ')})`
        : `rescope_unrelated_edit_only: successor delta does not substantively modify predecessor failure-surface files (${targetFailureFiles.slice(0, 5).join(', ')})`,
    };
  }
  const predRuntimeFiles = new Set((gitOut(cwd, ['-c', 'diff.ignoreSubmodules=none', '-c', 'diff.relative=false', 'diff', '--no-renames', '--name-only', snap.merge_base, snap.head]) ?? '').split('\n').map(normalizeRelPath).filter(f => f && !NON_PRODUCT_PATH_RE.test(f)));
  const overlapping = substantiveFiles.filter(f => predRuntimeFiles.has(f));
  return overlapping.length > 0
    ? { ok: true, overlappingFiles: overlapping, substantiveFiles }
    : { ok: false, reason: 'rescope_unrelated_edit_only: successor delta does not substantively modify predecessor runtime scope' };
}

function fileExistsAsNonEmptyBlobInTree(cwd: string, treeSha: string, relPath: string): boolean {
  const out = gitOut(cwd, ['ls-tree', '-r', '--long', treeSha, '--', relPath]);
  if (!out) return false;
  for (const line of out.split('\n')) {
    const m = /^(\d{6})\s+blob\s+[0-9a-f]{40}\s+(\d+)\t(.+)$/.exec(line.trim());
    if (m && (m[1] === '100644' || m[1] === '100755') && Number(m[2]) > 0 && normalizeRelPath(m[3]!) === relPath) return true;
  }
  return false;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const commandCoversPath = (command: string, relPath: string): boolean =>
  new RegExp(`(?:^|[\\s"'=:(])(?:\\./)?${escapeRegex(relPath)}(?=$|[\\s"'):;,])`).test(command.replace(/\\/g, '/'));

/** Refinement 3c/3d: Explicit redesign declaration + committed, fresh-receipt-verified inherited reproducers. */
export function verifyInheritedReproducers(
  cwd: string, env: Env,
  params: { rev: ExactRevision; mergeBase: string; diffSha256: string; toHeadAtBind: string; spec: RescopeSuccessorSpec; receipts: readonly TaskTestReceipt[]; requiredReproIds: readonly string[] },
): { ok: true } | { ok: false; reason: string } {
  const { rev, mergeBase, diffSha256, toHeadAtBind, spec, receipts, requiredReproIds } = params;
  for (const [label, val] of [
    ['original_rejection_reason', spec.original_rejection_reason], ['scope_summary', spec.scope_summary],
    ['redesign_rationale', spec.redesign_rationale], ['architectural_delta_summary', spec.architectural_delta_summary],
  ] as const) {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    if (trimmed.length < 10 || /[\x00-\x1f\x7f]/.test(trimmed) || hasSecret(trimmed, env)) return { ok: false, reason: `rescope_invalid_${label}` };
  }
  if (!Array.isArray(spec.inherited_reproducers) || spec.inherited_reproducers.length === 0) return { ok: false, reason: 'rescope_missing_inherited_reproducers' };
  const declaredIds = new Set(spec.inherited_reproducers.map(r => r.id.trim()).filter(Boolean));
  for (const reqId of requiredReproIds) if (!declaredIds.has(reqId)) return { ok: false, reason: `rescope_missing_required_reproducer (${reqId})` };
  const latestByCommand = new Map<string, TaskTestReceipt>();
  for (const r of receipts) latestByCommand.set(r.command, r);
  const atBindCommit = rev.head === toHeadAtBind.toLowerCase();
  for (const item of spec.inherited_reproducers) {
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const testPath = typeof item.test_path === 'string' ? normalizeRelPath(item.test_path) : '';
    const receiptId = typeof item.receipt_id === 'string' ? item.receipt_id.trim() : '';
    if (!id || !receiptId || !isSafeRepoRelPath(testPath) || hasSecret(id, env) || hasSecret(testPath, env)) return { ok: false, reason: 'rescope_invalid_inherited_reproducer_entry' };
    if (!fileExistsAsNonEmptyBlobInTree(cwd, rev.tree, testPath)) return { ok: false, reason: `rescope_reproducer_file_missing_in_tree (${testPath})` };
    const matching = atBindCommit ? receipts.filter(r => r.id === receiptId) : receipts.filter(r => r.id === receiptId || commandCoversPath(r.command, testPath));
    const freshPass = matching.findLast(r => latestByCommand.get(r.command)?.receipt_sha256 === r.receipt_sha256 && r.status === 'pass' && r.head === rev.head && r.tree === rev.tree && r.merge_base === mergeBase && r.diff_sha256 === diffSha256 && commandCoversPath(r.command, testPath));
    if (!freshPass) return { ok: false, reason: `rescope_reproducer_receipt_missing_or_stale (${id}: ${testPath})` };
  }
  return { ok: true };
}

function readPredecessorRequiredReproducers(env: Env, slug: string, predBranch: string): string[] {
  const persisted = isPersistedRollbackActive(env, slug, predBranch);
  const lin = persisted.state && typeof persisted.state.lineage === 'object' && persisted.state.lineage !== null ? persisted.state.lineage as Record<string, unknown> : null;
  const out: string[] = [];
  if (lin && Array.isArray(lin.predecessor_attempts)) {
    for (const p of lin.predecessor_attempts) {
      if (p && typeof p === 'object' && Array.isArray((p as Record<string, unknown>).preserved_reproducers)) {
        for (const r of (p as Record<string, unknown>).preserved_reproducers as unknown[]) if (typeof r === 'string' && r.trim()) out.push(r.trim());
      }
    }
  }
  return [...new Set(out)];
}

/** Orchestrate full Refinements 1+2+3 verification for a rescope_successor transition. */
export function evaluateRescopeSuccessor(
  cwd: string, env: Env,
  ctx: {
    taskId: string; slug: string; baseRef: string; snap: TaskSnapshotPointer;
    toBranch: string; toHeadAtBind: string; toTreeAtBind: string; liveRev: ExactRevision;
    mergeBase: string; diffSha256: string; spec: RescopeSuccessorSpec;
    carried: CarriedPredecessorHistory; predSummary: BranchRoundSummary | null; predLedger: BranchRoundLedger | null;
    receipts: readonly TaskTestReceipt[]; hasLocalRoundAtBind: boolean;
  },
): RescopeSuccessorEvaluation {
  const failureFiles = extractPredecessorFailureFiles(cwd, env, resolveStateRoot(env), ctx.slug, ctx.snap, ctx.carried);
  const mk = (overrides: Partial<RescopeSuccessorEvaluation>): RescopeSuccessorEvaluation => ({
    declared: true, eligible: false, verified: false, reason: '', approval_id: null, approved_by: null,
    original_rejection_reason: ctx.spec.original_rejection_reason ?? '', scope_summary: ctx.spec.scope_summary ?? '',
    failure_surface_files: failureFiles, overlapping_substantive_files: [], inherited_reproducers_verified: false,
    predecessor_rounds_carried: ctx.carried.rounds, fresh_review_only: true, ...overrides,
  });

  const elig = checkPredecessorRescopeEligibility(cwd, env, { slug: ctx.slug, predBranch: ctx.snap.branch, snapHead: ctx.snap.head, snapTree: ctx.snap.tree, baseRef: ctx.baseRef, carried: ctx.carried, predSummary: ctx.predSummary, predLedger: ctx.predLedger });
  if (!elig.eligible) return mk({ eligible: false, reason: elig.reason });

  const auth = verifyRescopeSuccessorApproval(cwd, env, {
    taskId: ctx.taskId, slug: ctx.slug, fromBranch: ctx.snap.branch, fromHead: ctx.snap.head, fromTree: ctx.snap.tree,
    toBranch: ctx.toBranch, toHeadAtBind: ctx.toHeadAtBind, toTreeAtBind: ctx.toTreeAtBind, liveRev: ctx.liveRev,
    scopeSummary: ctx.spec.scope_summary, rejectionReason: ctx.spec.original_rejection_reason,
    expectedBindingSha256: ctx.spec.approval_binding_sha256, hasLocalRoundAtBind: ctx.hasLocalRoundAtBind,
  });
  if (!auth.ok) return mk({ eligible: true, reason: auth.reason });

  const redesign = verifySubstantiveRedesign(cwd, ctx.snap, ctx.liveRev, failureFiles);
  if (!redesign.ok) return mk({ eligible: true, reason: redesign.reason, approval_id: auth.approvalId, approved_by: auth.approvedBy });

  const reproCheck = verifyInheritedReproducers(cwd, env, {
    rev: ctx.liveRev, mergeBase: ctx.mergeBase, diffSha256: ctx.diffSha256, toHeadAtBind: ctx.toHeadAtBind,
    spec: ctx.spec, receipts: ctx.receipts, requiredReproIds: readPredecessorRequiredReproducers(env, ctx.slug, ctx.snap.branch),
  });
  if (!reproCheck.ok) return mk({ eligible: true, reason: reproCheck.reason, approval_id: auth.approvalId, approved_by: auth.approvedBy, overlapping_substantive_files: redesign.overlappingFiles });

  return mk({
    eligible: true, verified: true,
    reason: `verified bounded rescope_successor (${ctx.snap.branch} -> ${ctx.toBranch}; approval=${auth.approvalId} by=${auth.approvedBy}; fresh review required, no approval transferred)`,
    approval_id: auth.approvalId, approved_by: auth.approvedBy, overlapping_substantive_files: redesign.overlappingFiles, inherited_reproducers_verified: true,
  });
}

/** Build convergence PredecessorAttempt hint from a verified rescope_successor transition. */
export function buildRescopePredecessorHint(predBranch: string, predHead: string, carried: CarriedPredecessorHistory, spec: RescopeSuccessorSpec, stoppedAtUtc: string): RescopePredecessorHint {
  const reproIds = spec.inherited_reproducers.map(r => r.id.trim()).filter(Boolean);
  const stopTs = carried.stops?.at(-1)?.at ?? carried.records.at(-1)?.completed_at ?? carried.records.at(-1)?.started_at ?? stoppedAtUtc;
  const nowMs = Date.now();
  const activeSec = carried.records.length > 0 ? computeActiveReviewSeconds(carried.records, nowMs) : 0;
  let predStartMs: number | null = carried.records.length > 0 ? earliestRecordStartMs(carried.records, nowMs) : null;
  if (carried.records.length > 0 && predStartMs === nowMs) {
    const validStarts = carried.records.map(r => Date.parse(r.started_at)).filter(Number.isFinite);
    predStartMs = validStarts.length > 0 ? Math.min(...validStarts) : null;
  }
  if (predStartMs === null) {
    const stopStarts = (carried.stops ?? []).map(s => Date.parse(s.at)).filter(Number.isFinite);
    if (stopStarts.length > 0) predStartMs = Math.min(...stopStarts);
  }
  return {
    attempt: {
      pr_ref: `branch:${predBranch}`, head_sha: predHead.toLowerCase(), rounds_used: Math.max(1, carried.rounds),
      review_cost_usd: carried.costs.review_cost_usd, implementation_cost_usd: carried.costs.implementation_cost_usd,
      elapsed_wall_seconds: Math.max(carried.costs.elapsed_wall_seconds, activeSec), disposition: 'implementation_rejected',
      stopped_at_utc: stopTs,
      preserved_reproducers: reproIds, closed_root_cause_ids: [],
    },
    supersedes_ref: `branch:${predBranch}`, material_redesign_rationale: spec.redesign_rationale,
    architectural_delta_summary: spec.architectural_delta_summary, inherited_reproducers: reproIds,
    predecessor_started_at_utc: predStartMs !== null ? new Date(predStartMs).toISOString() : null,
  };
}

/** Exact-head read_only_review persistence & readback verifier for `gstack-approvals verify --read-only-head`. */
export function verifyReadOnlyHeadApproval(cwd: string, env: Env, branch: string, head: string): ReadOnlyApprovalVerifyResult {
  const trimmedHead = head.trim().toLowerCase();
  if (!SHA40_RE.test(trimmedHead)) return { ok: false, code: 'APPROVAL_RECORD_INVALID', reason: '--read-only-head requires a 40-hex commit SHA' };
  const loc = locateWithEnvSlug(cwd, env, branch);
  if ('code' in loc) return { ok: false, code: 'APPROVAL_RECORD_UNAVAILABLE', reason: loc.message };
  const probe = probeCapyDriveApprovalMirrors(cwd, env, loc.slug, loc.branch);
  if ('error' in probe) return { ok: false, code: 'APPROVAL_RECORD_UNAVAILABLE', reason: probe.error };
  const strict = readStrictApprovalFiles(loc, probe.files, probe.revocationCaptainFiles);
  if (!strict.ok) return { ok: false, code: 'APPROVAL_RECORD_UNAVAILABLE', reason: strict.error };
  let latest: { outcome: 'approved' | 'rejected'; ts: number; row: ApprovalRow } | null = null;
  for (const r of strict.rows) {
    if (r.branch !== loc.branch || !isAuthoritativeForChannel(r, env) || !isValidRescopeActor(r.by ?? '')) continue;
    const m = READ_ONLY_REVIEW_SCOPE_RE.exec((r.scope ?? '').trim());
    if (!m || m[1]!.toLowerCase() !== trimmedHead) continue;
    if (r.outcome === 'approved' && (!r.words?.trim() || r.words_by)) continue;
    if (r.outcome !== 'approved' && r.outcome !== 'rejected') continue;
    const rawTs = Date.parse(r.recorded_at ?? r.date ?? '');
    const ts = Number.isFinite(rawTs) ? rawTs : (r.outcome === 'rejected' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY);
    if (!latest || ts > latest.ts || (ts === latest.ts && (r.outcome === 'rejected' || latest.outcome !== 'rejected'))) latest = { outcome: r.outcome, ts, row: r };
  }
  if (!latest) return { ok: false, code: 'READ_ONLY_APPROVAL_MISSING', reason: `no durably persisted read_only_review approval for ${trimmedHead} on branch ${loc.branch}` };
  if (latest.outcome === 'rejected') return { ok: false, code: 'READ_ONLY_APPROVAL_MISSING', reason: `read_only_review approval for ${trimmedHead} on branch ${loc.branch} was explicitly rejected (${latest.row.id})` };
  return { ok: true, id: latest.row.id, by: latest.row.by.trim(), head: trimmedHead, branch: loc.branch, words: latest.row.words.trim(), persisted_local: strict.localIds.has(latest.row.id), persisted_mirror: strict.mirrorIds.has(latest.row.id) };
}
