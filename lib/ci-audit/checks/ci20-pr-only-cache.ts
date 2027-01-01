import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Lead } from '../types';
import type { ParsedWorkflow, WorkflowJob, WorkflowStep } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { actionName, baseBranches, hasOwnCache, makeLead, median, observedFor, pullRequestJobs, runsOnBasePush, seconds, stepLabel, type LeadCheck } from './lead-support';

/** Events whose runs save caches where every pull request can read them. */
const BASE_EVENTS = ['schedule', 'workflow_dispatch', 'workflow_run', 'repository_dispatch', 'pull_request_target', 'issue_comment'];
const PR_ONLY_IF_RE = /github\.event_name\s*==\s*['"]pull_request['"]/;
const BASE_ONLY_IF_RE = /github\.ref(?:_name)?\s*==|github\.event_name\s*(?:==\s*['"](?:push|schedule)|!=\s*['"]pull_request)|default_branch/;
const OWN_TO_THE_PR_RE = /github\.(?:head_ref|event\.pull_request|event\.number|ref\b|ref_name|sha|run_id|run_number)/;

const WORTH_SECONDS = 15;
const MIN_SIDE = 5;

function savedCacheKey(step: WorkflowStep): string | null {
  const action = actionName(step.uses);
  if (action !== 'actions/cache' && action !== 'actions/cache/save') return null;
  if (String(step.with?.['lookup-only'] ?? '') === 'true') return null;
  const key = step.with?.key;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}

/** The fixed text a key starts with: two jobs that share it read each other's caches. */
function keyStem(key: string): string {
  return key.replace(/\$\{\{[\s\S]*?\}\}/g, '\u0000').split('\u0000').map((p) => p.trim()).filter((p) => /[a-z]{2}/i.test(p)).join('|').toLowerCase();
}

function localActionText(ctx: StaticCheckContext, uses: string | undefined): string | null {
  if (!uses?.startsWith('./') || !ctx.repoRoot || uses.includes('..') || /\.ya?ml$/.test(uses)) return null;
  for (const name of ['action.yml', 'action.yaml']) {
    try {
      const file = path.join(ctx.repoRoot, uses, name);
      if (fs.lstatSync(file).isFile()) return fs.readFileSync(file, 'utf8').slice(0, 200_000);
    } catch {
      continue;
    }
  }
  return null;
}

/** Jobs whose caches land in the default branch's scope, following reusable workflows. */
function baseBranchJobs(ctx: StaticCheckContext, bases: Set<string>): WorkflowJob[] {
  const byFile = new Map(ctx.workflows.map((w) => [w.file, w]));
  const seen = new Set<string>();
  const out: WorkflowJob[] = [];
  const visit = (wf: ParsedWorkflow) => {
    if (seen.has(wf.file)) return;
    seen.add(wf.file);
    for (const job of Object.values(wf.jobs)) {
      if (job.if && PR_ONLY_IF_RE.test(job.if) && !job.if.includes('||')) continue;
      const callee = job.uses?.startsWith('./') ? byFile.get(job.uses.slice(2)) : undefined;
      if (callee) visit(callee);
      else out.push(job);
    }
  };
  for (const wf of ctx.workflows) if (runsOnBasePush(wf, bases) || BASE_EVENTS.some((e) => e in wf.triggers)) visit(wf);
  return out;
}

/** CI-20: only pull requests save this cache, and GitHub never lets one pull request read another's. */
export const ci20PrOnlyCache: LeadCheck = {
  id: 'CI-20',
  find(ctx) {
    const baseJobs = baseBranchJobs(ctx, baseBranches(ctx));
    const baseSteps = baseJobs.flatMap((j) => j.steps);
    const baseText = baseSteps.map((s) => localActionText(ctx, s.uses) ?? '').join('\n').toLowerCase();
    const unreadable = baseJobs.some((j) => j.uses) || baseSteps.some((s) => s.uses?.startsWith('./') && localActionText(ctx, s.uses) === null);
    const baseStems = new Set(baseSteps.map(savedCacheKey).filter((k): k is string => k !== null).map(keyStem));
    const byStem = new Map<string, Array<{ wf: ParsedWorkflow; job: WorkflowJob; step: WorkflowStep; key: string }>>();
    for (const { wf, job } of pullRequestJobs(ctx)) {
      for (const step of job.steps) {
        const key = savedCacheKey(step);
        if (!key || hasOwnCache(job) || OWN_TO_THE_PR_RE.test(key) || BASE_ONLY_IF_RE.test(step.if ?? '') || BASE_ONLY_IF_RE.test(job.if ?? '')) continue;
        const stem = keyStem(key);
        if (!stem || baseStems.has(stem) || stem.split('|').every((p) => baseText.includes(p))) continue;
        byStem.set(stem, [...(byStem.get(stem) ?? []), { wf, job, step, key }]);
      }
    }
    return [...byStem].map(([stem, uses]): Lead => {
      const first = uses[0]!;
      const jobs = [...new Set(uses.map((u) => u.job.id))];
      return makeLead({
        id: 'CI-20',
        key: `${first.wf.file}:cache.${stem.replace(/[^a-z0-9|.-]+/g, '-').replace(/\|/g, '+')}:pr-only`,
        category: 'cache-scope',
        title: `Cache "${first.key}" is saved only by pull requests, so each new one starts cold`,
        file: first.wf.file,
        line: first.step.line ?? first.job.line,
        where: uses.map((u) => ({ workflow: u.wf.file, job: u.job.id, step: stepLabel(u.step) })),
        evidence: `Jobs ${jobs.join(', ')} save it on pull requests. No workflow that runs on the default branch saves a key like it. A pull request can read its own caches and the default branch's, never another pull request's.`
          + (unreadable ? ' Some default-branch workflows use actions that could not be read here; check that none of them saves it.' : ''),
        recommendation: 'Let one workflow that runs on the default branch (a push, or a nightly job) save the same key and path, and let pull requests read it with actions/cache/restore. Keep the key made of what the content depends on. If the key changes in most pull requests anyway, add a restore-keys prefix or leave the cache out.',
      });
    });
  },
  measure(lead, evidence) {
    const jobs = lead.where.flatMap((w) => observedFor(evidence, w)).filter((j) => j.conclusion === 'success' && j.event === 'pull_request' && j.createdMs !== null);
    const firstRun = new Map<string, number>();
    for (const j of jobs) {
      const key = `${j.workflow}:${j.headBranch}`;
      firstRun.set(key, Math.min(firstRun.get(key) ?? Number.POSITIVE_INFINITY, j.createdMs!));
    }
    const isFirst = (j: (typeof jobs)[number]) => j.createdMs === firstRun.get(`${j.workflow}:${j.headBranch}`);
    const cold = jobs.filter(isFirst).map((j) => j.activeS);
    const warm = jobs.filter((j) => !isFirst(j)).map((j) => j.activeS);
    if (cold.length < MIN_SIDE || warm.length < MIN_SIDE) return null;
    const gap = median(cold) - median(warm);
    return {
      value: Math.max(0, gap),
      unit: 's_per_run',
      samples: jobs.length,
      summary: gap > 0
        ? `A pull request's first sampled run took ${seconds(median(cold))}, later ones ${seconds(median(warm))} (${cold.length} and ${warm.length} jobs).`
        : `A pull request's first sampled run was no slower than later ones (${cold.length} and ${warm.length} jobs), so a shared cache would hardly help.`,
      worth_trying: gap >= WORTH_SECONDS,
    };
  },
};
