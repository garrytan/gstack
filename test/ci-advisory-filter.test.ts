import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { partitionAdvisoryChecks } from '../lib/ci-advisory';
import { ciAtHead, type QueueContext } from '../lib/ship-queue';

const ROOT = path.resolve(import.meta.dir, '..');
const SHA = '1234567890abcdef1234567890abcdef12345678';
const APP = { id: 15368 };

function mkRun(
  id: number,
  name: string,
  status: string,
  conclusion: string | null,
  suiteId: number | null,
  completedAt = '2026-12-16T20:00:00Z',
): Record<string, unknown> {
  return {
    id,
    name,
    status,
    conclusion,
    completed_at: status === 'completed' ? completedAt : null,
    app: APP,
    ...(suiteId === null ? {} : { check_suite: { id: suiteId } }),
  };
}

function mkWorkflowRun(
  id: number,
  wfPath: string,
  event: string,
  suiteId: number,
  status = 'completed',
  conclusion: string | null = 'success',
  opts?: { workflowId?: number; createdAt?: string },
): Record<string, unknown> {
  return {
    id,
    workflow_id: opts?.workflowId ?? 99,
    name: path.basename(wfPath),
    path: wfPath,
    event,
    check_suite_id: suiteId,
    status,
    conclusion,
    created_at: opts?.createdAt ?? '2026-12-16T19:59:00Z',
  };
}

function mockCtx(opts: {
  checkRuns: Array<Record<string, unknown>>;
  allCheckRuns?: Array<Record<string, unknown>>;
  workflowRuns?: Array<Record<string, unknown>>;
  statuses?: Array<Record<string, unknown>>;
}): QueueContext {
  const workflowRuns = opts.workflowRuns ?? [];
  const statuses = opts.statuses ?? [];
  const allCheckRuns = opts.allCheckRuns ?? opts.checkRuns;
  return {
    repoRoot: ROOT,
    base: 'main',
    gh: (args: string[]) => {
      const endpoint = args[1] ?? '';
      if (endpoint.includes('/check-runs?filter=all')) {
        return { ok: true, out: JSON.stringify({ total_count: allCheckRuns.length, check_runs: allCheckRuns }), err: '' };
      }
      if (endpoint.includes('/check-runs')) {
        return { ok: true, out: JSON.stringify({ total_count: opts.checkRuns.length, check_runs: opts.checkRuns }), err: '' };
      }
      if (endpoint.includes('/status')) {
        return { ok: true, out: JSON.stringify({ total_count: statuses.length, statuses }), err: '' };
      }
      if (endpoint.includes('/actions/runs')) {
        return { ok: true, out: JSON.stringify({ total_count: workflowRuns.length, workflow_runs: workflowRuns }), err: '' };
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    },
  };
}

describe('ci-advisory classification', () => {
  // Value: protects=exact free-tests.yml and per-workflow Trunk Dynamic CI learning-only observers from blocking ciAtHead while rejecting spoofed names; fails_when=a real Trunk observer blocks merge or a spoofed suffix escapes gating; why_new=CUT-B2 introduces advisory classification in ciAtHead; seam=ciAtHead -> partitionAdvisoryChecks.
  test('learning-only Trunk Dynamic CI observers do not block ciAtHead when failed or pending, while spoofed names stay gating', () => {
    const ci = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(2, 'Plain title', 'completed', 'success', 101),
          mkRun(3, 'Trunk Dynamic CI (learning only)', 'completed', 'failure', 100),
          mkRun(4, 'Trunk Dynamic CI (learning only, evals)', 'in_progress', null, 102),
        ],
      }),
      SHA,
    );
    expect(ci.green).toBe(true);
    expect(ci.advisory).toHaveLength(2);
    expect(ci.advisory.every(a => a.reason === 'learning-only observer')).toBe(true);
    expect(ci.line).toBe(`green at ${SHA.slice(0, 12)} (passed=2 failed=0 pending=0 skipped=0 advisory=2)`);

    const spoofed = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(2, 'Trunk Dynamic CI (learning only) / required', 'completed', 'failure', 100),
        ],
      }),
      SHA,
    );
    expect(spoofed.green).toBe(false);
    expect(spoofed.advisory).toEqual([]);
  });

  // Value: protects=fail-closed behavior when a commit has only advisory checks and zero gating checks; fails_when=an unverified commit with only advisory runs returns green; why_new=CUT-B2 adds advisory subtraction; seam=ciAtHead verdicts empty guard.
  test('advisory checks alone never make an unverified commit green (fail closed)', () => {
    const ci = ciAtHead(
      mockCtx({
        checkRuns: [mkRun(1, 'Trunk Dynamic CI (learning only)', 'completed', 'success', 100)],
      }),
      SHA,
    );
    expect(ci.green).toBe(false);
    expect(ci.none).toBe(true);
    expect(ci.advisory).toHaveLength(1);
    expect(ci.line).toBe(`none at ${SHA.slice(0, 12)} (passed=0 failed=0 pending=0 skipped=0 advisory=1)`);
  });

  // Value: protects=ordinary PR evals.yml pr-summary wrappers stay advisory while build-image stays gating on failure, in_progress, or pre-registration race; fails_when=build-image is bypassed or failed before/after registering; why_new=CUT-B2 Pass 1/2 review caught build-image bypass and pre-registration race; seam=ciAtHead -> partitionAdvisoryChecks.
  test('ordinary pull_request evals.yml pr-summary wrappers stay advisory, but failing, pending, or unregistered build-image stays gating', () => {
    const evalSuite = 200;
    const workflowRuns = [mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'in_progress', null)];

    const greenPr = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(2, 'quality-gate', 'completed', 'success', 101),
          mkRun(10, 'route', 'completed', 'success', evalSuite),
          mkRun(11, 'build-image', 'completed', 'success', evalSuite),
          mkRun(12, 'screen-summary', 'completed', 'failure', evalSuite),
          mkRun(13, 'plan-slices', 'completed', 'skipped', evalSuite),
          mkRun(14, 'eval-slices', 'completed', 'skipped', evalSuite),
          mkRun(15, 'slices-report', 'completed', 'skipped', evalSuite),
          mkRun(16, 'train-check', 'completed', 'skipped', evalSuite),
        ],
        workflowRuns,
      }),
      SHA,
    );
    expect(greenPr.green).toBe(true);
    expect(greenPr.checks.map(c => c.name).sort()).toEqual(['build-image', 'free-tests', 'quality-gate']);
    expect(greenPr.advisory.map(a => a.name).sort()).toEqual([
      'eval-slices',
      'plan-slices',
      'route',
      'screen-summary',
      'slices-report',
      'train-check',
    ]);

    for (const [status, conclusion] of [
      ['completed', 'failure'],
      ['in_progress', null],
    ] as const) {
      const brokenImage = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100),
            mkRun(10, 'route', 'completed', 'success', evalSuite),
            mkRun(11, 'build-image', status, conclusion, evalSuite),
            mkRun(12, 'screen-summary', 'completed', 'success', evalSuite),
            mkRun(13, 'plan-slices', 'completed', 'skipped', evalSuite),
          ],
          workflowRuns,
        }),
        SHA,
      );
      expect(brokenImage.green).toBe(false);
      expect(brokenImage.checks.some(c => c.name === 'build-image')).toBe(true);
    }

    const beforeBuildImageRegisters = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', evalSuite),
          mkRun(12, 'screen-summary', 'queued', null, evalSuite),
        ],
        workflowRuns,
      }),
      SHA,
    );
    expect(beforeBuildImageRegisters.green).toBe(false);
    expect(beforeBuildImageRegisters.line).toContain('pending=1');
  });

  // Value: protects=fail-closed provenance gate for screen-summary when check_suite is absent, unmatched, mixed-event, or paired with a non-skipped paid job; fails_when=unverified or active-paid eval suites are treated as advisory; why_new=CUT-B2 Pass 1/2 security findings; seam=partitionAdvisoryChecks.
  test('unlinked screen-summary, mixed suites, and active paid jobs with non-skipped screen-summary stay gating', () => {
    const unmatched = partitionAdvisoryChecks([mkRun(1, 'screen-summary', 'completed', 'failure', 999)], []);
    expect(unmatched.advisory).toEqual([]);
    expect(unmatched.gating).toHaveLength(1);

    const missingSuite = partitionAdvisoryChecks([mkRun(2, 'screen-summary', 'completed', 'failure', null)], []);
    expect(missingSuite.advisory).toEqual([]);
    expect(missingSuite.gating).toHaveLength(1);

    const wrongWorkflow = partitionAdvisoryChecks(
      [mkRun(3, 'screen-summary', 'completed', 'failure', 888)],
      [mkWorkflowRun(800, '.github/workflows/free-tests.yml', 'pull_request', 888)],
    );
    expect(wrongWorkflow.advisory).toEqual([]);
    expect(wrongWorkflow.gating).toHaveLength(1);

    const activePaidWithSummary = partitionAdvisoryChecks(
      [
        mkRun(4, 'screen-summary', 'completed', 'failure', 410),
        mkRun(5, 'plan-slices', 'completed', 'success', 410),
      ],
      [mkWorkflowRun(710, '.github/workflows/evals.yml', 'pull_request', 410)],
    );
    expect(activePaidWithSummary.advisory).toEqual([]);
    expect(activePaidWithSummary.gating).toHaveLength(2);

    const mixedSuiteEvents = partitionAdvisoryChecks(
      [mkRun(6, 'screen-summary', 'completed', 'failure', 411)],
      [
        mkWorkflowRun(711, '.github/workflows/evals.yml', 'pull_request', 411),
        mkWorkflowRun(712, '.github/workflows/evals.yml', 'workflow_dispatch', 411),
      ],
    );
    expect(mixedSuiteEvents.advisory).toEqual([]);
    expect(mixedSuiteEvents.gating).toHaveLength(1);
  });

  // Value: protects=Tier-1 workflow_dispatch evals.yml failures from being masked by a newer ordinary pull_request pr-summary evals.yml run on the same SHA; fails_when=a pr-summary wrapper or skipped no-op overwrites a failed workflow_dispatch job; why_new=CUT-B2 partitions before latestRunPerName; seam=ciAtHead -> partitionAdvisoryChecks.
  test('newer pull_request pr-summary evals.yml run cannot overwrite earlier failed Tier-1 workflow_dispatch evals.yml jobs on the same SHA', () => {
    const dispatchSuite = 300;
    const prSuite = 200;
    const workflowRuns = [
      mkWorkflowRun(600, '.github/workflows/evals.yml', 'workflow_dispatch', dispatchSuite, 'completed', 'failure', {
        workflowId: 99,
        createdAt: '2026-12-16T10:00:00Z',
      }),
      mkWorkflowRun(601, '.github/workflows/evals.yml', 'pull_request', prSuite, 'completed', 'success', {
        workflowId: 99,
        createdAt: '2026-12-16T10:05:00Z',
      }),
    ];

    for (const [failingName, prConclusion] of [
      ['route', 'success'],
      ['plan-slices', 'skipped'],
      ['eval-slices', 'skipped'],
      ['slices-report', 'skipped'],
      ['train-check', 'skipped'],
      ['build-image', 'skipped'],
    ] as const) {
      const ci = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
            mkRun(20, failingName, 'completed', 'failure', dispatchSuite, '2026-12-16T10:01:00Z'),
            mkRun(30, 'route', 'completed', 'success', prSuite, '2026-12-16T10:05:00Z'),
            mkRun(31, 'screen-summary', 'completed', 'success', prSuite, '2026-12-16T10:05:30Z'),
            ...(failingName === 'route'
              ? []
              : [mkRun(32, failingName, 'completed', prConclusion, prSuite, '2026-12-16T10:06:00Z')]),
          ],
          workflowRuns,
        }),
        SHA,
      );
      expect(ci.green).toBe(false);
      expect(ci.checks.some(c => c.name === failingName && c.conclusion === 'failure')).toBe(true);
    }
  });

  // Value: protects=recovery when a newer passing pull_request pr-summary evals.yml run replaces an earlier failed or cancelled pull_request route without letting older passing runs mask newer failures; fails_when=ciAtHead stays permanently wedged red on rerun or hides a newer failure; why_new=CUT-B2 Pass 2 red-team regression; seam=ciAtHead -> partitionAdvisoryChecks.
  test('newer passing pull_request pr-summary route supersedes earlier failed or cancelled pull_request route, while newer route failure stays red', () => {
    for (const oldConclusion of ['failure', 'cancelled'] as const) {
      const recovered = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
            mkRun(10, 'route', 'completed', oldConclusion, 200, '2026-12-16T10:00:30Z'),
            mkRun(11, 'screen-summary', 'completed', 'skipped', 200, '2026-12-16T10:00:31Z'),
            mkRun(12, 'build-image', 'completed', 'skipped', 200, '2026-12-16T10:00:31Z'),
            mkRun(20, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
            mkRun(21, 'build-image', 'completed', 'success', 201, '2026-12-16T10:06:00Z'),
            mkRun(22, 'screen-summary', 'completed', 'success', 201, '2026-12-16T10:05:30Z'),
            mkRun(23, 'plan-slices', 'completed', 'skipped', 201, '2026-12-16T10:05:31Z'),
          ],
          workflowRuns: [
            mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', oldConclusion, { createdAt: '2026-12-16T10:00:00Z' }),
            mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', 201, 'completed', 'success', { createdAt: '2026-12-16T10:05:00Z' }),
          ],
        }),
        SHA,
      );
      expect(recovered.green).toBe(true);
      expect(recovered.checks.map(c => c.name).sort()).toEqual(['build-image', 'free-tests']);
    }

    const newerRouteFailed = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'route', 'completed', 'success', 200, '2026-12-16T10:00:30Z'),
          mkRun(11, 'build-image', 'completed', 'success', 200, '2026-12-16T10:01:00Z'),
          mkRun(12, 'screen-summary', 'completed', 'success', 200, '2026-12-16T10:00:45Z'),
          mkRun(20, 'route', 'completed', 'failure', 201, '2026-12-16T10:05:00Z'),
          mkRun(21, 'screen-summary', 'completed', 'skipped', 201, '2026-12-16T10:05:01Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'success', { createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', 201, 'completed', 'failure', { createdAt: '2026-12-16T10:05:00Z' }),
        ],
      }),
      SHA,
    );
    expect(newerRouteFailed.green).toBe(false);
    expect(newerRouteFailed.checks.some(c => c.name === 'route' && c.conclusion === 'failure')).toBe(true);
  });

  // Value: protects=jobless startup_failure replacement rules (pull_request recovers pull_request, never workflow_dispatch); fails_when=transient pull_request startup_failure wedges permanently red or pull_request hides workflow_dispatch startup_failure; why_new=CUT-B2 Pass 1/2 joblessRuns contract; seam=ciAtHead -> joblessRuns.
  test('pull_request pr-summary replaces earlier pull_request startup_failure, but never replaces workflow_dispatch startup_failure', () => {
    const prRecovered = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
          mkRun(11, 'build-image', 'completed', 'success', 201, '2026-12-16T10:05:10Z'),
          mkRun(12, 'screen-summary', 'completed', 'success', 201, '2026-12-16T10:05:20Z'),
          mkRun(13, 'plan-slices', 'completed', 'skipped', 201, '2026-12-16T10:05:25Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(600, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'startup_failure', {
            workflowId: 99,
            createdAt: '2026-12-16T10:00:00Z',
          }),
          mkWorkflowRun(601, '.github/workflows/evals.yml', 'pull_request', 201, 'completed', 'success', {
            workflowId: 99,
            createdAt: '2026-12-16T10:05:00Z',
          }),
        ],
      }),
      SHA,
    );
    expect(prRecovered.green).toBe(true);

    const dispatchSuite = 300;
    const prSuite = 200;
    const prSummaryLater = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'route', 'completed', 'success', prSuite, '2026-12-16T10:05:00Z'),
          mkRun(11, 'build-image', 'completed', 'success', prSuite, '2026-12-16T10:05:10Z'),
          mkRun(12, 'screen-summary', 'completed', 'success', prSuite, '2026-12-16T10:05:20Z'),
          mkRun(13, 'plan-slices', 'completed', 'skipped', prSuite, '2026-12-16T10:05:25Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(600, '.github/workflows/evals.yml', 'workflow_dispatch', dispatchSuite, 'completed', 'startup_failure', {
            workflowId: 99,
            createdAt: '2026-12-16T10:00:00Z',
          }),
          mkWorkflowRun(601, '.github/workflows/evals.yml', 'pull_request', prSuite, 'completed', 'success', {
            workflowId: 99,
            createdAt: '2026-12-16T10:05:00Z',
          }),
        ],
      }),
      SHA,
    );
    expect(prSummaryLater.green).toBe(false);
    expect(prSummaryLater.checks.some(c => c.name.includes('run 600, no jobs') && c.conclusion === 'startup_failure')).toBe(true);

    const prNonSummaryLater = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'route', 'completed', 'success', prSuite, '2026-12-16T10:05:00Z'),
          mkRun(11, 'screen-summary', 'completed', 'skipped', prSuite, '2026-12-16T10:05:20Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(600, '.github/workflows/evals.yml', 'workflow_dispatch', dispatchSuite, 'completed', 'startup_failure', {
            workflowId: 99,
            createdAt: '2026-12-16T10:00:00Z',
          }),
          mkWorkflowRun(602, '.github/workflows/evals.yml', 'pull_request', prSuite, 'completed', 'success', {
            workflowId: 99,
            createdAt: '2026-12-16T10:05:00Z',
          }),
        ],
      }),
      SHA,
    );
    expect(prNonSummaryLater.green).toBe(false);
    expect(prNonSummaryLater.checks.some(c => c.name.includes('run 600, no jobs') && c.conclusion === 'startup_failure')).toBe(true);
  });

  // Value: protects=jobless startup_failure reruns from being masked by an earlier dropped advisory failure or an earlier pr-summary attempt; fails_when=joblessRuns receives unfiltered judged runs or ignores latestSuites; why_new=CUT-B2 Pass 1 review finding; seam=ciAtHead -> joblessRuns(latestSuites, gating, workflowRuns).
  test('earlier advisory failure or earlier pr-summary attempt never hides a jobless startup_failure rerun', () => {
    const suite = 500;
    const advisoryThenStartupFailure = ciAtHead(
      mockCtx({
        checkRuns: [mkRun(1, 'quality-gate', 'completed', 'success', 101)],
        allCheckRuns: [
          mkRun(1, 'quality-gate', 'completed', 'success', 101),
          mkRun(2, 'free-tests', 'completed', 'success', suite),
          mkRun(3, 'Trunk Dynamic CI (learning only)', 'completed', 'failure', suite),
        ],
        workflowRuns: [
          mkWorkflowRun(700, '.github/workflows/free-tests.yml', 'pull_request', suite, 'completed', 'startup_failure', {
            workflowId: 42,
            createdAt: '2026-12-16T10:10:00Z',
          }),
        ],
      }),
      SHA,
    );
    expect(advisoryThenStartupFailure.green).toBe(false);
    expect(advisoryThenStartupFailure.checks.some(c => c.name.includes('run 700, no jobs') && c.conclusion === 'startup_failure')).toBe(true);

    const evalSuite = 501;
    const prSummaryThenStartupFailure = ciAtHead(
      mockCtx({
        checkRuns: [mkRun(1, 'free-tests', 'completed', 'success', 100)],
        allCheckRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', evalSuite),
          mkRun(11, 'screen-summary', 'completed', 'success', evalSuite),
        ],
        workflowRuns: [
          mkWorkflowRun(701, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'completed', 'startup_failure', {
            workflowId: 99,
            createdAt: '2026-12-16T10:10:00Z',
          }),
        ],
      }),
      SHA,
    );
    expect(prSummaryThenStartupFailure.green).toBe(false);
    expect(prSummaryThenStartupFailure.checks.some(c => c.name.includes('run 701, no jobs') && c.conclusion === 'startup_failure')).toBe(true);
  });

  // Value: protects=Tier-1 paid workflow_dispatch evals.yml train/screen/dispatch gates; fails_when=any workflow_dispatch evals.yml failure or pending job is marked advisory; why_new=GEVA-898 CORR-02 precision invariant; seam=ciAtHead -> partitionAdvisoryChecks.
  test('Tier-1 paid workflow_dispatch evals.yml train/screen/dispatch gates remain blocking', () => {
    const dispatchSuite = 300;
    const workflowRuns = [mkWorkflowRun(600, '.github/workflows/evals.yml', 'workflow_dispatch', dispatchSuite, 'completed', 'failure')];

    for (const failingJob of ['route', 'build-image', 'plan-slices', 'eval-slices (1)', 'slices-report', 'train-check']) {
      const checkRuns = [
        mkRun(1, 'free-tests', 'completed', 'success', 100),
        mkRun(20, failingJob, 'completed', 'failure', dispatchSuite),
      ];
      const ci = ciAtHead(mockCtx({ checkRuns, workflowRuns }), SHA);
      expect(ci.green).toBe(false);
      expect(ci.advisory).toEqual([]);
      expect(ci.checks.some(c => c.name === failingJob && c.conclusion === 'failure')).toBe(true);
    }

    const pendingPaid = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(21, 'eval-slices (2)', 'in_progress', null, dispatchSuite),
        ],
        workflowRuns,
      }),
      SHA,
    );
    expect(pendingPaid.green).toBe(false);
    expect(pendingPaid.line).toContain('pending=1');
  });

  // Value: protects=non-train pull_request evals.yml runs with active/failed paid jobs or failed route; fails_when=a non-pr-summary evals.yml failure is treated as advisory; why_new=CUT-B2 fail-closed eval split; seam=ciAtHead -> partitionAdvisoryChecks.
  test('pull_request evals.yml runs with active paid jobs or skipped screen-summary stay blocking', () => {
    const evalSuite = 400;
    const activePaid = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(30, 'route', 'completed', 'success', evalSuite),
          mkRun(31, 'build-image', 'completed', 'failure', evalSuite),
          mkRun(32, 'screen-summary', 'completed', 'skipped', evalSuite),
          mkRun(33, 'plan-slices', 'completed', 'success', evalSuite),
          mkRun(34, 'eval-slices (1)', 'completed', 'failure', evalSuite),
        ],
        workflowRuns: [mkWorkflowRun(700, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'completed', 'failure')],
      }),
      SHA,
    );
    expect(activePaid.green).toBe(false);
    expect(activePaid.advisory).toEqual([]);

    const evalSuite2 = 401;
    const routeRed = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(40, 'route', 'completed', 'failure', evalSuite2),
          mkRun(41, 'screen-summary', 'completed', 'skipped', evalSuite2),
          mkRun(42, 'plan-slices', 'completed', 'skipped', evalSuite2),
        ],
        workflowRuns: [mkWorkflowRun(701, '.github/workflows/evals.yml', 'pull_request', evalSuite2, 'completed', 'failure')],
      }),
      SHA,
    );
    expect(routeRed.green).toBe(false);
    expect(routeRed.checks.some(c => c.name === 'route' && c.conclusion === 'failure')).toBe(true);
  });

  // Value: protects=Ruleset required checks, security workflows, and bot checks against accidental advisory classification; fails_when=any protected check name matches advisory patterns; why_new=CUT-B2 hard protection lock; seam=partitionAdvisoryChecks.
  test('required checks, security workflows, and bot checks stay blocking', () => {
    const protectedChecks = [
      'free-tests',
      'quality-gate',
      'windows-smoke',
      'actionlint',
      'skill-docs',
      'version-gate',
      'Plain title',
      'osv-scanner',
      'scorecard',
      'dependency-review',
      'test-changes',
      'coderabbit',
      'greptile-review',
    ];
    for (const name of protectedChecks) {
      const { gating, advisory } = partitionAdvisoryChecks([mkRun(1, name, 'completed', 'failure', 900)], []);
      expect(advisory).toEqual([]);
      expect(gating).toHaveLength(1);
    }
  });
  // Value: protects=Tier-1 workflow_dispatch and failed build-image gates from being overwritten by skipped/non-failing jobs in cancelled or fork pull_request evals.yml suites; fails_when=non-ordinary prNoPaidEvalsSuites leave skipped paid/build-image jobs or non-failing wrappers in gating; why_new=CUT-B2 Pass 3 security finding; seam=ciAtHead -> partitionAdvisoryChecks.
  test('cancelled or fork pull_request evals.yml skipped jobs and non-failing wrappers never overwrite failed workflow_dispatch or build-image gates', () => {
    const dispatchFailThenCancelledPrAndPassingSummary = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'plan-slices', 'completed', 'failure', 300, '2026-12-16T10:01:00Z'),
          mkRun(20, 'route', 'completed', 'cancelled', 200, '2026-12-16T10:03:00Z'),
          mkRun(21, 'screen-summary', 'completed', 'skipped', 200, '2026-12-16T10:03:01Z'),
          mkRun(22, 'plan-slices', 'completed', 'skipped', 200, '2026-12-16T10:03:02Z'),
          mkRun(23, 'build-image', 'completed', 'skipped', 200, '2026-12-16T10:03:02Z'),
          mkRun(30, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
          mkRun(31, 'build-image', 'completed', 'success', 201, '2026-12-16T10:05:10Z'),
          mkRun(32, 'screen-summary', 'completed', 'success', 201, '2026-12-16T10:05:20Z'),
          mkRun(33, 'plan-slices', 'completed', 'skipped', 201, '2026-12-16T10:05:25Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(600, '.github/workflows/evals.yml', 'workflow_dispatch', 300, 'completed', 'failure', { createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(601, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'cancelled', { createdAt: '2026-12-16T10:02:30Z' }),
          mkWorkflowRun(602, '.github/workflows/evals.yml', 'pull_request', 201, 'completed', 'success', { createdAt: '2026-12-16T10:04:30Z' }),
        ],
      }),
      SHA,
    );
    expect(dispatchFailThenCancelledPrAndPassingSummary.green).toBe(false);
    expect(dispatchFailThenCancelledPrAndPassingSummary.checks.some(c => c.name === 'plan-slices' && c.conclusion === 'failure')).toBe(true);

    const dispatchRouteFailThenForkPr = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'route', 'completed', 'failure', 300, '2026-12-16T10:01:00Z'),
          mkRun(20, 'route', 'completed', 'success', 200, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'success', 200, '2026-12-16T10:05:10Z'),
          mkRun(22, 'screen-summary', 'completed', 'skipped', 200, '2026-12-16T10:05:15Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(600, '.github/workflows/evals.yml', 'workflow_dispatch', 300, 'completed', 'failure', { createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(601, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'success', { createdAt: '2026-12-16T10:04:30Z' }),
        ],
      }),
      SHA,
    );
    expect(dispatchRouteFailThenForkPr.green).toBe(false);
    expect(dispatchRouteFailThenForkPr.checks.some(c => c.name === 'route' && c.conclusion === 'failure')).toBe(true);
  });

  // Value: protects=failed workflows and earlier attempt failures from being hidden when latest.items contains only a stripped Trunk observer or advisory wrapper; fails_when=unfiltered latestSuites marks an observer-only suite as started or drops attempt-1 failures from all.items; why_new=CUT-B2 Pass 3 specialist + red-team security findings; seam=ciAtHead pre-partition of latest.items.
  test('observer-only failed workflow or observer-only cancelled/in-progress rerun never hides failures', () => {
    const observerOnlyFailedWorkflow = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(2, 'Trunk Dynamic CI (learning only, quality-gate)', 'completed', 'failure', 500),
        ],
        workflowRuns: [
          mkWorkflowRun(700, '.github/workflows/quality-gate.yml', 'pull_request', 500, 'completed', 'failure', { workflowId: 55 }),
        ],
      }),
      SHA,
    );
    expect(observerOnlyFailedWorkflow.green).toBe(false);
    expect(observerOnlyFailedWorkflow.checks.some(c => c.name.includes('run 700, no jobs'))).toBe(true);

    for (const [trunkStatus, trunkConc, wfStatus, wfConc] of [
      ['completed', 'cancelled', 'completed', 'cancelled'],
      ['in_progress', null, 'in_progress', null],
    ] as const) {
      const attempt1FailThenObserverOnlyAttempt2 = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:00:00Z'),
            mkRun(20, 'Trunk Dynamic CI (learning only, quality-gate)', trunkStatus, trunkConc, 500, '2026-12-16T10:05:00Z'),
          ],
          allCheckRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:00:00Z'),
            mkRun(10, 'quality', 'completed', 'failure', 500, '2026-12-16T10:01:00Z'),
            mkRun(20, 'Trunk Dynamic CI (learning only, quality-gate)', trunkStatus, trunkConc, 500, '2026-12-16T10:05:00Z'),
          ],
          workflowRuns: [
            mkWorkflowRun(701, '.github/workflows/quality-gate.yml', 'pull_request', 500, wfStatus, wfConc, { workflowId: 55 }),
          ],
        }),
        SHA,
      );
      expect(attempt1FailThenObserverOnlyAttempt2.green).toBe(false);
      expect(attempt1FailThenObserverOnlyAttempt2.checks.some(c => c.name === 'quality' && c.conclusion === 'failure')).toBe(true);
    }
  });

  // Value: protects=completed failed or cancelled pull_request evals.yml runs without build-image or with unexplained workflow failure from being classified as advisory; fails_when=classifyPrEvalSuites skips build-image presence on completed workflows; why_new=CUT-B2 Pass 3 red-team security finding; seam=ciAtHead -> partitionAdvisoryChecks.
  test('completed failed or cancelled pull_request evals.yml without build-image or with unexplained failure stays blocking', () => {
    const cancelledNoBuildImage = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'screen-summary', 'completed', 'cancelled', 200),
        ],
        workflowRuns: [
          mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'cancelled'),
        ],
      }),
      SHA,
    );
    expect(cancelledNoBuildImage.green).toBe(false);

    const failedNoBuildImage = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'screen-summary', 'completed', 'success', 200),
        ],
        workflowRuns: [
          mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure'),
        ],
      }),
      SHA,
    );
    expect(failedNoBuildImage.green).toBe(false);
    expect(failedNoBuildImage.checks.some(c => c.name.includes('run 501, no jobs'))).toBe(true);

    const failedSkippedBuildImageUnexplained = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'build-image', 'completed', 'skipped', 200),
          mkRun(12, 'screen-summary', 'completed', 'success', 200),
        ],
        workflowRuns: [
          mkWorkflowRun(502, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure'),
        ],
      }),
      SHA,
    );
    expect(failedSkippedBuildImageUnexplained.green).toBe(false);
  });

  // Value: protects=fail-closed boundaries of superseded wrapper retirement (pending, undated, cross-app, id tie-break, active-paid PR) plus advisory dedup, CI_SUPERSEDED exclusion, and workflow_dispatch startup_failure recovery; fails_when=retirement or dedup drifts from latestRunPerName semantics; why_new=CUT-B2 Pass 3 informational coverage gaps; seam=partitionAdvisoryChecks and ciAtHead.
  test('superseded wrapper retirement fails closed on pending, undated, cross-app, tie-break, and paid-PR wrappers, while deduping advisory and preserving dispatch recovery', () => {
    const newerPrSuite = 201;
    const oldPrSuite = 200;
    const baseNewerRuns = [
      mkRun(20, 'route', 'completed', 'success', newerPrSuite, '2026-12-16T10:05:00Z'),
      mkRun(21, 'build-image', 'completed', 'success', newerPrSuite, '2026-12-16T10:05:10Z'),
      mkRun(22, 'screen-summary', 'completed', 'success', newerPrSuite, '2026-12-16T10:05:20Z'),
    ];
    const baseWfs = [
      mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', oldPrSuite, 'completed', 'failure', { createdAt: '2026-12-16T10:00:00Z' }),
      mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', newerPrSuite, 'completed', 'success', { createdAt: '2026-12-16T10:05:00Z' }),
    ];

    const pendingOld = partitionAdvisoryChecks([mkRun(10, 'route', 'in_progress', null, oldPrSuite), ...baseNewerRuns], baseWfs);
    expect(pendingOld.gating.some(r => r.id === 10)).toBe(true);

    const undatedOld = partitionAdvisoryChecks([{ ...mkRun(11, 'route', 'completed', 'failure', oldPrSuite), completed_at: null }, ...baseNewerRuns], baseWfs);
    expect(undatedOld.gating.some(r => r.id === 11)).toBe(true);

    const crossAppOld = partitionAdvisoryChecks([{ ...mkRun(12, 'route', 'completed', 'failure', oldPrSuite, '2026-12-16T10:00:30Z'), app: { id: 99999 } }, ...baseNewerRuns], baseWfs);
    expect(crossAppOld.gating.some(r => r.id === 12)).toBe(true);

    const higherIdSameTimestamp = partitionAdvisoryChecks([mkRun(25, 'route', 'completed', 'failure', oldPrSuite, '2026-12-16T10:05:00Z'), ...baseNewerRuns], baseWfs);
    expect(higherIdSameTimestamp.gating.some(r => r.id === 25)).toBe(true);

    const paidPrOld = partitionAdvisoryChecks(
      [mkRun(13, 'route', 'completed', 'failure', oldPrSuite, '2026-12-16T10:00:30Z'), mkRun(14, 'plan-slices', 'completed', 'success', oldPrSuite, '2026-12-16T10:00:35Z'), ...baseNewerRuns],
      baseWfs,
    );
    expect(paidPrOld.gating.some(r => r.id === 13)).toBe(true);

    const dedupAndSuperseded = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'route', 'completed', 'failure', oldPrSuite, '2026-12-16T10:00:30Z'),
          ...baseNewerRuns,
        ],
        workflowRuns: baseWfs,
      }),
      SHA,
    );
    expect(dedupAndSuperseded.green).toBe(true);
    expect(dedupAndSuperseded.advisory.filter(a => a.name === 'route')).toHaveLength(1);
    expect(dedupAndSuperseded.superseded).toEqual([]);

    const dispatchRecovery = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(30, 'route', 'completed', 'success', 301, '2026-12-16T10:05:00Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(600, '.github/workflows/evals.yml', 'workflow_dispatch', 300, 'completed', 'startup_failure', { workflowId: 99, createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(601, '.github/workflows/evals.yml', 'workflow_dispatch', 301, 'completed', 'success', { workflowId: 99, createdAt: '2026-12-16T10:05:00Z' }),
        ],
      }),
      SHA,
    );
    expect(dispatchRecovery.green).toBe(true);
  });
  // Value: protects=completed failed pull_request evals.yml explained-failure admission, unconditional non-skipped build-image requirement (in_progress and Attempt-2), and unexplained workflow failure with passing build-image; fails_when=skipped build-image admits ordinaryPrEvalSuites or passing build-image hides unexplained evals.yml failure; why_new=CUT-B2 Pass 4 specialist + red-team findings; seam=ciAtHead -> partitionAdvisoryChecks -> joblessRuns.
  test('completed failed pull_request evals.yml admits explained build-image-ran failures, rejects skipped build-image, and blocks unexplained workflow failures even when build-image passed', () => {
    const explained = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'build-image', 'completed', 'success', 200),
          mkRun(12, 'screen-summary', 'completed', 'failure', 200),
        ],
        workflowRuns: [mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure')],
      }),
      SHA,
    );
    expect(explained.green).toBe(true);

    const skippedImageCompleted = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'build-image', 'completed', 'skipped', 200),
          mkRun(12, 'screen-summary', 'completed', 'failure', 200),
        ],
        workflowRuns: [mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure')],
      }),
      SHA,
    );
    expect(skippedImageCompleted.green).toBe(false);

    const skippedImageInFlight = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'failure', 200, '2026-12-16T10:01:00Z'),
          mkRun(11, 'build-image', 'completed', 'skipped', 200, '2026-12-16T10:01:05Z'),
          mkRun(12, 'screen-summary', 'completed', 'skipped', 200, '2026-12-16T10:01:05Z'),
          mkRun(20, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'skipped', 201, '2026-12-16T10:05:10Z'),
          mkRun(22, 'screen-summary', 'completed', 'failure', 201, '2026-12-16T10:06:00Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure', { createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', 201, 'in_progress', null, { createdAt: '2026-12-16T10:05:00Z' }),
        ],
      }),
      SHA,
    );
    expect(skippedImageInFlight.green).toBe(false);

    const attempt1BuildFailThenAttempt2SkippedBuild = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(20, 'route', 'completed', 'success', 200, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'skipped', 200, '2026-12-16T10:05:05Z'),
          mkRun(22, 'screen-summary', 'completed', 'success', 200, '2026-12-16T10:05:10Z'),
        ],
        allCheckRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'build-image', 'completed', 'failure', 200, '2026-12-16T10:01:00Z'),
          mkRun(20, 'route', 'completed', 'success', 200, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'skipped', 200, '2026-12-16T10:05:05Z'),
          mkRun(22, 'screen-summary', 'completed', 'success', 200, '2026-12-16T10:05:10Z'),
        ],
        workflowRuns: [mkWorkflowRun(502, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'success')],
      }),
      SHA,
    );
    expect(attempt1BuildFailThenAttempt2SkippedBuild.green).toBe(false);
    expect(attempt1BuildFailThenAttempt2SkippedBuild.checks.some(c => c.name === 'build-image' && c.conclusion === 'failure')).toBe(true);

    const unexplainedWithPassingImageAndPendingSummary = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'build-image', 'completed', 'success', 200),
          mkRun(12, 'screen-summary', 'in_progress', null, 200),
        ],
        workflowRuns: [mkWorkflowRun(503, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure')],
      }),
      SHA,
    );
    expect(unexplainedWithPassingImageAndPendingSummary.green).toBe(false);

    const unexplainedWithPassingImageAndPassingSummary = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'build-image', 'completed', 'success', 200),
          mkRun(12, 'screen-summary', 'completed', 'success', 200),
        ],
        workflowRuns: [mkWorkflowRun(504, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure')],
      }),
      SHA,
    );
    expect(unexplainedWithPassingImageAndPassingSummary.green).toBe(false);
    expect(unexplainedWithPassingImageAndPassingSummary.checks.some(c => c.name.includes('run 504, no jobs'))).toBe(true);
  });
  // Value: protects=hasExplainingFailure from accepting Trunk learning observers or cancelled check runs as explaining a completed/failure evals.yml workflow, and verifies evaluateCheckSuites cross-event parity with ciAtHead; fails_when=a failed Trunk observer or cancelled screen-summary masks a completed/failure evals.yml run or evaluateCheckSuites lets pull_request supersede workflow_dispatch startup_failure; why_new=CUT-B2 Pass 5 specialist + red-team security findings; seam=ciAtHead -> partitionAdvisoryChecks and evaluateCheckSuites.
  test('Trunk observers and cancelled runs never explain completed/failure evals.yml, and evaluateCheckSuites mirrors cross-event joblessRuns protection', async () => {
    const { evaluateCheckSuites } = await import('../lib/merge-queue/check-suites');

    for (const summaryCheck of [
      mkRun(12, 'screen-summary', 'completed', 'success', 200),
      mkRun(12, 'screen-summary', 'in_progress', null, 200),
      mkRun(12, 'screen-summary', 'completed', 'skipped', 200),
    ]) {
      const trunkOnlyFail = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100),
            mkRun(10, 'route', 'completed', 'success', 200),
            mkRun(11, 'build-image', 'completed', 'success', 200),
            summaryCheck,
            mkRun(13, 'Trunk Dynamic CI (learning only, evals)', 'completed', 'failure', 200),
          ],
          workflowRuns: [mkWorkflowRun(505, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure')],
        }),
        SHA,
      );
      expect(trunkOnlyFail.green).toBe(false);
    }

    const cancelledSummaryOnFailedWf = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'build-image', 'completed', 'success', 200),
          mkRun(12, 'screen-summary', 'completed', 'cancelled', 200),
        ],
        workflowRuns: [mkWorkflowRun(506, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure')],
      }),
      SHA,
    );
    expect(cancelledSummaryOnFailedWf.green).toBe(false);

    const csPrBlocked = evaluateCheckSuites(
      {
        totalCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: 'CS_200',
            status: 'COMPLETED',
            conclusion: 'STARTUP_FAILURE',
            createdAt: '2026-12-16T00:00:00Z',
            workflowRun: { databaseId: 500, runNumber: 1, runAttempt: 1, event: 'workflow_dispatch', createdAt: '2026-12-16T00:00:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 0 },
          },
          {
            id: 'CS_201',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            createdAt: '2026-12-16T00:01:00Z',
            workflowRun: { databaseId: 501, runNumber: 2, runAttempt: 1, event: 'pull_request', createdAt: '2026-12-16T00:01:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 1 },
          },
        ],
      },
      [{ id: '11', name: 'build-image', isRequired: false, status: 'COMPLETED', conclusion: 'SUCCESS', link: 'https://example/11', completedAt: '2026-12-16T00:02:00Z', checkSuite: { id: 'CS_201' } }],
    );
    expect(csPrBlocked.kind).toBe('failed');

    const csUnknownEvent = evaluateCheckSuites(
      {
        totalCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: 'CS_200',
            status: 'COMPLETED',
            conclusion: 'STARTUP_FAILURE',
            createdAt: '2026-12-16T00:00:00Z',
            workflowRun: { databaseId: 500, runNumber: 1, runAttempt: 1, createdAt: '2026-12-16T00:00:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 0 },
          },
          {
            id: 'CS_201',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            createdAt: '2026-12-16T00:01:00Z',
            workflowRun: { databaseId: 501, runNumber: 2, runAttempt: 1, createdAt: '2026-12-16T00:01:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 1 },
          },
        ],
      },
      [{ id: '11', name: 'build-image', isRequired: false, status: 'COMPLETED', conclusion: 'SUCCESS', link: 'https://example/11', completedAt: '2026-12-16T00:02:00Z', checkSuite: { id: 'CS_201' } }],
    );
    expect(csUnknownEvent).toEqual({ kind: 'fallback', reason: 'jobless_failed_suite_event_unknown' });

    const csSameEventOk = evaluateCheckSuites(
      {
        totalCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: 'CS_200',
            status: 'COMPLETED',
            conclusion: 'STARTUP_FAILURE',
            createdAt: '2026-12-16T00:00:00Z',
            workflowRun: { databaseId: 500, runNumber: 1, runAttempt: 1, event: 'pull_request', createdAt: '2026-12-16T00:00:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 0 },
          },
          {
            id: 'CS_201',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            createdAt: '2026-12-16T00:01:00Z',
            workflowRun: { databaseId: 501, runNumber: 2, runAttempt: 1, event: 'pull_request', createdAt: '2026-12-16T00:01:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 1 },
          },
        ],
      },
      [{ id: '11', name: 'build-image', isRequired: false, status: 'COMPLETED', conclusion: 'SUCCESS', link: 'https://example/11', completedAt: '2026-12-16T00:02:00Z', checkSuite: { id: 'CS_201' } }],
    );
    expect(csSameEventOk).toEqual({ kind: 'ok' });
  });
  // Value: protects=in-progress workflows with only stripped observer/wrapper runs, unfinished ordinary-PR evals reruns attempting to clear prior failed workflows or routes, stale/null conclusions, cancelled workflows with build-image, and case/missing event normalization in joblessRuns; fails_when=an in-progress workflow returns green prematurely or supersedes a prior failure before completing; why_new=CUT-B2 Step 11 adversarial-native and targeted gate findings; seam=ciAtHead -> partitionAdvisoryChecks -> joblessRuns.
  test('in-progress observer-only workflows stay pending, unfinished evals reruns cannot clear prior failures, and joblessRuns normalizes event case and missing events', () => {
    const observerOnlyInFlight = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'Plain title', 'completed', 'success', 101),
          mkRun(2, 'Trunk Dynamic CI (learning only)', 'in_progress', null, 100),
          mkRun(10, 'route', 'completed', 'success', 200),
        ],
        workflowRuns: [
          mkWorkflowRun(400, '.github/workflows/free-tests.yml', 'pull_request', 100, 'in_progress', null, { workflowId: 40 }),
          mkWorkflowRun(401, '.github/workflows/evals.yml', 'pull_request', 200, 'in_progress', null, { workflowId: 99 }),
        ],
      }),
      SHA,
    );
    expect(observerOnlyInFlight.green).toBe(false);
    expect(observerOnlyInFlight.line).toContain('pending=2');

    const rerunAttempt2ObserverOnly = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'Plain title', 'completed', 'success', 101),
          mkRun(20, 'Trunk Dynamic CI (learning only)', 'in_progress', null, 100),
        ],
        allCheckRuns: [
          mkRun(1, 'Plain title', 'completed', 'success', 101),
          mkRun(10, 'free-tests', 'completed', 'success', 100),
          mkRun(20, 'Trunk Dynamic CI (learning only)', 'in_progress', null, 100),
        ],
        workflowRuns: [
          mkWorkflowRun(402, '.github/workflows/free-tests.yml', 'pull_request', 100, 'in_progress', null, { workflowId: 40 }),
        ],
      }),
      SHA,
    );
    expect(rerunAttempt2ObserverOnly.green).toBe(false);
    expect(rerunAttempt2ObserverOnly.line).toContain('pending=1');

    const inProgressRerunCannotClearStartupFailure = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(20, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'success', 201, '2026-12-16T10:05:10Z'),
          mkRun(22, 'screen-summary', 'in_progress', null, 201),
        ],
        workflowRuns: [
          mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'startup_failure', { workflowId: 99, createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', 201, 'in_progress', null, { workflowId: 99, createdAt: '2026-12-16T10:05:00Z' }),
        ],
      }),
      SHA,
    );
    expect(inProgressRerunCannotClearStartupFailure.green).toBe(false);

    const inProgressRerunCannotClearFailedRoute = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'failure', 200, '2026-12-16T10:00:30Z'),
          mkRun(11, 'screen-summary', 'completed', 'skipped', 200, '2026-12-16T10:00:31Z'),
          mkRun(20, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'success', 201, '2026-12-16T10:05:10Z'),
          mkRun(22, 'screen-summary', 'in_progress', null, 201),
        ],
        workflowRuns: [
          mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure', { workflowId: 99, createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', 201, 'in_progress', null, { workflowId: 99, createdAt: '2026-12-16T10:05:00Z' }),
        ],
      }),
      SHA,
    );
    expect(inProgressRerunCannotClearFailedRoute.green).toBe(false);

    for (const staleOrNull of ['stale', null] as const) {
      const ci = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100),
            mkRun(11, 'build-image', 'completed', 'success', 200),
            mkRun(12, 'screen-summary', 'completed', staleOrNull, 200),
          ],
          workflowRuns: [mkWorkflowRun(507, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'failure')],
        }),
        SHA,
      );
      expect(ci.green).toBe(false);
    }

    for (const conc of ['cancelled', 'failure'] as const) {
      const ci = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100),
            mkRun(11, 'build-image', 'completed', 'success', 200),
            mkRun(12, 'screen-summary', 'completed', conc, 200),
          ],
          workflowRuns: [mkWorkflowRun(508, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'cancelled')],
        }),
        SHA,
      );
      expect(ci.green).toBe(false);
    }

    for (const badOldEvent of ['WORKFLOW_DISPATCH', '']) {
      const ci = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100),
            mkRun(10, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
            mkRun(11, 'build-image', 'completed', 'success', 201, '2026-12-16T10:05:10Z'),
            mkRun(12, 'screen-summary', 'completed', 'success', 201, '2026-12-16T10:05:20Z'),
          ],
          workflowRuns: [
            mkWorkflowRun(600, '.github/workflows/evals.yml', badOldEvent, 300, 'completed', 'startup_failure', { workflowId: 99, createdAt: '2026-12-16T10:00:00Z' }),
            mkWorkflowRun(601, '.github/workflows/evals.yml', 'pull_request', 201, 'completed', 'success', { workflowId: 99, createdAt: '2026-12-16T10:05:00Z' }),
          ],
        }),
        SHA,
      );
      expect(ci.green).toBe(false);
    }
  });
});





describe('retired workflows', () => {
  // Value: protects=CUT-B2 retirement boundary so dead workflows stay removed while standalone helper scripts remain; fails_when=measure-journal-read.yml or pr-title-sync.yml is reintroduced or their helper scripts are accidentally deleted; why_new=CUT-B2 retires both workflows while keeping their CLIs; seam=filesystem workflow and script paths.
  test('measure-journal-read.yml and pr-title-sync.yml are retired while helper scripts remain', () => {
    expect(fs.existsSync(path.join(ROOT, '.github/workflows/measure-journal-read.yml'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, '.github/workflows/pr-title-sync.yml'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'bin/gstack-pr-title-rewrite.sh'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'crew/scripts/measure-journal-read.ts'))).toBe(true);
  });
});
