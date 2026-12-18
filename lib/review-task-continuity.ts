/**
 * review-task-continuity — thin cryptographically verified cross-branch
 * review continuity, multi-hop lineage evidence reading, delta/dependency
 * scoping, and fail-closed evaluation.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyReviewLogRowStatus, isZeroReaderCancelledLedger, makeLazyOutsideDiff, readManifestMeta, readShipReviewRows, rowHasAnonymousOpenBlocker, rowOpenBlockers, withLedgerFileLock } from './branch-review-starts';
import { gateKey, readGateDispositions, type GateDisposition } from './gate-dispositions';
import { isAuthoritativeForChannel, isLabSession, stampToolProvenance } from './lab-provenance';
import { resolveAuthoritativeRowFindings } from './review-convergence-approvals';
import { validatePersistedConvergenceState } from './review-convergence-log';
import { isStopPermanentWithLedger } from './review-convergence-voices';
import { isGatePath } from './review-depth';
import { matchRisk } from './review-risk';
import { isHardPermanentStopLock } from './review-stop-policy';
import { readRuledNotes, shiftedFinding, type RuledNote } from './ruled-notes';
import { resolveBaseBranch } from './ship-policy';
import type { BranchReviewRound, BranchRoundLedger } from './branch-review-rounds';
import {
  activeHoldState, branchSourceRels, captureBranchReviewSnapshot, claimSlugForWrite, computeCanonicalDiffSha256,
  continuityPaths, findConflictingBranchOwner, gitIsAncestor, gitOut, gitRawOut, hasAncestorBranch, hashBindingPayload, hashTransitionPayload, isSafeUnderRoot,
  isValidTaskId, lstatOrMissing, mutateTask, parsePorcelainZ, parseUnifiedZeroLines, priorBranchCostFloor, readGitRev, readSafeJson, readTreeOrWorkFile, resolveBranchName, resolveRowHexCommit,
  resolveMergeBase, sha256, SHA40_RE, SHA64_RE, verifyGovernanceRecords, verifySnapshotIntegrity, writeSafeJsonAtomic,
  type BranchContinuityBinding, type CarriedLineageLogEntry, type CarriedPredecessorHistory, type Env,
  type GitRevSnapshot, type TaskBranchTransition, type TaskContinuityDelta,
  type TaskContinuityEvaluation, type TaskContinuityRecord, type TaskSnapshotPointer,
  type TaskTestReceipt,
} from './review-task-continuity-store';

export * from './review-task-continuity-store';

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|sh|bash|py)$/i;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const MAX_DEP_SCAN_FILES = 4000;
const MAX_DEP_FILE_BYTES = 256 * 1024;
const MAX_VOICE_LOG_BYTES = 8 * 1024 * 1024;
const NATIVE_VOICE_SKILLS = new Set(['adversarial-review', 'edge-case-audit']);
const OUTSIDE_VOICE_SKILLS = new Set(['codex-review', 'outside-voice']);
const ALL_VOICE_SKILLS = new Set([...NATIVE_VOICE_SKILLS, ...OUTSIDE_VOICE_SKILLS]);
const NATIVE_SOURCES = new Set(['in-host', 'claude', 'none']);

function isSafeScopedPromotion(cwd: string, fromHead: string, toHead: string): boolean {
  if (!SHA40_RE.test(fromHead) || !SHA40_RE.test(toHead) || !gitIsAncestor(cwd, fromHead, toHead)) return false;
  const ns = gitOut(cwd, ['diff', '--numstat', '--no-renames', fromHead, toHead]);
  const ud = gitOut(cwd, ['diff', '--unified=0', '--no-ext-diff', '--no-renames', fromHead, toHead]);
  if (ns === null || ud === null) return false;
  let lines = 0; const files: string[] = [];
  for (const l of ns.split('\n')) { if (!l.trim()) continue; const [a, d, f] = l.split('\t'); if (a === '-' || d === '-' || !f) return false; lines += Number(a) + Number(d); files.push(f); }
  if (lines > 500 || files.some(f => isGatePath(f))) return false;
  const { added, removed } = parseUnifiedZeroLines(ud);
  return matchRisk({ codePaths: files, added, removed, executables: files.filter(f => f.startsWith('bin/')), scopeAuth: files.some(f => /auth|login|session|token|oauth|jwt|cred/i.test(f)) }).size === 0;
}

function isFindingClosedByApprovals(cwd: string, head: string, blocker: string, ruled: readonly RuledNote[], gated: readonly GateDisposition[]): boolean {
  const b = blocker.trim();
  if (!b || b === '?::') return false;
  const matchHead = (h: string, f: string) => h === head || (gitIsAncestor(cwd, h, head) && shiftedFinding(cwd, f, h, head) === b);
  for (const n of ruled) if (n.finding === b && matchHead(n.head, n.finding)) return true;
  for (const g of gated) if ((g.finding === b || gateKey(g.finding, g.gate_id) === b) && matchHead(g.head, g.finding)) return true;
  return false;
}

interface PersistedConvSummary {
  ownRevUsd: number; ownImplUsd: number; predCostUsd: number; ownWallSec: number; predWallSec: number;
  carriedRevUsd: number; carriedImplUsd: number; carriedWallSec: number;
  corrupt: boolean; rollback: boolean; pilotDisabled: boolean; capMode: 'convergence' | 'fixed2' | null;
  maxRounds: number | null; maxCostUsd: number | null; maxHours: number | null; priorStopLocked: boolean;
}

function readPersistedConvergence(stateRoot: string, convAbs: string): PersistedConvSummary {
  const out: PersistedConvSummary = {
    ownRevUsd: 0, ownImplUsd: 0, predCostUsd: 0, ownWallSec: 0, predWallSec: 0,
    carriedRevUsd: 0, carriedImplUsd: 0, carriedWallSec: 0,
    corrupt: false, rollback: false, pilotDisabled: false, capMode: null, maxRounds: null, maxCostUsd: null, maxHours: null, priorStopLocked: false,
  };
  const res = readSafeJson<Record<string, unknown>>(stateRoot, convAbs);
  if (!res.ok) {
    if (res.reason !== 'missing') { out.corrupt = true; out.rollback = true; out.priorStopLocked = true; }
    return out;
  }
  const d = res.data;
  const val = validatePersistedConvergenceState(d, Date.now());
  if (!val.ok) { out.corrupt = true; out.rollback = true; out.priorStopLocked = true; return out; }
  const vd = val.data;
  out.rollback = vd.rollbackActive; out.pilotDisabled = !vd.pilotEnabled; out.capMode = vd.capMode;
  out.maxRounds = vd.maxRounds; out.maxCostUsd = vd.maxCost; out.maxHours = vd.maxHours; out.priorStopLocked = vd.priorStopLocked;
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
  out.ownImplUsd = Math.max(vd.curImpl, vd.roundsImplUsd);
  const baseRev = Math.max(vd.curRev, vd.roundsRevUsd);
  const cumTotal = num(d.cumulative_cost_usd);
  out.ownRevUsd = cumTotal > baseRev + out.ownImplUsd ? Math.max(baseRev, cumTotal - out.ownImplUsd) : baseRev;
  out.predCostUsd = vd.predCost;
  out.ownWallSec = Math.max(vd.curWall, num(d.wall_time_seconds));
  out.predWallSec = vd.predWall;
  out.carriedRevUsd = vd.carriedRev; out.carriedImplUsd = vd.carriedImpl; out.carriedWallSec = vd.carriedWall;
  return out;
}

interface LineageHop { branch: string; head: string; tree: string; costHints?: TaskSnapshotPointer['cost_hints'] }
interface TransitionEdge { from_head: string; to_head: string; from_tree: string; to_tree: string }

function collectLineageHops(task: TaskContinuityRecord | null, env: Env, leafSnap: TaskSnapshotPointer, excludeBranch?: string): { hops: LineageHop[]; edges: TransitionEdge[] } {
  const hops: LineageHop[] = [], edges: TransitionEdge[] = [];
  const visited = new Set<string>(excludeBranch ? [excludeBranch] : []);
  let curSnap: TaskSnapshotPointer | null = leafSnap;
  const trList = Array.isArray(task?.transitions) ? task!.transitions : [];
  const snList = Array.isArray(task?.snapshots) ? task!.snapshots : [];
  while (curSnap && typeof curSnap.branch === 'string' && curSnap.branch.trim() && !visited.has(curSnap.branch)) {
    visited.add(curSnap.branch);
    hops.push({ branch: curSnap.branch, head: curSnap.head, tree: curSnap.tree, costHints: curSnap.cost_hints });
    if (!task) break;
    const prevTr = [...trList].reverse().find(t => t && typeof t === 'object' && !Array.isArray(t) && t.to_branch === curSnap!.branch && isAuthoritativeForChannel(t, env));
    if (!prevTr) break;
    if (SHA40_RE.test(prevTr.from_head) && SHA40_RE.test(prevTr.to_head_at_bind) && SHA40_RE.test(prevTr.from_tree) && SHA40_RE.test(prevTr.to_tree_at_bind)) {
      edges.push({ from_head: prevTr.from_head.toLowerCase(), to_head: prevTr.to_head_at_bind.toLowerCase(), from_tree: prevTr.from_tree.toLowerCase(), to_tree: prevTr.to_tree_at_bind.toLowerCase() });
    }
    curSnap = snList.find(s => s && typeof s === 'object' && !Array.isArray(s) && s.snapshot_id === prevTr.snapshot_id && s.snapshot_digest === prevTr.snapshot_digest && isAuthoritativeForChannel(s, env)) ?? null;
  }
  return { hops: hops.reverse(), edges: edges.reverse() };
}

function scanBranchVoiceAndTargeted(cwd: string, env: Env, stateRoot: string, reviewLogAbs: string, branch: string, targetHead: string) {
  let nativeVoice = false, outsideVoice = false;
  const targeted = new Set<string>();
  if (!isSafeUnderRoot(stateRoot, reviewLogAbs)) return { nativeVoice, outsideVoice, targeted };
  const ls = lstatOrMissing(reviewLogAbs);
  if (!ls.exists || ls.stat.isSymbolicLink() || !ls.stat.isFile() || ls.stat.size > MAX_VOICE_LOG_BYTES) return { nativeVoice, outsideVoice, targeted };
  const expectedBid = sha256(branch);
  let rawText = '';
  try { rawText = fs.readFileSync(reviewLogAbs, 'utf8'); } catch { return { nativeVoice, outsideVoice, targeted }; }
  for (const rawLine of rawText.split('\n')) {
    if (!rawLine.trim()) continue;
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(rawLine) as Record<string, unknown>; } catch { continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (!isAuthoritativeForChannel(parsed, env) || parsed.completed !== true || parsed.via !== 'ship') continue;
      const rb = parsed.review_binding && typeof parsed.review_binding === 'object' ? parsed.review_binding as Record<string, unknown> : undefined;
      if (typeof rb?.branch_id === 'string' && rb.branch_id.toLowerCase() !== expectedBid) continue;
      const rh = resolveRowHexCommit(cwd, parsed);
      if (!rh || rh !== targetHead) continue;
      const st = typeof parsed.status === 'string' ? parsed.status.trim().toLowerCase() : '';
      const verified = rb?.state === 'verified';
      const sk = typeof parsed.skill === 'string' ? parsed.skill.trim() : '';
      const vSource = typeof parsed.source === 'string' ? parsed.source.trim().toLowerCase() : '';
      const vOutProv = typeof parsed.outside_provider === 'string' ? parsed.outside_provider.trim().toLowerCase() : '';
      const vOutSt = typeof parsed.outside_status === 'string' ? parsed.outside_status.trim().toLowerCase() : '';
      const scopeVal = typeof parsed.scope === 'string' ? parsed.scope : typeof parsed.review_scope === 'string' ? parsed.review_scope : '';
      if (verified && st === 'clean') {
        if (NATIVE_VOICE_SKILLS.has(sk)) {
          nativeVoice = true;
        } else if (OUTSIDE_VOICE_SKILLS.has(sk)) {
          const nonNative = !NATIVE_SOURCES.has(vSource) && (Boolean(vSource) || Boolean(vOutProv) || parsed.outside_voice === true);
          if (nonNative && vOutSt === 'completed') outsideVoice = true;
        }
        if (scopeVal !== 'scoped' && scopeVal !== 'fix-range' && Array.isArray(parsed.targeted_classes)) {
          for (const c of parsed.targeted_classes) if (typeof c === 'string' && c.trim()) targeted.add(c.trim());
        }
      }
  }
  return { nativeVoice, outsideVoice, targeted };
}

function readSingleBranchEvidence(
  cwd: string, env: Env, stateRoot: string, projectDir: string, branch: string, baseRef: string, targetHead: string,
) {
  const rels = branchSourceRels(branch), expectedBid = sha256(branch);
  const reviewLogAbs = path.join(projectDir, rels.review_log_rel);
  const ledgerAbs = path.join(projectDir, rels.ledger_rel);
  const convAbs = path.join(projectDir, rels.convergence_rel);
  const ledgerRes = readSafeJson<BranchRoundLedger>(stateRoot, ledgerAbs);
  const ledgerCorrupt = !ledgerRes.ok && ledgerRes.reason !== 'missing';
  const ledger = ledgerRes.ok ? ledgerRes.data : null;
  const authStops = (ledger?.stops ?? []).filter(s => isAuthoritativeForChannel(s, env));
  const authLedgerRounds = (ledger?.rounds ?? []).filter(r => isAuthoritativeForChannel(r, env));
  const permanentStop = ledgerCorrupt || Boolean(ledger?.external_prior_stop_locked || authStops.some(s => isStopPermanentWithLedger(s, authStops, authLedgerRounds)));
  const hardStop = ledgerCorrupt || Boolean(ledger?.external_prior_hard_stop_locked || authStops.some(s => isHardPermanentStopLock(s)));
  const recordsList: BranchReviewRound[] = [];
  const pendingByIdx = new Map<number, BranchReviewRound>();
  for (const r of authLedgerRounds) {
    if (r.voices_only) continue;
    if (r.status === 'in_progress' && !r.completed_at && r.ledger && r.out && isZeroReaderCancelledLedger(r.ledger, readManifestMeta(path.join(r.out, 'pass-manifest.json')))) continue;
    const copy: BranchReviewRound = { ...r, blocking_open: [...(r.blocking_open ?? [])], evidence_paths: [...(r.evidence_paths ?? [])] };
    const pos = recordsList.push(copy) - 1;
    if (r.status === 'in_progress') pendingByIdx.set(pos, copy);
  }
  const matchedIdx = new Set<number>();
  const logRows = readShipReviewRows(reviewLogAbs, { stateRoot, cwd, base: baseRef, env });
  const vt = scanBranchVoiceAndTargeted(cwd, env, stateRoot, reviewLogAbs, branch, targetHead);
  let findingsClosed = 0, idx = 0;
  for (const row of logRows) {
    if (!isAuthoritativeForChannel(row, env)) continue;
    const rb = row.review_binding as Record<string, unknown> | undefined;
    if (typeof rb?.branch_id === 'string' && rb.branch_id.toLowerCase() !== expectedBid) continue;
    const skill = typeof row.skill === 'string' ? row.skill : '';
    const head = resolveRowHexCommit(cwd, row as Record<string, unknown>) || '0'.repeat(40);
    const tree = typeof row.tree === 'string' && SHA40_RE.test(row.tree) ? row.tree.toLowerCase() : (head !== '0'.repeat(40) ? gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() ?? '0'.repeat(40) : '0'.repeat(40));
    const rowRec = row as Record<string, unknown>;
    const hasFindingsFile = typeof rowRec.findings_file === 'string' && rowRec.findings_file.trim().length > 0;
    const hasFindingsSha = typeof rowRec.findings_sha256 === 'string' && rowRec.findings_sha256.trim().length > 0;
    const derived = (row.status_source === 'derived' || hasFindingsFile || hasFindingsSha || typeof rowRec.findings === 'number') ? resolveAuthoritativeRowFindings(rowRec, stateRoot, cwd) : null;
    const effectiveRow = derived?.ok ? { ...row, findings: derived.findings } : row;
    const derivedFailed = Boolean(derived && !derived.ok);
    const rawFindings = Array.isArray((effectiveRow as Record<string, unknown>).findings) ? ((effectiveRow as Record<string, unknown>).findings as Array<Record<string, unknown>>) : [];
    for (const f of rawFindings) {
      const fst = typeof f?.status === 'string' ? f.status.trim().toLowerCase() : '';
      const fact = typeof f?.action === 'string' ? f.action.trim().toLowerCase() : '';
      if (fst === 'closed' || fst === 'fixed' || fst === 'verified_closed' || fst === 'resolved' || fact === 'fixed' || fact === 'closed') findingsClosed++;
    }
    const outsideDiff = makeLazyOutsideDiff(cwd, baseRef, env);
    const rowBlockers = rowOpenBlockers(effectiveRow, outsideDiff);
    const anonBlocker = rowHasAnonymousOpenBlocker(effectiveRow, outsideDiff);
    const voiceOpen = Array.isArray((row as Record<string, unknown>)._voice_blocking_open) ? ((row as Record<string, unknown>)._voice_blocking_open as string[]) : [];
    const voiceUnloc = (row as Record<string, unknown>)._voice_unlocated_blocking === true;
    const openBlockers = [...new Set([...rowBlockers, ...voiceOpen].filter(b => b && b !== '?::'))];
    const classified = classifyReviewLogRowStatus(effectiveRow, openBlockers, outsideDiff);
    const rowRawStatus = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const allFindingsFixed = rawFindings.length > 0 && openBlockers.length === 0 && !anonBlocker && !voiceUnloc && !derivedFailed;
    const rowUnlocated = anonBlocker || voiceUnloc || derivedFailed || (classified === 'issues_found' && openBlockers.length === 0 && !allFindingsFixed);
    const finalStatus: BranchReviewRound['status'] = (openBlockers.length > 0 || rowUnlocated) ? 'issues_found' : (classified === 'clean' ? 'clean' : (rowRawStatus === 'stopped' ? 'stopped' : 'issues_found'));
    const scopeVal = typeof row.scope === 'string' ? row.scope : typeof row.review_scope === 'string' ? row.review_scope : '';
    const roundKind: 'full' | 'scoped' = (scopeVal === 'scoped' || scopeVal === 'fix-range' || rb?.state === 'fix-range' || (typeof rowRec.fix_base === 'string' && rowRec.fix_base.trim().length > 0)) ? 'scoped' : 'full';
    const bindingVerified = rb?.state === 'verified';
    const ruledCertifiable = finalStatus === 'issues_found' && !rowUnlocated && openBlockers.length > 0 && bindingVerified;
    if (ALL_VOICE_SKILLS.has(skill) && !openBlockers.length && !rowUnlocated) continue;
    const startWtree = typeof rb?.start_wtree === 'string' ? rb.start_wtree.toLowerCase() : null;
    const isChanged = rb?.state === 'changed' && Boolean(startWtree);
    const rowPass = typeof row.pass === 'number' && Number.isInteger(row.pass) && row.pass > 0 ? row.pass : undefined;
    const rowReadOnly = row.read_only === true;
    let matchPos = -1;
    for (const [pos, pRec] of pendingByIdx) {
      if (matchedIdx.has(pos)) continue;
      if (isChanged ? (pRec.tree.toLowerCase() === startWtree || pRec.wtree?.toLowerCase() === startWtree) : (pRec.head.toLowerCase() === head && pRec.tree.toLowerCase() === tree)) {
        matchPos = pos; break;
      }
    }
    if (matchPos < 0) {
      matchPos = recordsList.findLastIndex((r, pos) => !matchedIdx.has(pos) && Boolean(r.read_only) === rowReadOnly && r.head.toLowerCase() === head && r.tree.toLowerCase() === tree && (!rowPass || !r.pass_id || r.pass_id.endsWith(`p${rowPass}`)));
    }
    if (matchPos >= 0) {
      const existing = recordsList[matchPos]!;
      matchedIdx.add(matchPos);
      const unionOpen = [...new Set([...existing.blocking_open, ...openBlockers])];
      const unionUnloc = Boolean(existing.unlocated_blocking || rowUnlocated);
      existing.status = (unionOpen.length > 0 || unionUnloc || existing.status === 'issues_found') ? 'issues_found' : finalStatus;
      existing.blocking_open = unionOpen;
      if (unionUnloc) existing.unlocated_blocking = true;
      if (ruledCertifiable && !unionUnloc) existing.ruled_certifiable = true;
      else if (unionUnloc) delete existing.ruled_certifiable;
      if (roundKind === 'scoped') existing.round_kind = 'scoped';
      existing.completed_at = typeof row.timestamp === 'string' ? row.timestamp : existing.completed_at;
      if (!existing.evidence_paths.includes(reviewLogAbs)) existing.evidence_paths.push(reviewLogAbs);
      if (rowReadOnly) existing.read_only = true;
      continue;
    }
    const sameRoundPos = recordsList.findLastIndex(r => Boolean(r.read_only) === rowReadOnly && r.head.toLowerCase() === head && r.tree.toLowerCase() === tree && ((rowPass !== undefined && r.pass_id === `p${rowPass}`) || (rowPass === undefined && r.source === 'review-log' && finalStatus === 'stopped')));
    if (sameRoundPos >= 0) {
      const existing = recordsList[sameRoundPos]!;
      const unionOpen = [...new Set([...existing.blocking_open, ...openBlockers])];
      const unionUnloc = Boolean(existing.unlocated_blocking || rowUnlocated);
      existing.status = (unionOpen.length > 0 || unionUnloc || existing.status === 'issues_found') ? 'issues_found' : finalStatus;
      existing.blocking_open = unionOpen;
      if (unionUnloc) existing.unlocated_blocking = true;
      if (!existing.evidence_paths.includes(reviewLogAbs)) existing.evidence_paths.push(reviewLogAbs);
      continue;
    }
    recordsList.push({
      id: `log-${branch}-${++idx}`, round_kind: roundKind, head, tree,
      ...(rowPass !== undefined ? { pass_id: `p${rowPass}` } : {}),
      started_at: typeof rb?.started_at === 'string' ? rb.started_at : (typeof row.timestamp === 'string' ? row.timestamp : new Date(0).toISOString()),
      completed_at: typeof row.timestamp === 'string' ? row.timestamp : undefined,
      status: finalStatus, blocking_open: openBlockers, source: 'review-log', evidence_paths: [reviewLogAbs],
      ...(rowUnlocated ? { unlocated_blocking: true as const } : {}),
      ...(ruledCertifiable ? { ruled_certifiable: true as const } : {}),
      ...(rowReadOnly ? { read_only: true as const } : {}),
    });
  }
  const records = recordsList.sort((a, b) => (Date.parse(a.started_at) || 0) - (Date.parse(b.started_at) || 0));
  const conv = readPersistedConvergence(stateRoot, convAbs);
  return {
    records, findingsClosed, ledgerCorrupt, permanentStop: permanentStop || conv.priorStopLocked, hardStop: hardStop || conv.priorStopLocked,
    extPriorRounds: typeof ledger?.external_prior_rounds === 'number' && ledger.external_prior_rounds > 0 ? ledger.external_prior_rounds : 0,
    extPriorFull: typeof ledger?.external_prior_full === 'number' && ledger.external_prior_full > 0 ? ledger.external_prior_full : 0,
    nativeVoice: vt.nativeVoice, outsideVoice: vt.outsideVoice, targetedClasses: vt.targeted,
    conv, reviewLogAbs, ledgerAbs, convAbs,
  };
}

export function readLivePredecessorEvidence(
  cwd: string, env: Env, slug: string, leafSnap: TaskSnapshotPointer, baseRef: string, task: TaskContinuityRecord | null, currentBranch?: string, currentHead?: string, currentTree?: string,
): CarriedPredecessorHistory {
  const paths = continuityPaths(env, slug);
  const { hops, edges } = collectLineageHops(task, env, leafSnap, currentBranch);
  const allRecords: BranchReviewRound[] = [];
  const lineageLogs: CarriedLineageLogEntry[] = [];
  let permanentStop = false, hardStop = false, nativeVoice = false, outsideVoice = false, ledgerCorruptAny = false, findingsClosed = 0;
  let extPriorRounds = 0, extPriorFull = 0;
  let persistedRollback = false, persistedPilotDisabled = false, persistedMaxRounds: number | null = null;
  let persistedMaxCost: number | null = null, persistedMaxHours: number | null = null, persistedCapMode: 'convergence' | 'fixed2' | null = null;
  let ownRevSum = 0, ownImplSum = 0, maxPredCost = 0, ownWallSum = 0, maxPredWall = 0;
  const targetedSet = new Set<string>();
  const ruledNotes: RuledNote[] = [], gateDisps: GateDisposition[] = [];
  for (const hop of hops) {
    const b = readSingleBranchEvidence(cwd, env, paths.stateRoot, paths.projectDir, hop.branch, baseRef, hop.head);
    allRecords.push(...b.records);
    findingsClosed += b.findingsClosed;
    extPriorRounds = Math.max(extPriorRounds, b.extPriorRounds);
    extPriorFull = Math.max(extPriorFull, b.extPriorFull);
    lineageLogs.push({ branch: hop.branch, review_log_path: b.reviewLogAbs, convergence_path: b.convAbs });
    if (b.permanentStop) permanentStop = true;
    if (b.hardStop) hardStop = true;
    if (b.ledgerCorrupt) ledgerCorruptAny = true;
    if (hop.tree === leafSnap.tree) {
      if (b.nativeVoice) nativeVoice = true;
      if (b.outsideVoice) outsideVoice = true;
      for (const c of b.targetedClasses) targetedSet.add(c);
    }
    if (b.conv.rollback) persistedRollback = true;
    if (b.conv.pilotDisabled) persistedPilotDisabled = true;
    if (b.conv.capMode === 'fixed2') persistedCapMode = 'fixed2';
    else if (b.conv.capMode && !persistedCapMode) persistedCapMode = b.conv.capMode;
    if (b.conv.maxRounds !== null) persistedMaxRounds = persistedMaxRounds === null ? b.conv.maxRounds : Math.min(persistedMaxRounds, b.conv.maxRounds);
    if (b.conv.maxCostUsd !== null) persistedMaxCost = persistedMaxCost === null ? b.conv.maxCostUsd : Math.min(persistedMaxCost, b.conv.maxCostUsd);
    if (b.conv.maxHours !== null) persistedMaxHours = persistedMaxHours === null ? b.conv.maxHours : Math.min(persistedMaxHours, b.conv.maxHours);
    const hopOwnRev = Math.max(0, b.conv.ownRevUsd - Math.min(b.conv.carriedRevUsd, ownRevSum));
    const hopOwnImpl = Math.max(0, b.conv.ownImplUsd - Math.min(b.conv.carriedImplUsd, ownImplSum));
    const hopOwnWall = Math.max(0, b.conv.ownWallSec - Math.min(b.conv.carriedWallSec, ownWallSum));
    ownRevSum = Math.max(b.conv.ownRevUsd, ownRevSum + Math.max(hopOwnRev, hop.costHints?.review_cost_usd ?? 0));
    ownImplSum = Math.max(b.conv.ownImplUsd, ownImplSum + Math.max(hopOwnImpl, hop.costHints?.implementation_cost_usd ?? 0));
    maxPredCost = Math.max(maxPredCost, b.conv.predCostUsd);
    ownWallSum = Math.max(b.conv.ownWallSec, ownWallSum + Math.max(hopOwnWall, hop.costHints?.elapsed_wall_seconds ?? 0));
    maxPredWall = Math.max(maxPredWall, b.conv.predWallSec);
    try { ruledNotes.push(...readRuledNotes(cwd, env, hop.branch)); } catch {}
    try { gateDisps.push(...readGateDispositions(cwd, env, hop.branch)); } catch {}
  }
  const reviewUsd = ownRevSum + maxPredCost, implUsd = ownImplSum, wallSec = ownWallSum + maxPredWall;
  if (currentBranch) {
    try { ruledNotes.push(...readRuledNotes(cwd, env, currentBranch)); } catch {}
    try { gateDisps.push(...readGateDispositions(cwd, env, currentBranch)); } catch {}
    const curRels = branchSourceRels(currentBranch);
    const curVt = scanBranchVoiceAndTargeted(cwd, env, paths.stateRoot, path.join(paths.projectDir, curRels.review_log_rel), currentBranch, currentHead ?? leafSnap.head);
    if (curVt.nativeVoice) nativeVoice = true;
    if (curVt.outsideVoice) outsideVoice = true;
    for (const c of curVt.targeted) targetedSet.add(c);
  }
  const trEdges = [...edges];
  if (currentHead && currentTree && SHA40_RE.test(currentHead) && SHA40_RE.test(currentTree)) {
    const curTr = [...(Array.isArray(task?.transitions) ? task!.transitions : [])].reverse().find(t => t && typeof t === 'object' && t.to_branch === currentBranch && t.snapshot_id === leafSnap.snapshot_id && isAuthoritativeForChannel(t, env));
    if (curTr && SHA40_RE.test(curTr.to_head_at_bind) && SHA40_RE.test(curTr.to_tree_at_bind)) {
      trEdges.push({ from_head: leafSnap.head.toLowerCase(), to_head: curTr.to_head_at_bind.toLowerCase(), from_tree: leafSnap.tree.toLowerCase(), to_tree: curTr.to_tree_at_bind.toLowerCase() });
    }
    if (currentTree.toLowerCase() === leafSnap.tree.toLowerCase() && currentHead.toLowerCase() !== leafSnap.head.toLowerCase()) {
      trEdges.push({ from_head: leafSnap.head.toLowerCase(), to_head: currentHead.toLowerCase(), from_tree: leafSnap.tree.toLowerCase(), to_tree: currentTree.toLowerCase() });
    }
  }
  const substantive = allRecords.filter(r => !r.read_only && (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped'));
  const countedFix = allRecords.filter(r => !r.read_only);
  const openSet = new Set<string>();
  let unlocatedBlocking = ledgerCorruptAny;
  let hasPriorFullClean = false;
  let latestCertRec: BranchReviewRound | null = null;
  const checkCurHead = currentHead && gitIsAncestor(cwd, leafSnap.head, currentHead) ? currentHead : null;
  for (const r of substantive) {
    if (r.status === 'clean' && !r.unlocated_blocking && r.blocking_open.length === 0) {
      if (r.round_kind !== 'scoped') {
        openSet.clear(); unlocatedBlocking = ledgerCorruptAny; hasPriorFullClean = true; latestCertRec = r; continue;
      }
      if (hasPriorFullClean && openSet.size === 0 && !unlocatedBlocking && latestCertRec && (r.tree === latestCertRec.tree || isSafeScopedPromotion(cwd, latestCertRec.head, r.head))) { latestCertRec = r; continue; }
      continue;
    }
    if (r.round_kind !== 'scoped') latestCertRec = r;
    if (r.unlocated_blocking) unlocatedBlocking = true;
    for (const b of r.blocking_open) {
      if (b && b !== '?::' && !isFindingClosedByApprovals(cwd, leafSnap.head, b, ruledNotes, gateDisps) && !(checkCurHead && isFindingClosedByApprovals(cwd, checkCurHead, b, ruledNotes, gateDisps))) openSet.add(b);
    }
  }
  const latestFullSub = [...substantive].reverse().find(r => r.round_kind !== 'scoped');
  const latestRealOpen = (latestFullSub?.blocking_open ?? []).filter(b => b && b !== '?::');
  const ruledDispositioned = Boolean(
    latestFullSub && latestFullSub.status === 'issues_found' && latestFullSub.ruled_certifiable === true
    && !latestFullSub.unlocated_blocking && !unlocatedBlocking && latestRealOpen.length > 0 && openSet.size === 0,
  );
  const leafRels = branchSourceRels(leafSnap.branch);
  return {
    predecessor_branch: leafSnap.branch, rounds: countedFix.length, full: countedFix.filter(r => r.round_kind === 'full').length, scoped: countedFix.filter(r => r.round_kind === 'scoped').length,
    ...(extPriorRounds > 0 ? { external_prior_rounds: extPriorRounds } : {}), ...(extPriorFull > 0 ? { external_prior_full: extPriorFull } : {}),
    records: allRecords, findings_closed: findingsClosed, test_receipts: [], unresolved_blockers: [...openSet].sort(), unlocated_blocking: unlocatedBlocking,
    permanent_stop_locked: permanentStop, hard_stop_locked: hardStop, ruled_dispositioned: ruledDispositioned, voice_covered: nativeVoice && outsideVoice, native_voice_covered: nativeVoice, outside_voice_covered: outsideVoice,
    targeted_covered: targetedSet.size > 0, covered_targeted_classes: [...targetedSet].sort(), latest_reviewed_head: latestCertRec?.head ?? latestFullSub?.head ?? null, latest_reviewed_tree: latestCertRec?.tree ?? latestFullSub?.tree ?? null,
    persisted_convergence_rollback: persistedRollback, persisted_convergence_pilot_disabled: persistedPilotDisabled, persisted_convergence_cap_mode: persistedCapMode, persisted_convergence_max_rounds: persistedMaxRounds,
    persisted_convergence_max_cost_usd: persistedMaxCost, persisted_convergence_max_hours: persistedMaxHours,
    costs: { review_cost_usd: reviewUsd, implementation_cost_usd: implUsd, total_cost_usd: Number((reviewUsd + implUsd).toFixed(4)), elapsed_wall_seconds: wallSec },
    review_log_path: path.join(paths.projectDir, leafRels.review_log_rel), ledger_path: path.join(paths.projectDir, leafRels.ledger_rel), lineage_logs: lineageLogs, ...(trEdges.length ? { transition_edges: trEdges } : {}),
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
  const floor = priorBranchCostFloor(task, fromBranch, env);
  if ((costs.reviewCostUsd !== undefined && floor.review_cost_usd !== undefined && costs.reviewCostUsd < floor.review_cost_usd)
    || (costs.implCostUsd !== undefined && floor.implementation_cost_usd !== undefined && costs.implCostUsd < floor.implementation_cost_usd)
    || (costs.elapsedWallSeconds !== undefined && floor.elapsed_wall_seconds !== undefined && costs.elapsedWallSeconds < floor.elapsed_wall_seconds)) {
    return { ok: false, error: 'cannot lower recorded cost or elapsed hints on transition' };
  }
  const floorMissing = (s: TaskSnapshotPointer) => (floor.review_cost_usd !== undefined && (s.cost_hints?.review_cost_usd ?? -1) < floor.review_cost_usd)
    || (floor.implementation_cost_usd !== undefined && (s.cost_hints?.implementation_cost_usd ?? -1) < floor.implementation_cost_usd)
    || (floor.elapsed_wall_seconds !== undefined && (s.cost_hints?.elapsed_wall_seconds ?? -1) < floor.elapsed_wall_seconds);
  const existing = [...(task.snapshots ?? [])].reverse().find(s => s.branch === fromBranch && s.base_ref === baseRef && isAuthoritativeForChannel(s, env) && !floorMissing(s));
  if (existing && !hasExplicitCosts && verifySnapshotIntegrity(cwd, env, paths.stateRoot, slug, existing, { allowEmptyViaPredecessorHop: hasPrevHop }).ok && (!refHead || refHead === existing.head)) {
    return { ok: true, snapshot: existing };
  }
  const autoRes = readSafeJson<TaskSnapshotPointer>(paths.stateRoot, paths.branchSnapshotFile(fromBranch));
  if (autoRes.ok && !hasExplicitCosts && autoRes.data.branch === fromBranch && autoRes.data.base_ref === baseRef && !floorMissing(autoRes.data) && verifySnapshotIntegrity(cwd, env, paths.stateRoot, slug, autoRes.data, { allowEmptyViaPredecessorHop: hasPrevHop }).ok && (!refHead || refHead === autoRes.data.head)) {
    return { ok: true, snapshot: autoRes.data };
  }
  if (refHead) {
    const cap = captureBranchReviewSnapshot(cwd, env, {
      branch: fromBranch, base: baseRef, targetRef: `refs/heads/${fromBranch}`, allowEmptyArtifacts: hasPrevHop,
      ...(costs.reviewCostUsd !== undefined ? { reviewCostUsd: costs.reviewCostUsd } : floor.review_cost_usd !== undefined ? { reviewCostUsd: floor.review_cost_usd } : {}),
      ...(costs.implCostUsd !== undefined ? { implCostUsd: costs.implCostUsd } : floor.implementation_cost_usd !== undefined ? { implCostUsd: floor.implementation_cost_usd } : {}),
      ...(costs.elapsedWallSeconds !== undefined ? { elapsedWallSeconds: costs.elapsedWallSeconds } : floor.elapsed_wall_seconds !== undefined ? { elapsedWallSeconds: floor.elapsed_wall_seconds } : {}),
    });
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
  if (!isSafeUnderRoot(paths.stateRoot, bindingFile) || !isSafeUnderRoot(paths.stateRoot, paths.projectLockFile)) return { ok: false, error: `unsafe continuity binding path: ${bindingFile}` };
  try {
    return withLedgerFileLock(paths.projectLockFile, () => {
      const existingBinding = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bindingFile);
      if (existingBinding.ok) return { ok: false as const, error: `branch ${toBranch} is already bound to task ${existingBinding.data.task_id}; rebinding is prohibited` };
      if (existingBinding.reason !== 'missing') return { ok: false as const, error: `existing binding for ${toBranch} is unreadable or corrupt (${existingBinding.reason})` };
      const fromOwner = findConflictingBranchOwner(paths.stateRoot, paths, fromBranch, opts.taskId, env);
      if (fromOwner) return { ok: false as const, error: `predecessor branch ${fromBranch} is owned by another task (${fromOwner}); cross-task branch split is prohibited` };
      const toOwner = findConflictingBranchOwner(paths.stateRoot, paths, toBranch, opts.taskId, env);
      if (toOwner) return { ok: false as const, error: `target branch ${toBranch} is owned by another task (${toOwner}); rebinding is prohibited` };
      const mut = mutateTask(cwd, env, opts.taskId, (task) => {
        if (hasAncestorBranch(task, env, fromBranch, toBranch)) throw new Error(`cyclic branch lineage rejected (${fromBranch} -> ${toBranch})`);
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
      try { writeSafeJsonAtomic(paths.stateRoot, bindingFile, mut.value.binding); } catch (e) {
        mutateTask(cwd, env, opts.taskId, (t) => { t.transitions = t.transitions.filter(x => x.transition_id !== mut.value.transition.transition_id); });
        throw e;
      }
      return { ok: true as const, ...mut.value };
    });
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}



function computeDeltaAndAffectedDependencies(cwd: string, snap: TaskSnapshotPointer, rev: GitRevSnapshot, currentMergeBase: string, skipDepScan = false): TaskContinuityDelta {
  const baseMoved = currentMergeBase !== snap.merge_base, predIsAncestor = gitIsAncestor(cwd, snap.head, rev.head);
  const [diffFrom, diffTo] = predIsAncestor && !baseMoved ? [snap.head, rev.head] : [snap.tree, rev.tree];
  const changedSet = new Set<string>();
  const nameOnlyRaw = gitOut(cwd, ['diff', '--name-only', '--no-renames', diffFrom, diffTo]);
  for (const line of (nameOnlyRaw ?? '').split('\n')) if (line.trim()) changedSet.add(line.trim());
  if (rev.dirty) for (const p of parsePorcelainZ(gitRawOut(cwd, ['status', '--porcelain', '-z', '--untracked-files=normal']))) changedSet.add(p);
  const numstatRaw = gitOut(cwd, ['diff', '--numstat', '--no-renames', diffFrom, diffTo]);
  let scanIncomplete = nameOnlyRaw === null || numstatRaw === null, hasBinaryDelta = false, deltaLines = 0;
  for (const line of (numstatRaw ?? '').split('\n')) {
    if (!line.trim()) continue;
    const [a, d] = line.split('\t');
    if (a === '-' || d === '-') { hasBinaryDelta = true; continue; }
    if (Number.isFinite(Number(a))) deltaLines += Number(a);
    if (Number.isFinite(Number(d))) deltaLines += Number(d);
  }
  if (rev.dirty && deltaLines === 0) deltaLines = Math.max(1, changedSet.size);
  const changedFiles = [...changedSet].sort();
  const depSet = new Set<string>(), testSet = new Set<string>(changedFiles.filter(f => TEST_PATH_RE.test(f)));
  if (!skipDepScan) {
    const cwdHead = gitOut(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])?.toLowerCase();
    const useWorkTree = rev.dirty || (cwdHead === rev.head && gitOut(cwd, ['status', '--porcelain']) === '');
    const lsRaw = useWorkTree ? gitOut(cwd, ['ls-files']) : gitOut(cwd, ['ls-tree', '-r', '--name-only', rev.tree]);
    if (lsRaw === null) { scanIncomplete = true; } else {
      const trackedFiles = lsRaw.split('\n').map(s => s.trim()).filter(Boolean), trackedSet = new Set(trackedFiles);
      const reverseGraph = new Map<string, Set<string>>();
      const resolveImport = (importer: string, spec: string): string | null => {
        if (!spec.startsWith('.')) return null;
        const j = path.posix.normalize(path.posix.join(path.posix.dirname(importer), spec));
        const stem = j.replace(/\.(?:[cm]?js)$/i, '');
        for (const c of [j, `${j}.ts`, `${j}.tsx`, `${j}.js`, `${j}.jsx`, `${j}.mjs`, `${j}.cjs`, `${j}.mts`, `${j}/index.ts`, `${j}/index.tsx`, `${j}/index.js`, ...(stem !== j ? [`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`] : [])]) if (trackedSet.has(c)) return c;
        return null;
      };
      let scanned = 0;
      for (const rel of trackedFiles) {
        const isBinNoExt = rel.startsWith('bin/') && !path.posix.extname(rel);
        if (!CODE_EXT_RE.test(rel) && !isBinNoExt) continue;
        if (scanned >= MAX_DEP_SCAN_FILES) { scanIncomplete = true; break; }
        const readRes = readTreeOrWorkFile(cwd, rev, rel, useWorkTree, MAX_DEP_FILE_BYTES);
        if (!readRes.ok) { if (readRes.oversize || !isBinNoExt) scanIncomplete = true; continue; }
        if (isBinNoExt && !readRes.content.startsWith('#!')) continue;
        scanned++;
        for (const re of [/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g, /\b(?:require|import)\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g]) {
          for (const m of readRes.content.matchAll(re)) {
            const target = m[1] ? resolveImport(rel, m[1]) : null;
            if (!target) continue;
            (reverseGraph.get(target) ?? reverseGraph.set(target, new Set()).get(target)!).add(rel);
          }
        }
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
  const affectedDeps = [...depSet].sort(), allAffected = [...changedFiles, ...affectedDeps];
  const unifiedDiff = gitOut(cwd, ['diff', '--unified=0', '--no-ext-diff', '--no-renames', diffFrom, diffTo]);
  if (unifiedDiff === null) scanIncomplete = true;
  const { added, removed } = parseUnifiedZeroLines(unifiedDiff ?? '');
  const executables = allAffected.filter(f => f.startsWith('bin/'));
  const riskHits = matchRisk({ codePaths: allAffected, added, removed, executables, scopeAuth: allAffected.some(f => /auth|login|session|token|oauth|jwt|cred/i.test(f)) });
  const touchedGateOrRisk = hasBinaryDelta || allAffected.some(f => isGatePath(f)) || riskHits.size > 0;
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

function resolveReadableTaskFile(paths: ReturnType<typeof continuityPaths>, taskId: string, env: Env): string {
  const tf = paths.taskFile(taskId);
  if (isLabSession(env)) {
    const ls = lstatOrMissing(tf);
    if (!ls.exists && ls.enoent) return paths.stableTaskFile(taskId);
  }
  return tf;
}

function recoverDirectTaskHolds(paths: ReturnType<typeof continuityPaths>, env: Env, rev: GitRevSnapshot, claimedTask?: string): { holds: TaskContinuityEvaluation['active_holds']; taskId: string | null } {
  const failAll = { ship_hold: null, stop_owner_hold: null, blocking_dispatch: true, blocking_ship: true };
  const merged: TaskContinuityEvaluation['active_holds'] = { ship_hold: null, stop_owner_hold: null, blocking_dispatch: false, blocking_ship: false };
  const taskIds = new Set<string>();
  const owner = findConflictingBranchOwner(paths.stateRoot, paths, rev.branch, '', env);
  if (owner === 'tasks_dir_unreadable' || owner === 'tasks_dir_unsafe') return { holds: failAll, taskId: claimedTask ?? null };
  if (owner && isValidTaskId(owner)) taskIds.add(owner);
  if (claimedTask && isValidTaskId(claimedTask)) taskIds.add(claimedTask);
  let matchedTaskId: string | null = owner && isValidTaskId(owner) ? owner : (claimedTask ?? null);
  for (const tid of taskIds) {
    const tf = resolveReadableTaskFile(paths, tid, env);
    const r = readSafeJson<TaskContinuityRecord>(paths.stateRoot, tf);
    if (!r.ok) { if (r.reason !== 'missing') return { holds: failAll, taskId: tid }; continue; }
    if (!isAuthoritativeForChannel(r.data, env)) { if (!tf.endsWith('.lab.json')) return { holds: failAll, taskId: tid }; continue; }
    if (r.data.slug !== rev.slug || r.data.task_id !== tid) return { holds: failAll, taskId: tid };
    const gov = verifyGovernanceRecords(r.data, env);
    if (!gov.ok) return { holds: failAll, taskId: tid };
    const hs = activeHoldState(gov.holds);
    if (hs.ship_hold) merged.ship_hold = hs.ship_hold;
    if (hs.stop_owner_hold) merged.stop_owner_hold = hs.stop_owner_hold;
    if (hs.blocking_dispatch) { merged.blocking_dispatch = true; matchedTaskId = tid; }
    if (hs.blocking_ship) { merged.blocking_ship = true; matchedTaskId = tid; }
  }
  return { holds: merged, taskId: matchedTaskId };
}

function recoverRestrictiveGovernance(cwd: string, env: Env, rev: GitRevSnapshot, bindingFile: string, baseRef: string, localFullCleanAtHead?: boolean): { holds: TaskContinuityEvaluation['active_holds']; carried: CarriedPredecessorHistory | null } {
  const failAll = { ship_hold: null, stop_owner_hold: null, blocking_dispatch: true, blocking_ship: true };
  const paths = continuityPaths(env, rev.slug);
  const bindRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bindingFile);
  if (!bindRes.ok) return { holds: failAll, carried: null };
  const b = bindRes.data;
  if (!isAuthoritativeForChannel(b, env)) {
    return { holds: bindingFile.endsWith('.lab.json') ? { ship_hold: null, stop_owner_hold: null, blocking_dispatch: false, blocking_ship: false } : failAll, carried: null };
  }
  if (b.slug !== rev.slug || b.branch !== rev.branch || !isValidTaskId(b.task_id)) return { holds: failAll, carried: null };
  const tf = resolveReadableTaskFile(paths, b.task_id, env);
  const taskRes = readSafeJson<TaskContinuityRecord>(paths.stateRoot, tf);
  if (!taskRes.ok || !isAuthoritativeForChannel(taskRes.data, env) || taskRes.data.slug !== rev.slug || taskRes.data.task_id !== b.task_id) return { holds: failAll, carried: null };
  const task = taskRes.data;
  const gov = verifyGovernanceRecords(task, env);
  const hs = gov.ok ? activeHoldState(gov.holds) : { ...failAll };
  let carried: CarriedPredecessorHistory | null = null;
  const snaps = Array.isArray(task.snapshots) ? task.snapshots : [];
  const snap = snaps.find(s => s && typeof s === 'object' && !Array.isArray(s) && s.snapshot_id === b.snapshot_id && s.slug === rev.slug && typeof s.branch === 'string' && s.branch.trim().length > 0 && isAuthoritativeForChannel(s, env));
  if (!snap) { hs.blocking_dispatch = true; hs.blocking_ship = true; return { holds: hs, carried: null }; }
  try {
    carried = readLivePredecessorEvidence(cwd, env, rev.slug, snap, baseRef, task, rev.branch, rev.head, rev.tree);
    if (carried.permanent_stop_locked || carried.persisted_convergence_rollback) { hs.blocking_dispatch = true; hs.blocking_ship = true; }
    if (!localFullCleanAtHead && (carried.unresolved_blockers.length > 0 || carried.unlocated_blocking)) hs.blocking_ship = true;
  } catch { hs.blocking_dispatch = true; hs.blocking_ship = true; }
  return { holds: hs, carried };
}

function verifyAncestorChain(cwd: string, env: Env, paths: ReturnType<typeof continuityPaths>, slug: string, task: TaskContinuityRecord, leafSnap: TaskSnapshotPointer, currentBranch: string): { ok: true } | { ok: false; reason: string } {
  const visited = new Set<string>([currentBranch]);
  let curSnap: TaskSnapshotPointer = leafSnap;
  while (true) {
    if (visited.has(curSnap.branch)) return { ok: false, reason: 'cyclic_ancestor_lineage' };
    visited.add(curSnap.branch);
    const conflict = findConflictingBranchOwner(paths.stateRoot, paths, curSnap.branch, task.task_id, env);
    if (conflict) return { ok: false, reason: 'conflicting_ancestor_task_ownership' };
    const prevTr = [...(task.transitions ?? [])].reverse().find(t => t.to_branch === curSnap.branch && isAuthoritativeForChannel(t, env));
    const sc = verifySnapshotIntegrity(cwd, env, paths.stateRoot, slug, curSnap, { allowEmptyViaPredecessorHop: Boolean(prevTr) });
    if (!sc.ok) return sc;
    if (!prevTr) break;
    const { lineage_digest: td, transition_id: tid, ...trRest } = prevTr;
    const expLin = hashTransitionPayload({ ...trRest, slug });
    if (expLin !== td || tid !== `tr-${expLin.slice(0, 16)}` || prevTr.to_branch !== curSnap.branch || prevTr.from_branch === curSnap.branch) return { ok: false, reason: 'ancestor_lineage_digest_mismatch' };
    const nextSnap = (task.snapshots ?? []).find(s => s.snapshot_id === prevTr.snapshot_id && s.snapshot_digest === prevTr.snapshot_digest && s.branch === prevTr.from_branch && isAuthoritativeForChannel(s, env));
    if (!nextSnap) return { ok: false, reason: 'missing_ancestor_snapshot' };
    curSnap = nextSnap;
  }
  return { ok: true };
}

function verifyBindingAndSnapshot(cwd: string, env: Env, rev: GitRevSnapshot, bindFile: string, claimedTask: string | undefined) {
  const paths = continuityPaths(env, rev.slug);
  const bindRes = readSafeJson<BranchContinuityBinding>(paths.stateRoot, bindFile);
  if (!bindRes.ok) return { ok: false as const, reason: `branch_binding_unreadable: ${bindRes.reason}`, taskId: claimedTask ?? null, tamperCorrupt: true };
  const b = bindRes.data;
  if (!isAuthoritativeForChannel(b, env)) return { ok: false as const, reason: 'lab_binding_non_authoritative', taskId: b.task_id ?? null, tamperCorrupt: !bindFile.endsWith('.lab.json') };
  if (b.v !== 1 || b.slug !== rev.slug || b.branch !== rev.branch || !isValidTaskId(b.task_id)) return { ok: false as const, reason: 'branch_binding_metadata_mismatch', taskId: b.task_id ?? null, tamperCorrupt: true };
  const { binding_sha256, ...bindRest } = b;
  if (typeof binding_sha256 !== 'string' || !SHA64_RE.test(binding_sha256) || hashBindingPayload(bindRest) !== binding_sha256) return { ok: false as const, reason: 'branch_binding_digest_mismatch', taskId: b.task_id, tamperCorrupt: true };
  if (claimedTask && claimedTask !== b.task_id) return { ok: false as const, reason: `claimed_task_mismatch: expected ${b.task_id}, got ${claimedTask}`, taskId: claimedTask, tamperCorrupt: false };
  const conflict = findConflictingBranchOwner(paths.stateRoot, paths, rev.branch, b.task_id, env);
  if (conflict) return { ok: false as const, reason: conflict === 'tasks_dir_unreadable' || conflict === 'tasks_dir_unsafe' ? conflict : 'conflicting_task_bindings_for_branch', taskId: b.task_id, tamperCorrupt: true };
  const taskRes = readSafeJson<TaskContinuityRecord>(paths.stateRoot, resolveReadableTaskFile(paths, b.task_id, env));
  if (!taskRes.ok) return { ok: false as const, reason: `task_record_unreadable: ${taskRes.reason}`, taskId: b.task_id, tamperCorrupt: true };
  const task = taskRes.data;
  if (!isAuthoritativeForChannel(task, env) || task.v !== 1 || task.task_id !== b.task_id || task.slug !== rev.slug) return { ok: false as const, reason: 'task_record_identity_or_channel_mismatch', taskId: b.task_id, tamperCorrupt: true };
  const tr = (Array.isArray(task.transitions) ? task.transitions : []).find(t => t && typeof t === 'object' && t.transition_id === b.transition_id);
  if (!tr || !isAuthoritativeForChannel(tr, env)) return { ok: false as const, reason: 'missing_or_non_authoritative_transition', taskId: b.task_id, tamperCorrupt: true };
  const { lineage_digest: td, transition_id: tid, ...trRest } = tr;
  const expLin = hashTransitionPayload({ ...trRest, slug: rev.slug });
  if (expLin !== td || td !== b.lineage_digest || tid !== `tr-${expLin.slice(0, 16)}` || tr.to_branch !== rev.branch || tr.from_branch === rev.branch || tr.snapshot_id !== b.snapshot_id) return { ok: false as const, reason: 'lineage_digest_mismatch', taskId: b.task_id, tamperCorrupt: true };
  const snap = (Array.isArray(task.snapshots) ? task.snapshots : []).find(s => s && typeof s === 'object' && s.snapshot_id === b.snapshot_id);
  if (!snap || snap.snapshot_digest !== tr.snapshot_digest || snap.branch !== tr.from_branch) return { ok: false as const, reason: 'missing_or_mismatched_predecessor_snapshot', taskId: b.task_id, tamperCorrupt: true };
  const chainCheck = verifyAncestorChain(cwd, env, paths, rev.slug, task, snap, rev.branch);
  if (!chainCheck.ok) return { ok: false as const, reason: chainCheck.reason, taskId: b.task_id, tamperCorrupt: true };
  const gov = verifyGovernanceRecords(task, env);
  if (!gov.ok) return { ok: false as const, reason: gov.reason, taskId: b.task_id, tamperCorrupt: true };
  return { ok: true as const, task, snap, gov };
}

export function evaluateTaskContinuity(
  cwd: string, env: Env = process.env,
  opts: { base?: string; branch?: string; claimedTaskId?: string; rev?: GitRevSnapshot; skipDepScan?: boolean; localCleanAtHead?: boolean; localFullCleanAtHead?: boolean } = {},
): TaskContinuityEvaluation | null {
  const curBranch = resolveBranchName(cwd);
  const targetRef = !opts.rev && opts.branch?.trim() && opts.branch.trim() !== curBranch ? `refs/heads/${opts.branch.trim()}` : undefined;
  const rev = opts.rev ?? readGitRev(cwd, env, opts.branch, targetRef);
  if (!rev) return null;
  const claimedTask = opts.claimedTaskId?.trim() || (env.GSTACK_REVIEW_TASK_ID || '').trim() || undefined;
  const paths = continuityPaths(env, rev.slug);
  let bindFile = paths.branchFile(rev.branch);
  let bindLs = lstatOrMissing(bindFile);
  if (!bindLs.exists && bindLs.enoent && isLabSession(env)) {
    const stableBf = paths.stableBranchFile(rev.branch), stableLs = lstatOrMissing(stableBf);
    if (stableLs.exists || !stableLs.enoent) { bindFile = stableBf; bindLs = stableLs; }
  }
  if (!bindLs.exists && bindLs.enoent) {
    const direct = recoverDirectTaskHolds(paths, env, rev, claimedTask);
    if (claimedTask) {
      return failClosedWithHolds(rev, 'ambiguous_fail_closed', `unbound_branch_for_claimed_task (${claimedTask}): task name alone never transfers review continuity or approval`, { taskId: claimedTask, holds: direct.holds });
    }
    if (direct.holds.blocking_dispatch || direct.holds.blocking_ship) {
      return failClosedWithHolds(rev, 'ambiguous_fail_closed', direct.holds.stop_owner_hold ? 'stop_owner_hold active on task branch' : direct.holds.ship_hold ? 'ship_hold active on task branch' : 'corrupt_task_governance_on_branch', { taskId: direct.taskId, holds: direct.holds });
    }
    return failClosedWithHolds(rev, 'none', 'no cross-branch task continuity binding for this branch');
  }
  const baseRef = resolveBaseBranch(cwd, opts.base);
  const currentMergeBase = resolveMergeBase(cwd, baseRef, rev.head);
  const currentDiffSha = currentMergeBase ? computeCanonicalDiffSha256(cwd, currentMergeBase, rev.head, rev.tree) : null;
  const v = verifyBindingAndSnapshot(cwd, env, rev, bindFile, claimedTask);
  if (!v.ok) {
    const rec = recoverRestrictiveGovernance(cwd, env, rev, bindFile, baseRef, opts.localFullCleanAtHead);
    if (v.tamperCorrupt) rec.holds.blocking_ship = true;
    return failClosedWithHolds(rev, 'ambiguous_fail_closed', v.reason, { taskId: v.taskId, mergeBase: currentMergeBase, diffSha: currentDiffSha, holds: rec.holds, carried: rec.carried });
  }
  if (!currentMergeBase || !currentDiffSha) {
    const rec = recoverRestrictiveGovernance(cwd, env, rev, bindFile, baseRef, opts.localFullCleanAtHead);
    return failClosedWithHolds(rev, 'ambiguous_fail_closed', `unable_to_resolve_current_merge_base_or_diff (${baseRef})`, { taskId: v.task.task_id, mergeBase: currentMergeBase, diffSha: currentDiffSha, holds: rec.holds, carried: rec.carried });
  }
  const { task, snap, gov } = v;
  const carried = readLivePredecessorEvidence(cwd, env, rev.slug, snap, baseRef, task, rev.branch, rev.head, rev.tree);
  carried.test_receipts = gov.receipts;
  const holds = activeHoldState(gov.holds);
  const blockersClearedLocally = opts.localFullCleanAtHead === true;
  const blockingDispatch = holds.blocking_dispatch || carried.permanent_stop_locked;
  const blockingShip = holds.blocking_ship || carried.permanent_stop_locked || (!blockersClearedLocally && (carried.unresolved_blockers.length > 0 || carried.unlocated_blocking));
  const exactHeadMatches = !rev.dirty && rev.head === snap.head && rev.tree === snap.tree && currentMergeBase === snap.merge_base && currentDiffSha === snap.diff_sha256;
  const exactContentMatches = !rev.dirty && rev.tree === snap.tree && currentMergeBase === snap.merge_base && currentDiffSha === snap.diff_sha256;
  const latestReceiptByCmd = new Map<string, TaskTestReceipt>();
  for (const r of gov.receipts) latestReceiptByCmd.set(r.command, r);
  const latestReceipts = [...latestReceiptByCmd.values()];
  const freshPass = latestReceipts.filter(r => r.status === 'pass' && !rev.dirty && r.tree === rev.tree && r.merge_base === currentMergeBase && r.diff_sha256 === currentDiffSha);
  const staleReceipts = latestReceipts.filter(r => !(r.status === 'pass' && !rev.dirty && r.tree === rev.tree && r.merge_base === currentMergeBase && r.diff_sha256 === currentDiffSha)).map(r => r.id);
  const testReceiptsFresh = latestReceipts.length > 0 && freshPass.length > 0 && staleReceipts.length === 0;
  const latestAppr = gov.approvals.at(-1) ?? null;
  const apprMatchesExactHead = Boolean(latestAppr && !rev.dirty && latestAppr.approved_head === rev.head && latestAppr.approved_tree === rev.tree);
  const apprValid = apprMatchesExactHead && !blockingShip && !blockingDispatch;
  const apprReason = !latestAppr ? 'no exact-head approval recorded' : rev.dirty ? 'working tree is dirty; exact-head approval requires clean tree' : latestAppr.approved_head !== rev.head ? `approval bound to ${latestAppr.approved_head.slice(0, 12)}, current HEAD is ${rev.head.slice(0, 12)}; approval does not transfer across changed commits` : latestAppr.approved_tree !== rev.tree ? 'approved tree differs from current tree' : blockingShip ? 'active hold, stop lock, or open blocker prevents shipping approval' : 'exact-head approval verified for HEAD+tree';
  const predReviewedExactSnap = !snap.dirty && carried.latest_reviewed_head === snap.head && carried.latest_reviewed_tree === snap.tree;
  const latestCertRec = [...carried.records].reverse().find(r => !r.read_only && r.status !== 'in_progress' && r.head === carried.latest_reviewed_head && r.tree === carried.latest_reviewed_tree);
  const predClean = carried.rounds > 0 && carried.unresolved_blockers.length === 0 && !carried.unlocated_blocking && !carried.permanent_stop_locked && predReviewedExactSnap && (carried.ruled_dispositioned || latestCertRec?.status === 'clean');
  const activeHolds = { ship_hold: holds.ship_hold, stop_owner_hold: holds.stop_owner_hold, blocking_dispatch: blockingDispatch, blocking_ship: blockingShip };
  const exactApproval = { present: Boolean(latestAppr), valid: apprValid, approved_head: latestAppr?.approved_head ?? null, approved_tree: latestAppr?.approved_tree ?? null, approval_id: latestAppr?.approval_id ?? null, requires_refresh: Boolean(latestAppr && !apprValid), reason: apprReason };
  if (exactContentMatches) {
    const action: TaskContinuityEvaluation['decision']['review_action'] = blockingDispatch ? 'blocked_by_hold' : predClean ? 'reuse_verified_review' : 'full_review_required';
    return {
      status: 'verified_unchanged',
      reason: blockingDispatch ? (holds.stop_owner_hold && !carried.permanent_stop_locked ? 'stop_owner_hold active' : 'carried permanent stop lock active') : predClean ? `verified identical task ${task.task_id} (${snap.branch} -> ${rev.branch}): ${carried.rounds} verified round(s) retained on unchanged tree+diff` : `verified task ${task.task_id} unchanged on ${rev.branch} but predecessor has unreviewed head, open blockers, or unverified status`,
      task_id: task.task_id, predecessor_branch: snap.branch, predecessor_head: snap.head, predecessor_tree: snap.tree, predecessor_merge_base: snap.merge_base,
      current_branch: rev.branch, current_head: rev.head, current_tree: rev.tree, current_merge_base: currentMergeBase, current_diff_sha256: currentDiffSha,
      exact_head_matches: exactHeadMatches, exact_content_matches: true, carried_history: carried, delta: null, active_holds: activeHolds, exact_head_approval: exactApproval,
      mandatory_fresh_checks: { required: !testReceiptsFresh || !exactHeadMatches, test_receipts_fresh: testReceiptsFresh, missing_or_stale_receipts: staleReceipts, required_checks: !testReceiptsFresh ? ['tests'] : [] },
      decision: { review_action: action, gratuitous_full_review_avoided: action === 'reuse_verified_review', approval_transferred: apprValid && exactHeadMatches, ship_allowed: apprValid && predClean && testReceiptsFresh && !blockingShip },
    };
  }
  const delta = computeDeltaAndAffectedDependencies(cwd, snap, rev, currentMergeBase, opts.skipDepScan === true);
  const canScopeDelta = !rev.dirty && !blockingDispatch && predClean && !opts.localCleanAtHead && !delta.base_moved && delta.predecessor_is_ancestor && !delta.touched_gate_or_risk && !delta.scan_incomplete && delta.delta_lines <= 500;
  const action: TaskContinuityEvaluation['decision']['review_action'] = blockingDispatch ? 'blocked_by_hold' : canScopeDelta ? 'verify_delta' : 'full_review_required';
  const reqChecks = [action === 'verify_delta' ? 'delta_review' : 'full_review', ...(delta.affected_dependencies.length ? ['affected_dependency_review'] : []), 'tests', ...(exactApproval.present && !apprValid ? ['refresh_exact_head_approval'] : [])];
  return {
    status: 'verified_changed',
    reason: blockingDispatch ? (holds.stop_owner_hold && !carried.permanent_stop_locked ? 'stop_owner_hold active' : 'carried permanent stop lock active') : action === 'verify_delta' ? `verified task ${task.task_id} changed (${delta.changed_files.length} file(s), ${delta.affected_dependencies.length} affected dep(s)): retain ${carried.rounds} prior round(s), verify delta + deps, refresh tests/approval` : `verified task ${task.task_id} changed requiring full review (pred_clean=${predClean}, base_moved=${delta.base_moved}, gate_or_risk=${delta.touched_gate_or_risk}, scan_incomplete=${Boolean(delta.scan_incomplete)}, delta_lines=${delta.delta_lines})`,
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
