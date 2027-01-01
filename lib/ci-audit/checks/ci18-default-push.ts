import { parseEpochMs } from '../../github-actions-normalize';
import type { HistoryRun } from '../../github-actions-history';
import type { Lead } from '../types';
import type { ParsedWorkflow } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isDeployOrReleaseWorkflow } from './ci06-concurrency';
import { baseBranches, makeLead, runsOnBasePush, shellText, type LeadCheck, type RunEvidence } from './lead-support';

const PER_RUN_TOKEN_RE = /\bgithub\.(?:run_id|run_number|run_attempt|sha|event\.after|event\.head_commit\.id)\b/i;
const PUBLISHES_RE = /\bgit\s+push\b|\bnpm\s+publish\b|\bdocker\s+(?:image\s+)?push\b|\bgh\s+release\b|\bcargo\s+publish\b|\btwine\s+upload\b/i;
const WRITES_RE = /"(?:contents|packages|pages|id-token|deployments|attestations)":"write"|"write-all"/;

const WORTH_RUNS = 3;
const WORTH_SHARE = 0.1;
const WORTH_MINUTES = 30;

function publishes(wf: ParsedWorkflow): boolean {
  if (isDeployOrReleaseWorkflow(wf)) return true;
  const permissions = JSON.stringify([wf.permissions, ...Object.values(wf.jobs).map((j) => j.raw.permissions)]);
  if (WRITES_RE.test(permissions)) return true;
  return Object.values(wf.jobs).some((j) => j.steps.some((s) =>
    PUBLISHES_RE.test(shellText(s.run)) || /pages|publish|release|deploy/i.test((s.uses ?? '').split('@')[0]!)
    || (s.with?.push !== undefined && String(s.with.push) !== 'false')));
}

/** 'none': no group at all. 'per_run': a group made unique per run or commit. 'shared': GitHub already drops older waiting runs. */
function pushGrouping(wf: ParsedWorkflow): 'none' | 'per_run' | 'shared' {
  const jobs = Object.values(wf.jobs);
  const groups = wf.concurrency?.group ? [wf.concurrency.group] : jobs.map((j) => j.concurrency?.group).filter((g): g is string => Boolean(g));
  if (groups.length === 0) return 'none';
  return groups.every((g) => PER_RUN_TOKEN_RE.test(g)) ? 'per_run' : 'shared';
}

interface Replaceable {
  wf: ParsedWorkflow;
  total: number;
  replaced: number;
  minutes: number;
}

/** Replay a workflow's pushes as if only one run worked and only the newest one waited. */
export function countReplaceable(runs: Array<{ id: number; createdMs: number; durationMs: number }>): number[] {
  const sorted = [...runs].sort((a, b) => a.createdMs - b.createdMs);
  const replaced: number[] = [];
  let busyUntil = Number.NEGATIVE_INFINITY;
  let waiting: { id: number; durationMs: number } | null = null;
  for (const run of sorted) {
    if (waiting && run.createdMs >= busyUntil) {
      busyUntil += waiting.durationMs;
      waiting = null;
    }
    if (run.createdMs >= busyUntil) { busyUntil = run.createdMs + run.durationMs; continue; }
    if (waiting) replaced.push(waiting.id);
    waiting = run;
  }
  return replaced;
}

function replay(wf: ParsedWorkflow, evidence: RunEvidence, bases: Set<string>): Replaceable {
  const runs = evidence.runs.filter((r: HistoryRun) => r.workflow_path === wf.file && r.event === 'push' && bases.has(r.head_branch) && r.conclusion !== 'skipped')
    .flatMap((r) => {
      const createdMs = parseEpochMs(r.created_at);
      const endMs = parseEpochMs(r.updated_at);
      return createdMs === null || endMs === null || endMs <= createdMs || r.run_attempt > 1 ? [] : [{ id: r.id, createdMs, durationMs: endMs - createdMs }];
    });
  const replaced = countReplaceable(runs);
  const minutesByRun = new Map<number, number>();
  for (const j of evidence.jobs) if (j.workflow === wf.file && j.event === 'push') minutesByRun.set(j.runId, (minutesByRun.get(j.runId) ?? 0) + j.activeS / 60);
  const sampled = [...minutesByRun.values()];
  const perRun = sampled.length > 0 ? sampled.reduce((a, b) => a + b, 0) / sampled.length : 0;
  return { wf, total: runs.length, replaced: replaced.length, minutes: perRun * replaced.length };
}

const RECIPE = 'Give pushes a shared group, for example `group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}`, and cancel only pull requests: `cancel-in-progress: ${{ github.event_name == \'pull_request\' }}`. GitHub then finishes the run that is working, keeps the newest waiting one and drops those between. What you give up: a result for every commit, so a red default branch takes a search to pin to one commit. Keep per-commit runs where a release or a rule needs that commit\'s own result, and never do this to a workflow that deploys or publishes. Runs that save caches for pull requests still happen, just less often.';

/** CI-18: every push to the default branch runs its full workflow although a newer push is already waiting. */
export const ci18DefaultPush: LeadCheck = {
  id: 'CI-18',
  find(ctx) {
    const bases = baseBranches(ctx);
    const open = ctx.workflows.filter((wf) => runsOnBasePush(wf, bases) && !publishes(wf) && pushGrouping(wf) === 'none');
    return open.length === 0 ? [] : [defaultPushLead(open, `${open.length === 1 ? 'This workflow starts' : 'These workflows start'} a full run for every push to the default branch and ${open.length === 1 ? 'has' : 'have'} no concurrency group, so runs for commits that were already replaced keep going: ${open.map((w) => w.file).join(', ')}.`)];
  },
  findInRuns(ctx: StaticCheckContext, evidence) {
    const bases = baseBranches(ctx);
    const rows = ctx.workflows
      .filter((wf) => runsOnBasePush(wf, bases) && !publishes(wf) && pushGrouping(wf) !== 'shared')
      .map((wf) => replay(wf, evidence, bases))
      .filter((r) => r.total > 0)
      .sort((a, b) => b.minutes - a.minutes);
    if (rows.length === 0) return [];
    const hit = rows.filter((r) => r.replaced >= WORTH_RUNS && r.replaced / r.total >= WORTH_SHARE);
    const minutes = hit.reduce((n, r) => n + r.minutes, 0);
    const shown = hit.length > 0 ? hit : rows.filter((r) => pushGrouping(r.wf) === 'none');
    if (shown.length === 0) return [];
    const perCommit = shown.filter((r) => pushGrouping(r.wf) === 'per_run').map((r) => r.wf.file);
    const text = shown.map((r) => `${r.wf.file}: ${r.replaced} of ${r.total} runs`).join('; ');
    return [{
      ...defaultPushLead(shown.map((r) => r.wf), `Runs on the default branch that a newer push had already replaced while they were still waiting, if only one could work at a time: ${text}.`
        + (perCommit.length > 0 ? ` A group per run or per commit makes this look intended in ${perCommit.join(', ')}: ask who needs a result for every commit.` : '')),
      measured: {
        value: Number(minutes.toFixed(1)),
        unit: 'runner_min_in_window',
        samples: shown.reduce((n, r) => n + r.total, 0),
        summary: hit.length > 0
          ? `About ${Math.round(minutes)} runner minutes in this window went to replaced commits. This frees runners; it does not make a single run faster.`
          : 'Pushes hardly overlapped in this window, so a shared group would change next to nothing.',
        worth_trying: minutes >= WORTH_MINUTES,
      },
      ...(minutes >= WORTH_MINUTES ? { status: 'open' as const, severity: 'medium' as const } : {}),
    }];
  },
};

function defaultPushLead(workflows: ParsedWorkflow[], evidence: string): Lead {
  return makeLead({
    id: 'CI-18',
    key: '.github/workflows:default-branch-pushes',
    category: 'default-branch',
    title: `Pushes to the default branch never replace older runs in ${workflows.length} workflow${workflows.length === 1 ? '' : 's'}`,
    file: workflows[0]!.file,
    line: workflows[0]!.lineMap.get('concurrency') ?? workflows[0]!.lineMap.get('on') ?? 1,
    where: workflows.map((w) => ({ workflow: w.file })),
    evidence,
    recommendation: RECIPE,
  });
}
