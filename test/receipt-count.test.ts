/**
 * Public PR receipt count CLI (bin/gstack-receipt-count), helper (lib/receipt-count.ts),
 * weekly badge workflow (.github/workflows/receipt-count.yml), and docs/pr-receipt.md.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { withAgentNotes } from '../lib/agent-notes';
import { bunIsolationArgs } from '../lib/bun-isolation';
import type { ShipReceipt } from '../lib/headless-artifacts';
import {
  placeReceiptFooter,
  PR_RECEIPT_EXPLAINER_URL,
  PR_RECEIPT_FOOTER_MARKER,
  renderReceiptFooter,
} from '../lib/pr-receipt-footer';
import { abandonMarker, placeRunEntry, runStub, stopMarker } from '../lib/pr-review-history';
import {
  buildSearchQuery,
  buildShieldsBadge,
  countPublicReceipts,
  isValidRepoSlug,
  parseRepoFromSearchItem,
  precheckSearchCandidate,
  ReceiptCountError,
  renderReceiptCountSummary,
  validateApiBaseUrl,
  validatePrCandidate,
  validateShieldsBadge,
  type FetchLike,
  type PrCandidate,
} from '../lib/receipt-count';
import { placeReceipt } from '../lib/ship-receipt';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI_BIN = path.join(ROOT, 'bin', 'gstack-receipt-count');
const WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'receipt-count.yml');
const DOC_PATH = path.join(ROOT, 'docs', 'pr-receipt.md');

setDefaultTimeout(30_000);

const tmpDirs: string[] = [];
const servers: Array<{ stop: (close?: boolean) => void }> = [];

function makeTmpDir(prefix = 'receipt-count-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const sha = (seed: number) => seed.toString(16).padStart(40, 'a');
const TREE_A = '1111111111111111111111111111111111111111';
const FIXED_NOW = Date.parse('2026-12-01T08:00:00.000Z');

function makeReceipt(number: number, head: string, overrides: Partial<ShipReceipt> = {}): ShipReceipt {
  return {
    schema_version: 1,
    pr: number,
    head,
    base: 'main',
    head_tree: TREE_A,
    run: `ship-${number}`,
    review_loop: { passes: 1, blocking_found: 0, deferred: 0 },
    outside_voice: {
      status: 'completed',
      provider: 'host-subagent',
      model: 'openai/gpt-6.2-sol',
      family: 'openai',
      native_family: 'anthropic',
    },
    ci_carried: [{ lane: 'test', run: 9000 + number, attempt: 1, tree: TREE_A }],
    ...overrides,
  };
}

function makeValidBody(number: number, head: string, opts: { withFooter?: boolean; receiptOverrides?: Partial<ShipReceipt> } = {}): string {
  const receipt = makeReceipt(number, head, opts.receiptOverrides);
  const opening = 'Add a verified change.\n\nWhy: keeps the public check verifiable.\n';
  const withReceipt = placeReceipt(withAgentNotes(opening, ''), receipt);
  if (opts.withFooter === false) return withReceipt;
  const rendered = renderReceiptFooter(receipt, { expectedHead: head });
  if (!rendered.ok) throw new Error(`fixture receipt failed to render: ${rendered.detail}`);
  return placeReceiptFooter(withReceipt, rendered.footer);
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeSearchItem(repo: string, number: number, body: string, opts: { state?: 'open' | 'closed'; mergedAt?: string | null; updatedAt?: string } = {}) {
  const state = opts.state ?? 'closed';
  const mergedAt = opts.mergedAt !== undefined ? opts.mergedAt : state === 'closed' ? '2026-11-30T12:00:00Z' : null;
  return {
    number,
    state,
    body,
    repository_url: `https://api.github.com/repos/${repo}`,
    html_url: `https://github.com/${repo}/pull/${number}`,
    updated_at: opts.updatedAt ?? '2026-11-30T12:05:00Z',
    pull_request: { merged_at: mergedAt },
  };
}

function makePullDetail(repo: string, number: number, headSha: string, body: string, opts: { state?: 'open' | 'closed'; mergedAt?: string | null; updatedAt?: string } = {}) {
  const state = opts.state ?? 'closed';
  const mergedAt = opts.mergedAt !== undefined ? opts.mergedAt : state === 'closed' ? '2026-11-30T12:00:00Z' : null;
  return {
    number,
    state,
    merged: mergedAt !== null,
    merged_at: mergedAt,
    updated_at: opts.updatedAt ?? '2026-11-30T12:05:00Z',
    body,
    html_url: `https://github.com/${repo}/pull/${number}`,
    head: { sha: headSha },
  };
}

describe('anti-spoof validation helpers', () => {
  test('counts a valid head-bound merged PR and extracts claims', () => {
    const head = sha(1);
    const pr: PrCandidate = {
      repo: 'acme/widget',
      number: 101,
      state: 'closed',
      merged: true,
      mergedAt: '2026-11-30T10:00:00Z',
      headSha: head,
      body: makeValidBody(101, head),
    };
    const res = validatePrCandidate(pr);
    expect(res).toEqual({
      valid: true,
      repo: 'acme/widget',
      number: 101,
      head,
      shortHead: head.slice(0, 7),
      claims: ['reviewed', 'second-model reviewed', 'tests run'],
      merged: true,
    });
  });

  test('excludes spoofed footer with no gstack-ship-receipt block', () => {
    const head = sha(2);
    const spoofedBody = `Looks great!\n\n[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`${head.slice(0, 7)}\`: reviewed, tests run) ${PR_RECEIPT_FOOTER_MARKER}\n`;
    expect(precheckSearchCandidate('acme/widget', 102, spoofedBody)).toMatchObject({ ok: false, reason: 'missing-receipt' });
    expect(validatePrCandidate({ repo: 'acme/widget', number: 102, state: 'closed', merged: true, mergedAt: '2026-11-30T10:00:00Z', headSha: head, body: spoofedBody }))
      .toMatchObject({ valid: false, reason: 'missing-receipt' });
  });

  test('excludes prose and code-fenced mentions of the footer marker', () => {
    const head = sha(3);
    const receiptOnly = makeValidBody(103, head, { withFooter: false });
    const inlineMention = `${receiptOnly}\nMentions \`${PR_RECEIPT_FOOTER_MARKER}\` in prose.\n`;
    const fencedMention = `${receiptOnly}\n\`\`\`markdown\n[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`${head.slice(0, 7)}\`: reviewed) ${PR_RECEIPT_FOOTER_MARKER}\n\`\`\`\n`;
    expect(precheckSearchCandidate('acme/widget', 103, inlineMention)).toMatchObject({ ok: false, reason: 'missing-footer' });
    expect(precheckSearchCandidate('acme/widget', 103, fencedMention)).toMatchObject({ ok: false, reason: 'missing-footer' });
  });

  test('excludes claim inflation, phishing explainer URL, PR mismatch, and stale head SHA', () => {
    const headA = sha(4);
    const headB = sha(5);
    const oneModelBody = makeValidBody(104, headA, { receiptOverrides: { outside_voice: undefined, ci_carried: undefined } });
    const inflated = oneModelBody.replace('reviewed)', 'reviewed, second-model reviewed, tests run)');
    expect(precheckSearchCandidate('acme/widget', 104, inflated)).toMatchObject({ ok: false, reason: 'footer-mismatch' });

    const phishUrl = oneModelBody.replace(PR_RECEIPT_EXPLAINER_URL, 'https://evil.example/pr-receipt.md');
    expect(precheckSearchCandidate('acme/widget', 104, phishUrl)).toMatchObject({ ok: false, reason: 'invalid-footer' });

    const validFor104 = makeValidBody(104, headA);
    expect(precheckSearchCandidate('acme/widget', 999, validFor104)).toMatchObject({ ok: false, reason: 'pr-mismatch' });
    expect(validatePrCandidate({ repo: 'acme/widget', number: 104, state: 'closed', merged: true, mergedAt: '2026-11-30T10:00:00Z', headSha: headB, body: validFor104 }))
      .toMatchObject({ valid: false, reason: 'head-mismatch' });
  });

  test('excludes voided, abandoned, stopped, base_red, blocked docs, and leaking receipts', () => {
    const head = sha(6);
    const baseBody = makeValidBody(106, head);
    const voided = placeRunEntry(baseBody, runStub({ head, run: 'ship-106', status: 'voided', loop: { passes: 1, blocking_found: 0, deferred: 0 } }));
    const abandoned = placeRunEntry(baseBody, abandonMarker({ head, run: 'ship-106', by: 'reviewer', reason: 'superseded' }));
    const stopped = placeRunEntry(baseBody, stopMarker({ head, tree: TREE_A, run: 'ship-106' }));
    for (const body of [voided, abandoned, stopped]) {
      expect(validatePrCandidate({ repo: 'acme/widget', number: 106, state: 'closed', merged: true, mergedAt: '2026-11-30T10:00:00Z', headSha: head, body }))
        .toMatchObject({ valid: false, reason: 'blocked' });
    }

    const pausedReceipt = makeReceipt(107, head, {
      base_red: { cases: ['t1'], files: ['test/a.test.ts'], base: sha(99), lane: 'free-tests', expires_at: '2026-12-02T00:00:00Z' },
    });
    const fakeFooter = `[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`${head.slice(0, 7)}\`: reviewed) ${PR_RECEIPT_FOOTER_MARKER}`;
    const pausedBody = placeReceiptFooter(placeReceipt(withAgentNotes('Change.\n', ''), pausedReceipt), fakeFooter);
    expect(validatePrCandidate({ repo: 'acme/widget', number: 107, state: 'closed', merged: true, mergedAt: '2026-11-30T10:00:00Z', headSha: head, body: pausedBody }))
      .toMatchObject({ valid: false, reason: 'blocked' });

    const blockedDocsReceipt = { ...makeReceipt(108, head), docs: { status: 'blocked', reason: 'stale docs' } } as ShipReceipt;
    const blockedDocsBody = placeReceiptFooter(placeReceipt(withAgentNotes('Change.\n', ''), blockedDocsReceipt), fakeFooter);
    expect(validatePrCandidate({ repo: 'acme/widget', number: 108, state: 'closed', merged: true, mergedAt: '2026-11-30T10:00:00Z', headSha: head, body: blockedDocsBody }))
      .toMatchObject({ valid: false, reason: 'blocked' });

    const leakingReceipt = makeReceipt(109, head, { run: '/home/alice/.capy/work/ship-109' });
    const leakingBody = placeReceiptFooter(placeReceipt(withAgentNotes('Change.\n', ''), leakingReceipt), fakeFooter);
    expect(validatePrCandidate({ repo: 'acme/widget', number: 109, state: 'closed', merged: true, mergedAt: '2026-11-30T10:00:00Z', headSha: head, body: leakingBody }))
      .toMatchObject({ valid: false, reason: 'leaks' });
  });

  test('excludes closed-unmerged PRs always and respects stateFilter for open PRs', () => {
    const head = sha(7);
    const body = makeValidBody(110, head);
    expect(validatePrCandidate({ repo: 'acme/widget', number: 110, state: 'closed', merged: false, mergedAt: null, headSha: head, body }, { stateFilter: 'all' }))
      .toMatchObject({ valid: false, reason: 'closed-unmerged' });
    expect(validatePrCandidate({ repo: 'acme/widget', number: 110, state: 'open', merged: false, mergedAt: null, headSha: head, body }, { stateFilter: 'merged' }))
      .toMatchObject({ valid: false, reason: 'state-filtered' });
    expect(validatePrCandidate({ repo: 'acme/widget', number: 110, state: 'open', merged: false, mergedAt: null, headSha: head, body }, { stateFilter: 'all' }))
      .toMatchObject({ valid: true, merged: false });
  });

  test('parses repo slugs across api.github.com, enterprise/proxy URLs, and rejects traversal', () => {
    expect(isValidRepoSlug('garrytan/gstack')).toBe(true);
    expect(isValidRepoSlug('../evil')).toBe(false);
    expect(isValidRepoSlug('owner/..')).toBe(false);
    expect(parseRepoFromSearchItem({ repository_url: 'https://git.example.test/api/v3/repos/octo/demo' })).toBe('octo/demo');
    expect(parseRepoFromSearchItem({ html_url: 'https://github.com/acme/tool/pull/42' })).toBe('acme/tool');
    expect(parseRepoFromSearchItem({ repository_url: 'https://api.github.com/repos/../secret' })).toBeNull();
    expect(buildSearchQuery({ repo: 'acme/tool', state: 'merged' })).toBe('is:pr is:public is:merged repo:acme/tool in:body "gstack:pr-receipt-footer"');
    expect(() => validateApiBaseUrl('http://api.example.com')).toThrow(ReceiptCountError);
    expect(validateApiBaseUrl('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');
  });
});

describe('pagination, rate-limit, and shields.io badge output', () => {
  test('paginates multiple pages, skips detail fetch for spoofed bodies, and deduplicates across pages', async () => {
    const head1 = sha(11);
    const head2 = sha(12);
    const head3 = sha(13);
    const valid1 = makeValidBody(1, head1);
    const valid2 = makeValidBody(2, head2);
    const spoof = `Fake footer\n\n[Shipped with gstack](${PR_RECEIPT_EXPLAINER_URL}) (\`${head3.slice(0, 7)}\`: reviewed) ${PR_RECEIPT_FOOTER_MARKER}\n`;
    const staleBody = makeValidBody(3, head3);

    const calls: string[] = [];
    const fetcher: FetchLike = async input => {
      calls.push(input);
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        const page = Number(url.searchParams.get('page'));
        if (page === 1) {
          return jsonResponse({
            total_count: 5,
            incomplete_results: false,
            items: [
              makeSearchItem('acme/one', 1, valid1),
              makeSearchItem('acme/spoof', 9, spoof),
            ],
          });
        }
        if (page === 2) {
          return jsonResponse({
            total_count: 5,
            incomplete_results: false,
            items: [
              makeSearchItem('acme/one', 1, valid1), // duplicate shifted across page boundary
              makeSearchItem('octo/two', 2, valid2),
            ],
          });
        }
        return jsonResponse({
          total_count: 5,
          incomplete_results: false,
          items: [makeSearchItem('octo/stale', 3, staleBody)],
        });
      }
      if (url.pathname === '/repos/acme/one/pulls/1') return jsonResponse(makePullDetail('acme/one', 1, head1, valid1));
      if (url.pathname === '/repos/octo/two/pulls/2') return jsonResponse(makePullDetail('octo/two', 2, head2, valid2));
      if (url.pathname === '/repos/octo/stale/pulls/3') return jsonResponse(makePullDetail('octo/stale', 3, sha(999), staleBody));
      return jsonResponse({ message: 'not found' }, 404);
    };

    const dir = makeTmpDir();
    const badgePath = path.join(dir, 'nested', 'receipt-count.json');
    const report = await countPublicReceipts({
      perPage: 2,
      maxPages: 5,
      badgeOut: badgePath,
      fetcher,
      now: () => FIXED_NOW,
    });

    expect(report.scope).toBe('global');
    expect(report.count).toBe(2);
    expect(report.global).toMatchObject({
      raw_total_count: 5,
      candidates_inspected: 4,
      pages_fetched: 3,
      truncated: false,
      verified_count: 2,
      excluded_count: 2,
      excluded_by_reason: { 'missing-receipt': 1, 'head-mismatch': 1 },
      verified_repos: 2,
      pr_detail_fetches: 3,
    });
    // Spoofed PR #9 was rejected in memory and never hit /pulls/9
    expect(calls.some(u => u.includes('/pulls/9'))).toBe(false);
    expect(report.badge_written).toBe(true);
    const badgeOnDisk = JSON.parse(fs.readFileSync(badgePath, 'utf8'));
    expect(badgeOnDisk).toEqual({
      schemaVersion: 1,
      label: 'shipped with gstack',
      message: '2 verified PRs',
      color: 'brightgreen',
      namedLogo: 'github',
    });
    expect(validateShieldsBadge(badgeOnDisk)).toEqual([]);
  });

  test('handles dry-run without writing badge file and enforces truncation / incomplete errors', async () => {
    const dir = makeTmpDir();
    const badgePath = path.join(dir, 'nope', 'badge.json');
    const head = sha(21);
    const body = makeValidBody(21, head);
    const dryFetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        return jsonResponse({ total_count: 1, incomplete_results: false, items: [makeSearchItem('acme/one', 21, body)] });
      }
      return jsonResponse(makePullDetail('acme/one', 21, head, body));
    };
    const dryReport = await countPublicReceipts({ badgeOut: badgePath, dryRun: true, fetcher: dryFetcher, now: () => FIXED_NOW });
    expect(dryReport.dry_run).toBe(true);
    expect(dryReport.badge_written).toBe(false);
    expect(fs.existsSync(badgePath)).toBe(false);
    expect(renderReceiptCountSummary(dryReport)).toContain('dry-run, skipped writing');

    const incompleteFetcher: FetchLike = async () => jsonResponse({ total_count: 1, incomplete_results: true, items: [] });
    await expect(countPublicReceipts({ fetcher: incompleteFetcher })).rejects.toMatchObject({ code: 'RECEIPT_COUNT_INCOMPLETE' });

    const truncatedFetcher: FetchLike = async () => jsonResponse({
      total_count: 5,
      incomplete_results: false,
      items: [makeSearchItem('acme/one', 21, body), makeSearchItem('acme/one', 22, body)],
    });
    await expect(countPublicReceipts({ perPage: 2, maxPages: 1, fetcher: truncatedFetcher })).rejects.toMatchObject({ code: 'RECEIPT_COUNT_TRUNCATED' });
  });

  test('retries bounded rate limits and fails with RECEIPT_COUNT_RATE_LIMIT when exhausted', async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const recoveringFetcher: FetchLike = async () => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse({ message: 'API rate limit exceeded' }, 429, { 'retry-after': '2' });
      }
      return jsonResponse({ total_count: 0, incomplete_results: false, items: [] });
    };
    const okReport = await countPublicReceipts({
      fetcher: recoveringFetcher,
      sleep: async ms => { sleeps.push(ms); },
      now: () => FIXED_NOW,
    });
    expect(okReport.count).toBe(0);
    expect(sleeps).toEqual([2000]);

    const exhaustedFetcher: FetchLike = async () => jsonResponse({ message: 'API rate limit exceeded' }, 403, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(Math.floor(FIXED_NOW / 1000) + 120),
    });
    await expect(
      countPublicReceipts({
        fetcher: exhaustedFetcher,
        maxRetryWaitMs: 60_000,
        sleep: async () => {},
        now: () => FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_RATE_LIMIT', status: 403 });

    const authFetcher: FetchLike = async () => jsonResponse({ message: 'Bad credentials' }, 401);
    await expect(countPublicReceipts({ fetcher: authFetcher, sleep: async () => {} })).rejects.toMatchObject({ code: 'RECEIPT_COUNT_AUTH', status: 401 });
  });

  test('shields.io badge schema handles 0, singular, plural, and repo-only scopes', () => {
    expect(buildShieldsBadge({ scope: 'global', repo: null, count: 0 })).toEqual({
      schemaVersion: 1, label: 'shipped with gstack', message: '0 verified PRs', color: 'lightgrey', namedLogo: 'github',
    });
    expect(buildShieldsBadge({ scope: 'global', repo: null, count: 1 })).toEqual({
      schemaVersion: 1, label: 'shipped with gstack', message: '1 verified PR', color: 'brightgreen', namedLogo: 'github',
    });
    expect(buildShieldsBadge({ scope: 'repo-only', repo: 'garrytan/gstack', count: 1234 })).toEqual({
      schemaVersion: 1, label: 'garrytan/gstack shipped', message: '1,234 verified PRs', color: 'blue', namedLogo: 'github',
    });
    expect(validateShieldsBadge({ schemaVersion: 2, label: '', message: 'x', color: 'green' }).length).toBeGreaterThan(0);
  });
});

describe('self-census undercount safeguard (Big Decision 5)', () => {
  function buildSelfCensusFixture(opts: { totalCensus: number; missingCount: number; withFooter: boolean }) {
    const selfPrs = Array.from({ length: opts.totalCensus }, (_, i) => {
      const num = 500 + i;
      const head = sha(500 + i);
      const body = makeValidBody(num, head, { withFooter: opts.withFooter });
      const ts = new Date(FIXED_NOW - i * 3600_000).toISOString();
      return { num, head, body, ts };
    });
    const matchedSelf = selfPrs.slice(0, opts.totalCensus - opts.missingCount);
    const externalHead = sha(901);
    const externalBody = makeValidBody(901, externalHead, { withFooter: true });

    const fetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/repos/garrytan/gstack/pulls') {
        return jsonResponse(selfPrs.map(p => makePullDetail('garrytan/gstack', p.num, p.head, p.body, { mergedAt: p.ts, updatedAt: p.ts })));
      }
      if (url.pathname === '/search/issues') {
        const q = url.searchParams.get('q') ?? '';
        if (q.includes('repo:garrytan/gstack')) {
          return jsonResponse({
            total_count: matchedSelf.length,
            incomplete_results: false,
            items: matchedSelf.map(p => makeSearchItem('garrytan/gstack', p.num, p.body, { mergedAt: p.ts, updatedAt: p.ts })),
          });
        }
        return jsonResponse({
          total_count: 1,
          incomplete_results: false,
          items: [makeSearchItem('external/repo', 901, externalBody)],
        });
      }
      if (url.pathname === '/repos/external/repo/pulls/901') {
        return jsonResponse(makePullDetail('external/repo', 901, externalHead, externalBody));
      }
      return jsonResponse({ message: 'not found' }, 404);
    };
    return { fetcher, missingNumbers: selfPrs.slice(opts.totalCensus - opts.missingCount).map(p => p.num) };
  }

  test('falls back to scope="repo-only" when GitHub Search undercounts by >10% (footer basis)', async () => {
    const { fetcher, missingNumbers } = buildSelfCensusFixture({ totalCensus: 10, missingCount: 2, withFooter: true });
    const report = await countPublicReceipts({ verifySelf: true, fetcher, now: () => FIXED_NOW });
    expect(report.scope).toBe('repo-only');
    expect(report.scope_reason).toBe('search-undercount-fallback');
    expect(report.repo).toBe('garrytan/gstack');
    expect(report.count).toBe(10);
    expect(report.badge).toEqual({
      schemaVersion: 1,
      label: 'garrytan/gstack shipped',
      message: '10 verified PRs',
      color: 'blue',
      namedLogo: 'github',
    });
    expect(report.self_census).toMatchObject({
      repo: 'garrytan/gstack',
      comparison_basis: 'footer',
      census_count: 10,
      search_matched_count: 8,
      missing_from_search: 2,
      missing_pr_numbers: missingNumbers,
      undercount_ratio: 0.2,
      threshold: 0.1,
      undercount_exceeded: true,
    });
    expect(report.global?.verified_count).toBe(1);
  });

  test('falls back to scope="repo-only" on receipt basis when self repo has receipts without footers yet', async () => {
    const { fetcher } = buildSelfCensusFixture({ totalCensus: 10, missingCount: 3, withFooter: false });
    const report = await countPublicReceipts({ verifySelf: true, fetcher, now: () => FIXED_NOW });
    expect(report.scope).toBe('repo-only');
    expect(report.scope_reason).toBe('search-undercount-fallback');
    expect(report.count).toBe(10);
    expect(report.self_census).toMatchObject({
      comparison_basis: 'receipt',
      verified_footer_prs: 0,
      verified_receipt_prs: 10,
      undercount_ratio: 0.3,
      undercount_exceeded: true,
    });
  });

  test('stays scope="global" at exactly 10% undercount (strictly >10% threshold)', async () => {
    const { fetcher } = buildSelfCensusFixture({ totalCensus: 10, missingCount: 1, withFooter: true });
    const report = await countPublicReceipts({ verifySelf: true, fetcher, now: () => FIXED_NOW });
    expect(report.scope).toBe('global');
    expect(report.scope_reason).toBe('global-search');
    expect(report.count).toBe(1);
    expect(report.self_census).toMatchObject({
      census_count: 10,
      search_matched_count: 9,
      undercount_ratio: 0.1,
      undercount_exceeded: false,
    });
  });
});

describe('bin/gstack-receipt-count CLI end-to-end', () => {
  function runCli(args: string[], env: Record<string, string | undefined> = {}) {
    return spawnSync('bun', [...bunIsolationArgs(), CLI_BIN, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', ...env },
    });
  }

  test('prints help and rejects invalid usage with exit 2 and RECEIPT_COUNT_USAGE', () => {
    const help = runCli(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--verify-self');
    expect(help.stdout).toContain('--badge-out');

    const badRepo = runCli(['--repo', 'not-a-slug', '--json']);
    expect(badRepo.status).toBe(2);
    expect(badRepo.stderr).toContain('RECEIPT_COUNT_USAGE');
    expect(JSON.parse(badRepo.stdout)).toMatchObject({ ok: false, code: 'RECEIPT_COUNT_USAGE' });

    const unknown = runCli(['--bogus']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('RECEIPT_COUNT_USAGE');
  });

  async function runCliAsync(args: string[], env: Record<string, string | undefined> = {}) {
    const proc = Bun.spawn(['bun', ...bunIsolationArgs(), CLI_BIN, ...args], {
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', ...env },
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { status, stdout, stderr };
  }

  test('runs against a local fake GitHub API server, writes badge JSON, and surfaces rate limits cleanly', async () => {
    const head = sha(77);
    const body = makeValidBody(77, head);
    let failWithRateLimit = false;

    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        if (failWithRateLimit) {
          return jsonResponse({ message: 'API rate limit exceeded' }, 429, { 'retry-after': '120' });
        }
        const url = new URL(req.url);
        if (url.pathname === '/search/issues') {
          return jsonResponse({
            total_count: 1,
            incomplete_results: false,
            items: [makeSearchItem('acme/demo', 77, body)],
          });
        }
        if (url.pathname === '/repos/acme/demo/pulls/77') {
          return jsonResponse(makePullDetail('acme/demo', 77, head, body));
        }
        if (url.pathname === '/repos/garrytan/gstack/pulls') {
          return jsonResponse([]);
        }
        return jsonResponse({ message: 'not found' }, 404);
      },
    });
    servers.push(srv);
    const apiUrl = `http://127.0.0.1:${srv.port}`;

    const dir = makeTmpDir();
    const badgeFile = path.join(dir, 'receipt-count.json');
    const ok = await runCliAsync(['--verify-self', '--json', '--badge-out', badgeFile], { GITHUB_API_URL: apiUrl });
    expect(ok.status).toBe(0);
    const parsed = JSON.parse(ok.stdout);
    expect(parsed).toMatchObject({ scope: 'global', count: 1, badge_written: true });
    expect(JSON.parse(fs.readFileSync(badgeFile, 'utf8'))).toEqual({
      schemaVersion: 1,
      label: 'shipped with gstack',
      message: '1 verified PR',
      color: 'brightgreen',
      namedLogo: 'github',
    });

    const dryBadgeFile = path.join(dir, 'dry-badge.json');
    const dry = await runCliAsync(['--json', '--dry-run', '--badge-out', dryBadgeFile], { GITHUB_API_URL: apiUrl });
    expect(dry.status).toBe(0);
    expect(fs.existsSync(dryBadgeFile)).toBe(false);

    failWithRateLimit = true;
    const limited = await runCliAsync(['--json'], { GITHUB_API_URL: apiUrl });
    expect(limited.status).toBe(1);
    expect(limited.stderr).toContain('RECEIPT_COUNT_RATE_LIMIT');
    expect(JSON.parse(limited.stdout)).toMatchObject({ ok: false, code: 'RECEIPT_COUNT_RATE_LIMIT', status: 429 });
  });
});

describe('edge cases, truncation, and error handling regressions', () => {
  test('enforces --max-pr-checks cap and cleans up temp files when badge write fails', async () => {
    const head1 = '1111111111111111111111111111111111111111';
    const head2 = '2222222222222222222222222222222222222222';
    const body1 = makeValidBody(1, head1);
    const body2 = makeValidBody(2, head2);
    const fetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        expect(url.searchParams.get('sort')).toBe('created');
        return jsonResponse({
          total_count: 2,
          incomplete_results: false,
          items: [makeSearchItem('acme/app', 1, body1), makeSearchItem('acme/app', 2, body2)],
        });
      }
      if (url.pathname === '/repos/acme/app/pulls/1') return jsonResponse(makePullDetail('acme/app', 1, head1, body1));
      if (url.pathname === '/repos/acme/app/pulls/2') return jsonResponse(makePullDetail('acme/app', 2, head2, body2));
      return jsonResponse({ message: 'not found' }, 404);
    };

    await expect(
      countPublicReceipts({ maxPrChecks: 1, fetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_TRUNCATED' });

    const partial = await countPublicReceipts({
      maxPrChecks: 1,
      allowTruncated: true,
      fetcher,
      sleep: async () => {},
    });
    expect(partial.global).toMatchObject({ truncated: true, pr_detail_fetches: 1, verified_count: 1 });

    const dir = makeTmpDir();
    await expect(
      countPublicReceipts({ maxPrChecks: 2, badgeOut: dir, fetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_WRITE_FAILED' });
    expect(fs.readdirSync(dir).filter(f => f.includes('.tmp-'))).toEqual([]);
  });

  test('continues pagination across post-filtered short pages and still enforces truncation cap', async () => {
    const head1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const head2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const body1 = makeValidBody(10, head1);
    const body2 = makeValidBody(11, head2);
    const pagesSeen: string[] = [];

    const twoPageFetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        const page = url.searchParams.get('page') ?? '1';
        pagesSeen.push(page);
        if (page === '1') {
          return jsonResponse({ total_count: 3, incomplete_results: false, items: [makeSearchItem('acme/app', 10, body1)] });
        }
        return jsonResponse({ total_count: 3, incomplete_results: false, items: [makeSearchItem('acme/app', 11, body2)] });
      }
      if (url.pathname === '/repos/acme/app/pulls/10') return jsonResponse(makePullDetail('acme/app', 10, head1, body1));
      if (url.pathname === '/repos/acme/app/pulls/11') return jsonResponse(makePullDetail('acme/app', 11, head2, body2));
      return jsonResponse({ message: 'not found' }, 404);
    };

    const ok = await countPublicReceipts({ perPage: 2, maxPages: 2, fetcher: twoPageFetcher, sleep: async () => {} });
    expect(pagesSeen).toEqual(['1', '2']);
    expect(ok.count).toBe(2);

    const cappedFetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        return jsonResponse({ total_count: 10, incomplete_results: false, items: [makeSearchItem('acme/app', 10, body1)] });
      }
      return jsonResponse({ message: 'not found' }, 404);
    };
    await expect(
      countPublicReceipts({ perPage: 2, maxPages: 1, fetcher: cappedFetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_TRUNCATED' });
  });

  test('isolates inaccessible PR details (404/451/403), fails on search 403/5xx/network, and retries body stream + secondary rate limits', async () => {
    const head1 = '3333333333333333333333333333333333333333';
    const body1 = makeValidBody(1, head1);
    const body2 = makeValidBody(2, '4444444444444444444444444444444444444444');
    const body3 = makeValidBody(3, '5555555555555555555555555555555555555555');
    const body4 = makeValidBody(4, '6666666666666666666666666666666666666666');

    const isolatedFetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        return jsonResponse({
          total_count: 4,
          incomplete_results: false,
          items: [
            makeSearchItem('acme/ok', 1, body1),
            makeSearchItem('acme/gone', 2, body2),
            makeSearchItem('acme/dmca', 3, body3),
            makeSearchItem('acme/disabled', 4, body4),
          ],
        });
      }
      if (url.pathname === '/repos/acme/ok/pulls/1') return jsonResponse(makePullDetail('acme/ok', 1, head1, body1));
      if (url.pathname === '/repos/acme/gone/pulls/2') return jsonResponse({ message: 'Not Found' }, 404);
      if (url.pathname === '/repos/acme/dmca/pulls/3') return jsonResponse({ message: 'Unavailable For Legal Reasons' }, 451);
      if (url.pathname === '/repos/acme/disabled/pulls/4') return jsonResponse({ message: 'Repository access blocked' }, 403);
      return jsonResponse({ message: 'not found' }, 404);
    };
    const isolated = await countPublicReceipts({ fetcher: isolatedFetcher, sleep: async () => {} });
    expect(isolated.count).toBe(1);
    expect(isolated.global?.excluded_by_reason).toMatchObject({ 'pr-fetch-failed': 3 });

    await expect(
      countPublicReceipts({
        fetcher: async () => jsonResponse({ message: 'Resource not accessible' }, 403),
        sleep: async () => {},
      }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_AUTH', status: 403 });

    await expect(
      countPublicReceipts({
        maxRetries: 1,
        fetcher: async () => jsonResponse({ message: 'Service Unavailable' }, 503),
        sleep: async () => {},
      }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_API_ERROR', status: 503 });

    await expect(
      countPublicReceipts({
        maxRetries: 1,
        fetcher: async () => { throw new Error('ECONNRESET'); },
        sleep: async () => {},
      }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_NETWORK' });

    let streamAttempts = 0;
    const streamFailFetcher: FetchLike = async () => {
      streamAttempts += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => { throw new Error('body stream aborted'); },
      } as unknown as Response;
    };
    await expect(
      countPublicReceipts({ maxRetries: 1, fetcher: streamFailFetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_NETWORK' });
    expect(streamAttempts).toBe(2);

    const sleeps: number[] = [];
    let secondaryCalls = 0;
    const secondaryLimitFetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        secondaryCalls += 1;
        if (secondaryCalls === 1) {
          return jsonResponse(
            { message: 'You have exceeded a secondary rate limit.' },
            403,
            { 'x-ratelimit-remaining': '4500', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) },
          );
        }
        return jsonResponse({ total_count: 0, incomplete_results: false, items: [] });
      }
      return jsonResponse({ message: 'not found' }, 404);
    };
    const recovered = await countPublicReceipts({
      baseBackoffMs: 250,
      fetcher: secondaryLimitFetcher,
      sleep: async ms => { sleeps.push(ms); },
    });
    expect(recovered.count).toBe(0);
    expect(sleeps).toEqual([250]);

    // Integration/token 403 on PR detail must fail closed (RECEIPT_COUNT_AUTH), never silently drop PRs.
    const token403DetailFetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        return jsonResponse({ total_count: 1, incomplete_results: false, items: [makeSearchItem('acme/ok', 1, body1)] });
      }
      return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
    };
    await expect(
      countPublicReceipts({ fetcher: token403DetailFetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_AUTH', status: 403 });

    // Single-repo --repo mode never swallows 403 even on repository-blocked responses.
    const repoBlockedSingleFetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        return jsonResponse({ total_count: 1, incomplete_results: false, items: [makeSearchItem('acme/disabled', 4, body4)] });
      }
      return jsonResponse({ message: 'Repository access blocked' }, 403);
    };
    await expect(
      countPublicReceipts({ repo: 'acme/disabled', fetcher: repoBlockedSingleFetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_AUTH', status: 403 });

    // Legacy abuse-detection 403 without "rate limit" retries as a rate limit.
    let abuseCalls = 0;
    const abuseFetcher: FetchLike = async () => {
      abuseCalls += 1;
      if (abuseCalls === 1) return jsonResponse({ message: 'You have triggered an abuse detection mechanism.' }, 403);
      return jsonResponse({ total_count: 0, incomplete_results: false, items: [] });
    };
    const afterAbuse = await countPublicReceipts({ baseBackoffMs: 50, fetcher: abuseFetcher, sleep: async () => {} });
    expect(afterAbuse.count).toBe(0);
    expect(abuseCalls).toBe(2);

    // Systemic 100% PR detail failure across >=3 candidates refuses to publish 0.
    const all404Fetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/search/issues') {
        return jsonResponse({
          total_count: 3,
          incomplete_results: false,
          items: [
            makeSearchItem('acme/a', 1, body1),
            makeSearchItem('acme/b', 2, body2),
            makeSearchItem('acme/c', 3, body3),
          ],
        });
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    };
    await expect(
      countPublicReceipts({ fetcher: all404Fetcher, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'RECEIPT_COUNT_API_ERROR' });
  });

  test('self-census fallback labels receipt-basis and bounded windows honestly and never overrides explicit --repo or --state', async () => {
    const head1 = '7777777777777777777777777777777777777777';
    const head2 = '8888888888888888888888888888888888888888';
    const head3 = '9999999999999999999999999999999999999999';
    const receiptOnly1 = makeValidBody(101, head1, { withFooter: false });
    const receiptOnly2 = makeValidBody(102, head2, { withFooter: false });
    const receiptOnly3 = makeValidBody(103, head3, { withFooter: false });
    const footerOpen = makeValidBody(55, head1);

    const fetcher: FetchLike = async input => {
      const url = new URL(input);
      if (url.pathname === '/repos/garrytan/gstack/pulls') {
        return jsonResponse([
          makePullDetail('garrytan/gstack', 101, head1, receiptOnly1),
          makePullDetail('garrytan/gstack', 102, head2, receiptOnly2),
          makePullDetail('garrytan/gstack', 103, head3, receiptOnly3),
        ]);
      }
      if (url.pathname === '/search/issues') {
        const q = url.searchParams.get('q') ?? '';
        if (q.includes('is:open')) {
          return jsonResponse({
            total_count: 1,
            incomplete_results: false,
            items: [{ ...makeSearchItem('other/repo', 55, footerOpen), state: 'open', pull_request: { merged_at: null } }],
          });
        }
        if (q.includes('repo:other/repo')) {
          return jsonResponse({ total_count: 0, incomplete_results: false, items: [] });
        }
        return jsonResponse({ total_count: 0, incomplete_results: false, items: [] });
      }
      if (url.pathname === '/repos/other/repo/pulls/55') {
        return jsonResponse({ ...makePullDetail('other/repo', 55, head1, footerOpen), state: 'open', merged: false, merged_at: null });
      }
      return jsonResponse({ message: 'not found' }, 404);
    };

    const fallback = await countPublicReceipts({ verifySelf: true, selfLimit: 2, fetcher, sleep: async () => {} });
    expect(fallback.scope).toBe('repo-only');
    expect(fallback.scope_reason).toBe('search-undercount-fallback');
    expect(fallback.count_basis).toBe('receipt');
    expect(fallback.count).toBe(2);
    expect(fallback.self_census?.sample_truncated).toBe(true);
    expect(fallback.badge.label).toBe('garrytan/gstack receipts');
    expect(fallback.badge.message).toBe('2 verified PRs (last 2 PRs)');

    const explicitRepo = await countPublicReceipts({
      repo: 'other/repo',
      verifySelf: true,
      selfRepo: 'garrytan/gstack',
      selfLimit: 2,
      fetcher,
      sleep: async () => {},
    });
    expect(explicitRepo.scope).toBe('repo-only');
    expect(explicitRepo.scope_reason).toBe('repo-filter');
    expect(explicitRepo.repo).toBe('other/repo');
    expect(explicitRepo.count).toBe(0);
    expect(explicitRepo.self_census?.undercount_exceeded).toBe(true);

    const openState = await countPublicReceipts({
      state: 'open',
      verifySelf: true,
      selfLimit: 2,
      fetcher,
      sleep: async () => {},
    });
    expect(openState.scope).toBe('global');
    expect(openState.scope_reason).toBe('global-search');
    expect(openState.count).toBe(1);
    expect(openState.self_census?.undercount_exceeded).toBe(true);
  });
});

describe('weekly workflow and docs/pr-receipt.md invariants', () => {
  test('.github/workflows/receipt-count.yml uses least-privilege permissions, pinned SHAs, bounded timeouts, and never pushes to main', () => {
    const raw = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const doc = Bun.YAML.parse(raw) as any;
    expect(doc.on?.schedule?.[0]?.cron).toBe('0 8 * * 1');
    expect(doc.on?.workflow_dispatch?.inputs?.dry_run?.default).toBe(true);
    expect(doc.permissions).toEqual({});
    expect(doc.jobs?.count?.permissions).toEqual({ contents: 'read' });
    expect(doc.jobs?.count?.['timeout-minutes']).toBeLessThanOrEqual(20);
    expect(doc.jobs?.publish?.permissions).toEqual({ contents: 'write' });
    expect(doc.jobs?.publish?.['timeout-minutes']).toBeLessThanOrEqual(10);
    expect(String(doc.jobs?.publish?.if)).toContain("github.ref == 'refs/heads/main'");
    const steps = [...(doc.jobs?.count?.steps ?? []), ...(doc.jobs?.publish?.steps ?? [])];
    const uses = steps.map((s: any) => s.uses).filter(Boolean);
    expect(uses.length).toBeGreaterThanOrEqual(4);
    for (const ref of uses) expect(String(ref)).toMatch(/@[0-9a-f]{40}$/);
    expect(raw).not.toContain('secrets.');
    expect(raw).toContain('HEAD:refs/heads/badges');
    expect(raw).not.toMatch(/git\s+push[^\n]*\bmain\b/);
  });

  test('docs/pr-receipt.md documents the public count, badge endpoint, >10% safeguard, and local reproduction', () => {
    const doc = fs.readFileSync(DOC_PATH, 'utf8');
    expect(doc).toContain('## Public count');
    expect(doc).toContain('bin/gstack-receipt-count');
    expect(doc).toContain('.github/workflows/receipt-count.yml');
    expect(doc).toContain('--verify-self');
    expect(doc).toContain('repo-only');
    expect(doc).toContain('img.shields.io/endpoint');
    expect(doc).not.toMatch(/\b(?:Garry|Wintermute|FOUN-\d+|GSTA-\d+|GST-\d+)\b/);
  });
});
