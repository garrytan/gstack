/**
 * ci-advisory — post-partitions judged CI check runs in ciAtHead
 * (lib/ship-queue.ts) to separate completed learning-only observers and
 * completed ordinary-PR eval summary wrappers without altering latestSuites,
 * candidates, or in-progress/cancelled workflow semantics. It also sets aside
 * the jobs of a free-tests.yml run that are still going when its required check
 * `free-tests` has passed: that check waits for every job the change needs
 * (scripts/free-tests-watch.ts), such as the macOS tests only when a changed
 * path reaches them, and a Mac can take half an hour to come.
 *
 * Fail-closed invariants (by check name, workflow path, event, and completion):
 * - Standard repository checks, security/supply-chain workflows, and bot
 *   checks stay blocking.
 * - build-image stays blocking whenever it runs, fails, is pending, or is
 *   absent from a pull_request evals.yml run (sole PR gate for
 *   .github/docker/Dockerfile.ci, bun.lock, and patches/**).
 * - Tier-1 paid evals.yml runs (every workflow_dispatch train/screen/bisect/
 *   dispatch run, isolated via findEvalsDispatchSuites in latestRunPerName, and
 *   any pull_request run where a paid eval job is active or non-skipped) stay
 *   blocking.
 * - In-progress, queued, cancelled, and unexplained failed workflows are never
 *   classified as advisory, except those unfinished free-tests.yml jobs of a
 *   pull_request run. One that finished red stays blocking.
 */

export interface AdvisoryCheck {
  name: string;
  status: string;
  conclusion: string | null;
  reason: string;
}

const LEARNING_OBSERVER_RE = /^Trunk Dynamic CI \(learning only(?:, [^)]+)?\)$/i;
export const EVALS_WORKFLOW_PATH_RE = /(?:^|\/)\.github\/workflows\/evals\.yml$/;
const FREE_TESTS_WORKFLOW_PATH_RE = /(?:^|\/)\.github\/workflows\/free-tests\.yml$/;
const PASSING_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);
const CONCRETE_FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out']);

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

const normEvent = (w: Record<string, unknown>): string =>
  String(w.event ?? '').trim().toLowerCase();

function isLearningObserverCheck(name: string): boolean {
  return LEARNING_OBSERVER_RE.test(name);
}

function isPaidEvalGateJob(name: string): boolean {
  return EVALS_PAID_GATE_JOBS.some(job => name === job || name.startsWith(`${job} (`));
}

/**
 * Check suite IDs belonging to workflow_dispatch runs of .github/workflows/evals.yml.
 * latestRunPerName namespaces these suites separately so an ordinary pull_request
 * evals.yml run on the same SHA can never overwrite a Tier-1 dispatched eval gate.
 */
export function findEvalsDispatchSuites(workflowRuns: Array<Record<string, unknown>>): Set<string> {
  const suites = new Set<string>();
  for (const w of workflowRuns) {
    const suite = String(w.check_suite_id ?? '');
    if (suite && EVALS_WORKFLOW_PATH_RE.test(String(w.path ?? '')) && normEvent(w) === 'workflow_dispatch') {
      suites.add(suite);
    }
  }
  return suites;
}

/**
 * Post-partition latestRunPerName winners into gating checks and explicitly
 * advisory checks, plus any completed failed pull_request evals.yml suites
 * that had zero concrete non-observer failing check runs.
 */
export function partitionAdvisoryChecks(
  judged: Array<Record<string, unknown>>,
  candidates: Array<Record<string, unknown>>,
  workflowRuns: Array<Record<string, unknown>>,
): { gating: Array<Record<string, unknown>>; advisory: AdvisoryCheck[]; unexplainedFailedEvalSuites: Set<string> } {
  const passingCompletedSuites = new Set<string>();
  const nonPassingOrIncompleteSuites = new Set<string>();
  const evalsPrCompletedSuites = new Set<string>();
  const nonOrdinaryEvalsSuites = new Set<string>();
  const failedEvalsSuites = new Set<string>();
  const unexplainedFailedEvalSuites = new Set<string>();

  for (const w of workflowRuns) {
    const suite = String(w.check_suite_id ?? '');
    if (!suite) continue;
    const completed = w.status === 'completed';
    const conc = String(w.conclusion ?? '');
    if (completed && PASSING_CONCLUSIONS.has(conc)) passingCompletedSuites.add(suite);
    else nonPassingOrIncompleteSuites.add(suite);

    const isPrEvals = EVALS_WORKFLOW_PATH_RE.test(String(w.path ?? '')) && normEvent(w) === 'pull_request';
    if (isPrEvals && completed && PASSING_CONCLUSIONS.has(conc)) {
      evalsPrCompletedSuites.add(suite);
    } else if (isPrEvals && completed && CONCRETE_FAILURE_CONCLUSIONS.has(conc)) {
      evalsPrCompletedSuites.add(suite);
      failedEvalsSuites.add(suite);
    } else {
      nonOrdinaryEvalsSuites.add(suite);
      if (isPrEvals && completed && conc !== 'cancelled') unexplainedFailedEvalSuites.add(suite);
    }
  }
  for (const s of nonPassingOrIncompleteSuites) passingCompletedSuites.delete(s);
  for (const s of nonOrdinaryEvalsSuites) evalsPrCompletedSuites.delete(s);

  const bySuite = new Map<string, Array<Record<string, unknown>>>();
  for (const r of candidates) {
    const suite = suiteIdOf(r);
    if (!suite || !evalsPrCompletedSuites.has(suite)) continue;
    const list = bySuite.get(suite);
    if (list) list.push(r);
    else bySuite.set(suite, [r]);
  }

  const ordinaryPrEvalSuites = new Set<string>();
  for (const [suite, runs] of bySuite) {
    const hasExplainingFailure = runs.some(
      r => !isLearningObserverCheck(String(r.name ?? ''))
        && r.status === 'completed'
        && CONCRETE_FAILURE_CONCLUSIONS.has(String(r.conclusion ?? '')),
    );
    if (failedEvalsSuites.has(suite) && !hasExplainingFailure) {
      unexplainedFailedEvalSuites.add(suite);
      continue;
    }
    if (runs.some(r => r.status !== 'completed')) continue;
    const hasNonSkippedPaidJob = runs.some(r => isPaidEvalGateJob(String(r.name ?? '')) && !isSkipped(r));
    if (hasNonSkippedPaidJob) continue;
    const hasPrSummary = runs.some(r => String(r.name ?? '') === 'screen-summary' && !isSkipped(r));
    const buildImageRan = runs.some(r => String(r.name ?? '') === 'build-image' && !isSkipped(r));
    if (hasPrSummary && buildImageRan) ordinaryPrEvalSuites.add(suite);
  }

  const freeTestsSuites = new Set(workflowRuns.filter(w => FREE_TESTS_WORKFLOW_PATH_RE.test(String(w.path ?? '')) && normEvent(w) === 'pull_request').map(w => String(w.check_suite_id ?? '')).filter(Boolean));
  const freeTestsPassedSuites = new Set(judged.filter(r => r.name === 'free-tests' && r.status === 'completed' && r.conclusion === 'success').map(suiteIdOf).filter(suite => freeTestsSuites.has(suite)));

  const gating: Array<Record<string, unknown>> = [];
  const advisory: AdvisoryCheck[] = [];

  for (const r of judged) {
    const name = String(r.name ?? '');
    const status = String(r.status ?? '');
    const conclusion = r.conclusion === undefined || r.conclusion === null ? null : String(r.conclusion);
    const suite = suiteIdOf(r);

    if (status === 'completed' && isLearningObserverCheck(name) && suite && (passingCompletedSuites.has(suite) || ordinaryPrEvalSuites.has(suite))) {
      advisory.push({ name, status, conclusion, reason: 'learning-only observer' });
      continue;
    }

    if (status === 'completed' && suite && ordinaryPrEvalSuites.has(suite) && EVALS_PR_WRAPPER_JOBS.has(name)) {
      advisory.push({ name, status, conclusion, reason: 'ordinary-pr eval wrapper' });
      continue;
    }

    if (status !== 'completed' && freeTestsPassedSuites.has(suite)) {
      advisory.push({ name, status, conclusion, reason: 'free-tests passed without waiting for it' });
      continue;
    }

    gating.push(r);
  }

  return { gating, advisory, unexplainedFailedEvalSuites };
}
