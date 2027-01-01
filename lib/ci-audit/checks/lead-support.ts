import { parseEpochMs } from '../../github-actions-normalize';
import type { HistoryJob, HistoryRun } from '../../github-actions-history';
import { matchRuntimeJobToYaml } from '../job-match';
import { nearestRankPercentile } from '../speed-steps';
import type { CheckId, Lead, LeadLocation, LeadMeasurement } from '../types';
import type { ParsedWorkflow, WorkflowJob, WorkflowStep } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isDeployOrReleaseJob, isJobExcludedByPrIf, isPrTriggeredWorkflow } from './pr-scope';

/** One job of one sampled run, tied back to the workflow file that defines it. */
export interface ObservedJob {
  workflow: string;
  jobId: string;
  runId: number;
  event: string;
  headBranch: string;
  createdMs: number | null;
  runConclusion: string | null;
  conclusion: string | null;
  labels: string[];
  activeS: number;
  steps: Array<{ name: string; seconds: number; conclusion: string | null }>;
}

export interface RunEvidence {
  runs: HistoryRun[];
  jobs: ObservedJob[];
}

export interface LeadCheck {
  id: CheckId;
  /** Leads visible in the workflow files alone. */
  find?(ctx: StaticCheckContext): Lead[];
  /** Leads only run times can show. One with the same fingerprint as a static lead replaces it. */
  findInRuns?(ctx: StaticCheckContext, evidence: RunEvidence): Lead[];
  /** What the sampled runs say about a lead from find(). */
  measure?(lead: Lead, evidence: RunEvidence, ctx: StaticCheckContext): LeadMeasurement | null;
}

export function makeLead(p: {
  id: CheckId;
  key: string;
  category: string;
  title: string;
  file: string;
  line?: number;
  where: LeadLocation[];
  evidence: string;
  recommendation: string;
  measured?: LeadMeasurement;
}): Lead {
  return {
    id: p.id,
    fingerprint: `${p.id}:${p.key}`,
    severity: p.measured?.worth_trying ? 'medium' : 'low',
    status: p.measured?.worth_trying ? 'open' : 'candidate',
    category: p.category,
    title: p.title,
    file: p.file,
    ...(p.line !== undefined ? { line: p.line } : {}),
    where: p.where,
    evidence: p.evidence,
    recommendation: p.recommendation,
    ...(p.measured ? { measured: p.measured } : {}),
  };
}

export function seconds(value: number): string {
  return value >= 90 ? `${Math.round(value)} s (${(value / 60).toFixed(1)} min)` : `${Math.round(value)} s`;
}

export function median(values: number[]): number {
  return nearestRankPercentile(values, 50) ?? 0;
}

export function actionName(uses: string | undefined): string {
  return (uses ?? '').trim().split('@')[0]!.toLowerCase();
}

/** A shell script without comment lines and with continued lines joined. */
export function shellText(script: string | undefined): string {
  return (script ?? '')
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')
    .replace(/\\\n\s*/g, ' ');
}

export function shellCommands(script: string | undefined): string[] {
  return shellText(script)
    .split(/\n|;|&&|\|\|/)
    .map((c) => c.trim())
    .filter((c) => c && !/^(?:echo|printf)\b/.test(c));
}

const scriptIndex = new WeakMap<object, Map<string, string>>();

function scriptsByPath(ctx: StaticCheckContext): Map<string, string> {
  let index = scriptIndex.get(ctx.scriptFiles);
  if (!index) {
    index = new Map(ctx.scriptFiles.map((f) => [f.relPath, f.content]));
    scriptIndex.set(ctx.scriptFiles, index);
  }
  return index;
}

/** Repository scripts a shell text names, and the scripts those name in turn. */
export function calledScripts(ctx: StaticCheckContext, text: string, maxDepth = 1): Array<{ path: string; content: string }> {
  const index = scriptsByPath(ctx);
  const found = new Map<string, string>();
  const visit = (body: string, depth: number) => {
    for (const m of body.matchAll(/[\w@./-]+/g)) {
      const at = m[0].search(/(?:\.github\/scripts|bin|lib|scripts)\//);
      if (at < 0) continue;
      const rel = m[0].slice(at);
      const content = index.get(rel);
      if (content === undefined || found.has(rel)) continue;
      found.set(rel, content);
      if (depth < maxDepth) visit(shellText(content), depth + 1);
    }
  };
  visit(text, 0);
  return [...found].map(([path, content]) => ({ path, content }));
}

export function stepLabel(step: WorkflowStep): string {
  if (step.name?.trim()) return step.name.trim();
  if (step.uses) return `Run ${step.uses.trim()}`;
  return `Run ${(step.run ?? '').trim().split(/\r?\n/)[0] ?? ''}`.trim();
}

/** Does GitHub's step name belong to this workflow step? Expressions in the name match any text. */
export function stepNameMatches(runtimeName: string, label: string): boolean {
  const name = runtimeName.trim().toLowerCase();
  const parts = label.trim().toLowerCase().split(/\$\{\{[\s\S]*?\}\}/);
  if (parts.length === 1) return name === parts[0];
  if (!name.startsWith(parts[0]!)) return false;
  let pos = parts[0]!.length;
  for (const part of parts.slice(1)) {
    const at = name.indexOf(part, pos);
    if (at < 0) return false;
    pos = at + part.length;
  }
  return parts.some((p) => p.trim().length >= 3);
}

/** Jobs that run on a pull request, directly or through a reusable workflow in this repository. */
export function pullRequestJobs(ctx: StaticCheckContext): Array<{ wf: ParsedWorkflow; job: WorkflowJob }> {
  const byFile = new Map(ctx.workflows.map((w) => [w.file, w]));
  const out: Array<{ wf: ParsedWorkflow; job: WorkflowJob }> = [];
  const seen = new Set<string>();
  const visit = (wf: ParsedWorkflow, triggers: Record<string, unknown>) => {
    if (seen.has(wf.file)) return;
    seen.add(wf.file);
    for (const job of Object.values(wf.jobs)) {
      if (isDeployOrReleaseJob(job) || isJobExcludedByPrIf(job.if, triggers)) continue;
      const callee = job.uses?.startsWith('./') ? byFile.get(job.uses.slice(2)) : undefined;
      if (callee) visit(callee, triggers);
      else if (!job.uses) out.push({ wf, job });
    }
  };
  for (const wf of ctx.workflows) if (isPrTriggeredWorkflow(wf)) visit(wf, wf.triggers);
  return out;
}

const WAITED_FOR_EVENTS = ['pull_request', 'pull_request_target', 'merge_group', 'push'];

/** Files of workflows that start on a pull request or a push, and the reusable workflows they call. */
export function workflowsSomeoneWaitsFor(ctx: StaticCheckContext): Set<string> {
  const byFile = new Map(ctx.workflows.map((w) => [w.file, w]));
  const out = new Set<string>();
  const visit = (wf: ParsedWorkflow) => {
    if (out.has(wf.file)) return;
    out.add(wf.file);
    for (const job of Object.values(wf.jobs)) {
      const callee = job.uses?.startsWith('./') ? byFile.get(job.uses.slice(2)) : undefined;
      if (callee) visit(callee);
    }
  };
  for (const wf of ctx.workflows) if (WAITED_FOR_EVENTS.some((e) => e in wf.triggers)) visit(wf);
  return out;
}

/** Runner families that keep their own image layers and caches, so GitHub's cache rules do not describe them. */
export function hasOwnCache(job: WorkflowJob): boolean {
  const labels = `${job.runsOn.labels.join(' ')} ${JSON.stringify(job.runsOnRaw ?? '')}`;
  return /self-hosted|depot-|blacksmith|namespace|nscloud|buildjet|warp-/i.test(labels);
}

function resolveObservedJob(name: string, wf: ParsedWorkflow, byFile: Map<string, ParsedWorkflow>): { wf: ParsedWorkflow; job: WorkflowJob } | null {
  const matched = matchRuntimeJobToYaml(name, wf);
  if (!matched?.unique) return null;
  const callee = matched.job.uses?.startsWith('./') ? byFile.get(matched.job.uses.slice(2)) : undefined;
  if (!callee) return { wf, job: matched.job };
  const slash = name.indexOf(' / ');
  return slash < 0 ? null : resolveObservedJob(name.slice(slash + 3), callee, byFile);
}

/** First attempts only: a re-run carries over old jobs and starts with warm state. */
export function collectRunEvidence(p: {
  workflows: ParsedWorkflow[];
  runs: HistoryRun[];
  jobsByRunAttempt: Map<string, HistoryJob[]>;
}): RunEvidence {
  const byFile = new Map(p.workflows.map((w) => [w.file, w]));
  const jobs: ObservedJob[] = [];
  for (const run of p.runs) {
    const wf = byFile.get(run.workflow_path);
    if (!wf) continue;
    for (const j of p.jobsByRunAttempt.get(`${run.id}:1`) ?? []) {
      const startMs = parseEpochMs(j.started_at);
      const endMs = parseEpochMs(j.completed_at);
      if (j.conclusion === 'skipped' || startMs === null || endMs === null || endMs < startMs) continue;
      const hit = resolveObservedJob(j.name, wf, byFile);
      if (!hit) continue;
      jobs.push({
        workflow: hit.wf.file,
        jobId: hit.job.id,
        runId: run.id,
        event: run.event,
        headBranch: run.head_branch,
        createdMs: parseEpochMs(run.created_at),
        runConclusion: run.conclusion,
        conclusion: j.conclusion,
        labels: j.labels,
        activeS: (endMs - startMs) / 1000,
        steps: (j.steps ?? []).flatMap((s) => {
          const a = parseEpochMs(s.started_at);
          const b = parseEpochMs(s.completed_at);
          return a === null || b === null ? [] : [{ name: s.name, seconds: Math.max(0, (b - a) / 1000), conclusion: s.conclusion }];
        }),
      });
    }
  }
  return { runs: p.runs, jobs };
}

export function observedFor(evidence: RunEvidence, where: LeadLocation): ObservedJob[] {
  return evidence.jobs.filter((j) => j.workflow === where.workflow && j.jobId === where.job);
}

/** Seconds of the named step in every successful sample of the job. */
export function stepSeconds(evidence: RunEvidence, where: LeadLocation): number[] {
  if (!where.step) return [];
  return observedFor(evidence, where)
    .filter((j) => j.conclusion === 'success')
    .flatMap((j) => j.steps.filter((s) => s.conclusion === 'success' && stepNameMatches(s.name, where.step!)).slice(0, 1).map((s) => s.seconds));
}

const USUAL_BASE_BRANCHES = ['main', 'master', 'develop', 'development', 'dev', 'trunk', 'next', 'canary', 'stable'];

/** Branches pull requests start from: the usual names plus the ones this repository's PR triggers list. */
export function baseBranches(ctx: StaticCheckContext): Set<string> {
  const out = new Set(USUAL_BASE_BRANCHES);
  for (const wf of ctx.workflows) {
    for (const event of ['pull_request', 'pull_request_target']) {
      const branches = (wf.triggers[event] as Record<string, unknown> | null | undefined)?.branches;
      if (Array.isArray(branches)) for (const b of branches) if (!/[*!]/.test(String(b))) out.add(String(b));
    }
  }
  return out;
}

/** Does a push to a base branch start this workflow? */
export function runsOnBasePush(wf: ParsedWorkflow, bases: Set<string>): boolean {
  if (!('push' in wf.triggers)) return false;
  const cfg = wf.triggers.push as Record<string, unknown> | null | undefined;
  if (!cfg || typeof cfg !== 'object') return true;
  const branches = cfg.branches;
  if (!Array.isArray(branches)) return !(Array.isArray(cfg.tags) && !('branches-ignore' in cfg));
  return branches.some((b) => bases.has(String(b)) || /^(?:\*\*?|\*\*\/\*)$/.test(String(b)));
}
