/**
 * ci-advisory — classifies non-gating CI observers and ordinary-PR no-op eval
 * wrapper check runs so ciAtHead (lib/ship-queue.ts) does not let dead
 * learning-only observers or non-gating PR eval summaries block merges.
 *
 * Fail-closed invariants:
 * - Ruleset required checks, security/supply-chain workflows, and bot checks
 *   stay blocking.
 * - build-image stays blocking whenever it runs or fails (it is the sole PR
 *   validation gate for .github/docker/Dockerfile.ci, bun.lock, and patches/**).
 * - Tier-1 paid evals.yml runs (every workflow_dispatch train/screen/bisect/
 *   dispatch run, and any pull_request run where a paid eval job is active or
 *   non-skipped) stay blocking.
 * - Only pull_request runs of .github/workflows/evals.yml whose latest attempt
 *   ran jobs with positive pr-summary evidence (non-skipped screen-summary and
 *   zero active/non-skipped paid eval jobs) classify their wrapper and skipped
 *   no-op jobs as advisory.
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

function isLearningObserverCheck(name: string): boolean {
  return LEARNING_OBSERVER_RE.test(name);
}

function isPaidEvalGateJob(name: string): boolean {
  return EVALS_PAID_GATE_JOBS.some(job => name === job || name.startsWith(`${job} (`));
}

/**
 * Check suite IDs belonging to an ordinary pull_request run of evals.yml in
 * pr-summary (no-op) mode: latest attempt ran jobs (when latestSuites is
 * supplied), every workflow run on that suite is pull_request evals.yml,
 * screen-summary is present and not skipped, and zero paid eval gate jobs are
 * active or non-skipped.
 */
function findOrdinaryPrEvalSuites(
  candidates: Array<Record<string, unknown>>,
  workflowRuns: Array<Record<string, unknown>>,
  latestSuites?: Set<string>,
): Set<string> {
  const evalsPrSuites = new Set<string>();
  const nonOrdinarySuites = new Set<string>();
  for (const w of workflowRuns) {
    const suite = String(w.check_suite_id ?? '');
    if (!suite) continue;
    const isPrEvals = EVALS_WORKFLOW_PATH_RE.test(String(w.path ?? '')) && String(w.event ?? '') === 'pull_request';
    if (isPrEvals && (!latestSuites || latestSuites.has(suite))) {
      evalsPrSuites.add(suite);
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
  const advisorySuites = new Set<string>();
  for (const [suite, runs] of bySuite) {
    const hasPrSummary = runs.some(r => String(r.name ?? '') === 'screen-summary' && !isSkipped(r));
    if (!hasPrSummary) continue;
    const hasNonSkippedPaidJob = runs.some(r => isPaidEvalGateJob(String(r.name ?? '')) && !isSkipped(r));
    if (!hasNonSkippedPaidJob) advisorySuites.add(suite);
  }
  return advisorySuites;
}

/**
 * Partition raw check-run candidates before latestRunPerName so ordinary-PR
 * advisory wrappers and skipped no-op paid jobs cannot overwrite earlier
 * Tier-1 workflow_dispatch evals.yml runs on the same commit.
 */
export function partitionAdvisoryChecks(
  candidates: Array<Record<string, unknown>>,
  workflowRuns: Array<Record<string, unknown>>,
  latestSuites?: Set<string>,
): { gating: Array<Record<string, unknown>>; advisory: AdvisoryEntry[]; ordinaryPrEvalSuites: Set<string> } {
  const ordinaryPrEvalSuites = findOrdinaryPrEvalSuites(candidates, workflowRuns, latestSuites);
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

    if (suite && ordinaryPrEvalSuites.has(suite)) {
      if (EVALS_PR_WRAPPER_JOBS.has(name)) {
        advisory.push({ run: r, check: { name, status, conclusion, reason: 'ordinary-pr eval wrapper' } });
        continue;
      }
      if ((isPaidEvalGateJob(name) || name === 'build-image') && isSkipped(r)) {
        advisory.push({ run: r, check: { name, status, conclusion, reason: 'ordinary-pr eval no-op' } });
        continue;
      }
    }

    gating.push(r);
  }

  return { gating, advisory, ordinaryPrEvalSuites };
}
