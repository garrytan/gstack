/**
 * ci-advisory — classifies non-gating CI observers and ordinary-PR no-op eval
 * wrapper check runs so ciAtHead (lib/ship-queue.ts) does not let dead
 * learning-only observers or non-gating PR eval summaries block merges.
 *
 * Fail-closed invariants:
 * - Ruleset required checks, security/supply-chain workflows, and bot checks
 *   stay blocking.
 * - Tier-1 paid evals.yml runs (every workflow_dispatch train/screen/bisect/
 *   dispatch run, and any pull_request run where a paid eval job is active or
 *   non-skipped) stay blocking.
 * - Only pull_request runs of .github/workflows/evals.yml with positive
 *   pr-summary evidence (non-skipped screen-summary and zero active/non-skipped
 *   paid eval jobs) classify their wrapper jobs as advisory.
 */

export interface AdvisoryCheck {
  name: string;
  status: string;
  conclusion: string | null;
  reason: string;
}

const LEARNING_OBSERVER_RE = /^Trunk Dynamic CI \(learning only\b/i;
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
  'build-image',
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

export function isLearningObserverCheck(name: string): boolean {
  return LEARNING_OBSERVER_RE.test(name);
}

export function isPaidEvalGateJob(name: string): boolean {
  return EVALS_PAID_GATE_JOBS.some(job => name === job || name.startsWith(`${job} (`));
}

/**
 * Check suite IDs belonging to an ordinary pull_request run of evals.yml in
 * pr-summary (no-op) mode: event === 'pull_request', screen-summary is present
 * and not skipped, and zero paid eval gate jobs are active or non-skipped.
 */
export function findOrdinaryPrEvalSuites(
  judged: Array<Record<string, unknown>>,
  workflowRuns: Array<Record<string, unknown>>,
): Set<string> {
  const evalsPrSuites = new Set<string>();
  for (const w of workflowRuns) {
    const suite = String(w.check_suite_id ?? '');
    if (!suite) continue;
    if (EVALS_WORKFLOW_PATH_RE.test(String(w.path ?? '')) && String(w.event ?? '') === 'pull_request') {
      evalsPrSuites.add(suite);
    }
  }
  const bySuite = new Map<string, Array<Record<string, unknown>>>();
  for (const r of judged) {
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
 * Split judged check runs into gating checks and explicitly advisory checks.
 */
export function partitionAdvisoryChecks(
  judged: Array<Record<string, unknown>>,
  workflowRuns: Array<Record<string, unknown>>,
): { gating: Array<Record<string, unknown>>; advisory: AdvisoryCheck[] } {
  const ordinaryPrEvalSuites = findOrdinaryPrEvalSuites(judged, workflowRuns);
  const suiteRun = new Map<string, Record<string, unknown>>();
  for (const w of workflowRuns) {
    const suite = String(w.check_suite_id ?? '');
    if (suite) suiteRun.set(suite, w);
  }
  const paidActiveSuites = new Set<string>();
  for (const r of judged) {
    const suite = suiteIdOf(r);
    if (suite && isPaidEvalGateJob(String(r.name ?? '')) && !isSkipped(r)) {
      paidActiveSuites.add(suite);
    }
  }

  const gating: Array<Record<string, unknown>> = [];
  const advisory: AdvisoryCheck[] = [];

  for (const r of judged) {
    const name = String(r.name ?? '');
    const status = String(r.status ?? '');
    const conclusion = r.conclusion === undefined || r.conclusion === null ? null : String(r.conclusion);
    const suite = suiteIdOf(r);

    if (isLearningObserverCheck(name)) {
      advisory.push({ name, status, conclusion, reason: 'learning-only observer' });
      continue;
    }

    if (suite && ordinaryPrEvalSuites.has(suite) && EVALS_PR_WRAPPER_JOBS.has(name)) {
      advisory.push({ name, status, conclusion, reason: 'ordinary-pr eval wrapper' });
      continue;
    }

    if (name === 'screen-summary' && !isSkipped(r)) {
      const wf = suite ? suiteRun.get(suite) : undefined;
      const wfOk = !wf || (EVALS_WORKFLOW_PATH_RE.test(String(wf.path ?? '')) && String(wf.event ?? '') === 'pull_request');
      if (wfOk && (!suite || !paidActiveSuites.has(suite))) {
        advisory.push({ name, status, conclusion, reason: 'ordinary-pr eval wrapper' });
        continue;
      }
    }

    gating.push(r);
  }

  return { gating, advisory };
}
