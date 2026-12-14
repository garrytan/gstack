import { activeFreeze, listTrains, loadReady, repoIdentity, type TrainRecord } from '../../crew/lib/ship-queue-train-record';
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
export function route(t: Target, p: Pull, trains: TrainRecord[] = []): { route: Route; command: string | null } {
  const policy = t.policy, land = `gstack-ship-queue land --pr ${p.number}`;
  if (!policy) return { route: 'unknown', command: null };
  if (policy.merge === 'direct') return { route: 'direct', command: `${land} --pin ${p.headRefOid}` };
  if (policy.train) {
    const slots = trains.filter(tr => {
      const i = tr.merged.length;
      return /^[a-zA-Z0-9_.-]{1,128}$/.test(tr.nonce) && !tr.superseded_by && !tr.held.includes(String(p.number)) &&
        tr.base.ref.replace(/^origin\//, '') === t.base && (tr.merged.at(-1)?.sha ?? tr.base.sha) === t.pin &&
        tr.slots[i]?.pr === String(p.number) && tr.slots[i].head === p.headRefOid &&
        (!policy.changelog_fragments || tr.stamped?.[i]?.pr === String(p.number)) &&
        (tr.verdict ? tr.verdict.landable > i : ['green', 'merging'].includes(tr.state));
    });
    return { route: 'train', command: slots.length === 1 ?
      `gstack-ship-queue train land --train ${slots[0].nonce} --pr ${p.number}` : null };
  }
  if (policy.changelog_fragments) return { route: 'stamp', command: land };
  if (policy.queue_mode === 'stamp-at-merge') return { route: 'unknown', command: null };
  return p.isMergeQueueEnabled ? { route: 'enqueue', command: `drain --enqueue ${p.number}` } :
    { route: 'land-and-deploy', command: '/land-and-deploy' };
}
export const configured = (r: Route) => ['direct', 'stamp', 'train'].includes(r);
export function requirements(t: Target) {
  const { rules, reviews, update, readable, classicChecks = [] } = t.access;
  const pr = rules.filter(r => r.type === 'pull_request').map(r => r.parameters);
  const checks = rules.filter(r => r.type === 'required_status_checks');
  const required = [...new Set<string>([...(update?.requiredStatusCheckContexts ?? []), ...classicChecks,
    ...checks.flatMap(r => r.parameters?.required_status_checks?.map(c => c.context) ?? []),
    ...(t.policy?.changelog_fragments?.required_checks ?? []), ...(t.policy?.train?.land?.required_checks ?? [])])];
  const updateValid = !update || (
    (update.requiredApprovingReviewCount === null || Number.isInteger(update.requiredApprovingReviewCount)) &&
    (update.requiredStatusCheckContexts === null || Array.isArray(update.requiredStatusCheckContexts))
  );
  const established = readable && (t.access.protected === false || (t.access.protected === true &&
    (rules.length > 0 || !!update))) && checks.every(r => Array.isArray(r.parameters?.required_status_checks)) &&
    pr.every(r => Number.isInteger(r?.required_approving_review_count)) && updateValid;
  const count = Math.max(update?.requiredApprovingReviewCount ?? 0, reviews?.required_approving_review_count ?? 0,
    ...pr.map(r => r?.required_approving_review_count ?? 0));
  const fresh = !!(reviews?.dismiss_stale_reviews || reviews?.require_last_push_approval ||
    pr.some(r => r?.dismiss_stale_reviews_on_push || r?.require_last_push_approval));
  return { established, count, required, fresh, queue: rules.some(r => r.type === 'merge_queue') };
}
type Block = (state: State, reason: string, action: string) => void;
function review(t: Target, p: Pull, row: Row, block: Block, identity: ReturnType<typeof repoIdentity>, localRepo: boolean) {
  const req = requirements(t);
  if (!req.established || !t.policy) block('unknown', 'rules_unknown', 'Verify protection and base policy with a maintainer');
  if (req.queue && !p.isMergeQueueEnabled) block('unknown', 'queue_mismatch', 'Refresh queue requirements');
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
      const freeze = activeFreeze(identity.keys);
      if (freeze) block('hold', 'hold', `Release queue freeze (${freeze.reason || 'active'}) before landing`);
      const bodyBound = bindReceipt(p.body ?? '', String(p.number), [row.head], { base: t.base });
      if (!bodyBound.ok) {
        block('review', 'ship_receipt', `Run /gstack-ship: ${bodyBound.code}`);
      } else if (!sha(row.head) || git('cat-file', '-e', `${row.head}^{commit}`) === null) {
        block('unknown', 'head_unfetched', `Fetch ${row.head} locally to verify the ship receipt`);
      } else {
        const bound = bindShippedReceipt(process.cwd(), `origin/${t.base}`, p.body ?? '', String(p.number), [row.head]);
        if (!bound.ok) block('review', 'ship_receipt', `Run /gstack-ship: ${bound.code}`);
      }
      const ready = sha(row.head) ? loadReady(identity.keys, String(p.number), row.head) : null;
      if (!ready || ready.head !== row.head || ready.pr !== String(p.number) || ready.base_red || ready.gate_dispositions?.length ||
        !identity.keys.includes(ready.repo_key) || (row.route === 'stamp' && ready.base_sha !== t.pin))
        block('unknown', 'ready_stale', 'Verify the READY receipt and current stamp via /gstack-ship');
      row.evidence = digest([row.evidence, ready, freeze]);
    }
  }
}
async function ci(api: GitHub, t: Target, p: Pull, row: Row, block: Block) {
  const checks = row.checks = api.checks(p);
  const missing = requirements(t).required.filter(name => !checks.some(c => c.name === name));
  if (missing.length) block('ci', 'checks_missing', `Find missing checks: ${missing.join(', ')}`);
  const failed = checks.find(c => c.state ? !['SUCCESS', 'PENDING'].includes(c.state) :
    c.status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion ?? ''));
  const pending = checks.find(c => c.state ? c.state === 'PENDING' : c.status !== 'COMPLETED');
  if (failed) block('ci', 'failed', `Fix ${failed.name} ${failed.link ?? ''}`);
  else if (pending) block('ci', 'pending', `Wait for ${pending.name} ${pending.link ?? ''}`);
  if (row.route === 'enqueue' && !checks.some(c => c.isRequired))
    block('ci', 'checks_missing', 'Verify required queue checks on this head');
  if (row.reasons.length || p.mergeStateStatus !== 'CLEAN') return;
  const gate = await api.gate(p);
  if (gate.verdict === 'NO_CHECKS' && !checks.length && !missing.length && row.route === 'land-and-deploy') {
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
  const remaining = new Set(rows.map(r => r.pr)), groups: number[][] = [];
  while (remaining.size) {
    const roots = rows.filter(r => remaining.has(r.pr) && r.depends.every(n => !remaining.has(n)));
    if (!roots.length) break;
    groups.push(roots.map(r => r.pr));
    for (const root of roots) remaining.delete(root.pr);
  }
  return { landNow: rows.filter(r => !group(r)).map(r => r.pr), finishNext: rows.filter(r => group(r) === 1).map(r => r.pr),
    followUp: rows.filter(r => group(r) === 2).map(r => r.pr), groups, unsorted: [...remaining], rows, children };
}
export async function inventory(api: GitHub, t: Target, pulls: Pull[], identity: ReturnType<GitHub['identity']>,
  events: Evidence[], source: string | undefined, now: number) {
  const rows: Row[] = [];
  const identityLocal = repoIdentity(process.cwd());
  const localRepo = identityLocal.url.toLowerCase() === `https://github.com/${t.repo}`;
  const trains = t.policy?.train && localRepo ? listTrains(identityLocal.keys) : [];
  const external = new Map<number, boolean>();
  for (const p of pulls) {
    const local = events.filter(e => e.pr === p.number);
    const row: Row = { pr: p.number, head: p.headRefOid, url: p.url, owner: p.assignees?.[0]?.login ??
      local.find(e => e.kind === 'handoff' && e.owner)?.owner ?? p.author?.login ?? 'unknown',
      handoff: handoff(p, source, local, now), state: 'eligible', reasons: [], advisory: [], next: 'Confirm the named route',
      depends: [], unblocks: 0, checks: [], decision: p.reviewDecision, mergeStatus: p.mergeStateStatus,
      evidence: digest([p, local]), ...route(t, p, trains) };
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
    review(t, p, row, block, identityLocal, localRepo);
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
