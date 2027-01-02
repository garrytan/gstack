import type { ParsedWorkflow, WorkflowJob } from './yaml';

const RETRY_RE = /nick-(?:fields|invision)\/retry|--retries?[= ]\s*[1-9]|\bretryTimes\b|\bretries:\s*[1-9]|--reruns?[= ]\s*[1-9]|--flake-attempts|--rerun-fails/gi;
const TOLERATED_FAILURE_RE = /\|\|\s*(?:true|:|exit 0)\b|\bset \+e\b/g;
const ADDED_SKIP_RE = /\b(?:it|test|describe|suite|context)\.(?:skip|todo)\b|\bx(?:it|describe|test)\s*\(|@(?:pytest\.mark\.(?:skip|xfail)|unittest\.skip|Disabled|Ignore)\b|#\[ignore|\bt\.Skip(?:f|Now)?\(|\bskip:\s*true\b/;
const ADDED_RETRY_RE = /\bretryTimes\b|\bretries\s*[:=]\s*[1-9]|--retries?[= ]\s*[1-9]|--reruns?[= ]\s*[1-9]|@(?:flaky|Retry)\b/;

function tolerates(value: unknown): boolean {
  return value !== undefined && value !== false && value !== 'false';
}

function minutes(value: unknown): number | null {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) ? n : null;
}

function rawSteps(job: WorkflowJob): Array<Record<string, unknown>> {
  return Array.isArray(job.raw.steps) ? job.raw.steps.filter((s): s is Record<string, unknown> => s !== null && typeof s === 'object') : [];
}

function jobWeakened(before: WorkflowJob, after: WorkflowJob): string[] {
  const out: string[] = [];
  const loose = (j: WorkflowJob) => Number(tolerates(j.continueOnError)) + rawSteps(j).filter((s) => tolerates(s['continue-on-error'])).length;
  if (loose(after) > loose(before)) out.push(`job "${after.id}" gained continue-on-error`);
  // GitHub's own job limit is 360 minutes when none is set.
  if ((minutes(after.timeoutMinutes) ?? 360) > (minutes(before.timeoutMinutes) ?? 360)) out.push(`job "${after.id}" got a longer timeout`);
  const limits = new Map(rawSteps(before).map((s, i) => [String(s.name ?? s.id ?? s.uses ?? i), minutes(s['timeout-minutes'])]));
  for (const [i, s] of rawSteps(after).entries()) {
    const was = limits.get(String(s.name ?? s.id ?? s.uses ?? i));
    const is = minutes(s['timeout-minutes']);
    if (was !== undefined && was !== null && (is === null || is > was)) out.push(`a step of job "${after.id}" got a longer timeout`);
  }
  return out;
}

/** The lines of the file that belong to these jobs. */
function jobsText(wf: ParsedWorkflow, jobs: WorkflowJob[]): string {
  const starts = Object.values(wf.jobs).map((j) => j.line ?? 0).sort((x, y) => x - y);
  const lines = wf.rawText.split('\n');
  return jobs.map((j) => lines.slice((j.line ?? 1) - 1, (starts.find((s) => s > (j.line ?? 0)) ?? lines.length + 1) - 1).join('\n')).join('\n');
}

/**
 * What the after-side workflow file allows that the before-side file did not. Each of these can turn a run green or short without making it faster.
 * With `only`, it looks at those jobs alone, unless a side has none of them.
 */
export function findWeakenedChecks(before: ParsedWorkflow, after: ParsedWorkflow, only?: (job: WorkflowJob) => boolean): string[] {
  const count = (text: string, re: RegExp) => [...text.matchAll(re)].length;
  const named = only ? [before, after].map((wf) => Object.values(wf.jobs).filter(only)) : [];
  if (only && named.every((jobs) => jobs.length > 0)) {
    const part = (wf: ParsedWorkflow, jobs: WorkflowJob[]) => ({ ...wf, rawText: jobsText(wf, jobs), jobs: Object.fromEntries(jobs.map((j) => [j.id, j])) });
    return findWeakenedChecks(part(before, named[0]!), part(after, named[1]!));
  }
  const out = Object.values(before.jobs).filter((j) => !after.jobs[j.id]).map((j) => `job "${j.id}" is gone from the workflow`);
  for (const job of Object.values(after.jobs)) if (before.jobs[job.id]) out.push(...jobWeakened(before.jobs[job.id]!, job));
  if (count(after.rawText, RETRY_RE) > count(before.rawText, RETRY_RE)) out.push('the workflow retries more than before');
  if (count(after.rawText, TOLERATED_FAILURE_RE) > count(before.rawText, TOLERATED_FAILURE_RE)) out.push('the workflow ignores more failed commands than before');
  return [...new Set(out)];
}

/** Added lines of a GitHub compare response that skip or retry tests. Null when GitHub did not return the whole change. */
export function findWeakenedTests(compare: unknown): string[] | null {
  const files = (compare as { files?: unknown } | null)?.files;
  if (!Array.isArray(files) || files.length >= 300) return null;
  const out: string[] = [];
  let complete = true;
  for (const f of files as Array<Record<string, unknown>>) {
    const name = String(f.filename ?? '');
    if (typeof f.patch !== 'string') {
      if (Number(f.changes ?? 0) > 0 && !/\.(?:json|snap|svg|md|lock)$/i.test(name)) complete = false;
      continue;
    }
    // A skip in a new file takes away no test that ran before.
    if (f.status === 'added' || /\.(?:md|mdx|txt|lock)$/i.test(name)) continue;
    const added = f.patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
    const removed = f.patch.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
    for (const [re, what] of [[ADDED_SKIP_RE, 'skips more tests'], [ADDED_RETRY_RE, 'retries more tests']] as const) {
      if (added.filter((l) => re.test(l)).length > removed.filter((l) => re.test(l)).length) out.push(`${name} ${what}`);
    }
  }
  return out.length > 0 || complete ? out : null;
}
