import type { CheckSummary, Finding } from '../types';
import type { WorkflowJob } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isPrGatingJob } from './pr-scope';

const FAST_CHECK_NAME_RE = /(?:^|[-_/\s])(lint|linter|eslint|oxlint|biome|prettier|format|fmt|style|stylelint|typecheck|type[-_]?check|types|tsc|mypy|pyright|ruff|flake8|clippy|rustfmt|rubocop|shellcheck|yamllint|markdownlint|spell|spellcheck|static[-_]?check|docs[-_]?lint)(?:$|[-_/\s])/i;
const FAST_CHECK_CMD_RE = /\b(?:eslint|oxlint|biome\s+(?:check|lint)|prettier|ruff\s+(?:check|format)|flake8|mypy|pyright|tsc\b|typecheck|clippy|cargo\s+fmt|rustfmt|rubocop|shellcheck|stylelint|yamllint|markdownlint|golangci-lint|npm\s+run\s+(?:lint|typecheck|format|check)|pnpm\s+(?:run\s+)?(?:lint|typecheck|format|check)|yarn\s+(?:lint|typecheck|format|check)|bun\s+run\s+(?:lint|typecheck|format|check))\b/i;

const HEAVY_STEP_CMD_RE = /\b(?:playwright|cypress|e2e|docker\s+build|docker\s+push|pytest|jest|vitest|mocha|rspec|phpunit|go\s+test|cargo\s+test|cargo\s+build|bun\s+test|npm\s+test|pnpm\s+test|yarn\s+test|webpack|vite\s+build|next\s+build|turbo\s+run\s+build|deploy|publish|release)\b/i;
const HEAVY_UPSTREAM_NAME_RE = /(?:^|[-_/\s])(build|compile|bundle|package|test|tests|unit|integration|e2e|suite|free[-_]?suite|smoke|qa|verify|ci|check[-_]?all)(?:$|[-_/\s])/i;
const FAST_GATE_UPSTREAM_RE = /(?:^|[-_/\s])(plan|free[-_]?plan|scope|docs[-_]?scope|reuse|setup|prepare|changes|filter|detect|matrix|metadata|precheck|gate[-_]?plan|changed[-_]?files)(?:$|[-_/\s])/i;

function isPureFastLintOrTypecheckJob(job: WorkflowJob): boolean {
  const nameHit = FAST_CHECK_NAME_RE.test(job.id) || (job.name ? FAST_CHECK_NAME_RE.test(job.name) : false);
  let sawFastCmd = false;

  for (const step of job.steps) {
    const run = step.run ?? '';
    if (HEAVY_STEP_CMD_RE.test(run)) return false;
    if (FAST_CHECK_CMD_RE.test(run)) sawFastCmd = true;
    const stepName = step.name ?? '';
    if (FAST_CHECK_NAME_RE.test(stepName) && !HEAVY_STEP_CMD_RE.test(stepName)) {
      sawFastCmd = true;
    }
  }

  return nameHit && (sawFastCmd || job.steps.some((s) => Boolean(s.uses && /lint|format|typecheck|super-linter|reviewdog/i.test(s.uses))));
}

function isHeavyUpstreamJob(up: WorkflowJob): boolean {
  if (FAST_GATE_UPSTREAM_RE.test(up.id) || (up.name && FAST_GATE_UPSTREAM_RE.test(up.name))) {
    return false;
  }
  if (HEAVY_UPSTREAM_NAME_RE.test(up.id) || (up.name && HEAVY_UPSTREAM_NAME_RE.test(up.name))) {
    return true;
  }
  return up.steps.some((s) => Boolean(s.run && HEAVY_STEP_CMD_RE.test(s.run)));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
}

function collectStringLeaves(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStringLeaves(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectStringLeaves(v, out);
}

/**
 * True when the job reads the upstream job's outputs or result anywhere in its definition
 * (if, env, runs-on, strategy, container, services, environment, outputs, concurrency, steps)
 * or downloads an artifact. Every string in the job counts except its needs list itself.
 */
function hasDataOrResultDependency(job: WorkflowJob, needId: string): boolean {
  const esc = escapeRegExp(needId);
  const needsRefRe = new RegExp(
    `\\bneeds\\.(?:${esc}\\.(?:outputs|result)\\b)|\\bneeds\\[\\s*['"]${esc}['"]\\s*\\]|\\btoJSON\\s*\\(\\s*needs\\b`,
    'i',
  );

  for (const step of job.steps) {
    const usesLower = (step.uses ?? '').trim().split('@')[0]!.toLowerCase();
    if (usesLower === 'actions/download-artifact' || usesLower.includes('download-artifact')) {
      return true;
    }
  }

  const texts: string[] = [];
  for (const [key, value] of Object.entries(job.raw)) {
    if (key !== 'needs') collectStringLeaves(value, texts);
  }
  return texts.some((t) => needsRefRe.test(t));
}

/**
 * CI-12 (static): PR-gating pure lint/format/typecheck job serialized behind a heavy build/test job
 * with no detected outputs, result, or artifact dependency.
 */
export function runCi12Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];
  let sawDagJobs = false;

  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      if (!isPrGatingJob(wf, job)) continue;
      if (job.needs.length === 0) continue;
      sawDagJobs = true;
      if (!isPureFastLintOrTypecheckJob(job)) continue;

      for (const needId of job.needs) {
        if (!Object.hasOwn(wf.jobs, needId)) continue;
        const upstream = wf.jobs[needId];
        if (!upstream) continue;
        if (!isHeavyUpstreamJob(upstream)) continue;
        if (hasDataOrResultDependency(job, needId)) continue;

        findings.push({
          id: 'CI-12',
          fingerprint: `CI-12:${wf.file}:jobs.${job.id}:needs.${needId}`,
          severity: 'medium',
          status: 'open',
          category: 'serialized-dag',
          title: `Fast check job "${job.id}" waits on heavy job "${needId}" without outputs or artifacts`,
          file: wf.file,
          key_path: `jobs.${job.id}.needs`,
          line: job.needsLine ?? job.line,
          evidence: `PR-gating lint/format/typecheck job "${job.id}" declares needs: [${job.needs.join(', ')}] on "${needId}" without referencing needs.${needId}.outputs, needs.${needId}.result, toJSON(needs), or download-artifact.`,
          recommendation: `Inspection lead: consider removing "${needId}" from jobs.${job.id}.needs so "${job.id}" runs in parallel on PRs. Note: GitHub Actions defaults jobs with needs to if: success(), so verify you do not rely on "${needId}" failing/skipping to suppress "${job.id}".`,
        });
      }
    }
  }

  return {
    summary: {
      id: 'CI-12',
      status: !sawDagJobs ? 'not_applicable' : findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: !sawDagJobs ? 'No PR-gating jobs with needs: edges found.' : undefined,
    },
    findings,
  };
}
