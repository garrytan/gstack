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
  type CrossfireCluster,
  type CrossfireCoverage,
  type WhatChangedSummary,
} from './autoplan-crossfire';
import { seatState, seatsOf, voiceRows, type RunState } from './autoplan-state';
import type { GateItem, GateOption } from './gate-list';
import type { FindingRow } from './headless-artifacts';

export interface ClusterChallengeCtx {
  phase: string;
  reran: boolean;
  quoted: boolean;
  byId: Map<string, FindingRow>;
  challenged: Set<string>;
  kept: string[];
  keptIds: string[];
  directionIsOwners: (rows: FindingRow[]) => boolean;
  heaviestChanges: (rows: Array<FindingRow & { changes?: string }>) => string | undefined;
  nextD: () => string;
  nextUc: () => string;
  agentDecision: (id: string, title: string, phase: string, why: string) => GateItem;
  push: (item: GateItem, ids: string) => void;
}

export function emitClusterChallenges(clusters: CrossfireCluster[] | undefined, ctx: ClusterChallengeCtx): void {
  for (const c of clusters ?? []) {
    if (c.members.length < 2) continue;
    const live = c.members
      .map(m => ctx.byId.get(m.id) as (FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }) | undefined)
      .filter((m): m is FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string } => Boolean(m && !m.settled_by && !ctx.challenged.has(m.id)));
    if (live.length < 2) continue;
    const challengers = live.filter(m => m.user_challenge);
    if (challengers.length < 2 || new Set(challengers.map(m => m.voice)).size < 2 || c.families.length < 2 || !ctx.directionIsOwners(challengers)) continue;
    challengers.forEach(m => ctx.challenged.add(m.id));
    const primary = ctx.byId.get(c.winner.id) ?? challengers[0]!;
    const ids = challengers.map(m => m.id).join('+');
    const title = `${primary.title} [${challengers.map(m => m.id).join(' + ')}]`;
    if (ctx.reran && challengers.every(m => !m.changes)) { ctx.push(ctx.agentDecision(ctx.nextD(), title, ctx.phase, 'multiple families recommend changing your stated direction'), ids); continue; }
    const basis = c.resolution_basis === 'verified_evidence' ? `verified evidence (${c.winner.evidence?.ref ?? c.winner.file ?? c.winner.voice})` : 'multiple distinct families';
    const rec: 'a' | 'b' = c.resolution_basis === 'verified_evidence' && primary.resolution ? 'b' : 'a';
    const id = ctx.nextUc();
    if (!ctx.quoted && rec === 'a') { ctx.kept.push(id); ctx.keptIds.push(...challengers.map(m => m.id)); }
    const changes = ctx.heaviestChanges(challengers);
    ctx.push({ id, title, kind: 'approval', recommended: rec, recommended_basis: basis, phase: ctx.phase, item_class: 'challenge2', ...(changes ? { changes } : {}),
      why: `${c.summary}${c.strongest_dissent ? ` Strongest dissent (${c.strongest_dissent.seat}): ${c.strongest_dissent.position}` : ''}`,
      options: [{ key: 'a', text: 'keep your direction (the plan as reviewed)', changes_plan: false }, { key: 'b', text: `accept the change (${primary.resolution ?? 'see cluster'})`, changes_plan: true }] }, ids);
  }
}

const optionHash = (options: GateOption[]) =>
  createHash('sha256').update(JSON.stringify(options.map(o => [o.key, o.text]))).digest('hex').slice(0, 16);

export function attachCrossfireConsensus(
  state: RunState,
  phase: Phase,
  consensus: ConsensusRecord,
  allRows: FindingRow[],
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
  const activePhaseSeats = seatsOf(ps).filter(s => seatState(ps, s)?.status !== 'disabled').length;
  const cov = evaluateCrossfireCoverage(state.crossfire, phase, seatInputs, activePhaseSeats || undefined);
  const clusters = reconcileCrossfire(allRows, { cwd: process.cwd(), canConfirm: cov.can_confirm });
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
  if (!cov.can_confirm) consensus.confirmed = 0;
  consensus.seats = seatStats;
  consensus.crossfire_coverage = cov;
  consensus.clusters = clusters;
  if (dissents.length) consensus.strongest_dissents = dissents;
  ps.crossfire_coverage = cov;
}

export function crossfireCoverageItems(state: RunState, nextUc: () => string): GateItem[] {
  if (!state.crossfire) return [];
  const degraded = state.phase_order
    .map(p => state.phases[p]?.crossfire_coverage)
    .filter((c): c is CrossfireCoverage => Boolean(c?.high_risk_degraded));
  if (!degraded.length) return [];
  const expected = (c: CrossfireCoverage) => c.expected_families ?? c.planned_seats;
  const summary = degraded.map(c => `${c.phase}: ${c.distinct_families.length}/${expected(c)} families (${c.status})`).join('; ');
  const sigs = degraded.map(
    c => `${c.phase}:${state.phases[c.phase]?.closed_at ?? ''}:${state.phases[c.phase]?.snapshot ?? ''}:${c.status}:${c.distinct_families.length}/${expected(c)}`,
  );
  const options: GateOption[] = [
    { key: 'a', text: 'proceed acknowledging reduced cross-family coverage on this high-risk change', changes_plan: false },
    { key: 'b', text: 'hold approval until the missing reviewer family completes', changes_plan: false },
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

export function buildGateWhatChanged(state: RunState): WhatChangedSummary | undefined {
  if (!state.crossfire) return undefined;
  const source = fs.existsSync(state.restore) ? fs.readFileSync(state.restore, 'utf8')
    : fs.existsSync(state.plan_source) ? fs.readFileSync(state.plan_source, 'utf8') : '';
  const active = fs.existsSync(state.active_plan) ? fs.readFileSync(state.active_plan, 'utf8') : source;
  const coverage: CrossfireCoverage[] = [];
  const clusters: CrossfireCluster[] = [];
  for (const phase of state.phase_order) {
    const file = path.join(state.out, `${phase}-consensus.json`);
    if (!fs.existsSync(file)) continue;
    try {
      const c = JSON.parse(fs.readFileSync(file, 'utf8')) as ConsensusRecord;
      if (c.crossfire_coverage) coverage.push(c.crossfire_coverage);
      if (c.clusters) clusters.push(...c.clusters);
    } catch { /* ignore unreadable consensus */ }
  }
  return buildWhatChanged({
    sourcePlan: source,
    activePlan: active,
    plan: state.crossfire,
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
): Array<{ rows: FindingRow[]; earlier: boolean; cluster?: CrossfireCluster }> {
  const pairedOutside = new Set(twins.values());
  const seen = new Set<string>();
  const groups: Array<{ rows: FindingRow[]; earlier: boolean; cluster?: CrossfireCluster }> = [];
  for (const f of allRows) {
    if (seen.has(f.id) || (f.voice === 'outside' && pairedOutside.has(f.id))) continue;
    const cluster = clusterById.get(f.id);
    const members = new Map<string, FindingRow>();
    if (cluster && cluster.members.length >= 2) {
      const win = byId.get(cluster.winner.id);
      if (win) members.set(win.id, win);
      for (const m of cluster.members) { const row = byId.get(m.id); if (row) members.set(row.id, row); }
    }
    members.set(f.id, f);
    if (twins.has(f.id)) { const t = byId.get(twins.get(f.id)!); if (t) members.set(t.id, t); }
    const listRows = [...members.values()];
    listRows.forEach(r => seen.add(r.id));
    groups.push({ rows: listRows, earlier: false, cluster });
  }
  return groups;
}
