/**
 * review-task-continuity — thin cryptographically verified cross-branch
 * review continuity, multi-hop lineage evidence reading, delta/dependency
 * scoping, and fail-closed evaluation.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyReviewLogRowStatus, readShipReviewRows, rowHasAnonymousOpenBlocker, rowOpenBlockers, withLedgerFileLock } from './branch-review-starts';
import { gateKey, readGateDispositions, type GateDisposition } from './gate-dispositions';
import { isAuthoritativeForChannel, stampToolProvenance } from './lab-provenance';
import { resolveAuthoritativeRowFindings } from './review-convergence-approvals';
import { isStopPermanentWithLedger } from './review-convergence-voices';
import { isGatePath } from './review-depth';
import { matchRisk } from './review-risk';
import { isHardPermanentStopLock } from './review-stop-policy';
import { readRuledNotes, shiftedFinding, type RuledNote } from './ruled-notes';
import { resolveBaseBranch } from './ship-policy';
import type { BranchReviewRound, BranchRoundLedger } from './branch-review-rounds';
import {
  activeHoldState, branchSourceRels, captureBranchReviewSnapshot, claimSlugForWrite, computeCanonicalDiffSha256,
  continuityPaths, gitIsAncestor, gitOut, gitRawOut, hashBindingPayload, hashTransitionPayload, isValidTaskId,
  mutateTask, readGitRev, readSafeJson, resolveBranchName, resolveMergeBase, SHA40_RE, SHA64_RE,
  verifyGovernanceRecords, verifySnapshotIntegrity, writeSafeJsonAtomic,
  type BranchContinuityBinding, type CarriedLineageLogEntry, type CarriedPredecessorHistory, type Env,
  type ExactHeadApprovalRecord, type GitRevSnapshot, type TaskBranchTransition, type TaskContinuityDelta,
  type TaskContinuityEvaluation, type TaskContinuityRecord, type TaskHoldRecord, type TaskSnapshotPointer,
  type TaskTestReceipt,
} from './review-task-continuity-store';

export * from './review-task-continuity-store';

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|sh|bash|py)$/i;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const MAX_DEP_SCAN_FILES = 4000;
const MAX_DEP_FILE_BYTES = 256 * 1024;
const VOICE_SKILLS = new Set(['adversarial-review', 'codex-review', 'edge-case-audit']);

function isFindingClosedByApprovals(cwd: string, head: string, blocker: string, ruled: readonly RuledNote[], gated: readonly GateDisposition[]): boolean {
  const b = blocker.trim();
  if (!b || b === '?::') return false;
  for (const n of ruled) {
    if (n.finding === b && (n.head === head || shiftedFinding(cwd, n.finding, n.head, head) === b)) return true;
  }
  for (const g of gated) {
    if ((g.finding === b || gateKey(g.finding, g.gate_id) === b) && (g.head === head || shiftedFinding(cwd, g.finding, g.head, head) === b)) return true;
  }
  return false;
}

interface PersistedConvSummary {
  reviewUsd: number; implUsd: number; wallSec: number;
  rollback: boolean; capMode: 'convergence' | 'fixed2' | null; maxRounds: number | null; priorStopLocked: boolean;
}

function readPersistedConvergence(stateRoot: string, convAbs: string, hints?: TaskSnapshotPointer['cost_hints']): PersistedConvSummary {
  const out: PersistedConvSummary = {
    reviewUsd: hints?.review_cost_usd ?? 0, implUsd: hints?.implementation_cost_usd ?? 0, wallSec: hints?.elapsed_wall_seconds ?? 0,
    rollback: false, capMode: null, maxRounds: null, priorStopLocked: false,
  };
  const res = readSafeJson<Record<string, unknown>>(stateRoot, convAbs);
  if (!res.ok) return out;
  const d = res.data;
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
  const lin = (d.lineage && typeof d.lineage === 'object' ? d.lineage : null) as Record<string, unknown> | null;
  const pc = (d.pilot_config && typeof d.pilot_config === 'object' ? d.pilot_config : null) as Record<string, unknown> | null;
  const rb = (pc?.rollback_state && typeof pc.rollback_state === 'object' ? pc.rollback_state : d.rollback_state && typeof d.rollback_state === 'object' ? d.rollback_state : null) as Record<string, unknown> | null;
  if (rb?.active === true) out.rollback = true;
  if (pc?.review_cap_mode === 'fixed2' || pc?.review_cap_mode === 'convergence') out.capMode = pc.review_cap_mode;
  if (typeof pc?.max_rounds === 'number' && Number.isInteger(pc.max_rounds) && pc.max_rounds > 0) out.maxRounds = pc.max_rounds;
  if (lin?.prior_r171_stop_locked === true) out.priorStopLocked = true;
  let rRev = 0, rImpl = 0;
  if (Array.isArray(d.rounds)) {
    for (const item of d.rounds) {
      if (!item || typeof item !== 'object') continue;
      rRev += num((item as Record<string, unknown>).round_review_cost_usd);
      rImpl += num((item as Record<string, unknown>).round_implementation_cost_usd);
    }
  }
  const legacyCost = num(d.cumulative_cost_usd);
  const legacyWall = num(d.wall_time_seconds);
  out.reviewUsd = Math.max(out.reviewUsd, num(lin?.current_pr_review_cost_usd), rRev, legacyCost);
  out.implUsd = Math.max(out.implUsd, num(lin?.current_pr_implementation_cost_usd), rImpl);
  out.wallSec = Math.max(out.wallSec, num(lin?.current_pr_elapsed_wall_seconds), legacyWall);
  if (Array.isArray(lin?.predecessor_attempts)) {
    for (const p of lin!.predecessor_attempts) {
      if (!p || typeof p !== 'object') continue;
      const rec = p as Record<string, unknown>;
      out.reviewUsd += num(rec.review_cost_usd ?? rec.cumulative_cost_usd);
      out.implUsd += num(rec.implementation_cost_usd);
      out.wallSec += num(rec.elapsed_wall_seconds ?? rec.wall_time_seconds);
    }
  }
  return out;
}

interface LineageHop { branch: string; head: string; tree: string; costHints?: TaskSnapshotPointer['cost_hints'] }

function collectLineageHops(task: TaskContinuityRecord | null, env: Env, leafSnap: TaskSnapshotPointer): LineageHop[] {
  const hops: LineageHop[] = [];
  const visited = new Set<string>();
  let curSnap: TaskSnapshotPointer | null = leafSnap;
  while (curSnap && !visited.has(curSnap.branch)) {
    visited.add(curSnap.branch);
    hops.push({ branch: curSnap.branch, head: curSnap.head, tree: curSnap.tree, costHints: curSnap.cost_hints });
    if (!task) break;
    const prevTr = [...(task.transitions ?? [])].reverse().find(t => t.to_branch === curSnap!.branch && isAuthoritativeForChannel(t, env));
    if (!prevTr) break;
    curSnap = (task.snapshots ?? []).find(s => s.snapshot_id === prevTr.snapshot_id && s.snapshot_digest === prevTr.snapshot_digest && isAuthoritativeForChannel(s, env)) ?? null;
  }
  return hops.reverse();
}

function readSingleBranchEvidence(
  cwd: string, env: Env, stateRoot: string, projectDir: string, branch: string, baseRef: string, targetHead: string,
): { records: BranchReviewRound[]; findingsClosed: number; permanentStop: boolean; hardStop: boolean; voiceCovered: boolean; targetedCovered: boolean; unlocatedBlocking: boolean; conv: PersistedConvSummary; reviewLogAbs: string; ledgerAbs: string; convAbs: string } {
  const rels = branchSourceRels(branch);
  const reviewLogAbs = path.join(projectDir, rels.review_log_rel);
  const ledgerAbs = path.join(projectDir, rels.ledger_rel);
  const convAbs = path.join(projectDir, rels.convergence_rel);
  const ledgerRes = readSafeJson<BranchRoundLedger>(stateRoot, ledgerAbs);
  const ledger = ledgerRes.ok ? ledgerRes.data : null;
  const authStops = (ledger?.stops ?? []).filter(s => isAuthoritativeForChannel(s, env));
  const authLedgerRounds = (ledger?.rounds ?? []).filter(r => isAuthoritativeForChannel(r, env));
  const permanentStop = Boolean(ledger?.external_prior_stop_locked || authStops.some(s => isStopPermanentWithLedger(s, authStops, authLedgerRounds)));
  const hardStop = Boolean(ledger?.external_prior_hard_stop_locked || authStops.some(s => isHardPermanentStopLock(s)));
  const recordsByKey = new Map<string, BranchReviewRound>();
  for (const r of authLedgerRounds) {
    recordsByKey.set(`${r.head.toLowerCase()}:${r.tree.toLowerCase()}`, { ...r });
  }
  const logRows = readShipReviewRows(reviewLogAbs, { stateRoot, cwd, base: baseRef, env });
  let voiceCovered = false, targetedCovered = false, unlocatedBlocking = false, findingsClosed = 0;
  if (fs.existsSync(reviewLogAbs)) {
    try {
      for (const rawLine of fs.readFileSync(reviewLogAbs, 'utf8').split('\n')) {
        if (!rawLine.trim()) continue;
        const parsed = JSON.parse(rawLine) as Record<string, unknown>;
        if (!isAuthoritativeForChannel(parsed, env) || parsed.completed !== true) continue;
        const sk = typeof parsed.skill === 'string' ? parsed.skill : '';
        if (!VOICE_SKILLS.has(sk)) continue;
        const rc = [parsed.commit_full, parsed.commit, parsed.head].find((v): v is string => typeof v === 'string' && SHA40_RE.test(v.trim()));
        const rh = rc ? rc.trim().toLowerCase() : (typeof parsed.commit === 'string' && parsed.commit.trim() ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${parsed.commit.trim()}^{commit}`])?.toLowerCase() ?? '' : '');
        if (rh === targetHead) voiceCovered = true;
      }
    } catch {}
  }
  let idx = 0;
  for (const row of logRows) {
    if (!isAuthoritativeForChannel(row, env)) continue;
    const skill = typeof row.skill === 'string' ? row.skill : '';
    const rawCommit = [row.commit_full, row.commit, row.head].find((v): v is string => typeof v === 'string' && SHA40_RE.test(v.trim()));
    const head = rawCommit ? rawCommit.trim().toLowerCase() : (typeof row.commit === 'string' && row.commit.trim() ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${row.commit.trim()}^{commit}`])?.toLowerCase() ?? '0'.repeat(40) : '0'.repeat(40));
    const tree = typeof row.tree === 'string' && SHA40_RE.test(row.tree) ? row.tree.toLowerCase() : (head !== '0'.repeat(40) ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() ?? '0'.repeat(40) : '0'.repeat(40));
    if (VOICE_SKILLS.has(skill) && head === targetHead) voiceCovered = true;
    const rawTargeted = (row as Record<string, unknown>).targeted_classes;
    if (head === targetHead && (skill === 'review-targeted' || (Array.isArray(rawTargeted) && rawTargeted.length > 0) || (row as Record<string, unknown>).targeted === true)) targetedCovered = true;
    const derived = row.status_source === 'derived' ? resolveAuthoritativeRowFindings(row as Record<string, unknown>, stateRoot, cwd) : null;
    const effectiveRow = derived?.ok ? { ...row, findings: derived.findings } : row;
    const derivedFailed = Boolean(derived && !derived.ok);
    const rawFindings = Array.isArray((effectiveRow as Record<string, unknown>).findings) ? ((effectiveRow as Record<string, unknown>).findings as Array<Record<string, unknown>>) : [];
    for (const f of rawFindings) {
      const fst = typeof f?.status === 'string' ? f.status.trim().toLowerCase() : '';
      const fact = typeof f?.action === 'string' ? f.action.trim().toLowerCase() : '';
      if (fst === 'closed' || fst === 'fixed' || fst === 'verified_closed' || fst === 'resolved' || fact === 'fixed' || fact === 'closed') findingsClosed++;
    }
    const rowBlockers = rowOpenBlockers(effectiveRow);
    const anonBlocker = rowHasAnonymousOpenBlocker(effectiveRow);
    const voiceOpen = Array.isArray((row as Record<string, unknown>)._voice_blocking_open) ? ((row as Record<string, unknown>)._voice_blocking_open as string[]) : [];
    const voiceUnloc = (row as Record<string, unknown>)._voice_unlocated_blocking === true;
    const openBlockers = [...new Set([...rowBlockers, ...voiceOpen].filter(b => b && b !== '?::'))];
    const classified = classifyReviewLogRowStatus(effectiveRow, openBlockers);
    const rowRawStatus = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const allFindingsFixed = rawFindings.length > 0 && openBlockers.length === 0 && !anonBlocker && !voiceUnloc && !derivedFailed;
    const rowUnlocated = anonBlocker || voiceUnloc || derivedFailed || (classified === 'issues_found' && openBlockers.length === 0 && !allFindingsFixed);
    if (rowUnlocated) unlocatedBlocking = true;
    const finalStatus: BranchReviewRound['status'] = (openBlockers.length > 0 || rowUnlocated)
      ? 'issues_found'
      : (classified === 'clean' ? 'clean' : (rowRawStatus === 'stopped' ? 'stopped' : 'issues_found'));
    const scopeVal = typeof row.scope === 'string' ? row.scope : typeof row.review_scope === 'string' ? row.review_scope : '';
    const roundKind: 'full' | 'scoped' = (scopeVal === 'scoped' || scopeVal === 'fix-range') ? 'scoped' : 'full';
    const ruledCertifiable = finalStatus === 'issues_found' && !rowUnlocated && openBlockers.length > 0 && row.binding_state === 'verified';
    if (VOICE_SKILLS.has(skill) && !openBlockers.length && !rowUnlocated) continue;
    if (Array.isArray((row as Record<string, unknown>)._voice_completed) && ((row as Record<string, unknown>)._voice_completed as string[]).length > 0 && head === targetHead) voiceCovered = true;
    const key = `${head}:${tree}`;
    const existing = recordsByKey.get(key);
    if (existing && existing.status !== 'in_progress' && finalStatus === 'clean' && existing.status === 'issues_found') continue;
    recordsByKey.set(key, {
      id: existing?.id ?? `log-${branch}-${++idx}`, round_kind: existing?.round_kind ?? roundKind, head, tree,
      started_at: existing?.started_at ?? (typeof row.timestamp === 'string' ? row.timestamp : new Date(0).toISOString()),
      completed_at: typeof row.timestamp === 'string' ? row.timestamp : existing?.completed_at,
      status: finalStatus, blocking_open: openBlockers,
      source: existing?.source ?? 'review-log',
      evidence_paths: existing?.evidence_paths?.length ? existing.evidence_paths : [reviewLogAbs],
      ...(rowUnlocated ? { unlocated_blocking: true as const } : {}),
      ...(ruledCertifiable ? { ruled_certifiable: true as const } : {}),
      ...(row.read_only === true ? { read_only: true as const } : {}),
    });
  }
  const records = [...recordsByKey.values()].sort((a, b) => (Date.parse(a.started_at) || 0) - (Date.parse(b.started_at) || 0));
  if (records.some(r => r.unlocated_blocking)) unlocatedBlocking = true;
  const conv = readPersistedConvergence(stateRoot, convAbs);
  return { records, findingsClosed, permanentStop: permanentStop || conv.priorStopLocked, hardStop: hardStop || conv.priorStopLocked, voiceCovered, targetedCovered, unlocatedBlocking, conv, reviewLogAbs, ledgerAbs, convAbs };
}

export function readLivePredecessorEvidence(
  cwd: string, env: Env, slug: string, leafSnap: TaskSnapshotPointer, baseRef: string, task: TaskContinuityRecord | null, currentBranch?: string,
): CarriedPredecessorHistory {
  const paths = continuityPaths(env, slug);
  const hops = collectLineageHops(task, env, leafSnap);
  const allRecords: BranchReviewRound[] = [];
  const lineageLogs: CarriedLineageLogEntry[] = [];
  let permanentStop = false, hardStop = false, voiceCovered = false, targetedCovered = false, unlocatedBlocking = false, findingsClosed = 0;
  let persistedRollback = false, persistedMaxRounds: number | null = null, persistedCapMode: 'convergence' | 'fixed2' | null = null;
  let reviewUsd = 0, implUsd = 0, wallSec = 0;
  const ruledNotes: RuledNote[] = [], gateDisps: GateDisposition[] = [];
  for (const hop of hops) {
    const b = readSingleBranchEvidence(cwd, env, paths.stateRoot, paths.projectDir, hop.branch, baseRef, leafSnap.head);
    allRecords.push(...b.records);
    findingsClosed += b.findingsClosed;
    lineageLogs.push({ branch: hop.branch, review_log_path: b.reviewLogAbs, convergence_path: b.convAbs });
    if (b.permanentStop) permanentStop = true;
    if (b.hardStop) hardStop = true;
    if (b.voiceCovered) voiceCovered = true;
    if (b.targetedCovered) targetedCovered = true;
    if (b.unlocatedBlocking) unlocatedBlocking = true;
    if (b.conv.rollback) persistedRollback = true;
    if (b.conv.capMode === 'fixed2') persistedCapMode = 'fixed2';
    else if (b.conv.capMode && !persistedCapMode) persistedCapMode = b.conv.capMode;
    if (b.conv.maxRounds !== null) persistedMaxRounds = persistedMaxRounds === null ? b.conv.maxRounds : Math.min(persistedMaxRounds, b.conv.maxRounds);
    reviewUsd = Math.max(reviewUsd + b.conv.reviewUsd, hop.costHints?.review_cost_usd ?? 0);
    implUsd = Math.max(implUsd + b.conv.implUsd, hop.costHints?.implementation_cost_usd ?? 0);
    wallSec = Math.max(wallSec + b.conv.wallSec, hop.costHints?.elapsed_wall_seconds ?? 0);
    try { ruledNotes.push(...readRuledNotes(cwd, env, hop.branch)); } catch {}
    try { gateDisps.push(...readGateDispositions(cwd, env, hop.branch)); } catch {}
  }
  if (currentBranch) {
    try { ruledNotes.push(...readRuledNotes(cwd, env, currentBranch)); } catch {}
    try { gateDisps.push(...readGateDispositions(cwd, env, currentBranch)); } catch {}
  }
  const substantive = allRecords.filter(r => !r.read_only && r.status !== 'in_progress');
  const latestSub = substantive.at(-1);
  const openSet = new Set<string>();
  if (latestSub && latestSub.status !== 'clean') {
    for (const b of latestSub.blocking_open) {
      if (b && b !== '?::' && !isFindingClosedByApprovals(cwd, leafSnap.head, b, ruledNotes, gateDisps)) openSet.add(b);
    }
  }
  const latestRealOpen = (latestSub?.blocking_open ?? []).filter(b => b && b !== '?::');
  const ruledDispositioned = Boolean(
    latestSub && latestSub.status === 'issues_found' && latestSub.ruled_certifiable === true
    && !latestSub.unlocated_blocking && !unlocatedBlocking && latestRealOpen.length > 0 && openSet.size === 0,
  );
  const leafRels = branchSourceRels(leafSnap.branch);
  return {
    predecessor_branch: leafSnap.branch, rounds: substantive.length,
    full: substantive.filter(r => r.round_kind === 'full').length, scoped: substantive.filter(r => r.round_kind === 'scoped').length,
    records: allRecords, findings_closed: findingsClosed, test_receipts: [], unresolved_blockers: [...openSet].sort(), unlocated_blocking: unlocatedBlocking,
    permanent_stop_locked: permanentStop, hard_stop_locked: hardStop, ruled_dispositioned: ruledDispositioned,
    voice_covered: voiceCovered, targeted_covered: targetedCovered,
    latest_reviewed_head: latestSub?.head ?? null, latest_reviewed_tree: latestSub?.tree ?? null,
    persisted_convergence_rollback: persistedRollback, persisted_convergence_cap_mode: persistedCapMode, persisted_convergence_max_rounds: persistedMaxRounds,
    costs: { review_cost_usd: reviewUsd, implementation_cost_usd: implUsd, total_cost_usd: Number((reviewUsd + implUsd).toFixed(4)), elapsed_wall_seconds: wallSec },
    review_log_path: path.join(paths.projectDir, leafRels.review_log_rel), ledger_path: path.join(paths.projectDir, leafRels.ledger_rel),
    lineage_logs: lineageLogs,
  };
}

function resolvePredecessorSnapshot(
  cwd: string, env: Env, task: TaskContinuityRecord, slug: string, fromBranch: string, baseRef: string,
  costs: { reviewCostUsd?: number; implCostUsd?: number; elapsedWallSeconds?: number },
): { ok: true; snapshot: TaskSnapshotPointer } | { ok: false; error: string } {
  const paths = continuityPaths(env, slug);
  const refHead = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${fromBranch}^{commit}`])?.toLowerCase() ?? null;
  const hasExplicitCosts = costs.reviewCostUsd !== undefined || costs.implCostUsd !== undefined || costs.elapsedWallSeconds !== undefined;
  const hasPrevHop = (task.transitions ?? []).some(t => t.to_branch === fromBranch && isAuthoritativeForChannel(t, env));
  const existing = [...(task.snapshots ?? [])].reverse().find(s => s.branch === fromBranch && s.base_ref === baseRef && isAuthoritativeForChannel(s, env));
  if (existing && !hasExplicitCosts && verifySnapshotIntegrity(cwd, env, paths.stateRoot, slug, existing, { allowEmptyViaPredecessorHop: hasPrevHop }).ok && (!refHead || refHead === existing.head)) {
    return { ok: true, snapshot: existing };
  }
  const autoRes = readSafeJson<TaskSnapshotPointer>(paths.stateRoot, paths.branchSnapshotFile(fromBranch));
  if (autoRes.ok && !hasExplicitCosts && autoRes.data.branch === fromBranch && autoRes.data.base_ref === baseRef && verifySnapshotIntegrity(cwd, env, paths.stateRoot, slug, autoRes.data, { allowEmptyViaPredecessorHop: hasPrevHop }).ok && (!refHead || refHead === autoRes.data.head)) {
    return { ok: true, snapshot: autoRes.data };
  }
  if (refHead) {
    const cap = captureBranchReviewSnapshot(cwd, env, { branch: fromBranch, base: baseRef, targetRef: `refs/heads/${fromBranch}`, allowEmptyArtifacts: hasPrevHop, ...costs });
    if (!cap.ok) return cap;
    const verifiedLive = readLivePredecessorEvidence(cwd, env, slug, cap.snapshot, baseRef, task);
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
  if (!isValidTaskId(opts.taskId)) return { ok: false, error: `invalid task_id: ${opts.taskId}` };
  const curBranch = resolveBranchName(cwd);
  const targetRef = toBranch !== curBranch ? `refs/heads/${toBranch}` : undefined;
  const targetRev = readGitRev(cwd, env, toBranch, targetRef);
  if (!targetRev) return { ok: false, error: 'unable to read current git revision for transition target' };
  const slug = claimSlugForWrite(cwd, env);
  const paths = continuityPaths(env, slug);
  const baseRef = resolveBaseBranch(cwd, opts.base);
  const toMergeBase = resolveMergeBase(cwd, baseRef, targetRev.head);
  const toDiffSha = toMergeBase ? computeCanonicalDiffSha256(cwd, toMergeBase, targetRev.head, targetRev.tree) : null;
  if (!toMergeBase || !toDiffSha) return { ok: false, error: `unable to resolve merge-base/diff against ${baseRef}` };
  const bindingFile = paths.branchFile(toBranch);
  try {
    return withLedgerFileLock(bindingFile, () => {
      const existingBinding = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bindingFile);
      if (existingBinding.ok && existingBinding.data.task_id !== opts.taskId) return { ok: false as const, error: `branch ${toBranch} is already bound to task ${existingBinding.data.task_id}` };
      const mut = mutateTask(cwd, env, opts.taskId, (task) => {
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
        return { transition, binding };
      });
      if (!mut.ok) return mut;
      writeSafeJsonAtomic(paths.stateRoot, bindingFile, mut.value.binding);
      return { ok: true as const, ...mut.value };
    });
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

function parsePorcelainZ(buf: Buffer | null): string[] {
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

function isScannableCodeFile(cwd: string, rel: string): boolean {
  if (CODE_EXT_RE.test(rel)) return true;
  if (rel.startsWith('bin/') && !path.posix.extname(rel)) {
    try { return fs.readFileSync(path.join(cwd, rel), 'utf8').startsWith('#!'); } catch { return false; }
  }
  return false;
}

function computeDeltaAndAffectedDependencies(cwd: string, snap: TaskSnapshotPointer, rev: GitRevSnapshot, currentMergeBase: string, skipDepScan = false): TaskContinuityDelta {
  const baseMoved = currentMergeBase !== snap.merge_base, predIsAncestor = gitIsAncestor(cwd, snap.head, rev.head);
  const [diffFrom, diffTo] = predIsAncestor && !baseMoved ? [snap.head, rev.head] : [snap.tree, rev.tree];
  const changedSet = new Set<string>();
  const nameOnlyRaw = gitOut(cwd, ['diff', '--name-only', '--no-renames', diffFrom, diffTo]);
  for (const line of (nameOnlyRaw ?? '').split('\n')) if (line.trim()) changedSet.add(line.trim());
  if (rev.dirty) for (const p of parsePorcelainZ(gitRawOut(cwd, ['status', '--porcelain', '-z', '--untracked-files=normal']))) changedSet.add(p);
  const numstatRaw = gitOut(cwd, ['diff', '--numstat', '--no-renames', diffFrom, diffTo]);
  let scanIncomplete = nameOnlyRaw === null || numstatRaw === null;
  let deltaLines = 0;
  for (const line of (numstatRaw ?? '').split('\n')) {
    const [a, d] = line.split('\t');
    if (Number.isFinite(Number(a))) deltaLines += Number(a);
    if (Number.isFinite(Number(d))) deltaLines += Number(d);
  }
  if (rev.dirty && deltaLines === 0) deltaLines = Math.max(1, changedSet.size);
  const changedFiles = [...changedSet].sort();
  const depSet = new Set<string>(), testSet = new Set<string>(changedFiles.filter(f => TEST_PATH_RE.test(f)));
  if (!skipDepScan) {
    const lsRaw = gitOut(cwd, ['ls-files']);
    if (lsRaw === null) { scanIncomplete = true; } else {
      const trackedFiles = lsRaw.split('\n').map(s => s.trim()).filter(Boolean);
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
        if (!isScannableCodeFile(cwd, rel)) continue;
        if (scanned >= MAX_DEP_SCAN_FILES) { scanIncomplete = true; break; }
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
      const visited = new Set<string>(changedFiles), queue = [...changedFiles];
      while (queue.length > 0) {
        for (const caller of reverseGraph.get(queue.shift()!) ?? []) {
          if (visited.has(caller)) continue;
          visited.add(caller);
          if (TEST_PATH_RE.test(caller)) testSet.add(caller); else depSet.add(caller);
          queue.push(caller);
        }
      }
    }
  }
  const affectedDeps = [...depSet].sort();
  const allAffected = [...changedFiles, ...affectedDeps];
  const riskHits = matchRisk({ codePaths: allAffected, scopeAuth: allAffected.some(f => /auth|login|session|token|oauth|jwt|cred/i.test(f)) });
  const touchedGateOrRisk = allAffected.some(f => isGatePath(f)) || riskHits.size > 0;
  return {
    base_moved: baseMoved, predecessor_is_ancestor: predIsAncestor, changed_files: changedFiles,
    affected_dependencies: affectedDeps, affected_tests: [...testSet].sort(), delta_lines: deltaLines,
    touched_gate_or_risk: touchedGateOrRisk, ...(scanIncomplete ? { scan_incomplete: true } : {}),
  };
}

function failClosedWithHolds(
  rev: GitRevSnapshot, status: 'none' | 'ambiguous_fail_closed', reason: string,
  opts: { taskId?: string | null; mergeBase?: string | null; diffSha?: string | null; holds?: TaskContinuityEvaluation['active_holds']; carried?: CarriedPredecessorHistory | null } = {},
): TaskContinuityEvaluation {
  const holds = opts.holds ?? { ship_hold: null, stop_owner_hold: null, blocking_dispatch: false, blocking_ship: false };
  return {
    status, reason, task_id: opts.taskId ?? null, predecessor_branch: opts.carried?.predecessor_branch ?? null,
    predecessor_head: null, predecessor_tree: null, predecessor_merge_base: null,
    current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: opts.mergeBase ?? null, current_diff_sha256: opts.diffSha ?? null,
    exact_head_matches: false, exact_content_matches: false, carried_history: opts.carried ?? null, delta: null,
    active_holds: holds,
    exact_head_approval: { present: false, valid: false, approved_head: null, approved_tree: null, approval_id: null, requires_refresh: false, reason: 'no verified continuity binding' },
    mandatory_fresh_checks: { required: true, test_receipts_fresh: false, missing_or_stale_receipts: [], required_checks: ['full_review', 'tests'] },
    decision: { review_action: holds.blocking_dispatch ? 'blocked_by_hold' : 'full_review_required', gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: false },
  };
}

function recoverRestrictiveGovernance(env: Env, rev: GitRevSnapshot, bindingFile: string): { holds: TaskContinuityEvaluation['active_holds'] } {
  const paths = continuityPaths(env, rev.slug);
  const bindRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bindingFile);
  if (!bindRes.ok || !isValidTaskId(bindRes.data.task_id)) {
    return { holds: { ship_hold: null, stop_owner_hold: null, blocking_dispatch: false, blocking_ship: true } };
  }
  const taskRes = readSafeJson<TaskContinuityRecord>(paths.stateRoot, paths.taskFile(bindRes.data.task_id));
  if (!taskRes.ok) return { holds: { ship_hold: null, stop_owner_hold: null, blocking_dispatch: false, blocking_ship: true } };
  const gov = verifyGovernanceRecords(taskRes.data, env);
  if (!gov.ok) return { holds: { ship_hold: null, stop_owner_hold: null, blocking_dispatch: false, blocking_ship: true } };
  const hs = activeHoldState(gov.holds);
  return { holds: hs };
}

function verifyBindingAndSnapshot(cwd: string, env: Env, rev: GitRevSnapshot, claimedTask: string | undefined) {
  const paths = continuityPaths(env, rev.slug);
  const bindFile = paths.branchFile(rev.branch);
  const bindRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bindFile);
  if (!bindRes.ok) return { ok: false as const, reason: `branch_binding_unreadable: ${bindRes.reason}`, taskId: claimedTask ?? null, tamperCorrupt: true };
  const b = bindRes.data;
  if (!isAuthoritativeForChannel(b, env)) return { ok: false as const, reason: 'lab_binding_non_authoritative', taskId: b.task_id ?? null, tamperCorrupt: false };
  if (b.v !== 1 || b.slug !== rev.slug || b.branch !== rev.branch || !isValidTaskId(b.task_id)) return { ok: false as const, reason: 'branch_binding_metadata_mismatch', taskId: b.task_id ?? null, tamperCorrupt: true };
  const { binding_sha256, ...bindRest } = b;
  if (!SHA64_RE.test(binding_sha256) || hashBindingPayload(bindRest) !== binding_sha256) return { ok: false as const, reason: 'branch_binding_digest_mismatch', taskId: b.task_id, tamperCorrupt: true };
  if (claimedTask && claimedTask !== b.task_id) return { ok: false as const, reason: `claimed_task_mismatch: expected ${b.task_id}, got ${claimedTask}`, taskId: claimedTask, tamperCorrupt: false };
  if (fs.existsSync(paths.tasksDir)) {
    try {
      for (const ent of fs.readdirSync(paths.tasksDir, { withFileTypes: true })) {
        if (!ent.name.endsWith('.json')) continue;
        const r = readSafeJson<TaskContinuityRecord>(paths.stateRoot, path.join(paths.tasksDir, ent.name));
        if (r.ok && r.data.task_id !== b.task_id && isAuthoritativeForChannel(r.data, env) && (r.data.transitions ?? []).some(t => t.to_branch === rev.branch && isAuthoritativeForChannel(t, env))) {
          return { ok: false as const, reason: 'conflicting_task_bindings_for_branch', taskId: b.task_id, tamperCorrupt: false };
        }
      }
    } catch { return { ok: false as const, reason: 'tasks_dir_unreadable', taskId: b.task_id, tamperCorrupt: true }; }
  }
  const taskRes = readSafeJson<TaskContinuityRecord>(paths.stateRoot, paths.taskFile(b.task_id));
  if (!taskRes.ok) return { ok: false as const, reason: `task_record_unreadable: ${taskRes.reason}`, taskId: b.task_id, tamperCorrupt: true };
  const task = taskRes.data;
  if (!isAuthoritativeForChannel(task, env) || task.v !== 1 || task.task_id !== b.task_id || task.slug !== rev.slug) return { ok: false as const, reason: 'task_record_identity_or_channel_mismatch', taskId: b.task_id, tamperCorrupt: true };
  const tr = (task.transitions ?? []).find(t => t.transition_id === b.transition_id);
  if (!tr || !isAuthoritativeForChannel(tr, env)) return { ok: false as const, reason: 'missing_or_non_authoritative_transition', taskId: b.task_id, tamperCorrupt: true };
  const { lineage_digest: td, transition_id: tid, ...trRest } = tr;
  const expLin = hashTransitionPayload({ ...trRest, slug: rev.slug });
  if (expLin !== td || td !== b.lineage_digest || tid !== `tr-${expLin.slice(0, 16)}` || tr.to_branch !== rev.branch || tr.snapshot_id !== b.snapshot_id) return { ok: false as const, reason: 'lineage_digest_mismatch', taskId: b.task_id, tamperCorrupt: true };
  const snap = (task.snapshots ?? []).find(s => s.snapshot_id === b.snapshot_id);
  if (!snap || snap.snapshot_digest !== tr.snapshot_digest) return { ok: false as const, reason: 'missing_or_mismatched_predecessor_snapshot', taskId: b.task_id, tamperCorrupt: true };
  const hasPrevHop = (task.transitions ?? []).some(t => t.to_branch === snap.branch && isAuthoritativeForChannel(t, env));
  const sc = verifySnapshotIntegrity(cwd, env, paths.stateRoot, rev.slug, snap, { allowEmptyViaPredecessorHop: hasPrevHop });
  if (!sc.ok) return { ok: false as const, reason: sc.reason, taskId: b.task_id, tamperCorrupt: false };
  const gov = verifyGovernanceRecords(task, env);
  if (!gov.ok) return { ok: false as const, reason: gov.reason, taskId: b.task_id, tamperCorrupt: true };
  return { ok: true as const, task, snap, gov };
}

export function evaluateTaskContinuity(
  cwd: string, env: Env = process.env,
  opts: { base?: string; branch?: string; claimedTaskId?: string; rev?: GitRevSnapshot; skipDepScan?: boolean; localCleanAtHead?: boolean } = {},
): TaskContinuityEvaluation | null {
  const rev = opts.rev ?? readGitRev(cwd, env, opts.branch);
  if (!rev) return null;
  const claimedTask = opts.claimedTaskId?.trim() || (env.GSTACK_REVIEW_TASK_ID || '').trim() || undefined;
  const paths = continuityPaths(env, rev.slug);
  const bindFile = paths.branchFile(rev.branch);
  if (!fs.existsSync(bindFile)) {
    return claimedTask
      ? failClosedWithHolds(rev, 'ambiguous_fail_closed', `unbound_branch_for_claimed_task (${claimedTask}): task name alone never transfers review continuity or approval`, { taskId: claimedTask })
      : failClosedWithHolds(rev, 'none', 'no cross-branch task continuity binding for this branch');
  }
  const baseRef = resolveBaseBranch(cwd, opts.base);
  const currentMergeBase = resolveMergeBase(cwd, baseRef, rev.head);
  const currentDiffSha = currentMergeBase ? computeCanonicalDiffSha256(cwd, currentMergeBase, rev.head, rev.tree) : null;
  const v = verifyBindingAndSnapshot(cwd, env, rev, claimedTask);
  if (!v.ok) {
    const rec = recoverRestrictiveGovernance(env, rev, bindFile);
    if (v.tamperCorrupt) rec.holds.blocking_ship = true;
    return failClosedWithHolds(rev, 'ambiguous_fail_closed', v.reason, { taskId: v.taskId, mergeBase: currentMergeBase, diffSha: currentDiffSha, holds: rec.holds });
  }
  if (!currentMergeBase || !currentDiffSha) {
    const holds = activeHoldState(v.gov.holds);
    return failClosedWithHolds(rev, 'ambiguous_fail_closed', `unable_to_resolve_current_merge_base_or_diff (${baseRef})`, { taskId: v.task.task_id, mergeBase: currentMergeBase, diffSha: currentDiffSha, holds });
  }
  const { task, snap, gov } = v;
  const carried = readLivePredecessorEvidence(cwd, env, rev.slug, snap, baseRef, task, rev.branch);
  carried.test_receipts = gov.receipts;
  const holds = activeHoldState(gov.holds);
  const blockingDispatch = holds.blocking_dispatch || carried.permanent_stop_locked;
  const blockingShip = holds.blocking_ship || carried.permanent_stop_locked || carried.unresolved_blockers.length > 0 || carried.unlocated_blocking;
  const exactHeadMatches = !rev.dirty && rev.head === snap.head && rev.tree === snap.tree && currentMergeBase === snap.merge_base && currentDiffSha === snap.diff_sha256;
  const exactContentMatches = !rev.dirty && rev.tree === snap.tree && currentMergeBase === snap.merge_base && currentDiffSha === snap.diff_sha256;
  const latestReceiptByCmd = new Map<string, TaskTestReceipt>();
  for (const r of gov.receipts) latestReceiptByCmd.set(r.command, r);
  const latestReceipts = [...latestReceiptByCmd.values()];
  const freshPass = latestReceipts.filter(r => r.status === 'pass' && !rev.dirty && r.tree === rev.tree && r.merge_base === currentMergeBase && r.diff_sha256 === currentDiffSha);
  const staleReceipts = latestReceipts.filter(r => !(r.status === 'pass' && !rev.dirty && r.tree === rev.tree && r.merge_base === currentMergeBase && r.diff_sha256 === currentDiffSha)).map(r => r.id);
  const testReceiptsFresh = latestReceipts.length > 0 && freshPass.length > 0 && staleReceipts.length === 0;
  const latestAppr = gov.approvals.at(-1) ?? null;
  const apprMatchesExactHead = Boolean(latestAppr && !rev.dirty && latestAppr.approved_head === rev.head && latestAppr.approved_tree === rev.tree && exactHeadMatches);
  const apprValid = apprMatchesExactHead && !blockingShip && !blockingDispatch;
  const apprReason = !latestAppr ? 'no exact-head approval recorded' : rev.dirty ? 'working tree is dirty; exact-head approval requires clean tree' : latestAppr.approved_head !== rev.head ? `approval bound to ${latestAppr.approved_head.slice(0, 12)}, current HEAD is ${rev.head.slice(0, 12)}; approval does not transfer across changed commits` : latestAppr.approved_tree !== rev.tree ? 'approved tree differs from current tree' : blockingShip ? 'active hold, stop lock, or open blocker prevents shipping approval' : 'exact-head approval verified for unchanged HEAD+tree';
  const predReviewedExactSnap = !snap.dirty && carried.latest_reviewed_head === snap.head && carried.latest_reviewed_tree === snap.tree;
  const predClean = carried.rounds > 0 && carried.unresolved_blockers.length === 0 && !carried.unlocated_blocking && !carried.permanent_stop_locked && predReviewedExactSnap && (carried.ruled_dispositioned || carried.records.filter(r => !r.read_only && r.status !== 'in_progress').at(-1)?.status === 'clean');
  const activeHolds = { ship_hold: holds.ship_hold, stop_owner_hold: holds.stop_owner_hold, blocking_dispatch: blockingDispatch, blocking_ship: blockingShip };
  const exactApproval = { present: Boolean(latestAppr), valid: apprValid, approved_head: latestAppr?.approved_head ?? null, approved_tree: latestAppr?.approved_tree ?? null, approval_id: latestAppr?.approval_id ?? null, requires_refresh: Boolean(latestAppr && !apprValid), reason: apprReason };
  if (exactContentMatches) {
    const action: TaskContinuityEvaluation['decision']['review_action'] = blockingDispatch ? 'blocked_by_hold' : predClean ? 'reuse_verified_review' : 'full_review_required';
    return {
      status: 'verified_unchanged',
      reason: blockingDispatch ? (holds.stop_owner_hold ? 'stop_owner_hold active' : 'carried permanent stop lock active') : predClean ? `verified identical task ${task.task_id} (${snap.branch} -> ${rev.branch}): ${carried.rounds} verified round(s) retained on unchanged tree+diff` : `verified task ${task.task_id} unchanged on ${rev.branch} but predecessor has unreviewed head, open blockers, or unverified status`,
      task_id: task.task_id, predecessor_branch: snap.branch, predecessor_head: snap.head, predecessor_tree: snap.tree, predecessor_merge_base: snap.merge_base,
      current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: currentMergeBase, current_diff_sha256: currentDiffSha,
      exact_head_matches: exactHeadMatches, exact_content_matches: true, carried_history: carried, delta: null, active_holds: activeHolds, exact_head_approval: exactApproval,
      mandatory_fresh_checks: { required: !testReceiptsFresh || !exactHeadMatches, test_receipts_fresh: testReceiptsFresh, missing_or_stale_receipts: staleReceipts, required_checks: !testReceiptsFresh ? ['tests'] : [] },
      decision: { review_action: action, gratuitous_full_review_avoided: action === 'reuse_verified_review', approval_transferred: apprValid, ship_allowed: apprValid && predClean && testReceiptsFresh && !blockingShip },
    };
  }
  const delta = computeDeltaAndAffectedDependencies(cwd, snap, rev, currentMergeBase, opts.skipDepScan === true);
  const canScopeDelta = !rev.dirty && !blockingDispatch && predClean && !opts.localCleanAtHead && !delta.base_moved && delta.predecessor_is_ancestor && !delta.touched_gate_or_risk && !delta.scan_incomplete && delta.delta_lines <= 500;
  const action: TaskContinuityEvaluation['decision']['review_action'] = blockingDispatch ? 'blocked_by_hold' : canScopeDelta ? 'verify_delta' : 'full_review_required';
  const reqChecks = [action === 'verify_delta' ? 'delta_review' : 'full_review', ...(delta.affected_dependencies.length ? ['affected_dependency_review'] : []), 'tests', ...(exactApproval.present ? ['refresh_exact_head_approval'] : [])];
  return {
    status: 'verified_changed',
    reason: blockingDispatch ? (holds.stop_owner_hold ? 'stop_owner_hold active' : 'carried permanent stop lock active') : action === 'verify_delta' ? `verified task ${task.task_id} changed (${delta.changed_files.length} file(s), ${delta.affected_dependencies.length} affected dep(s)): retain ${carried.rounds} prior round(s), verify delta + deps, refresh tests/approval` : `verified task ${task.task_id} changed requiring full review (pred_clean=${predClean}, base_moved=${delta.base_moved}, gate_or_risk=${delta.touched_gate_or_risk}, scan_incomplete=${Boolean(delta.scan_incomplete)}, delta_lines=${delta.delta_lines})`,
    task_id: task.task_id, predecessor_branch: snap.branch, predecessor_head: snap.head, predecessor_tree: snap.tree, predecessor_merge_base: snap.merge_base,
    current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: currentMergeBase, current_diff_sha256: currentDiffSha,
    exact_head_matches: false, exact_content_matches: false, carried_history: carried, delta, active_holds: activeHolds, exact_head_approval: exactApproval,
    mandatory_fresh_checks: { required: true, test_receipts_fresh: testReceiptsFresh, missing_or_stale_receipts: staleReceipts, required_checks: reqChecks },
    decision: { review_action: action, gratuitous_full_review_avoided: action === 'verify_delta', approval_transferred: false, ship_allowed: false },
  };
}

export function formatTaskContinuityLine(ev: TaskContinuityEvaluation): string {
  const parts = [`status=${ev.status}`, `action=${ev.decision.review_action}`, ...(ev.task_id ? [`task=${ev.task_id}`] : []), ...(ev.predecessor_branch ? [`from=${ev.predecessor_branch}`] : []), ...(ev.carried_history ? [`carried_rounds=${ev.carried_history.rounds}`] : []), ...(ev.delta ? [`delta_files=${ev.delta.changed_files.length}`, `affected_deps=${ev.delta.affected_dependencies.length}`] : []), `approval_valid=${ev.exact_head_approval.valid}`, `blocking_ship=${ev.active_holds.blocking_ship}`];
  return `TASK_CONTINUITY: ${parts.join(' ')} (${ev.reason})`;
}
