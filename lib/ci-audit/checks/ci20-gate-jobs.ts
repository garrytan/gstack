import type { Lead } from '../types';
import type { ParsedWorkflow, WorkflowJob, WorkflowStep } from '../yaml';
import { actionName, makeLead, median, observedFor, pullRequestJobs, seconds, shellText, stepLabel, stepNameMatches, type LeadCheck } from './lead-support';

const READS_RESULTS_RE = /\bneeds\.[\w*-]+\.result\b|toJSON\(\s*needs\s*\)/i;
const PREPARES_RE = /^(?:actions\/checkout|actions\/setup-|oven-sh\/setup-bun|astral-sh\/setup-uv|pnpm\/action-setup|ruby\/setup-ruby|denoland\/setup-deno|dtolnay\/rust-toolchain)/;
const INSTALL_RE = /\b(?:npm\s+(?:ci|install)|pnpm\s+(?:i|install)|yarn\s+install|bun\s+install|pip3?\s+install|uv\s+sync|bundle\s+install)\b/;
/** The step runs something from the checkout, so the checkout has to come first. */
const USES_REPO_RE = /(?:^|[\s"'(=])(?:\.{1,2}\/|(?:\.github|bin|lib|scripts|tools|ci)\/)|\b(?:bun|npm|pnpm|yarn)\s+(?:run|exec|x)\b|\b(?:node|bun|python3?|bash|sh|ruby|deno\s+run)\s+(?!-)[\w./-]+\.\w+/;

const WORTH_SETUP_SECONDS = 10;
const WORTH_CANCELLED_JOBS = 5;
const WORTH_CANCELLED_MINUTES = 10;

function prepares(step: WorkflowStep): boolean {
  return PREPARES_RE.test(actionName(step.uses)) || INSTALL_RE.test(shellText(step.run));
}

function readsResults(step: WorkflowStep): boolean {
  return READS_RESULTS_RE.test([step.if ?? '', step.run ?? '', JSON.stringify(step.env ?? {}), JSON.stringify(step.with ?? {})].join('\n'));
}

function cancelsOldRuns(wf: ParsedWorkflow): boolean {
  const value = wf.concurrency?.cancelInProgress;
  return Boolean(wf.concurrency?.group) && value !== undefined && value !== false && value !== 'false';
}

const SAFETY = 'First look at whether branch rules require this job: GitHub counts a skipped required job as passed, so the job must still run and fail when one it waits for failed, was cancelled or was skipped.';

function lateReadLead(wf: ParsedWorkflow, job: WorkflowJob): Lead | null {
  const reader = job.steps.find(readsResults);
  if (!reader || reader.uses || USES_REPO_RE.test(shellText(reader.run))) return null;
  const before = job.steps.filter((s) => s.index < reader.index && prepares(s));
  if (before.length === 0) return null;
  const after = job.steps.some((s) => s.index > reader.index);
  return makeLead({
    id: 'CI-20',
    key: `${wf.file}:jobs.${job.id}:setup-before-results`,
    category: 'gate-job',
    title: `Job "${job.id}" checks out and sets up before it reads the results it waits for`,
    file: wf.file,
    line: before[0]!.line ?? job.line,
    where: before.map((s) => ({ workflow: wf.file, job: job.id, step: stepLabel(s) })),
    evidence: `${before.map((s) => `"${stepLabel(s)}"`).join(', ')} run before "${stepLabel(reader)}", which reads only the results of ${job.needs.join(', ')} and uses nothing from the checkout.`,
    recommendation: `${after ? 'Read the results in the first step, and check out and set up only after it passed.' : 'Drop the checkout and the setup: reading results needs neither.'} ${SAFETY}`,
  });
}

function afterCancelLead(wf: ParsedWorkflow, job: WorkflowJob): Lead | null {
  if (!job.if || !/\balways\(\)/.test(job.if) || /cancelled\(\)/.test(job.if) || !cancelsOldRuns(wf)) return null;
  const costly = job.steps.filter((s) => prepares(s) && !s.if);
  if (costly.length === 0) return null;
  return makeLead({
    id: 'CI-20',
    key: `${wf.file}:jobs.${job.id}:runs-after-cancel`,
    category: 'gate-job',
    title: `Job "${job.id}" still starts after a newer push cancelled its run`,
    file: wf.file,
    line: job.line,
    where: [{ workflow: wf.file, job: job.id }],
    evidence: `The workflow cancels replaced runs, but \`if: ${job.if.replace(/\s+/g, ' ').slice(0, 120)}\` makes this job run anyway, including ${costly.map((s) => `"${stepLabel(s)}"`).join(', ')}.`,
    recommendation: `If nobody reads its output for a replaced commit, use \`!cancelled()\` in place of \`always()\`. ${SAFETY} Cancel one run on a test branch and see what the pull request then shows before you change a required job; if it turns green, keep \`always()\` and make the first step exit instead.`,
  });
}

/** CI-20: gate jobs that prepare a machine before reading results, or start again after a cancel. */
export const ci20GateJobs: LeadCheck = {
  id: 'CI-20',
  find(ctx) {
    return pullRequestJobs(ctx).filter(({ job }) => job.needs.length > 0).flatMap(({ wf, job }) =>
      [lateReadLead(wf, job), afterCancelLead(wf, job)].filter((l): l is Lead => l !== null));
  },
  measure(lead, evidence) {
    const jobs = observedFor(evidence, lead.where[0]!);
    if (lead.fingerprint.endsWith(':setup-before-results')) {
      const spent = jobs.filter((j) => j.conclusion === 'success').map((j) => j.steps
        .filter((s) => lead.where.some((w) => stepNameMatches(s.name, w.step!)))
        .reduce((n, s) => n + s.seconds, 0));
      if (spent.length === 0) return null;
      const mid = median(spent);
      return { value: mid, unit: 's_per_run', samples: spent.length, summary: `These steps take ${seconds(mid)} at the median of ${spent.length} runs.`, worth_trying: mid >= WORTH_SETUP_SECONDS };
    }
    const late = jobs.filter((j) => j.runConclusion === 'cancelled' && j.conclusion !== 'cancelled' && j.activeS > 0);
    if (jobs.length === 0) return null;
    const minutes = late.reduce((n, j) => n + j.activeS / 60, 0);
    return {
      value: Number(minutes.toFixed(1)),
      unit: 'runner_min_in_window',
      samples: jobs.length,
      summary: `It ran to its end in ${late.length} cancelled runs of the sample, ${minutes.toFixed(1)} runner minutes in all.`,
      worth_trying: late.length >= WORTH_CANCELLED_JOBS && minutes >= WORTH_CANCELLED_MINUTES,
    };
  },
};
