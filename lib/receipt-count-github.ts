/**
 * receipt-count-github — bounded, rate-limit-aware GitHub REST API client for
 * bin/gstack-receipt-count (docs/pr-receipt.md#public-count).
 */
import { EXIT } from './headless-artifacts';

export const DEFAULT_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_PER_PAGE = 100;
export const DEFAULT_MAX_PAGES = 10;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_MAX_RETRY_WAIT_MS = 65_000;
export const DEFAULT_BASE_BACKOFF_MS = 1_000;

export type ReceiptCountErrorCode =
  | 'RECEIPT_COUNT_USAGE'
  | 'RECEIPT_COUNT_AUTH'
  | 'RECEIPT_COUNT_RATE_LIMIT'
  | 'RECEIPT_COUNT_API_ERROR'
  | 'RECEIPT_COUNT_NETWORK'
  | 'RECEIPT_COUNT_INCOMPLETE'
  | 'RECEIPT_COUNT_TRUNCATED'
  | 'RECEIPT_COUNT_WRITE_FAILED';

export interface ReceiptCountErrorOptions {
  exitCode?: number;
  status?: number;
  retryAfterSeconds?: number;
  fix: string;
}

export class ReceiptCountError extends Error {
  readonly code: ReceiptCountErrorCode;
  readonly exitCode: number;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  readonly fix: string;

  constructor(code: ReceiptCountErrorCode, message: string, opts: ReceiptCountErrorOptions) {
    super(message);
    this.name = 'ReceiptCountError';
    this.code = code;
    this.exitCode = opts.exitCode ?? (code === 'RECEIPT_COUNT_USAGE' ? EXIT.usage : EXIT.fail);
    this.status = opts.status;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.fix = opts.fix;
  }

  formatLine(context = 'gstack-receipt-count'): string {
    return `${context}: ${this.message}; fix: ${this.fix} (${this.code})`;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GitHubClientConfig {
  apiBaseUrl: string;
  token?: string;
  timeoutMs: number;
  maxRetries: number;
  maxRetryWaitMs: number;
  baseBackoffMs: number;
  fetcher: FetchLike;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export interface SearchIssueItem {
  number?: unknown;
  state?: unknown;
  body?: unknown;
  html_url?: unknown;
  repository_url?: unknown;
  updated_at?: unknown;
  pull_request?: { merged_at?: unknown } | null;
}

interface SearchIssuesResponse {
  total_count?: unknown;
  incomplete_results?: unknown;
  items?: unknown;
}

interface PullDetailResponse {
  number?: unknown;
  state?: unknown;
  merged?: unknown;
  merged_at?: unknown;
  updated_at?: unknown;
  body?: unknown;
  html_url?: unknown;
  head?: { sha?: unknown } | null;
}

export interface SearchPrStub {
  repo: string;
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  mergedAt: string | null;
  updatedAt: string | null;
  body: string;
  htmlUrl?: string;
}

export interface SearchPaginationResult {
  query: string;
  rawTotalCount: number;
  pagesFetched: number;
  truncated: boolean;
  incompleteResults: boolean;
  items: SearchPrStub[];
}

export interface PrDetailRecord {
  repo: string;
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  mergedAt: string | null;
  updatedAt?: string | null;
  headSha: string;
  body: string;
  htmlUrl?: string;
}

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function validateApiBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid GitHub API URL "${raw}"`, {
      fix: 'set GITHUB_API_URL to an https:// URL (or http://127.0.0.1 for local testing)',
    });
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `refusing non-HTTPS GitHub API URL "${raw}"`, {
      fix: 'use https:// for GITHUB_API_URL (cleartext http:// is allowed only for loopback tests)',
    });
  }
  return raw.replace(/\/+$/, '');
}

export function isValidRepoSlug(value: string): boolean {
  if (!REPO_SLUG_RE.test(value)) return false;
  const [owner, name] = value.split('/');
  if (!owner || !name) return false;
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

export function parseRepoFromSearchItem(item: SearchIssueItem): string | null {
  if (typeof item.repository_url === 'string') {
    const match = /\/repos\/([^/?#]+\/[^/?#]+?)\/?$/.exec(item.repository_url);
    if (match && isValidRepoSlug(match[1]!)) return match[1]!;
  }
  if (typeof item.html_url === 'string') {
    const match = /^https?:\/\/[^/]+\/([^/?#]+\/[^/?#]+)\/pull\/\d+/.exec(item.html_url);
    if (match && isValidRepoSlug(match[1]!)) return match[1]!;
  }
  return null;
}

const REPO_BLOCKED_403_RE =
  /repository access blocked|access to this repository has been disabled|repository has been disabled/i;

function isRateLimitResponse(status: number, headers: Headers, bodyText: string): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get('x-ratelimit-remaining') === '0') return true;
  if (headers.get('retry-after')) return true;
  return /rate limit|abuse detection/i.test(bodyText);
}

function parseRetryWaitMs(headers: Headers, nowMs: number, attempt: number, baseBackoffMs: number): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const until = Date.parse(retryAfter);
    if (Number.isFinite(until)) return Math.max(0, until - nowMs);
  }
  if (headers.get('x-ratelimit-remaining') === '0') {
    const resetHeader = headers.get('x-ratelimit-reset');
    if (resetHeader) {
      const resetEpochSec = Number(resetHeader);
      if (Number.isFinite(resetEpochSec) && resetEpochSec > 0) {
        return Math.max(1_000, resetEpochSec * 1000 - nowMs + 1_000);
      }
    }
  }
  return baseBackoffMs * Math.pow(2, attempt);
}

function extractApiMessage(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { message?: unknown };
    if (typeof parsed?.message === 'string' && parsed.message.trim()) return parsed.message.trim().slice(0, 200);
  } catch {
    // plain text error body
  }
  return bodyText.trim().slice(0, 200) || 'no error body';
}

interface JsonResponseWithMeta<T> {
  data: T;
  linkHeader: string | null;
}

async function githubRequestJsonWithMeta<T>(
  apiPath: string,
  client: GitHubClientConfig,
  opts: { allowNotFound?: boolean; allowInaccessible?: boolean } = {},
): Promise<JsonResponseWithMeta<T> | null> {
  const base = client.apiBaseUrl.replace(/\/+$/, '');
  const url = `${base}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'gstack-receipt-count',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (client.token) headers.Authorization = `Bearer ${client.token}`;
  const ignoreMissing = opts.allowNotFound || opts.allowInaccessible;

  for (let attempt = 0; attempt <= client.maxRetries; attempt++) {
    let response: Response;
    let text: string;
    try {
      response = await client.fetcher(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(client.timeoutMs),
      });
      if (ignoreMissing && (response.status === 404 || response.status === 410)) return null;
      if (opts.allowInaccessible && response.status === 451) return null;
      text = await response.text();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (attempt < client.maxRetries) {
        await client.sleep(Math.min(client.maxRetryWaitMs, client.baseBackoffMs * Math.pow(2, attempt)));
        continue;
      }
      throw new ReceiptCountError('RECEIPT_COUNT_NETWORK', `GitHub API request failed (${detail})`, {
        fix: 'check network connectivity and retry',
      });
    }

    if (response.ok) {
      try {
        return { data: JSON.parse(text) as T, linkHeader: response.headers.get('link') };
      } catch {
        throw new ReceiptCountError('RECEIPT_COUNT_API_ERROR', `GitHub API returned non-JSON response (HTTP ${response.status})`, {
          status: response.status,
          fix: 'retry the request or verify GITHUB_API_URL',
        });
      }
    }
    if (response.status === 401) {
      throw new ReceiptCountError('RECEIPT_COUNT_AUTH', `GitHub API rejected credentials (HTTP 401: ${extractApiMessage(text)})`, {
        status: 401,
        fix: 'set a valid GITHUB_TOKEN or unset an expired token before retrying',
      });
    }
    if (isRateLimitResponse(response.status, response.headers, text)) {
      const waitMs = parseRetryWaitMs(response.headers, client.now(), attempt, client.baseBackoffMs);
      const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
      if (attempt < client.maxRetries && waitMs <= client.maxRetryWaitMs) {
        await client.sleep(waitMs);
        continue;
      }
      throw new ReceiptCountError(
        'RECEIPT_COUNT_RATE_LIMIT',
        `GitHub API rate limit exceeded (HTTP ${response.status}, retry after ~${retryAfterSec}s)`,
        {
          status: response.status,
          retryAfterSeconds: retryAfterSec,
          fix: 'set GITHUB_TOKEN for higher limits or wait until the rate-limit window resets',
        },
      );
    }
    if (response.status === 403) {
      if (opts.allowInaccessible && REPO_BLOCKED_403_RE.test(text)) return null;
      throw new ReceiptCountError('RECEIPT_COUNT_AUTH', `GitHub API access forbidden (HTTP 403: ${extractApiMessage(text)})`, {
        status: 403,
        fix: 'confirm the repository is public and GITHUB_TOKEN has read access',
      });
    }
    if (response.status >= 500 && attempt < client.maxRetries) {
      await client.sleep(Math.min(client.maxRetryWaitMs, client.baseBackoffMs * Math.pow(2, attempt)));
      continue;
    }
    throw new ReceiptCountError('RECEIPT_COUNT_API_ERROR', `GitHub API returned HTTP ${response.status}: ${extractApiMessage(text)}`, {
      status: response.status,
      fix: 'check the query parameters and GitHub API status, then retry',
    });
  }
  throw new ReceiptCountError('RECEIPT_COUNT_API_ERROR', 'GitHub API request exhausted retries', {
    fix: 'retry later or inspect GitHub API status',
  });
}

export async function githubRequestJson<T>(
  apiPath: string,
  client: GitHubClientConfig,
  opts: { allowNotFound?: boolean; allowInaccessible?: boolean } = {},
): Promise<T | null> {
  const res = await githubRequestJsonWithMeta<T>(apiPath, client, opts);
  return res ? res.data : null;
}

export async function searchPullRequests(
  query: string,
  client: GitHubClientConfig,
  opts: { perPage: number; maxPages: number; allowTruncated: boolean; sort?: 'updated' | 'created' },
): Promise<SearchPaginationResult> {
  const seen = new Set<string>();
  const items: SearchPrStub[] = [];
  let rawTotalCount = 0;
  let pagesFetched = 0;
  let truncated = false;

  for (let page = 1; page <= opts.maxPages; page++) {
    const params = new URLSearchParams({ q: query, per_page: String(opts.perPage), page: String(page) });
    if (opts.sort) {
      params.set('sort', opts.sort);
      params.set('order', 'desc');
    }
    const res = await githubRequestJsonWithMeta<SearchIssuesResponse>(`/search/issues?${params.toString()}`, client);
    const payload = res?.data ?? null;
    if (!payload || !Array.isArray(payload.items)) {
      throw new ReceiptCountError('RECEIPT_COUNT_API_ERROR', 'GitHub Search API returned an invalid response shape', {
        fix: 'verify GITHUB_API_URL points to a GitHub REST API endpoint',
      });
    }
    pagesFetched = page;
    if (typeof payload.total_count === 'number' && Number.isFinite(payload.total_count)) rawTotalCount = payload.total_count;
    if (payload.incomplete_results === true) {
      throw new ReceiptCountError(
        'RECEIPT_COUNT_INCOMPLETE',
        'GitHub Search returned incomplete_results=true; refusing to publish a partial count',
        { fix: 'rerun once GitHub Search indexing finishes' },
      );
    }
    const pageItems = payload.items as SearchIssueItem[];
    for (const raw of pageItems) {
      const repo = parseRepoFromSearchItem(raw);
      const num = typeof raw.number === 'number' && Number.isInteger(raw.number) && raw.number > 0 ? raw.number : null;
      if (!repo || num === null) continue;
      const key = `${repo}#${num}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const mergedAt = typeof raw.pull_request?.merged_at === 'string' ? raw.pull_request.merged_at : null;
      items.push({
        repo,
        number: num,
        state: raw.state === 'open' ? 'open' : 'closed',
        merged: mergedAt !== null,
        mergedAt,
        updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : null,
        body: typeof raw.body === 'string' ? raw.body : '',
        htmlUrl: typeof raw.html_url === 'string' ? raw.html_url : undefined,
      });
    }
    const linkHeader = res?.linkHeader ?? null;
    const hasNextLink = Boolean(linkHeader && /<[^>]+>;\s*rel="next"/i.test(linkHeader));
    const moreExpected = rawTotalCount > page * opts.perPage || hasNextLink;
    if (page === opts.maxPages && moreExpected) {
      truncated = true;
      break;
    }
    if (pageItems.length === 0) break;
    if (linkHeader !== null && !hasNextLink) break;
    if (!moreExpected) break;
  }

  if (rawTotalCount > opts.maxPages * opts.perPage) truncated = true;

  if (truncated && !opts.allowTruncated) {
    throw new ReceiptCountError(
      'RECEIPT_COUNT_TRUNCATED',
      `GitHub Search matched ${rawTotalCount} items, exceeding the bounded limit of ${opts.maxPages} page(s) x ${opts.perPage}`,
      { fix: 'raise --max-pages (up to 10), narrow with --repo, or pass --allow-truncated for an explicit sample' },
    );
  }
  return { query, rawTotalCount, pagesFetched, truncated, incompleteResults: false, items };
}

export async function fetchPullDetail(
  repo: string,
  number: number,
  client: GitHubClientConfig,
  opts: { allowInaccessible?: boolean } = {},
): Promise<PrDetailRecord | null> {
  const [owner, name] = repo.split('/') as [string, string];
  const encoded = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`;
  const detail = await githubRequestJson<PullDetailResponse>(encoded, client, {
    allowNotFound: true,
    allowInaccessible: opts.allowInaccessible ?? true,
  });
  if (!detail) return null;
  const mergedAt = typeof detail.merged_at === 'string' ? detail.merged_at : null;
  return {
    repo,
    number: typeof detail.number === 'number' ? detail.number : number,
    state: detail.state === 'open' ? 'open' : 'closed',
    merged: detail.merged === true || mergedAt !== null,
    mergedAt,
    updatedAt: typeof detail.updated_at === 'string' ? detail.updated_at : null,
    headSha: typeof detail.head?.sha === 'string' ? detail.head.sha : '',
    body: typeof detail.body === 'string' ? detail.body : '',
    htmlUrl: typeof detail.html_url === 'string' ? detail.html_url : undefined,
  };
}

export interface RecentMergedPullsResult {
  pulls: PrDetailRecord[];
  hasMore: boolean;
}

export async function fetchRecentMergedPullsWithMeta(
  repo: string,
  limit: number,
  client: GitHubClientConfig,
  maxPages: number,
): Promise<RecentMergedPullsResult> {
  const [owner, name] = repo.split('/') as [string, string];
  const perPage = Math.min(100, Math.max(limit + 1, 30));
  const merged: PrDetailRecord[] = [];
  const seen = new Set<number>();
  let hasMore = false;

  for (let page = 1; page <= maxPages; page++) {
    const params = new URLSearchParams({
      state: 'closed',
      sort: 'updated',
      direction: 'desc',
      per_page: String(perPage),
      page: String(page),
    });
    const encoded = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?${params.toString()}`;
    const list = await githubRequestJson<PullDetailResponse[]>(encoded, client);
    if (!Array.isArray(list)) {
      throw new ReceiptCountError('RECEIPT_COUNT_API_ERROR', `GitHub Pulls API returned an invalid list for ${repo}`, {
        fix: 'confirm the repository exists and is public',
      });
    }
    for (const raw of list) {
      const num = typeof raw.number === 'number' && Number.isInteger(raw.number) ? raw.number : null;
      if (num === null || seen.has(num)) continue;
      seen.add(num);
      const mergedAt = typeof raw.merged_at === 'string' ? raw.merged_at : null;
      if (!mergedAt) continue;
      if (merged.length >= limit) {
        hasMore = true;
        break;
      }
      merged.push({
        repo,
        number: num,
        state: 'closed',
        merged: true,
        mergedAt,
        updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : null,
        headSha: typeof raw.head?.sha === 'string' ? raw.head.sha : '',
        body: typeof raw.body === 'string' ? raw.body : '',
        htmlUrl: typeof raw.html_url === 'string' ? raw.html_url : undefined,
      });
    }
    if (hasMore) break;
    if (list.length < perPage) break;
    if (page === maxPages) {
      hasMore = true;
      break;
    }
  }
  return { pulls: merged, hasMore };
}

export async function fetchRecentMergedPulls(
  repo: string,
  limit: number,
  client: GitHubClientConfig,
  maxPages: number,
): Promise<PrDetailRecord[]> {
  return (await fetchRecentMergedPullsWithMeta(repo, limit, client, maxPages)).pulls;
}
