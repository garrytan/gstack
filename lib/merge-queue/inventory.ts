import { activeFreeze, listTrains, noteName, repoIdentity, type FreezeRecord, type ReadyReceipt, type TrainRecord } from '../../crew/lib/ship-queue-train-record';
import { locate, readRecord } from '../approval-record';
import { gateAcceptance, gateDispositions, type GateDisposition } from '../gate-dispositions';
import type { ShipReceipt } from '../headless-artifacts';
import { reviewPolicy } from '../ship-policy-review';
import { bindReceipt } from '../ship-receipt';
import { bindShippedReceipt, exceptionProblems } from '../ship-receipt-depth';
import { evaluateCheckSuites, type CheckSuitesConnection, type CheckSuitesVerdict } from './check-suites';
import { repoKeysFor, resolveNotesSource, type NotesReader } from './notes';
import { bucketClass } from '../ci-gate';
import { digest, git, GitHub, runConcurrentPair, sha, type AuditedGateResult, type Authority, type Check, type Identity, type Pull, type Target } from './provider';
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
export function resolveAuthority(
  identity: Pick<Identity, 'permission'> & Partial<Pick<Identity, 'authority' | 'authoritySource'>>,
  t: Target,
): { authority: Authority; permission: string | null; source: string } {
  if (t.access.update?.viewerCanPush === false) {
    return { authority: 'insufficient', permission: identity.permission, source: 'graphql.refUpdateRule.viewerCanPush' };
  }
  const baseAuthority: Authority = identity.authority ?? (
    ['ADMIN', 'MAINTAIN', 'WRITE'].includes(String(identity.permission)) ? 'verified'
      : ['READ', 'TRIAGE', 'NONE'].includes(String(identity.permission)) ? 'insufficient'
      : 'unknown'
  );
  if (baseAuthority === 'verified') {
    return { authority: 'verified', permission: identity.permission, source: identity.authoritySource ?? 'identity' };
  }
  if (baseAuthority === 'insufficient') {
    return { authority: 'insufficient', permission: identity.permission, source: identity.authoritySource ?? 'identity' };
  }
  if (t.access.update?.viewerCanPush === true) {
    return { authority: 'verified', permission: 'WRITE', source: 'graphql.refUpdateRule.viewerCanPush' };
  }
  return { authority: 'unknown', permission: null, source: identity.authoritySource ?? 'none' };
}
const isCheckPending = (c: Check) => (c.state ? ['PENDING', 'EXPECTED'].includes(c.state) : c.status !== 'COMPLETED');
const isCheckFailed = (c: Check) => (c.state ? !['SUCCESS', 'PENDING', 'EXPECTED'].includes(c.state) :
  c.status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion ?? ''));
const isCheckSuccess = (c: Check) => (c.state ? c.state === 'SUCCESS' : c.status === 'COMPLETED' && c.conclusion === 'SUCCESS');
const parseCheckTime = (s?: string | null) => (typeof s === 'string' && s ? Date.parse(s) : NaN);
function checkProvider(c: Check): string {
  if (typeof c.provider === 'string' && c.provider) return c.provider;
  if (c.state) return c.creator?.login ?? '';
  const wf = c.checkSuite?.workflowRun?.workflow;
  if (wf?.id || wf?.name) return `wf:${wf.id ?? wf.name}`;
  return c.checkSuite?.app?.id ?? c.checkSuite?.app?.slug ?? '';
}
type CheckStamp = { pending: boolean; time: number; secondary: number; dbId: number };
function checkStamp(c: Check): CheckStamp | null {
  const dbId = typeof c.databaseId === 'number' && Number.isFinite(c.databaseId) ? c.databaseId : 0;
  if (isCheckPending(c)) {
    const start = parseCheckTime(c.state ? (c.updatedAt ?? c.createdAt) : (c.startedAt ?? c.createdAt));
    return { pending: true, time: Number.isFinite(start) ? start : 0, secondary: 0, dbId };
  }
  const primary = parseCheckTime(c.state ? (c.updatedAt ?? c.createdAt) : c.completedAt);
  if (!Number.isFinite(primary)) return null;
  const secondary = parseCheckTime(c.state ? c.createdAt : c.startedAt);
  return { pending: false, time: primary, secondary: Number.isFinite(secondary) ? secondary : 0, dbId };
}
function compareStamp(a: CheckStamp, b: CheckStamp): number {
  if (a.time !== b.time) return a.time > b.time ? 1 : -1;
  if (a.secondary !== b.secondary) return a.secondary > b.secondary ? 1 : -1;
  if (a.dbId !== b.dbId) return a.dbId > b.dbId ? 1 : -1;
  return 0;
}
export function latestChecks(checks: Check[]): Check[] {
  type Bucket = { completed?: { items: Check[]; stamp: CheckStamp }; pending?: { items: Check[]; stamp: CheckStamp }; required: boolean };
  const buckets = new Map<string, Bucket>();
  const standalone: Check[] = [];
  for (const c of checks) {
    const st = checkStamp(c);
    if (!c.name || !st) { standalone.push(c); continue; }
    const key = `${c.state ? 'status' : 'check'}:${checkProvider(c)}\0${c.name}`;
    const b = buckets.get(key) ?? { required: false };
    if (c.isRequired) b.required = true;
    const slot = st.pending ? 'pending' : 'completed';
    const cur = b[slot];
    if (!cur) b[slot] = { items: [c], stamp: st };
    else {
      const cmp = compareStamp(st, cur.stamp);
      if (cmp > 0) b[slot] = { items: [c], stamp: st };
      else if (cmp === 0) cur.items.push(c);
    }
    buckets.set(key, b);
  }
  const out: Check[] = [];
  const applyReq = (items: Check[], req: boolean) => req ? items.map(c => c.isRequired ? c : { ...c, isRequired: true }) : items;
  for (const b of buckets.values()) {
    if (b.pending && b.completed) {
      const p = b.pending.stamp, comp = b.completed.stamp;
      const pendingIsOlder = (p.time > 0 && p.time < comp.time) || (p.time === 0 && p.dbId > 0 && comp.dbId > 0 && p.dbId < comp.dbId);
      if (pendingIsOlder) out.push(...applyReq(b.completed.items, b.required), ...applyReq(b.pending.items, b.required));
      else out.push(...applyReq(b.pending.items, b.required));
    } else if (b.pending) out.push(...applyReq(b.pending.items, b.required));
    else if (b.completed) out.push(...applyReq(b.completed.items, b.required));
  }
  return [...out, ...standalone];
}
function checkBuckets(c: Check): readonly string[] {
  if (!c.state && c.conclusion === 'CANCELLED') return ['cancel', 'fail'];
  return ['fail'];
}
function supersededDroppedChecks(all: Check[], effective: Check[]): Set<string> {
  const keptIds = new Set(effective.map(c => c.id));
  const out = new Set<string>();
  for (const c of all) {
    if (keptIds.has(c.id)) continue;
    if (!c.name || !isCheckFailed(c)) continue;
    const link = typeof c.link === 'string' ? c.link.trim() : '';
    if (!link) continue;
    for (const bucket of checkBuckets(c)) out.add(`${c.name}\0${bucket}\0${link}`);
  }
  return out;
}
function gateOnlySuperseded(lines: readonly string[], droppedKeys: ReadonlySet<string>): boolean {
  if (!droppedKeys.size) return false;
  let checkLines = 0;
  for (const line of lines) {
    if (line.startsWith('CHECK\t')) {
      const parts = line.split('\t');
      const name = parts[1] ?? '';
      const bucket = parts[2] ?? '';
      const link = (parts[4] ?? '').trim();
      if (!name || !bucket || !link || bucket === 'pending') return false;
      if (!droppedKeys.has(`${name}\0${bucket}\0${link}`)) return false;
      checkLines++;
    } else if (line.startsWith('CAUSE ') || line.startsWith('HEAD ') || line.startsWith('STDERR ')) {
      return false;
    }
  }
  return checkLines > 0;
}
export function evaluateChecks(req: ReturnType<typeof requirements>, checks: Check[]) {
  const effective = latestChecks(checks);
  const missing: string[] = [];
  let failed: { name: string; link?: string } | undefined;
  let pending: { name: string; link?: string } | undefined;
  for (const name of req.providerRequired) {
    if (!effective.some(c => c.name === name)) missing.push(name);
  }
  const checkPolicy = (names: string[], matrix: boolean) => {
    for (const name of names) {
      const matches = effective.filter(c => c.name === name || (matrix && !c.state && c.name.startsWith(`${name} (`)));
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
  const anyFailed = effective.find(isCheckFailed);
  if (anyFailed && !failed) failed = { name: anyFailed.name, link: anyFailed.link };
  const anyPending = effective.find(isCheckPending);
  if (anyPending && !pending) pending = { name: anyPending.name, link: anyPending.link };
  return { missing, failed, pending, effective };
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
function verifyTrains(keys: readonly string[], notes: NotesReader): { trains: TrainRecord[]; divergedPrs: Set<string> } {
  const trains: TrainRecord[] = [];
  const divergedPrs = new Set<string>();
  if (!notes.ok || !notes.remoteSha) return { trains, divergedPrs };
  for (const tr of listTrains(keys)) {
    const remote = notes.read<TrainRecord>(noteName(tr));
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
function isValidReadyReceipt(
  r: ReadyReceipt | null,
  repoKeys: readonly string[],
  prNumber: number,
  head: string,
  routeKind: Route,
  pin: string,
): r is ReadyReceipt {
  return Boolean(
    r &&
    r.schema === 1 &&
    r.kind === 'ready' &&
    typeof r.repo_key === 'string' && repoKeys.includes(r.repo_key) &&
    r.pr === String(prNumber) &&
    sha(r.head) && r.head === head &&
    sha(r.base_sha) &&
    !r.base_red &&
    !r.gate_dispositions?.length &&
    (routeKind !== 'stamp' || r.base_sha === pin) &&
    (r.ready_at === undefined || Number.isFinite(Date.parse(r.ready_at))),
  );
}
function review(t: Target, p: Pull, row: Row, block: Block, repoKeys: readonly string[],
  localRepo: boolean, notes: NotesReader, classicQueueAvailable: boolean) {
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
    const localBaseMatches = localRepo && git('rev-parse', '--verify', `refs/remotes/origin/${t.base}`) === t.pin;
    if (!notes.ok) {
      block('unknown', 'ready_stale', 'Verify refs/notes/gstack-trains or a synced local checkout for the target repo and base pin');
    } else {
      let freeze = localRepo ? activeFreeze(repoKeys) : null;
      if (!freeze && notes.remoteSha) {
        for (const key of repoKeys) {
          const rf = notes.read<FreezeRecord>(`gstack-trains:freeze:${key}`, true);
          if (rf && rf.kind === 'freeze' && !rf.cleared_at) { freeze = rf; break; }
        }
      }
      if (freeze) block('hold', 'hold', `Release queue freeze (${freeze.reason || 'active'}) before landing`);
      let remoteReady: ReadyReceipt | null = null;
      if (sha(row.head) && notes.remoteSha) {
        for (const key of repoKeys) {
          const candidate = notes.read<ReadyReceipt>(`gstack-trains:ready:${key}:${p.number}:${row.head}`);
          if (candidate) { remoteReady = candidate; break; }
        }
      }
      const readyValid = Boolean(notes.remoteSha && isValidReadyReceipt(remoteReady, repoKeys, p.number, row.head, row.route, t.pin));
      let gatesApplied: GateDisposition[] = [];
      const bodyBound = bindReceipt(p.body ?? '', String(p.number), [row.head], { base: t.base });
      const hasLocalHead = localBaseMatches && sha(row.head) && git('cat-file', '-e', `${row.head}^{commit}`) !== null;
      if (!bodyBound.ok) {
        block('review', 'ship_receipt', `Run /gstack-ship: ${bodyBound.code}`);
      } else if (hasLocalHead) {
        const bound = bindShippedReceipt(process.cwd(), `origin/${t.base}`, p.body ?? '', String(p.number), [row.head]);
        if (!bound.ok) {
          block('review', 'ship_receipt', `Run /gstack-ship: ${bound.code}`);
        } else {
          const branch = p.headRefName?.trim() ?? '';
          const gates = branch
            ? gateAcceptance({
                cwd: process.cwd(), branch, pin: row.head, body: p.body ?? '', receipt: bound.receipt,
                accepted: [], noted: remoteReady?.gate_dispositions,
              })
            : { lines: [], applied: [], failure: { code: 'QUEUE_GATE_DISPOSITION' as const, message: 'missing PR head branch name', fix: '' } };
          gatesApplied = gates.applied;
          if (bound.receipt.gate_dispositions?.length || gates.failure || gates.applied.length > 0) {
            block('unknown', 'gate_disposition', gates.failure
              ? `Review gate disposition: ${gates.failure.message}`
              : 'Accept applied owner gate dispositions explicitly before landing');
          }
        }
      } else if (!readyValid || remoteReady!.base_sha !== t.pin) {
        block('unknown', 'head_unfetched', `Fetch ${row.head} locally to verify the ship receipt`);
      } else {
        gatesApplied = verifyUnfetchedReady(t, p, row, bodyBound.receipt, remoteReady!, localRepo, block);
      }
      if (!readyValid)
        block('unknown', 'ready_stale', 'Sync refs/notes/gstack-trains and verify the pushed READY receipt and stamp via /gstack-ship');
      row.evidence = digest([row.evidence, remoteReady, freeze, gatesApplied]);
    }
  }
}
function verifyUnfetchedReady(
  t: Target,
  p: Pull,
  row: Row,
  receipt: ShipReceipt,
  remoteReady: ReadyReceipt,
  localRepo: boolean,
  block: Block,
): GateDisposition[] {
  const exProblems = exceptionProblems(p.body ?? '', receipt);
  if (exProblems.length) block('review', 'ship_receipt', `Run /gstack-ship: ${exProblems[0]}`);
  if (receipt.gstack_version && !receipt.review_depth) {
    block('review', 'ship_receipt', 'Run /gstack-ship: receipt records gstack_version without review_depth');
  }
  const rd = receipt.review_depth;
  if (rd) {
    if (!['light', 'standard', 'full', 'platform'].includes(rd.depth)) {
      block('review', 'ship_receipt', 'Run /gstack-ship: receipt has invalid review_depth');
    }
    const scanHead = typeof rd.gate_scan?.head === 'string' ? rd.gate_scan.head.toLowerCase() : '';
    if (!/^[0-9a-f]{40,64}$/.test(scanHead) || scanHead !== row.head.toLowerCase()) {
      block('review', 'ship_receipt', 'Run /gstack-ship: gate scan head does not match PR head');
    }
    if (rd.gate_scan?.tagged === null) {
      block('review', 'ship_receipt', 'Run /gstack-ship: receipt gate scan is unavailable');
    }
    if (rd.depth === 'platform') {
      const pol = reviewPolicy(t.policy);
      const pr = rd.platform_review;
      if (pol.platform !== 'on' || !pr || !pr.id || pr.head?.toLowerCase() !== row.head.toLowerCase()) {
        block('review', 'ship_receipt', 'Run /gstack-ship: platform review depth is invalid for this head or base policy');
      }
    }
    const rt = receipt.review_targeted;
    const impliedTargeted = new Set<string>();
    if (rd.class === 'gate') impliedTargeted.add('gate');
    for (const reason of Array.isArray(rd.reasons) ? rd.reasons : []) {
      const m = /^risk:(money|auth|secret)/.exec(String(reason));
      if (m) impliedTargeted.add(m[1]!);
    }
    if (rt && rt.status !== 'done') {
      block('review', 'ship_receipt', 'Run /gstack-ship: targeted review in receipt is not done');
    } else if (impliedTargeted.size > 0) {
      const covered = new Set(rt?.status === 'done' ? rt.classes : []);
      for (const cls of impliedTargeted) {
        if (!covered.has(cls as any)) {
          block('review', 'ship_receipt', `Run /gstack-ship: receipt omits required targeted review class ${cls}`);
          break;
        }
      }
    }
  }
  const branch = p.headRefName?.trim() ?? '';
  if (!branch) {
    block('unknown', 'gate_disposition', 'Review gate disposition: missing PR head branch name');
    return [];
  }
  let storeUnreadable = false;
  let localDispositions: GateDisposition[] = [];
  let hasOtherHeadDispositions = false;
  if (localRepo) {
    try {
      const loc = locate({ cwd: process.cwd(), env: process.env, branch });
      if ('code' in loc) storeUnreadable = true;
      else {
        const all = gateDispositions(readRecord(loc).rows, loc.branch);
        localDispositions = all.filter(d => !d.head || d.head === row.head);
        hasOtherHeadDispositions = all.some(d => Boolean(d.head) && d.head !== row.head);
      }
    } catch {
      storeUnreadable = true;
    }
  }
  if (storeUnreadable || receipt.gate_dispositions?.length || remoteReady.gate_dispositions?.length || localDispositions.length > 0) {
    block('unknown', 'gate_disposition', storeUnreadable
      ? 'Approval store unreadable; verify owner gate dispositions locally'
      : 'Accept applied owner gate dispositions explicitly before landing');
  } else if (hasOtherHeadDispositions) {
    block('unknown', 'head_unfetched', 'Fetch PR head to verify branch gate-disposition ancestry against local approval store');
  }
  return localDispositions;
}
function ciCheck(
  t: Target,
  _p: Pull,
  row: Row,
  block: Block,
  checks: Check[],
  suites?: CheckSuitesConnection | null,
): { ev: ReturnType<typeof evaluateChecks>; suitesVerdict: CheckSuitesVerdict } {
  row.checks = checks;
  const ev = evaluateChecks(requirements(t), checks);
  const suitesVerdict = evaluateCheckSuites(suites, checks);
  if (ev.missing.length) block('ci', 'checks_missing', `Find missing checks: ${ev.missing.join(', ')}`);
  if (ev.failed) block('ci', 'failed', `Fix ${ev.failed.name} ${ev.failed.link ?? ''}`);
  else if (suitesVerdict.kind === 'failed') block('ci', 'failed', `Fix ${suitesVerdict.name} ${suitesVerdict.link ?? ''}`.trim());
  else if (ev.pending) block('ci', 'pending', `Wait for ${ev.pending.name} ${ev.pending.link ?? ''}`);
  if (row.route === 'enqueue' && !checks.some(c => c.isRequired))
    block('ci', 'checks_missing', 'Verify required queue checks on this head');
  return { ev, suitesVerdict };
}
function rawChecksOnlySuperseded(rawChecks: AuditedGateResult['rawChecks'], droppedKeys: ReadonlySet<string>): boolean {
  if (!Array.isArray(rawChecks) || !rawChecks.length) return false;
  let bad = 0;
  for (const c of rawChecks) {
    if (bucketClass(c.bucket) === 'pass') continue;
    const link = c.link.trim();
    if (!c.name || !c.bucket || !link || c.bucket === 'pending') return false;
    if (!droppedKeys.has(`${c.name}\0${c.bucket}\0${link}`)) return false;
    bad++;
  }
  return bad > 0;
}
function applyGateVerdict(
  gate: AuditedGateResult,
  checks: Check[],
  ev: ReturnType<typeof evaluateChecks>,
  row: Row,
  block: Block,
) {
  const dropped = checks.length > 0 ? supersededDroppedChecks(checks, ev.effective) : new Set<string>();
  const reconciled = gate.verdict === 'FAIL' && checks.length > 0 &&
    !ev.missing.length && !ev.failed && !ev.pending &&
    gate.headGreen === true &&
    rawChecksOnlySuperseded(gate.rawChecks, dropped) &&
    gateOnlySuperseded(gate.lines, dropped);
  if (gate.verdict === 'NO_CHECKS' && !checks.length && !ev.missing.length && row.route === 'land-and-deploy') {
    row.advisory.push('No checks configured. Keep the landing route’s explicit no-CI approval.');
  } else if (reconciled) {
    row.advisory.push('Superseded check run reconciled by latest run per workflow/app.');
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
    if (seen.has(r.pr)) { if (!r.reasons.includes('cycle')) r.reasons.push('cycle'); r.next = 'Resolve the dependency cycle'; }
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
  const stateCounts: Record<State, number> = {
    eligible: 0, draft: 0, hold: 0, conflict: 0, dependency: 0, review: 0, ci: 0, queued: 0, unknown: 0,
  };
  for (const r of rows) stateCounts[r.state]++;
  return { landNow: rows.filter(r => !group(r)).map(r => r.pr), finishNext: rows.filter(r => group(r) === 1).map(r => r.pr),
    followUp: rows.filter(r => group(r) === 2).map(r => r.pr), stateCounts, groups, unsorted: [...remaining], rows, children };
}
export interface DriftSummary { added: number[]; removed: number[]; headChanged: number[] }
export interface ConfidenceSummary {
  level: 'high' | 'degraded' | 'low';
  verifiedAuthority: boolean;
  unknownCount: number;
  driftedCount: number;
  reasons: string[];
}
export function buildConfidence(opts: {
  authority: Authority;
  unknownCount: number;
  observed: number;
  driftedCount: number;
  baseMoved?: boolean;
  filtered?: boolean;
}): ConfidenceSummary {
  const reasons: string[] = [];
  if (opts.authority === 'unknown') reasons.push('authority_unknown');
  else if (opts.authority === 'insufficient') reasons.push('authority_insufficient');
  if (opts.baseMoved) reasons.push('base_moved');
  if (opts.driftedCount > 0) reasons.push('membership_drift');
  if (opts.unknownCount > 0) reasons.push('unknown_rows');
  if (opts.filtered) reasons.push('filtered_view');
  const level: ConfidenceSummary['level'] =
    opts.authority !== 'verified' || opts.baseMoved || (opts.observed > 0 && opts.unknownCount === opts.observed)
      ? 'low'
      : opts.driftedCount > 0 || opts.unknownCount > 0 || opts.filtered
        ? 'degraded'
        : 'high';
  return {
    level,
    verifiedAuthority: opts.authority === 'verified',
    unknownCount: opts.unknownCount,
    driftedCount: opts.driftedCount,
    reasons,
  };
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
function reconcileDrift(
  rows: Row[],
  pullByPr: ReadonlyMap<number, Pull>,
  all: readonly Pull[],
  t: Target,
  knownIds: ReadonlySet<string>,
  filteredView: boolean,
): DriftSummary {
  const selected = all.filter(x => x.baseRefName === t.base);
  const selectedById = new Map(selected.map(x => [x.id, x]));
  const drift: DriftSummary = { added: [], removed: [], headChanged: [] };
  for (const r of rows) {
    const orig = pullByPr.get(r.pr);
    const currentPull = orig ? selectedById.get(orig.id) : undefined;
    if (!currentPull) {
      r.state = 'unknown';
      if (!r.reasons.includes('membership_changed')) r.reasons.push('membership_changed');
      r.next = 'PR closed, merged, or retargeted during scan; refresh';
      r.command = null;
      drift.removed.push(r.pr);
    } else if (currentPull.headRefOid !== r.head) {
      r.state = 'unknown';
      if (!r.reasons.includes('head_changed')) r.reasons.push('head_changed');
      r.next = 'Refresh review and CI for the new head';
      r.command = null;
      drift.headChanged.push(r.pr);
    }
  }
  for (const x of selected) {
    if (knownIds.has(x.id)) continue;
    drift.added.push(x.number);
    if (filteredView) continue;
    rows.push({
      pr: x.number, head: x.headRefOid, url: x.url ?? `https://github.com/${t.repo}/pull/${x.number}`,
      owner: x.author?.login ?? 'unknown', handoff: null, depends: [], state: 'unknown',
      reasons: ['membership_changed'], next: 'PR opened or retargeted during scan; refresh',
      advisory: [], unblocks: 0, route: 'unknown', command: null, checks: [], decision: null,
      mergeStatus: 'UNKNOWN', evidence: digest([x]),
    });
  }
  drift.added.sort((a, b) => a - b);
  drift.removed.sort((a, b) => a - b);
  drift.headChanged.sort((a, b) => a - b);
  return drift;
}
export async function inventory(
  api: GitHub,
  t: Target,
  pulls: Pull[],
  identity: Pick<Identity, 'actor' | 'permission' | 'defaultBase'> & Partial<Pick<Identity, 'authority' | 'authoritySource' | 'authenticatedUser'>>,
  events: Evidence[],
  source: string | undefined,
  now: number,
  providedNotes?: NotesReader,
  initialTargetIds?: ReadonlySet<string>,
  isFiltered?: boolean,
) {
  const rows: Row[] = [];
  const identityLocal = repoIdentity(process.cwd());
  const localRepo = identityLocal.url.toLowerCase() === `https://github.com/${t.repo}`;
  const repoKeys = repoKeysFor(t.repo, localRepo ? identityLocal.keys : []);
  const needsNotes = Boolean(t.policy && (t.policy.merge === 'direct' || t.policy.train || t.policy.changelog_fragments));
  const notes = providedNotes ?? resolveNotesSource(api, localRepo, needsNotes);
  const checkCandidates = pulls.filter(p => !p.isDraft && sha(p.headRefOid) && p.mergeable === 'MERGEABLE');
  const batchedSuites = new Map<number, CheckSuitesConnection | null>();
  const missingCommits = new Set<number>();
  const [, batchedChecks] = await runConcurrentPair(
    async signal => {
      if (!needsNotes || notes.mode !== 'github') return;
      const prefetchKeys: string[] = [];
      for (const rk of repoKeys) prefetchKeys.push(`gstack-trains:freeze:${rk}`);
      for (const p of pulls) {
        if (!sha(p.headRefOid)) continue;
        for (const rk of repoKeys) prefetchKeys.push(`gstack-trains:ready:${rk}:${p.number}:${p.headRefOid}`);
      }
      await notes.prefetchAsync(prefetchKeys, signal);
    },
    async signal => {
      if (!checkCandidates.length) return null;
      if (typeof api.checksBatchAsync === 'function') {
        return api.checksBatchAsync(checkCandidates, { allowMissing: true, includeSuites: true, suitesOut: batchedSuites, missingOut: missingCommits, signal });
      }
      if (typeof api.checksBatch === 'function') {
        return api.checksBatch(checkCandidates, { allowMissing: true, includeSuites: true, suitesOut: batchedSuites, missingOut: missingCommits });
      }
      return null;
    },
  );
  const { trains, divergedPrs } = t.policy?.train && localRepo
    ? verifyTrains(repoKeys, notes) : { trains: [] as TrainRecord[], divergedPrs: new Set<string>() };
  const effectiveAuth = resolveAuthority(identity, t);
  const req = requirements(t);
  const classicQueueAvailable = !req.queue && t.access.protected === true && pulls.some(p => p.isMergeQueueEnabled)
    ? Boolean(api.queue(t.base)?.id) : false;
  const external = new Map<number, boolean>();
  const pullByPr = new Map(pulls.map(p => [p.number, p]));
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
    if (effectiveAuth.authority === 'insufficient')
      block('unknown', 'permission', 'Ask a maintainer with write access');
    else if (effectiveAuth.authority === 'unknown')
      block('unknown', 'permission_unknown', 'Verify repository write permission for this GitHub App or token');
    review(t, p, row, block, repoKeys, localRepo, notes, classicQueueAvailable);
    let ciRes: { ev: ReturnType<typeof evaluateChecks>; suitesVerdict: CheckSuitesVerdict } | null = null;
    if (!p.isDraft && sha(row.head) && p.mergeable === 'MERGEABLE') {
      if (missingCommits.has(p.number)) {
        block('unknown', 'head_commit_missing', 'PR head commit unavailable from GitHub; refresh or inspect PR');
        row.command = null;
      } else {
        const checks = batchedChecks?.has(p.number) ? batchedChecks.get(p.number)! : api.checks(p);
        const suites = batchedSuites.has(p.number) ? batchedSuites.get(p.number) : undefined;
        ciRes = ciCheck(t, p, row, block, checks, suites);
      }
    }
    if (!row.reasons.length && p.mergeStateStatus === 'CLEAN' && p.mergeable === 'MERGEABLE' && ciRes) {
      if (row.checks.length === 0 || !batchedChecks?.has(p.number) || ciRes.suitesVerdict.kind === 'fallback') {
        const gate = await api.gate(p);
        applyGateVerdict(gate, row.checks, ciRes.ev, row, block);
      }
    }
    if (p.mergeStateStatus !== 'CLEAN' || p.mergeable !== 'MERGEABLE') block('unknown', 'provider_block', `Check provider status: ${p.mergeStateStatus}`);
    rows.push(row);
  }
  const all: Pull[] = [];
  api.list('', false, all, true);
  const filteredView = Boolean(isFiltered ?? (initialTargetIds && initialTargetIds.size !== pulls.length));
  const drift = reconcileDrift(rows, pullByPr, all, t, initialTargetIds ?? new Set(pulls.map(p => p.id)), filteredView);
  const ordered = order(rows, stackContext(pulls, all, t.repo));
  const driftedCount = drift.added.length + drift.removed.length + drift.headChanged.length;
  const confidence = buildConfidence({
    authority: effectiveAuth.authority,
    unknownCount: ordered.stateCounts.unknown,
    observed: ordered.rows.length,
    driftedCount,
    filtered: filteredView,
  });
  return { ...ordered, drift, confidence };
}
