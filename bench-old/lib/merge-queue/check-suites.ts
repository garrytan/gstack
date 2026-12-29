import { EVALS_WORKFLOW_PATH_RE } from '../ci-advisory';
import type { Check } from './provider';

export const CHECK_SUITES_SELECTION =
  'checkSuites(first: 50) { totalCount pageInfo { hasNextPage endCursor } nodes { id status conclusion createdAt app { slug } workflowRun { databaseId url runNumber runAttempt event createdAt file { path } workflow { id name } } checkRuns(first: 1) { totalCount } } }';

export interface CheckSuiteNode {
  id: string;
  status: string;
  conclusion?: string | null;
  createdAt?: string | null;
  app?: { slug?: string | null; id?: string | null } | null;
  workflowRun?: {
    databaseId?: number | null;
    url?: string | null;
    runNumber?: number | null;
    runAttempt?: number | null;
    event?: string | null;
    createdAt?: string | null;
    file?: { path?: string | null } | null;
    workflow?: { id?: string | null; name?: string | null } | null;
  } | null;
  checkRuns?: { totalCount?: number } | null;
}

export interface CheckSuitesConnection {
  totalCount: number;
  pageInfo?: { hasNextPage: boolean; endCursor?: string | null } | null;
  nodes?: (CheckSuiteNode | null)[] | null;
}

export type CheckSuitesVerdict =
  | { kind: 'ok' }
  | { kind: 'failed'; name: string; link?: string }
  | { kind: 'fallback'; reason: string };

const PASS_OR_CANCEL = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL', 'CANCELLED']);
const PASS_ONLY = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);

function workflowKey(s: CheckSuiteNode): string {
  const wr = s.workflowRun;
  if (!wr) return '';
  return String(wr.workflow?.id || wr.file?.path || wr.workflow?.name || '');
}

function suiteOrder(s: CheckSuiteNode): readonly [number, number] {
  const ts = Date.parse(String(s.workflowRun?.createdAt ?? s.createdAt ?? ''));
  const time = Number.isFinite(ts) ? ts : 0;
  const id = Number(s.workflowRun?.databaseId ?? s.workflowRun?.runNumber) || 0;
  return [time, id] as const;
}

function isNewerSuite(a: CheckSuiteNode, b: CheckSuiteNode): boolean {
  const [ta, ia] = suiteOrder(a);
  const [tb, ib] = suiteOrder(b);
  if (ta > 0 && tb > 0 && ta !== tb) return ta > tb;
  if (ta === tb && ia > 0 && ib > 0 && ia !== ib) return ia > ib;
  return false;
}

/**
 * Evaluate Commit.checkSuites(first: 50) against statusCheckRollup checks with full ciAtHead
 * parity (0-job failed workflow runs and earlier-suite-attempt hidden failures).
 * Strictly fails closed (`fallback`) whenever checkSuites is absent, null, truncated, malformed,
 * contains reruns (runAttempt > 1), in-flight suites, failed job-bearing suites, or shows any
 * suite/rollup discrepancy that requires live api.gate(p) verification.
 */
export function evaluateCheckSuites(
  suites: CheckSuitesConnection | null | undefined,
  checks: readonly Check[],
): CheckSuitesVerdict {
  if (!suites || typeof suites !== 'object') return { kind: 'fallback', reason: 'check_suites_missing' };
  if (!Number.isSafeInteger(suites.totalCount) || suites.totalCount < 0) return { kind: 'fallback', reason: 'check_suites_invalid' };
  if (typeof suites.pageInfo?.hasNextPage !== 'boolean') return { kind: 'fallback', reason: 'check_suites_pageinfo_missing' };
  if (suites.pageInfo.hasNextPage) return { kind: 'fallback', reason: 'check_suites_truncated' };
  if (!Array.isArray(suites.nodes) || suites.nodes.length !== suites.totalCount) {
    return { kind: 'fallback', reason: 'check_suites_incomplete' };
  }

  const nodes: CheckSuiteNode[] = [];
  const suiteIds = new Set<string>();
  for (const raw of suites.nodes) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id || typeof raw.status !== 'string' || !raw.status) {
      return { kind: 'fallback', reason: 'check_suite_malformed' };
    }
    const cnt = raw.checkRuns?.totalCount;
    if (typeof cnt !== 'number' || !Number.isSafeInteger(cnt) || cnt < 0) {
      return { kind: 'fallback', reason: 'check_suite_runs_malformed' };
    }
    if (suiteIds.has(raw.id)) return { kind: 'fallback', reason: 'check_suite_duplicate' };
    suiteIds.add(raw.id);
    nodes.push(raw);
  }

  const checkRuns = checks.filter(c => !c.state);
  if (checkRuns.length > 0 && nodes.length === 0) {
    return { kind: 'fallback', reason: 'check_suites_empty_with_check_runs' };
  }
  const runsBySuiteId = new Map<string, Check[]>();
  let linkedCount = 0;
  let unlinkedCount = 0;
  for (const c of checkRuns) {
    const sid = typeof c.checkSuite?.id === 'string' ? c.checkSuite.id.trim() : '';
    if (sid) {
      if (!suiteIds.has(sid)) {
        return { kind: 'fallback', reason: 'check_run_suite_unlinked' };
      }
      linkedCount++;
      const list = runsBySuiteId.get(sid) ?? [];
      list.push(c);
      runsBySuiteId.set(sid, list);
    } else {
      unlinkedCount++;
    }
  }
  if (linkedCount > 0 && unlinkedCount > 0) {
    return { kind: 'fallback', reason: 'check_run_suite_mixed' };
  }
  const hasLinkedSuiteIds = linkedCount > 0;
  const suitesWithRuns = nodes.filter(s => (s.checkRuns?.totalCount ?? 0) > 0).length;
  if (!hasLinkedSuiteIds && unlinkedCount > 0 && suitesWithRuns > 1) {
    return { kind: 'fallback', reason: 'check_run_suite_ambiguous' };
  }
  const totalExpectedRuns = nodes.reduce((sum, s) => sum + (s.checkRuns?.totalCount ?? 0), 0);
  const hasPendingCheckRun = checkRuns.some(c => c.status !== 'COMPLETED');
  const hasCancelledCheckRun = checkRuns.some(c => c.status === 'COMPLETED' && c.conclusion === 'CANCELLED');

  // Direct O(1) detection of unreplaced 0-job failed workflow runs (GST-2252 ciAtHead joblessRuns parity)
  const wfSuites = nodes.filter(s => s.workflowRun && typeof s.workflowRun === 'object');
  const started = (s: CheckSuiteNode) => (s.checkRuns?.totalCount ?? 0) > 0;
  const normEvent = (s: CheckSuiteNode) =>
    typeof s.workflowRun?.event === 'string' && s.workflowRun.event.trim()
      ? s.workflowRun.event.trim().toLowerCase()
      : null;
  const candidateReplaces = (o: CheckSuiteNode, w: CheckSuiteNode) =>
    o !== w &&
    workflowKey(o) !== '' &&
    workflowKey(o) === workflowKey(w) &&
    isNewerSuite(o, w) &&
    String(o.conclusion ?? '').toUpperCase() !== 'SKIPPED' &&
    (started(o) || (o.status.toUpperCase() === 'COMPLETED' && String(o.conclusion ?? '').toUpperCase() !== 'CANCELLED'));

  for (const s of wfSuites) {
    const status = s.status.toUpperCase();
    const conclusion = typeof s.conclusion === 'string' ? s.conclusion.toUpperCase() : null;
    if (status !== 'COMPLETED' || (conclusion !== null && PASS_OR_CANCEL.has(conclusion)) || started(s)) continue;
    if (workflowKey(s)) {
      const candidates = wfSuites.filter(o => candidateReplaces(o, s));
      if (candidates.length > 0) {
        const wEv = normEvent(s);
        if (candidates.some(o => {
          const oEv = normEvent(o);
          return wEv !== null && oEv !== null && !(wEv === 'workflow_dispatch' && oEv === 'pull_request');
        })) continue;
        if (candidates.some(o => wEv === null || normEvent(o) === null)) {
          return { kind: 'fallback', reason: 'jobless_failed_suite_event_unknown' };
        }
      }
    }
    const label = s.workflowRun?.workflow?.name || s.workflowRun?.file?.path || 'workflow';
    const runId = s.workflowRun?.databaseId ?? s.workflowRun?.runNumber ?? '?';
    return { kind: 'failed', name: `${label} (run ${runId}, no jobs)`, link: s.workflowRun?.url || undefined };
  }

  for (const s of nodes) {
    const runCount = s.checkRuns!.totalCount!;
    const status = s.status.toUpperCase();
    const conclusion = typeof s.conclusion === 'string' ? s.conclusion.toUpperCase() : null;
    const hasWorkflowRun = Boolean(s.workflowRun && typeof s.workflowRun === 'object');
    let runAttempt = 1;
    if (hasWorkflowRun) {
      const att = s.workflowRun?.runAttempt;
      if (typeof att !== 'number' || !Number.isSafeInteger(att) || att < 1) {
        return { kind: 'fallback', reason: 'workflow_run_attempt_invalid' };
      }
      runAttempt = att;
    }

    const suiteRuns = hasLinkedSuiteIds ? (runsBySuiteId.get(s.id) ?? []) : checkRuns;
    const suiteHasPending = hasLinkedSuiteIds ? suiteRuns.some(c => c.status !== 'COMPLETED') : hasPendingCheckRun;
    const suiteHasCancelled = hasLinkedSuiteIds
      ? suiteRuns.some(c => c.status === 'COMPLETED' && c.conclusion === 'CANCELLED')
      : hasCancelledCheckRun;

    if (runCount > 0 && (hasLinkedSuiteIds ? suiteRuns.length < runCount : checkRuns.length < totalExpectedRuns)) {
      return { kind: 'fallback', reason: hasLinkedSuiteIds ? 'suite_runs_missing_from_rollup' : 'rollup_missing_suite_runs' };
    }
    if (runAttempt > 1) return { kind: 'fallback', reason: 'workflow_rerun_needs_gate' };
    if (status !== 'COMPLETED') {
      if (hasWorkflowRun) {
        if (runCount === 0) return { kind: 'fallback', reason: 'workflow_run_in_flight_no_jobs' };
        if (!suiteHasPending) return { kind: 'fallback', reason: 'workflow_run_in_flight_unseen' };
      } else if (status === 'IN_PROGRESS') {
        if (runCount === 0) return { kind: 'fallback', reason: 'check_suite_in_progress_no_jobs' };
        if (!suiteHasPending) return { kind: 'fallback', reason: 'check_suite_in_progress_unseen' };
      } else if (runCount > 0 && !suiteHasPending) {
        return { kind: 'fallback', reason: 'check_suite_pending_unseen' };
      }
      continue;
    }
    if (conclusion === null || !PASS_OR_CANCEL.has(conclusion)) {
      if (runCount > 0) return { kind: 'fallback', reason: 'failed_suite_needs_gate' };
      if (!hasWorkflowRun) {
        const appLabel = s.app?.slug || 'check-suite';
        return { kind: 'failed', name: `${appLabel} (suite ${s.id}, no jobs)` };
      }
      continue;
    }
    if (conclusion === 'CANCELLED' && runCount > 0) {
      if (!suiteHasCancelled) return { kind: 'fallback', reason: 'cancelled_suite_unseen_in_rollup' };
      if (hasWorkflowRun) {
        const wfPath = s.workflowRun?.file?.path ?? '';
        const wfEv = normEvent(s);
        if (!wfPath || wfEv === null || (EVALS_WORKFLOW_PATH_RE.test(wfPath) && wfEv === 'workflow_dispatch')) {
          return { kind: 'fallback', reason: 'cancelled_evals_dispatch_needs_gate' };
        }
      }
    }
    if (!PASS_ONLY.has(conclusion) && conclusion !== 'CANCELLED') {
      return { kind: 'fallback', reason: 'check_suite_unknown_conclusion' };
    }
  }

  return { kind: 'ok' };
}

export const isCheckPending = (c: Check) => (c.state ? ['PENDING', 'EXPECTED'].includes(c.state) : c.status !== 'COMPLETED');
export const isCheckFailed = (c: Check) => (c.state ? !['SUCCESS', 'PENDING', 'EXPECTED'].includes(c.state) :
  c.status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion ?? ''));
export const isCheckSuccess = (c: Check) => (c.state ? c.state === 'SUCCESS' : c.status === 'COMPLETED' && c.conclusion === 'SUCCESS');
const parseCheckTime = (s?: string | null) => (typeof s === 'string' && s ? Date.parse(s) : NaN);
function checkProvider(c: Check): string {
  if (typeof c.provider === 'string' && c.provider) return c.provider;
  if (c.state) return c.creator?.login ?? '';
  const wfRun = c.checkSuite?.workflowRun;
  const wf = wfRun?.workflow;
  if (wf?.id || wf?.name) {
    const isEvalsDispatch =
      EVALS_WORKFLOW_PATH_RE.test(wfRun?.file?.path ?? '') &&
      String(wfRun?.event ?? '').trim().toLowerCase() === 'workflow_dispatch';
    return `wf:${isEvalsDispatch ? 'evals-dispatch:' : ''}${wf.id ?? wf.name}`;
  }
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
const checkBucketKey = (c: Check) => `${c.state ? 'status' : 'check'}:${checkProvider(c)}\0${c.name}`;
const workflowSuiteId = (c: Check): string | null =>
  !c.state && c.checkSuite?.workflowRun && typeof c.checkSuite.id === 'string' && c.checkSuite.id
    ? c.checkSuite.id
    : null;
const isPendingOlder = (p: CheckStamp, comp: CheckStamp) =>
  (p.time > 0 && p.time < comp.time) || (p.time === 0 && p.dbId > 0 && comp.dbId > 0 && p.dbId < comp.dbId);

export function latestChecks(checks: Check[]): Check[] {
  type Slot = { items: Check[]; stamp: CheckStamp };
  type SuiteBucket = { items: Check[]; completed?: CheckStamp; pending?: CheckStamp };
  type Bucket = { completed?: Slot; pending?: Slot; suites?: Map<string, SuiteBucket>; required: boolean };
  const buckets = new Map<string, Bucket>();
  const standalone: Check[] = [];
  for (const c of checks) {
    const st = checkStamp(c);
    if (!c.name || !st) { standalone.push(c); continue; }
    const key = checkBucketKey(c);
    const b = buckets.get(key) ?? { required: false };
    if (c.isRequired) b.required = true;
    const sid = workflowSuiteId(c);
    if (sid) {
      const suites = b.suites ?? (b.suites = new Map<string, SuiteBucket>());
      const sb = suites.get(sid) ?? { items: [] };
      sb.items.push(c);
      const sSlot = st.pending ? 'pending' : 'completed';
      if (!sb[sSlot] || compareStamp(st, sb[sSlot]!) > 0) sb[sSlot] = st;
      suites.set(sid, sb);
    } else {
      const slot = st.pending ? 'pending' : 'completed';
      const cur = b[slot];
      if (!cur) b[slot] = { items: [c], stamp: st };
      else {
        const cmp = compareStamp(st, cur.stamp);
        if (cmp > 0) b[slot] = { items: [c], stamp: st };
        else if (cmp === 0) cur.items.push(c);
      }
    }
    buckets.set(key, b);
  }
  const out: Check[] = [];
  const applyReq = (items: Check[], req: boolean) => req ? items.map(c => c.isRequired ? c : { ...c, isRequired: true }) : items;
  const emitPair = (pending: Slot | undefined, completed: Slot | undefined, req: boolean) => {
    if (pending && completed) {
      if (isPendingOlder(pending.stamp, completed.stamp)) out.push(...applyReq(completed.items, req), ...applyReq(pending.items, req));
      else out.push(...applyReq(pending.items, req));
    } else if (pending) out.push(...applyReq(pending.items, req));
    else if (completed) out.push(...applyReq(completed.items, req));
  };
  for (const b of buckets.values()) {
    emitPair(b.pending, b.completed, b.required);
    if (b.suites?.size) {
      let bestComp: { ids: Set<string>; items: Check[]; stamp: CheckStamp } | undefined;
      let bestPend: { ids: Set<string>; items: Check[]; stamp: CheckStamp } | undefined;
      for (const [sid, sb] of b.suites) {
        if (sb.completed) {
          const cmp = bestComp ? compareStamp(sb.completed, bestComp.stamp) : 1;
          if (cmp > 0) bestComp = { ids: new Set([sid]), items: [...sb.items], stamp: sb.completed };
          else if (cmp === 0) { bestComp!.ids.add(sid); bestComp!.items.push(...sb.items); }
        }
        if (sb.pending) {
          const cmp = bestPend ? compareStamp(sb.pending, bestPend.stamp) : 1;
          if (cmp > 0) bestPend = { ids: new Set([sid]), items: [...sb.items], stamp: sb.pending };
          else if (cmp === 0) { bestPend!.ids.add(sid); bestPend!.items.push(...sb.items); }
        }
      }
      const picked: Check[] = [];
      const seen = new Set<string>();
      const pushUnique = (items: Check[]) => { for (const c of items) if (!seen.has(c.id)) { seen.add(c.id); picked.push(c); } };
      if (bestPend && bestComp) {
        const sharesSuite = [...bestPend.ids].some(id => bestComp!.ids.has(id));
        if (sharesSuite || isPendingOlder(bestPend.stamp, bestComp.stamp)) { pushUnique(bestComp.items); pushUnique(bestPend.items); }
        else pushUnique(bestPend.items);
      } else if (bestPend) pushUnique(bestPend.items);
      else if (bestComp) pushUnique(bestComp.items);
      out.push(...applyReq(picked, b.required));
    }
  }
  return [...out, ...standalone];
}
function checkBuckets(c: Check): readonly string[] {
  if (!c.state && c.conclusion === 'CANCELLED') return ['cancel', 'fail'];
  return ['fail'];
}
export function supersededDroppedChecks(all: Check[], effective: Check[]): Set<string> {
  const keptIds = new Set(effective.map(c => c.id));
  const keptWorkflowSuites = new Map<string, Set<string>>();
  for (const c of effective) {
    const sid = workflowSuiteId(c);
    if (!sid || !c.name) continue;
    const key = checkBucketKey(c);
    const set = keptWorkflowSuites.get(key) ?? new Set<string>();
    set.add(sid);
    keptWorkflowSuites.set(key, set);
  }
  const out = new Set<string>();
  for (const c of all) {
    if (keptIds.has(c.id)) continue;
    if (!c.name || !isCheckFailed(c)) continue;
    const sid = workflowSuiteId(c);
    if (sid && keptWorkflowSuites.get(checkBucketKey(c))?.has(sid)) continue;
    const link = typeof c.link === 'string' ? c.link.trim() : '';
    if (!link) continue;
    for (const bucket of checkBuckets(c)) out.add(`${c.name}\0${bucket}\0${link}`);
  }
  return out;
}
export function gateOnlySuperseded(lines: readonly string[], droppedKeys: ReadonlySet<string>): boolean {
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
