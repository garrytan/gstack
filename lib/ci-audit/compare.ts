import {
  FetchGitHubTransport,
  normalizeJob,
  normalizeRun,
  runWithConcurrency,
  type HistoryJob,
  type HistoryRun,
  type HistoryTransport,
} from '../github-actions-history';
import { assertEnvelopeArrayField, parseEpochMs } from '../github-actions-normalize';
import { compareTimings, medianOf, type TimingComparison } from './compare-rule';
import { findWeakenedChecks, findWeakenedTests } from './compare-workflow';
import { inferLocalOriginRepo } from './github';
import { redactStderrText } from './report';
import { readTestCounts } from './test-counts';
import { CiAuditError } from './types';
import { parseWorkflowYaml } from './yaml';

const MAX_ATTEMPTS_PER_SIDE = 100;
const DEFAULT_DEADLINE_SECONDS = 300;
const JOBS_PER_PAGE = 100;

export interface CompareOptions {
  repoRoot: string;
  repo?: string;
  before: string;
  after: string;
  job?: string;
  noTests?: boolean;
  deadlineSeconds?: number;
  transport?: HistoryTransport;
  nowMs?: () => number;
}

interface RunSample {
  ref: string;
  commit: string;
  conclusion: string | null;
  time_s: number;
  queue_s: number;
  longest_job: string;
  longest_job_s: number;
  runner_min: number;
  tests: { ran: number; failed: number; skipped: number | null } | null;
}

export interface CompareSide {
  runs: RunSample[];
  left_out: Array<{ ref: string; reason: string }>;
  commits: string[];
  green: number;
  failed: number;
  median_s: number | null;
  slowest_s: number | null;
  median_queue_s: number | null;
  median_runner_min: number | null;
  /** Median per run. Null when the logs did not say. */
  /** `skipped` is null when the logs give only a total, which `ran` then is. */
  tests: { ran: number; skipped: number | null; runners: string[] } | null;
  runner_labels: string[];
}

export interface CompareReport {
  schema_version: 1;
  mode: 'compare';
  repo: string;
  workflow: string;
  job: string | null;
  verdict: 'faster' | 'no_benefit' | 'cant_tell';
  summary: string;
  /** Why runs that look faster do not count as faster. */
  blockers: string[];
  notes: string[];
  timing: TimingComparison | null;
  before: CompareSide;
  after: CompareSide;
  /** Jobs whose median changed most. Only for a whole workflow. */
  jobs: Array<{ name: string; before_s: number | null; after_s: number | null }>;
}

interface Attempt {
  ref: string;
  run: HistoryRun;
  jobs: HistoryJob[];
}

interface Side {
  side: CompareSide;
  /** Runner labels by job, without part numbers and matrix values. */
  labels: Map<string, Set<string>>;
  jobTimes: Map<string, number[]>;
  runners: Set<string>;
  moreAttempts: string[];
}

function usage(message: string, flag: string): CiAuditError {
  return new CiAuditError('CI_AUDIT_USAGE', 2, message, flag, { side_effect: 'none' });
}

/** `123,456:2,789:1-5` names runs, one attempt of a run, and a range of attempts. */
export function parseRunList(raw: string, flag: string): Array<{ id: number; attempt: number; explicit: boolean }> {
  const out = new Map<string, { id: number; attempt: number; explicit: boolean }>();
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d{1,15})(?::(\d{1,3})(?:-(\d{1,3}))?)?$/.exec(part);
    if (!m) throw usage(`${flag} expects run ids separated by commas, such as 123,456:2,789:1-5.`, flag);
    const from = Number(m[2] ?? 1);
    const to = Number(m[3] ?? from);
    if (from < 1 || to < from) throw usage(`${flag} has an attempt range that runs backwards or starts below 1.`, flag);
    for (let attempt = from; attempt <= to; attempt++) out.set(`${m[1]}:${attempt}`, { id: Number(m[1]), attempt, explicit: m[2] !== undefined });
  }
  if (out.size === 0) throw usage(`${flag} needs at least one run id.`, flag);
  if (out.size > MAX_ATTEMPTS_PER_SIDE) throw usage(`${flag} takes at most ${MAX_ATTEMPTS_PER_SIDE} runs.`, flag);
  return [...out.values()];
}

/** Seconds in which at least one job was working, so waiting for a free runner does not count. */
export function workingSeconds(jobs: HistoryJob[]): number {
  const spans = jobs.map((j) => [parseEpochMs(j.started_at), parseEpochMs(j.completed_at)] as const)
    .filter((s): s is readonly [number, number] => s[0] !== null && s[1] !== null && s[1] > s[0])
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = Number.NEGATIVE_INFINITY;
  for (const [from, to] of spans) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total / 1000;
}

function jobSeconds(j: HistoryJob): number {
  const from = parseEpochMs(j.started_at);
  const to = parseEpochMs(j.completed_at);
  return from === null || to === null ? 0 : Math.max(0, (to - from) / 1000);
}

function jobQueueSeconds(j: HistoryJob): number | null {
  const from = parseEpochMs(j.created_at);
  const to = parseEpochMs(j.started_at);
  return from === null || to === null ? null : Math.max(0, (to - from) / 1000);
}

/** The end of a job name that only says which part of the same work it does: "e2e 3", "e2e 1/4". */
const PART_NUMBER = / \d+(?:\/\d+)?$/;

/** A job's name without its part number or matrix values. */
function jobFamily(name: string): string {
  return name.replace(PART_NUMBER, '').replace(/ \([^()]*\)$/, '');
}

/** A job's own name, or all its matrix entries and numbered parts. */
function isNamedJob(name: string, wanted: string): boolean {
  const w = wanted.trim().toLowerCase();
  const full = name.trim().toLowerCase();
  return [full, full.replace(PART_NUMBER, '')].some((n) => n === w || n.startsWith(`${w} (`) || n.endsWith(` / ${w}`) || n.includes(` / ${w} (`));
}

async function readJobs(transport: HistoryTransport, repo: string, runId: number, attempt: number): Promise<HistoryJob[]> {
  const jobs: HistoryJob[] = [];
  for (let page = 1; ; page++) {
    const route = `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${JOBS_PER_PAGE}&page=${page}`;
    const batch = assertEnvelopeArrayField((await transport.getJson(route)).data, 'jobs', route);
    for (const j of batch) jobs.push(normalizeJob(j, runId, attempt, ''));
    if (batch.length < JOBS_PER_PAGE) return jobs;
  }
}

async function loadAttempts(
  transport: HistoryTransport,
  repo: string,
  refs: ReturnType<typeof parseRunList>,
): Promise<{ attempts: Attempt[]; leftOut: CompareSide['left_out']; moreAttempts: string[] }> {
  const leftOut: CompareSide['left_out'] = [];
  const moreAttempts: string[] = [];
  const loaded = await runWithConcurrency(refs, 6, async (ref): Promise<Attempt | null> => {
    const label = ref.attempt === 1 && !ref.explicit ? String(ref.id) : `${ref.id}:${ref.attempt}`;
    const latest = normalizeRun((await transport.getJson(`repos/${repo}/actions/runs/${ref.id}`)).data, '');
    if (ref.attempt > latest.run_attempt) { leftOut.push({ ref: label, reason: `the run has only ${latest.run_attempt} attempt(s)` }); return null; }
    if (!ref.explicit && latest.run_attempt > 1) moreAttempts.push(`${ref.id} has ${latest.run_attempt}`);
    const run = ref.attempt === latest.run_attempt
      ? latest
      : normalizeRun((await transport.getJson(`repos/${repo}/actions/runs/${ref.id}/attempts/${ref.attempt}`)).data, '');
    if (run.status !== 'completed') { leftOut.push({ ref: label, reason: 'not finished yet' }); return null; }
    const jobs = await readJobs(transport, repo, ref.id, ref.attempt);
    const startedMs = parseEpochMs(run.run_started_at);
    if (ref.attempt > 1 && startedMs !== null && jobs.some((j) => j.conclusion !== 'skipped' && (parseEpochMs(j.started_at) ?? startedMs) < startedMs - 1000)) {
      leftOut.push({ ref: label, reason: 'this attempt re-ran only some jobs' });
      return null;
    }
    return { ref: label, run, jobs };
  });
  return { attempts: loaded.filter((a): a is Attempt => a !== null), leftOut, moreAttempts };
}

async function countTests(transport: HistoryTransport, repo: string, jobs: HistoryJob[], runners: Set<string>): Promise<RunSample['tests']> {
  if (!transport.getText) return null;
  const sum = { ran: 0, failed: 0, skipped: 0 };
  let skipsKnown = true;
  let found = false;
  let missing = false;
  await runWithConcurrency(jobs.filter((j) => jobSeconds(j) > 0), 4, async (j) => {
    const log = await transport.getText!(`repos/${repo}/actions/jobs/${j.id}/logs`);
    if (log === null) { missing = true; return; }
    const counts = readTestCounts(log);
    if (!counts) return;
    found = true;
    sum.ran += counts.ran;
    sum.failed += counts.failed;
    sum.skipped += counts.skipped ?? 0;
    if (counts.skipped === null) skipsKnown = false;
    for (const r of counts.runners) runners.add(r);
  });
  if (!found || missing) return null;
  return skipsKnown ? sum : { ran: sum.ran + sum.skipped, failed: sum.failed, skipped: null };
}

async function measureSide(
  transport: HistoryTransport,
  repo: string,
  attempts: Attempt[],
  leftOut: CompareSide['left_out'],
  moreAttempts: string[],
  opts: CompareOptions,
): Promise<Side> {
  const labels: Side['labels'] = new Map();
  const jobTimes = new Map<string, number[]>();
  const runners = new Set<string>();
  const runs: RunSample[] = [];
  for (const a of attempts) {
    const ran = a.jobs.filter((j) => j.conclusion !== 'skipped' && jobSeconds(j) > 0 && (!opts.job || isNamedJob(j.name, opts.job)));
    const conclusion = !opts.job
      ? a.run.conclusion
      : ran.length === 0 ? null : ran.every((j) => j.conclusion === 'success') ? 'success' : (ran.find((j) => j.conclusion !== 'success')!.conclusion);
    if (ran.length === 0) { leftOut.push({ ref: a.ref, reason: opts.job ? `job "${opts.job}" did not run` : 'no job ran' }); continue; }
    if (conclusion !== 'success' && conclusion !== 'failure' && conclusion !== 'timed_out') { leftOut.push({ ref: a.ref, reason: `ended as ${conclusion ?? 'unknown'}` }); continue; }
    const queues = ran.map(jobQueueSeconds).filter((q): q is number => q !== null);
    const longest = ran.reduce((x, j) => (jobSeconds(j) > jobSeconds(x) ? j : x));
    for (const j of ran) labels.set(jobFamily(j.name), new Set([...(labels.get(jobFamily(j.name)) ?? []), ...j.labels]));
    if (conclusion === 'success') for (const j of ran) jobTimes.set(j.name, [...(jobTimes.get(j.name) ?? []), jobSeconds(j)]);
    runs.push({
      ref: a.ref,
      commit: a.run.head_sha,
      conclusion,
      time_s: opts.job ? Math.max(...ran.map(jobSeconds)) : workingSeconds(ran),
      queue_s: queues.length > 0 ? Math.max(...queues) : 0,
      longest_job: longest.name,
      longest_job_s: jobSeconds(longest),
      runner_min: ran.reduce((n, j) => n + jobSeconds(j), 0) / 60,
      tests: opts.noTests || conclusion !== 'success' ? null : await countTests(transport, repo, ran, runners),
    });
  }
  const green = runs.filter((r) => r.conclusion === 'success');
  const mid = (pick: (r: RunSample) => number) => (green.length > 0 ? medianOf(green.map(pick)) : null);
  const counted = green.length > 0 && green.every((r) => r.tests !== null);
  const skipsKnown = counted && green.every((r) => r.tests!.skipped !== null);
  const total = (t: NonNullable<RunSample['tests']>) => t.ran + (skipsKnown ? 0 : t.skipped ?? 0);
  return {
    labels, jobTimes, runners, moreAttempts,
    side: {
      runs,
      left_out: leftOut,
      commits: [...new Set([...attempts].sort((x, y) => x.run.created_at.localeCompare(y.run.created_at)).filter((a) => runs.some((r) => r.ref === a.ref)).map((a) => a.run.head_sha))],
      green: green.length,
      failed: runs.length - green.length,
      median_s: mid((r) => r.time_s),
      slowest_s: green.length > 0 ? Math.max(...green.map((r) => r.time_s)) : null,
      median_queue_s: mid((r) => r.queue_s),
      median_runner_min: mid((r) => r.runner_min),
      tests: counted ? { ran: Math.round(medianOf(green.map((r) => total(r.tests!)))), skipped: skipsKnown ? Math.round(medianOf(green.map((r) => r.tests!.skipped!))) : null, runners: [...runners].sort() } : null,
      runner_labels: [...new Set([...labels.values()].flatMap((l) => [...l]))].sort(),
    },
  };
}

async function readWorkflow(transport: HistoryTransport, repo: string, file: string, sha: string) {
  try {
    const res = await transport.getJson(`repos/${repo}/contents/${file.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`);
    const body = (res.data as { content?: unknown } | null)?.content;
    return typeof body === 'string' ? parseWorkflowYaml(file, Buffer.from(body, 'base64').toString('utf8')) : null;
  } catch {
    return null;
  }
}

async function readCodeChange(transport: HistoryTransport, repo: string, file: string, before: CompareSide, after: CompareSide, job?: string): Promise<{ blockers: string[]; notes: string[]; skipsChecked: boolean }> {
  const b = before.commits.at(-1);
  const a = after.commits.at(-1);
  if (!b || !a) return { blockers: [], notes: [], skipsChecked: false };
  const notes: string[] = [];
  const mixed = [before, after].filter((s) => s.commits.length > 1).length;
  if (mixed > 0) notes.push('One side mixes several commits, so other changes may be part of the difference.');
  if (b === a) return { blockers: [], notes: [...notes, 'Both sides ran the same commit, so the difference comes from an input, a variable or chance.'], skipsChecked: true };
  const [wfBefore, wfAfter, change] = await Promise.all([
    readWorkflow(transport, repo, file, b),
    readWorkflow(transport, repo, file, a),
    transport.getJson(`repos/${repo}/compare/${b}...${a}`).then((r) => r.data, () => null),
  ]);
  const tests = findWeakenedTests(change);
  if (!wfBefore || !wfAfter) notes.push('The workflow file could not be read at both commits, so new retries, continue-on-error and longer timeouts were not checked.');
  if (tests === null) notes.push('The change between the commits is too large to read through the API, so new skips and retries in test files were not checked.');
  notes.push('The sides ran different commits: anything else in that change counts as part of the difference.');
  return { blockers: [...(wfBefore && wfAfter ? findWeakenedChecks(wfBefore, wfAfter, job ? (j) => isNamedJob(j.id, job) || isNamedJob(j.name ?? '', job) : undefined) : []), ...(tests ?? [])], notes, skipsChecked: tests !== null };
}

function fewerChecks(before: CompareSide, after: CompareSide, noTests: boolean, skipsChecked: boolean): string[] {
  const out: string[] = [];
  const share = (s: CompareSide) => (s.runs.length > 0 ? s.failed / s.runs.length : 0);
  if (after.failed > 0 && share(after) > share(before)) out.push(`${after.failed} of ${after.runs.length} after-runs failed, ${before.failed} of ${before.runs.length} before`);
  if (noTests) return out;
  if (!before.tests || !after.tests) out.push('the number of tests could not be read from the logs on both sides (pass --no-tests if this runs no tests)');
  else {
    const [b, a] = [before.tests, after.tests];
    if (b.skipped === null || a.skipped === null) {
      const [was, is] = [b, a].map((t) => t.ran + (t.skipped ?? 0)) as [number, number];
      if (is < was) out.push(`fewer tests in all: ${is} instead of ${was}`);
      if (!skipsChecked) out.push('the logs do not say how many tests were skipped, and the change could not be checked for new skips');
      return out;
    }
    if (a.ran < b.ran) out.push(`fewer tests ran: ${a.ran} instead of ${b.ran}`);
    if (a.skipped > b.skipped) out.push(`more tests were skipped: ${a.skipped} instead of ${b.skipped}`);
  }
  return out;
}

/** A job split into other matrix entries is not gone: the test counts say whether anything was lost. */
function missingJobs(before: Side, after: Side, noTests: boolean): string[] {
  const families = new Set([...after.jobTimes.keys()].map(jobFamily));
  return [...before.jobTimes]
    .filter(([name, times]) => times.length === before.side.green && !after.jobTimes.has(name) && (noTests || !families.has(jobFamily(name))))
    .map(([name]) => `job "${name}" ran before but not after`);
}

/** Jobs on both sides that ran on other runners. Without a shared job, the sides are compared as a whole. */
function otherRunners(before: Side, after: Side): string[] {
  const text = (labels: Iterable<string>) => [...labels].sort().join(', ') || 'unknown';
  const shared = [...before.labels.keys()].filter((job) => after.labels.has(job));
  const pairs = shared.length > 0
    ? shared.map((job) => [`job "${job}" ran on other runners`, text(before.labels.get(job)!), text(after.labels.get(job)!)] as const)
    : [['the runners differ', text(before.side.runner_labels), text(after.side.runner_labels)] as const];
  return pairs.filter(([, b, a]) => b !== a).map(([what, b, a]) => `${what}: ${b} before, ${a} after`);
}

/** Which jobs set the workflow's time: a change to any other job cannot show up in it. */
function longestJobs(runs: RunSample[]): string {
  const green = runs.filter((r) => r.conclusion === 'success');
  const byJob = new Map<string, number[]>();
  for (const r of green) byJob.set(r.longest_job, [...(byJob.get(r.longest_job) ?? []), r.longest_job_s]);
  const list = [...byJob].sort((x, y) => y[1].length - x[1].length || Math.max(...y[1]) - Math.max(...x[1])).slice(0, 3)
    .map(([name, times]) => `"${name}" in ${times.length} (${secondsText(Math.min(...times))} to ${secondsText(Math.max(...times))})`);
  return `The longest job sets most of this time. Of ${green.length} green runs it was ${list.join(', ')}.`;
}

export function secondsText(s: number): string {
  const r = Math.round(s);
  return Math.abs(r) >= 120 ? `${Math.trunc(r / 60)}m${String(Math.abs(r % 60)).padStart(2, '0')}s` : `${r}s`;
}

function summarize(timing: TimingComparison | null, verdict: CompareReport['verdict'], blockers: string[], before: CompareSide, after: CompareSide, oneJob: boolean): string {
  if (!timing || timing.gain_low_s === null || timing.gain_high_s === null) {
    return `Can't tell: there are ${before.green} green runs before and ${after.green} after, and it takes at least 5 on each side.`;
  }
  const medians = `${secondsText(timing.before_median_s)} before, ${secondsText(timing.after_median_s)} after`;
  const range = `the real gain is between ${secondsText(timing.gain_low_s)} and ${secondsText(timing.gain_high_s)}`;
  const pct = timing.before_median_s > 0 ? Math.round((timing.gain_s / timing.before_median_s) * 100) : 0;
  if (verdict === 'faster') return `Faster: ${medians} (${secondsText(timing.gain_s)} or ${pct}% less at the median; ${range}).`;
  if (timing.verdict === 'faster') return `Can't tell: ${medians}, but that does not count as faster because ${blockers.join('; ')}.`;
  if (verdict === 'no_benefit') {
    return timing.gain_high_s < 0
      ? `No benefit: it got slower (${medians}).`
      : `No benefit: ${medians}, and the runs rule out a gain of ${secondsText(timing.smallest_gain_s)} or more.`;
  }
  const next = timing.runs_needed
    ? `About ${timing.runs_needed} runs per side should settle it.`
    : `The runs differ so much that more of them would not settle it soon: find the cause of the spread, ${oneJob ? '' : 'compare one job with --job, '}or drop the change.`;
  return `Can't tell: ${medians}, and ${range}. ${next}`;
}

/** Compare runs before and after a change and say whether it made CI faster. */
export async function runCompare(opts: CompareOptions): Promise<CompareReport> {
  const repo = (opts.repo ?? inferLocalOriginRepo(opts.repoRoot) ?? '').trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(repo)) throw usage('Pass --repo owner/name: no GitHub repository could be read from git remote origin.', '--repo');
  const beforeRefs = parseRunList(opts.before, '--before');
  const afterRefs = parseRunList(opts.after, '--after');
  const shared = beforeRefs.find((b) => afterRefs.some((a) => a.id === b.id && a.attempt === b.attempt));
  if (shared) throw usage(`Run ${shared.id} (attempt ${shared.attempt}) is on both sides.`, '--after');

  const nowMs = opts.nowMs ?? (() => Date.now());
  const deadlineMs = nowMs() + (opts.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS) * 1000;
  const transport = opts.transport ?? new FetchGitHubTransport({ deadlineMs, nowMs });
  const loadedBefore = await loadAttempts(transport, repo, beforeRefs);
  const loadedAfter = await loadAttempts(transport, repo, afterRefs);
  const workflows = [...new Set([...loadedBefore.attempts, ...loadedAfter.attempts].map((a) => a.run.workflow_path.split('@')[0]!))];
  if (workflows.length > 1) throw usage(`The runs belong to different workflows (${workflows.join(', ')}). Compare runs of one workflow.`, '--after');

  const b = await measureSide(transport, repo, loadedBefore.attempts, loadedBefore.leftOut, loadedBefore.moreAttempts, opts);
  const a = await measureSide(transport, repo, loadedAfter.attempts, loadedAfter.leftOut, loadedAfter.moreAttempts, opts);
  const times = (s: CompareSide) => s.runs.filter((r) => r.conclusion === 'success').map((r) => r.time_s);
  const timing = b.side.green > 0 && a.side.green > 0 ? compareTimings(times(b.side), times(a.side)) : null;

  const change = await readCodeChange(transport, repo, workflows[0] ?? '', b.side, a.side, opts.job);
  const blockers = [...fewerChecks(b.side, a.side, opts.noTests === true, change.skipsChecked), ...(a.side.green > 0 ? missingJobs(b, a, opts.noTests === true) : []), ...change.blockers];
  blockers.push(...otherRunners(b, a));
  const verdict: CompareReport['verdict'] = !timing ? 'cant_tell' : timing.verdict === 'faster' && blockers.length > 0 ? 'cant_tell' : timing.verdict;

  const notes = [...change.notes];
  const more = [...b.moreAttempts, ...a.moreAttempts];
  if (more.length > 0) notes.push(`Only first attempts were used. More exist (${more.join(', ')} attempts); name them as id:2 or id:1-5.`);
  if (opts.noTests) notes.push('Tests were not counted (--no-tests).');
  if (b.side.slowest_s !== null && a.side.slowest_s !== null && timing && a.side.slowest_s > b.side.slowest_s + timing.smallest_gain_s) {
    notes.push(`The slowest run got slower: ${secondsText(b.side.slowest_s)} before, ${secondsText(a.side.slowest_s)} after.`);
  }
  if (b.side.median_runner_min !== null && a.side.median_runner_min !== null && a.side.median_runner_min > b.side.median_runner_min * 1.05) {
    notes.push(`It uses more runner time: ${b.side.median_runner_min.toFixed(1)} minutes per run before, ${a.side.median_runner_min.toFixed(1)} after.`);
  }
  if (timing && timing.verdict !== 'faster' && new Set([...b.jobTimes.keys(), ...a.jobTimes.keys()]).size > 1) {
    notes.push(`${longestJobs([...b.side.runs, ...a.side.runs])}${opts.job ? '' : ' A change to a shorter job does not show here: compare that job with --job.'}`);
  }
  const jobs = opts.job ? [] : [...new Set([...b.jobTimes.keys(), ...a.jobTimes.keys()])].map((name) => ({
    name,
    before_s: b.jobTimes.has(name) ? medianOf(b.jobTimes.get(name)!) : null,
    after_s: a.jobTimes.has(name) ? medianOf(a.jobTimes.get(name)!) : null,
  })).sort((x, y) => Math.abs((y.before_s ?? 0) - (y.after_s ?? 0)) - Math.abs((x.before_s ?? 0) - (x.after_s ?? 0))).slice(0, 10);

  return {
    schema_version: 1, mode: 'compare', repo, workflow: workflows[0] ?? '', job: opts.job ?? null,
    verdict, summary: summarize(timing, verdict, blockers, b.side, a.side, opts.job !== undefined), blockers, notes, timing, before: b.side, after: a.side, jobs,
  };
}

export function renderCompareReport(r: CompareReport, opts: { publicSafe?: boolean; repoRoot?: string } = {}): string {
  const time = (v: number | null) => (v === null ? '-' : secondsText(v));
  const tests = (s: CompareSide) => (s.tests ? (s.tests.skipped === null ? `${s.tests.ran} in all, skipped not in the logs` : `${s.tests.ran} / ${s.tests.skipped}`) : 'not measured');
  const row = (name: string, pick: (s: CompareSide) => string) => `| ${name} | ${pick(r.before)} | ${pick(r.after)} |`;
  const lines = [
    '# CI Comparison', '',
    `**${r.summary}**`, '',
    `Repository: ${r.repo} | Workflow: ${r.workflow}${r.job ? ` | Job: ${r.job}` : ''}`, '',
    '| | Before | After |', '|---|---|---|',
    row('Green runs', (s) => String(s.green)),
    row('Failed runs', (s) => String(s.failed)),
    row('Median time', (s) => time(s.median_s)),
    row('Slowest run', (s) => time(s.slowest_s)),
    row('Median wait for a runner', (s) => time(s.median_queue_s)),
    row('Runner minutes per run', (s) => s.median_runner_min?.toFixed(1) ?? '-'),
    row('Tests ran / skipped', tests),
    row('Runners', (s) => s.runner_labels.join(', ') || '-'),
  ];
  if (r.timing) lines.push('', `A gain counts from ${secondsText(r.timing.smallest_gain_s)}. ${r.job ? 'Time is the job itself, without the wait for a runner.' : 'Time is how long at least one job was working, without waits for a runner.'}`);
  if (r.blockers.length > 0) lines.push('', r.timing?.verdict === 'faster' ? '## Why this does not count as faster' : '## Would keep it from counting as faster', ...r.blockers.map((b) => `- ${b}`));
  if (r.jobs.length > 1) lines.push('', '## Jobs that changed most (median)', '| Job | Before | After |', '|---|---|---|', ...r.jobs.map((j) => `| ${j.name.replace(/\|/g, '\\|')} | ${time(j.before_s)} | ${time(j.after_s)} |`));
  const left = [...r.before.left_out.map((l) => `before ${l.ref}: ${l.reason}`), ...r.after.left_out.map((l) => `after ${l.ref}: ${l.reason}`)];
  if (left.length > 0) lines.push('', '## Left out', ...left.map((l) => `- ${l}`));
  if (r.notes.length > 0) lines.push('', '## Notes', ...r.notes.map((n) => `- ${n}`));
  return redactStderrText(lines.join('\n') + '\n', opts);
}
