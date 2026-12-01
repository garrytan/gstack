/**
 * receipt-count — public, reproducible count of GitHub PRs carrying verified,
 * head-bound "Shipped with gstack" receipts (docs/pr-receipt.md#public-count).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  extractReceiptFooter,
  isReceiptBlocked,
  isReceiptFooterLine,
  isValidBodyFooterLine,
  PR_RECEIPT_EXPLAINER_URL,
  renderReceiptFooter,
  type FooterClaim,
} from './pr-receipt-footer';
import { bindReceipt, extractReceipt, receiptRuns } from './ship-receipt';
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_BASE_BACKOFF_MS,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_WAIT_MS,
  DEFAULT_PER_PAGE,
  DEFAULT_TIMEOUT_MS,
  fetchPullDetail,
  fetchRecentMergedPullsWithMeta,
  isValidRepoSlug,
  parseRepoFromSearchItem,
  ReceiptCountError,
  searchPullRequests,
  validateApiBaseUrl,
  type FetchLike,
  type GitHubClientConfig,
  type PrDetailRecord,
  type ReceiptCountErrorCode,
  type SearchPaginationResult,
} from './receipt-count-github';

export {
  DEFAULT_API_BASE_URL,
  DEFAULT_BASE_BACKOFF_MS,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_WAIT_MS,
  DEFAULT_PER_PAGE,
  DEFAULT_TIMEOUT_MS,
  isValidRepoSlug,
  parseRepoFromSearchItem,
  ReceiptCountError,
  validateApiBaseUrl,
  type FetchLike,
  type ReceiptCountErrorCode,
};

export const DEFAULT_SELF_REPO = 'garrytan/gstack';
export const DEFAULT_UNDERCOUNT_THRESHOLD = 0.1;
export const DEFAULT_MAX_PR_CHECKS = 500;
export const DEFAULT_SELF_LIMIT = 100;
export const DEFAULT_DETAIL_CONCURRENCY = 5;
export const FOOTER_SEARCH_MARKER = 'gstack:pr-receipt-footer';
export const RECEIPT_SEARCH_CLAUSES = '"schema_version" "head" "base"';

export type CountStateFilter = 'merged' | 'open' | 'all';
export type CountScope = 'global' | 'repo-only';
export type CountScopeReason = 'global-search' | 'repo-filter' | 'search-undercount-fallback';
export type PrCandidate = PrDetailRecord;

export type ExclusionReason =
  | 'closed-unmerged'
  | 'state-filtered'
  | 'missing-footer'
  | 'invalid-footer'
  | 'missing-receipt'
  | 'invalid-receipt'
  | 'pr-mismatch'
  | 'head-mismatch'
  | 'blocked'
  | 'leaks'
  | 'footer-mismatch'
  | 'pr-fetch-failed';

export type PrValidationResult =
  | {
      valid: true;
      repo: string;
      number: number;
      head: string;
      shortHead: string;
      claims: FooterClaim[];
      merged: boolean;
    }
  | {
      valid: false;
      repo: string;
      number: number;
      reason: ExclusionReason;
      detail: string;
    };

export interface ShieldsEndpointBadge {
  schemaVersion: 1;
  label: string;
  message: string;
  color: string;
  namedLogo?: string;
}

export interface SearchCountBreakdown {
  query: string;
  raw_total_count: number;
  candidates_inspected: number;
  pages_fetched: number;
  truncated: boolean;
  incomplete_results: boolean;
  verified_count: number;
  excluded_count: number;
  excluded_by_reason: Record<string, number>;
  verified_repos: number;
  pr_detail_fetches: number;
}

export interface SelfCensusComparison {
  repo: string;
  sample_limit: number;
  merged_prs_inspected: number;
  sample_truncated: boolean;
  comparison_basis: 'footer' | 'receipt';
  search_query: string | null;
  census_count: number;
  verified_footer_prs: number;
  verified_receipt_prs: number;
  search_matched_count: number;
  missing_from_search: number;
  missing_pr_numbers: number[];
  undercount_ratio: number;
  threshold: number;
  undercount_exceeded: boolean;
}

export interface ReceiptCountReport {
  schema_version: 1;
  generated_at: string;
  scope: CountScope;
  scope_reason: CountScopeReason;
  count_basis: 'footer' | 'receipt';
  repo: string | null;
  state: CountStateFilter;
  count: number;
  badge: ShieldsEndpointBadge;
  global: SearchCountBreakdown | null;
  self_census: SelfCensusComparison | null;
  dry_run: boolean;
  badge_out: string | null;
  badge_written: boolean;
}

export interface CountPublicReceiptsOptions {
  repo?: string;
  verifySelf?: boolean;
  selfRepo?: string;
  selfLimit?: number;
  undercountThreshold?: number;
  state?: CountStateFilter;
  badgeOut?: string;
  dryRun?: boolean;
  perPage?: number;
  maxPages?: number;
  maxPrChecks?: number;
  allowTruncated?: boolean;
  explainerUrl?: string;
  token?: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxRetryWaitMs?: number;
  baseBackoffMs?: number;
  detailConcurrency?: number;
  fetcher?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;

export function buildSearchQuery(opts: { repo?: string; state: CountStateFilter; marker?: string }): string {
  const parts = ['is:pr', 'is:public'];
  if (opts.state === 'merged') parts.push('is:merged');
  else if (opts.state === 'open') parts.push('is:open');
  if (opts.repo) parts.push(`repo:${opts.repo}`);
  parts.push(`in:body "${opts.marker ?? FOOTER_SEARCH_MARKER}"`);
  return parts.join(' ');
}

function validateFooterLine(
  footer: string | null,
  explainerUrl: string,
): { ok: true; footer: string } | { ok: false; reason: ExclusionReason; detail: string } {
  if (footer === null) {
    return { ok: false, reason: 'missing-footer', detail: 'no column-0 receipt footer outside code fences' };
  }
  if (!isReceiptFooterLine(footer)) {
    return { ok: false, reason: 'invalid-footer', detail: 'footer line does not match canonical format' };
  }
  if (explainerUrl === PR_RECEIPT_EXPLAINER_URL && !isValidBodyFooterLine(footer)) {
    return { ok: false, reason: 'invalid-footer', detail: 'footer line does not use canonical explainer URL' };
  }
  return { ok: true, footer };
}

function mapRenderFailure(reason: 'invalid' | 'head-mismatch' | 'blocked' | 'leaks'): ExclusionReason {
  if (reason === 'leaks') return 'leaks';
  if (reason === 'blocked') return 'blocked';
  if (reason === 'head-mismatch') return 'head-mismatch';
  return 'invalid-receipt';
}

/** Fast in-memory anti-spoof precheck before fetching a candidate PR's live head SHA. */
export function precheckSearchCandidate(
  _repo: string,
  number: number,
  body: string,
  opts: { requireFooter?: boolean; explainerUrl?: string } = {},
): { ok: true } | { ok: false; reason: ExclusionReason; detail: string } {
  const requireFooter = opts.requireFooter ?? true;
  const explainerUrl = opts.explainerUrl ?? PR_RECEIPT_EXPLAINER_URL;
  let footer: string | null = null;
  if (requireFooter) {
    const checked = validateFooterLine(extractReceiptFooter(body), explainerUrl);
    if (!checked.ok) return checked;
    footer = checked.footer;
  }
  const ex = extractReceipt(body);
  if (!ex.found) return { ok: false, reason: 'missing-receipt', detail: 'PR body carries no gstack-ship-receipt block' };
  if (!ex.receipt || ex.errors.length > 0) {
    const first = ex.errors[0];
    return { ok: false, reason: 'invalid-receipt', detail: first ? `${first.message} at ${first.path}` : 'invalid ship receipt' };
  }
  if (ex.receipt.pr !== undefined && ex.receipt.pr !== number) {
    return { ok: false, reason: 'pr-mismatch', detail: `receipt names pr=${ex.receipt.pr}, expected #${number}` };
  }
  const runs = receiptRuns(body);
  const blocked = isReceiptBlocked(ex.receipt, runs);
  if (blocked) return { ok: false, reason: 'blocked', detail: blocked };
  const rendered = renderReceiptFooter(ex.receipt, { runs, explainerUrl });
  if (!rendered.ok) return { ok: false, reason: mapRenderFailure(rendered.reason), detail: rendered.detail };
  if (requireFooter && footer !== rendered.footer) {
    return { ok: false, reason: 'footer-mismatch', detail: 'footer SHA, URL, or claims do not match the underlying receipt' };
  }
  return { ok: true };
}

/** Authoritative anti-spoof validation for one PR against its live head SHA and state. */
export function validatePrCandidate(
  pr: PrCandidate,
  opts: { requireFooter?: boolean; stateFilter?: CountStateFilter; explainerUrl?: string } = {},
): PrValidationResult {
  const requireFooter = opts.requireFooter ?? true;
  const stateFilter = opts.stateFilter ?? 'merged';
  const explainerUrl = opts.explainerUrl ?? PR_RECEIPT_EXPLAINER_URL;
  const fail = (reason: ExclusionReason, detail: string): PrValidationResult => ({
    valid: false,
    repo: pr.repo,
    number: pr.number,
    reason,
    detail,
  });

  if (pr.state === 'closed' && !pr.merged) return fail('closed-unmerged', 'pull request was closed without merging');
  if (stateFilter === 'merged' && !pr.merged) return fail('state-filtered', 'pull request is not merged');
  if (stateFilter === 'open' && pr.state !== 'open') return fail('state-filtered', 'pull request is not open');

  let footer: string | null = null;
  if (requireFooter) {
    const checked = validateFooterLine(extractReceiptFooter(pr.body), explainerUrl);
    if (!checked.ok) return fail(checked.reason, checked.detail);
    footer = checked.footer;
  }
  const ex = extractReceipt(pr.body);
  if (!ex.found) return fail('missing-receipt', 'PR body carries no gstack-ship-receipt block');
  if (!ex.receipt || ex.errors.length > 0) {
    const first = ex.errors[0];
    return fail('invalid-receipt', first ? `${first.message} at ${first.path}` : 'invalid ship receipt');
  }
  if (ex.receipt.pr !== undefined && ex.receipt.pr !== pr.number) {
    return fail('pr-mismatch', `receipt names pr=${ex.receipt.pr}, expected #${pr.number}`);
  }
  if (!HEX_SHA_RE.test(pr.headSha)) return fail('head-mismatch', 'PR head SHA is missing or not a valid hex SHA');

  const bound = bindReceipt(pr.body, String(pr.number), [pr.headSha], { conditional: false });
  if (!bound.ok) {
    if (bound.code === 'QUEUE_RECEIPT_CONDITIONAL') return fail('blocked', bound.message);
    if (bound.code === 'QUEUE_RECEIPT_STALE') return fail('head-mismatch', bound.message);
    return fail('invalid-receipt', bound.message);
  }
  const runs = receiptRuns(pr.body);
  const blocked = isReceiptBlocked(bound.receipt, runs);
  if (blocked) return fail('blocked', blocked);
  const rendered = renderReceiptFooter(bound.receipt, { expectedHead: pr.headSha, runs, explainerUrl });
  if (!rendered.ok) return fail(mapRenderFailure(rendered.reason), rendered.detail);
  if (requireFooter && footer !== rendered.footer) {
    return fail('footer-mismatch', 'footer SHA, URL, or claims do not match the head-bound receipt');
  }
  return {
    valid: true,
    repo: pr.repo,
    number: pr.number,
    head: rendered.head,
    shortHead: rendered.shortHead,
    claims: rendered.claims,
    merged: pr.merged,
  };
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

function recordExclusion(counts: Record<string, number>, reason: ExclusionReason): void {
  counts[reason] = (counts[reason] ?? 0) + 1;
}

function subtractOneDayUtc(isoTimestamp: string): string | null {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function evaluateSearchCandidates(
  search: SearchPaginationResult,
  client: GitHubClientConfig,
  opts: {
    stateFilter: CountStateFilter;
    explainerUrl: string;
    maxPrChecks: number;
    allowTruncated: boolean;
    detailConcurrency: number;
    singleRepo: boolean;
  },
): Promise<SearchCountBreakdown> {
  const excludedByReason: Record<string, number> = {};
  const toFetch: SearchPaginationResult['items'] = [];

  for (const item of search.items) {
    if (item.state === 'closed' && !item.merged) { recordExclusion(excludedByReason, 'closed-unmerged'); continue; }
    if (opts.stateFilter === 'merged' && !item.merged) { recordExclusion(excludedByReason, 'state-filtered'); continue; }
    if (opts.stateFilter === 'open' && item.state !== 'open') { recordExclusion(excludedByReason, 'state-filtered'); continue; }
    const pre = precheckSearchCandidate(item.repo, item.number, item.body, { requireFooter: true, explainerUrl: opts.explainerUrl });
    if (!pre.ok) { recordExclusion(excludedByReason, pre.reason); continue; }
    toFetch.push(item);
  }

  let truncated = search.truncated;
  let fetchBatch = toFetch;
  if (toFetch.length > opts.maxPrChecks) {
    if (!opts.allowTruncated) {
      throw new ReceiptCountError(
        'RECEIPT_COUNT_TRUNCATED',
        `${toFetch.length} candidate PRs need head verification, exceeding --max-pr-checks (${opts.maxPrChecks})`,
        { fix: 'raise --max-pr-checks, narrow with --repo, or pass --allow-truncated' },
      );
    }
    truncated = true;
    fetchBatch = toFetch.slice(0, opts.maxPrChecks);
  }

  const verifiedRepos = new Set<string>();
  let verifiedCount = 0;
  const details = await mapWithConcurrency(fetchBatch, opts.detailConcurrency, async item => ({
    item,
    detail: await fetchPullDetail(item.repo, item.number, client, { allowInaccessible: !opts.singleRepo }),
  }));
  for (const { item, detail } of details) {
    if (!detail) { recordExclusion(excludedByReason, 'pr-fetch-failed'); continue; }
    const check = validatePrCandidate(detail, { requireFooter: true, stateFilter: opts.stateFilter, explainerUrl: opts.explainerUrl });
    if (check.valid) {
      verifiedCount += 1;
      verifiedRepos.add(item.repo.toLowerCase());
    } else {
      recordExclusion(excludedByReason, check.reason);
    }
  }
  const fetchFailures = excludedByReason['pr-fetch-failed'] ?? 0;
  if (fetchBatch.length >= 3 && fetchFailures === fetchBatch.length) {
    throw new ReceiptCountError(
      'RECEIPT_COUNT_API_ERROR',
      `all ${fetchBatch.length} PR detail verification fetches failed; refusing to publish a zeroed count`,
      { fix: 'check GitHub API status and GITHUB_TOKEN permissions, then retry' },
    );
  }

  const excludedCount = Object.values(excludedByReason).reduce((sum, n) => sum + n, 0);
  return {
    query: search.query,
    raw_total_count: search.rawTotalCount,
    candidates_inspected: search.items.length,
    pages_fetched: search.pagesFetched,
    truncated,
    incomplete_results: search.incompleteResults,
    verified_count: verifiedCount,
    excluded_count: excludedCount,
    excluded_by_reason: excludedByReason,
    verified_repos: verifiedRepos.size,
    pr_detail_fetches: fetchBatch.length,
  };
}

async function runSelfCensus(
  selfRepo: string,
  client: GitHubClientConfig,
  opts: { selfLimit: number; undercountThreshold: number; perPage: number; maxPages: number; explainerUrl: string },
): Promise<SelfCensusComparison> {
  const { pulls: recentMerged, hasMore } = await fetchRecentMergedPullsWithMeta(selfRepo, opts.selfLimit, client, opts.maxPages);
  const verifiedReceiptPrs: PrCandidate[] = [];
  const verifiedFooterPrs: PrCandidate[] = [];

  for (const pr of recentMerged) {
    if (!validatePrCandidate(pr, { requireFooter: false, stateFilter: 'merged', explainerUrl: opts.explainerUrl }).valid) continue;
    verifiedReceiptPrs.push(pr);
    if (validatePrCandidate(pr, { requireFooter: true, stateFilter: 'merged', explainerUrl: opts.explainerUrl }).valid) {
      verifiedFooterPrs.push(pr);
    }
  }

  const comparisonBasis: 'footer' | 'receipt' = verifiedFooterPrs.length > 0 ? 'footer' : 'receipt';
  const target = comparisonBasis === 'footer' ? verifiedFooterPrs : verifiedReceiptPrs;
  if (target.length === 0) {
    return {
      repo: selfRepo,
      sample_limit: opts.selfLimit,
      merged_prs_inspected: recentMerged.length,
      sample_truncated: hasMore,
      comparison_basis: comparisonBasis,
      search_query: null,
      census_count: 0,
      verified_footer_prs: 0,
      verified_receipt_prs: 0,
      search_matched_count: 0,
      missing_from_search: 0,
      missing_pr_numbers: [],
      undercount_ratio: 0,
      threshold: opts.undercountThreshold,
      undercount_exceeded: false,
    };
  }

  const updatedDates = target.map(p => p.updatedAt).filter((d): d is string => typeof d === 'string' && Number.isFinite(Date.parse(d))).sort();
  const mergedDates = target.map(p => p.mergedAt).filter((d): d is string => typeof d === 'string' && Number.isFinite(Date.parse(d))).sort();
  let windowQualifier: string | null = null;
  if (updatedDates.length === target.length && updatedDates.length > 0) {
    const d = subtractOneDayUtc(updatedDates[0]!);
    if (d) windowQualifier = `updated:>=${d}`;
  } else if (mergedDates.length > 0) {
    const d = subtractOneDayUtc(mergedDates[0]!);
    if (d) windowQualifier = `merged:>=${d}`;
  }
  const searchClause = comparisonBasis === 'footer' ? `in:body "${FOOTER_SEARCH_MARKER}"` : `in:body ${RECEIPT_SEARCH_CLAUSES}`;
  const searchQuery = ['is:pr', 'is:public', 'is:merged', `repo:${selfRepo}`, ...(windowQualifier ? [windowQualifier] : []), searchClause].join(' ');
  const searchRes = await searchPullRequests(searchQuery, client, { perPage: opts.perPage, maxPages: opts.maxPages, allowTruncated: true, sort: 'updated' });
  const foundNumbers = new Set(searchRes.items.map(item => item.number));
  const missingPrNumbers = target.filter(pr => !foundNumbers.has(pr.number)).map(pr => pr.number);
  const exactRatio = missingPrNumbers.length / target.length;

  return {
    repo: selfRepo,
    sample_limit: opts.selfLimit,
    merged_prs_inspected: recentMerged.length,
    sample_truncated: hasMore,
    comparison_basis: comparisonBasis,
    search_query: searchQuery,
    census_count: target.length,
    verified_footer_prs: verifiedFooterPrs.length,
    verified_receipt_prs: verifiedReceiptPrs.length,
    search_matched_count: target.length - missingPrNumbers.length,
    missing_from_search: missingPrNumbers.length,
    missing_pr_numbers: missingPrNumbers,
    undercount_ratio: Number(exactRatio.toFixed(4)),
    threshold: opts.undercountThreshold,
    undercount_exceeded: exactRatio > opts.undercountThreshold,
  };
}

export function buildShieldsBadge(opts: {
  scope: CountScope;
  repo: string | null;
  count: number;
  countBasis?: 'footer' | 'receipt';
  sampleWindow?: number | null;
}): ShieldsEndpointBadge {
  const formatted = new Intl.NumberFormat('en-US').format(opts.count);
  const noun = opts.count === 1 ? 'verified PR' : 'verified PRs';
  const suffix = opts.sampleWindow && opts.sampleWindow > 0 ? ` (last ${opts.sampleWindow} PRs)` : '';
  let label = 'shipped with gstack';
  if (opts.scope === 'repo-only' && opts.repo) {
    label = opts.countBasis === 'receipt' ? `${opts.repo} receipts` : `${opts.repo} shipped`;
  }
  const color = opts.count === 0 ? 'lightgrey' : opts.scope === 'repo-only' ? 'blue' : 'brightgreen';
  return { schemaVersion: 1, label, message: `${formatted} ${noun}${suffix}`, color, namedLogo: 'github' };
}

export function validateShieldsBadge(badge: unknown): string[] {
  const errors: string[] = [];
  if (!badge || typeof badge !== 'object' || Array.isArray(badge)) return ['badge must be a JSON object'];
  const obj = badge as Record<string, unknown>;
  if (obj.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (typeof obj.label !== 'string' || !obj.label.trim()) errors.push('label must be a non-empty string');
  if (typeof obj.message !== 'string' || !obj.message.trim()) errors.push('message must be a non-empty string');
  if (typeof obj.color !== 'string' || !obj.color.trim()) errors.push('color must be a non-empty string');
  if (obj.namedLogo !== undefined && (typeof obj.namedLogo !== 'string' || !obj.namedLogo.trim())) {
    errors.push('namedLogo must be a non-empty string when present');
  }
  return errors;
}

export function writeBadgeFile(filePath: string, badge: ShieldsEndpointBadge): void {
  const errors = validateShieldsBadge(badge);
  if (errors.length > 0) {
    throw new ReceiptCountError('RECEIPT_COUNT_WRITE_FAILED', `invalid shields.io badge payload: ${errors.join('; ')}`, {
      fix: 'inspect the badge builder output before writing',
    });
  }
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(badge, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
    const detail = err instanceof Error ? err.message : String(err);
    throw new ReceiptCountError('RECEIPT_COUNT_WRITE_FAILED', `failed to write badge JSON to ${filePath}: ${detail}`, {
      fix: 'check the output path and directory permissions, then retry',
    });
  }
}

function validateCountOptions(opts: CountPublicReceiptsOptions) {
  if (opts.repo !== undefined && !isValidRepoSlug(opts.repo)) {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid --repo "${opts.repo}" (expected owner/repo)`, {
      fix: 'pass a repository slug in owner/repo format',
    });
  }
  const selfRepo = opts.selfRepo ?? opts.repo ?? DEFAULT_SELF_REPO;
  if (!isValidRepoSlug(selfRepo)) {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid --self-repo "${selfRepo}" (expected owner/repo)`, {
      fix: 'pass a repository slug in owner/repo format',
    });
  }
  const state: CountStateFilter = opts.state ?? 'merged';
  if (state !== 'merged' && state !== 'open' && state !== 'all') {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid --state "${String(state)}" (expected merged, open, or all)`, {
      fix: 'pass --state merged, --state open, or --state all',
    });
  }
  const perPage = opts.perPage ?? DEFAULT_PER_PAGE;
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const maxPrChecks = opts.maxPrChecks ?? DEFAULT_MAX_PR_CHECKS;
  const selfLimit = opts.selfLimit ?? DEFAULT_SELF_LIMIT;
  const undercountThreshold = opts.undercountThreshold ?? DEFAULT_UNDERCOUNT_THRESHOLD;
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid perPage "${perPage}" (expected integer 1..100)`, { fix: 'use a value between 1 and 100' });
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10) {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid --max-pages "${maxPages}" (expected integer 1..10)`, { fix: 'pass an integer between 1 and 10' });
  }
  if (!Number.isInteger(maxPrChecks) || maxPrChecks < 1 || maxPrChecks > 10_000) {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid --max-pr-checks "${maxPrChecks}" (expected integer 1..10000)`, { fix: 'pass an integer between 1 and 10000' });
  }
  if (!Number.isInteger(selfLimit) || selfLimit < 1 || selfLimit > 500) {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid --self-limit "${selfLimit}" (expected integer 1..500)`, { fix: 'pass an integer between 1 and 500' });
  }
  if (!Number.isFinite(undercountThreshold) || undercountThreshold < 0 || undercountThreshold > 1) {
    throw new ReceiptCountError('RECEIPT_COUNT_USAGE', `invalid undercountThreshold "${undercountThreshold}" (expected 0..1)`, { fix: 'use a ratio between 0 and 1' });
  }
  return {
    selfRepo,
    state,
    perPage,
    maxPages,
    maxPrChecks,
    selfLimit,
    undercountThreshold,
    apiBaseUrl: validateApiBaseUrl(opts.apiBaseUrl ?? DEFAULT_API_BASE_URL),
  };
}

export async function countPublicReceipts(opts: CountPublicReceiptsOptions = {}): Promise<ReceiptCountReport> {
  const cfg = validateCountOptions(opts);
  const explainerUrl = opts.explainerUrl ?? PR_RECEIPT_EXPLAINER_URL;
  const allowTruncated = opts.allowTruncated ?? false;
  const dryRun = opts.dryRun ?? false;
  const now = opts.now ?? (() => Date.now());
  const client: GitHubClientConfig = {
    apiBaseUrl: cfg.apiBaseUrl,
    token: opts.token,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRetries: opts.maxRetries ?? DEFAULT_MAX_RETRIES,
    maxRetryWaitMs: opts.maxRetryWaitMs ?? DEFAULT_MAX_RETRY_WAIT_MS,
    baseBackoffMs: opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS,
    fetcher: opts.fetcher ?? ((input, init) => fetch(input, init)),
    sleep: opts.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
    now,
  };

  const query = buildSearchQuery({ repo: opts.repo, state: cfg.state });
  const search = await searchPullRequests(query, client, {
    perPage: cfg.perPage,
    maxPages: cfg.maxPages,
    allowTruncated,
    sort: 'created',
  });
  const globalBreakdown = await evaluateSearchCandidates(search, client, {
    stateFilter: cfg.state,
    explainerUrl,
    maxPrChecks: cfg.maxPrChecks,
    allowTruncated,
    detailConcurrency: opts.detailConcurrency ?? DEFAULT_DETAIL_CONCURRENCY,
    singleRepo: Boolean(opts.repo),
  });

  const selfCensus = opts.verifySelf
    ? await runSelfCensus(cfg.selfRepo, client, {
        selfLimit: cfg.selfLimit,
        undercountThreshold: cfg.undercountThreshold,
        perPage: cfg.perPage,
        maxPages: cfg.maxPages,
        explainerUrl,
      })
    : null;

  let scope: CountScope = opts.repo ? 'repo-only' : 'global';
  let scopeReason: CountScopeReason = opts.repo ? 'repo-filter' : 'global-search';
  let countBasis: 'footer' | 'receipt' = 'footer';
  let publishedRepo: string | null = opts.repo ?? null;
  let publishedCount = globalBreakdown.verified_count;
  let sampleWindow: number | null = null;
  if (!opts.repo && cfg.state === 'merged' && selfCensus?.undercount_exceeded) {
    scope = 'repo-only';
    scopeReason = 'search-undercount-fallback';
    countBasis = selfCensus.comparison_basis;
    publishedRepo = selfCensus.repo;
    publishedCount = selfCensus.census_count;
    sampleWindow = selfCensus.sample_truncated ? selfCensus.merged_prs_inspected : null;
  }

  const badge = buildShieldsBadge({ scope, repo: publishedRepo, count: publishedCount, countBasis, sampleWindow });
  let badgeWritten = false;
  if (opts.badgeOut && !dryRun) {
    writeBadgeFile(opts.badgeOut, badge);
    badgeWritten = true;
  }

  return {
    schema_version: 1,
    generated_at: new Date(now()).toISOString(),
    scope,
    scope_reason: scopeReason,
    count_basis: countBasis,
    repo: publishedRepo,
    state: cfg.state,
    count: publishedCount,
    badge,
    global: globalBreakdown,
    self_census: selfCensus,
    dry_run: dryRun,
    badge_out: opts.badgeOut ?? null,
    badge_written: badgeWritten,
  };
}

export function renderReceiptCountSummary(report: ReceiptCountReport): string {
  const lines = [
    `RECEIPT_COUNT: scope=${report.scope} count=${report.count} reason=${report.scope_reason}${report.repo ? ` repo=${report.repo}` : ''} state=${report.state}`,
  ];
  if (report.global) {
    const reasons = Object.entries(report.global.excluded_by_reason)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    lines.push(
      `  search: raw=${report.global.raw_total_count} inspected=${report.global.candidates_inspected} verified=${report.global.verified_count} excluded=${report.global.excluded_count} repos=${report.global.verified_repos} pages=${report.global.pages_fetched}${reasons ? ` (${reasons})` : ''}`,
    );
  }
  if (report.self_census) {
    const sc = report.self_census;
    const pct = (sc.undercount_ratio * 100).toFixed(1);
    const threshPct = (sc.threshold * 100).toFixed(0);
    lines.push(
      `  self-census (${sc.repo}, basis=${sc.comparison_basis}): census=${sc.census_count} search_matched=${sc.search_matched_count} missing=${sc.missing_from_search} undercount=${pct}% (threshold ${threshPct}%, fallback=${sc.undercount_exceeded})`,
    );
  }
  if (report.badge_out) {
    lines.push(
      report.badge_written
        ? `  badge: wrote ${report.badge_out} ("${report.badge.label}: ${report.badge.message}")`
        : `  badge: dry-run, skipped writing ${report.badge_out} ("${report.badge.label}: ${report.badge.message}")`,
    );
  }
  return lines.join('\n') + '\n';
}
