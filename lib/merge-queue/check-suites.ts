import type { Check } from './provider';

export const CHECK_SUITES_SELECTION =
  'checkSuites(first: 50) { totalCount pageInfo { hasNextPage endCursor } nodes { id status conclusion createdAt app { slug } workflowRun { databaseId url runNumber runAttempt createdAt file { path } workflow { id name } } checkRuns(first: 1) { totalCount } } }';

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
  let hasLinkedSuiteIds = false;
  for (const c of checkRuns) {
    const sid = c.checkSuite?.id;
    if (sid && suiteIds.has(sid)) {
      hasLinkedSuiteIds = true;
      const list = runsBySuiteId.get(sid) ?? [];
      list.push(c);
      runsBySuiteId.set(sid, list);
    }
  }
  const hasPendingCheckRun = checkRuns.some(c => c.status !== 'COMPLETED');
  const hasCancelledCheckRun = checkRuns.some(c => c.status === 'COMPLETED' && c.conclusion === 'CANCELLED');

  // Direct O(1) detection of unreplaced 0-job failed workflow runs (GST-2252 ciAtHead joblessRuns parity)
  const wfSuites = nodes.filter(s => s.workflowRun && typeof s.workflowRun === 'object');
  const started = (s: CheckSuiteNode) => (s.checkRuns?.totalCount ?? 0) > 0;
  const replaces = (o: CheckSuiteNode, w: CheckSuiteNode) =>
    o !== w &&
    workflowKey(o) !== '' &&
    workflowKey(o) === workflowKey(w) &&
    isNewerSuite(o, w) &&
    (started(o) || (o.status.toUpperCase() === 'COMPLETED' && String(o.conclusion ?? '').toUpperCase() !== 'CANCELLED'));

  for (const s of wfSuites) {
    const status = s.status.toUpperCase();
    const conclusion = typeof s.conclusion === 'string' ? s.conclusion.toUpperCase() : null;
    if (status !== 'COMPLETED' || (conclusion !== null && PASS_OR_CANCEL.has(conclusion)) || started(s)) continue;
    if (workflowKey(s) && wfSuites.some(o => replaces(o, s))) continue;
    const label = s.workflowRun?.workflow?.name || s.workflowRun?.file?.path || 'workflow';
    const runId = s.workflowRun?.databaseId ?? s.workflowRun?.runNumber ?? '?';
    return { kind: 'failed', name: `${label} (run ${runId}, no jobs)`, link: s.workflowRun?.url || undefined };
  }

  for (const s of nodes) {
    const runCount = s.checkRuns!.totalCount!;
    const status = s.status.toUpperCase();
    const conclusion = typeof s.conclusion === 'string' ? s.conclusion.toUpperCase() : null;
    const hasWorkflowRun = Boolean(s.workflowRun && typeof s.workflowRun === 'object');
    const runAttempt = typeof s.workflowRun?.runAttempt === 'number' && Number.isFinite(s.workflowRun.runAttempt)
      ? s.workflowRun.runAttempt
      : 1;

    const suiteRuns = hasLinkedSuiteIds ? (runsBySuiteId.get(s.id) ?? []) : checkRuns;
    const suiteHasPending = hasLinkedSuiteIds ? suiteRuns.some(c => c.status !== 'COMPLETED') : hasPendingCheckRun;
    const suiteHasCancelled = hasLinkedSuiteIds
      ? suiteRuns.some(c => c.status === 'COMPLETED' && c.conclusion === 'CANCELLED')
      : hasCancelledCheckRun;

    if (runCount > 0 && suiteRuns.length === 0) {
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
    if (conclusion === 'CANCELLED' && runCount > 0 && !suiteHasCancelled) {
      return { kind: 'fallback', reason: 'cancelled_suite_unseen_in_rollup' };
    }
    if (!PASS_ONLY.has(conclusion) && conclusion !== 'CANCELLED') {
      return { kind: 'fallback', reason: 'check_suite_unknown_conclusion' };
    }
  }

  return { kind: 'ok' };
}
