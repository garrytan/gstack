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
  // Value: protects=exact free-tests.yml and per-workflow Trunk Dynamic CI learning-only observers from blocking ciAtHead while rejecting spoofed names; seam=ciAtHead -> partitionAdvisoryChecks.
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

  // Value: protects=fail-closed behavior when a commit has only advisory checks and zero gating checks; seam=ciAtHead verdicts empty guard.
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

  // Value: protects=ordinary PR evals.yml pr-summary wrappers stay advisory while build-image remains gating on failure or in_progress; seam=ciAtHead -> partitionAdvisoryChecks.
  test('ordinary pull_request evals.yml pr-summary wrappers stay advisory, but failing or pending build-image stays gating', () => {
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
  });

  // Value: protects=fail-closed provenance gate for screen-summary when check_suite is absent or unmatched in workflowRuns; seam=partitionAdvisoryChecks.
  test('unlinked screen-summary without verified pull_request evals.yml suite stays gating', () => {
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
  });

  // Value: protects=Tier-1 workflow_dispatch evals.yml failures from being masked by a newer ordinary pull_request pr-summary evals.yml run on the same SHA; seam=ciAtHead partitioning before latestRunPerName.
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

  // Value: protects=jobless Tier-1 workflow_dispatch evals.yml startup_failure from being suppressed by a newer pull_request evals.yml run on the same workflow_id; seam=ciAtHead -> joblessRuns.
  test('newer pull_request evals.yml run cannot suppress an earlier jobless Tier-1 workflow_dispatch startup_failure', () => {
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

  // Value: protects=jobless startup_failure reruns from being masked by an earlier dropped advisory failure or an earlier pr-summary attempt; seam=ciAtHead -> joblessRuns(gatingLatestSuites, gating, gatingWorkflowRuns).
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

  // Value: protects=Tier-1 paid workflow_dispatch evals.yml train/screen/dispatch gates; seam=ciAtHead -> partitionAdvisoryChecks.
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

  // Value: protects=non-train pull_request evals.yml runs with active/failed paid jobs or failed route/build-image; seam=ciAtHead -> partitionAdvisoryChecks.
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
    expect(routeRed.advisory).toEqual([]);
  });

  // Value: protects=Ruleset required checks, security workflows, and bot checks against accidental advisory classification; seam=partitionAdvisoryChecks.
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
});

describe('retired workflows and protected workflow inventory', () => {
  // Value: protects=CUT-B2 retirement scope (only measure-journal-read.yml and pr-title-sync.yml removed, helper scripts and protected workflows intact); seam=filesystem workflow inventory.
  test('measure-journal-read.yml and pr-title-sync.yml are retired while helper scripts and protected workflows remain', () => {
    expect(fs.existsSync(path.join(ROOT, '.github/workflows/measure-journal-read.yml'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, '.github/workflows/pr-title-sync.yml'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'bin/gstack-pr-title-rewrite.sh'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'crew/scripts/measure-journal-read.ts'))).toBe(true);

    const protectedWorkflows = [
      'free-tests.yml',
      'quality-gate.yml',
      'windows-smoke.yml',
      'actionlint.yml',
      'skill-docs.yml',
      'version-gate.yml',
      'plain-title.yml',
      'osv-scanner.yml',
      'scorecard.yml',
      'dependency-review.yml',
      'test-changes.yml',
      'native-qualification.yml',
      'weekly-release.yml',
      'evals.yml',
    ];
    for (const wf of protectedWorkflows) {
      expect(fs.existsSync(path.join(ROOT, '.github/workflows', wf))).toBe(true);
    }
  });
});
