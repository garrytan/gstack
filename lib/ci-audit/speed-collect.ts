import * as path from 'node:path';
import {
  GitHubActionsHistoryClient,
  collectJobsForRuns,
  formatUtcSecond,
  isDeadlineTruncated,
  jobAttemptCacheKey,
  normalizeRun,
  type HistoryDiskCache,
  type HistoryJob,
  type HistoryRun,
  type HistoryTransport,
  type HistoryWorkflow,
} from '../github-actions-history';
import { assertEnvelopeArrayField, parseEpochMs } from '../github-actions-normalize';
import { inferLocalOriginRepo } from './github';
import { expectedAttemptCalls } from './sampling';
import { discoverWorktreeSources, type DiscoveredSources } from './sources';
import { CiAuditError, type RepoVisibility, type SpeedApiCalls, type UncoveredRangeSummary } from './types';
import { parseWorkflowYaml, type ParsedWorkflow } from './yaml';

export const REPO_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const GITHUB_PAGE_SIZE = 100;
const GITHUB_MAX_PAGES_PER_QUERY = 10;
const DEFAULT_SPEED_MAX_LIST_CALLS = 20;
const DEFAULT_SPEED_TARGET_RUNS = 100;
const DEFAULT_SPEED_DAYS = 14;
const TOP_CRITICAL_WORKFLOWS = 3;

function invalidRepo(): never {
  throw new CiAuditError(
    'CI_AUDIT_USAGE',
    2,
    'Invalid --repo value (expected GitHub owner/name matching [A-Za-z0-9-]+/[A-Za-z0-9._-]+, with no "." or ".." segment and no "?", "#", "%", whitespace or control character).',
    '--repo',
    { side_effect: 'none', cache_reuse: false, retry_advice: 'Pass --repo owner/name with a valid GitHub repository slug.' },
  );
}

/**
 * Reject anything in a repo name that would change which REST URL it addresses: "." and ".."
 * path segments (owner/.. would address /repos; a backslash is a path separator to URL parsers),
 * and "?", "#", "%", whitespace or control characters (a query string, a fragment, an encoded
 * dot segment). Runs before a repo name reaches a REST URL or cache key.
 */
export function rejectRepoDotSegments(raw: string): string {
  const trimmed = raw.trim();
  if (/[\s\x00-\x1f\x7f?#%]/.test(trimmed)) invalidRepo();
  if (trimmed.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) invalidRepo();
  return trimmed;
}

/** Strictly validate owner/repo before any REST URL interpolation or cache lookup. */
export function validateRepoSlug(raw: string): string {
  const trimmed = rejectRepoDotSegments(raw);
  if (!REPO_SLUG_RE.test(trimmed)) invalidRepo();
  return trimmed;
}

export interface WorkflowCandidate {
  id?: number;
  path: string;
  name: string;
}

/**
 * Resolve --workflow <name|path> before fetching runs:
 * exact path wins, else unique basename, else unique case-insensitive display name.
 * Exits 2 listing available workflows on 0 matches or ambiguous duplicate names.
 */
export function resolveWorkflowFilter(
  requested: string,
  localWorkflows: ParsedWorkflow[],
  remoteWorkflows: HistoryWorkflow[],
): WorkflowCandidate {
  const q = requested.trim();
  const byPath = new Map<string, WorkflowCandidate>();
  for (const wf of remoteWorkflows) {
    if (wf.state === 'deleted' || !wf.path) continue;
    byPath.set(wf.path, { id: wf.id, path: wf.path, name: wf.name || path.posix.basename(wf.path) });
  }
  for (const wf of localWorkflows) {
    const existing = byPath.get(wf.file);
    byPath.set(wf.file, {
      id: existing?.id,
      path: wf.file,
      name: wf.name || existing?.name || path.posix.basename(wf.file),
    });
  }
  const all = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const availableList = all.slice(0, 12).map((w) => `${w.path} ("${w.name}")`).join(', ');
  const availNote = all.length > 0 ? ` Available: ${availableList}${all.length > 12 ? ` (+${all.length - 12} more)` : ''}.` : ' No workflows discovered.';

  const exactPath = all.find((w) => w.path === q || w.path.toLowerCase() === q.toLowerCase());
  if (exactPath) return exactPath;

  const qLow = q.toLowerCase();
  const byBase = all.filter((w) => {
    const base = path.posix.basename(w.path).toLowerCase();
    const stem = base.replace(/\.ya?ml$/i, '');
    return base === qLow || stem === qLow;
  });
  if (byBase.length === 1) return byBase[0]!;
  if (byBase.length > 1) {
    throw new CiAuditError(
      'CI_AUDIT_USAGE',
      2,
      `Ambiguous --workflow match; pass an exact workflow path. Matches: ${byBase.map((w) => w.path).join(', ')}.`,
      '--workflow',
      { side_effect: 'none', cache_reuse: false, retry_advice: 'Pass the full .github/workflows/<file>.yml path.' },
    );
  }

  const byName = all.filter((w) => w.name.toLowerCase() === qLow);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new CiAuditError(
      'CI_AUDIT_USAGE',
      2,
      `Ambiguous --workflow display name matches multiple files (${byName.map((w) => w.path).join(', ')}); pass the exact workflow path.`,
      '--workflow',
      { side_effect: 'none', cache_reuse: false, retry_advice: 'Pass the exact .github/workflows/<file>.yml path.' },
    );
  }

  throw new CiAuditError(
    'CI_AUDIT_USAGE',
    2,
    `No workflow matched --workflow.${availNote}`,
    '--workflow',
    { side_effect: 'none', cache_reuse: false, retry_advice: 'Re-run with one of the listed workflow paths.' },
  );
}

interface BoundedListResult {
  runs: HistoryRun[];
  listCallsUsed: number;
  truncated: boolean;
  truncationFlags: string[];
  uncoveredRanges: UncoveredRangeSummary[];
}

/**
 * List recent completed runs respecting GitHub's 10-page / 1,000-result cap:
 * never requests page > 10; if more runs are needed within maxListCalls, slices
 * backward using created=start..oldestCreatedMinus1s with run.id deduplication.
 */
export async function collectRecentRunsBounded(
  transport: HistoryTransport,
  opts: {
    repo: string;
    endpointBase: string;
    workflowPathHint: string;
    event?: string;
    startIso: string;
    endIso: string;
    targetRuns: number;
    maxListCalls: number;
    deadlineMs: number;
    runFilter?: (run: HistoryRun) => boolean;
    /** Which kept runs count toward targetRuns (default: all). Uncounted runs are still returned. */
    countsTowardTarget?: (run: HistoryRun) => boolean;
    nowMs: () => number;
  },
): Promise<BoundedListResult> {
  const deduped = new Map<number, HistoryRun>();
  const counted = new Set<number>();
  const truncationFlags = new Set<string>();
  const uncoveredRanges: UncoveredRangeSummary[] = [];
  let listCallsUsed = 0;

  const startSec = Math.floor(Date.parse(opts.startIso) / 1000);
  let sliceEndSec = Math.floor(Date.parse(opts.endIso) / 1000);
  if (!Number.isFinite(startSec) || !Number.isFinite(sliceEndSec) || sliceEndSec < startSec) {
    return { runs: [], listCallsUsed: 0, truncated: false, truncationFlags: [], uncoveredRanges: [] };
  }

  while (sliceEndSec >= startSec && counted.size < opts.targetRuns) {
    const sliceEndIso = formatUtcSecond(sliceEndSec);
    const createdQ = encodeURIComponent(`${opts.startIso}..${sliceEndIso}`);
    const eventQ = opts.event ? `&event=${encodeURIComponent(opts.event)}` : '';
    const queryBase = `${opts.endpointBase}?per_page=${GITHUB_PAGE_SIZE}${eventQ}&created=${createdQ}`;

    let oldestSeenSec = Number.POSITIVE_INFINITY;
    let reachedEndOfSlice = false;
    let aborted = false;

    for (let page = 1; page <= GITHUB_MAX_PAGES_PER_QUERY; page++) {
      if (counted.size >= opts.targetRuns) break;
      if (opts.nowMs() >= opts.deadlineMs) {
        truncationFlags.add('--deadline-s');
        uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPathHint, start_iso: opts.startIso, end_iso: sliceEndIso, reason: 'deadline' });
        aborted = true;
        break;
      }
      if (listCallsUsed >= opts.maxListCalls) {
        truncationFlags.add('--max-list-calls');
        uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPathHint, start_iso: opts.startIso, end_iso: sliceEndIso, reason: 'list_call_cap' });
        aborted = true;
        break;
      }

      listCallsUsed++;
      const reqPath = `${queryBase}&page=${page}`;
      let res;
      try {
        res = await transport.getJson(reqPath);
      } catch (err) {
        if (isDeadlineTruncated(err)) {
          truncationFlags.add('--deadline-s');
          uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPathHint, start_iso: opts.startIso, end_iso: sliceEndIso, reason: 'deadline' });
          aborted = true;
          break;
        }
        throw err;
      }
      if (res.status < 200 || res.status >= 300) {
        throw new CiAuditError(
          'CI_AUDIT_GH_API_ERROR',
          3,
          `GitHub API GET /${reqPath} returned HTTP ${res.status}.`,
        );
      }
      const rawRuns = assertEnvelopeArrayField(res.data, 'workflow_runs', reqPath);
      for (const r of rawRuns) {
        const norm = normalizeRun(r, opts.workflowPathHint);
        if (!Number.isFinite(norm.id)) continue;
        const cMs = parseEpochMs(norm.created_at);
        if (cMs !== null) {
          const sec = Math.floor(cMs / 1000);
          if (sec < oldestSeenSec) oldestSeenSec = sec;
        }
        if (opts.runFilter && !opts.runFilter(norm)) continue;
        deduped.set(norm.id, norm);
        if (!opts.countsTowardTarget || opts.countsTowardTarget(norm)) counted.add(norm.id);
      }
      if (rawRuns.length < GITHUB_PAGE_SIZE) {
        reachedEndOfSlice = true;
        break;
      }
    }

    if (aborted || reachedEndOfSlice || counted.size >= opts.targetRuns) break;
    if (!Number.isFinite(oldestSeenSec)) break;
    // Overlap the oldest seen second (deduped by run.id) so runs tied at the 1,000-run boundary are never dropped,
    // down to and including the window's first second. If an entire 10-page slice collapsed into one second,
    // record an honest uncovered range rather than silently skipping.
    const nextSliceEndSec = Math.max(oldestSeenSec, startSec);
    if (nextSliceEndSec >= sliceEndSec) {
      truncationFlags.add('--max-list-calls');
      uncoveredRanges.push({
        repo: opts.repo,
        workflow: opts.workflowPathHint,
        start_iso: opts.startIso,
        end_iso: sliceEndIso,
        reason: 'list_call_cap',
      });
      break;
    }
    sliceEndSec = nextSliceEndSec;
  }

  const runs = [...deduped.values()].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  return {
    runs,
    listCallsUsed,
    truncated: uncoveredRanges.length > 0,
    truncationFlags: [...truncationFlags].sort(),
    uncoveredRanges,
  };
}

function runElapsedSeconds(run: HistoryRun): number {
  const s = parseEpochMs(run.run_started_at) ?? parseEpochMs(run.created_at);
  const e = parseEpochMs(run.updated_at);
  if (s === null || e === null || e <= s) return 0;
  return (e - s) / 1000;
}

/** True when a workflow path matches any entry in speed.ignore_workflows (exact path or basename, case-insensitive). */
export function isWorkflowIgnored(workflowPath: string, ignoreWorkflows?: readonly string[]): boolean {
  if (!ignoreWorkflows || ignoreWorkflows.length === 0) return false;
  const full = workflowPath.toLowerCase();
  const base = path.posix.basename(workflowPath).toLowerCase();
  for (const raw of ignoreWorkflows) {
    const norm = raw.trim().toLowerCase();
    if (norm && (norm === full || norm === base)) return true;
  }
  return false;
}

function isCompletedRun(r: HistoryRun): boolean {
  return !r.status || r.status === 'completed';
}

function selectTwoPhaseRuns(
  allPrRuns: HistoryRun[],
  targetRuns: number,
  ignoredWorkflows: readonly string[],
): { selectedRuns: HistoryRun[]; focusedWorkflows: string[]; commitPhaseRuns: HistoryRun[] } {
  const filtered = allPrRuns.filter((r) => !isWorkflowIgnored(r.workflow_path, ignoredWorkflows));
  if (filtered.length === 0) {
    return { selectedRuns: [], focusedWorkflows: [], commitPhaseRuns: [] };
  }
  const completed = filtered.filter(isCompletedRun);
  if (completed.length === 0) {
    return { selectedRuns: [], focusedWorkflows: [], commitPhaseRuns: filtered };
  }

  const byWf = new Map<string, HistoryRun[]>();
  for (const r of completed) {
    const arr = byWf.get(r.workflow_path) ?? [];
    arr.push(r);
    byWf.set(r.workflow_path, arr);
  }

  // If all matching completed runs already fit inside targetRuns, profile every PR workflow without dropping any.
  if (completed.length <= targetRuns) {
    return {
      selectedRuns: completed,
      focusedWorkflows: [...byWf.keys()].sort(),
      commitPhaseRuns: filtered,
    };
  }

  // Rank PR workflows by critical-path impact: median elapsed duration of green runs weighted by frequency.
  const rankedWfs = [...byWf.entries()].map(([wfPath, runs]) => {
    const green = runs.filter((r) => r.conclusion === 'success');
    const basis = green.length > 0 ? green : runs;
    const durs = basis.map(runElapsedSeconds).sort((a, b) => a - b);
    const median = durs[Math.floor(durs.length / 2)] ?? 0;
    const p95 = durs[Math.max(0, Math.ceil(0.95 * durs.length) - 1)] ?? median;
    return { wfPath, runs, score: p95 * 0.6 + median * 0.4 + Math.min(runs.length, 30) * 0.1 };
  }).sort((a, b) => b.score - a.score || a.wfPath.localeCompare(b.wfPath));

  const chosen = rankedWfs.slice(0, TOP_CRITICAL_WORKFLOWS);
  const selectedRuns: HistoryRun[] = [];
  let remainingBudget = targetRuns;

  for (let i = 0; i < chosen.length && remainingBudget > 0; i++) {
    const entry = chosen[i]!;
    const share = i === 0
      ? Math.min(entry.runs.length, Math.max(Math.ceil(remainingBudget * 0.6), remainingBudget - (chosen.length - 1) * 15))
      : Math.min(entry.runs.length, Math.ceil(remainingBudget / (chosen.length - i)));
    const sortedRuns = [...entry.runs].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
    const picked = sortedRuns.slice(0, Math.max(1, Math.min(share, remainingBudget)));
    selectedRuns.push(...picked);
    remainingBudget -= picked.length;
  }

  return {
    selectedRuns,
    focusedWorkflows: chosen.map((c) => c.wfPath),
    commitPhaseRuns: filtered,
  };
}

export interface CollectSpeedOptions {
  repo?: string;
  repoRoot: string;
  workflowFilter?: string;
  days?: number;
  targetRuns?: number;
  maxListCalls?: number;
  maxJobCalls?: number;
  deadlineMs: number;
  cache?: HistoryDiskCache | null;
  forceRemote?: boolean;
  ignoreWorkflows?: string[];
  client: GitHubActionsHistoryClient;
  nowMs?: () => number;
  onProgress?: (line: string) => void;
}

export interface CollectedSpeedData {
  repo: string;
  visibility: RepoVisibility;
  localCheckout: boolean;
  sources: DiscoveredSources;
  workflows: HistoryWorkflow[];
  windowStart: string;
  windowEnd: string;
  phase1Runs: HistoryRun[];
  selectedRuns: HistoryRun[];
  focusedWorkflows: string[];
  jobsByRunAttempt: Map<string, HistoryJob[]>;
  fetchedRunIds: Set<number>;
  apiCalls: SpeedApiCalls;
  coverage: 'exact' | 'lower_bound';
  truncated: boolean;
  uncoveredRanges: UncoveredRangeSummary[];
  truncationFlags: string[];
  matchedWorkflow?: WorkflowCandidate;
}

async function discoverSpeedSources(
  client: GitHubActionsHistoryClient,
  repo: string,
  repoRoot: string,
  defaultBranch: string,
  localCheckout: boolean,
): Promise<{ sources: DiscoveredSources; remoteWorkflowCalls: number }> {
  if (localCheckout) {
    return { sources: discoverWorktreeSources(repoRoot), remoteWorkflowCalls: 0 };
  }
  const rawFiles = await client.fetchRemoteWorkflowRawFiles(repo, defaultBranch);
  const parsed: ParsedWorkflow[] = [];
  const failed: Array<{ file: string; error: string }> = [];
  for (const f of rawFiles) {
    if (f.error || f.content === undefined) {
      failed.push({ file: f.relPath, error: f.error ?? 'empty remote workflow' });
      continue;
    }
    try { parsed.push(parseWorkflowYaml(f.relPath, f.content)); }
    catch (err) { failed.push({ file: f.relPath, error: (err as Error).message }); }
  }
  return {
    sources: { workflows: parsed, workflowsDiscovered: rawFiles.length, workflowsFailed: failed, scriptFiles: [], skippedScripts: [] },
    remoteWorkflowCalls: 1 + rawFiles.length,
  };
}

async function listPhase1Runs(p: {
  transport: HistoryTransport;
  repo: string;
  sources: DiscoveredSources;
  matchedWorkflow?: WorkflowCandidate;
  windowStart: string;
  windowEnd: string;
  targetRuns: number;
  maxListCalls: number;
  deadlineMs: number;
  ignoreWorkflows?: string[];
  nowMs: () => number;
}) {
  let totalListCalls = 0;
  const uncoveredRanges: UncoveredRangeSummary[] = [];
  const truncationFlags = new Set<string>();

  if (p.matchedWorkflow) {
    const wfIdOrFile = p.matchedWorkflow.id ?? path.posix.basename(p.matchedWorkflow.path);
    // --workflow narrows which workflow is profiled, never which events: a workflow with no PR runs has nothing to report.
    const isPrEvent = (r: HistoryRun) => r.event === 'pull_request' || r.event === 'pull_request_target' || r.event === 'merge_group';
    const listRes = await collectRecentRunsBounded(p.transport, {
      repo: p.repo,
      endpointBase: `repos/${p.repo}/actions/workflows/${encodeURIComponent(String(wfIdOrFile))}/runs`,
      workflowPathHint: p.matchedWorkflow.path,
      startIso: p.windowStart,
      endIso: p.windowEnd,
      targetRuns: p.targetRuns,
      maxListCalls: p.maxListCalls,
      deadlineMs: p.deadlineMs,
      runFilter: isPrEvent,
      countsTowardTarget: isCompletedRun,
      nowMs: p.nowMs,
    });
    totalListCalls += listRes.listCallsUsed;
    uncoveredRanges.push(...listRes.uncoveredRanges);
    for (const f of listRes.truncationFlags) truncationFlags.add(f);
    const phase1Runs = listRes.runs;
    const selectedRuns = phase1Runs.filter(isCompletedRun).slice(0, p.targetRuns);
    return { phase1Runs, selectedRuns, focusedWorkflows: [p.matchedWorkflow.path], totalListCalls, uncoveredRanges, truncationFlags };
  }

  const eventsToFetch = new Set<string>(['pull_request']);
  for (const wf of p.sources.workflows) {
    if ('pull_request_target' in wf.triggers) eventsToFetch.add('pull_request_target');
    if ('merge_group' in wf.triggers) eventsToFetch.add('merge_group');
  }
  const dedupPhase1 = new Map<number, HistoryRun>();
  let remList = p.maxListCalls;
  for (const ev of eventsToFetch) {
    if (remList <= 0) {
      truncationFlags.add('--max-list-calls');
      uncoveredRanges.push({
        repo: p.repo,
        workflow: `* (${ev})`,
        start_iso: p.windowStart,
        end_iso: p.windowEnd,
        reason: 'list_call_cap',
      });
      continue;
    }
    const evTarget = ev === 'pull_request' ? Math.max(p.targetRuns * 4, 300) : Math.max(p.targetRuns, 100);
    const listRes = await collectRecentRunsBounded(p.transport, {
      repo: p.repo,
      endpointBase: `repos/${p.repo}/actions/runs`,
      workflowPathHint: `* (${ev})`,
      event: ev,
      startIso: p.windowStart,
      endIso: p.windowEnd,
      targetRuns: evTarget,
      maxListCalls: remList,
      deadlineMs: p.deadlineMs,
      countsTowardTarget: isCompletedRun,
      nowMs: p.nowMs,
    });
    totalListCalls += listRes.listCallsUsed;
    remList = Math.max(0, remList - listRes.listCallsUsed);
    for (const r of listRes.runs) dedupPhase1.set(r.id, r);
    uncoveredRanges.push(...listRes.uncoveredRanges);
    for (const f of listRes.truncationFlags) truncationFlags.add(f);
  }
  const phase2 = selectTwoPhaseRuns([...dedupPhase1.values()], p.targetRuns, p.ignoreWorkflows ?? []);
  return { phase1Runs: phase2.commitPhaseRuns, selectedRuns: phase2.selectedRuns, focusedWorkflows: phase2.focusedWorkflows, totalListCalls, uncoveredRanges, truncationFlags };
}

function assertSpeedRateLimitPreflight(
  transport: HistoryTransport,
  repo: string,
  selectedRuns: HistoryRun[],
  maxJobCalls: number,
  cache: HistoryDiskCache | null | undefined,
  nowMs: number,
): number {
  let uncachedAttemptEstimate = 0;
  for (const run of selectedRuns) {
    // speed profiles attempt 1 only (matching maxAttempts: 1 below), never wasting API budget on unread reruns.
    const cached = Boolean(cache && run.status === 'completed' && cache.has(repo, jobAttemptCacheKey(run.id, 1), nowMs));
    if (!cached) uncachedAttemptEstimate++;
  }
  const plannedCalls = Math.min(uncachedAttemptEstimate, maxJobCalls) + 4;
  const snap = transport.getRateLimitSnapshot?.();
  // A fully cached profile makes no job calls, so a low remaining budget cannot block it.
  if (uncachedAttemptEstimate > 0 && snap && snap.remaining !== null && snap.remaining < plannedCalls) {
    const resetIso = snap.resetAtMs ? new Date(snap.resetAtMs).toISOString() : null;
    const resetNote = resetIso ? ` (resets at ${resetIso})` : '';
    throw new CiAuditError(
      'CI_AUDIT_RATE_LIMIT_LOW',
      3,
      `Remaining GitHub API rate limit (${snap.remaining}) is below planned uncached speed calls (${plannedCalls})${resetNote}. Retry once after reset (cached v2 job pages are reused) or narrow with --runs 50 --workflow <path>.`,
      'rate_limit',
      {
        side_effect: 'none',
        cache_reuse: true,
        budget_remaining: snap.remaining,
        budget_planned: plannedCalls,
        reset_at: resetIso,
        retry_advice: 'Wait for reset and retry once, or pass --runs 50 --workflow <path>.',
      },
    );
  }
  return uncachedAttemptEstimate;
}

/** Two-phase head_sha PR collector for `gstack-ci-audit speed`. */
export async function collectSpeedData(opts: CollectSpeedOptions): Promise<CollectedSpeedData> {
  const nowMsFn = opts.nowMs ?? (() => Date.now());
  const localOrigin = inferLocalOriginRepo(opts.repoRoot);
  const rawRepo = opts.repo?.trim() || localOrigin;
  if (!rawRepo) {
    throw new CiAuditError(
      'CI_AUDIT_USAGE',
      2,
      'Could not infer GitHub owner/repo from git remote origin; pass --repo owner/name.',
      '--repo',
      { side_effect: 'none', cache_reuse: false, retry_advice: 'Pass --repo owner/name.' },
    );
  }
  const repo = validateRepoSlug(rawRepo);
  const localCheckout = !opts.forceRemote && Boolean(localOrigin && localOrigin.toLowerCase() === repo.toLowerCase());
  const days = opts.days ?? DEFAULT_SPEED_DAYS;
  const targetRuns = opts.targetRuns ?? DEFAULT_SPEED_TARGET_RUNS;
  const maxListCalls = opts.maxListCalls ?? DEFAULT_SPEED_MAX_LIST_CALLS;
  const maxJobCalls = opts.maxJobCalls ?? Math.max(150, Math.ceil(targetRuns * 1.5));

  const endMs = nowMsFn();
  const windowEnd = new Date(endMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const windowStart = new Date(endMs - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  opts.onProgress?.(`[speed] Discovering workflows for ${repo}...`);
  let meta: Awaited<ReturnType<GitHubActionsHistoryClient['getRepoMetadata']>>;
  let sources: DiscoveredSources;
  let remoteWorkflowCalls: number;
  let workflows: HistoryWorkflow[];
  try {
    meta = await opts.client.getRepoMetadata(repo);
    ({ sources, remoteWorkflowCalls } = await discoverSpeedSources(opts.client, repo, opts.repoRoot, meta.defaultBranch, localCheckout));
    workflows = (await opts.client.listWorkflows(repo)).filter((w) => w.state !== 'deleted');
  } catch (err) {
    if (!isDeadlineTruncated(err)) throw err;
    // The deadline expired before any run was listed: report the whole window as uncovered so
    // --allow-partial yields an honest incomplete report, exactly as later phases do.
    return {
      repo,
      visibility: 'unknown',
      localCheckout,
      sources: localCheckout
        ? discoverWorktreeSources(opts.repoRoot)
        : { workflows: [], workflowsDiscovered: 0, workflowsFailed: [], scriptFiles: [], skippedScripts: [] },
      workflows: [],
      windowStart,
      windowEnd,
      phase1Runs: [],
      selectedRuns: [],
      focusedWorkflows: [],
      jobsByRunAttempt: new Map(),
      fetchedRunIds: new Set(),
      apiCalls: { list: 0, jobs: 0, remote_workflows: 0, cache_hits: 0 },
      coverage: 'lower_bound',
      truncated: true,
      uncoveredRanges: [{ repo, workflow: '*', start_iso: windowStart, end_iso: windowEnd, reason: 'deadline' }],
      truncationFlags: ['--deadline-s'],
    };
  }
  const matchedWorkflow = opts.workflowFilter ? resolveWorkflowFilter(opts.workflowFilter, sources.workflows, workflows) : undefined;

  const p1 = await listPhase1Runs({
    transport: opts.client.transport,
    repo,
    sources,
    matchedWorkflow,
    windowStart,
    windowEnd,
    targetRuns,
    maxListCalls,
    deadlineMs: opts.deadlineMs,
    ignoreWorkflows: opts.ignoreWorkflows,
    nowMs: nowMsFn,
  });

  const uncachedAttemptEstimate = assertSpeedRateLimitPreflight(opts.client.transport, repo, p1.selectedRuns, maxJobCalls, opts.cache, nowMsFn());
  opts.onProgress?.(`[speed] Fetching jobs for ${p1.selectedRuns.length} run(s) across ${p1.focusedWorkflows.length} workflow(s) (~${uncachedAttemptEstimate} uncached attempts)...`);

  const jobRes = await collectJobsForRuns(opts.client.transport, {
    repo,
    runs: p1.selectedRuns,
    maxJobCalls,
    maxAttempts: 1,
    deadlineMs: opts.deadlineMs,
    cache: opts.cache,
    nowMs: nowMsFn,
  });
  const uncoveredRanges = [...p1.uncoveredRanges, ...jobRes.uncoveredRanges];
  const truncationFlags = new Set([...p1.truncationFlags, ...jobRes.truncationFlags]);
  const truncated = uncoveredRanges.length > 0;

  return {
    repo,
    visibility: meta.visibility,
    localCheckout,
    sources,
    workflows,
    windowStart,
    windowEnd,
    phase1Runs: p1.phase1Runs,
    selectedRuns: p1.selectedRuns,
    focusedWorkflows: p1.focusedWorkflows,
    jobsByRunAttempt: jobRes.jobsByRunAttempt,
    fetchedRunIds: jobRes.fetchedRunIds,
    apiCalls: {
      list: p1.totalListCalls,
      jobs: jobRes.jobCallsUsed,
      remote_workflows: remoteWorkflowCalls,
      cache_hits: jobRes.cacheHits,
    },
    coverage: truncated ? 'lower_bound' : 'exact',
    truncated,
    uncoveredRanges,
    truncationFlags: [...truncationFlags].sort(),
    matchedWorkflow,
  };
}
