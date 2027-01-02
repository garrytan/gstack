import { spawnSync } from './spawn-sync';
import { HistoryDiskCache, pruneHistoryCache, type CachePruneResult } from './ci-audit/cache';
import { skippablePage, TRANSIENT } from './ci-audit/gaps';
import { CiAuditError, type RepoVisibility, type UncoveredRangeSummary } from './ci-audit/types';
import {
  assertEnvelopeArrayField,
  jobAttemptCacheKey,
  normalizeJob,
  normalizeRun,
  summarizeSafeHttpErrorBody,
  type HistoryJobStep,
  type NormalizedJob,
  type NormalizedRun,
} from './github-actions-normalize';

export {
  HistoryDiskCache,
  pruneHistoryCache,
  jobAttemptCacheKey,
  normalizeJob,
  normalizeRun,
  type CachePruneResult,
  type HistoryJobStep,
};

export interface HistoryWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

export type HistoryRun = NormalizedRun;
export type HistoryJob = NormalizedJob;

export interface HistoryPullRequest {
  number: number;
  merged_at: string;
  merge_commit_sha: string | null;
  head_ref: string;
  head_repo_full_name: string;
  base_ref: string;
}

export interface HistoryCacheEntry {
  id: number;
  key: string;
  size_in_bytes: number;
  created_at: string;
  last_accessed_at: string;
}

export interface TransportResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
  requestId?: string;
}

export interface HistoryTransport {
  getJson(apiPath: string, opts?: { timeoutMs?: number }): Promise<TransportResponse>;
  /** A job log as text, or null when GitHub no longer has it or it is larger than maxBytes. */
  getText?(apiPath: string, opts?: { maxBytes?: number }): Promise<string | null>;
  getRateLimitSnapshot?(): { remaining: number | null; resetAtMs: number | null };
}

export interface CollectRunsOptions {
  repo: string;
  workflowId: number | string;
  workflowPath: string;
  startIso: string;
  endIso: string;
  maxListCalls: number;
  deadlineMs: number;
  nowMs?: () => number;
}

export interface CollectRunsResult {
  runs: HistoryRun[];
  coverage: 'exact' | 'lower_bound';
  truncated: boolean;
  listCallsUsed: number;
  uncoveredRanges: UncoveredRangeSummary[];
  truncationFlags: string[];
}

export interface CollectJobsOptions {
  repo: string;
  runs: HistoryRun[];
  maxJobCalls: number;
  deadlineMs: number;
  concurrency?: number;
  cache?: HistoryDiskCache | null;
  maxAttempts?: number;
  nowMs?: () => number;
}

export interface CollectJobsResult {
  jobsByRunAttempt: Map<string, HistoryJob[]>;
  fetchedRunIds: Set<number>;
  coverage: 'exact' | 'lower_bound';
  truncated: boolean;
  jobCallsUsed: number;
  cacheHits: number;
  uncoveredRanges: UncoveredRangeSummary[];
  truncationFlags: string[];
}

const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_PER_REQ_TIMEOUT_MS = 15_000;
const GITHUB_PAGE_SIZE = 100;
const GITHUB_MAX_RESULTS_PER_QUERY = 1000;
const GITHUB_MAX_PAGES_PER_QUERY = 10;
const DEFAULT_CONCURRENCY = 6;

export function formatUtcSecond(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function parseRetryAfterMs(headers: Record<string, string>, nowMs: number): number | null {
  const retryAfter = headers['retry-after'];
  if (retryAfter) {
    const secs = Number(retryAfter.trim());
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) return Math.max(0, Math.min(parsedDate - nowMs, 60_000));
  }
  const reset = headers['x-ratelimit-reset'];
  if (reset) {
    const resetSec = Number(reset.trim());
    if (Number.isFinite(resetSec)) {
      const waitMs = resetSec * 1000 - nowMs;
      if (waitMs > 0 && waitMs <= 60_000) return waitMs;
    }
  }
  return null;
}

/** Resolve GitHub token from explicit option, GH_TOKEN, GITHUB_TOKEN, or gh CLI auth. */
export function resolveGitHubToken(explicitToken?: string): string {
  const envToken = explicitToken?.trim()
    || process.env.GH_TOKEN?.trim()
    || process.env.GITHUB_TOKEN?.trim();
  if (envToken) return envToken;

  const res = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 10_000 });
  if (res.error) {
    const errCode = (res.error as NodeJS.ErrnoException).code;
    if (errCode === 'ENOENT') {
      throw new CiAuditError('CI_AUDIT_GH_MISSING', 3, 'Neither GH_TOKEN nor the GitHub CLI (gh) is available. Install gh or run export GH_TOKEN=... with read-only actions and contents access.');
    }
    throw new CiAuditError('CI_AUDIT_GH_UNAUTHENTICATED', 3, `Failed to read token from gh CLI (${res.error.message}). Run gh auth login or export GH_TOKEN=....`);
  }
  const token = (res.stdout ?? '').trim();
  if (res.status !== 0 || !token) {
    throw new CiAuditError('CI_AUDIT_GH_UNAUTHENTICATED', 3, 'GitHub API authentication is missing or expired. Run gh auth login or set export GH_TOKEN=... with read-only actions and contents access.');
  }
  return token;
}

export interface FetchTransportOptions {
  token?: string;
  apiBaseUrl?: string;
  perRequestTimeoutMs?: number;
  deadlineMs?: number;
  maxRetries?: number;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetchFn?: typeof fetch;
}

/** GET-only HTTP/2 fetch() GitHub REST transport honoring Retry-After, rate-limit headers, and deadlines. */
export class FetchGitHubTransport implements HistoryTransport {
  private readonly token: string;
  private readonly apiBaseUrl: string;
  private readonly perRequestTimeoutMs: number;
  private readonly deadlineMs: number;
  private readonly maxRetries: number;
  private readonly nowMs: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly fetchFn: typeof fetch;
  private remaining: number | null = null;
  private resetAtMs: number | null = null;

  constructor(opts: FetchTransportOptions = {}) {
    this.token = resolveGitHubToken(opts.token);
    this.apiBaseUrl = (opts.apiBaseUrl ?? process.env.GSTACK_CI_AUDIT_GH_API_URL ?? DEFAULT_API_BASE).replace(/\/+$/, '');
    this.perRequestTimeoutMs = opts.perRequestTimeoutMs ?? DEFAULT_PER_REQ_TIMEOUT_MS;
    this.deadlineMs = opts.deadlineMs ?? (Date.now() + 120_000);
    this.maxRetries = opts.maxRetries ?? 2;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  getRateLimitSnapshot(): { remaining: number | null; resetAtMs: number | null } {
    return { remaining: this.remaining, resetAtMs: this.resetAtMs };
  }

  async getJson(apiPath: string, opts?: { timeoutMs?: number }): Promise<TransportResponse> {
    const cleanPath = apiPath.replace(/^\/+/, '');
    const url = `${this.apiBaseUrl}/${cleanPath}`;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const remainingDeadline = this.deadlineMs - this.nowMs();
      if (remainingDeadline <= 0) {
        throw new CiAuditError('CI_AUDIT_TRUNCATED', 4, 'GitHub API collection reached --deadline-s before finishing; raise --deadline-s or pass --allow-partial.', '--deadline-s');
      }
      const timeoutMs = Math.max(250, Math.min(opts?.timeoutMs ?? this.perRequestTimeoutMs, remainingDeadline));
      let res: Response;
      let text: string;
      try {
        res = await this.fetchFn(url, {
          method: 'GET',
          headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${this.token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'gstack-ci-audit' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
      } catch (err) {
        const errName = (err as Error)?.name ?? '';
        const deadlineHit = this.nowMs() >= this.deadlineMs
          || ((errName === 'TimeoutError' || errName === 'AbortError') && this.nowMs() + 250 >= this.deadlineMs);
        if (deadlineHit) {
          throw new CiAuditError('CI_AUDIT_TRUNCATED', 4, 'GitHub API collection reached --deadline-s mid-request; raise --deadline-s or pass --allow-partial.', '--deadline-s');
        }
        if (attempt < this.maxRetries && this.nowMs() + 1000 < this.deadlineMs) {
          await this.sleepFn(Math.min(500 * (attempt + 1), Math.max(0, this.deadlineMs - this.nowMs())));
          continue;
        }
        throw new CiAuditError('CI_AUDIT_GH_API_ERROR', 3, `GitHub API GET /${cleanPath} failed (${(err as Error).message}); any previously cached pages remain reusable on retry.`, TRANSIENT);
      }

      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      const requestId = headers['x-github-request-id'];
      const remHdr = Number(headers['x-ratelimit-remaining']);
      if (Number.isFinite(remHdr)) this.remaining = remHdr;
      const rstHdr = Number(headers['x-ratelimit-reset']);
      if (Number.isFinite(rstHdr)) this.resetAtMs = rstHdr * 1000;
      let data: unknown = null;
      let jsonParseFailed = false;
      if (text.trim()) {
        try { data = JSON.parse(text); } catch { jsonParseFailed = true; data = null; }
      }

      if (res.status >= 200 && res.status < 300) {
        if (jsonParseFailed) {
          const reqTag = requestId ? ` (X-GitHub-Request-Id: ${requestId})` : '';
          throw new CiAuditError(
            'CI_AUDIT_GH_API_ERROR',
            3,
            `GitHub API GET /${cleanPath} returned a non-JSON HTTP ${res.status} response${reqTag}; refusing to cache or treat as empty.`,
          );
        }
        return { status: res.status, data, headers, requestId };
      }

      const isRateLimit = res.status === 429 || (res.status === 403 && (this.remaining === 0 || /rate limit|secondary rate/i.test(text)));
      const isRetryable = isRateLimit || (res.status >= 500 && res.status <= 599);

      if (isRetryable && attempt < this.maxRetries) {
        const waitMs = parseRetryAfterMs(headers, this.nowMs()) ?? (500 * (attempt + 1));
        if (this.nowMs() + waitMs < this.deadlineMs) {
          await this.sleepFn(waitMs);
          continue;
        }
      }

      this.throwClassifiedHttpError(res.status, cleanPath, requestId, text, isRateLimit);
    }

    throw new CiAuditError('CI_AUDIT_GH_API_ERROR', 3, `GitHub API GET /${cleanPath} exhausted retries.`);
  }

  async getText(apiPath: string, opts?: { maxBytes?: number }): Promise<string | null> {
    const maxBytes = opts?.maxBytes ?? 64 * 1024 * 1024;
    const timeoutMs = Math.max(250, Math.min(60_000, this.deadlineMs - this.nowMs()));
    try {
      let res = await this.fetchFn(`${this.apiBaseUrl}/${apiPath.replace(/^\/+/, '')}`, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${this.token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'gstack-ci-audit' },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const next = res.headers.get('location');
      // The log itself lives on a storage host behind a signed link: never send it the GitHub token.
      if (res.status >= 300 && res.status < 400 && next) res = await this.fetchFn(next, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok || Number(res.headers.get('content-length') ?? 0) > maxBytes) return null;
      const text = await res.text();
      return text.length > maxBytes ? null : text;
    } catch {
      return null;
    }
  }

  private throwClassifiedHttpError(
    status: number,
    cleanPath: string,
    requestId: string | undefined,
    bodyText: string,
    isRateLimit: boolean,
  ): never {
    const reqTag = requestId ? ` (X-GitHub-Request-Id: ${requestId})` : '';
    if (status === 401) {
      throw new CiAuditError(
        'CI_AUDIT_GH_UNAUTHENTICATED',
        3,
        `GitHub API returned HTTP 401${reqTag}. Refresh credentials with gh auth login or export GH_TOKEN=..., then rerun.`,
      );
    }
    if (isRateLimit) {
      const resetNote = this.resetAtMs ? ` (resets at ${new Date(this.resetAtMs).toISOString()})` : '';
      throw new CiAuditError(
        'CI_AUDIT_RATE_LIMIT_LOW',
        3,
        `GitHub API rate limit hit (HTTP ${status}${reqTag})${resetNote}; cached pages remain reusable on retry.`,
      );
    }
    if (status === 404 && /^repos\/[^/]+\/[^/]+(?:$|\/actions\/(?:workflows|caches))/.test(cleanPath)) {
      const repoMatch = cleanPath.match(/^repos\/([^/]+\/[^/]+)/);
      const repoName = repoMatch ? repoMatch[1] : cleanPath;
      throw new CiAuditError(
        'CI_AUDIT_REPO_NOT_FOUND',
        3,
        `Repository "${repoName}" was not found or token lacks read access (HTTP 404${reqTag}). Verify spelling and grant actions: read + contents: read.`,
      );
    }
    const snippet = summarizeSafeHttpErrorBody(bodyText);
    throw new CiAuditError(
      'CI_AUDIT_GH_API_ERROR',
      3,
      `GitHub API GET /${cleanPath} returned HTTP ${status}${reqTag}${snippet ? `: ${snippet}` : ''}. Cached pages are preserved for retry.`,
      status >= 500 ? TRANSIENT : undefined,
    );
  }
}

export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}

/** Adaptive disjoint UTC bisection down to 1s with 2,500-clamp-safe leaf sums. */
export function isDeadlineTruncated(err: unknown): boolean {
  return err instanceof CiAuditError && err.code === 'CI_AUDIT_TRUNCATED';
}

export async function collectWorkflowRunsBisected(
  transport: HistoryTransport,
  opts: CollectRunsOptions,
): Promise<CollectRunsResult> {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const startSec = Math.floor(Date.parse(opts.startIso) / 1000);
  const endSec = Math.floor(Date.parse(opts.endIso) / 1000);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec < startSec) {
    return { runs: [], coverage: 'exact', truncated: false, listCallsUsed: 0, uncoveredRanges: [], truncationFlags: [] };
  }

  const deduped = new Map<number, HistoryRun>();
  const uncoveredRanges: UncoveredRangeSummary[] = [];
  const truncationFlags = new Set<string>();
  const stack: Array<[number, number]> = [[startSec, endSec]];
  let listCallsUsed = 0;

  while (stack.length > 0) {
    const [segStart, segEnd] = stack.pop()!;
    const segStartIso = formatUtcSecond(segStart);
    const segEndIso = formatUtcSecond(segEnd);

    if (nowMs() >= opts.deadlineMs) {
      truncationFlags.add('--deadline-s');
      uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPath, start_iso: segStartIso, end_iso: segEndIso, reason: 'deadline' });
      continue;
    }
    if (listCallsUsed >= opts.maxListCalls) {
      truncationFlags.add('--max-list-calls');
      uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPath, start_iso: segStartIso, end_iso: segEndIso, reason: 'list_call_cap' });
      continue;
    }

    const createdQ = encodeURIComponent(`${segStartIso}..${segEndIso}`);
    const baseQuery = `repos/${opts.repo}/actions/workflows/${encodeURIComponent(String(opts.workflowId))}/runs?status=completed&per_page=${GITHUB_PAGE_SIZE}&created=${createdQ}`;
    listCallsUsed++;
    let page1: TransportResponse;
    try { page1 = await transport.getJson(`${baseQuery}&page=1`); } catch (err) {
      const skip = skippablePage(err);
      if (!skip) throw err;
      truncationFlags.add(skip.flag);
      uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPath, start_iso: segStartIso, end_iso: segEndIso, reason: skip.reason });
      continue;
    }
    const runs1 = page1.status >= 200 && page1.status < 300
      ? assertEnvelopeArrayField(page1.data, 'workflow_runs', `${baseQuery}&page=1`)
      : [];
    const body1 = (page1.data ?? {}) as { total_count?: number };
    const reportedTotal = typeof body1.total_count === 'number' ? body1.total_count : runs1.length;

    if (reportedTotal > GITHUB_MAX_RESULTS_PER_QUERY && segStart < segEnd) {
      const mid = Math.floor((segStart + segEnd) / 2);
      stack.push([mid + 1, segEnd], [segStart, mid]);
      continue;
    }

    let fetchedInLeaf = 0;
    for (const r of runs1) {
      const norm = normalizeRun(r, opts.workflowPath);
      if (Number.isFinite(norm.id)) deduped.set(norm.id, norm);
      fetchedInLeaf++;
    }

    let hitCapOnPage10 = false;
    let page = 2;
    let abortedMidLeaf = false;
    while (runs1.length === GITHUB_PAGE_SIZE && page <= GITHUB_MAX_PAGES_PER_QUERY) {
      if (nowMs() >= opts.deadlineMs) {
        truncationFlags.add('--deadline-s');
        uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPath, start_iso: segStartIso, end_iso: segEndIso, reason: 'deadline', reported_total_count: reportedTotal, fetched_count: fetchedInLeaf });
        abortedMidLeaf = true;
        break;
      }
      if (listCallsUsed >= opts.maxListCalls) {
        truncationFlags.add('--max-list-calls');
        uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPath, start_iso: segStartIso, end_iso: segEndIso, reason: 'list_call_cap', reported_total_count: reportedTotal, fetched_count: fetchedInLeaf });
        abortedMidLeaf = true;
        break;
      }
      listCallsUsed++;
      let pRes: TransportResponse;
      try { pRes = await transport.getJson(`${baseQuery}&page=${page}`); } catch (err) {
        const skip = skippablePage(err);
        if (!skip) throw err;
        truncationFlags.add(skip.flag);
        uncoveredRanges.push({ repo: opts.repo, workflow: opts.workflowPath, start_iso: segStartIso, end_iso: segEndIso, reason: skip.reason, reported_total_count: reportedTotal, fetched_count: fetchedInLeaf });
        abortedMidLeaf = true;
        break;
      }
      const pRuns = pRes.status >= 200 && pRes.status < 300
        ? assertEnvelopeArrayField(pRes.data, 'workflow_runs', `${baseQuery}&page=${page}`)
        : [];
      for (const r of pRuns) {
        const norm = normalizeRun(r, opts.workflowPath);
        if (Number.isFinite(norm.id)) deduped.set(norm.id, norm);
        fetchedInLeaf++;
      }
      if (pRuns.length < GITHUB_PAGE_SIZE) break;
      if (page === GITHUB_MAX_PAGES_PER_QUERY) hitCapOnPage10 = true;
      page++;
    }

    if (abortedMidLeaf) continue;

    const overflowed = reportedTotal > GITHUB_MAX_RESULTS_PER_QUERY || (hitCapOnPage10 && reportedTotal >= GITHUB_MAX_RESULTS_PER_QUERY);
    if (overflowed) {
      if (segStart < segEnd) {
        const mid = Math.floor((segStart + segEnd) / 2);
        stack.push([mid + 1, segEnd], [segStart, mid]);
      } else {
        truncationFlags.add('unsplittable-1s-burst');
        uncoveredRanges.push({
          repo: opts.repo,
          workflow: opts.workflowPath,
          start_iso: segStartIso,
          end_iso: segEndIso,
          reason: 'unsplittable_1s_burst',
          reported_total_count: reportedTotal,
          fetched_count: fetchedInLeaf,
        });
      }
    }
  }

  const runs = [...deduped.values()].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  const truncated = uncoveredRanges.length > 0;
  return {
    runs,
    coverage: truncated ? 'lower_bound' : 'exact',
    truncated,
    listCallsUsed,
    uncoveredRanges,
    truncationFlags: [...truncationFlags].sort(),
  };
}

/** Paginate all jobs across attempts 1..run_attempt for selected runs, reusing private disk cache. */
export async function collectJobsForRuns(
  transport: HistoryTransport,
  opts: CollectJobsOptions,
): Promise<CollectJobsResult> {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const jobsByRunAttempt = new Map<string, HistoryJob[]>();
  const fetchedRunIds = new Set<number>();
  const uncoveredRanges: UncoveredRangeSummary[] = [];
  const truncationFlags = new Set<string>();
  let jobCallsUsed = 0;
  let cacheHits = 0;
  let stoppedReason: 'job_call_cap' | 'deadline' | null = null;

  await runWithConcurrency(opts.runs, opts.concurrency ?? DEFAULT_CONCURRENCY, async (run) => {
    if (stoppedReason) return;
    let runComplete = true;
    const maxAtt = opts.maxAttempts ? Math.min(run.run_attempt, opts.maxAttempts) : run.run_attempt;
    for (let attempt = 1; attempt <= maxAtt; attempt++) {
      const attemptKey = `${run.id}:${attempt}`;
      const cacheKey = jobAttemptCacheKey(run.id, attempt);
      if (run.status === 'completed' && opts.cache) {
        const cached = opts.cache.get<HistoryJob[]>(opts.repo, cacheKey, nowMs());
        if (cached) {
          cacheHits++;
          jobsByRunAttempt.set(attemptKey, cached);
          continue;
        }
      }

      const jobs: HistoryJob[] = [];
      let page = 1;
      let attemptTruncated = false;
      let failedPage = false;
      while (true) {
        if (nowMs() >= opts.deadlineMs) {
          stoppedReason = 'deadline';
          truncationFlags.add('--deadline-s');
          attemptTruncated = true;
          runComplete = false;
          break;
        }
        if (jobCallsUsed >= opts.maxJobCalls) {
          stoppedReason = 'job_call_cap';
          truncationFlags.add('--max-job-calls');
          attemptTruncated = true;
          runComplete = false;
          break;
        }
        jobCallsUsed++;
        let res: TransportResponse;
        try {
          res = await transport.getJson(`repos/${opts.repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=${GITHUB_PAGE_SIZE}&page=${page}`);
        } catch (err) {
          const skip = skippablePage(err);
          if (!skip) throw err;
          if (skip.reason === 'deadline') stoppedReason = 'deadline';
          else failedPage = true;
          truncationFlags.add(skip.flag);
          attemptTruncated = true;
          runComplete = false;
          break;
        }
        const is2xx = res.status >= 200 && res.status < 300;
        if (!is2xx) {
          attemptTruncated = true;
          runComplete = false;
          break;
        }
        const pageJobs = assertEnvelopeArrayField(
          res.data,
          'jobs',
          `repos/${opts.repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
        );
        for (const j of pageJobs) jobs.push(normalizeJob(j, run.id, attempt, run.name));
        if (pageJobs.length < GITHUB_PAGE_SIZE) break;
        page++;
      }

      if (attemptTruncated) {
        uncoveredRanges.push({
          repo: opts.repo,
          workflow: run.workflow_path,
          start_iso: run.created_at,
          end_iso: run.updated_at || run.created_at,
          reason: failedPage ? 'api_error' : stoppedReason === 'deadline' ? 'deadline' : 'job_call_cap',
        });
        break;
      }
      jobsByRunAttempt.set(attemptKey, jobs);
      if (run.status === 'completed' && opts.cache) {
        opts.cache.set(opts.repo, cacheKey, jobs, nowMs());
      }
    }
    if (runComplete) fetchedRunIds.add(run.id);
  });

  const truncated = uncoveredRanges.length > 0 || fetchedRunIds.size < opts.runs.length;
  return {
    jobsByRunAttempt,
    fetchedRunIds,
    coverage: truncated ? 'lower_bound' : 'exact',
    truncated,
    jobCallsUsed,
    cacheHits,
    uncoveredRanges,
    truncationFlags: [...truncationFlags].sort(),
  };
}

/** High-level read-only client over HistoryTransport for workflows, preflight budgets, PRs, caches, and repo metadata. */
export class GitHubActionsHistoryClient {
  constructor(readonly transport: HistoryTransport) {}

  async getRepoMetadata(repo: string): Promise<{ visibility: RepoVisibility; defaultBranch: string }> {
    const res = await this.transport.getJson(`repos/${repo}`);
    const obj = (res.data ?? {}) as { private?: boolean; visibility?: string; default_branch?: string };
    const visibility: RepoVisibility = obj.private === true || obj.visibility === 'private' || obj.visibility === 'internal'
      ? 'private'
      : obj.private === false || obj.visibility === 'public'
        ? 'public'
        : 'unknown';
    return { visibility, defaultBranch: String(obj.default_branch ?? 'main') };
  }

  async listWorkflows(repo: string, maxPages = 10): Promise<HistoryWorkflow[] & { truncated?: boolean }> {
    const out: HistoryWorkflow[] & { truncated?: boolean } = [];
    let truncated = false;
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.transport.getJson(`repos/${repo}/actions/workflows?per_page=${GITHUB_PAGE_SIZE}&page=${page}`);
      const list = res.status >= 200 && res.status < 300
        ? (assertEnvelopeArrayField(res.data, 'workflows', `repos/${repo}/actions/workflows?per_page=${GITHUB_PAGE_SIZE}&page=${page}`) as any[])
        : [];
      const body = (res.data ?? {}) as { total_count?: number };
      for (const wf of list) {
        out.push({
          id: Number(wf.id),
          name: String(wf.name ?? ''),
          path: String(wf.path ?? ''),
          state: String(wf.state ?? 'active'),
        });
      }
      if (list.length < GITHUB_PAGE_SIZE) break;
      if (page === maxPages && (typeof body.total_count !== 'number' || body.total_count > out.length)) {
        truncated = true;
      }
    }
    Object.defineProperty(out, 'truncated', { value: truncated, enumerable: false, configurable: true });
    return out;
  }

  /** Preflight per-workflow per_page=1 probe bounded by --max-list-calls and --deadline-s. */
  async preflightWorkflowCounts(
    repo: string,
    workflows: HistoryWorkflow[],
    startIso: string,
    endIso: string,
    maxJobCalls: number,
    budgetOpts?: { maxListCalls?: number; deadlineMs?: number; nowMs?: () => number },
  ): Promise<{ countsByWorkflowId: Map<number, number>; plannedCalls: number; remaining: number | null; listCallsUsed: number; truncated: boolean; truncationFlags: string[]; uncoveredRanges: UncoveredRangeSummary[] }> {
    const createdQ = encodeURIComponent(`${startIso}..${endIso}`);
    const countsByWorkflowId = new Map<number, number>();
    const truncationFlags = new Set<string>();
    const uncoveredRanges: UncoveredRangeSummary[] = [];
    const maxList = budgetOpts?.maxListCalls ?? Number.POSITIVE_INFINITY;
    const deadlineMs = budgetOpts?.deadlineMs ?? Number.POSITIVE_INFINITY;
    const nowMs = budgetOpts?.nowMs ?? (() => Date.now());
    let listCallsUsed = 0;
    let plannedListCalls = 0;
    let lastApiError: unknown = null;

    await runWithConcurrency(workflows, DEFAULT_CONCURRENCY, async (wf) => {
      if (nowMs() >= deadlineMs) { truncationFlags.add('--deadline-s'); uncoveredRanges.push({ repo, workflow: wf.path, start_iso: startIso, end_iso: endIso, reason: 'deadline' }); return; }
      if (listCallsUsed >= maxList) { truncationFlags.add('--max-list-calls'); uncoveredRanges.push({ repo, workflow: wf.path, start_iso: startIso, end_iso: endIso, reason: 'list_call_cap' }); return; }
      listCallsUsed++;
      try {
        const res = await this.transport.getJson(`repos/${repo}/actions/workflows/${wf.id}/runs?status=completed&per_page=1&created=${createdQ}`);
        const count = typeof (res.data as any)?.total_count === 'number' ? (res.data as any).total_count : 0;
        countsByWorkflowId.set(wf.id, count);
        if (count > 0) plannedListCalls += Math.max(1, Math.ceil(Math.min(count, 2500) / GITHUB_PAGE_SIZE));
      } catch (err) {
        const skip = skippablePage(err);
        if (!skip) throw err;
        if (skip.reason === 'api_error') lastApiError = err;
        truncationFlags.add(skip.flag);
        uncoveredRanges.push({ repo, workflow: wf.path, start_iso: startIso, end_iso: endIso, reason: skip.reason });
      }
    });
    if (lastApiError && countsByWorkflowId.size === 0) throw lastApiError;

    const totalDetected = [...countsByWorkflowId.values()].reduce((s, n) => s + n, 0);
    const plannedCalls = plannedListCalls + Math.min(totalDetected, maxJobCalls) + 4;
    const snap = this.transport.getRateLimitSnapshot?.();
    const remaining = snap?.remaining ?? null;
    if (remaining !== null && remaining < plannedCalls) {
      const resetNote = snap?.resetAtMs ? ` (resets at ${new Date(snap.resetAtMs).toISOString()})` : '';
      throw new CiAuditError('CI_AUDIT_RATE_LIMIT_LOW', 3, `Remaining GitHub API rate limit (${remaining}) is below planned calls (${plannedCalls})${resetNote}. Wait for reset, shorten window, or lower --max-job-calls.`);
    }
    return { countsByWorkflowId, plannedCalls, remaining, listCallsUsed, truncated: uncoveredRanges.length > 0, truncationFlags: [...truncationFlags].sort(), uncoveredRanges };
  }

  async listMergedPullRequests(
    repo: string,
    startIso: string,
    endIso: string,
    maxPages = 10,
  ): Promise<{ prs: HistoryPullRequest[]; truncated: boolean }> {
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    const prs: HistoryPullRequest[] = [];
    let truncated = false;

    for (let page = 1; page <= maxPages; page++) {
      const res = await this.transport.getJson(
        `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
      );
      const list = Array.isArray(res.data) ? res.data : [];
      let allOlderThanWindow = list.length > 0;
      for (const pr of list) {
        const updatedMs = Date.parse(String(pr.updated_at ?? ''));
        if (Number.isFinite(updatedMs) && updatedMs >= startMs) allOlderThanWindow = false;
        if (!pr.merged_at) continue;
        const mergedMs = Date.parse(String(pr.merged_at));
        if (!Number.isFinite(mergedMs) || mergedMs < startMs || mergedMs > endMs) continue;
        prs.push({
          number: Number(pr.number),
          merged_at: String(pr.merged_at),
          merge_commit_sha: pr.merge_commit_sha ? String(pr.merge_commit_sha) : null,
          head_ref: String(pr.head?.ref ?? ''),
          head_repo_full_name: String(pr.head?.repo?.full_name ?? repo),
          base_ref: String(pr.base?.ref ?? ''),
        });
      }
      if (list.length < GITHUB_PAGE_SIZE || allOlderThanWindow) break;
      if (page === maxPages) truncated = true;
    }

    return { prs, truncated };
  }

  async listActionsCaches(repo: string, maxPages = 10): Promise<{ caches: HistoryCacheEntry[]; truncated: boolean }> {
    const caches: HistoryCacheEntry[] = [];
    let truncated = false;
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.transport.getJson(
        `repos/${repo}/actions/caches?per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
      );
      const list = res.status >= 200 && res.status < 300
        ? (assertEnvelopeArrayField(res.data, 'actions_caches', `repos/${repo}/actions/caches?per_page=${GITHUB_PAGE_SIZE}&page=${page}`) as any[])
        : [];
      const body = (res.data ?? {}) as { total_count?: number };
      for (const c of list) {
        caches.push({
          id: Number(c.id),
          key: String(c.key ?? ''),
          size_in_bytes: Number(c.size_in_bytes ?? 0),
          created_at: String(c.created_at ?? ''),
          last_accessed_at: String(c.last_accessed_at ?? c.created_at ?? ''),
        });
      }
      if (list.length < GITHUB_PAGE_SIZE) break;
      if (page === maxPages && (typeof body.total_count !== 'number' || body.total_count > caches.length)) {
        truncated = true;
      }
    }
    return { caches, truncated };
  }

  async fetchRemoteWorkflowRawFiles(
    repo: string,
    ref?: string,
  ): Promise<Array<{ relPath: string; content?: string; error?: string }>> {
    const refQ = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    let listRes: TransportResponse;
    try {
      listRes = await this.transport.getJson(`repos/${repo}/contents/.github/workflows${refQ}`);
    } catch (err) {
      if (err instanceof CiAuditError && err.code === 'CI_AUDIT_REPO_NOT_FOUND') return [];
      throw err;
    }
    const entries = Array.isArray(listRes.data) ? listRes.data : [];
    const yamlFiles = entries.filter((e: any) => e?.type === 'file' && /\.ya?ml$/i.test(String(e.name ?? '')));
    return runWithConcurrency(yamlFiles, DEFAULT_CONCURRENCY, async (entry: any) => {
      const relPath = `.github/workflows/${String(entry.name)}`;
      const size = Number(entry.size ?? 0);
      if (size > 256 * 1024) {
        return { relPath, error: `Workflow exceeds 262144 byte limit (${size} bytes)` };
      }
      try {
        const fileRes = await this.transport.getJson(`repos/${repo}/contents/${encodeURIComponent(relPath).replace(/%2F/g, '/')}${refQ}`);
        const obj = (fileRes.data ?? {}) as { content?: string; encoding?: string };
        if (typeof obj.content !== 'string') return { relPath, error: 'GitHub Contents API returned no content' };
        const decoded = obj.encoding === 'base64'
          ? Buffer.from(obj.content.replace(/\s+/g, ''), 'base64').toString('utf8')
          : obj.content;
        return { relPath, content: decoded };
      } catch (err) {
        return { relPath, error: (err as Error).message };
      }
    });
  }
}
