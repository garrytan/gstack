/**
 * autoplan-gate-crossfire — Adaptive Crossfire helpers shared by lib/autoplan-gate.ts:
 * phase consensus attachment, high-risk degraded-coverage gate items, N-seat cluster
 * grouping/deduplication, and What-Actually-Changed summary assembly.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ConsensusRecord } from './autoplan-reconcile';
import type { Phase } from './autoplan-prompts';
import {
  buildWhatChanged,
  evaluateCrossfireCoverage,
  reconcileCrossfire,
  stripPlanBoilerplate,
  seatsForCount,
  type CrossfireCluster,
  type CrossfireCoverage,
  type WhatChangedSummary,
} from './autoplan-crossfire';
import { contradictory, remedyKey } from './autoplan-reconcile';
import { modelFamily } from './outside-voice-runner';
import { roundCap } from './autoplan-budget';
import { journal, readDecisions, seatState, seatsOf, voiceRows, type RunState } from './autoplan-state';
import type { GateItem, GateOption } from './gate-list';
import type { FindingRow } from './headless-artifacts';

/** Build a disagree gate item across native, outside, and any clustered seat-2 finding, inspecting both clusters for verified evidence. */
export function buildDisagreeItem(args: {
  id?: string;
  nextD?: () => string;
  nextUc?: () => string;
  isNarrowed?: (row: FindingRow) => boolean;
  needsOwnerApproval?: (row: FindingRow) => boolean;
  heaviestChanges?: (rows: FindingRow[]) => string | undefined;
  phase: string;
  row: { native_id?: string | null; outside_id: string; resolution: string; severity: { native?: string | null; outside?: string | null } };
  n: FindingRow;
  o: FindingRow;
  clusterById: Map<string, CrossfireCluster>;
  challenged: Set<string>;
  byId?: Map<string, FindingRow>;
}): { item: GateItem; ids: string } {
  const { id, phase, row, n, o, clusterById, challenged, byId } = args;
  const isSettled = (m: FindingRow) => Boolean((m as { settled_by?: string }).settled_by || (byId?.get(m.id) as { settled_by?: string } | undefined)?.settled_by);
  const nCluster = clusterById.get(n.id), oCluster = clusterById.get(o.id);
  const shared = nCluster && oCluster && nCluster.cluster_id === oCluster.cluster_id ? nCluster : undefined;
  const cluster = shared ?? (nCluster?.resolution_basis === 'verified_evidence' ? nCluster : oCluster?.resolution_basis === 'verified_evidence' ? oCluster : nCluster ?? oCluster);
  const seat2 = [shared, nCluster, oCluster].flatMap(c => c?.members ?? []).find(m => m.id !== n.id && m.id !== o.id && m.voice === 'seat-2' && !challenged.has(m.id) && !isSettled(m) && !args.isNarrowed?.(byId?.get(m.id) ?? m));
  if (seat2) challenged.add(seat2.id);
  const seat2Row = seat2 ? (byId?.get(seat2.id) ?? seat2) : undefined;
  const SEV_RANK: Record<string, number> = { Critical: 0, High: 1, Medium: 2, Low: 3, Informational: 4 };
  const candidateIds = new Set([n.id, o.id, ...(seat2 ? [seat2.id] : [])]);
  const verifiedCandidates = [nCluster, oCluster].flatMap(c => c?.members ?? []).filter(m => candidateIds.has(m.id) && !isSettled(m) && m.evidence?.verified)
    .sort((a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9));
  const evWinner = (shared?.resolution_basis === 'verified_evidence' && candidateIds.has(shared.winner.id) ? shared.winner : undefined)
    ?? verifiedCandidates[0]
    ?? (nCluster?.resolution_basis === 'verified_evidence' && candidateIds.has(nCluster.winner.id) ? nCluster.winner : undefined)
    ?? (oCluster?.resolution_basis === 'verified_evidence' && candidateIds.has(oCluster.winner.id) ? oCluster.winner : undefined);
  const basis = evWinner ? `verified evidence (${evWinner.evidence?.ref ?? evWinner.file ?? evWinner.voice})` : undefined;
  const dissentNote = cluster?.strongest_dissent ? `; strongest dissent (${cluster.strongest_dissent.seat}): ${cluster.strongest_dissent.position}` : '';
  const ids = seat2 ? `${row.native_id}+${row.outside_id}+${seat2.id}` : `${row.native_id}+${row.outside_id}`;
  const seat2Detail = seat2 ? (seat2.evidence?.verified ? `, verified evidence: ${seat2.resolution ?? seat2.title}` : seat2.resolution ? `: ${seat2.resolution}` : '') : '';
  const ownerChRows = [n, o, seat2Row].filter((r): r is FindingRow => Boolean(r && args.needsOwnerApproval?.(r)));
  const ownerApproval = ownerChRows.length > 0;
  const sevChanges = (sev?: string | null, res?: string) => sev === 'Critical' || sev === 'High' || (sev === 'Medium' && Boolean(res));
  const isUserCh = (r?: FindingRow) => Boolean(r && ((r as { user_challenge?: boolean }).user_challenge || args.needsOwnerApproval?.(r)));
  const aChanges = isUserCh(n) || (evWinner ? sevChanges(row.severity.native ?? n.severity, n.resolution) : false);
  const bChanges = isUserCh(o) || ((evWinner || ownerApproval) ? sevChanges(row.severity.outside ?? o.severity, o.resolution) : true);
  const cChanges = seat2 ? (isUserCh(seat2Row) || sevChanges(seat2.severity, seat2.resolution)) : false;
  const options: GateOption[] = [
    { key: 'a', text: `native position (${row.severity.native})`, changes_plan: aChanges },
    { key: 'b', text: `${o.voice} position (${row.severity.outside})`, changes_plan: bChanges },
    ...(seat2 ? [{ key: 'c', text: `${seat2.voice} position (${seat2.severity}${seat2Detail})`, changes_plan: cChanges }] : []),
  ];
  if (!options.some(opt => opt.changes_plan === false)) {
    const keepKey = (['a', 'b', 'c', 'd'] as const)[options.length]!;
    options.push({ key: keepKey, text: 'keep the plan as reviewed (no plan change)', changes_plan: false });
  }
  const keepOpt = options.find(opt => opt.changes_plan === false);
  const recOpt = evWinner ? (seat2 && evWinner.id === seat2.id ? 'c' : evWinner.id === o.id ? 'b' : 'a') : (aChanges && keepOpt ? keepOpt.key : 'a');
  const reopenList = options.filter(opt => opt.changes_plan).map(opt => opt.key);
  const costText = reopenList.length ? `${reopenList.join('/')} reopens ${phase}${phase === 'eng' ? '' : ' and eng'}` : 'no phase reopens';
  const itemId = ownerApproval && args.nextUc ? args.nextUc() : args.nextD ? args.nextD() : (id ?? 'd0');
  const chg = ownerApproval ? args.heaviestChanges?.(ownerChRows) : undefined;
  return {
    ids,
    item: {
      id: itemId, title: `${n.title} [${row.native_id} vs ${row.outside_id}${seat2 ? ` vs ${seat2.id}` : ''}]`,
      kind: ownerApproval ? 'approval' : 'auto', recommended: recOpt, ...(basis ? { recommended_basis: basis } : {}), ...(chg ? { changes: chg } : {}), phase, item_class: 'disagree',
      why: `voices disagree: ${row.resolution}${dissentNote}`,
      cost: costText,
      options,
    },
  };
}

function uniqueClusters(rows: FindingRow[], clusterById: Map<string, CrossfireCluster>): CrossfireCluster[] {
  const seen = new Set<string>();
  const out: CrossfireCluster[] = [];
  for (const r of rows) {
    const cl = clusterById.get(r.id);
    if (cl && !seen.has(cl.cluster_id)) { seen.add(cl.cluster_id); out.push(cl); }
  }
  return out;
}

/** Resolve severity, primary finding, fix remedies, and evidence basis for a grouped finding across all merged member clusters. */
export function resolveFindingGroup(group: FindingRow[], cluster?: CrossfireCluster, allClusters?: CrossfireCluster[]): {
  primary: FindingRow;
  severity: 'Critical' | 'High' | null;
  fixes: string[];
  evBasis?: string;
  dissentNote: string;
} {
  const clusters = allClusters?.length ? allClusters : (cluster ? [cluster] : []);
  const dissentSrc = clusters.find(c => c.strongest_dissent)?.strongest_dissent;
  const dissentNote = dissentSrc ? `; strongest dissent (${dissentSrc.seat}): ${dissentSrc.position}` : '';
  const severity = group.some(g => g.severity === 'Critical') ? 'Critical' : group.some(g => g.severity === 'High') ? 'High' : null;
  const groupIds = new Set(group.map(g => g.id));
  const verMap = new Map<string, CrossfireCluster['members'][number]>();
  for (const c of clusters) for (const m of c.members) if (groupIds.has(m.id) && m.evidence?.verified && !verMap.has(m.id)) verMap.set(m.id, m);
  const verifiedMembers = [...verMap.values()].sort((a, b) => (CH_RANK[a.severity] ?? 9) - (CH_RANK[b.severity] ?? 9));
  const verWinner = verifiedMembers[0];
  if (verWinner) {
    const evBasis = `verified evidence (${verWinner.evidence?.ref ?? verWinner.file ?? verWinner.voice})`;
    if (verWinner.severity === 'Critical' || verWinner.severity === 'High') {
      const verFixes = [...new Set(verifiedMembers.filter(m => m.severity === 'Critical' || m.severity === 'High').map(m => m.resolution).filter((r): r is string => !!r))];
      return { primary: verWinner, severity: verWinner.severity, fixes: verFixes.length ? verFixes : (verWinner.resolution ? [verWinner.resolution] : []), evBasis, dissentNote };
    }
    const highMembers = group.filter(g => g.severity === 'Critical' || g.severity === 'High');
    const sameHighRemedy = highMembers.some(h => sameRemedy(verWinner.resolution, h.resolution));
    const refutesHigh = highMembers.length > 0 && !sameHighRemedy && (
      verWinner.severity === 'Informational'
      || highMembers.some(h => Boolean(verWinner.resolution && h.resolution && contradictory(verWinner.resolution, h.resolution)))
      || clusters.some(c => c.disposition === 'disagree' && c.members.some(m => m.id === verWinner.id) && highMembers.some(h => c.members.some(m => m.id === h.id) && (CH_RANK[verWinner.severity] ?? 2) - (CH_RANK[h.severity] ?? 2) >= 2))
      || isDefensiveText(verWinner.resolution, verWinner.title)
    );
    if (refutesHigh || !severity) return { primary: verWinner, severity: null, fixes: verWinner.resolution ? [verWinner.resolution] : [], evBasis, dissentNote };
    const fixes = [...new Set([verWinner.resolution, ...group.map(g => g.resolution)].filter((r): r is string => !!r))];
    return { primary: verWinner, severity, fixes, evBasis, dissentNote };
  }
  const fixes = [...new Set(group.map(g => g.resolution).filter((r): r is string => !!r))];
  return { primary: group[0]!, severity, fixes, dissentNote };
}

/** Emit explicit disagree items for multi-seat clusters (e.g. native vs seat-2 or verified lower-severity vs unverified High/Critical) not already emitted from consensus.rows. */
export function emitClusterDisagrees(
  clusters: CrossfireCluster[] | undefined,
  ctx: { phase: string; byId: Map<string, FindingRow>; challenged: Set<string>; isNarrowed?: (row: FindingRow) => boolean; needsOwnerApproval?: (row: FindingRow) => boolean; heaviestChanges?: (rows: FindingRow[]) => string | undefined; nextD: () => string; nextUc?: () => string; push: (item: GateItem, ids: string) => void },
): void {
  for (const c of clusters ?? []) {
    if (c.disposition !== 'disagree' || c.members.length < 2) continue;
    const live = c.members.filter(m => {
      const row = ctx.byId.get(m.id) as (FindingRow & { settled_by?: string }) | undefined;
      return Boolean(row && !row.settled_by && !ctx.challenged.has(m.id) && !ctx.isNarrowed?.(row));
    });
    if (live.length < 2 || new Set(live.map(m => m.voice)).size < 2) continue;
    const liveRanks = live.map(m => CH_RANK[m.severity] ?? 2);
    const liveSpread = Math.max(...liveRanks) - Math.min(...liveRanks);
    const liveContradicts = live.some((a, i) => live.slice(i + 1).some(b => Boolean(a.resolution && b.resolution && contradictory(a.resolution, b.resolution))));
    if (liveSpread < 2 && !liveContradicts) continue;
    const ordered = [
      ...live.filter(m => m.voice === 'native'),
      ...live.filter(m => m.voice === 'outside'),
      ...live.filter(m => m.voice !== 'native' && m.voice !== 'outside'),
    ].slice(0, 3);
    ordered.forEach(m => ctx.challenged.add(m.id));
    const optLetters = ['a', 'b', 'c', 'd'] as const;
    const evWinner = (c.resolution_basis === 'verified_evidence' && ordered.some(m => m.id === c.winner.id) ? c.winner : undefined)
      ?? ordered.filter(m => m.evidence?.verified).sort((a, b) => (CH_RANK[a.severity] ?? 9) - (CH_RANK[b.severity] ?? 9))[0];
    const topSevIdx = ordered.reduce((best, m, i) => ((CH_RANK[m.severity] ?? 9) < (CH_RANK[ordered[best]!.severity] ?? 9) ? i : best), 0);
    const recIdx = evWinner ? Math.max(0, ordered.findIndex(m => m.id === evWinner.id)) : topSevIdx;
    const basis = evWinner ? `verified evidence (${evWinner.evidence?.ref ?? evWinner.file ?? evWinner.voice})` : undefined;
    const dissentNote = c.strongest_dissent ? `; strongest dissent (${c.strongest_dissent.seat}): ${c.strongest_dissent.position}` : '';
    const options: GateOption[] = ordered.map((m, i) => {
      const k = optLetters[i]!;
      const liveRow = ctx.byId.get(m.id) ?? m;
      const isCh = Boolean((liveRow as { user_challenge?: boolean }).user_challenge || ctx.needsOwnerApproval?.(liveRow));
      const changesPlan = isCh || m.severity === 'Critical' || m.severity === 'High' || (m.severity === 'Medium' && Boolean(m.resolution));
      return { key: k, text: `${m.voice} position (${m.severity}${m.evidence?.verified ? `, verified evidence: ${m.resolution ?? m.title}` : m.resolution ? `: ${m.resolution}` : ''})`, changes_plan: changesPlan };
    });
    if (!options.some(o => o.changes_plan === false)) {
      const keepOpt = optLetters[options.length]!;
      options.push({ key: keepOpt, text: 'keep the plan as reviewed (no plan change)', changes_plan: false });
    }
    const reopenList = options.filter(o => o.changes_plan).map(o => o.key);
    const costText = reopenList.length ? `${reopenList.join('/')} reopens ${ctx.phase}${ctx.phase === 'eng' ? '' : ' and eng'}` : 'no phase reopens';
    const ownerChRows = ordered.map(m => ctx.byId.get(m.id) ?? m).filter(r => Boolean(ctx.needsOwnerApproval?.(r)));
    const ownerApproval = ownerChRows.length > 0;
    const keepChoice = options.find(o => o.changes_plan === false);
    const recKey = evWinner ? optLetters[recIdx]! : (ownerApproval && options[recIdx]?.changes_plan && keepChoice ? keepChoice.key : optLetters[recIdx]!);
    const chg = ownerApproval ? ctx.heaviestChanges?.(ownerChRows) : undefined;
    ctx.push({
      id: ownerApproval && ctx.nextUc ? ctx.nextUc() : ctx.nextD(),
      title: `${ordered[0]!.title} [${ordered.map(m => m.id).join(' vs ')}]`,
      kind: ownerApproval ? 'approval' : 'auto', recommended: recKey, ...(basis ? { recommended_basis: basis } : {}), ...(chg ? { changes: chg } : {}),
      phase: ctx.phase, item_class: 'disagree',
      why: `voices disagree: ${ordered.map(m => `${m.voice} ${m.severity}`).join(', ')}${dissentNote}`,
      cost: costText,
      options,
    }, ordered.map(m => m.id).join('+'));
  }
}

export interface ClusterChallengeCtx {
  phase: string;
  reran: boolean;
  quoted: boolean;
  byId: Map<string, FindingRow>;
  challenged: Set<string>;
  kept: string[];
  keptIds: string[];
  directionIsOwners: (rows: FindingRow[]) => boolean;
  skipPeer?: (row: FindingRow, baseRows: FindingRow[]) => boolean;
  isNarrowed?: (row: FindingRow) => boolean;
  heaviestChanges: (rows: Array<FindingRow & { changes?: string }>) => string | undefined;
  nextD: () => string;
  nextUc: () => string;
  agentDecision: (id: string, title: string, phase: string, why: string) => GateItem;
  push: (item: GateItem, ids: string) => void;
  propose?: (rows: FindingRow[], verifiedDefense?: { seat: string; title: string; ref: string }) => void;
}

/** Resolve a multi-seat challenge cluster: exclude narrows_quote/owner_quote peers via skipPeer, merge corroborating peers into rows, and mark handled peers challenged. */
export function resolveChallengeCluster<T extends FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }>(
  clusters: Array<CrossfireCluster | undefined>,
  baseChallengers: T[],
  byId: Map<string, FindingRow>,
  challenged: Set<string>,
  skipPeer?: (row: FindingRow, baseRows: FindingRow[]) => boolean,
): { rows: T[]; verifiedChallenger?: { row: FindingRow & { user_challenge?: boolean; changes?: string }; ref: string }; verifiedDefender?: { row: FindingRow; ref: string }; opposingNote?: string } {
  const baseIds = new Set(baseChallengers.map(r => r.id));
  const allowedIds = new Set<string>(baseIds);
  for (const c of clusters) {
    if (!c) continue;
    for (const m of c.members) {
      if (baseIds.has(m.id) || challenged.has(m.id)) continue;
      const live = byId.get(m.id) as T | undefined;
      if (!live || live.settled_by || skipPeer?.(live, baseChallengers)) continue;
      if (!(live.user_challenge || isOpposingMember(live, baseChallengers) || baseChallengers.some(ch => sameRemedy(live.resolution, ch.resolution)))) continue;
      allowedIds.add(live.id);
    }
  }
  const ev = resolveChallengeEvidence(clusters, baseChallengers, byId, allowedIds);
  const rows: T[] = [...baseChallengers];
  const seen = new Set(baseIds);
  for (const id of ev.corroboratingIds) {
    if (seen.has(id) || challenged.has(id)) continue;
    const row = byId.get(id) as T | undefined;
    if (row && !row.settled_by) { seen.add(id); rows.push(row); }
  }
  ev.clusterMemberIds.forEach(id => { if (allowedIds.has(id)) challenged.add(id); });
  return {
    rows,
    ...(ev.verifiedChallenger ? { verifiedChallenger: ev.verifiedChallenger } : {}),
    ...(ev.verifiedDefender ? { verifiedDefender: ev.verifiedDefender } : {}),
    ...(ev.opposingNote ? { opposingNote: ev.opposingNote } : {}),
  };
}

const CH_RANK: Record<string, number> = { Critical: 0, High: 1, Medium: 2, Low: 3, Informational: 4 };
const DEFENSE_TEXT = /\b(?:no\s+change|as[- ]is|not\s+needed|no\s+need|unnecessary|false\s+positive|already\s+(?:exists?|handled|covered|enforced|implemented|in\s+place|mitigated|validated|protected|meets?)|(?:keep|retain|leave)\s+(?:as[- ]is|(?:the\s+)?(?:current|existing|plan|behavior|default))|(?:is|are|already)\s+sufficient|meets\s+(?:requirements|spec|target|throughput))\b/i;

function sameRemedy(a?: string, b?: string): boolean {
  const ka = remedyKey(a), kb = remedyKey(b);
  return Boolean(ka && kb && ka === kb);
}

function isDefensiveText(resolution?: string, title?: string): boolean {
  return DEFENSE_TEXT.test(resolution ?? '') || (!resolution && DEFENSE_TEXT.test(title ?? ''));
}

export function isOpposingMember(
  candidate: FindingRow & { user_challenge?: boolean; changes?: string },
  challengers: Array<FindingRow & { user_challenge?: boolean; changes?: string }>,
): boolean {
  if (challengers.some(ch => sameRemedy(candidate.resolution, ch.resolution))) return false;
  if (challengers.some(ch => Boolean(candidate.resolution && ch.resolution && contradictory(candidate.resolution, ch.resolution)))) return true;
  if (candidate.user_challenge || candidate.changes) return false;
  if (candidate.severity === 'Informational') return true;
  if (candidate.severity === 'Low') {
    const cRank = CH_RANK[candidate.severity] ?? 3;
    if (challengers.some(ch => cRank - (CH_RANK[ch.severity] ?? 2) >= 2)) return true;
    return isDefensiveText(candidate.resolution, candidate.title);
  }
  return false;
}

/** Split proposing vs opposing/defending peers for a single-challenger proposal on a quoted plan. */
export function prepareSingleProposal<T extends FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }>(
  f: T,
  eligiblePeers: T[],
  clusterById: Map<string, CrossfireCluster>,
  byId: Map<string, FindingRow>,
  challenged: Set<string>,
): { rows: T[]; verifiedDefense?: { seat: string; title: string; ref: string } } {
  const opposesF = (p: T) => isOpposingMember(p, [f]);
  const opposingPeers = eligiblePeers.filter(p => opposesF(p));
  const propRows: T[] = [f, ...eligiblePeers.filter(p => !opposesF(p) && Boolean(p.changes || p.user_challenge || sameRemedy(p.resolution, f.resolution)))];
  const eligibleIds = new Set([...propRows.map(p => p.id), ...opposingPeers.map(p => p.id)]);
  const { verifiedChallenger, verifiedDefender, clusterMemberIds } = resolveChallengeEvidence(uniqueClusters([f, ...eligiblePeers], clusterById), propRows, byId, eligibleIds);
  clusterMemberIds.forEach(id => { if (eligibleIds.has(id)) challenged.add(id); });
  const defended = Boolean(verifiedDefender && !verifiedChallenger);
  return {
    rows: propRows,
    ...(defended ? { verifiedDefense: { seat: verifiedDefender!.row.voice, title: verifiedDefender!.row.title, ref: verifiedDefender!.ref } } : {}),
  };
}

/** Resolve challenge1 cluster/twin peers: group corroborating peers into rows/origin and honor verified evidence; mark opposing peers challenged with defense/opposing note. */
export function resolveChallenge1Context<T extends FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }>(
  f: T,
  peers: T[],
  clusterById: Map<string, CrossfireCluster>,
  byId: Map<string, FindingRow>,
  challenged: Set<string>,
): { rows: T[]; recommended: 'a' | 'b'; whyLead: string; whyTail: string; basis?: string; acceptText: string } {
  const opposesF = (p: T) => isOpposingMember(p, [f]);
  const verifiedIds = new Set(uniqueClusters([f, ...peers], clusterById).flatMap(c => c.members.filter(m => m.evidence?.verified).map(m => m.id)));
  // Only absorb peers that explicitly challenge direction, corroborate the exact same remedy with verified evidence, or oppose/defend the plan.
  const eligiblePeers = peers.filter(p => Boolean(p.user_challenge || opposesF(p) || (verifiedIds.has(p.id) && sameRemedy(p.resolution, f.resolution))));
  const allowedIds = new Set([f.id, ...eligiblePeers.map(p => p.id)]);
  const ev = resolveChallengeEvidence(uniqueClusters([f, ...eligiblePeers], clusterById), [f], byId, allowedIds);
  const corrSet = new Set(ev.corroboratingIds);
  const corrRows: T[] = [];
  const seen = new Set<string>([f.id]);
  for (const id of ev.corroboratingIds) {
    if (seen.has(id) || challenged.has(id) || !allowedIds.has(id)) continue;
    const row = byId.get(id) as T | undefined;
    if (row && !row.settled_by) { seen.add(id); corrRows.push(row); }
  }
  for (const p of eligiblePeers) {
    if (seen.has(p.id) || challenged.has(p.id) || p.settled_by) continue;
    if (!opposesF(p) || corrSet.has(p.id)) { seen.add(p.id); corrRows.push(p); }
  }
  const rows: T[] = [f, ...corrRows];
  rows.forEach(r => challenged.add(r.id));
  eligiblePeers.forEach(p => challenged.add(p.id));
  ev.clusterMemberIds.forEach(id => { if (allowedIds.has(id)) challenged.add(id); });
  const defended = Boolean(ev.verifiedDefender && !ev.verifiedChallenger);
  const multiVerified = !defended && rows.length >= 2 && Boolean(ev.verifiedChallenger);
  const recommended: 'a' | 'b' = multiVerified ? 'b' : 'a';
  const basis = defended
    ? `verified evidence defends plan (${ev.verifiedDefender!.ref})`
    : multiVerified ? `verified evidence (${ev.verifiedChallenger!.ref})` : undefined;
  const voices = [...new Set(rows.map(r => r.voice))];
  const whyLead = voices.length > 1
    ? `${voices.join(' + ')} recommend changing your stated direction`
    : `one voice (${f.voice}) recommends changing your stated direction`;
  const whyTail = defended
    ? `; verified defense (${ev.verifiedDefender!.row.voice}): ${ev.verifiedDefender!.row.title}`
    : ev.opposingNote ? `; opposing view: ${ev.opposingNote}` : '';
  const remedy = ev.verifiedChallenger?.row.resolution ?? rows.map(r => r.resolution).find(Boolean);
  const acceptText = multiVerified && remedy ? `accept the change (${remedy})` : 'accept the change';
  return { rows, recommended, whyLead, whyTail, ...(basis ? { basis } : {}), acceptText };
}

/** Expand the transitive closure of connected finding IDs across Crossfire clusters and bidirectional twins. */
function transitivePeerIds(startId: string, twins: Map<string, string>, clusterById: Map<string, CrossfireCluster>): Set<string> {
  const revTwins = new Map<string, string[]>();
  for (const [k, v] of twins) { const a = revTwins.get(v) ?? []; a.push(k); revTwins.set(v, a); }
  const visited = new Set<string>([startId]);
  const queue = [startId];
  while (queue.length) {
    const cur = queue.shift()!;
    const cl = clusterById.get(cur);
    if (cl) for (const m of cl.members) if (!visited.has(m.id)) { visited.add(m.id); queue.push(m.id); }
    const fwd = twins.get(cur);
    if (fwd && !visited.has(fwd)) { visited.add(fwd); queue.push(fwd); }
    for (const back of revTwins.get(cur) ?? []) if (!visited.has(back)) { visited.add(back); queue.push(back); }
  }
  return visited;
}

/** Collect all unchallenged, unsettled peer findings transitively across Crossfire clusters and 2-voice twins. */
export function clusterPeersOf<T extends FindingRow & { settled_by?: string }>(
  f: T,
  byId: Map<string, FindingRow>,
  twins: Map<string, string>,
  clusterById: Map<string, CrossfireCluster>,
  challenged: Set<string>,
): T[] {
  const ids = transitivePeerIds(f.id, twins, clusterById);
  ids.delete(f.id);
  const out: T[] = [];
  for (const id of ids) {
    if (challenged.has(id)) continue;
    const row = byId.get(id) as T | undefined;
    if (row && !row.settled_by) out.push(row);
  }
  return out;
}

/** Build a carried disagree item for unanswered earlier-round disagreements across any >=2 distinct seats. */
export function carriedDisagreeItem(args: {
  id: string;
  phase: string;
  rows: FindingRow[];
  stillOpen: string;
}): { item: GateItem; ids: string } | null {
  const ordered = [
    ...args.rows.filter(r => r.voice === 'native'),
    ...args.rows.filter(r => r.voice === 'outside'),
    ...args.rows.filter(r => r.voice !== 'native' && r.voice !== 'outside'),
  ].slice(0, 3);
  if (ordered.length < 2 || new Set(ordered.map(r => r.voice)).size < 2) return null;
  const optLetters = ['a', 'b', 'c', 'd'] as const;
  const hasNative = ordered[0]!.voice === 'native';
  const options: GateOption[] = ordered.map((m, i) => {
    const k = optLetters[i]!;
    return {
      key: k,
      text: `${m.voice} position (${m.severity})`,
      changes_plan: hasNative && i === 0 ? false : (hasNative ? true : (m.severity === 'Critical' || m.severity === 'High' || (m.severity === 'Medium' && Boolean(m.resolution)))),
    };
  });
  if (!options.some(o => o.changes_plan === false)) {
    const k = optLetters[options.length]!;
    options.push({ key: k, text: 'keep the plan as reviewed (no plan change)', changes_plan: false });
  }
  const reopenList = options.filter(o => o.changes_plan).map(o => o.key);
  const cost = reopenList.length ? `${reopenList.join('/')} reopens ${args.phase}${args.phase === 'eng' ? '' : ' and eng'}` : 'no phase reopens';
  const keepOpt = options.find(o => o.changes_plan === false);
  const recommended = options[0]?.changes_plan && keepOpt ? keepOpt.key : 'a';
  return {
    ids: ordered.map(r => r.id).join('+'),
    item: {
      id: args.id,
      title: `${ordered[0]!.title} [${ordered.map(r => r.id).join(' vs ')}]`,
      kind: 'auto', recommended, phase: args.phase, item_class: 'disagree',
      why: `voices disagree: ${ordered.map(r => `${r.voice} ${r.severity}`).join(', ')}${args.stillOpen}`,
      cost, options,
    },
  };
}

/** Resolve verified-evidence winner across one or more clusters for a multi-seat user challenge. */
export function resolveChallengeEvidence(
  clusters: Array<CrossfireCluster | undefined>,
  challengers: Array<FindingRow & { user_challenge?: boolean; changes?: string }>,
  byId: Map<string, FindingRow>,
  allowedIds?: Set<string>,
): { verifiedChallenger?: { row: FindingRow & { user_challenge?: boolean; changes?: string }; ref: string }; verifiedDefender?: { row: FindingRow; ref: string }; corroboratingIds: string[]; clusterMemberIds: string[]; opposingNote?: string } {
  const chIds = new Set(challengers.map(r => r.id));
  const seen = new Set<string>();
  const chHits: Array<{ row: FindingRow & { user_challenge?: boolean; changes?: string }; ref: string }> = [];
  const defHits: Array<{ row: FindingRow; ref: string }> = [];
  const corroboratingIds: string[] = [];
  const clusterMemberIds: string[] = [];
  const opposingRows: FindingRow[] = [];
  const isOpposing = (live: FindingRow) => isOpposingMember(live, challengers);
  for (const c of clusters) {
    if (!c) continue;
    for (const m of c.members) {
      if (seen.has(m.id) || (allowedIds && !allowedIds.has(m.id))) continue;
      seen.add(m.id);
      const live = byId.get(m.id) as (FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }) | undefined;
      if (!live || live.settled_by) continue;
      const inCh = chIds.has(live.id);
      const opposing = !inCh && isOpposing(live);
      if (!inCh) {
        clusterMemberIds.push(live.id);
        if (opposing) opposingRows.push(live);
        else corroboratingIds.push(live.id);
      }
      if (!m.evidence?.verified) continue;
      const ref = m.evidence.ref ?? live.file ?? live.voice;
      if (inCh || !opposing) chHits.push({ row: live, ref });
      else defHits.push({ row: live, ref });
    }
  }
  const bySev = <T extends { row: FindingRow }>(a: T, b: T) => (CH_RANK[a.row.severity] ?? 9) - (CH_RANK[b.row.severity] ?? 9);
  chHits.sort(bySev);
  defHits.sort(bySev);
  const opposingNote = opposingRows.length
    ? opposingRows.map(r => `${r.voice} (${r.severity}): ${r.resolution ?? r.title}`).join('; ')
    : undefined;
  if (chHits[0]) return { verifiedChallenger: chHits[0], corroboratingIds, clusterMemberIds, ...(opposingNote ? { opposingNote } : {}) };
  if (defHits[0]) return { verifiedDefender: defHits[0], corroboratingIds, clusterMemberIds, ...(opposingNote ? { opposingNote } : {}) };
  return { corroboratingIds, clusterMemberIds, ...(opposingNote ? { opposingNote } : {}) };
}

export function hasCluster2Challenge(
  id: string | null | undefined,
  clusterById: Map<string, CrossfireCluster>,
  byId: Map<string, FindingRow>,
  challenged: Set<string>,
  isNarrowed?: (row: FindingRow) => boolean,
): boolean {
  const cl = id ? clusterById.get(id) : undefined;
  if (!cl) return false;
  const ch = cl.members
    .map(m => byId.get(m.id) as (FindingRow & { user_challenge?: boolean; settled_by?: string }) | undefined)
    .filter((m): m is FindingRow & { user_challenge?: boolean; settled_by?: string } => Boolean(m && m.user_challenge && !m.settled_by && !challenged.has(m.id) && !isNarrowed?.(m)));
  const chFams = new Set(ch.map(m => modelFamily(m.model)).filter(f => f !== 'unknown'));
  const enoughFamilies = chFams.size >= 2 || (chFams.size === 0 && cl.families.length >= 2);
  return ch.length >= 2 && new Set(ch.map(m => m.voice)).size >= 2 && enoughFamilies;
}

export function emitClusterChallenges(clusters: CrossfireCluster[] | undefined, ctx: ClusterChallengeCtx): void {
  for (const c of clusters ?? []) {
    if (c.members.length < 2) continue;
    const live = c.members
      .map(m => ({ row: ctx.byId.get(m.id) as (FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }) | undefined, ev: m.evidence }))
      .filter((x): x is { row: FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }; ev: typeof x.ev } => Boolean(x.row && !x.row.settled_by && !ctx.challenged.has(x.row.id)));
    const challengers = live.filter(x => x.row.user_challenge && !ctx.isNarrowed?.(x.row));
    const chFams = new Set(challengers.map(x => modelFamily(x.row.model)).filter(f => f !== 'unknown'));
    const enoughFamilies = chFams.size >= 2 || (chFams.size === 0 && c.families.length >= 2);
    if (challengers.length < 2 || new Set(challengers.map(x => x.row.voice)).size < 2 || !enoughFamilies) continue;
    const baseRows = challengers.map(x => x.row);
    const { rows, verifiedChallenger, verifiedDefender, opposingNote } = resolveChallengeCluster([c], baseRows, ctx.byId, ctx.challenged, ctx.skipPeer);
    const defended = Boolean(verifiedDefender && !verifiedChallenger);
    if (!ctx.directionIsOwners(rows)) {
      ctx.propose?.(rows, defended ? { seat: verifiedDefender!.row.voice, title: verifiedDefender!.row.title, ref: verifiedDefender!.ref } : undefined);
      continue;
    }
    rows.forEach(r => ctx.challenged.add(r.id));
    const primary = verifiedChallenger?.row ?? rows[0]!;
    const ids = rows.map(m => m.id).join('+');
    const title = `${primary.title} [${rows.map(m => m.id).join(' + ')}]`;
    if (ctx.reran && rows.every(m => !m.changes)) { ctx.push(ctx.agentDecision(ctx.nextD(), title, ctx.phase, 'multiple families recommend changing your stated direction'), ids); continue; }
    const sharedChanges = rows.every(m => m.changes && m.changes === rows[0]!.changes);
    const sharedRemedy = rows.every(m => m.resolution) && new Set(rows.map(m => remedyKey(m.resolution!))).size === 1;
    const rec: 'a' | 'b' = defended
      ? 'a'
      : verifiedChallenger && primary.resolution ? 'b'
      : (c.disposition !== 'disagree' && sharedChanges && sharedRemedy ? 'b' : 'a');
    const basis = defended
      ? `verified evidence defends plan (${verifiedDefender!.ref})`
      : verifiedChallenger && primary.resolution
      ? `verified evidence (${verifiedChallenger.ref})`
      : rec === 'b' ? 'multiple distinct families; same remedy' : 'plan direction; remedies differ or unverified';
    const id = ctx.nextUc();
    if (!ctx.quoted && rec === 'a') { ctx.kept.push(id); ctx.keptIds.push(...rows.map(m => m.id)); }
    const changes = ctx.heaviestChanges(rows);
    const remedyText = rows.map(m => `${m.voice}: ${m.resolution ?? 'no remedy stated'}`).join('; ');
    const defNote = defended ? ` Verified defense (${verifiedDefender!.row.voice}): ${verifiedDefender!.row.title}.` : opposingNote ? ` Opposing view: ${opposingNote}.` : '';
    const keepText = defended ? `keep your direction (verified by ${verifiedDefender!.row.voice}: ${verifiedDefender!.row.title})` : 'keep your direction (the plan as reviewed)';
    ctx.push({ id, title, kind: 'approval', recommended: rec, recommended_basis: basis, phase: ctx.phase, item_class: 'challenge2', ...(changes ? { changes } : {}),
      why: `${c.summary}${defNote}${c.strongest_dissent ? ` Strongest dissent (${c.strongest_dissent.seat}): ${c.strongest_dissent.position}` : ''}`,
      options: [{ key: 'a', text: keepText, changes_plan: false }, { key: 'b', text: `accept the change (${sharedRemedy || verifiedChallenger ? primary.resolution : remedyText})`, changes_plan: true }] }, ids);
  }
}

/** Grant +1 round and reopen degraded phases (plus eng when non-eng reopens) for coverage_hold choices. */
export function applyCoverageHoldChoices(
  state: RunState,
  choices: Array<{ item: GateItem; chosen: string }>,
  reopen: Set<Phase>,
  by?: string,
): { lines: string[]; held: boolean } {
  const lines: string[] = [];
  const granted = new Set<string>();
  let held = false;
  for (const { item, chosen } of choices) {
    if (item.item_class !== 'coverage' || chosen !== 'b') continue;
    held = true;
    if (state.crossfire?.size_risk === 'high_risk_irreversible' && (state.crossfire.planned_seats < 3 || state.crossfire.disabled_reason === 'crossfire_off' || state.crossfire.disabled_reason === 'no_outside')) {
      const { disabled_reason: _dr, ...restCf } = state.crossfire;
      state.crossfire = { ...restCf, mode: 'auto', planned_seats: 3, seats: seatsForCount(3) };
      state.outside_enabled = true;
      delete state.outside_not_run;
    }
    const targets = (item.phase ?? '').split(',').map(p => p.trim()).filter((p): p is Phase => state.phase_order.includes(p as Phase));
    for (const phase of targets.length ? targets : state.phase_order) {
      if (!granted.has(phase)) {
        granted.add(phase);
        (state.round_grants ??= {})[phase] = (state.round_grants[phase] ?? 0) + 1;
        journal(state.out, { event: 'budget_changed', by: by ?? 'gate', round_grant: { phase, cap: roundCap(state, phase) }, item: item.id, reason: 'coverage_hold' });
        reopen.add(phase);
        lines.push(`ROUND_GRANTED: ${phase} cap=${roundCap(state, phase) ?? 'none'} (${item.id}b coverage_hold by ${by ?? 'gate'})`);
      }
      if (phase !== 'eng' && state.phase_order.includes('eng') && !granted.has('eng')) {
        granted.add('eng');
        (state.round_grants ??= {}).eng = (state.round_grants.eng ?? 0) + 1;
        journal(state.out, { event: 'budget_changed', by: by ?? 'gate', round_grant: { phase: 'eng', cap: roundCap(state, 'eng') }, item: item.id, reason: `eng reruns after ${phase} coverage_hold` });
        reopen.add('eng');
        lines.push(`ROUND_GRANTED: eng cap=${roundCap(state, 'eng') ?? 'none'} (reruns after ${phase}; ${item.id}b coverage_hold by ${by ?? 'gate'})`);
      }
    }
  }
  return { lines, held };
}

const optionHash = (options: GateOption[]) =>
  createHash('sha256').update(JSON.stringify(options.map(o => [o.key, o.text]))).digest('hex').slice(0, 16);

export function attachCrossfireConsensus(
  state: RunState,
  phase: Phase,
  consensus: ConsensusRecord,
  allRows: FindingRow[],
  cwd: string = process.cwd(),
): void {
  const ps = state.phases[phase]!;
  if (!state.crossfire) return;
  const seatInputs = state.crossfire.seats.map(seat => {
    const v = seatState(ps, seat);
    return {
      seat,
      status: v?.status,
      model: v?.model,
      provider: v?.provider,
      reason: typeof v?.reason === 'string' ? v.reason : undefined,
      detail: v?.detail,
    };
  });
  const isDocsCeoOnly = phase === 'ceo' && state.scope.docs_only && state.crossfire.size_risk !== 'high_risk_irreversible';
  const cov = evaluateCrossfireCoverage(state.crossfire, phase, seatInputs, isDocsCeoOnly ? 1 : undefined);
  const clusters = reconcileCrossfire(allRows, { cwd, canConfirm: cov.can_confirm });
  const dissents = clusters.map(c => c.strongest_dissent).filter((d): d is NonNullable<typeof d> => Boolean(d));
  const seatStats: ConsensusRecord['seats'] = {};
  for (const seat of seatsOf(ps)) {
    const v = seatState(ps, seat);
    if (v?.status !== 'completed') continue;
    const rows = voiceRows(state, phase, seat);
    const bySev = Object.fromEntries(
      ['Critical', 'High', 'Medium', 'Low', 'Informational'].map(s => [s, rows.filter(r => r.severity === s).length]),
    ) as Record<FindingRow['severity'], number>;
    seatStats[seat] = { model: v.model ?? null, provider: v.provider ?? null, findings: rows.length, by_severity: bySev };
  }
  if (!cov.can_confirm) {
    for (const r of consensus.rows) {
      if (r.disposition === 'confirmed') {
        r.disposition = 'unverified';
        r.resolution = `${r.resolution} (single-family; cannot confirm)`;
      }
    }
    consensus.confirmed = 0;
    consensus.unverified = consensus.rows.filter(r => r.disposition === 'unverified').length;
  }
  consensus.seats = seatStats;
  consensus.crossfire_coverage = cov;
  consensus.clusters = clusters;
  if (dissents.length) consensus.strongest_dissents = dissents;
  ps.crossfire_coverage = cov;
}

function effectivePhaseCoverage(state: RunState, phase: string, raw?: CrossfireCoverage): CrossfireCoverage | undefined {
  if (!raw) return undefined;
  if (state.crossfire?.size_risk === 'high_risk_irreversible' && raw.distinct_families.length < 3) {
    const fams = raw.distinct_families.length;
    return {
      ...raw,
      planned_seats: Math.max(raw.planned_seats, 3),
      expected_families: 3,
      high_risk_degraded: true,
      status: (raw.status === 'roster_capped' || raw.status === 'disabled') ? raw.status : (fams >= 2 ? 'degraded' : 'single_family'),
      warning: raw.warning ?? `High-risk irreversible change requires 3 distinct families; ${phase} completed with ${fams}/3 (${raw.distinct_families.join(', ') || 'none'}).`,
    };
  }
  return raw;
}

export function crossfireCoverageItems(state: RunState, nextUc: () => string): GateItem[] {
  if (!state.crossfire) return [];
  const degraded = state.phase_order
    .map(p => effectivePhaseCoverage(state, p, state.phases[p]?.crossfire_coverage))
    .filter((c): c is CrossfireCoverage => Boolean(c?.high_risk_degraded));
  if (!degraded.length) return [];
  const expected = (c: CrossfireCoverage) => c.expected_families ?? c.planned_seats;
  const summary = degraded.map(c => `${c.phase}: ${c.distinct_families.length}/${expected(c)} families (${c.status})`).join('; ');
  const sigs = degraded.map(
    c => `${c.phase}:${state.phases[c.phase]?.closed_at ?? ''}:${state.phases[c.phase]?.snapshot ?? ''}:${c.status}:${c.distinct_families.length}/${expected(c)}`,
  );
  const optedOut = state.crossfire.disabled_reason === 'no_outside' || state.crossfire.disabled_reason === 'crossfire_off' || state.crossfire.mode === 'off';
  const options: GateOption[] = [
    { key: 'a', text: 'proceed acknowledging reduced cross-family coverage on this high-risk change', changes_plan: false },
    { key: 'b', text: optedOut ? 're-enable external reviewers and hold approval until the missing reviewer family completes' : 'hold approval until the missing reviewer family completes', changes_plan: false },
  ];
  return [{
    id: nextUc(),
    title: `High-risk review ran with reduced cross-family coverage (${summary})`,
    kind: 'approval',
    recommended: 'a',
    phase: degraded.map(c => c.phase).join(','),
    item_class: 'coverage',
    why: degraded.map(c => c.warning).filter(Boolean).join(' ')
      || 'fewer distinct model families completed than planned for a high-risk irreversible change',
    options,
    origin: ['crossfire', 'high-risk-degraded', ...sigs, optionHash(options)].join('|'),
  }];
}

/** True when any high-risk degraded Crossfire coverage approval item has not been explicitly acknowledged ('a'). */
export function hasUnansweredCoverageDegradation(state: RunState): boolean {
  const covItems = crossfireCoverageItems(state, () => 'uc0');
  if (!covItems.length) return false;
  const decisions = readDecisions(state.out);
  return covItems.some(item => !decisions.some(d => d.origin === item.origin && d.status !== 'pending' && d.chosen === 'a'));
}

/** Strip the autoplan restore-point header and wrapper boilerplate so unchanged plans diff to +0 / -0. */
const normalizePlanForDiff = stripPlanBoilerplate;

export function buildGateWhatChanged(state: RunState): WhatChangedSummary | undefined {
  if (!state.crossfire) return undefined;
  const rawSource = fs.existsSync(state.restore) ? fs.readFileSync(state.restore, 'utf8')
    : fs.existsSync(state.plan_source) ? fs.readFileSync(state.plan_source, 'utf8') : '';
  const rawActive = fs.existsSync(state.active_plan) ? fs.readFileSync(state.active_plan, 'utf8') : rawSource;
  const source = normalizePlanForDiff(rawSource);
  const active = normalizePlanForDiff(rawActive);
  const coverage: CrossfireCoverage[] = [];
  const clusters: CrossfireCluster[] = [];
  for (const phase of state.phase_order) {
    const file = path.join(state.out, `${phase}-consensus.json`);
    if (!fs.existsSync(file)) continue;
    try {
      const c = JSON.parse(fs.readFileSync(file, 'utf8')) as ConsensusRecord;
      const eff = effectivePhaseCoverage(state, phase, c.crossfire_coverage ?? state.phases[phase]?.crossfire_coverage);
      if (eff) coverage.push(eff);
      if (c.clusters) clusters.push(...c.clusters);
    } catch { /* ignore unreadable consensus */ }
  }
  const maxPlanned = Math.max(state.crossfire.planned_seats, ...coverage.map(c => c.planned_seats));
  const summaryPlan = maxPlanned > state.crossfire.planned_seats ? { ...state.crossfire, planned_seats: maxPlanned } : state.crossfire;
  return buildWhatChanged({
    sourcePlan: source,
    activePlan: active,
    plan: summaryPlan,
    coverage,
    clusters,
    amendments: state.amendments?.map(a => ({ decision: a.decision, title: a.title, status: a.status })),
    dispatches: state.dispatches?.total ?? state.attempt_counter,
    estInputTokens: state.est_input_tokens,
  });
}

export function groupPhaseFindings(
  allRows: FindingRow[],
  byId: Map<string, FindingRow>,
  twins: Map<string, string>,
  clusterById: Map<string, CrossfireCluster>,
): Array<{ rows: FindingRow[]; earlier: boolean; cluster?: CrossfireCluster; clusters?: CrossfireCluster[] }> {
  const pairedOutside = new Set(twins.values());
  const seen = new Set<string>();
  const groups: Array<{ rows: FindingRow[]; earlier: boolean; cluster?: CrossfireCluster; clusters?: CrossfireCluster[] }> = [];
  for (const f of allRows) {
    if (seen.has(f.id) || pairedOutside.has(f.id)) continue;
    const compIds = transitivePeerIds(f.id, twins, clusterById);
    const members = new Map<string, FindingRow>();
    const compClusters = new Set<CrossfireCluster>();
    for (const id of compIds) { const cl = clusterById.get(id); if (cl) compClusters.add(cl); }
    const verifiedWin = [...compClusters]
      .flatMap(c => c.members)
      .filter(m => compIds.has(m.id) && m.evidence?.verified)
      .sort((a, b) => (CH_RANK[a.severity] ?? 9) - (CH_RANK[b.severity] ?? 9))[0];
    if (verifiedWin) { const row = byId.get(verifiedWin.id); if (row && !seen.has(row.id)) members.set(row.id, row); }
    members.set(f.id, f);
    for (const id of compIds) { const row = byId.get(id); if (row && !seen.has(row.id)) members.set(row.id, row); }
    const listRows = [...members.values()];
    listRows.forEach(r => seen.add(r.id));
    const primaryCluster = (verifiedWin ? clusterById.get(verifiedWin.id) : undefined)
      ?? [...compClusters].find(c => c.resolution_basis === 'verified_evidence')
      ?? clusterById.get(f.id);
    groups.push({ rows: listRows, earlier: false, cluster: primaryCluster, clusters: uniqueClusters(listRows, clusterById) });
  }
  return groups;
}
