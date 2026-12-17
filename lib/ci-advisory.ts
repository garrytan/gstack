/**
 * ci-advisory — classifies non-gating CI observers and ordinary-PR no-op eval
 * wrapper check runs so ciAtHead (lib/ship-queue.ts) does not let dead
 * learning-only observers or non-gating PR eval summaries block merges.
 *
 * Fail-closed invariants (by check name, workflow path, and event):
 * - Standard repository checks, security/supply-chain workflows, and bot
 *   checks stay blocking.
 * - build-image stays blocking whenever it runs, fails, is pending, or is
 *   absent from a pull_request evals.yml run (sole PR gate for
 *   .github/docker/Dockerfile.ci, bun.lock, and patches/**).
 * - Tier-1 paid evals.yml runs (every workflow_dispatch train/screen/bisect/
 *   dispatch run, and any pull_request run where a paid eval job is active or
 *   non-skipped) stay blocking.
 * - Only pull_request runs of .github/workflows/evals.yml whose latest attempt
 *   ran jobs with positive pr-summary evidence (non-skipped screen-summary,
 *   registered build-image, zero active/non-skipped paid eval jobs, and no
 *   unexplained workflow-level failure) classify their wrapper jobs as
 *   advisory.
 */

export interface AdvisoryCheck {
  name: string;
  status: string;
  conclusion: string | null;
  reason: string;
}

export interface AdvisoryEntry {
  run: Record<string, unknown>;
  check: AdvisoryCheck;
}

const LEARNING_OBSERVER_RE = /^Trunk Dynamic CI \(learning only(?:, [^)]+)?\)$/i;
const EVALS_WORKFLOW_PATH_RE = /(?:^|\/)\.github\/workflows\/evals\.yml$/;
const PASSING_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);
const CONCRETE_FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);

const EVALS_PAID_GATE_JOBS = [
  'plan-slices',
  'eval-slices',
  'rerun-plan',
  'eval-rerun',
  'train-bisect',
  'slices-report',
  'train-check',
] as const;

const EVALS_PR_WRAPPER_JOBS = new Set<string>([
  'route',
  'screen-summary',
  'readiness',
  'readiness-comment',
  'recover-receipts',
  'slices-comment',
]);

const suiteIdOf = (r: Record<string, unknown>): string =>
  String((r.check_suite as { id?: unknown } | null | undefined)?.id ?? '');

const isSkipped = (r: Record<string, unknown>): boolean =>
  r.status === 'completed' && String(r.conclusion ?? '') === 'skipped';

const isPassingCompleted = (r: Record<string, unknown>): boolean =>
  r.status === 'completed' && PASSING_CONCLUSIONS.has(String(r.conclusion ?? ''));

const runCompletedAt = (r: Record<string, unknown>): number =>
  typeof r.completed_at === 'string' ? Date.parse(r.completed_at) : NaN;

const runIdNum = (r: Record<string, unknown>): number =>
  typeof r.id === 'number' ? r.id : Number(r.id) || 0;

function wrapperCheckKey(r: Record<string, unknown>): string | null {
  if (typeof r.name !== 'string' || !r.name) return null;
  const app = (r.app as { id?: unknown } | null | undefined)?.id;
  return `${typeof app === 'number' || typeof app === 'string' ? app : ''}\0${r.name}`;
}

function isLearningObserverCheck(name: string): boolean {
  return LEARNING_OBSERVER_RE.test(name);
}

function isPaidEvalGateJob(name: string): boolean {
  return EVALS_PAID_GATE_JOBS.some(job => name === job || name.startsWith(`${job} (`));
}

/**
 * Identify pull_request-only evals.yml suites with zero non-skipped paid jobs
 * (prNoPaidEvalsSuites) and their ordinary pr-summary subset
 * (ordinaryPrEvalSuites, unconditionally requiring a registered build-image
 * check run, non-skipped screen-summary, and no unexplained workflow failure).
 */
function classifyPrEvalSuites(
  candidates: Array<Record<string, unknown>>,
  workflowRuns: Array<Record<string, unknown>>,
  latestSuites?: Set<string>,
): { ordinaryPrEvalSuites: Set<string>; completedOrdinaryPrEvalSuites: Set<string>; prNoPaidEvalsSuites: Set<string>; unexplainedFailedEvalSuites: Set<string> } {
  const evalsPrSuites = new Set<string>();
  const nonOrdinarySuites = new Set<string>();
  const failedWorkflowSuites = new Set<string>();
  const cancelledWorkflowSuites = new Set<string>();
  const incompleteWorkflowSuites = new Set<string>();
  for (const w of workflowRuns) {
    const suite = String(w.check_suite_id ?? '');
    if (!suite) continue;
    const isPrEvals = EVALS_WORKFLOW_PATH_RE.test(String(w.path ?? '')) && String(w.event ?? '') === 'pull_request';
    if (isPrEvals) {
      evalsPrSuites.add(suite);
      if (w.status === 'completed') {
        const conc = String(w.conclusion ?? '');
        if (conc === 'cancelled') cancelledWorkflowSuites.add(suite);
        else if (!PASSING_CONCLUSIONS.has(conc)) failedWorkflowSuites.add(suite);
      } else {
        incompleteWorkflowSuites.add(suite);
      }
    } else {
      nonOrdinarySuites.add(suite);
    }
  }
  for (const suite of nonOrdinarySuites) evalsPrSuites.delete(suite);

  const bySuite = new Map<string, Array<Record<string, unknown>>>();
  for (const r of candidates) {
    const suite = suiteIdOf(r);
    if (!suite || !evalsPrSuites.has(suite)) continue;
    const list = bySuite.get(suite);
    if (list) list.push(r);
    else bySuite.set(suite, [r]);
  }
  const prNoPaidEvalsSuites = new Set<string>();
  const ordinaryPrEvalSuites = new Set<string>();
  const completedOrdinaryPrEvalSuites = new Set<string>();
  const unexplainedFailedEvalSuites = new Set<string>();
  for (const [suite, runs] of bySuite) {
    const hasNonSkippedPaidJob = runs.some(r => isPaidEvalGateJob(String(r.name ?? '')) && !isSkipped(r));
    if (hasNonSkippedPaidJob) continue;
    prNoPaidEvalsSuites.add(suite);
    const hasExplainingFailure = runs.some(
      r => !isLearningObserverCheck(String(r.name ?? ''))
        && r.status === 'completed'
        && CONCRETE_FAILURE_CONCLUSIONS.has(String(r.conclusion ?? '')),
    );
    if (failedWorkflowSuites.has(suite) && !hasExplainingFailure) {
      unexplainedFailedEvalSuites.add(suite);
    }
    if (latestSuites && !latestSuites.has(suite)) continue;
    const hasPrSummary = runs.some(r => String(r.name ?? '') === 'screen-summary' && !isSkipped(r));
    const buildImageRan = runs.some(r => String(r.name ?? '') === 'build-image' && !isSkipped(r));
    if (!hasPrSummary || !buildImageRan) continue;
    if (cancelledWorkflowSuites.has(suite)) continue;
    if (failedWorkflowSuites.has(suite) && !hasExplainingFailure) continue;
    ordinaryPrEvalSuites.add(suite);
    if (!incompleteWorkflowSuites.has(suite)) completedOrdinaryPrEvalSuites.add(suite);
  }
  return { ordinaryPrEvalSuites, completedOrdinaryPrEvalSuites, prNoPaidEvalsSuites, unexplainedFailedEvalSuites };
}

/**
 * Partition check runs before latestRunPerName so learning-only observers,
 * ordinary-PR eval wrappers, and skipped/non-failing pull_request-only eval
 * no-ops cannot overwrite earlier Tier-1 workflow_dispatch failures or hide
 * earlier failed attempts, while still letting a strictly newer passing
 * ordinary-PR wrapper supersede an earlier failed/cancelled pull_request-only
 * wrapper.
 */
export function partitionAdvisoryChecks(
  candidates: Array<Record<string, unknown>>,
  workflowRuns: Array<Record<string, unknown>>,
  latestSuites?: Set<string>,
): { gating: Array<Record<string, unknown>>; advisory: AdvisoryEntry[]; ordinaryPrEvalSuites: Set<string>; unexplainedFailedEvalSuites: Set<string> } {
  const { ordinaryPrEvalSuites, completedOrdinaryPrEvalSuites, prNoPaidEvalsSuites, unexplainedFailedEvalSuites } = classifyPrEvalSuites(candidates, workflowRuns, latestSuites);
  const newestPassingWrapper = new Map<string, { rank: number; id: number }>();
  for (const r of candidates) {
    const suite = suiteIdOf(r);
    const name = String(r.name ?? '');
    if (!suite || !completedOrdinaryPrEvalSuites.has(suite) || !EVALS_PR_WRAPPER_JOBS.has(name)) continue;
    if (r.status !== 'completed' || String(r.conclusion ?? '') !== 'success') continue;
    const rank = runCompletedAt(r);
    const key = wrapperCheckKey(r);
    if (!key || Number.isNaN(rank)) continue;
    const id = runIdNum(r);
    const cur = newestPassingWrapper.get(key);
    if (!cur || rank > cur.rank || (rank === cur.rank && id > cur.id)) {
      newestPassingWrapper.set(key, { rank, id });
    }
  }

  const gating: Array<Record<string, unknown>> = [];
  const advisory: AdvisoryEntry[] = [];

  for (const r of candidates) {
    const name = String(r.name ?? '');
    const status = String(r.status ?? '');
    const conclusion = r.conclusion === undefined || r.conclusion === null ? null : String(r.conclusion);
    const suite = suiteIdOf(r);

    if (isLearningObserverCheck(name)) {
      advisory.push({ run: r, check: { name, status, conclusion, reason: 'learning-only observer' } });
      continue;
    }

    if (suite && prNoPaidEvalsSuites.has(suite)) {
      if (ordinaryPrEvalSuites.has(suite) && EVALS_PR_WRAPPER_JOBS.has(name)) {
        advisory.push({ run: r, check: { name, status, conclusion, reason: 'ordinary-pr eval wrapper' } });
        continue;
      }
      if ((isPaidEvalGateJob(name) || name === 'build-image') && isSkipped(r)) {
        advisory.push({ run: r, check: { name, status, conclusion, reason: 'ordinary-pr eval no-op' } });
        continue;
      }
      if (EVALS_PR_WRAPPER_JOBS.has(name) && isPassingCompleted(r)) {
        advisory.push({ run: r, check: { name, status, conclusion, reason: 'ordinary-pr eval no-op' } });
        continue;
      }
      if (EVALS_PR_WRAPPER_JOBS.has(name) && status === 'completed') {
        const rank = runCompletedAt(r);
        const key = wrapperCheckKey(r);
        const win = key && !Number.isNaN(rank) ? newestPassingWrapper.get(key) : undefined;
        if (win && (win.rank > rank || (win.rank === rank && win.id > runIdNum(r)))) {
          advisory.push({ run: r, check: { name, status, conclusion, reason: 'superseded ordinary-pr eval wrapper' } });
          continue;
        }
      }
    }

    gating.push(r);
  }

  return { gating, advisory, ordinaryPrEvalSuites, unexplainedFailedEvalSuites };
}
