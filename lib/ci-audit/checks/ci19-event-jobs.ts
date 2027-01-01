import type { Lead } from '../types';
import type { ParsedWorkflow, WorkflowJob, WorkflowStep } from '../yaml';
import { actionName, makeLead, median, observedFor, seconds, stepLabel, type LeadCheck } from './lead-support';

/** Events that arrive for reasons most workflows do not care about, and the fields that tell them apart. */
const CHATTY_EVENTS: Record<string, RegExp> = {
  issue_comment: /github\.event\.(?:comment|issue)\b|context\.payload\.(?:comment|issue)\b/i,
  pull_request_review: /github\.event\.review\b|context\.payload\.review\b/i,
  pull_request_review_comment: /github\.event\.comment\b|context\.payload\.comment\b/i,
  discussion_comment: /github\.event\.comment\b|context\.payload\.comment\b/i,
  workflow_run: /github\.event\.workflow_run\.(?:conclusion|event|name|head_branch|head_repository|pull_requests)\b|context\.payload\.workflow_run\b/i,
};
const LABEL_FIELD_RE = /github\.event\.label\b|github\.event\.pull_request\.labels\b|context\.payload\.label\b/i;
const COMMAND_ACTION_RE = /slash-command|comment-trigger|\/command$|pr-comment|comment-command/i;

const WORTH_RUNS = 20;
const WORTH_MINUTES = 20;

function fieldPatterns(wf: ParsedWorkflow): RegExp[] {
  const out = Object.entries(CHATTY_EVENTS).filter(([e]) => e in wf.triggers).map(([, re]) => re);
  for (const event of ['pull_request', 'pull_request_target', 'issues']) {
    const types = (wf.triggers[event] as Record<string, unknown> | null | undefined)?.types;
    if (Array.isArray(types) && types.length > 0 && types.every((t) => t === 'labeled' || t === 'unlabeled')) out.push(LABEL_FIELD_RE);
  }
  return out;
}

/** The step that looks at the event to decide whether the job has anything to do. */
function decidingStep(job: WorkflowJob, patterns: RegExp[]): WorkflowStep | null {
  for (const step of job.steps) {
    if (COMMAND_ACTION_RE.test(actionName(step.uses))) return step;
    if (step.if && patterns.some((re) => re.test(step.if!))) return step;
    const later = job.steps.filter((s) => s.index > step.index);
    const gatesRest = step.id !== undefined && later.length > 0
      && later.filter((s) => s.if?.includes(`steps.${step.id}.outputs`)).length >= Math.ceil(later.length / 2);
    const body = [step.run ?? '', JSON.stringify(step.env ?? {}), String(step.with?.script ?? '')].join('\n');
    if (patterns.some((re) => re.test(body)) && (gatesRest || /\bexit\s+(?:0|78)\b|^\s*return\b/m.test(body))) return step;
  }
  return null;
}

/** CI-19: a comment, review, label or workflow_run event starts a runner only to find out it has nothing to do. */
export const ci19EventJobs: LeadCheck = {
  id: 'CI-19',
  find(ctx) {
    const leads: Lead[] = [];
    for (const wf of ctx.workflows) {
      const patterns = fieldPatterns(wf);
      if (patterns.length === 0) continue;
      for (const job of Object.values(wf.jobs)) {
        if (job.if || job.uses || job.needs.length > 0) continue;
        const step = decidingStep(job, patterns);
        if (!step) continue;
        leads.push(makeLead({
          id: 'CI-19',
          key: `${wf.file}:jobs.${job.id}:late-event-filter`,
          category: 'event-filter',
          title: `Job "${job.id}" starts a runner for every event and only then decides whether it applies`,
          file: wf.file,
          line: job.line,
          where: [{ workflow: wf.file, job: job.id, step: stepLabel(step) }],
          evidence: `"${wf.file}" listens to ${wf.triggerNames.join(', ')}. The job has no \`if\`; step "${stepLabel(step)}" makes the decision after the runner has started.`,
          recommendation: 'Move the part of the decision that only needs the event itself into the job\'s `if`, for example `if: github.event.issue.pull_request && startsWith(github.event.comment.body, \'/deploy\')`. GitHub then skips the job without a runner. Checks that need the API, a secret or a file stay in the step, and the permission check stays wherever it is strictest: the `if` only filters, it does not authorize.',
        }));
      }
    }
    return leads;
  },
  measure(lead, evidence) {
    const jobs = observedFor(evidence, lead.where[0]!);
    if (jobs.length === 0) return null;
    const mid = median(jobs.map((j) => j.activeS));
    const inWindow = evidence.runs.filter((r) => r.workflow_path === lead.where[0]!.workflow).length;
    const billed = Math.ceil(Math.max(mid, 1) / 60) * inWindow;
    return {
      value: billed,
      unit: 'runner_min_in_window',
      samples: jobs.length,
      summary: `${inWindow} runs in this window at about ${seconds(mid)} each, which GitHub bills as ${billed} minutes. How many had nothing to do is for the job log to say.`,
      worth_trying: inWindow >= WORTH_RUNS && billed >= WORTH_MINUTES,
    };
  },
};
