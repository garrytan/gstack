/**
 * autoplan-gate — phase close and the final gate of the unattended runner
 * (plan B2, B9, B11). `closePhase` reconciles the outside pass against the
 * native one from canonical ids (lib/autoplan-reconcile.ts), writes the
 * consensus record and the timing row, and marks the phase closed.
 * `finishGate` turns disagreements, user challenges and open Critical/High findings into one gate list
 * (lib/gate-list.ts: `d<n>` auto items, `uc<n>` approval items, `p1` the plan
 * approval), writes decisions.jsonl, tasks.jsonl and the exported files, and
 * leaves the run `gate_pending`: unattended never approves. `answerGate`
 * applies one reply atomically (a stale or conflicting reply writes nothing;
 * a partial one records its answers and keeps the gate); a chosen option that
 * changes the plan (`changes_plan`) reopens the dependent phases with Eng last
 * and is recorded as a pending amendment, and only a reply that changes
 * nothing reviewed finalizes `run.json.status`. Rerun gates turn challenges
 * that name no scope, cost or direction into agent decisions, and answers to
 * unchanged proposals from phases that did not rerun carry forward. After the
 * owner approved an earlier revision, an ordering or packaging proposal is an
 * agent decision too, and an owner-page item the owner already answered
 * carries while what they decided is unchanged (GST-4217).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dispatchStats, exportRun } from './autoplan-export';
import { driftLine, reviewHash } from './autoplan-plan-text';
import { consensusRecord, reconcile, remedyKey, renderConsensus, sameProblem, SETTLEABLE_CHANGES, type ConsensusRecord, type ReconciliationOverride, type ReconciliationRow } from './autoplan-reconcile';
import type { Phase } from './autoplan-prompts';
import type { CrossfireCluster } from './autoplan-crossfire';
import { applyCoverageHoldChoices, attachCrossfireConsensus, buildDisagreeItem, buildGateWhatChanged, carriedDisagreeItem, clusterPeersOf, crossfireCoverageItems, emitClusterChallenges, emitClusterDisagrees, groupPhaseFindings, hasCluster2Challenge, prepareSingleProposal, resolveChallenge1Context, resolveChallengeCluster, resolveFindingGroup } from './autoplan-gate-crossfire';
export { buildGateWhatChanged };
import { FILES, RunError, allPhaseRows, journal as journalRow, now, readDecisions, seatState, seatsOf, syncSeatProjection, voiceRows, voiceTerminal, writeDecisions, type Amendment, type PhaseState, type RunState, type Voice, type VoiceState } from './autoplan-state';
import { applyCapChoices, pendingDeltas, releaseUndispatched, roundCap, roundOf } from './autoplan-budget';
import { evaluateCarry, gateEvidence, voidPendingCheck } from './autoplan-carry';
import { buildEli5, capyRelayLine } from './captain-brief';
import { FINDING_ORIGIN, RULING_ORIGIN, carriedFindings, openEarlier, previousReview, reviewRows, settledIds } from './autoplan-confirm';
import { lineText } from './autoplan-owner-text';
import { blockingProposal, confirmDirectionItem, dayOneItems, directionIsOwners, gateOwnerWords, heaviestChanges, narrowedQuoteOf, ownerApprovedEarlier, ownerContext, ownerQuoteOf, ownerSettled, proposalItem, type ChallengeRow, type NewItem } from './autoplan-gate-items';
import { phaseClose } from './autoplan-timing';
import { agentWords, ANSWERED_BY_RE, applyReply, autoDefault, decisionId, decisionRows, keepDirection, legacyRecHash, parseReply, parseReplyDetail, pendingHint, recHash, replyShape, validateGateList, type GateChoice, type GateItem, type GateList, type GateOption, type ParsedReply } from './gate-list';
import { choiceMismatch } from './choice-page';
import { expectedChoiceId, resolveGateReply } from './owner-brief-choice';
import type { DecisionRow, FindingRow } from './headless-artifacts';
import { readJsonl, sha256File } from './headless-artifacts';
import { readDisclosures, reviewStatement, withResearchGaps } from './autoplan-direct';
import { stopReason } from './autoplan-prior-art';
import { closeDraftDirectionsFile, loadBriefInputs } from './owner-brief';
import { vaguePlanTerms } from './plan-reality';
import { settle } from './spend-ledger';

export function loadOverrides(file: string | undefined): ReconciliationOverride[] {
  if (!file) return [];
  const read = readJsonl(file);
  if (read.errors.length) throw new RunError('ARTIFACT_MALFORMED_JSONL', read.errors.map(e => e.message).join('; '));
  return read.rows as unknown as ReconciliationOverride[];
}

function seconds(v: VoiceState | undefined): number | undefined {
  const a = v?.attempts?.find(x => x.state === 'submitted');
  if (!a?.terminal_at) return undefined;
  return Math.max(0, Math.round((Date.parse(a.terminal_at) - Date.parse(a.dispatched_at)) / 1000));
}



/** The one harm reader's findings as the run record shows them: no second voice, so no consensus table. */
function harmRecord(ps: PhaseState, rows: FindingRow[]): string {
  return [`ONE READER, NAMED HARM ONLY (${(ps.harms ?? []).join('; ')}): ${rows.length} finding(s)`, ...rows.map(r => `- [${r.severity}] ${r.title}${r.resolution ? ` -> ${r.resolution}` : ''} [${r.id}]`), ''].join('\n');
}

/** Reconcile, write `<phase>-consensus.{json,md}`, record timing, mark closed. Override errors throw before any write. */
export function closePhase(state: RunState, phase: Phase, o: { overridesFile?: string; cwd?: string }): { consensus: ConsensusRecord } {
  const ps = state.phases[phase]!;
  const native = voiceRows(state, phase, 'native');
  const peerSeat: Voice = ps.outside?.status === 'completed' ? 'outside' : seatState(ps, 'seat-2')?.status === 'completed' ? 'seat-2' : 'outside';
  const peerState = seatState(ps, peerSeat);
  const outside = voiceRows(state, phase, peerSeat);
  const allRows = allPhaseRows(state, phase);
  const rec = reconcile(native, outside, loadOverrides(o.overridesFile));
  if (rec.errors.length) throw new RunError('ARTIFACT_DANGLING_REF', rec.errors.join('; '));
  const consensus = consensusRecord(phase,
    ps.native?.status === 'completed' ? { rows: native, model: ps.native.model } : null,
    peerState?.status === 'completed' ? { rows: outside, model: peerState.model, provider: peerState.provider } : null, rec);
  attachCrossfireConsensus(state, phase, consensus, allRows, o.cwd);
  const md = phase === 'harm' ? harmRecord(ps, allRows) : renderConsensus(consensus, allRows);
  fs.writeFileSync(path.join(state.out, `${phase}-consensus.json`), JSON.stringify(consensus, null, 2) + '\n');
  fs.writeFileSync(path.join(state.out, `${phase}-consensus.md`), md);
  ps.consensus = { confirmed: consensus.confirmed, unverified: consensus.unverified, disagree: consensus.disagree, new: consensus.new, native_only: consensus.native_only, coverage: consensus.coverage };
  ps.closed_at = now();
  const closed = phaseClose(path.join(state.out, 'timing.json'), state.run, phase, { outside_s: seconds(ps.outside), native_s: seconds(ps.native), session_kind: state.session_kind });
  journalRow(state.out, { event: 'phase_closed', phase, consensus: ps.consensus, ...(ps.crossfire_coverage ? { crossfire_coverage: ps.crossfire_coverage } : {}), wall_s: closed.entry.wall_s, analytics: closed.analytics });
  return { consensus };
}

const severityText = (counts: Record<string, number>) => Object.entries(counts).filter(([, n]) => n).map(([s, n]) => `${s}=${n}`).join(' ') || 'none';
type OpenRow = FindingRow & { urgent?: boolean; user_challenge?: boolean; settled_by?: string };

/**
 * Close `phase` accepted-with-findings (field list 2, W5): at the round cap, or by the owner (`close --deferred`).
 * Open voices become skipped. Their dispatched or execution-unknown attempts are settled `unknown` at their
 * reservation (a deferred review may still have run and been billed); only reservations with no journaled dispatch
 * are released. The consensus file is written from the bound voices so export, validate and resume work. Open
 * findings (this round's bound rows plus the unanswered rows of the round last reviewed) carry into
 * tasks.jsonl and the gate; Critical, urgent and user-challenge findings become owner approval items.
 */
export function closeDeferred(state: RunState, phase: Phase, o: { reason: string; by: string; cause: 'cap' | 'owner' }): { lines: string[]; blockers: string[] } {
  const ps = (state.phases[phase] ??= {});
  const at = now();
  const allSeats = [...new Set<Voice>(['native', 'outside', ...seatsOf(ps)])];
  for (const voice of allSeats) {
    const v = seatState(ps, voice) ?? (voice === 'native' ? (ps.native = { status: 'pending' }) : voice === 'outside' ? (ps.outside = { status: 'pending' }) : ((ps.seats ??= {})[voice] = { status: 'pending' }));
    for (const a of v.attempts ?? []) {
      if (a.state !== 'dispatched' && a.state !== 'execution_unknown') continue;
      a.state = 'deferred'; a.terminal_at = at;
      settle(path.join(state.out, FILES.spend), a.attempt, 'unknown');
      journalRow(state.out, { event: 'attempt_deferred', attempt: a.attempt, phase, voice, reason: o.reason });
    }
    if (!voiceTerminal(v)) Object.assign(v, { status: 'skipped', detail: `deferred: ${o.reason}` });
  }
  syncSeatProjection(ps);
  const lines = releaseUndispatched(state);
  const native = voiceRows(state, phase, 'native');
  const peerSeat: Voice = ps.outside?.status === 'completed' ? 'outside' : seatState(ps, 'seat-2')?.status === 'completed' ? 'seat-2' : 'outside';
  const peerState = seatState(ps, peerSeat), outside = voiceRows(state, phase, peerSeat);
  const current: OpenRow[] = allPhaseRows(state, phase);
  const consensus = consensusRecord(phase, ps.native?.status === 'completed' ? { rows: native, model: ps.native.model } : null,
    peerState?.status === 'completed' ? { rows: outside, model: peerState.model, provider: peerState.provider } : null, reconcile(native, outside, []));
  attachCrossfireConsensus(state, phase, consensus, current);
  const answered = settledIds(state);
  const ids = new Set(current.map(r => r.id));
  const earlier: OpenRow[] = reviewRows(state, previousReview(state, phase)).filter(r => !answered.has(r.id) && !ids.has(r.id));
  const rows = [...current, ...earlier];
  let carried: string | undefined;
  if (earlier.length) {
    carried = `${phase}-deferred.findings.jsonl`;
    fs.writeFileSync(path.join(state.out, carried), earlier.map(r => JSON.stringify({ ...r, disposition: 'deferred' })).join('\n') + '\n');
    state.artifacts[carried] = { path: carried, sha256: sha256File(path.join(state.out, carried)) };
  }
  const open = rows.filter(r => !r.settled_by && !answered.has(r.id));
  const counts = Object.fromEntries(['Critical', 'High', 'Medium', 'Low', 'Informational'].map(s => [s, open.filter(r => r.severity === s).length]));
  const blockers = open.filter(r => r.severity === 'Critical' || r.urgent || r.user_challenge).map(r => r.id);
  const round = roundOf(state, phase);
  ps.deferred = { reason: o.reason, by: o.by, cause: o.cause, at, round, counts, ...(carried ? { carried_file: carried } : {}), blockers, open: open.length };
  const head = `DEFERRED: ${phase} closed accepted-with-findings at round ${round} (${o.reason}; by ${o.by}); open findings: ${severityText(counts)}; ${blockers.length ? `owner items: ${blockers.join(', ')}` : 'no Critical, urgent or user-challenge finding, so no owner item'}\n\n`;
  fs.writeFileSync(path.join(state.out, `${phase}-consensus.json`), JSON.stringify({ ...consensus, deferred: ps.deferred }, null, 2) + '\n');
  fs.writeFileSync(path.join(state.out, `${phase}-consensus.md`), head + (phase === 'harm' ? harmRecord(ps, current) : renderConsensus(consensus, current)));
  ps.consensus = { confirmed: consensus.confirmed, unverified: consensus.unverified, disagree: consensus.disagree, new: consensus.new, native_only: consensus.native_only, coverage: consensus.coverage, deferred: true };
  ps.closed_at = at;
  journalRow(state.out, { event: 'phase_deferred', phase, ...ps.deferred });
  lines.push(`PHASE_DEFERRED: ${phase} round=${round}/${roundCap(state, phase) ?? 'none'} by=${o.by} open=${open.length} (${severityText(counts)}) blockers=${blockers.join(',') || 'none'} reason=${JSON.stringify(o.reason)}`);
  return { lines, blockers };
}

/** The round-cap items: one per deferred phase, one per deferred blocker, one per revise that changed the plan after capped phases (not one per phase). */
function capItems(state: RunState, next: { d: () => string; uc: () => string }): GateItem[] {
  const items: GateItem[] = [];
  const push = (item: GateItem, ids: string) => items.push({ ...item, origin: ['cap', ids, optionHash(item.options)].join('|') });
  const reopen = (phase: string) => ({ key: 'b', text: `reopen ${phase} for one more round (an owner budget raise${phase === 'eng' ? '' : '; Eng reruns last'})`, changes_plan: false });
  for (const phase of state.phase_order) {
    const def = state.phases[phase]?.deferred;
    if (!def) continue;
    const rows: OpenRow[] = [...allPhaseRows(state, phase),
      ...(def.carried_file ? readJsonl(path.join(state.out, def.carried_file)).rows as unknown as OpenRow[] : [])];
    if (phase === 'harm' && state.phases.harm?.native?.status !== 'completed') {
      push({ id: next.d(), title: `Nobody read this plan for the harm it names: ${(state.phases.harm?.harms ?? []).join('; ')} (${def.reason})`,
        kind: 'approval', recommended: 'b', recommended_basis: 'this harm stays done if the plan is wrong', phase, cap: { phase, kind: 'deferred' }, item_class: 'cap_deferred', why: `the one reader for it did not run (${def.by})`, cost: 'b starts one reader, on that harm only',
        options: [{ key: 'a', text: 'go ahead without that read (you accept the risk)', changes_plan: false }, { key: 'b', text: 'have one reader check that harm first', changes_plan: false }] }, 'deferred-harm');
      continue;
    }
    push({ id: next.d(), title: `${phase} closed accepted-with-findings at round ${def.round} (${def.reason}): ${def.open} open finding(s), ${severityText(def.counts)}, carried into tasks.jsonl`,
      kind: 'auto', recommended: 'a', phase, cap: { phase, kind: 'deferred' }, item_class: 'cap_deferred', why: `closed deferred by ${def.by}`, cost: `b grants ${phase} one more round`,
      options: [{ key: 'a', text: 'accept with findings, deferred to the build', changes_plan: false }, reopen(phase)] }, `deferred-${phase}`);
    for (const id of def.blockers) {
      const f = rows.find(r => r.id === id);
      if (!f) continue;
      const risk = f.severity === 'Critical' || f.urgent;
      push({ id: next.uc(), title: `${f.severity}${f.urgent ? ' urgent' : ''}${f.user_challenge ? ' user challenge' : ''} left open when ${phase} closed deferred: ${f.title} [${id}]`,
        kind: 'approval', recommended: risk ? 'b' : 'a', recommended_basis: risk ? 'an open Critical or urgent finding' : 'plan direction; a user challenge', phase, cap: { phase, kind: 'blocker', ref: id }, item_class: 'cap_blocker',
        why: `${phase} closed deferred (${def.reason}) with this finding open; only you can accept it`,
        options: [{ key: 'a', text: 'carry it into the build as a blocking task (you accept the risk)', changes_plan: false }, reopen(phase)] }, id);
    }
  }
  const byRevise = new Map<number, ReturnType<typeof pendingDeltas>>();
  for (const d of pendingDeltas(state)) byRevise.set(d.k, [...(byRevise.get(d.k) ?? []), d]);
  for (const [k, deltas] of byRevise) {
    const delta = deltas[0]!;
    const phases = deltas.map(d => d.phase).join(' and ');
    push({ id: next.uc(), title: `plan changed after the ${phases} cap: unreviewed delta (+${delta.added} -${delta.removed} lines, ${delta.old_plan_sha256.slice(0, 12)} -> ${delta.new_plan_sha256.slice(0, 12)})`,
      kind: 'approval', recommended: 'a', recommended_basis: 'the run budget; the delta is reviewed during the build', phase: delta.phase, cap: { phase: delta.phase, kind: 'delta', ref: String(k), phases: deltas.map(d => d.phase) }, item_class: 'cap_delta',
      why: `revise v${k} changed the plan after ${deltas.map(d => `${d.phase} used round ${d.round} of ${d.cap}`).join(' and ')}, so no phase reviewed it`,
      options: [{ key: 'a', text: 'accept the unreviewed delta into the approved plan', changes_plan: false },
        { key: 'b', text: `reopen ${phases} for one more round (an owner budget raise${deltas.every(d => d.phase === 'eng') ? '' : '; Eng reruns last'})`, changes_plan: false }] }, `delta-${k}`);
  }
  return items;
}

// ---------------------------------------------------------------------------
// the gate list
// ---------------------------------------------------------------------------
const CONTENT_SCOPE: Record<string, string> = { ceo: 'scope', design: 'design', dx: 'dx', eng: 'arch' };
const optionHash = (options: GateOption[]) => createHash('sha256').update(JSON.stringify(options.map(o => [o.key, o.text]))).digest('hex').slice(0, 16);
const KEEP = (text: string): GateOption => ({ key: 'a', text, changes_plan: false });


/**
 * A user challenge both voices raised recommends the change only with an
 * explicit, coherent shared proposal: the finding reconciled `confirmed`,
 * both name the same `changes`, and either the parent's reconcile override
 * states one proposal for both or both voices wrote the same remedy. Title
 * similarity and file:line proximity only associate the findings; anything
 * weaker keeps the plan's direction, and the basis says why. Option b shows
 * the remedies verbatim.
 */
export function challengeDefault(row: ReconciliationRow, n: FindingRow | undefined, o: FindingRow): { recommended: 'a' | 'b'; basis: string; text: string } {
  const nf = n as (FindingRow & { changes?: string }) | undefined, of = o as FindingRow & { changes?: string };
  const remedies = row.proposal ? ` (shared proposal: ${row.proposal})`
    : nf?.resolution || of.resolution ? ` (native: ${nf?.resolution ?? 'no remedy stated'}; outside: ${of.resolution ?? 'no remedy stated'})` : '';
  const text = `accept the change both reviewers recommend${remedies}`;
  const keep = (basis: string) => ({ recommended: 'a' as const, basis: `plan direction; ${basis}`, text });
  if (row.disposition === 'unverified') return keep(row.resolution.startsWith('same title, a remedy is missing') ? 'a remedy is missing' : row.resolution.startsWith('same title') ? 'remedies differ; no shared proposal' : 'same location, agreement unverified');
  if (row.disposition !== 'confirmed') return keep('voices disagree');
  if (!nf?.changes || !of.changes) return keep('no shared changes value');
  if (nf.changes !== of.changes) return keep('voices name different changes');
  if (row.proposal) return { recommended: 'b', basis: 'both voices; shared proposal', text };
  if (!nf.resolution || !of.resolution) return keep('a remedy is missing');
  if (remedyKey(nf.resolution) !== remedyKey(of.resolution)) return keep('remedies differ; no shared proposal');
  return { recommended: 'b', basis: 'both voices; same remedy', text };
}

/** A rerun challenge naming no scope, cost or direction: the agent's own decision, recorded, reopening nothing. */
function agentDecision(id: string, title: string, phase: string, why: string): GateItem {
  return { id, title, kind: 'auto', recommended: 'a', phase, reopens: false, item_class: 'agent', why: `${why}; it names no scope, cost or direction change, so on a rerun it is the agent's decision`,
    cost: 'agent decision; b is recorded, no phase reruns', options: [KEEP('keep your direction'), { key: 'b', text: 'accept the change (agent decision; no phase reruns)', changes_plan: false }] };
}



function priorArtForkItems(state: RunState, nextD: () => string): GateItem[] {
  const rt = state.prior_art_runtime;
  if (!rt?.stop_reason || rt.stop_reason === 'decision_invariant') return [];
  const forks = (rt.gate_forks_d ?? []).map(f => String(f).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 200)).filter(Boolean);
  if (!forks.length) return [];
  const forkHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
  return forks.map(fork => {
    const options: GateOption[] = [
      { key: 'a', text: 'keep the plan as it is and leave this question open', changes_plan: false },
      { key: 'b', text: `answer it before building: ${fork}`, changes_plan: true },
    ];
    return {
      id: nextD(), title: `Research question still open: ${fork}`, kind: 'approval', recommended: 'a', changes: 'direction',
      ...(state.direct ? {} : { phase: state.phase_order[0] ?? 'eng' }), item_class: 'proposal', cost: 'b revises the plan before building',
      why: `Research stopped at its limit (${stopReason(rt)}) before this was settled.`,
      options, origin: ['prior-art', 'fork', forkHash(fork), optionHash(options)].join('|'),
    };
  });
}

export function buildGate(state: RunState, gateRev: number): GateList {
  const items: GateItem[] = [];
  let d = 0, uc = 0;
  const owner = ownerContext(state);
  const quoted = owner.words.status !== 'none';
  const kept: string[] = [];
  const keptIds: string[] = [];
  const narrowed: ChallengeRow[] = [];
  const approved = ownerApprovedEarlier(readDecisions(state.out), gateRev);
  const add = ({ idKind, key, basis, ...item }: NewItem, origin: (options: GateOption[]) => string): string => {
    const id = idKind === 'uc' ? `uc${++uc}` : `d${++d}`;
    items.push({ id, ...item, origin: origin(item.options) });
    return id;
  };
  for (const phase of state.phase_order) {
    const ps = state.phases[phase];
    if (!ps?.closed_at || ps.deferred) continue;
    const consensus = JSON.parse(fs.readFileSync(path.join(state.out, `${phase}-consensus.json`), 'utf8')) as ConsensusRecord;
    const native = voiceRows(state, phase, 'native');
    const outside = voiceRows(state, phase, 'outside');
    const seat2 = voiceRows(state, phase, 'seat-2');
    const allRows = [...native, ...outside, ...seat2];
    const byId = new Map(allRows.map(f => [f.id, f]));
    const reran = gateRev > 1 && state.history.some(h => h.event === 'reopened' && h.phase === phase);
    const origin = (ids: string, options: GateOption[]) => [phase, ids, ps.closed_at, ps.snapshot, optionHash(options)].join('|');
    const push = (item: GateItem, ids: string, tag?: string) => items.push({ ...item, origin: [origin(ids, item.options), ...(tag ? [tag] : [])].join('|') });
    const challenged = new Set<string>();
    const twins = new Map(consensus.rows.filter(r => sameProblem(r) && (r.disposition === 'confirmed' || r.disposition === 'unverified')).map(r => [r.native_id!, r.outside_id]));
    const clusterById = new Map<string, CrossfireCluster>();
    for (const c of consensus.clusters ?? []) for (const m of c.members) clusterById.set(m.id, c);
    const carried = openEarlier(state, phase, allRows) as ChallengeRow[];
    for (const f of carried) byId.set(f.id, f);
    const propose = (rows: ChallengeRow[], fromEarlier = false, verifiedDefense?: { seat: string; title: string; ref: string }) => {
      rows.forEach(r => challenged.add(r.id));
      add(proposalItem(owner, phase, rows, { carried: fromEarlier, approved, verifiedDefense }), options => [origin(rows.map(r => r.id).join('+'), options), ...(blockingProposal(rows) ? [FINDING_ORIGIN] : [])].join('|'));
    };
    const hasCluster2 = (id?: string | null) => hasCluster2Challenge(id, clusterById, byId, challenged, r => Boolean(narrowedQuoteOf(owner, r as ChallengeRow)));
    const needsOwnerDis = (r: FindingRow, cr = r as ChallengeRow) => Boolean((cr.user_challenge && directionIsOwners(owner, [cr])) || (quoted && (cr.changes || cr.user_challenge) && !ownerQuoteOf(owner, cr) && !(approved && !!cr.changes && SETTLEABLE_CHANGES.includes(cr.changes))));
    for (const row of consensus.rows) {
      const o = byId.get(row.outside_id)! as FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string };
      if (o.settled_by) continue;
      const n = ((row.native_id ? byId.get(row.native_id) : undefined) as (FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string }) | undefined);
      if (n?.settled_by) continue;
      const skipQuotePeer = (r: FindingRow, base: FindingRow[]) => Boolean(narrowedQuoteOf(owner, r as ChallengeRow) || (quoted && ownerQuoteOf(owner, r as ChallengeRow) && !directionIsOwners(owner, base as ChallengeRow[])));
      if (o.user_challenge && n?.user_challenge && !challenged.has(n.id) && !challenged.has(o.id) && !narrowedQuoteOf(owner, n) && !narrowedQuoteOf(owner, o) && row.disposition !== 'new' && row.basis !== 'file') {
        const extraIds = new Set([...(clusterById.get(n.id)?.members ?? []), ...(clusterById.get(o.id)?.members ?? [])].map(m => m.id));
        const extras = [...extraIds].map(id => byId.get(id) as ChallengeRow | undefined).filter((m): m is ChallengeRow => Boolean(m && m.id !== n.id && m.id !== o.id && m.user_challenge && !m.settled_by && !challenged.has(m.id) && !skipQuotePeer(m, [n, o])));
        const { rows: allCh, verifiedChallenger, verifiedDefender, opposingNote } = resolveChallengeCluster([clusterById.get(n.id), clusterById.get(o.id)], [n, o, ...extras], byId, challenged, skipQuotePeer);
        const defended = Boolean(verifiedDefender && !verifiedChallenger);
        if (!directionIsOwners(owner, allCh)) { propose(allCh, false, defended ? { seat: verifiedDefender!.row.voice, title: verifiedDefender!.row.title, ref: verifiedDefender!.ref } : undefined); continue; }
        allCh.forEach(m => challenged.add(m.id));
        const chIds = allCh.map(m => m.id).join('+'), title = `${n.title} [${allCh.map(m => m.id).join(' + ')}]`;
        if (reran && allCh.every(m => !m.changes)) { push(agentDecision(`d${++d}`, title, phase, 'both voices recommend changing your stated direction'), chIds); continue; }
        const def = defended
          ? { recommended: 'a' as const, basis: `verified evidence defends plan (${verifiedDefender!.ref})`, text: challengeDefault(row, n, o).text }
          : verifiedChallenger?.row.resolution
          ? { recommended: 'b' as const, basis: `verified evidence (${verifiedChallenger.ref})`, text: `accept the change (${verifiedChallenger.row.resolution})` }
          : challengeDefault(row, n, o);
        if (!quoted && def.recommended === 'a') { kept.push(`uc${uc + 1}`); keptIds.push(...allCh.map(m => m.id)); }
        const keepOpt = KEEP(defended ? `keep your direction (verified by ${verifiedDefender!.row.voice}: ${verifiedDefender!.row.title})` : 'keep your direction (the plan as reviewed)');
        const oppTail = defended ? `; verified defense (${verifiedDefender!.row.voice}): ${verifiedDefender!.row.title}` : opposingNote ? `; opposing view: ${opposingNote}` : '';
        push({ id: `uc${++uc}`, title, kind: 'approval', recommended: def.recommended, recommended_basis: def.basis, phase, item_class: 'challenge2', ...(heaviestChanges(allCh) ? { changes: heaviestChanges(allCh) } : {}),
          why: `both voices recommend changing your stated direction; blind spot: ${o.title}; cost if wrong: ${o.resolution ?? n.resolution ?? 'unstated'}${oppTail}`,
          options: [keepOpt, { key: 'b', text: def.text, changes_plan: true }] }, chIds);
        continue;
      }
      if (row.disposition === 'disagree' && n && !challenged.has(n.id) && !challenged.has(o.id) && !narrowedQuoteOf(owner, n) && !narrowedQuoteOf(owner, o) && !hasCluster2(n.id) && !hasCluster2(o.id)) {
        challenged.add(o.id); challenged.add(n.id);
        const dis = buildDisagreeItem({ nextD: () => `d${++d}`, nextUc: () => `uc${++uc}`, isNarrowed: r => Boolean(narrowedQuoteOf(owner, r as ChallengeRow)), needsOwnerApproval: needsOwnerDis, heaviestChanges: rs => heaviestChanges(rs as ChallengeRow[]), phase, row, n, o, clusterById, challenged, byId });
        push(dis.item, dis.ids);
      }
    }
    emitClusterChallenges(consensus.clusters, { phase, reran, quoted, byId, challenged, kept, keptIds, directionIsOwners: rs => directionIsOwners(owner, rs as ChallengeRow[]), isNarrowed: r => Boolean(narrowedQuoteOf(owner, r as ChallengeRow)), skipPeer: (r, base) => Boolean(narrowedQuoteOf(owner, r as ChallengeRow) || (quoted && ownerQuoteOf(owner, r as ChallengeRow) && !directionIsOwners(owner, base as ChallengeRow[]))), heaviestChanges: rs => heaviestChanges(rs as ChallengeRow[]), nextD: () => `d${++d}`, nextUc: () => `uc${++uc}`, agentDecision, push, propose: (rs, vd) => propose(rs as ChallengeRow[], false, vd) });
    emitClusterDisagrees(consensus.clusters, { phase, byId, challenged, isNarrowed: r => Boolean(narrowedQuoteOf(owner, r as ChallengeRow)), needsOwnerApproval: needsOwnerDis, heaviestChanges: rs => heaviestChanges(rs as ChallengeRow[]), nextD: () => `d${++d}`, nextUc: () => `uc${++uc}`, push });
    for (const f of [...allRows, ...carried] as ChallengeRow[]) {
      if (challenged.has(f.id) || f.settled_by) continue;
      const peers = clusterPeersOf(f, byId, twins, clusterById, challenged);
      const narrows = narrowedQuoteOf(owner, f) ?? peers.map(p => narrowedQuoteOf(owner, p)).find(Boolean);
      if (narrows) {
        const rows = [f, ...peers.filter(p => !p.narrows_quote || p.narrows_quote === narrows.n)];
        rows.forEach(r => challenged.add(r.id));
        if (!(narrows.line?.kind === 'ruled_out' && owner.ruled.has(narrows.n))) { narrowed.push(...rows.map(r => ({ ...r, narrows_quote: narrows.n }))); continue; }
        const ids = rows.map(r => r.id);
        push({ id: `d${++d}`, title: `${f.title} [${ids.join(' + ')}]`, kind: 'auto', recommended: 'a', phase, item_class: 'challenge1', ...(heaviestChanges(rows) ? { changes: heaviestChanges(rows) } : {}),
          why: `${rows.map(r => r.voice).join(' + ')} say${rows.length > 1 ? '' : 's'} the plan does less than your words “${narrows.text}”, but ${lineText({ ...narrows, ruling_verified: true })}`,
          cost: `b reopens ${phase}${phase === 'eng' ? '' : ' and eng'}`, options: [KEEP('keep your ruling'), { key: 'b', text: 'accept the change', changes_plan: true }] }, ids.join('+'), RULING_ORIGIN);
        continue;
      }
      if (quoted && (f.changes || f.user_challenge) && !ownerQuoteOf(owner, f)) {
        const prep = prepareSingleProposal(f, peers.filter(p => !ownerQuoteOf(owner, p) && !narrowedQuoteOf(owner, p)), clusterById, byId, challenged);
        propose(prep.rows, carried.includes(f), prep.verifiedDefense);
        continue;
      }
      if (!f.user_challenge || !directionIsOwners(owner, [f])) continue;
      const ch1 = resolveChallenge1Context(f, peers, clusterById, byId, challenged);
      const ids = ch1.rows.map(r => r.id), idTag = ids.join(' + '), idOrigin = ids.join('+'), chg = heaviestChanges(ch1.rows);
      const why = `${ch1.whyLead}${carried.includes(f) ? '; raised in an earlier round and still open' : ''}${ch1.whyTail}`;
      if (reran && ch1.rows.every(r => !r.changes)) { push(agentDecision(`d${++d}`, `${f.title} [${idTag}]`, phase, why), idOrigin); continue; }
      const ch1Id = ch1.recommended === 'b' ? `uc${++uc}` : `d${++d}`;
      const ch1Kind = ch1.recommended === 'b' ? 'approval' as const : 'auto' as const;
      if (!quoted && ch1.recommended === 'a') { kept.push(ch1Id); keptIds.push(...ids); }
      push({ id: ch1Id, title: `${f.title} [${idTag}]`, kind: ch1Kind, recommended: ch1.recommended, ...(ch1.basis ? { recommended_basis: ch1.basis } : {}), phase, item_class: 'challenge1', why, ...(chg ? { changes: chg } : {}),
        cost: `b reopens ${phase}${phase === 'eng' ? '' : ' and eng'}`, options: [KEEP('keep your direction'), { key: 'b', text: ch1.acceptText, changes_plan: true }] }, idOrigin);
    }
    // An open Critical or High finding the items above do not cover: rec applies its fix to the plan. An earlier round's
    // finding or disagree item nobody answered (a pre-owner revise archived its gate) comes back in the shape it was asked.
    const groups = groupPhaseFindings(allRows, byId, twins, clusterById);
    const stillOpen = '; raised in an earlier round and still open (the plan was revised before its gate was answered)';
    for (const g of carriedFindings(state, phase, allRows)) {
      if (g.answered || g.rows.some(r => challenged.has(r.id))) continue;
      const carriedDis = g.item_class === 'disagree' ? carriedDisagreeItem({ id: `d${d + 1}`, phase, rows: g.rows, stillOpen }) : null;
      if (!carriedDis) { groups.push({ rows: g.rows, earlier: true }); continue; }
      d++;
      push(carriedDis.item, carriedDis.ids);
    }
    for (const { rows, earlier, cluster, clusters } of groups) {
      const open = (rows as Array<FindingRow & { user_challenge?: boolean; settled_by?: string }>).filter(g => !challenged.has(g.id) && !(g.user_challenge && directionIsOwners(owner, [g])) && !g.settled_by);
      if (!open.length) continue;
      const { primary: f, severity, fixes, evBasis, dissentNote } = resolveFindingGroup(open, cluster, clusters);
      if (!severity) continue;
      const ids = open.map(g => g.id);
      push({ id: `d${++d}`, title: `${severity}: ${f.title} [${ids.join(' + ')}]`, kind: 'auto', recommended: 'a', ...(evBasis ? { recommended_basis: evBasis } : {}), phase, item_class: 'finding', finding: ids,
        why: `an open ${severity} finding (${open.map(g => g.voice).join(' + ')}); rec applies its fix to the plan${dissentNote}${earlier ? stillOpen : ''}`, cost: `a reopens ${phase}${phase === 'eng' ? '' : ' and eng'} once the plan is revised`,
        options: [{ key: 'a', text: `apply the fix to the plan: ${fixes.length ? fixes.join('; ') : `resolve "${f.title}"`}`, changes_plan: true }, { key: 'b', text: 'carry it into the build as a blocking task (no plan change)', changes_plan: false }] }, ids.join('+'), FINDING_ORIGIN);
    }
  }
  items.push(...capItems(state, { d: () => `d${++d}`, uc: () => `uc${++uc}` }), ...crossfireCoverageItems(state, () => `uc${++uc}`), ...priorArtForkItems(state, () => `d${++d}`));
  if (!quoted && kept.length) add(confirmDirectionItem(kept), options => ['owner', 'confirm-direction', optionHash(options), keptIds.join('+')].join('|'));
  const settles = (key: string) => narrowed.filter(f => key === `quote:${narrowedQuoteOf(owner, f)!.n}`);
  const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
  for (const item of dayOneItems(owner, narrowed)) {
    const found = settles(item.key);
    add(item, options => ['owner', [item.key, ...found.map(f => f.id)].join('+'), optionHash(options), hash(item.title), ...(item.basis ? [`basis=${hash(item.basis)}`] : []), ...(blockingProposal(found) ? [FINDING_ORIGIN] : [])].join('|'));
  }
  if (state.direct) for (const item of items) if (item.cost) item.cost = 'a change to the plan starts no new reviewer';
  items.push(planApproval(state, items));
  const whatChanged = buildGateWhatChanged(state);
  const list: GateList = { schema_version: 1, run: state.run, gate_rev: gateRev, items, title: '/autoplan final approval gate', rec_rev: 0, rec_hash_v: 2,
    ...(quoted ? { owner_words: gateOwnerWords(owner) } : {}), ...(owner.firstVersion ? { first_version: true } : {}),
    ...(whatChanged ? { what_changed: whatChanged } : {}),
    ...(state.direct ? { disclosures: withResearchGaps(state, readDisclosures(fs.readFileSync(state.active_plan, 'utf8'), path.basename(state.plan_input ?? state.active_plan))), review: reviewStatement(state) } : {}),
    ...(fs.existsSync(state.active_plan) ? { eli5: buildEli5(fs.readFileSync(state.active_plan, 'utf8'), state.active_plan) } : {}) };
  const problems = validateGateList(list);
  if (problems.length) throw new Error(`gate list invalid: ${problems.join('; ')}`);
  return list;
}

/** The p1 plan-approval item: recommends `b` when any item's recommendation changes the plan, with PLAN_REALITY flags. */
function planApproval(state: RunState, items: GateItem[]): GateItem {
  const changes = items.filter(i => i.id !== 'p1' && i.options.find(o => o.key === i.recommended)?.changes_plan).map(i => `${i.id}${i.recommended}`);
  const planFile = fs.existsSync(state.plan_source) ? state.plan_source : state.active_plan;
  const flags = vaguePlanTerms(fs.readFileSync(planFile, 'utf8')).map(v => `PLAN_REALITY ${JSON.stringify(v.phrase)} has no number, arm list or rule body (${path.basename(state.plan_input ?? planFile)}:${v.line}: ${v.text.length > 120 ? `${v.text.slice(0, 117)}...` : v.text}) (report only)`);
  return { id: 'p1', title: 'Plan approval', kind: 'approval', recommended: changes.length ? 'b' : 'a', item_class: 'p1', ...(flags.length ? { flags } : {}),
    options: [{ key: 'a', text: 'approve as-is' }, ...(state.direct && !items.some(i => i.id !== 'p1') ? [] : [{ key: 'b', text: changes.length ? `approve with the recommended changes: ${changes.join(', ')}` : 'approve with the overrides above' }]),
      { key: 'c', text: state.direct ? 'ask questions first (nothing is approved yet)' : 'interrogate (ask questions; stays pending)' },
      ...(state.direct ? [] : [{ key: 'd', text: `rerun every phase on the current plan, Eng last (to review an edited plan instead: gstack-autoplan revise --out ${state.out} --plan <file>)` }]), { key: 'e', text: 'reject' }] };
}

/**
 * `gstack-autoplan recommend`: the relaying parent sets one item's recommendation before relay, with its basis and
 * provenance. The plan-approval item and decisions.jsonl follow, and `rec_rev` bumps so a `rec` rendered earlier is
 * refused (GATE_REC_STALE) until the gate is rendered and relayed again.
 */
export function recommendGate(state: RunState, gateRev: number, itemId: string, option: string, basis: string, by: string): string[] {
  const gateFile = path.join(state.out, 'gate.json');
  if (state.status !== 'gate_pending' || !fs.existsSync(gateFile)) throw new RunError('PHASE_NOT_AWAITING', `run is ${state.status}, not gate_pending`, 3);
  const list = JSON.parse(fs.readFileSync(gateFile, 'utf8')) as GateList;
  if (gateRev !== list.gate_rev) throw new RunError('GATE_REV_STALE', `--gate-rev ${gateRev}, current gate_rev=${list.gate_rev}`, 3);
  const item = list.items.find(i => i.id === itemId);
  if (!item || item.id === 'p1' || !item.options.some(o => o.key === option)) throw new RunError('GATE_REPLY_UNPARSED', `${itemId}${option} names no item option a recommendation can take (p1 follows the items)`);
  Object.assign(item, { recommended: option, recommended_basis: basis, recommended_by: by });
  const p1 = planApproval(state, list.items);
  list.items = list.items.map(i => (i.id === 'p1' ? p1 : i));
  list.rec_rev = (list.rec_rev ?? 0) + 1;
  list.rec_hash_v = 2;
  fs.writeFileSync(gateFile, JSON.stringify(list, null, 2) + '\n');
  const updated = new Map([item, p1].map(i => [decisionId(list.run, gateRev, i.id), i]));
  writeDecisions(state.out, readDecisions(state.out).map(r => {
    const i = updated.get(r.id);
    if (!i) return r;
    return { ...r, recommended: i.recommended, ...(i.kind === 'auto' ? { default_if_unanswered: autoDefault(i) } : {}), ...(i.recommended_basis ? { recommended_basis: i.recommended_basis } : {}), ...(i.recommended_by ? { recommended_by: i.recommended_by } : {}) };
  }));
  const hash = recHash(list);
  journalRow(state.out, { event: 'recommended', gate_rev: gateRev, item: itemId, option, basis, by, rec_rev: list.rec_rev, rec_hash: hash });
  exportRun(state);
  return [`RECOMMENDED: ${itemId}${option} by=${by} basis=${JSON.stringify(basis)} p1=${p1.recommended} rec_hash=${hash}`,
    `RELAY: gstack-gate render ${gateFile} --all (a rec rendered before this is refused; answer with --rec-hash ${hash})`,
    ...[capyRelayLine(state.out)].filter((l): l is string => !!l)];
}

/** The gate list the owner last answered: gate.json, or its archive (`gate.r<rev>[.v<k>].json`) once a reopen moved it. */
export function previousGate(out: string, rev: number): GateList | undefined {
  if (rev < 1) return undefined;
  const re = new RegExp(`^gate\\.r${rev}(?:\\.v(\\d+))?\\.json$`);
  const archived = fs.readdirSync(out).map(f => [f, re.exec(f)] as const).filter(([, m]) => m).sort((a, b) => Number(b[1]![1] ?? 1) - Number(a[1]![1] ?? 1)).map(([f]) => f);
  for (const name of ['gate.json', ...archived]) {
    const file = path.join(out, name);
    if (!fs.existsSync(file)) continue;
    const list = JSON.parse(fs.readFileSync(file, 'utf8')) as GateList;
    if (list.gate_rev === rev) return list;
  }
  return undefined;
}

/**
 * Every phase closed: write the gate list, decisions, tasks and the exported files; the run ends gate_pending. Unchanged
 * answered proposals carry forward, and a later revision that asks nothing new carries the owner's last answer
 * (lib/autoplan-carry.ts; its lines are on `carryLines(state)`).
 */
export function finishGate(state: RunState): GateList {
  const gateRev = (state.gate_rev ?? 0) + 1;
  const gateFile = path.join(state.out, 'gate.json');
  const prev = previousGate(state.out, state.gate_rev ?? 0);
  const freshStats = dispatchStats(state.out);
  state.dispatches = freshStats.dispatches;
  state.est_input_tokens = freshStats.est_input_tokens;
  const list = buildGate(state, gateRev);
  const kept = readDecisions(state.out).filter(r => r.gate_rev !== gateRev);
  const answered = new Map(kept.filter(r => r.origin && r.chosen != null && r.status !== 'pending').map(r => [r.origin!, r]));
  const sources = new Map<string, DecisionRow>();
  for (const item of list.items) {
    const exact = item.origin && !item.origin.includes('|basis=') ? answered.get(item.origin) : undefined;
    const prev = exact ?? ownerSettled(kept, gateRev, item);
    if (!prev || !item.options.some(o => o.key === prev.chosen)) continue;
    if ((item.item_class === 'coverage' || item.cap) && prev.chosen === 'b') continue;
    if (item.kind === 'approval' && [prev, kept.find(r => r.id === prev.carried_from)].some(r => r && agentWords(r))) continue;
    item.carried = { from: prev.carried_from ?? prev.id, chosen: prev.chosen!, gate_rev: prev.gate_rev };
    sources.set(item.id, prev);
  }
  fs.writeFileSync(gateFile, JSON.stringify(list, null, 2) + '\n');
  const rows = decisionRows(list).map(row => {
    const item = list.items.find(i => decisionId(list.run, gateRev, i.id) === row.id)!;
    const prev = sources.get(item.id);
    if (!item.carried || !prev) return row;
    return { ...row, chosen: item.carried.chosen, status: item.carried.chosen === item.recommended ? 'approved' as const : 'overridden' as const,
      answered_at: prev.answered_at, reply: prev.reply, carried_from: item.carried.from, ...(prev.chosen_text ? { chosen_text: prev.chosen_text } : {}) };
  });
  writeDecisions(state.out, [...kept, ...rows]);
  state.gate_rev = gateRev;
  state.status = 'gate_pending';
  state.gate = { rev: gateRev, items: list.items.length, written_at: now() };
  exportRun(state);
  journalRow(state.out, { event: 'gate_written', gate_rev: gateRev, items: list.items.length, carried: list.items.filter(i => i.carried).map(i => i.id), ...gateEvidence(state, gateRev) });
  if (!state.direct) evaluateCarry(state, prev, list);
  return list;
}

// ---------------------------------------------------------------------------
// answer
// ---------------------------------------------------------------------------
export interface AnswerResult { state: RunState; applied: boolean; pending: string[]; reopened: Phase[]; outcome: 'complete' | 'gate_pending' | 'reopened' | 'rejected' | 'amend_pending'; lines: string[] }
export interface AnswerOptions {
  /** The rec_hash of the render the owner saw; required for a `rec` reply once `recommend` changed the gate. */
  recHash?: string;
  /** The owner's verbatim words; required for every `--by agent:<id>` answer. */
  ownerReply?: string;
  /** `agent:<id>` when those words are the answering agent's own: recorded as `answer_words`/`words_by`, never as `owner_reply`, and never carried. */
  wordsBy?: string;
  /** A whole-gate carry (lib/autoplan-carry.ts): the earlier p1 decision and the owner's words it reuses. Replaces ownerReply and its re-parse. */
  carry?: { from: string; gate_rev: number; words: string; by?: string; reason: string };
}

/** How an accepted plan change is discharged: a packaging/ordering change settles without a plan edit. */
export function applyGuidance(a: Pick<Amendment, 'changes' | 'item'>): string {
  return a.changes && SETTLEABLE_CHANGES.includes(a.changes) ? `no plan edit needed: revise --settle ${a.item}` : 'edit the plan, then revise';
}

/** The revise steps that discharge the pending amendments: settle the packaging/ordering changes first, then edit for the rest. */
export function amendmentSteps(state: RunState, out: string): string {
  const pending = (state.amendments ?? []).filter(a => a.status === 'pending');
  const settle = pending.filter(a => applyGuidance(a).startsWith('no plan edit')).map(a => a.item ?? a.decision);
  const edit = pending.filter(a => !applyGuidance(a).startsWith('no plan edit')).map(a => a.decision);
  return [settle.length ? `gstack-autoplan revise --out ${out} --settle ${settle.join(',')}` : '',
    edit.length ? `edit the plan, then gstack-autoplan revise --out ${out} --plan ${state.plan_input ?? state.plan_source} --incorporates ${edit.join(',')}` : ''].filter(Boolean).join('; then ');
}

/** The owner's words must not contradict the relayed tokens: when they parse, both must resolve to the same choices. Returns the owner's parse. */
function checkOwnerReply(list: GateList, gateRev: number, prior: Record<string, string>, relayed: ParsedReply, ownerReply: string): ParsedReply {
  const owner = parseReply(ownerReply, list, gateRev, prior);
  if (owner.incomplete) {
    throw new RunError('GATE_REPLY_UNPARSED', `the owner's reply ${JSON.stringify(ownerReply)} has an ${parseReplyDetail(owner)}; nothing was applied`);
  }
  if (!owner.valid) return owner;
  const choices = (p: ParsedReply) => JSON.stringify(p.choices.map(c => [c.id, c.chosen]).sort());
  if (choices(owner) !== choices(relayed) || owner.pending.join() !== relayed.pending.join()) {
    throw new RunError('GATE_OWNER_REPLY_MISMATCH', `the owner's reply ${JSON.stringify(ownerReply)} resolves to ${owner.choices.map(c => `${c.id}${c.chosen}`).join(' ')}${owner.pending.length ? ` (pending ${owner.pending.join(',')})` : ''}; the relayed reply resolves to ${relayed.choices.map(c => `${c.id}${c.chosen}`).join(' ')}${relayed.pending.length ? ` (pending ${relayed.pending.join(',')})` : ''}`, 3);
  }
  return owner;
}

/**
 * Apply one reply. Earlier answers at this revision stand unless named again;
 * the gate stays pending until every approval settles. A chosen option with
 * `changes_plan` is an accepted plan change: it prints `APPLY:` and becomes a
 * pending amendment (status `amend_pending`); nothing reopens here. `revise`
 * reopens exactly the phases whose reviewed plan changed, and `revise
 * --settle` discharges a packaging/ordering change without an edit.
 */
export function answerGate(state: RunState, gateRev: number, reply: string, answeredBy?: string, o: AnswerOptions = {}): AnswerResult {
  const gateFile = path.join(state.out, 'gate.json');
  if (state.status !== 'gate_pending' || !fs.existsSync(gateFile)) throw new RunError('PHASE_NOT_AWAITING', `run is ${state.status}, not gate_pending`, 3);
  if (answeredBy !== undefined && !ANSWERED_BY_RE.test(answeredBy)) throw new RunError('ANSWER_BY_REQUIRED', `--by ${JSON.stringify(answeredBy)} is neither human nor agent:<id>`, 3);
  if (answeredBy === undefined && state.session_kind === 'unattended') throw new RunError('ANSWER_BY_REQUIRED', 'an unattended run records who answered; pass --by human or --by agent:<id>', 3);
  if (answeredBy?.startsWith('agent:') && o.ownerReply === undefined && !o.carry) throw new RunError('OWNER_REPLY_REQUIRED', `${answeredBy} relayed or decided this reply; pass the owner's words verbatim with --owner-reply "<text>" (or --owner-reply - / --owner-reply-file <path>)`, 3);
  const list = JSON.parse(fs.readFileSync(gateFile, 'utf8')) as GateList;
  const rows = readDecisions(state.out);
  const prior = Object.fromEntries(rows.filter(r => r.gate_rev === list.gate_rev && r.chosen != null && r.status !== 'pending' && r.label).map(r => [r.label!.toLowerCase(), r.chosen!]));
  const expected = expectedChoiceId(state.out, list, prior);
  const resolved = (text: string) => { const r = resolveGateReply(text, list, prior, expected); if (!r.ok) throw new RunError('CHOICE_ID_MISMATCH', choiceMismatch(r), 3); return r; };
  const resolve = (text: string) => resolved(text).reply;
  // A reply carrying this gate's choice id was copied from a page bound to these recommendations: it binds as --rec-hash does.
  if (o.recHash === undefined && [reply, o.ownerReply].some(t => t !== undefined && resolved(t).bound)) o = { ...o, recHash: recHash(list) };
  const parsed = parseReply(resolve(reply), list, gateRev, prior);
  if (parsed.error === 'GATE_REV_STALE') throw new RunError('GATE_REV_STALE', `reply names gate_rev=${gateRev}, current gate_rev=${list.gate_rev}`, 3);
  if (!parsed.valid) throw new RunError('GATE_REPLY_UNPARSED', parseReplyDetail(parsed));
  const currentHash = recHash(list);
  const legacy = list.rec_hash_v === undefined && o.recHash !== undefined && o.recHash === legacyRecHash(list);
  if (o.recHash !== undefined && o.recHash !== currentHash && !legacy) throw new RunError('GATE_REC_STALE', `--rec-hash ${o.recHash} is not this gate's: it was rendered before the recommendations changed, or for another run; current rec_hash=${currentHash} (run ${list.run})`, 3);
  const answeredHash = legacy ? o.recHash! : currentHash;
  if (parsed.mode === 'rec' && list.rec_rev === undefined && o.recHash === undefined) throw new RunError('GATE_REC_STALE', `this gate was written before \`rec\`/\`all\` took plan changes (gate.json has no rec_rev), so the owner saw a different meaning; render it again (gstack-gate render ${gateFile} --all), relay it, and answer with --rec-hash ${currentHash}, or reply with explicit <id><option> tokens`, 3);
  const takesRecs = parsed.mode === 'rec' || parsed.choices.some(c => c.id === 'p1' && c.chosen === 'b' && !c.prior);
  if (takesRecs && (list.rec_rev ?? 0) > 0 && o.recHash === undefined) throw new RunError('GATE_REC_STALE', `recommend changed this gate (rec_rev=${list.rec_rev}); \`rec\` and \`p1b\` take its recommendations, so pass --rec-hash from the render the owner saw (current rec_hash=${currentHash})`, 3);
  const ownerParsed = o.ownerReply !== undefined && !o.carry ? checkOwnerReply(list, gateRev, prior, parsed, resolve(o.ownerReply)) : undefined;
  const provenance = o.carry ? { owner_reply: o.carry.words, carried_gate_from: o.carry.from, carried_gate_rev: o.carry.gate_rev, carry_reason: o.carry.reason, ...(o.carry.by ? { carried_answered_by: o.carry.by } : {}) }
    : o.ownerReply !== undefined && o.wordsBy ? { answer_words: o.ownerReply, answer_words_parsed: ownerParsed!.valid, words_by: o.wordsBy }
    : o.ownerReply !== undefined ? { owner_reply: o.ownerReply, owner_reply_parsed: ownerParsed!.valid } : {};
  const agent = agentWords(provenance);
  const challenges = agent ? parsed.choices.filter(c => !c.prior && c.kind === 'approval' && c.id !== 'p1').map(c => c.id) : [];
  if (challenges.length) throw new RunError('OWNER_REPLY_REQUIRED', `${challenges.map(id => { const it = list.items.find(i => i.id === id)!; return `${id} is ${it.cap ? 'a round-cap approval' : it.item_class === 'coverage' ? 'a cross-family coverage approval' : 'a user challenge'} only the owner can settle`; }).join('; ')}, and this reply is in ${agent}'s own words (--words-by); relay the owner's words with --owner-reply "<text>" and no --words-by, or leave ${challenges.join(', ')} out of the reply; nothing was applied`, 3);
  const shape = o.carry || o.wordsBy ? undefined : replyShape(resolve(o.ownerReply ?? reply), list, ownerParsed ?? parsed);
  const itemOf = (id: string) => list.items.find(i => i.id === id)!;
  const optionOf = (c: GateChoice) => itemOf(c.id).options.find(o => o.key === c.chosen)!;
  const plan = parsed.choices.find(c => c.id === 'p1');
  const lines: string[] = o.carry ? [] : voidPendingCheck(state, `the owner answered gate_rev ${gateRev}`);
  const answeredAt = now();
  const owner = (r: DecisionRow): Partial<DecisionRow> => (shape && r.gate_rev === list.gate_rev && r.answered_at === answeredAt
    ? { owner_mode: shape.mode, owner_named: shape.named.has((r.label ?? '').toLowerCase()), rec_hash: answeredHash, answered_role: answeredBy?.startsWith('agent:') ? 'agent' : 'human' } : {});
  const record = (answered = parsed) => writeDecisions(state.out, applyReply(rows, answered, answeredAt, answeredBy, provenance).map(r => {
    const c = r.gate_rev === list.gate_rev && r.chosen && !r.chosen_text ? itemOf((r.label ?? '').toLowerCase())?.options.find(o => o.key === r.chosen) : undefined;
    return { ...(c ? { ...r, chosen_text: c.text } : r), ...owner(r) };
  }));
  if (!plan || parsed.pending.length) {
    // Approvals unanswered: record what was answered, but not an auto default that p1b would change (the final answer decides it).
    record({ ...parsed, choices: parsed.choices.filter(c => c.how !== 'auto_default' || c.chosen === itemOf(c.id).recommended) });
    const pending = parsed.pending.length ? parsed.pending : ['p1'];
    state.gate = { ...(state.gate ?? {}), last_reply: reply, pending };
    lines.push(`GATE_PENDING: ${pending.join(', ')} unanswered (${pendingHint(list, pending)})`);
    return { state, applied: true, pending, reopened: [], outcome: 'gate_pending', lines };
  }
  const proceeds = plan.chosen !== 'c' && plan.chosen !== 'e';
  const carried = (c: GateChoice) => itemOf(c.id).carried?.chosen === c.chosen;
  const changing = proceeds ? parsed.choices.filter(c => c.id !== 'p1' && !carried(c) && itemOf(c.id).reopens !== false && (optionOf(c).changes_plan ?? c.how === 'override')) : [];
  const tokens = (cs: GateChoice[]) => cs.map(c => `${c.id}${c.chosen}`);
  const overrides = parsed.choices.filter(c => c.id !== 'p1' && (c.how === 'override' || (c.how === 'auto_default' && c.chosen !== itemOf(c.id).recommended)));
  const reopenSet = new Set<Phase>(plan.chosen === 'd' ? state.phase_order : []);
  record();
  state.gate = { ...(state.gate ?? {}), answered_at: answeredAt, reply, gate_rev: gateRev, plan: plan.chosen, overrides: tokens(overrides), ...(answeredBy ? { answered_by: answeredBy } : {}), ...provenance };
  const answerClass = plan.chosen !== 'a' && plan.chosen !== 'b' ? `p1${plan.chosen}` : changing.length ? 'plan-changes' : overrides.length ? 'overrides' : 'as-recommended';
  journalRow(state.out, { event: 'answered', gate_rev: gateRev, reply, plan: plan.chosen, answer_class: answerClass, overrides: tokens(overrides), changes: tokens(changing), reopen: [...reopenSet], ...(answeredBy ? { answered_by: answeredBy } : {}), ...provenance });
  if (plan.chosen === 'c') {
    lines.push(`GATE_PENDING: interrogate recorded; the gate stays at gate_rev=${gateRev}`);
    return { state, applied: true, pending: ['p1'], reopened: [], outcome: 'gate_pending', lines };
  }
  if (plan.chosen === 'e') {
    state.status = 'incomplete';
    (state.deviations ??= []).push(`plan rejected by the owner at gate_rev ${gateRev}`);
    exportRun(state);
    lines.push('REJECTED: run.json.status=incomplete');
    return { state, applied: true, pending: [], reopened: [], outcome: 'rejected', lines };
  }
  lines.push(...applyCapChoices(state, parsed.choices.filter(c => !carried(c)).map(c => ({ item: itemOf(c.id), chosen: c.chosen })), reopenSet as Set<string>, answeredBy));
  const covHold = applyCoverageHoldChoices(state, parsed.choices.filter(c => !carried(c)).map(c => ({ item: itemOf(c.id), chosen: c.chosen })), reopenSet, answeredBy);
  lines.push(...covHold.lines);
  const coverageHold = covHold.held;
  const acceptedPlan = changing.length ? reviewHash(fs.readFileSync(state.active_plan, 'utf8')) : '';
  for (const c of changing) {
    const item = itemOf(c.id);
    const amendment: Amendment = { decision: decisionId(state.run, gateRev, c.id), title: item.title, chosen: c.chosen, text: optionOf(c).text, gate_rev: gateRev, status: 'pending', at: answeredAt,
      item: c.id, ...(item.changes ? { changes: item.changes } : {}), ...(item.phase ? { phase: item.phase } : {}), plan_sha256: acceptedPlan };
    (state.amendments ??= []).push(amendment);
    journalRow(state.out, { event: 'amendment_pending', decision: amendment.decision, gate_rev: gateRev, ...(item.changes ? { changes: item.changes } : {}) });
    lines.push(`APPLY: ${amendment.decision} ${item.title} -> ${amendment.text}; ${applyGuidance(amendment)}`);
  }
  if (reopenSet.size) {
    const reopened = state.phase_order.filter(p => reopenSet.has(p));
    const reason = coverageHold ? 'coverage_hold' : 'revise';
    reopenPhases(state, reopened, gateRev, `gate_rev ${gateRev}: ${reason}`);
    if (changing.length) state.status = 'amend_pending';
    lines.push(`REOPENED: ${reopened.join(',')} (Eng last) reason=${reason}`);
    const drift = driftLine(state, 'PLAN_SOURCE_CHANGED');
    if (drift) lines.push(drift);
    return { state, applied: true, pending: [], reopened, outcome: 'reopened', lines };
  }
  if (changing.length) {
    state.status = 'amend_pending';
    exportRun(state);
    lines.push(`AMEND_PENDING: ${changing.length} accepted change(s) not yet in the plan; nothing reopens until revise`);
    return { state, applied: true, pending: [], reopened: [], outcome: 'amend_pending', lines };
  }
  lines.push(...approve(state, answeredAt));
  const notes = overrides.filter(o => o.chosen !== keepDirection(itemOf(o.id)));
  lines.push(`APPROVED: gate_rev=${gateRev} ${notes.length ? `overrides=${tokens(notes).join(',')} (none change reviewed content)` : 'as-is'}`);
  return { state, applied: true, pending: [], reopened: [], outcome: 'complete', lines };
}

/** The run is approved: status complete, draft directions closed, files exported. */
export function approve(state: RunState, at: string): string[] {
  state.status = 'complete';
  const lines = closeDraftDirections(state, at.slice(0, 10));
  exportRun(state);
  return lines;
}

/** E3 phase-close operation: every `draft direction stands until the owner decides` line in the active plan becomes the decided option and date. */
export function closeDraftDirections(state: RunState, date: string): string[] {
  const loaded = loadBriefInputs(state.out);
  if ('error' in loaded) return [];
  const r = closeDraftDirectionsFile(state.active_plan, loaded.inputs, date);
  if (!r.rewrites.length) return [];
  journalRow(state.out, { event: 'draft_directions_closed', rewritten: r.rewrites.length - r.unresolved.length, unresolved: r.unresolved.map(u => u.line) });
  return [`DRAFT_DIRECTIONS: rewritten=${r.rewrites.length - r.unresolved.length} unresolved=${r.unresolved.length}`];
}

/** `<stem>.r<rev><ext>`, or `<stem>.r<rev>.v<k><ext>` when that name is taken: an archive is never overwritten. */
export function archiveName(out: string, name: string, gateRev: number, taken: Set<string>): string {
  const ext = path.extname(name);
  const stem = name.slice(0, -ext.length || undefined);
  for (let k = 1; ; k++) {
    const candidate = `${stem}.r${gateRev}${k > 1 ? `.v${k}` : ''}${ext}`;
    if (!taken.has(candidate) && !fs.existsSync(path.join(out, candidate))) { taken.add(candidate); return candidate; }
  }
}

/**
 * Reset the reopened phases in `state` (history, superseded open attempts,
 * artifacts) and return the archive renames still to perform, so a caller can
 * journal them before touching the directory (revise's transaction).
 */
export function planReopen(state: RunState, phases: Phase[], gateRev: number, reason: string): Array<[string, string]> {
  const taken = new Set<string>();
  const renames: Array<[string, string]> = [];
  const archive = (name: string) => { if (fs.existsSync(path.join(state.out, name))) renames.push([name, archiveName(state.out, name, gateRev, taken)]); };
  for (const phase of phases) {
    const ps = state.phases[phase] ?? {};
    state.history.push({ event: 'reopened', phase, gate_rev: gateRev, reason, at: now(), previous: ps });
    for (const voice of [...new Set<Voice>(['native', 'outside', ...seatsOf(ps)])]) {
      const vs = seatState(ps, voice);
      for (const a of vs?.attempts ?? []) {
        if (a.state !== 'dispatched' && a.state !== 'execution_unknown') continue;
        a.state = 'superseded'; a.terminal_at = now();
        settle(path.join(state.out, FILES.spend), a.attempt, 'unknown');
        journalRow(state.out, { event: 'superseded', attempt: a.attempt, phase, voice, reason });
      }
      const output = vs?.output;
      // A sealed copy is attempt-owned and immutable: it stays in place and bound; only a pre-seal output (bound at the result path) is archived.
      if (output && !output.endsWith('.bound.md')) { archive(`${output}.findings.jsonl`); archive(output); delete state.artifacts[output]; }
      archive(`${phase}-${voice}-prompt.md`);
    }
    archive(`${phase}-consensus.json`); archive(`${phase}-consensus.md`);
    delete state.artifacts[`${phase}-consensus.json`]; delete state.artifacts[`${phase}-consensus.md`];
    state.phases[phase] = {};
    journalRow(state.out, { event: 'reopened', phase, gate_rev: gateRev, reason });
  }
  archive('gate.json');
  delete state.artifacts['gate.json'];
  return renames;
}

/** Perform archive renames; a rename already done (source gone, target present) is skipped, so a recovery can replay the list. */
export function applyRenames(out: string, renames: Array<[string, string]>): void {
  for (const [from, to] of renames) {
    if (fs.existsSync(path.join(out, to))) continue;
    if (fs.existsSync(path.join(out, from))) fs.renameSync(path.join(out, from), path.join(out, to));
  }
}

/** Archive the reopened phases' bound files under their gate revision and reset them; the gate itself is archived too. */
export function reopenPhases(state: RunState, phases: Phase[], gateRev: number, reason: string): void {
  applyRenames(state.out, planReopen(state, phases, gateRev, reason));
  state.status = 'running';
  exportRun(state);
}
