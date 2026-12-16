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
import { remedyKey } from './autoplan-reconcile';
import { roundCap } from './autoplan-budget';
import { journal, seatState, seatsOf, voiceRows, type RunState } from './autoplan-state';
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
      .map(m => ({ row: ctx.byId.get(m.id) as (FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }) | undefined, ev: m.evidence }))
      .filter((x): x is { row: FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }; ev: typeof x.ev } => Boolean(x.row && !x.row.settled_by && !ctx.challenged.has(x.row.id)));
    const challengers = live.filter(x => x.row.user_challenge);
    if (challengers.length < 2 || new Set(challengers.map(x => x.row.voice)).size < 2 || c.families.length < 2 || !ctx.directionIsOwners(challengers.map(x => x.row))) continue;
    challengers.forEach(x => ctx.challenged.add(x.row.id));
    const verifiedChallenger = challengers.find(x => x.ev?.verified);
    const primaryEntry = verifiedChallenger ?? challengers[0]!;
    const primary = primaryEntry.row;
    const rows = challengers.map(x => x.row);
    const ids = rows.map(m => m.id).join('+');
    const title = `${primary.title} [${rows.map(m => m.id).join(' + ')}]`;
    if (ctx.reran && rows.every(m => !m.changes)) { ctx.push(ctx.agentDecision(ctx.nextD(), title, ctx.phase, 'multiple families recommend changing your stated direction'), ids); continue; }
    const sharedChanges = rows.every(m => m.changes && m.changes === rows[0]!.changes);
    const sharedRemedy = rows.every(m => m.resolution) && new Set(rows.map(m => remedyKey(m.resolution!))).size === 1;
    const rec: 'a' | 'b' = verifiedChallenger && primary.resolution ? 'b' : (sharedChanges && sharedRemedy ? 'b' : 'a');
    const basis = verifiedChallenger && primary.resolution
      ? `verified evidence (${verifiedChallenger.ev?.ref ?? primary.file ?? primary.voice})`
      : rec === 'b' ? 'multiple distinct families; same remedy' : 'plan direction; remedies differ or unverified';
    const id = ctx.nextUc();
    if (!ctx.quoted && rec === 'a') { ctx.kept.push(id); ctx.keptIds.push(...rows.map(m => m.id)); }
    const changes = ctx.heaviestChanges(rows);
    const remedyText = rows.map(m => `${m.voice}: ${m.resolution ?? 'no remedy stated'}`).join('; ');
    ctx.push({ id, title, kind: 'approval', recommended: rec, recommended_basis: basis, phase: ctx.phase, item_class: 'challenge2', ...(changes ? { changes } : {}),
      why: `${c.summary}${c.strongest_dissent ? ` Strongest dissent (${c.strongest_dissent.seat}): ${c.strongest_dissent.position}` : ''}`,
      options: [{ key: 'a', text: 'keep your direction (the plan as reviewed)', changes_plan: false }, { key: 'b', text: `accept the change (${sharedRemedy || verifiedChallenger ? primary.resolution : remedyText})`, changes_plan: true }] }, ids);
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
    const targets = (item.phase ?? '').split(',').map(p => p.trim()).filter((p): p is Phase => state.phase_order.includes(p as Phase));
    for (const phase of targets.length ? targets : state.phase_order) {
      if (!granted.has(phase)) {
        granted.add(phase);
        (state.round_grants ??= {})[phase] = (state.round_grants[phase] ?? 0) + 1;
        journal(state.out, { event: 'budget_changed', by: by ?? 'gate', round_grant: { phase, cap: roundCap(state, phase) }, item: item.id, reason: 'coverage_hold' });
        reopen.add(phase);
        lines.push(`ROUND_GRANTED: ${phase} cap=${roundCap(state, phase)} (${item.id}b coverage_hold by ${by ?? 'gate'})`);
      }
      if (phase !== 'eng' && state.phase_order.includes('eng') && !granted.has('eng')) {
        granted.add('eng');
        (state.round_grants ??= {}).eng = (state.round_grants.eng ?? 0) + 1;
        journal(state.out, { event: 'budget_changed', by: by ?? 'gate', round_grant: { phase: 'eng', cap: roundCap(state, 'eng') }, item: item.id, reason: `eng reruns after ${phase} coverage_hold` });
        reopen.add('eng');
        lines.push(`ROUND_GRANTED: eng cap=${roundCap(state, 'eng')} (reruns after ${phase}; ${item.id}b coverage_hold by ${by ?? 'gate'})`);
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
