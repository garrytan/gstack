import type { CheckSummary, Finding } from '../types';
import type { ParsedWorkflow } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';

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

const DEFAULT_BRANCHES = new Set(['main', 'master', 'stable', 'production', 'prod', 'release']);
const DEPLOY_HINT_RE = /(?:^|[-_/\s])(deploy|release|publish|cut|promote)(?:$|[-_/\s.])/i;

function isPrTriggerActive(cfg: unknown): boolean {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return true;
  const types = (cfg as Record<string, unknown>).types;
  if (!Array.isArray(types) || types.length === 0) return true;
  return types.some((t) => typeof t === 'string' && !NON_SYNCHRONIZE_PR_TYPES.has(t));
}

function activePrTriggerEvents(triggers: Record<string, unknown>): { hasPr: boolean; hasPrTarget: boolean } {
  return {
    hasPr: 'pull_request' in triggers && isPrTriggerActive(triggers.pull_request),
    hasPrTarget: 'pull_request_target' in triggers && isPrTriggerActive(triggers.pull_request_target),
  };
}

function classifyPushTrigger(triggers: Record<string, unknown>): 'none' | 'tags_only' | 'default_only' | 'branchless' | 'feature_branches' {
  if (!('push' in triggers)) return 'none';
  const cfg = triggers.push;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return 'branchless';
  const obj = cfg as Record<string, unknown>;
  const hasBranches = Array.isArray(obj.branches) && obj.branches.length > 0;
  const hasTags = Array.isArray(obj.tags) && obj.tags.length > 0;
  if (!hasBranches && hasTags) return 'tags_only';
  if (!hasBranches) return 'branchless';
  const branches = (obj.branches as unknown[]).map((b) => String(b).trim());
  const onlyDefault = branches.every((b) => DEFAULT_BRANCHES.has(b));
  return onlyDefault ? 'default_only' : 'feature_branches';
}

export function isDeployOrReleaseWorkflow(wf: ParsedWorkflow): boolean {
  if (DEPLOY_HINT_RE.test(wf.file) || (wf.name && DEPLOY_HINT_RE.test(wf.name))) return true;
  if ('release' in wf.triggers || 'deployment' in wf.triggers) return true;
  for (const job of Object.values(wf.jobs)) {
    if (job.environment) return true;
    if (DEPLOY_HINT_RE.test(job.id) || (job.name && DEPLOY_HINT_RE.test(job.name))) return true;
  }
  return false;
}

interface RequiredCancelEvents {
  needPr: boolean;
  needPrTarget: boolean;
  needPush: boolean;
}

function stripOuterParens(clause: string): string {
  let c = clause.trim();
  while (c.startsWith('(') && c.endsWith(')')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < c.length - 1; i++) {
      if (c[i] === '(') depth++;
      else if (c[i] === ')') depth--;
      if (depth === 0) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole) break;
    c = c.slice(1, -1).trim();
  }
  return c;
}

function exprCoverage(clause: string): { pr: boolean; prTarget: boolean; push: boolean } {
  const c = stripOuterParens(clause);
  if (/^github\.event_name\s*==\s*['"]pull_request['"]$/.test(c)) {
    return { pr: true, prTarget: false, push: false };
  }
  if (/^github\.event_name\s*==\s*['"]pull_request_target['"]$/.test(c)) {
    return { pr: false, prTarget: true, push: false };
  }
  if (/^github\.event_name\s*!=\s*['"]push['"]$/.test(c)) {
    return { pr: true, prTarget: true, push: false };
  }
  if (/^github\.ref\s*!=\s*['"]refs\/heads\/(?:main|master)['"]$/.test(c)) {
    return { pr: true, prTarget: true, push: true };
  }
  if (
    /^startsWith\s*\(\s*github\.ref\s*,\s*['"]refs\/pull\/['"]\s*\)$/.test(c) ||
    /^github\.event\.pull_request(?:\.number)?$/.test(c) ||
    /^github\.event\.pull_request(?:\.number)?\s*!=\s*(?:null|''|"")$/.test(c)
  ) {
    return { pr: true, prTarget: true, push: false };
  }
  return { pr: false, prTarget: false, push: false };
}

function isDynamicCancelExpression(val: string, req: RequiredCancelEvents): boolean {
  const inner = val.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').trim();
  if (!inner || inner.includes('&&')) return false;
  const covered = { pr: false, prTarget: false, push: false };
  for (const branch of inner.split('||')) {
    const cov = exprCoverage(branch);
    covered.pr ||= cov.pr;
    covered.prTarget ||= cov.prTarget;
    covered.push ||= cov.push;
  }
  if (req.needPr && !covered.pr) return false;
  if (req.needPrTarget && !covered.prTarget) return false;
  if (req.needPush && !covered.push) return false;
  return req.needPr || req.needPrTarget || req.needPush;
}

const PER_RUN_GROUP_TOKEN_RE = /\bgithub\.(?:run_id|run_number|sha|event\.after|event\.pull_request\.head\.sha)\b/i;
const STABLE_SCOPE_TOKEN_RE = /\bgithub\.(?:ref|ref_name|head_ref|event\.pull_request\.number|event\.number)\b/i;

function concurrencyGroupDeduplicatesRuns(group: string): boolean {
  const exprs = [...group.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => (m[1] ?? '').trim()).filter(Boolean);
  for (const expr of exprs) {
    if (!PER_RUN_GROUP_TOKEN_RE.test(expr)) continue;
    const branches = expr.split('||');
    const primary = branches[0] ?? '';
    if (PER_RUN_GROUP_TOKEN_RE.test(primary) || !STABLE_SCOPE_TOKEN_RE.test(primary)) {
      return false;
    }
  }
  return true;
}

function concurrencyCancelsStaleRuns(
  conc: { group?: string; cancelInProgress?: boolean | string } | undefined,
  req: RequiredCancelEvents,
): boolean {
  if (!conc || !conc.group || !conc.group.trim()) return false;
  if (!concurrencyGroupDeduplicatesRuns(conc.group)) return false;
  if (conc.cancelInProgress === true) return true;
  if (typeof conc.cancelInProgress === 'string') {
    const trimmed = conc.cancelInProgress.trim();
    if (trimmed === 'true') return true;
    return isDynamicCancelExpression(trimmed, req);
  }
  return false;
}

function recommendedConcurrencySnippet(
  needsDynamicCancel: boolean,
  prEvents: { hasPr: boolean; hasPrTarget: boolean },
): string {
  if (needsDynamicCancel) {
    const cond = prEvents.hasPr && prEvents.hasPrTarget
      ? "github.event_name == 'pull_request' || github.event_name == 'pull_request_target'"
      : prEvents.hasPrTarget
        ? "github.event_name == 'pull_request_target'"
        : "github.event_name == 'pull_request'";
    return 'Add concurrency with dynamic cancellation (never blanket cancel-in-progress: true on push/deploy/merge_group): group: "${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}" and cancel-in-progress: ${{ ' + cond + ' }}.';
  }
  return 'Add concurrency: { group: "${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}", cancel-in-progress: true }.';
}

/**
 * CI-06 (static): AST concurrency / cancel-in-progress audit with dynamic PR-expression,
 * workflow_call, merge_group, deploy/release, and branchless-push controls.
 */
export function runCi06Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];

  for (const wf of ctx.workflows) {
    const triggers = wf.triggerNames;
    if (triggers.length === 0) continue;
    if (triggers.every((t) => ['workflow_call', 'merge_group', 'schedule', 'workflow_dispatch', 'workflow_run', 'release', 'repository_dispatch'].includes(t))) {
      continue;
    }

    const prEvents = activePrTriggerEvents(wf.triggers);
    const activePr = prEvents.hasPr || prEvents.hasPrTarget;
    const pushKind = classifyPushTrigger(wf.triggers);
    const hasMergeGroup = 'merge_group' in wf.triggers;
    const isDeploy = isDeployOrReleaseWorkflow(wf);

    if (!activePr && (pushKind === 'none' || pushKind === 'tags_only' || pushKind === 'default_only')) {
      continue;
    }
    if (!activePr && isDeploy) continue;

    const reqEvents: RequiredCancelEvents = {
      needPr: prEvents.hasPr,
      needPrTarget: prEvents.hasPrTarget,
      needPush: !activePr && (pushKind === 'branchless' || pushKind === 'feature_branches'),
    };
    const jobList = Object.values(wf.jobs);
    const allJobsCancel = jobList.length > 0 && jobList.every((j) => concurrencyCancelsStaleRuns(j.concurrency, reqEvents));
    if (concurrencyCancelsStaleRuns(wf.concurrency, reqEvents) || allJobsCancel) continue;

    const hasAnyConcurrency = Boolean(wf.concurrency?.group) || jobList.some((j) => Boolean(j.concurrency?.group));
    const needsDynamic = isDeploy || hasMergeGroup || pushKind === 'default_only' || pushKind === 'branchless';

    if (isDeploy && hasAnyConcurrency && wf.concurrency?.cancelInProgress === false) {
      continue;
    }

    if (activePr) {
      const hasUniqueGroup = Boolean(wf.concurrency?.group && !concurrencyGroupDeduplicatesRuns(wf.concurrency.group))
        || jobList.some((j) => Boolean(j.concurrency?.group && !concurrencyGroupDeduplicatesRuns(j.concurrency.group)));
      const reason = hasUniqueGroup
        ? 'defines a concurrency group keyed on a unique per-run/per-commit token (such as github.run_id or github.sha), so stale runs never cancel'
        : hasAnyConcurrency
          ? 'defines concurrency without enabling cancel-in-progress for pull requests'
          : 'triggers on pull_request without a concurrency block';
      findings.push({
        id: 'CI-06',
        fingerprint: `CI-06:${wf.file}:workflow`,
        severity: 'high',
        status: 'open',
        category: 'concurrency',
        title: `Missing PR cancel-in-progress concurrency in "${wf.file}"`,
        file: wf.file,
        key_path: hasAnyConcurrency ? 'concurrency' : 'on',
        line: wf.lineMap.get(hasAnyConcurrency ? 'concurrency' : 'on') ?? 1,
        evidence: `Workflow "${wf.name ?? wf.file}" ${reason}.`,
        recommendation: recommendedConcurrencySnippet(needsDynamic, prEvents),
      });
    } else if (pushKind === 'branchless' || pushKind === 'feature_branches') {
      findings.push({
        id: 'CI-06',
        fingerprint: `CI-06:${wf.file}:workflow:push`,
        severity: 'medium',
        status: 'open',
        category: 'concurrency',
        title: `Branch push workflow lacks concurrency cancellation in "${wf.file}"`,
        file: wf.file,
        key_path: hasAnyConcurrency ? 'concurrency' : 'on',
        line: wf.lineMap.get(hasAnyConcurrency ? 'concurrency' : 'on') ?? 1,
        evidence: `Workflow "${wf.name ?? wf.file}" triggers on ${pushKind === 'branchless' ? 'unfiltered branch pushes' : 'feature branch pushes'} without cancel-in-progress.`,
        recommendation: 'Add concurrency scoped by ref with cancel-in-progress: ${{ github.ref != \'refs/heads/main\' }} so non-main branch pushes cancel superseded runs safely.',
      });
    }
  }

  return {
    summary: {
      id: 'CI-06',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
    },
    findings,
  };
}
