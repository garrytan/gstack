import { classifyRunnerLabel } from '../pricing';
import type { ParsedWorkflow, WorkflowJob } from '../yaml';

const NON_SYNCHRONIZE_PR_TYPES = new Set([
  'closed',
  'labeled',
  'unlabeled',
  'milestoned',
  'demilestoned',
  'assigned',
  'unassigned',
  'converted_to_draft',
  'locked',
  'unlocked',
]);

const DEPLOY_HINT_RE = /(?:^|[-_/\s])(deploy|release|publish|cut|promote)(?:$|[-_/\s.])/i;

function isPrTriggerActive(cfg: unknown): boolean {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return true;
  const types = (cfg as Record<string, unknown>).types;
  if (!Array.isArray(types) || types.length === 0) return true;
  return types.some((t) => typeof t === 'string' && !NON_SYNCHRONIZE_PR_TYPES.has(t));
}

/** True when a workflow triggers on pull requests or merge queue checks. */
export function isPrTriggeredWorkflow(wf: ParsedWorkflow): boolean {
  if ('pull_request' in wf.triggers && isPrTriggerActive(wf.triggers.pull_request)) return true;
  if ('pull_request_target' in wf.triggers && isPrTriggerActive(wf.triggers.pull_request_target)) return true;
  if ('merge_group' in wf.triggers) return true;
  return false;
}

/** Per-job deploy/release exclusion (never blinds PR test jobs sharing a combined ci.yml with a main-only deploy job). */
export function isDeployOrReleaseJob(job: WorkflowJob): boolean {
  if (job.environment && job.environment.trim()) return true;
  if (DEPLOY_HINT_RE.test(job.id)) return true;
  if (job.name && DEPLOY_HINT_RE.test(job.name)) return true;
  return false;
}

function splitTopLevelLogical(expr: string, op: '||' | '&&'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && expr[i + 1] === "'") { i++; continue; }
        if (quote === '"' && expr[i - 1] === '\\') continue;
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && expr.slice(i, i + 2) === op) {
      parts.push(expr.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts.filter(Boolean);
}

function stripOuterParens(expr: string): string {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let quote: "'" | '"' | null = null;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (quote) {
        if (ch === quote) {
          if (quote === "'" && s[i + 1] === "'") { i++; continue; }
          if (quote === '"' && s[i - 1] === '\\') continue;
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < s.length - 1) { wrapsAll = false; break; }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function clauseExcludesPr(rawClause: string, hasNonPrHeadEvent: boolean): boolean {
  const clause = stripOuterParens(rawClause);
  if (!clause || clause.startsWith('!')) return false;
  if (splitTopLevelLogical(clause, '||').length > 1) return false;
  if (!hasNonPrHeadEvent && /^github\.event_name\s*!=\s*['"]pull_request['"]$/i.test(clause)) {
    return true;
  }
  if (/^github\.event_name\s*==\s*['"](?:push|schedule|workflow_dispatch|release|workflow_run|repository_dispatch)['"]$/i.test(clause)) {
    return true;
  }
  if (!hasNonPrHeadEvent && /^github\.ref\s*==\s*['"]refs\/heads\/(?:main|master|stable|production|prod|release)['"]$/i.test(clause)) {
    return true;
  }
  return false;
}

function branchExcludesPr(rawBranch: string, hasNonPrHeadEvent: boolean): boolean {
  const branch = stripOuterParens(rawBranch);
  if (!branch || branch.startsWith('!')) return false;
  const orParts = splitTopLevelLogical(branch, '||');
  if (orParts.length > 1) return orParts.every((p) => branchExcludesPr(p, hasNonPrHeadEvent));
  const andParts = splitTopLevelLogical(branch, '&&');
  return andParts.some((c) => clauseExcludesPr(c, hasNonPrHeadEvent));
}

/** True when a job's if: expression provably restricts execution away from PR events across every OR branch. */
export function isJobExcludedByPrIf(jobIf: string | undefined, triggers?: Record<string, unknown>): boolean {
  if (!jobIf || !jobIf.trim()) return false;
  const expr = jobIf.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').trim();
  if (!expr) return false;
  const hasNonPrHeadEvent = Boolean(triggers && ('pull_request_target' in triggers || 'merge_group' in triggers));
  return branchExcludesPr(expr, hasNonPrHeadEvent);
}

/** True when a job executes on pull requests and contributes to PR gating latency. */
export function isPrGatingJob(wf: ParsedWorkflow, job: WorkflowJob): boolean {
  if (!isPrTriggeredWorkflow(wf)) return false;
  if (job.uses && job.runsOn.kind === 'unknown') return false;
  if (isDeployOrReleaseJob(job)) return false;
  if (isJobExcludedByPrIf(job.if, wf.triggers)) return false;
  if (job.continueOnError === true || job.continueOnError === 'true') return false;
  return true;
}

const STANDARD_FREE_GH_RUNNER_RE = /^(?:ubuntu-(?:latest|24.04|22.04|20.04)(?:-arm)?|windows-(?:latest|2025|2022|2019))$/i;

/**
 * Decision B1: true when a job requests any paid or non-standard runner SKU
 * (ubicloud-*, macos-*, self-hosted, *-larger, >=8 vCPU, custom/non-standard labels).
 * False only on standard free GitHub Ubuntu/Windows runners.
 */
export function isPaidOrNonStandardRunnerJob(
  job: WorkflowJob,
  customRates?: Record<string, number>,
): boolean {
  for (const label of job.runsOn.labels) {
    const trimmed = label.trim();
    if (!trimmed) continue;
    if (STANDARD_FREE_GH_RUNNER_RE.test(trimmed)) continue;
    const cls = classifyRunnerLabel(trimmed, customRates);
    if (
      cls.isPaidOnPublic
      || (cls.vcpus !== null && cls.vcpus >= 8)
      || /^macos-/i.test(trimmed)
      || /^self-hosted$/i.test(trimmed)
      || /^ubicloud-/i.test(trimmed)
      || /-larger$/i.test(trimmed)
      || (cls.ratePerMinUsd !== null && cls.ratePerMinUsd > 0.016)
    ) {
      return true;
    }
  }
  return false;
}
