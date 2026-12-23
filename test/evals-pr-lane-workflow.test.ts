/**
 * PR paid-lane workflow pins (W1, CEO-13/14/34, ENG-7/11/12, DX-7, W8f):
 * coverage summaries, cancellation recovery off PR code, readiness-gated
 * dispatch (R1), verdict reuse wiring (R2a/R2), dispatch inputs, and the
 * absence of the old inline subset program.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const source = fs.readFileSync(path.join(ROOT, '.github/workflows/evals.yml'), 'utf8');

interface Step { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; 'continue-on-error'?: boolean }
interface Job { if?: string; needs?: string | string[]; permissions?: Record<string, string>; steps: Step[]; outputs?: Record<string, string>; 'runs-on'?: string; 'timeout-minutes'?: number | string }
const workflow = Bun.YAML.parse(source) as { on: Record<string, any>; 'run-name'?: string; env: Record<string, string>; jobs: Record<string, Job> };
const step = (job: string, name: string) => workflow.jobs[job]!.steps.find(s => s.name === name);

describe('evals.yml PR coverage summary (CEO-13)', () => {
  test('the planner and the report write the coverage summary to the job summary', () => {
    expect(step('plan-slices', 'Summarize PR coverage')?.run).toContain('scripts/test-pr-profile.ts summary /tmp/paid-plan/manifest.json >> "$GITHUB_STEP_SUMMARY"');
    const report = step('slices-report', 'Summarize PR coverage and reuse')!;
    expect(report.if).toBe('always()');
    expect(report.run).toContain('summary /tmp/paid-report/manifest.json /tmp/paid-report/collector-outcomes.json');
  });

  test('the PR comment names the mode and every fallback file with its label and fix', () => {
    const comment = step('slices-comment', 'Post PR comment')!.run!;
    expect(comment).toContain('mode `\\(.prCoverage.mode // "broad")`');
    expect(comment).toContain('select(.prCoverage.mode == "full-fallback")');
    expect(comment).toContain('$c.unknownFileLabels');
    expect(comment).toContain('Full gate restored by:');
    expect(comment).toContain('.prCoverage.derivedFiles');
    expect(comment).toContain('Derived dependents (scripts/pr-dependencies.ts):');
    expect(comment).toContain('**${EXECUTED} executed, ${REUSED} reused**');
  });
});

describe('evals.yml receipt recovery (CEO-14/34, ENG-7)', () => {
  const recover = workflow.jobs['recover-receipts']!;
  const planner = workflow.jobs['plan-slices']!;

  test('recovery runs base-ref code with actions: read; plan-slices keeps contents: read only', () => {
    expect(recover.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(planner.permissions).toEqual({ contents: 'read' });
    const checkout = recover.steps.find(s => s.uses?.startsWith('actions/checkout@'))!;
    expect(checkout.with).toMatchObject({ ref: '${{ github.event.pull_request.base.sha || needs.route.outputs.screen_base || inputs.base_sha || github.event.repository.default_branch }}', 'persist-credentials': false });
    const collect = step('recover-receipts', 'Recover receipts of cancelled runs (base-ref code)')!;
    expect(collect.env?.GH_TOKEN).toBe('${{ github.token }}');
    expect(collect.run).toContain('crew/scripts/recover-receipts.ts collect');
    expect(collect.run).toContain('--budget-seconds 60');
    // Never fails the run: a missing base script or a crash only turns reuse off.
    expect(collect.run).toContain('exit 0');
    expect(collect.run).toContain('|| echo');
    expect(recover.if).toContain("!contains(github.event.pull_request.labels.*.name, 'evals-fresh')");
    expect(JSON.stringify(planner.steps)).not.toContain('actions/cache/restore');
    expect(JSON.stringify(planner.steps)).not.toContain('GH_TOKEN');
  });

  test('plan-slices takes the store as an artifact, decides reuse, and carries the store to the report', () => {
    expect(planner.needs).toContain('recover-receipts');
    expect(planner.if).toContain('!cancelled()');
    expect(step('plan-slices', "Download this PR's receipt store")).toMatchObject({ 'continue-on-error': true, with: { name: 'receipt-store' } });
    expect(step('plan-slices', 'Decide receipt reuse')?.run).toContain('recover-receipts.ts decide /tmp/gstack-eval-input-cache --github-output "$GITHUB_OUTPUT"');
    expect(step('plan-slices', 'Emit run manifest')?.env?.EVALS_CACHE_DIR).toBe("${{ steps.reuse.outputs.reuse == 'on' && '/tmp/gstack-eval-input-cache' || '' }}");
    const upload = planner.steps.find(s => s.with?.name === 'paid-plan')!;
    expect(String(upload.with!.path)).toContain('/tmp/paid-plan/store');
    expect(step('slices-report', "Merge this run's receipts")?.run).toContain('merge /tmp/gstack-eval-input-cache /tmp/paid-report/store');
  });

  test('every slice uploads its receipts even when cancelled; the report verdict carries report receipts', () => {
    const upload = step('eval-slices', 'Upload slice results')!;
    expect(upload.if).toBe('always()');
    expect(upload.with).toMatchObject({ name: 'paid-slice-${{ matrix.slice }}-a${{ github.run_attempt }}', path: '/tmp/paid-slice-results' });
    const verdict = workflow.jobs['slices-report']!.steps.find(s => String(s.with?.name ?? '').startsWith('report-verdict'))!;
    expect(String(verdict.with!.path)).toContain('/tmp/paid-report/report-receipts');
  });
});


describe('evals.yml readiness-gated dispatch (R1, GSTA-48)', () => {
  const readiness = workflow.jobs.readiness!;

  test('a tiny PR-only job waits for a quiet PR and green Free Tests before recovery and planning', () => {
    expect(readiness['runs-on']).toBe('ubuntu-24.04');
    expect(readiness.if).toBe("github.event_name == 'pull_request' && github.actor != 'dependabot[bot]' && github.event.pull_request.head.repo.full_name == github.repository && needs.route.outputs.mode != 'pr-summary'");
    expect(readiness.needs).toEqual(['route']);
    expect(readiness.permissions).toEqual({ contents: 'read', actions: 'read', 'pull-requests': 'read' });
    expect(Number(readiness['timeout-minutes'])).toBeGreaterThan(80);
    const wait = step('readiness', 'Wait for a quiet PR and green Free Tests on this head')!;
    expect(wait.id).toBe('wait');
    expect(wait.run).toContain('scripts/eval-readiness.ts wait');
    expect(wait.run).toContain('--deadline-minutes 80');
    expect(wait.run).toContain('--github-output "$GITHUB_OUTPUT"');
    expect(wait.env?.HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}');
    // The window is configurable and the old debounce label still skips it; nothing skips the Free Tests requirement.
    expect(wait.env?.QUIET_MINUTES).toBe("${{ contains(github.event.pull_request.labels.*.name, 'evals-no-debounce') && '0' || vars.EVALS_QUIET_MINUTES || '10' }}");
    expect(readiness.outputs?.superseded).toBe('${{ steps.wait.outputs.superseded }}');
    for (const job of ['recover-receipts', 'plan-slices']) {
      expect(workflow.jobs[job]!.needs).toContain('readiness');
      expect(workflow.jobs[job]!.if).toContain("(needs.readiness.result == 'success' || needs.readiness.result == 'skipped')");
      expect(workflow.jobs[job]!.if).toContain("needs.readiness.outputs.superseded != 'true'");
      expect(workflow.jobs[job]!.if).toContain('!cancelled()');
    }
    expect(workflow.jobs.debounce).toBeUndefined();
  });

  test('cancel-in-progress stays keyed on the PR, and evals-fresh turns receipt reuse off', () => {
    // A dispatched screen (GSTA-49 T1b) is keyed on its PR too: a newer head's screen cancels the older one.
    expect(source).toContain("group: evals-${{ github.event.pull_request.number || (inputs.screen_pr != '' && format('screen-{0}', inputs.screen_pr)) || github.run_id }}");
    expect(source).toContain('cancel-in-progress: true');
    expect(workflow.env.EVALS_FRESH).toContain("contains(github.event.pull_request.labels.*.name, 'evals-fresh')");
  });
});

describe('evals.yml gate verdict reuse wiring (R2a restamp-only, R2 main moved; GSTA-48)', () => {
  test('base-ref recovery proposes a candidate; it never fails the run', () => {
    const find = step('recover-receipts', 'Find a gate verdict to reuse (R2a/R2, base-ref code)')!;
    // GSTA-49 T1b: a dispatched screen finds too, with its route-checked head and its pinned merge commit as the tested sha.
    expect(find.if).toBe("github.event_name == 'pull_request' || needs.route.outputs.mode == 'screen'");
    expect(find.env).toMatchObject({ GH_TOKEN: '${{ github.token }}', HEAD_SHA: '${{ github.event.pull_request.head.sha || needs.route.outputs.screen_head }}',
      TESTED_SHA: '${{ inputs.screen_merge_sha || github.sha }}' });
    expect(find.env?.BASE_SHA).toBeUndefined();
    expect(find.run).toContain('crew/scripts/gate-reuse.ts find');
    // The base is the tested merge commit's first parent, never the event's base.sha.
    expect(find.run).toContain('--tested-sha "$TESTED_SHA"');
    expect(find.run).not.toContain('--base-sha');
    expect(find.run).toContain('exit 0');
    expect(find.run).toContain('|| echo');
    expect(step('recover-receipts', 'Hand a gate reuse candidate to plan-slices')?.with).toMatchObject({ name: 'gate-reuse-candidate', path: '/tmp/gate-reuse' });
  });

  test('the planner confirms the selection after its own plan, and a confirmed reuse runs no slice', () => {
    const planner = workflow.jobs['plan-slices']!;
    const names = planner.steps.map(s => s.name);
    expect(names.indexOf('Confirm gate verdict reuse (R2a/R2)')).toBeGreaterThan(names.indexOf('Emit run manifest'));
    expect(step('plan-slices', 'Confirm gate verdict reuse (R2a/R2)')!.run).toContain('gate-reuse.ts confirm /tmp/gate-reuse /tmp/paid-plan/manifest.json --out /tmp/paid-plan');
    expect(planner.outputs?.gate_reuse).toBe('${{ steps.gate_reuse.outputs.gate_reuse }}');
    expect(workflow.jobs['eval-slices']!.if).toContain("needs.plan-slices.outputs.gate_reuse != 'true'");
  });

  test('the report prints a reused verdict fail-closed and only executed runs bind a verdict', () => {
    const report = workflow.jobs['slices-report']!;
    expect(step('slices-report', 'Reconcile slices against the manifest (fail-closed)')!.if).toBe("needs.plan-slices.outputs.gate_reuse != 'true'");
    const reused = step('slices-report', 'Report the reused gate verdict (R2a/R2)')!;
    expect(reused.if).toBe("needs.plan-slices.outputs.gate_reuse == 'true'");
    expect(reused.run).toContain('echo "exit=$code"');
    expect(report.outputs?.['reconcile-exit']).toBe('${{ steps.reconcile.outputs.exit || steps.reused.outputs.exit }}');
    expect(step('slices-report', 'Fail the workflow when reconciliation failed')!.if).toBe("(steps.reconcile.outputs.exit || steps.reused.outputs.exit) != '0'");
    const bind = step('slices-report', "Bind this run's verdict for reuse (R2a/R2)")!;
    // GSTA-49 T1b: a dispatched screen binds too; train, bisect and plain dispatches never bind.
    expect(bind.if).toBe("always() && (github.event_name == 'pull_request' || needs.plan-slices.outputs.mode == 'screen') && needs.plan-slices.outputs.gate_reuse != 'true'");
    expect(bind.env?.TESTED_SHA).toBe('${{ inputs.screen_merge_sha || github.sha }}');
    expect(bind.env?.RECONCILE_EXIT).toBe('${{ steps.reconcile.outputs.exit }}');
    expect(bind.run).toContain('--tested-sha "$TESTED_SHA"');
    expect(bind.env?.BASE_SHA).toBeUndefined();
    expect(step('slices-report', 'Upload the gate binding')?.with).toMatchObject({ name: 'gate-binding-a${{ github.run_attempt }}', path: '/tmp/gate-binding/gate-binding.json' });
  });
});

describe('evals.yml carries no inline planner program (W8f)', () => {
  test('the finished validation_phase dispatch and its inline subset planner are gone', () => {
    expect(source).not.toContain('validation_phase');
    expect(source).not.toMatch(/bun --no-install -e '/);
    expect(workflow.jobs['plan-slices']!.steps.filter(s => s.run?.includes('--emit-plan'))).toHaveLength(1);
  });
});

describe('evals.yml dispatch contract for eval:bg (CEO-17/29, DX-1, ENG-8/12)', () => {
  const inputs = workflow.on.workflow_dispatch.inputs as Record<string, { type: string; default: unknown }>;

  test('dispatch inputs: evals_all, base_ref, base_sha, expected_sha, nonce, pr_receipts, and the train inputs', () => {
    // cases, prefix_shas, screen_pr, screen_merge_sha and screen_policy (GSTA-49 T1b) are validated by the route job.
    expect(Object.keys(inputs).sort()).toEqual(['base_ref', 'base_sha', 'cases', 'evals_all', 'expected_sha', 'nonce', 'pr_receipts', 'prefix_shas', 'rerun_from', 'screen_merge_sha', 'screen_policy', 'screen_pr']);
    expect(inputs.evals_all).toMatchObject({ type: 'boolean', default: true });
    for (const name of ['base_ref', 'base_sha', 'expected_sha', 'nonce', 'pr_receipts', 'cases', 'rerun_from', 'prefix_shas', 'screen_pr', 'screen_merge_sha', 'screen_policy']) expect(inputs[name]).toMatchObject({ type: 'string', default: '' });
  });

  test('the nonce is reflected in the run name so the dispatcher resolves its own run', () => {
    // A dispatched screen's name also ends ' screen #<pr>' (GSTA-49 T1b); eval-bg's runForNonce still matches 'eval-bg <nonce>]'.
    expect(workflow['run-name']).toBe("${{ inputs.nonce != '' && format('E2E Evals [eval-bg {0}]{1}', inputs.nonce, inputs.screen_pr != '' && format(' screen #{0}', inputs.screen_pr) || '') || '' }}");
  });

  test('evals_all=false dispatches run the PR profile on the requested base; evals_all runs the full census', () => {
    // A release gate rerun (rerun_from) selects from the full gate's cases, so it takes the full profile.
    expect(workflow.env.EVALS_PROFILE).toBe("${{ (github.event_name == 'pull_request' || (github.event_name == 'workflow_dispatch' && !inputs.evals_all && inputs.rerun_from == '')) && 'pr' || 'full' }}");
    // A dispatched screen diffs against its merge commit's first parent (route's screen_base; empty for every other run).
    expect(step('plan-slices', 'Emit run manifest')?.env?.EVALS_BASE).toBe("${{ needs.route.outputs.screen_base || inputs.base_sha || (inputs.base_ref != '' && format('origin/{0}', inputs.base_ref)) || '' }}");
  });

  test('a dispatch fails fast with a named fix when the checkout is not the expected revision', () => {
    const verify = step('plan-slices', 'Verify the dispatched revision')!;
    expect(verify.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(verify.env?.EXPECTED_SHA).toBe('${{ inputs.expected_sha }}');
    expect(verify.run).toContain('Tested revision: ${actual}');
    expect(verify.run).toContain('but the dispatch expected ${EXPECTED_SHA}');
    expect(verify.run).toContain('exit 1');
    const steps = workflow.jobs['plan-slices']!.steps;
    expect(steps.indexOf(verify)).toBeLessThan(steps.findIndex(s => s.name === 'Emit run manifest'));
  });

  test('pr_receipts dispatches read PR receipts read-only through artifacts and never save', () => {
    expect(workflow.env.EVALS_FRESH).toContain("inputs.pr_receipts == ''");
    expect(workflow.jobs['recover-receipts']!.if).toContain("github.event_name == 'workflow_dispatch' && inputs.pr_receipts != ''");
    expect(step('recover-receipts', "Restore this PR's verified judge and E2E results")?.if).toBe("github.event_name == 'pull_request'");
    expect(step('recover-receipts', 'Recover receipts of cancelled runs (base-ref code)')?.env?.RECOVERY_MODE).toBe("${{ github.event_name == 'workflow_dispatch' && 'dispatch' || 'pr' }}");
    for (const name of ["Merge this run's receipts", "Save this PR's verified judge and E2E results"]) {
      expect(step('slices-report', name)?.if).toBe("always() && github.event_name == 'pull_request'");
    }
    expect(step('eval-slices', 'Run slice ${{ matrix.slice }}')?.env?.EVALS_CACHE_PR).toBe('${{ github.event.pull_request.number || inputs.pr_receipts }}');
  });
});
