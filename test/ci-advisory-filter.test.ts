import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findEvalsDispatchSuites, partitionAdvisoryChecks } from '../lib/ci-advisory';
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
  // Value: protects=exact free-tests.yml and per-workflow Trunk Dynamic CI learning-only observers from blocking ciAtHead on completed passing workflows while rejecting spoofed names, in-progress workflows, and failed/cancelled workflows; fails_when=a real Trunk observer on a passing workflow blocks merge or an in-progress/failed/spoofed check escapes gating; why_new=CUT-B2 introduces post-partition advisory classification in ciAtHead; seam=ciAtHead -> partitionAdvisoryChecks.
  test('learning-only Trunk Dynamic CI observers are advisory only on completed passing workflows, while spoofed, in-progress, failed, or cancelled workflows stay gating', () => {
    const ci = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(2, 'Plain title', 'completed', 'success', 101),
          mkRun(3, 'Trunk Dynamic CI (learning only)', 'completed', 'failure', 100),
          mkRun(4, 'Trunk Dynamic CI (learning only, windows-smoke)', 'completed', 'timed_out', 102),
        ],
        workflowRuns: [
          mkWorkflowRun(400, '.github/workflows/free-tests.yml', 'pull_request', 100, 'completed', 'success', { workflowId: 40 }),
          mkWorkflowRun(401, '.github/workflows/plain-title.yml', 'pull_request_target', 101, 'completed', 'success', { workflowId: 41 }),
          mkWorkflowRun(402, '.github/workflows/windows-smoke.yml', 'pull_request', 102, 'completed', 'success', { workflowId: 42 }),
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
        workflowRuns: [
          mkWorkflowRun(400, '.github/workflows/free-tests.yml', 'pull_request', 100, 'completed', 'success', { workflowId: 40 }),
        ],
      }),
      SHA,
    );
    expect(spoofed.green).toBe(false);
    expect(spoofed.advisory).toEqual([]);

    const inProgressPreJobRace = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'Plain title', 'completed', 'success', 101),
          mkRun(2, 'Trunk Dynamic CI (learning only, windows-smoke)', 'completed', 'failure', 102),
        ],
        workflowRuns: [
          mkWorkflowRun(401, '.github/workflows/plain-title.yml', 'pull_request_target', 101, 'completed', 'success', { workflowId: 41 }),
          mkWorkflowRun(402, '.github/workflows/windows-smoke.yml', 'pull_request', 102, 'in_progress', null, { workflowId: 42 }),
        ],
      }),
      SHA,
    );
    expect(inProgressPreJobRace.green).toBe(false);
    expect(inProgressPreJobRace.advisory).toEqual([]);

    const nonEvalsFailedWorkflow = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'reuse', 'completed', 'success', 100),
          mkRun(2, 'Trunk Dynamic CI (learning only)', 'completed', 'failure', 100),
        ],
        workflowRuns: [
          mkWorkflowRun(400, '.github/workflows/free-tests.yml', 'pull_request', 100, 'completed', 'failure', { workflowId: 40 }),
        ],
      }),
      SHA,
    );
    expect(nonEvalsFailedWorkflow.green).toBe(false);
    expect(nonEvalsFailedWorkflow.advisory).toEqual([]);

    const cancelledWorkflow = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'Plain title', 'completed', 'success', 101),
          mkRun(2, 'Trunk Dynamic CI (learning only, windows-smoke)', 'completed', 'cancelled', 102),
        ],
        workflowRuns: [
          mkWorkflowRun(401, '.github/workflows/plain-title.yml', 'pull_request_target', 101, 'completed', 'success', { workflowId: 41 }),
          mkWorkflowRun(402, '.github/workflows/windows-smoke.yml', 'pull_request', 102, 'completed', 'cancelled', { workflowId: 42 }),
        ],
      }),
      SHA,
    );
    expect(cancelledWorkflow.green).toBe(false);
    expect(cancelledWorkflow.advisory).toEqual([]);
  });

  // Value: protects=fail-closed behavior when a commit has only advisory checks and zero gating checks; fails_when=an unverified commit with only advisory runs returns green; why_new=CUT-B2 adds advisory subtraction; seam=ciAtHead verdicts empty guard.
  test('advisory checks alone never make an unverified commit green (fail closed)', () => {
    const ci = ciAtHead(
      mockCtx({
        checkRuns: [mkRun(1, 'Trunk Dynamic CI (learning only)', 'completed', 'success', 100)],
        workflowRuns: [mkWorkflowRun(400, '.github/workflows/free-tests.yml', 'pull_request', 100, 'completed', 'success', { workflowId: 40 })],
      }),
      SHA,
    );
    expect(ci.green).toBe(false);
    expect(ci.none).toBe(true);
    expect(ci.advisory).toHaveLength(1);
    expect(ci.line).toBe(`none at ${SHA.slice(0, 12)} (passed=0 failed=0 pending=0 skipped=0 advisory=1)`);
  });

  // Value: protects=ordinary PR evals.yml pr-summary wrappers stay advisory once completed while build-image and in-progress evals runs stay gating; fails_when=build-image or an unfinished evals run is bypassed; why_new=CUT-B2 fail-closed eval split; seam=ciAtHead -> partitionAdvisoryChecks.
  test('completed ordinary pull_request evals.yml pr-summary wrappers are advisory while build-image, in-progress runs, and skipped build-image stay gating', () => {
    const evalSuite = 200;
    const completedFailureWfs = [mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'completed', 'failure')];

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
          mkRun(17, 'Trunk Dynamic CI (learning only, evals)', 'completed', 'failure', evalSuite),
        ],
        workflowRuns: completedFailureWfs,
      }),
      SHA,
    );
    expect(greenPr.green).toBe(true);
    expect(greenPr.checks.map(c => c.name).sort()).toEqual([
      'build-image',
      'eval-slices',
      'free-tests',
      'plan-slices',
      'quality-gate',
      'slices-report',
      'train-check',
    ]);
    expect(greenPr.advisory.map(a => a.name).sort()).toEqual([
      'Trunk Dynamic CI (learning only, evals)',
      'route',
      'screen-summary',
    ]);

    for (const [status, conclusion, wfStatus, wfConc] of [
      ['completed', 'failure', 'completed', 'failure'],
      ['in_progress', null, 'in_progress', null],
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
          workflowRuns: [mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', evalSuite, wfStatus, wfConc)],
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
        workflowRuns: [mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'in_progress', null)],
      }),
      SHA,
    );
    expect(beforeBuildImageRegisters.green).toBe(false);
    expect(beforeBuildImageRegisters.line).toContain('pending=1');
  });

  // Value: protects=fail-closed provenance gate for screen-summary when check_suite is absent, unmatched, mixed-event, or paired with a non-skipped paid job; fails_when=unverified or active-paid eval suites are treated as advisory; why_new=CUT-B2 security invariant; seam=partitionAdvisoryChecks.
  test('unlinked screen-summary, mixed suites, and active paid jobs with non-skipped screen-summary stay gating', () => {
    const run = mkRun(1, 'screen-summary', 'completed', 'failure', 999);
    const unmatched = partitionAdvisoryChecks([run], [run], []);
    expect(unmatched.advisory).toEqual([]);
    expect(unmatched.gating).toHaveLength(1);

    const noSuiteRun = mkRun(2, 'screen-summary', 'completed', 'failure', null);
    const missingSuite = partitionAdvisoryChecks([noSuiteRun], [noSuiteRun], []);
    expect(missingSuite.advisory).toEqual([]);
    expect(missingSuite.gating).toHaveLength(1);

    const wrongWfRun = mkRun(3, 'screen-summary', 'completed', 'failure', 888);
    const wrongWorkflow = partitionAdvisoryChecks(
      [wrongWfRun],
      [wrongWfRun],
      [mkWorkflowRun(800, '.github/workflows/free-tests.yml', 'pull_request', 888)],
    );
    expect(wrongWorkflow.advisory).toEqual([]);
    expect(wrongWorkflow.gating).toHaveLength(1);

    const activePaidRuns = [
      mkRun(4, 'screen-summary', 'completed', 'failure', 410),
      mkRun(5, 'build-image', 'completed', 'success', 410),
      mkRun(6, 'plan-slices', 'completed', 'success', 410),
    ];
    const activePaidWithSummary = partitionAdvisoryChecks(
      activePaidRuns,
      activePaidRuns,
      [mkWorkflowRun(710, '.github/workflows/evals.yml', 'pull_request', 410, 'completed', 'failure')],
    );
    expect(activePaidWithSummary.advisory).toEqual([]);
    expect(activePaidWithSummary.gating).toHaveLength(3);

    const mixedRuns = [
      mkRun(7, 'build-image', 'completed', 'success', 411),
      mkRun(8, 'screen-summary', 'completed', 'failure', 411),
    ];
    const mixedSuiteEvents = partitionAdvisoryChecks(
      mixedRuns,
      mixedRuns,
      [
        mkWorkflowRun(711, '.github/workflows/evals.yml', 'pull_request', 411, 'completed', 'failure'),
        mkWorkflowRun(712, '.github/workflows/evals.yml', 'workflow_dispatch', 411, 'completed', 'failure'),
      ],
    );
    expect(mixedSuiteEvents.advisory).toEqual([]);
    expect(mixedSuiteEvents.gating).toHaveLength(2);
  });

  // Value: protects=Tier-1 workflow_dispatch evals.yml failures from being masked by any newer pull_request evals.yml run (ordinary, fork, or cancelled) on the same SHA via findEvalsDispatchSuites key namespacing; fails_when=a pull_request evals run overwrites a workflow_dispatch check run; why_new=GEVA-898 CORR-02 precision invariant; seam=ciAtHead -> findEvalsDispatchSuites -> latestRunPerName.
  test('newer pull_request evals.yml run (ordinary, fork, or cancelled) cannot overwrite earlier failed Tier-1 workflow_dispatch evals.yml jobs on the same SHA', () => {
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
    expect(findEvalsDispatchSuites(workflowRuns)).toEqual(new Set(['300']));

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

    const forkPrCannotOverwriteDispatch = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'route', 'completed', 'failure', 300, '2026-12-16T10:01:00Z'),
          mkRun(20, 'route', 'completed', 'success', 200, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'success', 200, '2026-12-16T10:05:10Z'),
          mkRun(22, 'screen-summary', 'completed', 'skipped', 200, '2026-12-16T10:05:15Z'),
        ],
        workflowRuns,
      }),
      SHA,
    );
    expect(forkPrCannotOverwriteDispatch.green).toBe(false);
    expect(forkPrCannotOverwriteDispatch.checks.some(c => c.name === 'route' && c.conclusion === 'failure')).toBe(true);

    const dispatchRecoveryByNewerDispatch = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'plan-slices', 'completed', 'failure', 300, '2026-12-16T10:01:00Z'),
          mkRun(20, 'plan-slices', 'completed', 'success', 301, '2026-12-16T10:06:00Z'),
        ],
        workflowRuns: [
          mkWorkflowRun(600, '.github/workflows/evals.yml', 'workflow_dispatch', 300, 'completed', 'failure', { workflowId: 99, createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(601, '.github/workflows/evals.yml', 'workflow_dispatch', 301, 'completed', 'success', { workflowId: 99, createdAt: '2026-12-16T10:05:00Z' }),
        ],
      }),
      SHA,
    );
    expect(dispatchRecoveryByNewerDispatch.green).toBe(true);
  });

  // Value: protects=recovery when a newer pull_request evals.yml run replaces an earlier failed or cancelled pull_request run (including in-progress replacement staying pending instead of red for waitChecks), while newer failures stay red; fails_when=ciAtHead stays wedged red or flips waitChecks from pending to red; why_new=CUT-B2 Pass 7 voice regressions; seam=ciAtHead -> latestRunPerName -> partitionAdvisoryChecks.
  test('newer pull_request evals.yml runs cleanly supersede earlier failed or cancelled pull_request runs, staying pending while in progress and red on newer failure', () => {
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
      expect(recovered.advisory.map(a => a.name).sort()).toEqual(['route', 'screen-summary']);
      expect(recovered.superseded).toEqual([]);
    }

    const cancelledReplacedByInProgress = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
          mkRun(10, 'route', 'completed', 'success', 200, '2026-12-16T10:00:30Z'),
          mkRun(11, 'build-image', 'completed', 'success', 200, '2026-12-16T10:00:40Z'),
          mkRun(12, 'screen-summary', 'completed', 'cancelled', 200, '2026-12-16T10:00:50Z'),
          mkRun(20, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'success', 201, '2026-12-16T10:05:10Z'),
          mkRun(22, 'screen-summary', 'in_progress', null, 201),
        ],
        workflowRuns: [
          mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'cancelled', { createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(501, '.github/workflows/evals.yml', 'pull_request', 201, 'in_progress', null, { createdAt: '2026-12-16T10:05:00Z' }),
        ],
      }),
      SHA,
    );
    expect(cancelledReplacedByInProgress.green).toBe(false);
    expect(cancelledReplacedByInProgress.line).toMatch(/^pending at /);
    expect(cancelledReplacedByInProgress.line).toContain('failed=0 pending=1');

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

  // Value: protects=origin/main latestSuites invariant so Attempt-2 reruns never mix with Attempt-1 failures, while an in-progress replacement of a failed workflow stays pending (not red) for waitChecks; fails_when=Attempt 1 and Attempt 2 mix or waitChecks sees false red; why_new=CUT-B2 Pass 7 targeted gate and outside-voice findings; seam=ciAtHead latestSuites and joblessRuns.
  test('Attempt-2 reruns never resurrect Attempt-1 failures, and in-progress replacements stay pending for waitChecks', () => {
    const attempt2Clean = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(20, 'route', 'completed', 'success', 200, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'success', 200, '2026-12-16T10:05:10Z'),
          mkRun(22, 'screen-summary', 'completed', 'success', 200, '2026-12-16T10:05:20Z'),
        ],
        allCheckRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'plan-slices', 'completed', 'failure', 200, '2026-12-16T10:01:00Z'),
          mkRun(20, 'route', 'completed', 'success', 200, '2026-12-16T10:05:00Z'),
          mkRun(21, 'build-image', 'completed', 'success', 200, '2026-12-16T10:05:10Z'),
          mkRun(22, 'screen-summary', 'completed', 'success', 200, '2026-12-16T10:05:20Z'),
        ],
        workflowRuns: [mkWorkflowRun(502, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'success')],
      }),
      SHA,
    );
    expect(attempt2Clean.green).toBe(true);

    const inProgressReplacementStaysPending = ciAtHead(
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
    expect(inProgressReplacementStaysPending.green).toBe(false);
    expect(inProgressReplacementStaysPending.line).toMatch(/^pending at /);
    expect(inProgressReplacementStaysPending.line).toContain('failed=0 pending=1');

    const observerOnlyAttempt2InProgress = ciAtHead(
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
          mkWorkflowRun(401, '.github/workflows/plain-title.yml', 'pull_request_target', 101, 'completed', 'success', { workflowId: 41 }),
          mkWorkflowRun(402, '.github/workflows/free-tests.yml', 'pull_request', 100, 'in_progress', null, { workflowId: 40 }),
        ],
      }),
      SHA,
    );
    expect(observerOnlyAttempt2InProgress.green).toBe(false);
    expect(observerOnlyAttempt2InProgress.line).toMatch(/^pending at /);
    expect(observerOnlyAttempt2InProgress.line).toContain('failed=0 pending=1');
  });

  // Value: protects=jobless startup_failure replacement rules (pull_request recovers pull_request, never workflow_dispatch or empty-event mismatches); fails_when=pull_request hides workflow_dispatch startup_failure; why_new=CUT-B2 cross-event joblessRuns parity; seam=ciAtHead -> joblessRuns.
  test('pull_request replaces earlier pull_request startup_failure, but never replaces workflow_dispatch or empty-event startup_failure', () => {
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
          mkWorkflowRun(600, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'startup_failure', { workflowId: 99, createdAt: '2026-12-16T10:00:00Z' }),
          mkWorkflowRun(601, '.github/workflows/evals.yml', 'pull_request', 201, 'completed', 'success', { workflowId: 99, createdAt: '2026-12-16T10:05:00Z' }),
        ],
      }),
      SHA,
    );
    expect(prRecovered.green).toBe(true);

    for (const [oldEv, newEv] of [
      ['workflow_dispatch', 'pull_request'],
      ['WORKFLOW_DISPATCH', 'pull_request'],
      ['', 'pull_request'],
      ['workflow_dispatch', ''],
    ] as const) {
      const blocked = ciAtHead(
        mockCtx({
          checkRuns: [
            mkRun(1, 'free-tests', 'completed', 'success', 100, '2026-12-16T10:02:00Z'),
            mkRun(10, 'route', 'completed', 'success', 201, '2026-12-16T10:05:00Z'),
            mkRun(11, 'build-image', 'completed', 'success', 201, '2026-12-16T10:05:10Z'),
            mkRun(12, 'screen-summary', 'completed', 'success', 201, '2026-12-16T10:05:20Z'),
          ],
          workflowRuns: [
            mkWorkflowRun(600, '.github/workflows/evals.yml', oldEv, 300, 'completed', 'startup_failure', { workflowId: 99, createdAt: '2026-12-16T10:00:00Z' }),
            mkWorkflowRun(601, '.github/workflows/evals.yml', newEv, 201, 'completed', 'success', { workflowId: 99, createdAt: '2026-12-16T10:05:00Z' }),
          ],
        }),
        SHA,
      );
      expect(blocked.green).toBe(false);
      expect(blocked.checks.some(c => c.name.includes('run 600, no jobs') && c.conclusion === 'startup_failure')).toBe(true);
    }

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

  // Value: protects=jobless startup_failure reruns from being masked by an earlier dropped advisory failure or earlier pr-summary attempt; fails_when=joblessRuns receives unfiltered judged runs; why_new=CUT-B2 joblessRuns contract; seam=ciAtHead -> joblessRuns(joblessSuites, gating, workflowRuns).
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
          mkWorkflowRun(700, '.github/workflows/free-tests.yml', 'pull_request', suite, 'completed', 'startup_failure', { workflowId: 42, createdAt: '2026-12-16T10:10:00Z' }),
        ],
      }),
      SHA,
    );
    expect(advisoryThenStartupFailure.green).toBe(false);

    const evalSuite = 501;
    const prSummaryFailThenJoblessFailure = ciAtHead(
      mockCtx({
        checkRuns: [mkRun(1, 'free-tests', 'completed', 'success', 100)],
        allCheckRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', evalSuite),
          mkRun(11, 'build-image', 'completed', 'success', evalSuite),
          mkRun(12, 'screen-summary', 'completed', 'failure', evalSuite),
        ],
        workflowRuns: [
          mkWorkflowRun(701, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'completed', 'failure', { workflowId: 99, createdAt: '2026-12-16T10:10:00Z' }),
        ],
      }),
      SHA,
    );
    expect(prSummaryFailThenJoblessFailure.green).toBe(false);
    expect(prSummaryFailThenJoblessFailure.advisory.some(a => a.name === 'screen-summary')).toBe(true);
    expect(prSummaryFailThenJoblessFailure.checks.some(c => c.name.includes('run 701, no jobs') && c.conclusion === 'failure')).toBe(true);

    const prSummaryPassThenStartupFailure = ciAtHead(
      mockCtx({
        checkRuns: [mkRun(1, 'free-tests', 'completed', 'success', 100)],
        allCheckRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', evalSuite),
          mkRun(11, 'build-image', 'completed', 'success', evalSuite),
          mkRun(12, 'screen-summary', 'completed', 'success', evalSuite),
        ],
        workflowRuns: [
          mkWorkflowRun(702, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'completed', 'startup_failure', { workflowId: 99, createdAt: '2026-12-16T10:10:00Z' }),
        ],
      }),
      SHA,
    );
    expect(prSummaryPassThenStartupFailure.green).toBe(false);
    expect(prSummaryPassThenStartupFailure.checks.some(c => c.name.includes('run 702, no jobs') && c.conclusion === 'startup_failure')).toBe(true);
  });

  // Value: protects=Tier-1 paid workflow_dispatch evals.yml and active paid pull_request evals.yml gates; fails_when=any paid or workflow_dispatch evals.yml failure or pending job is marked advisory; why_new=GEVA-898 CORR-02 precision invariant; seam=ciAtHead -> partitionAdvisoryChecks.
  test('Tier-1 paid workflow_dispatch evals.yml and active paid pull_request evals.yml runs stay blocking', () => {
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

    const activePaid = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(30, 'route', 'completed', 'success', 400),
          mkRun(31, 'build-image', 'completed', 'failure', 400),
          mkRun(32, 'screen-summary', 'completed', 'skipped', 400),
          mkRun(33, 'plan-slices', 'completed', 'success', 400),
          mkRun(34, 'eval-slices (1)', 'completed', 'failure', 400),
        ],
        workflowRuns: [mkWorkflowRun(700, '.github/workflows/evals.yml', 'pull_request', 400, 'completed', 'failure')],
      }),
      SHA,
    );
    expect(activePaid.green).toBe(false);
    expect(activePaid.advisory).toEqual([]);

    const routeRed = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(40, 'route', 'completed', 'failure', 401),
          mkRun(41, 'screen-summary', 'completed', 'skipped', 401),
          mkRun(42, 'plan-slices', 'completed', 'skipped', 401),
        ],
        workflowRuns: [mkWorkflowRun(701, '.github/workflows/evals.yml', 'pull_request', 401, 'completed', 'failure')],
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
      'coderabbit',
      'greptile-review',
    ];
    for (const name of protectedChecks) {
      const r = mkRun(1, name, 'completed', 'failure', 900);
      const { gating, advisory } = partitionAdvisoryChecks([r], [r], [mkWorkflowRun(900, '.github/workflows/free-tests.yml', 'pull_request', 900, 'completed', 'success')]);
      expect(advisory).toEqual([]);
      expect(gating).toHaveLength(1);
    }
  });

  // Value: protects=completed failed or cancelled pull_request evals.yml runs without build-image, with unexplained workflow failure, with Trunk-only failure, or with cancelled/stale/null summary, plus evaluateCheckSuites cross-event parity; fails_when=unexplained or cancelled evals.yml failures escape gating or evaluateCheckSuites lets pull_request supersede workflow_dispatch; why_new=CUT-B2 fail-closed evals + check-suites parity; seam=ciAtHead -> partitionAdvisoryChecks and evaluateCheckSuites.
  test('unexplained, skipped-image, Trunk-only, stale/null, and cancelled evals.yml failures stay blocking, and evaluateCheckSuites mirrors cross-event protection', async () => {
    const { evaluateCheckSuites } = await import('../lib/merge-queue/check-suites');

    for (const [checks, wfConc] of [
      [
        [mkRun(10, 'route', 'completed', 'success', 200), mkRun(11, 'build-image', 'completed', 'skipped', 200), mkRun(12, 'screen-summary', 'completed', 'failure', 200)],
        'failure',
      ],
      [
        [mkRun(10, 'route', 'completed', 'success', 200), mkRun(11, 'build-image', 'completed', 'success', 200), mkRun(12, 'screen-summary', 'completed', 'success', 200)],
        'failure',
      ],
      [
        [mkRun(10, 'route', 'completed', 'success', 200), mkRun(11, 'build-image', 'completed', 'success', 200), mkRun(12, 'screen-summary', 'completed', 'success', 200), mkRun(13, 'Trunk Dynamic CI (learning only, evals)', 'completed', 'failure', 200)],
        'failure',
      ],
      [
        [mkRun(10, 'route', 'completed', 'success', 200), mkRun(11, 'build-image', 'completed', 'success', 200), mkRun(12, 'screen-summary', 'completed', 'cancelled', 200)],
        'failure',
      ],
      [
        [mkRun(10, 'route', 'completed', 'success', 200), mkRun(11, 'build-image', 'completed', 'success', 200), mkRun(12, 'screen-summary', 'completed', 'stale', 200)],
        'failure',
      ],
      [
        [mkRun(10, 'route', 'completed', 'success', 200), mkRun(11, 'build-image', 'completed', 'success', 200), mkRun(12, 'screen-summary', 'completed', null, 200)],
        'failure',
      ],
      [
        [mkRun(10, 'route', 'completed', 'success', 200), mkRun(11, 'build-image', 'completed', 'success', 200), mkRun(12, 'screen-summary', 'completed', 'failure', 200)],
        'cancelled',
      ],
    ] as const) {
      const ci = ciAtHead(
        mockCtx({
          checkRuns: [mkRun(1, 'free-tests', 'completed', 'success', 100), ...checks],
          workflowRuns: [mkWorkflowRun(505, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', wfConc)],
        }),
        SHA,
      );
      expect(ci.green).toBe(false);
    }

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
            workflowRun: { databaseId: 501, runNumber: 2, runAttempt: 1, event: 'pull_request', createdAt: '2026-12-16T00:01:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 1 },
          },
        ],
      },
      [{ id: '11', name: 'build-image', isRequired: false, status: 'COMPLETED', conclusion: 'SUCCESS', link: 'https://example/11', completedAt: '2026-12-16T00:02:00Z', checkSuite: { id: 'CS_201' } }],
    );
    expect(csUnknownEvent).toEqual({ kind: 'fallback', reason: 'jobless_failed_suite_event_unknown' });

    const csDispatchFollowedByEmpty = evaluateCheckSuites(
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
            workflowRun: { databaseId: 501, runNumber: 2, runAttempt: 1, event: '', createdAt: '2026-12-16T00:01:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 1 },
          },
        ],
      },
      [{ id: '11', name: 'build-image', isRequired: false, status: 'COMPLETED', conclusion: 'SUCCESS', link: 'https://example/11', completedAt: '2026-12-16T00:02:00Z', checkSuite: { id: 'CS_201' } }],
    );
    expect(csDispatchFollowedByEmpty).toEqual({ kind: 'fallback', reason: 'jobless_failed_suite_event_unknown' });

    // Cross-endpoint read skew: in_progress check run under completed/success workflow run must stay pending
    const skewObserver = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'Plain title', 'completed', 'success', 101),
          mkRun(2, 'Trunk Dynamic CI (learning only)', 'in_progress', null, 100),
        ],
        workflowRuns: [
          mkWorkflowRun(401, '.github/workflows/plain-title.yml', 'pull_request_target', 101, 'completed', 'success', { workflowId: 41 }),
          mkWorkflowRun(400, '.github/workflows/free-tests.yml', 'pull_request', 100, 'completed', 'success', { workflowId: 40 }),
        ],
      }),
      SHA,
    );
    expect(skewObserver.green).toBe(false);
    expect(skewObserver.line).toMatch(/^pending at /);
    expect(skewObserver.advisory).toEqual([]);

    const skewSummary = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(10, 'route', 'completed', 'success', 200),
          mkRun(11, 'build-image', 'completed', 'success', 200),
          mkRun(12, 'screen-summary', 'in_progress', null, 200),
        ],
        workflowRuns: [
          mkWorkflowRun(400, '.github/workflows/free-tests.yml', 'pull_request', 100, 'completed', 'success', { workflowId: 40 }),
          mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', 'success', { workflowId: 99 }),
        ],
      }),
      SHA,
    );
    expect(skewSummary.green).toBe(false);
    expect(skewSummary.line).toMatch(/^pending at /);
    expect(skewSummary.advisory.some(a => a.name === 'screen-summary')).toBe(false);

    // Cross-endpoint read skew: workflow-level non-job-explainable conclusions (startup_failure, action_required, stale, null) stay red
    for (const wfConc of ['startup_failure', 'action_required', 'stale', null] as const) {
      for (const summaryConc of ['failure', 'success'] as const) {
        const skewWf = ciAtHead(
          mockCtx({
            checkRuns: [
              mkRun(1, 'free-tests', 'completed', 'success', 100),
              mkRun(10, 'route', 'completed', 'success', 200),
              mkRun(11, 'build-image', 'completed', 'success', 200),
              mkRun(12, 'screen-summary', 'completed', summaryConc, 200),
            ],
            workflowRuns: [
              mkWorkflowRun(400, '.github/workflows/free-tests.yml', 'pull_request', 100, 'completed', 'success', { workflowId: 40 }),
              mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', 200, 'completed', wfConc, { workflowId: 99 }),
            ],
          }),
          SHA,
        );
        expect(skewWf.green).toBe(false);
      }
    }

    // Cancelled Tier-1 workflow_dispatch evals.yml parity in evaluateCheckSuites and latestChecks
    const { latestChecks } = await import('../lib/merge-queue/check-suites');
    const dispatchCancelledCheck = {
      id: '10', name: 'plan-slices', isRequired: false, status: 'COMPLETED', conclusion: 'CANCELLED',
      link: 'https://example/10', completedAt: '2026-12-16T00:02:00Z',
      checkSuite: { id: 'CS_800', workflowRun: { event: 'workflow_dispatch', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } } },
    };
    const prSkippedCheck = {
      id: '20', name: 'plan-slices', isRequired: false, status: 'COMPLETED', conclusion: 'SKIPPED',
      link: 'https://example/20', completedAt: '2026-12-16T00:07:00Z',
      checkSuite: { id: 'CS_900', workflowRun: { event: 'pull_request', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } } },
    };
    const latestMerged = latestChecks([dispatchCancelledCheck, prSkippedCheck]);
    expect(latestMerged.some(c => c.id === '10' && c.conclusion === 'CANCELLED')).toBe(true);

    const csCancelledDispatch = evaluateCheckSuites(
      {
        totalCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: 'CS_800',
            status: 'COMPLETED',
            conclusion: 'CANCELLED',
            createdAt: '2026-12-16T00:00:00Z',
            workflowRun: { databaseId: 800, runNumber: 1, runAttempt: 1, event: 'workflow_dispatch', createdAt: '2026-12-16T00:00:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 1 },
          },
          {
            id: 'CS_900',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            createdAt: '2026-12-16T00:05:00Z',
            workflowRun: { databaseId: 900, runNumber: 2, runAttempt: 1, event: 'pull_request', createdAt: '2026-12-16T00:05:00Z', file: { path: '.github/workflows/evals.yml' }, workflow: { id: 'W_999', name: 'E2E Evals' } },
            checkRuns: { totalCount: 1 },
          },
        ],
      },
      [dispatchCancelledCheck, prSkippedCheck],
    );
    expect(csCancelledDispatch).toEqual({ kind: 'fallback', reason: 'cancelled_evals_dispatch_needs_gate' });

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
});

describe('retired workflows', () => {
  // Value: protects=CUT-B2 retirement boundary so dead workflows stay removed while standalone helper scripts remain; fails_when=measure-journal-read.yml or pr-title-sync.yml is reintroduced or their helper scripts are accidentally deleted; why_new=CUT-B2 retires both workflows while keeping their CLIs; seam=filesystem workflow and script paths.
  test('measure-journal-read.yml and pr-title-sync.yml are retired while helper scripts remain', () => {
    expect(fs.existsSync(path.join(ROOT, '.github/workflows/measure-journal-read.yml'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, '.github/workflows/pr-title-sync.yml'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'bin/gstack-pr-title-rewrite.sh'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'crew/scripts/measure-journal-read.ts'))).toBe(true);
  });

  test('test-changes.yml and scripts/test-changes-report.ts are retired while gstack-gate-diff remains', () => {
    expect(fs.existsSync(path.join(ROOT, '.github/workflows/test-changes.yml'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'scripts/test-changes-report.ts'))).toBe(false);
    expect(fs.existsSync(path.join(path.resolve(ROOT, './bin'), 'gstack-gate-diff'))).toBe(true);
  });
});
