import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findOrdinaryPrEvalSuites, isLearningObserverCheck, isPaidEvalGateJob, partitionAdvisoryChecks } from '../lib/ci-advisory';
import { ciAtHead, type QueueContext } from '../lib/ship-queue';

const ROOT = path.resolve(import.meta.dir, '..');
const SHA = '1234567890abcdef1234567890abcdef12345678';
const APP = { id: 15368 };

function mkRun(
  id: number,
  name: string,
  status: string,
  conclusion: string | null,
  suiteId: number,
  completedAt = '2026-12-16T20:00:00Z',
): Record<string, unknown> {
  return {
    id,
    name,
    status,
    conclusion,
    completed_at: status === 'completed' ? completedAt : null,
    app: APP,
    check_suite: { id: suiteId },
  };
}

function mkWorkflowRun(
  id: number,
  wfPath: string,
  event: string,
  suiteId: number,
  status = 'completed',
  conclusion: string | null = 'success',
): Record<string, unknown> {
  return {
    id,
    name: path.basename(wfPath),
    path: wfPath,
    event,
    check_suite_id: suiteId,
    status,
    conclusion,
    created_at: '2026-12-16T19:59:00Z',
  };
}

function mockCtx(opts: {
  checkRuns: Array<Record<string, unknown>>;
  workflowRuns?: Array<Record<string, unknown>>;
  statuses?: Array<Record<string, unknown>>;
}): QueueContext {
  const workflowRuns = opts.workflowRuns ?? [];
  const statuses = opts.statuses ?? [];
  return {
    repoRoot: ROOT,
    base: 'main',
    gh: (args: string[]) => {
      const endpoint = args[1] ?? '';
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
  test('learning-only Trunk Dynamic CI observers do not block ciAtHead when failed or pending', () => {
    expect(isLearningObserverCheck('Trunk Dynamic CI (learning only, free-tests)')).toBe(true);
    expect(isLearningObserverCheck('free-tests')).toBe(false);
    expect(isLearningObserverCheck('coderabbit')).toBe(false);

    const ci = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(2, 'Plain title', 'completed', 'success', 101),
          mkRun(3, 'Trunk Dynamic CI (learning only, free-tests)', 'completed', 'failure', 100),
          mkRun(4, 'Trunk Dynamic CI (learning only, evals)', 'in_progress', null, 102),
        ],
      }),
      SHA,
    );
    expect(ci.green).toBe(true);
    expect(ci.advisory).toHaveLength(2);
    expect(ci.advisory.every(a => a.reason === 'learning-only observer')).toBe(true);
    expect(ci.line).toBe(`green at ${SHA.slice(0, 12)} (passed=2 failed=0 pending=0 skipped=0 advisory=2)`);
  });

  test('advisory checks alone never make an unverified commit green (fail closed)', () => {
    const ci = ciAtHead(
      mockCtx({
        checkRuns: [mkRun(1, 'Trunk Dynamic CI (learning only, free-tests)', 'completed', 'success', 100)],
      }),
      SHA,
    );
    expect(ci.green).toBe(false);
    expect(ci.none).toBe(true);
    expect(ci.advisory).toHaveLength(1);
    expect(ci.line).toBe(`none at ${SHA.slice(0, 12)} (passed=0 failed=0 pending=0 skipped=0 advisory=1)`);
  });

  test('ordinary pull_request evals.yml pr-summary wrappers stay advisory when failed or pending', () => {
    const evalSuite = 200;
    const checkRuns = [
      mkRun(1, 'free-tests', 'completed', 'success', 100),
      mkRun(2, 'quality-gate', 'completed', 'success', 101),
      mkRun(10, 'route', 'completed', 'success', evalSuite),
      mkRun(11, 'build-image', 'in_progress', null, evalSuite),
      mkRun(12, 'screen-summary', 'completed', 'failure', evalSuite),
      mkRun(13, 'plan-slices', 'completed', 'skipped', evalSuite),
      mkRun(14, 'eval-slices', 'completed', 'skipped', evalSuite),
      mkRun(15, 'slices-report', 'completed', 'skipped', evalSuite),
      mkRun(16, 'train-check', 'completed', 'skipped', evalSuite),
    ];
    const workflowRuns = [mkWorkflowRun(500, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'in_progress', null)];

    const suites = findOrdinaryPrEvalSuites(checkRuns, workflowRuns);
    expect(suites.has(String(evalSuite))).toBe(true);

    const ci = ciAtHead(mockCtx({ checkRuns, workflowRuns }), SHA);
    expect(ci.green).toBe(true);
    expect(ci.advisory.map(a => a.name).sort()).toEqual(['build-image', 'route', 'screen-summary']);
    expect(ci.checks.map(c => c.name)).toContain('free-tests');
    expect(ci.checks.map(c => c.name)).not.toContain('build-image');
    expect(ci.checks.map(c => c.name)).not.toContain('screen-summary');
  });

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

  test('pull_request evals.yml run with active or failed paid jobs stays blocking (non-train repo)', () => {
    const evalSuite = 400;
    const checkRuns = [
      mkRun(1, 'free-tests', 'completed', 'success', 100),
      mkRun(30, 'route', 'completed', 'success', evalSuite),
      mkRun(31, 'build-image', 'completed', 'failure', evalSuite),
      mkRun(32, 'screen-summary', 'completed', 'skipped', evalSuite),
      mkRun(33, 'plan-slices', 'completed', 'success', evalSuite),
      mkRun(34, 'eval-slices (1)', 'completed', 'failure', evalSuite),
    ];
    const workflowRuns = [mkWorkflowRun(700, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'completed', 'failure')];
    const ci = ciAtHead(mockCtx({ checkRuns, workflowRuns }), SHA);
    expect(ci.green).toBe(false);
    expect(ci.advisory).toEqual([]);
  });

  test('failed route or fork build-image on pull_request (screen-summary skipped) stays blocking', () => {
    const evalSuite = 401;
    const workflowRuns = [mkWorkflowRun(701, '.github/workflows/evals.yml', 'pull_request', evalSuite, 'completed', 'failure')];

    const routeRed = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(40, 'route', 'completed', 'failure', evalSuite),
          mkRun(41, 'screen-summary', 'completed', 'skipped', evalSuite),
          mkRun(42, 'plan-slices', 'completed', 'skipped', evalSuite),
        ],
        workflowRuns,
      }),
      SHA,
    );
    expect(routeRed.green).toBe(false);
    expect(routeRed.advisory).toEqual([]);

    const forkBuildRed = ciAtHead(
      mockCtx({
        checkRuns: [
          mkRun(1, 'free-tests', 'completed', 'success', 100),
          mkRun(40, 'route', 'completed', 'success', evalSuite),
          mkRun(41, 'build-image', 'completed', 'failure', evalSuite),
          mkRun(42, 'screen-summary', 'completed', 'skipped', evalSuite),
          mkRun(43, 'plan-slices', 'completed', 'skipped', evalSuite),
        ],
        workflowRuns,
      }),
      SHA,
    );
    expect(forkBuildRed.green).toBe(false);
    expect(forkBuildRed.advisory).toEqual([]);
  });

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
    expect(isPaidEvalGateJob('eval-slices (3)')).toBe(true);
    expect(isPaidEvalGateJob('train-check')).toBe(true);
    expect(isPaidEvalGateJob('screen-summary')).toBe(false);
  });
});

describe('retired workflows and protected workflow inventory', () => {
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
