import { createHash } from 'node:crypto';
import { activeFreeze, listTrains, loadReady, noteName, NOTES_REF, NOTES_REMOTE_REF, repoIdentity, type FreezeRecord, type ReadyReceipt, type TrainRecord } from '../../crew/lib/ship-queue-train-record';
import { gateAcceptance, type GateDisposition } from '../gate-dispositions';
import { bindReceipt } from '../ship-receipt';
import { bindShippedReceipt } from '../ship-receipt-depth';
import { digest, git, GitHub, requireData, sha, type Check, type Pull, type Target } from './provider';
import { handoff, type Evidence } from './retro';

type State = 'draft' | 'hold' | 'conflict' | 'dependency' | 'review' | 'ci' | 'unknown' | 'queued' | 'eligible';
type Route = 'direct' | 'stamp' | 'train' | 'enqueue' | 'land-and-deploy' | 'unknown';
export interface Row {
  pr: number; head: string; url: string; owner: string; handoff: number | null; depends: number[];
  state: State; reasons: string[]; next: string; advisory: string[]; unblocks: number;
  route: Route; command: string | null; checks: Check[]; decision: string | null; mergeStatus: string; evidence: string;
}
const UNLANDABLE_TRAIN_STATES = new Set(['free-red', 'red-on-main', 'merged', 'superseded', 'stale']);
export function route(t: Target, p: Pull, trains: TrainRecord[] = []): { route: Route; command: string | null } {
  const policy = t.policy, land = `gstack-ship-queue land --pr ${p.number}`;
  if (!policy) return { route: 'unknown', command: null };
  if (policy.merge === 'direct') return { route: 'direct', command: sha(p.headRefOid) ? `${land} --pin ${p.headRefOid}` : null };
  if (policy.train) {
    const slots = trains.filter(tr => {
      const i = tr.merged.length;
      return /^[a-zA-Z0-9_.-]{1,128}$/.test(tr.nonce) && !tr.superseded_by && !UNLANDABLE_TRAIN_STATES.has(tr.state) &&
        !tr.held.includes(String(p.number)) &&
        tr.base.ref.replace(/^origin\//, '') === t.base && (tr.merged.at(-1)?.sha ?? tr.base.sha) === t.pin &&
        tr.slots[i]?.pr === String(p.number) && tr.slots[i].head === p.headRefOid &&
        Boolean(tr.gated || tr.stamped?.[i]?.pr === String(p.number)) &&
        (!policy.changelog_fragments || tr.stamped?.[i]?.pr === String(p.number)) &&
        (tr.gated ? Boolean(tr.verdict && tr.verdict.landable > i) :
          (tr.verdict ? tr.verdict.landable > i : ['green', 'merging'].includes(tr.state)));
    });
    return { route: 'train', command: slots.length === 1 ?
      `gstack-ship-queue train land --train ${slots[0].nonce} --pr ${p.number}` : null };
  }
  if (policy.changelog_fragments) return { route: 'stamp', command: land };
  if (policy.queue_mode === 'stamp-at-merge') return { route: 'unknown', command: null };
  return p.isMergeQueueEnabled
    ? { route: 'enqueue', command: sha(p.headRefOid) ? `gh pr merge ${p.number} --repo ${t.repo} --match-head-commit ${p.headRefOid}` : null }
    : { route: 'land-and-deploy', command: '/land-and-deploy' };
}
export const configured = (r: Route) => ['direct', 'stamp', 'train'].includes(r);
export function requirements(t: Target) {
  const { rules, reviews, update, readable, classicChecks = [], classic = false } = t.access;
  const pr = rules.filter(r => r.type === 'pull_request').map(r => r.parameters);
  const checks = rules.filter(r => r.type === 'required_status_checks');
  const providerRequired = [...new Set<string>([...(update?.requiredStatusCheckContexts ?? []), ...classicChecks,
    ...checks.flatMap(r => r.parameters?.required_status_checks?.map(c => c.context) ?? [])])];
  const policyExactRequired = [...new Set<string>(t.policy?.changelog_fragments?.required_checks ?? [])];
  const policyMatrixRequired = [...new Set<string>(t.policy?.train?.land?.required_checks ?? [])];
  const required = [...new Set<string>([...providerRequired, ...policyExactRequired, ...policyMatrixRequired])];
  const updateValid = !update || (
    (update.requiredApprovingReviewCount === null || Number.isInteger(update.requiredApprovingReviewCount)) &&
    (update.requiredStatusCheckContexts === null || Array.isArray(update.requiredStatusCheckContexts))
  );
  const established = readable && (t.access.protected === false || (t.access.protected === true &&
    (rules.length > 0 || !!update || !!classic))) && checks.every(r => Array.isArray(r.parameters?.required_status_checks)) &&
    pr.every(r => Number.isInteger(r?.required_approving_review_count)) && updateValid;
  const count = Math.max(update?.requiredApprovingReviewCount ?? 0, reviews?.required_approving_review_count ?? 0,
    ...pr.map(r => r?.required_approving_review_count ?? 0));
  const fresh = !!(reviews?.dismiss_stale_reviews || reviews?.require_last_push_approval ||
    pr.some(r => r?.dismiss_stale_reviews_on_push || r?.require_last_push_approval));
  return { established, count, required, providerRequired, policyExactRequired, policyMatrixRequired, fresh,
    queue: rules.some(r => r.type === 'merge_queue') };
}
const isCheckPending = (c: Check) => (c.state ? ['PENDING', 'EXPECTED'].includes(c.state) : c.status !== 'COMPLETED');
const isCheckFailed = (c: Check) => (c.state ? !['SUCCESS', 'PENDING', 'EXPECTED'].includes(c.state) :
  c.status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion ?? ''));
const isCheckSuccess = (c: Check) => (c.state ? c.state === 'SUCCESS' : c.status === 'COMPLETED' && c.conclusion === 'SUCCESS');
export function evaluateChecks(req: ReturnType<typeof requirements>, checks: Check[]) {
  const missing: string[] = [];
  let failed: { name: string; link?: string } | undefined;
  let pending: { name: string; link?: string } | undefined;
  for (const name of req.providerRequired) {
    if (!checks.some(c => c.name === name)) missing.push(name);
  }
  const checkPolicy = (names: string[], matrix: boolean) => {
    for (const name of names) {
      const matches = checks.filter(c => c.name === name || (matrix && !c.state && c.name.startsWith(`${name} (`)));
      if (!matches.length) {
        if (!missing.includes(name)) missing.push(name);
        continue;
      }
      const failHit = matches.find(c => !isCheckPending(c) && !isCheckSuccess(c));
      if (failHit && !failed) failed = { name: failHit.name, link: failHit.link };
      const pendHit = matches.find(isCheckPending);
      if (pendHit && !pending) pending = { name: pendHit.name, link: pendHit.link };
    }
  };
  checkPolicy(req.policyExactRequired, false);
  checkPolicy(req.policyMatrixRequired, true);
  const anyFailed = checks.find(isCheckFailed);
  if (anyFailed && !failed) failed = { name: anyFailed.name, link: anyFailed.link };
  const anyPending = checks.find(isCheckPending);
  if (anyPending && !pending) pending = { name: anyPending.name, link: anyPending.link };
  return { missing, failed, pending };
}
const noteBlobSha = (name: string) =>
  createHash('sha1').update(`blob ${Buffer.byteLength(name)}\0${name}`).digest('hex');
interface NotesFreshness { ok: boolean; remoteSha: string | null; matchedRef: string | null }
function checkTrainNotes(localRepo: boolean, needed: boolean): NotesFreshness {
  if (!localRepo || !needed) return { ok: true, remoteSha: null, matchedRef: null };
  const out = git('ls-remote', 'origin', NOTES_REF);
  if (out === null) return { ok: false, remoteSha: null, matchedRef: null };
  const remoteSha = out ? out.split('\n').map(l => l.split('\t')).find(([, name]) => name === NOTES_REF)?.[0] ?? '' : '';
  if (remoteSha && !sha(remoteSha)) return { ok: false, remoteSha: null, matchedRef: null };
  if (!remoteSha) return { ok: true, remoteSha: '', matchedRef: null };
  const localOrigin = git('rev-parse', '--verify', '--quiet', NOTES_REMOTE_REF) ?? '';
  if (localOrigin === remoteSha) return { ok: true, remoteSha, matchedRef: NOTES_REMOTE_REF };
  const localNotes = git('rev-parse', '--verify', '--quiet', NOTES_REF) ?? '';
  if (localNotes === remoteSha) return { ok: true, remoteSha, matchedRef: NOTES_REF };
  return { ok: false, remoteSha, matchedRef: null };
}
function remoteNoteJson<T>(notesRef: string, key: string): T | null {
  const raw = git('notes', `--ref=${notesRef}`, 'show', noteBlobSha(key));
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}
function trainRoutingState(tr: TrainRecord) {
  return {
    schema: tr.schema,
    kind: tr.kind,
    nonce: tr.nonce,
    repo_key: tr.repo_key,
    base: tr.base ? { ref: tr.base.ref, sha: tr.base.sha } : null,
    state: tr.state,
    superseded_by: tr.superseded_by ?? null,
    held: Array.isArray(tr.held) ? tr.held : null,
    merged: Array.isArray(tr.merged) ? tr.merged.map(m => ({ pr: m?.pr, sha: m?.sha, tree: m?.tree })) : null,
    slots: Array.isArray(tr.slots) ? tr.slots.map(s => ({ pr: s?.pr, head: s?.head })) : null,
    gated: tr.gated ? tr.gated.map(g => ({ index: g?.index, commit: g?.commit, tree: g?.tree, outcome: g?.outcome })) : null,
    stamped: tr.stamped ? tr.stamped.map(s => ({ index: s?.index, pr: s?.pr, commit: s?.commit, tree: s?.tree, version: s?.version })) : null,
    verdict: tr.verdict ? { kind: tr.verdict.kind, landable: tr.verdict.landable, culprit: tr.verdict.culprit ?? null } : null,
  };
}
function verifyTrains(keys: readonly string[], notes: NotesFreshness): { trains: TrainRecord[]; divergedPrs: Set<string> } {
  const trains: TrainRecord[] = [];
  const divergedPrs = new Set<string>();
  if (!notes.ok || !notes.remoteSha || !notes.matchedRef) return { trains, divergedPrs };
  for (const tr of listTrains(keys)) {
    const remote = remoteNoteJson<TrainRecord>(notes.matchedRef, noteName(tr));
    if (!remote || remote.schema !== 1 || remote.kind !== 'train' || remote.nonce !== tr.nonce ||
      !keys.includes(remote.repo_key) || !remote.base || !Array.isArray(remote.held) ||
      !Array.isArray(remote.merged) || !Array.isArray(remote.slots)) continue;
    if (digest(trainRoutingState(tr)) !== digest(trainRoutingState(remote))) {
      for (const s of [...tr.slots, ...remote.slots]) if (s?.pr) divergedPrs.add(String(s.pr));
      continue;
    }
    trains.push(remote);
  }
  return { trains, divergedPrs };
}
type Block = (state: State, reason: string, action: string) => void;
function review(t: Target, p: Pull, row: Row, block: Block, identity: ReturnType<typeof repoIdentity>,
  localRepo: boolean, notes: NotesFreshness, classicQueueAvailable: boolean) {
  const req = requirements(t);
  if (!req.established || !t.policy) block('unknown', 'rules_unknown', 'Verify protection and base policy with a maintainer');
  if ((req.queue || classicQueueAvailable) && !p.isMergeQueueEnabled) block('unknown', 'queue_mismatch', 'Refresh queue requirements');
  if (p.isMergeQueueEnabled && !req.queue && (!t.access.protected || !classicQueueAvailable))
    block('unknown', 'queue_mismatch', 'Refresh queue requirements');
  const requests = p.reviewRequests?.map(r => r.requestedReviewer?.login ?? r.requestedReviewer?.slug ?? 'reviewer');
  if (requests?.length) block('review', 'requested', `Ask ${requests.join(', ')} to review the head`);
  const approvals = p.latestOpinionatedReviews?.filter(r => r.state === 'APPROVED') ?? [];
  const current = approvals.filter(r => r.commit?.oid === row.head);
  const stale = approvals.filter(r => r.commit?.oid !== row.head);
  if (req.fresh && req.count > 0 && current.length < req.count)
    block('review', 'fresh_review_required', `Request approval on ${row.head}; prior approvals: ${stale.map(r => r.commit?.oid ?? 'unknown').join(', ') || 'none'}`);
  else if (stale.length) row.advisory.push(
    t.access.update && !t.access.classicReadable && ((t.access.update.requiredApprovingReviewCount ?? 0) > 0 || t.access.update.requiresCodeOwnerReviews) ?
      'Classic protection details unavailable (403); older approval is not for this head and provider review decision governs.' :
      'Older approval is not for this head; provider review decision governs.');
  if (p.reviewDecision === 'CHANGES_REQUESTED' || p.latestOpinionatedReviews?.some(r => r.state === 'CHANGES_REQUESTED'))
    block('review', 'changes_requested', 'Address review feedback');
  else if (p.reviewDecision === 'REVIEW_REQUIRED' || ((req.count || t.access.update?.requiresCodeOwnerReviews) && p.reviewDecision !== 'APPROVED'))
    block('review', 'approval_required', 'Get required approval');
  else if (![null, 'APPROVED'].includes(p.reviewDecision)) block('unknown', 'review_unknown', 'Verify review decision');
  if (!row.command) block('unknown', 'route_unknown', 'Verify the next train slot or stamp with /landing-report');
  if (configured(row.route)) {
    if (p.isMergeQueueEnabled || p.isCrossRepository !== false) block('unknown', 'incompatible_route', 'Check the configured lander with the maintainer');
    const remoteMatches = localRepo && git('rev-parse', '--verify', `refs/remotes/origin/${t.base}`) === t.pin;
    if (!remoteMatches) {
      block('unknown', 'ready_stale', 'Verify the local origin checkout matches the target repo and base pin');
    } else {
      let freeze = activeFreeze(identity.keys);
      if (!freeze && notes.ok && notes.matchedRef) {
        for (const key of identity.keys) {
          const rf = remoteNoteJson<FreezeRecord>(notes.matchedRef, `gstack-trains:freeze:${key}`);
          if (rf && rf.kind === 'freeze' && !rf.cleared_at) { freeze = rf; break; }
        }
      }
      if (freeze) block('hold', 'hold', `Release queue freeze (${freeze.reason || 'active'}) before landing`);
      const ready = sha(row.head) ? loadReady(identity.keys, String(p.number), row.head) : null;
      const remoteReady = ready && notes.ok && notes.matchedRef
        ? remoteNoteJson<ReadyReceipt>(notes.matchedRef, noteName(ready)) : null;
      let gatesApplied: GateDisposition[] = [];
      const bodyBound = bindReceipt(p.body ?? '', String(p.number), [row.head], { base: t.base });
      if (!bodyBound.ok) {
        block('review', 'ship_receipt', `Run /gstack-ship: ${bodyBound.code}`);
      } else if (!sha(row.head) || git('cat-file', '-e', `${row.head}^{commit}`) === null) {
        block('unknown', 'head_unfetched', `Fetch ${row.head} locally to verify the ship receipt`);
      } else {
        const bound = bindShippedReceipt(process.cwd(), `origin/${t.base}`, p.body ?? '', String(p.number), [row.head]);
        if (!bound.ok) {
          block('review', 'ship_receipt', `Run /gstack-ship: ${bound.code}`);
        } else {
          const branch = p.headRefName?.trim() ?? '';
          const gates = branch
            ? gateAcceptance({
                cwd: process.cwd(),
                branch,
                pin: row.head,
                body: p.body ?? '',
                receipt: bound.receipt,
                accepted: [],
                noted: remoteReady?.gate_dispositions,
              })
            : { lines: [], applied: [], failure: { code: 'QUEUE_GATE_DISPOSITION' as const, message: 'missing PR head branch name', fix: '' } };
          gatesApplied = gates.applied;
          if (bound.receipt.gate_dispositions?.length || gates.failure || gates.applied.length > 0) {
            block('unknown', 'gate_disposition', gates.failure
              ? `Review gate disposition: ${gates.failure.message}`
              : 'Accept applied owner gate dispositions explicitly before landing');
          }
        }
      }
      const readyValid = Boolean(ready && notes.ok && notes.remoteSha && remoteReady &&
        remoteReady.schema === 1 && remoteReady.kind === 'ready' &&
        ready.head === row.head && ready.pr === String(p.number) && !ready.base_red && !ready.gate_dispositions?.length &&
        identity.keys.includes(ready.repo_key) && (row.route !== 'stamp' || ready.base_sha === t.pin) &&
        remoteReady.head === row.head && remoteReady.pr === String(p.number) && !remoteReady.base_red &&
        !remoteReady.gate_dispositions?.length && remoteReady.repo_key === ready.repo_key &&
        remoteReady.base_sha === ready.base_sha && (row.route !== 'stamp' || remoteReady.base_sha === t.pin));
      if (!readyValid)
        block('unknown', 'ready_stale', 'Sync refs/notes/gstack-trains and verify the pushed READY receipt and stamp via /gstack-ship');
      row.evidence = digest([row.evidence, ready, remoteReady, freeze, gatesApplied]);
    }
  }
}
async function ci(api: GitHub, t: Target, p: Pull, row: Row, block: Block) {
  const checks = row.checks = api.checks(p);
  const ev = evaluateChecks(requirements(t), checks);
  if (ev.missing.length) block('ci', 'checks_missing', `Find missing checks: ${ev.missing.join(', ')}`);
  if (ev.failed) block('ci', 'failed', `Fix ${ev.failed.name} ${ev.failed.link ?? ''}`);
  else if (ev.pending) block('ci', 'pending', `Wait for ${ev.pending.name} ${ev.pending.link ?? ''}`);
  if (row.route === 'enqueue' && !checks.some(c => c.isRequired))
    block('ci', 'checks_missing', 'Verify required queue checks on this head');
  if (row.reasons.length || p.mergeStateStatus !== 'CLEAN') return;
  const gate = await api.gate(p);
  if (gate.verdict === 'NO_CHECKS' && !checks.length && !ev.missing.length && row.route === 'land-and-deploy') {
    row.advisory.push('No checks configured. Keep the landing route’s explicit no-CI approval.');
  } else if (gate.verdict !== 'PASS' || !checks.length) {
    block(gate.verdict === 'ERROR' ? 'unknown' : 'ci', `gate_${gate.verdict.toLowerCase()}`, 'Verify CI on this head');
  }
}
export function stackContext(pulls: Pull[], all: Pull[], repo: string) {
  const result: { pr: number; parent: number; head: string }[] = [];
  const seen = new Set(pulls.map(p => p.number)), work = [...pulls];
  for (const parent of work) {
    if (parent.headRepository?.nameWithOwner?.toLowerCase() !== repo) continue;
    for (const child of all) {
      if (child.baseRefName !== parent.headRefName || seen.has(child.number) ||
          child.headRepository?.nameWithOwner?.toLowerCase() !== repo) continue;
      seen.add(child.number);
      result.push({ pr: child.number, parent: parent.number, head: child.headRefOid });
      work.push(child);
    }
  }
  return result;
}
export function order(rows: Row[], children: ReturnType<typeof stackContext>) {
  const downstream = new Map<number, number[]>();
  for (const edge of [...children, ...rows.flatMap(r => r.depends.map(parent => ({ parent, pr: r.pr })))]) {
    const out = downstream.get(edge.parent) ?? [];
    out.push(edge.pr);
    downstream.set(edge.parent, out);
  }
  for (const r of rows) {
    const seen = new Set(downstream.get(r.pr));
    for (const n of seen) for (const child of downstream.get(n) ?? []) seen.add(child);
    if (seen.has(r.pr)) { r.reasons.push('cycle'); r.next = 'Resolve the dependency cycle'; }
    r.unblocks = seen.size - Number(seen.has(r.pr));
  }
  const group = (r: Row) => r.state === 'eligible' ? 0 :
    r.reasons.some(x => ['hold', 'queued', 'pending', 'dependency'].includes(x)) ? 2 : 1;
  rows.sort((a, b) => group(a) - group(b) || b.unblocks - a.unblocks ||
    (a.handoff ?? Infinity) - (b.handoff ?? Infinity) || a.pr - b.pr);
  const remaining = new Set(rows.map(r => r.pr)), placed = new Set<number>(), groups: number[][] = [];
  while (remaining.size) {
    const roots = rows.filter(r => remaining.has(r.pr) && r.depends.every(n => placed.has(n)));
    if (!roots.length) break;
    groups.push(roots.map(r => r.pr));
    for (const root of roots) { remaining.delete(root.pr); placed.add(root.pr); }
  }
  return { landNow: rows.filter(r => !group(r)).map(r => r.pr), finishNext: rows.filter(r => group(r) === 1).map(r => r.pr),
    followUp: rows.filter(r => group(r) === 2).map(r => r.pr), groups, unsorted: [...remaining], rows, children };
}
export function drainPreview(t: Target, actor: string, report: ReturnType<typeof order>) {
  const steps = report.landNow.map(pr => {
    const row = report.rows.find(r => r.pr === pr)!;
    return { pr: row.pr, head: row.head, route: row.route, command: row.command, owner: row.owner, unblocks: row.unblocks };
  });
  return {
    dryRun: true as const,
    effects: 'none' as const,
    layers: report.groups,
    serialOrder: report.landNow,
    unresolved: report.unsorted,
    steps,
    scope: { actor, host: 'github.com' as const, repo: t.repo, base: t.base, pin: t.pin, policyDigest: t.policyDigest },
  };
}
const ACTIVE_QUEUE_ENTRY_STATES = new Set(['MERGEABLE', 'LOCKED', 'QUEUED', 'AWAITING_CHECKS']);
const READY_QUEUE_ENTRY_STATES = new Set(['MERGEABLE', 'LOCKED']);
export function prefixes(api: GitHub, t: Target, pulls: Pull[]) {
  const req = requirements(t);
  const queue = api.queue(t.base);
  const proof: { pr: number; group: string; tree: string; status: string; fingerprint: string }[] = [];
  const heads: string[] = [];
  let base = t.pin;
  if (!req.established || !t.policy) return { proof, stop: 'Serial only: target branch rules or base policy are not established.' };
  const nodes = queue?.entries?.nodes;
  if (!Array.isArray(nodes) || queue?.configuration?.mergingStrategy !== 'ALLGREEN' || !(queue.configuration.maximumEntriesToBuild >= 2))
    return { proof, stop: 'Serial only: ordered, independently gated groups unavailable.' };
  for (const item of nodes.slice(0, 2)) {
    const p = pulls.find(p => p.number === item?.pullRequest?.number), entry = p?.mergeQueueEntry;
    if (!p || !entry || entry.id !== item.id || entry.position !== proof.length + 1 || entry.state !== item.state ||
        entry.baseCommit?.oid !== base || !sha(entry.headCommit?.oid) || !sha(entry.headCommit.tree?.oid) ||
        entry.headCommit.oid === p.headRefOid || !ACTIVE_QUEUE_ENTRY_STATES.has(entry.state)) break;
    const { parents, oid: group } = entry.headCommit, tree = entry.headCommit.tree.oid;
    if (parents?.totalCount !== 2 || parents.nodes[0]?.oid !== base || parents.nodes[1]?.oid !== p.headRefOid) break;
    const checks = api.checks(p, group);
    const ev = evaluateChecks(req, checks);
    if (!checks.some(c => c.isRequired) || ev.missing.length || ev.failed) break;
    heads.push(p.headRefOid);
    const status = READY_QUEUE_ENTRY_STATES.has(entry.state) && !ev.pending && proof.every(x => x.status === 'observed')
      ? 'observed' : 'pending';
    proof.push({ pr: p.number, group, tree, status,
      fingerprint: digest([t.repo, t.base, t.pin, t.policyDigest, heads, base, group, tree, checks, proof.map(x => x.fingerprint)]) });
    base = group;
  }
  return { proof, stop: proof.length === 2 ? null : 'Discard unverified suffix; no reusable check credit.' };
}
export async function inventory(api: GitHub, t: Target, pulls: Pull[], identity: ReturnType<GitHub['identity']>,
  events: Evidence[], source: string | undefined, now: number) {
  const rows: Row[] = [];
  const identityLocal = repoIdentity(process.cwd());
  const localRepo = identityLocal.url.toLowerCase() === `https://github.com/${t.repo}`;
  const needsNotes = Boolean(t.policy && (t.policy.merge === 'direct' || t.policy.train || t.policy.changelog_fragments));
  const notes = checkTrainNotes(localRepo, needsNotes);
  const { trains, divergedPrs } = t.policy?.train && localRepo
    ? verifyTrains(identityLocal.keys, notes) : { trains: [] as TrainRecord[], divergedPrs: new Set<string>() };
  const req = requirements(t);
  const classicQueueAvailable = !req.queue && t.access.protected === true && pulls.some(p => p.isMergeQueueEnabled)
    ? Boolean(api.queue(t.base)?.id) : false;
  const external = new Map<number, boolean>();
  for (const p of pulls) {
    const local = events.filter(e => e.pr === p.number);
    const { updatedAt: _updatedAt, ...stablePull } = p;
    const resolvedRoute = route(t, p, trains);
    if (resolvedRoute.route === 'train' && divergedPrs.has(String(p.number))) resolvedRoute.command = null;
    const row: Row = { pr: p.number, head: p.headRefOid, url: p.url, owner: p.assignees?.[0]?.login ??
      local.find(e => e.kind === 'handoff' && e.owner)?.owner ?? p.author?.login ?? 'unknown',
      handoff: handoff(p, source, local, now), state: 'eligible', reasons: [], advisory: [], next: 'Confirm the named route',
      depends: [], unblocks: 0, checks: [], decision: p.reviewDecision, mergeStatus: p.mergeStateStatus,
      evidence: digest([stablePull, local]), ...resolvedRoute };
    const block: Block = (state, reason, action) => {
      if (!row.reasons.length) { row.state = state; row.next = action; }
      row.reasons.push(reason);
    };
    if (p.isInMergeQueue || p.mergeQueueEntry || p.autoMergeRequest) block('queued', 'queued', 'Watch the existing request; do not retry');
    if (p.labels?.some(l => /^(hold|do not merge|do-not-merge|blocked)$/i.test(l.name))) block('hold', 'hold', 'Ask the owner before lifting the hold');
    if (p.isDraft) block('draft', 'draft', 'Ask whether implementation is complete');
    if (p.mergeable === 'CONFLICTING' || p.mergeStateStatus === 'DIRTY') block('conflict', 'conflict', `Resolve conflicts with ${t.base}`);
    if (!sha(row.head) || typeof p.isDraft !== 'boolean' || typeof p.isInMergeQueue !== 'boolean' ||
      typeof p.isMergeQueueEnabled !== 'boolean' || p.autoMergeRequest === undefined || p.mergeQueueEntry === undefined ||
      p.stackEntry === undefined || !p.labels || !p.assignees || !p.reviewRequests || !p.latestOpinionatedReviews)
      block('unknown', 'missing_evidence', 'Refresh missing PR fields');
    for (const e of local.filter(e => e.kind === 'depends')) {
      const n = e.predecessor!;
      if (e.sha !== row.head) block('unknown', 'stale_dependency', 'Reconfirm dependencies on this head');
      if (!pulls.some(x => x.number === n) && !external.has(n)) external.set(n, api.landed(api.lookup(n), t));
      if (!external.get(n)) row.depends.push(n);
    }
    if (p.stackEntry && p.stackEntry.position > 1) {
      const parent = pulls.find(x => x.stackEntry?.stack.id === p.stackEntry!.stack.id && x.stackEntry?.position === p.stackEntry!.position - 1);
      if (parent) row.depends.push(parent.number);
      else block('dependency', 'dependency', 'Verify the preceding stack entry');
    }
    if (row.depends.length) block('dependency', 'dependency', `Land or verify prerequisite ${row.depends.join(', ')}`);
    if (!['ADMIN', 'MAINTAIN', 'WRITE'].includes(identity.permission) || t.access.update?.viewerCanPush === false)
      block('unknown', 'permission', 'Ask a maintainer with write access');
    review(t, p, row, block, identityLocal, localRepo, notes, classicQueueAvailable);
    if (!p.isDraft && sha(row.head) && p.mergeable === 'MERGEABLE') await ci(api, t, p, row, block);
    if (p.mergeStateStatus !== 'CLEAN' || p.mergeable !== 'MERGEABLE') block('unknown', 'provider_block', `Check provider status: ${p.mergeStateStatus}`);
    rows.push(row);
  }
  const all: Pull[] = [];
  api.list('', false, all, true);
  const selected = all.filter(x => x.baseRefName === t.base);
  requireData(selected.length === pulls.length && selected.every(x => pulls.some(p => p.id === x.id)), 'Target membership changed; refresh.');
  for (const r of rows) if (selected.find(p => p.number === r.pr)?.headRefOid !== r.head) {
    r.state = 'unknown'; r.reasons.push('head_changed'); r.next = 'Refresh review and CI for the new head';
  }
  return order(rows, stackContext(pulls, all, t.repo));
}
