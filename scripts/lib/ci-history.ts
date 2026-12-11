/**
 * The one reader of GitHub Actions history: run lists, run jobs, artifact
 * downloads and the free lane's CI flake ledgers. `scripts/eval-flake-rank.ts`
 * (pass-rates) and `scripts/test-health-report.ts` (test:health) both read CI
 * history through this module; every call goes through an injectable client so
 * the free tests never touch the network.
 *
 * Downloads are data only: artifacts are size-capped, name-checked and parsed,
 * never executed. A failed call throws; callers that report metrics turn the
 * error into a named "unavailable: <reason>" with `unavailableReason`, never 0.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { spawnSync } from '../../lib/spawn-sync';
import type { FlakeLedgerEntry } from '../test-free-shards';

// --- Clients ---

export interface WeeklyRun { id: number; attempt: number; sha: string; branch: string; createdAt: string; event?: string }
export interface RunArtifact { id: number; name: string; size: number }

/** The GitHub calls pass-rates makes; injectable so the free tests never touch the network. */
export interface HistoryFetcher {
  listRuns(repo: string, workflow: string, branch: string, limit: number): WeeklyRun[];
  listArtifacts(repo: string, runId: number): RunArtifact[];
  downloadZip(repo: string, artifactId: number, destination: string): void;
}

/** One GitHub REST page as parsed JSON, plus artifact zip downloads. */
export interface GhClient {
  getJson(apiPath: string): unknown;
  downloadZip(repo: string, artifactId: number, destination: string): void;
}

/** Per-file cap for downloaded artifacts: CI history is parsed as data only, never executed. */
export const TRIAL_OUTCOMES_MAX_BYTES = 8 * 1024 * 1024;

function gh(args: string[]): Buffer {
  const result = spawnSync('gh', args, { timeout: 300_000, maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${String(result.stderr || result.error || '').trim()}`);
  return result.stdout;
}

function jsonLines<T>(buffer: Buffer): T[] {
  return buffer.toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
}

export const GH_CLIENT: GhClient = {
  getJson: (apiPath) => JSON.parse(gh(['api', apiPath]).toString('utf8')),
  downloadZip: (repo, artifactId, destination) => fs.writeFileSync(destination, gh(['api', `repos/${repo}/actions/artifacts/${artifactId}/zip`])),
};

export const GH_HISTORY: HistoryFetcher = {
  listRuns: (repo, workflow, branch, limit): WeeklyRun[] => jsonLines(gh(['api',
    `repos/${repo}/actions/workflows/${workflow}/runs?${branch ? `branch=${encodeURIComponent(branch)}&` : ''}status=completed&per_page=${limit}`,
    '--jq', '.workflow_runs[] | {id, attempt: .run_attempt, sha: .head_sha, branch: .head_branch, createdAt: .created_at, event}'])),
  listArtifacts: (repo, runId): RunArtifact[] => jsonLines(gh(['api', `repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`,
    '--paginate', '--jq', '.artifacts[] | select(.expired | not) | {id, name, size: .size_in_bytes}'])),
  downloadZip: GH_CLIENT.downloadZip,
};

/**
 * A named reason plus the next step for a failed GitHub read (DX-6): rate
 * limits, server errors, auth and a missing CLI each say what to do next.
 */
export function unavailableReason(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
  if (/rate limit|secondary rate|abuse detection/i.test(message)) {
    return `GitHub API rate limit (${message.slice(0, 160)}); next: \`gh api rate_limit --jq .resources.core.reset\` gives the reset time, rerun after it`;
  }
  if (/HTTP 5\d\d|\b50[0234]\b|bad gateway|service unavailable|gateway time-?out/i.test(message)) {
    return `GitHub API server error (${message.slice(0, 160)}); next: rerun later, the history is unchanged`;
  }
  if (/ENOENT|not found: gh|command not found/i.test(message)) {
    return 'gh CLI not installed; next: install it (https://cli.github.com) and run `gh auth login`';
  }
  if (/HTTP 401|HTTP 403|auth|not logged|credentials/i.test(message)) {
    return `gh cannot read this repository (${message.slice(0, 160)}); next: \`gh auth status\` and \`gh auth login\` with repo read access`;
  }
  if (/HTTP 404|not found/i.test(message)) {
    return `not found (${message.slice(0, 160)}); next: check --repo and that the workflow or artifact still exists (artifacts expire)`;
  }
  return `${message.slice(0, 200) || 'unknown error'}; next: fix the input named above, then rerun`;
}

// --- Runs, jobs and artifacts ---

export interface CiRun {
  id: number; attempt: number; sha: string; branch: string; event: string;
  status: string; conclusion: string | null; createdAt: string; updatedAt: string; startedAt: string;
  prNumbers: number[];
}

export interface CiJob { id: number; name: string; conclusion: string | null; startedAt: string | null; completedAt: string | null }
export type TruncatedList<T> = T[] & { truncated?: boolean };
export interface PaginatedListResult<T> { items: T[]; truncated: boolean }

const PAGE = 100;

function attachTruncatedFlag<T>(items: T[], truncated: boolean): TruncatedList<T> {
  Object.defineProperty(items, 'truncated', { value: truncated, enumerable: false, configurable: true });
  return items as TruncatedList<T>;
}

/** The runs API's `created` filter, by UTC day (both ends inclusive): `>=since`, or `since..until` when the window has an end. */
export function createdFilter(since: string, until?: string): string {
  return `created=${encodeURIComponent(until ? `${since.slice(0, 10)}..${until.slice(0, 10)}` : `>=${since.slice(0, 10)}`)}`;
}

/**
 * Every completed run of `workflow` created at or after `since` (and before
 * `until` when given), newest first, paging until a page is short (the
 * `created` filter bounds the range server-side). Sets non-enumerable
 * `.truncated` to `true` (and invokes `opts.onTruncated`) when the page cap
 * is reached with a full page or server total_count exceeds fetched items.
 * A failure on any page throws: a partial history is never silently returned.
 */
export function listWorkflowRuns(client: GhClient, repo: string, workflow: string,
  opts: { since: string; until?: string; branch?: string; event?: string; maxPages?: number; onTruncated?: (info: { pagesRead: number }) => void }): TruncatedList<CiRun> {
  const out: CiRun[] = [];
  const maxPages = opts.maxPages ?? 20;
  let truncated = false;
  let totalRaw = 0;
  const query = [`status=completed`, `per_page=${PAGE}`, createdFilter(opts.since, opts.until),
    ...(opts.branch ? [`branch=${encodeURIComponent(opts.branch)}`] : []), ...(opts.event ? [`event=${encodeURIComponent(opts.event)}`] : [])];
  for (let page = 1; page <= maxPages; page++) {
    const body = client.getJson(`repos/${repo}/actions/workflows/${workflow}/runs?${query.join('&')}&page=${page}`) as { workflow_runs?: any[]; total_count?: number };
    const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
    totalRaw += runs.length;
    for (const run of runs) {
      const created = Date.parse(String(run.created_at));
      if (!(created >= Date.parse(opts.since)) || (opts.until && created >= Date.parse(opts.until))) continue;
      if ((opts.branch && run.head_branch !== opts.branch) || (opts.event && run.event !== opts.event)) continue;
      out.push({ id: Number(run.id), attempt: Number(run.run_attempt ?? 1), sha: String(run.head_sha ?? ''), branch: String(run.head_branch ?? ''),
        event: String(run.event ?? ''), status: String(run.status ?? ''), conclusion: run.conclusion ?? null,
        createdAt: String(run.created_at ?? ''), updatedAt: String(run.updated_at ?? ''), startedAt: String(run.run_started_at ?? run.created_at ?? ''),
        prNumbers: Array.isArray(run.pull_requests) ? run.pull_requests.map((pr: any) => Number(pr.number)).filter(Number.isFinite) : [] });
    }
    if (runs.length < PAGE) break;
    if (page === maxPages && (typeof body?.total_count !== 'number' || body.total_count > totalRaw)) {
      truncated = true;
      opts.onTruncated?.({ pagesRead: page });
    }
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return attachTruncatedFlag(out, truncated);
}

/** Explicit `{ items, truncated }` wrapper over `listWorkflowRuns`. */
export function listWorkflowRunsWithStatus(client: GhClient, repo: string, workflow: string,
  opts: { since: string; until?: string; branch?: string; event?: string; maxPages?: number }): PaginatedListResult<CiRun> {
  const items = listWorkflowRuns(client, repo, workflow, opts);
  return { items, truncated: Boolean(items.truncated) };
}

/** Every job of one run attempt (all pages), with additive non-enumerable `.truncated` metadata. */
export function listRunJobs(client: GhClient, repo: string, runId: number, attempt = 1, maxPages = 10): TruncatedList<CiJob> {
  const out: CiJob[] = [];
  let truncated = false;
  for (let page = 1; page <= maxPages; page++) {
    const body = client.getJson(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${PAGE}&page=${page}`) as { jobs?: any[]; total_count?: number };
    const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
    out.push(...jobs.map(job => ({ id: Number(job.id), name: String(job.name ?? ''), conclusion: job.conclusion ?? null,
      startedAt: job.started_at ?? null, completedAt: job.completed_at ?? null })));
    if (jobs.length < PAGE) break;
    if (page === maxPages && (typeof body?.total_count !== 'number' || body.total_count > out.length)) {
      truncated = true;
    }
  }
  return attachTruncatedFlag(out, truncated);
}

/** Explicit `{ items, truncated }` wrapper over `listRunJobs`. */
export function listRunJobsWithStatus(client: GhClient, repo: string, runId: number, attempt = 1, maxPages = 10): PaginatedListResult<CiJob> {
  const items = listRunJobs(client, repo, runId, attempt, maxPages);
  return { items, truncated: Boolean(items.truncated) };
}

/** Unexpired artifacts of one run (all pages), with additive non-enumerable `.truncated` metadata. */
export function listRunArtifacts(client: GhClient, repo: string, runId: number, maxPages = 10): TruncatedList<RunArtifact> {
  const out: RunArtifact[] = [];
  let truncated = false;
  let totalRaw = 0;
  for (let page = 1; page <= maxPages; page++) {
    const body = client.getJson(`repos/${repo}/actions/runs/${runId}/artifacts?per_page=${PAGE}&page=${page}`) as { artifacts?: any[]; total_count?: number };
    const artifacts = Array.isArray(body?.artifacts) ? body.artifacts : [];
    totalRaw += artifacts.length;
    out.push(...artifacts.filter(artifact => !artifact.expired)
      .map(artifact => ({ id: Number(artifact.id), name: String(artifact.name ?? ''), size: Number(artifact.size_in_bytes ?? 0) })));
    if (artifacts.length < PAGE) break;
    if (page === maxPages && (typeof body?.total_count !== 'number' || body.total_count > totalRaw)) {
      truncated = true;
    }
  }
  return attachTruncatedFlag(out, truncated);
}

/** Explicit `{ items, truncated }` wrapper over `listRunArtifacts`. */
export function listRunArtifactsWithStatus(client: GhClient, repo: string, runId: number, maxPages = 10): PaginatedListResult<RunArtifact> {
  const items = listRunArtifacts(client, repo, runId, maxPages);
  return { items, truncated: Boolean(items.truncated) };
}

/** A HistoryFetcher over a GhClient (artifact listings memoized per run), so downloads share one cache and one parser. */
export function historyFetcher(client: GhClient): HistoryFetcher {
  const artifacts = new Map<string, RunArtifact[]>();
  return {
    listRuns: (repo, workflow, branch, limit) => listWorkflowRuns(client, repo, workflow, { since: '1970-01-01', branch, maxPages: 1 })
      .slice(0, limit).map(run => ({ id: run.id, attempt: run.attempt, sha: run.sha, branch: run.branch, createdAt: run.createdAt, event: run.event })),
    listArtifacts: (repo, runId) => {
      const key = `${repo}#${runId}`;
      if (!artifacts.has(key)) artifacts.set(key, listRunArtifacts(client, repo, runId));
      return artifacts.get(key)!;
    },
    downloadZip: (repo, artifactId, destination) => client.downloadZip(repo, artifactId, destination),
  };
}

/**
 * EVAL_POLICY v2 weekly history (W4b): scheduled runs on main plus main
 * dispatches, never a branch dispatch, so back-to-back validation runs on a
 * branch neither feed pass rates nor count as weeks for quarantine expiry.
 */
export function isWeeklyHistoryRun(run: Pick<WeeklyRun, 'branch' | 'event'>): boolean {
  return run.branch === 'main' && (run.event === 'schedule' || run.event === 'workflow_dispatch');
}

/**
 * Branch census runs whose trials may pool into a case's main series (D1
 * option b, approved 2026-10-05): any completed non-main run of the census
 * workflow. A pooled trial counts only toward a series main has also run
 * (same case-owned bytes, HARNESS_VERSION, model and CLI); weeks for
 * quarantine expiry still come from isWeeklyHistoryRun alone.
 */
export function isPooledTrialRun(run: Pick<WeeklyRun, 'branch'>): boolean {
  return run.branch !== '' && run.branch !== 'main';
}

/** The last `limit` completed runs of `workflow` on each branch, newest first, deduplicated. */
export function listWeeklyRuns(opts: { repo: string; workflow: string; branches: string[]; limit: number; fetcher?: HistoryFetcher }): WeeklyRun[] {
  const fetcher = opts.fetcher ?? GH_HISTORY;
  const runs = new Map<number, WeeklyRun>();
  for (const branch of opts.branches) for (const run of fetcher.listRuns(opts.repo, opts.workflow, branch, opts.limit)) runs.set(run.id, run);
  return [...runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const MAX_ZIP_ENTRIES = 10_000;
const MAX_ZIP_CD_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_EXTRACTION_RATIO = 16;
const MAX_EXTRACTED_BYTES_CEILING = 1024 * 1024 * 1024;
const MAX_INFLATE_OUTPUT = 0x100000000;
const CACHE_MARKER_VERSION = 2;
const ZIP_SIG_LOCAL = 0x04034b50;
const ZIP_SIG_CENTRAL = 0x02014b50;
const ZIP_SIG_EOCD = 0x06054b50;
const ZIP_SIG_ZIP64_EOCD = 0x06064b50;
const ZIP_SIG_ZIP64_LOCATOR = 0x07064b50;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

interface ZipCentralEntry {
  rawName: string;
  rawNameBytes: Buffer;
  versionMadeBy: number;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttr: number;
  localHeaderOffset: number;
}

interface CacheMarker {
  version: typeof CACHE_MARKER_VERSION;
  compressedBytes: number;
  extractedBytes: number;
}

function readBigUInt64Safe(buf: Buffer, offset: number, label: string): number {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`zip ${label} exceeds safe integer range`);
  return Number(value);
}

function readFileSlice(fd: number, offset: number, length: number): Buffer {
  const out = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, out, done, length - done, offset + done);
    if (n <= 0) throw new Error('corrupt zip: unexpected end of file');
    done += n;
  }
  return out;
}

function decodeZipFileName(rawNameBytes: Buffer, flags: number): string {
  if ((flags & 0x0800) !== 0) {
    try {
      return UTF8_FATAL.decode(rawNameBytes);
    } catch {
      throw new Error('corrupt zip: invalid UTF-8 entry name');
    }
  }
  let ascii = true;
  for (let i = 0; i < rawNameBytes.length; i++) {
    if (rawNameBytes[i]! >= 0x80) { ascii = false; break; }
  }
  if (ascii) return rawNameBytes.toString('ascii');
  let out = '';
  for (let i = 0; i < rawNameBytes.length; i++) {
    const b = rawNameBytes[i]!;
    out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80]!;
  }
  return out;
}

function findZipCentralDirectory(fd: number, fileSize: number, maxEntries: number): { cdOffset: number; cdSize: number; totalEntries: number } {
  if (fileSize < 22) throw new Error('corrupt zip: archive truncated');
  const tailLen = Math.min(fileSize, 22 + 0xffff);
  const tailStart = fileSize - tailLen;
  const tail = readFileSlice(fd, tailStart, tailLen);
  let relEocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === ZIP_SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
      relEocd = i;
      break;
    }
  }
  if (relEocd < 0) throw new Error('corrupt zip: missing end of central directory');
  const eocdOffset = tailStart + relEocd;

  let disk = tail.readUInt16LE(relEocd + 4);
  let cdDisk = tail.readUInt16LE(relEocd + 6);
  let diskEntries = tail.readUInt16LE(relEocd + 8);
  let totalEntries = tail.readUInt16LE(relEocd + 10);
  let cdSize = tail.readUInt32LE(relEocd + 12);
  let cdOffset = tail.readUInt32LE(relEocd + 16);
  let cdLimit = eocdOffset;

  if (disk === 0xffff || cdDisk === 0xffff || diskEntries === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocdOffset - 20;
    if (loc < 0) throw new Error('corrupt zip: missing ZIP64 locator');
    const locBuf = readFileSlice(fd, loc, 20);
    if (locBuf.readUInt32LE(0) !== ZIP_SIG_ZIP64_LOCATOR) throw new Error('corrupt zip: missing ZIP64 locator');
    const zip64Disk = locBuf.readUInt32LE(4);
    const zip64Offset = readBigUInt64Safe(locBuf, 8, 'ZIP64 EOCD offset');
    const totalDisks = locBuf.readUInt32LE(16);
    if (zip64Disk !== 0 || totalDisks > 1) throw new Error('unsupported multi-disk zip');
    if (zip64Offset > loc - 56) throw new Error('corrupt zip: invalid ZIP64 EOCD');
    const z64 = readFileSlice(fd, zip64Offset, 56);
    if (z64.readUInt32LE(0) !== ZIP_SIG_ZIP64_EOCD) throw new Error('corrupt zip: invalid ZIP64 EOCD');
    disk = z64.readUInt32LE(16);
    cdDisk = z64.readUInt32LE(20);
    diskEntries = readBigUInt64Safe(z64, 24, 'ZIP64 entry count');
    totalEntries = readBigUInt64Safe(z64, 32, 'ZIP64 total entries');
    cdSize = readBigUInt64Safe(z64, 40, 'ZIP64 central directory size');
    cdOffset = readBigUInt64Safe(z64, 48, 'ZIP64 central directory offset');
    cdLimit = zip64Offset;
  }

  if (disk !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) throw new Error('unsupported multi-disk zip');
  if (totalEntries > maxEntries) throw new Error(`zip exceeds maximum entry count (${totalEntries} > ${maxEntries})`);
  if (cdSize > MAX_ZIP_CD_BYTES) throw new Error(`zip central directory exceeds limit (${cdSize} > ${MAX_ZIP_CD_BYTES} bytes)`);
  if (cdOffset > cdLimit || cdSize > cdLimit - cdOffset) throw new Error('corrupt zip: central directory out of bounds');
  return { cdOffset, cdSize, totalEntries };
}

function parseZipCentralEntries(cdBuf: Buffer, totalEntries: number): ZipCentralEntry[] {
  const entries: ZipCentralEntry[] = [];
  const cdEnd = cdBuf.length;
  let pos = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || cdBuf.readUInt32LE(pos) !== ZIP_SIG_CENTRAL) throw new Error('corrupt zip: invalid central directory header');
    const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
    const flags = cdBuf.readUInt16LE(pos + 8);
    const method = cdBuf.readUInt16LE(pos + 10);
    const crc32 = cdBuf.readUInt32LE(pos + 16);
    let compressedSize = cdBuf.readUInt32LE(pos + 20);
    let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    let diskStart = cdBuf.readUInt16LE(pos + 34);
    const externalAttr = cdBuf.readUInt32LE(pos + 38);
    let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) throw new Error('corrupt zip: central directory entry truncated');

    const rawNameBytes = cdBuf.subarray(pos + 46, pos + 46 + nameLen);
    const rawName = decodeZipFileName(rawNameBytes, flags);
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff || diskStart === 0xffff) {
      let ep = pos + 46 + nameLen;
      const extraEnd = ep + extraLen;
      let foundZip64 = false;
      while (ep + 4 <= extraEnd) {
        const tag = cdBuf.readUInt16LE(ep);
        const len = cdBuf.readUInt16LE(ep + 2);
        if (ep + 4 + len > extraEnd) throw new Error('corrupt zip: truncated extra field');
        if (tag === 0x0001) {
          let p = ep + 4;
          const fieldEnd = p + len;
          if (uncompressedSize === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error('corrupt zip: truncated ZIP64 uncompressed size');
            uncompressedSize = readBigUInt64Safe(cdBuf, p, 'uncompressed size');
            p += 8;
          }
          if (compressedSize === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error('corrupt zip: truncated ZIP64 compressed size');
            compressedSize = readBigUInt64Safe(cdBuf, p, 'compressed size');
            p += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error('corrupt zip: truncated ZIP64 local header offset');
            localHeaderOffset = readBigUInt64Safe(cdBuf, p, 'local header offset');
            p += 8;
          }
          if (diskStart === 0xffff) {
            if (p + 4 > fieldEnd) throw new Error('corrupt zip: truncated ZIP64 disk start');
            diskStart = cdBuf.readUInt32LE(p);
          }
          foundZip64 = true;
          break;
        }
        ep += 4 + len;
      }
      if (!foundZip64) throw new Error(`corrupt zip: missing ZIP64 extra field for ${rawName}`);
    }
    if (diskStart !== 0) throw new Error('unsupported multi-disk zip');
    entries.push({ rawName, rawNameBytes, versionMadeBy, flags, method, crc32, compressedSize, uncompressedSize, externalAttr, localHeaderOffset });
    pos = nextPos;
  }
  if (pos !== cdEnd) throw new Error('corrupt zip: central directory size mismatch');
  return entries;
}

function resolveSafeZipEntryPath(rawName: string, isDir: boolean, resolvedRoot: string): { destPath: string | null; safeParts: string[] } {
  if (!rawName || rawName.includes('\0')) throw new Error(`unsafe zip entry path: ${JSON.stringify(rawName)}`);
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) throw new Error(`unsafe zip entry path: ${rawName}`);
  const trimmed = isDir ? normalized.replace(/\/+$/, '') : normalized;
  if (!isDir && trimmed.endsWith('/')) throw new Error(`unsafe zip entry path: ${rawName}`);
  const rawParts = trimmed === '' ? [] : trimmed.split('/');
  const safeParts: string[] = [];
  for (const part of rawParts) {
    if (part === '..') throw new Error(`unsafe zip entry path (traversal): ${rawName}`);
    if (part === '') throw new Error(`unsafe zip entry path: ${rawName}`);
    if (part === '.') continue;
    if (part.includes(':')) throw new Error(`unsafe zip entry path (colon not allowed): ${rawName}`);
    if (WINDOWS_RESERVED_NAME.test(part.replace(/[. ]+$/, ''))) throw new Error(`unsafe zip entry path (reserved name): ${rawName}`);
    safeParts.push(part);
  }
  if (safeParts.length === 0) {
    if (isDir) return { destPath: null, safeParts };
    throw new Error(`unsafe zip entry path: ${rawName}`);
  }
  const firstSegment = safeParts[0]!.replace(/[. ]+$/, '').toLowerCase();
  if (safeParts.length === 1 && (firstSegment === '.complete' || firstSegment === 'artifact.zip')) {
    throw new Error(`unsafe zip entry path (reserved): ${rawName}`);
  }
  const target = path.resolve(resolvedRoot, ...safeParts);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  if (!target.startsWith(rootPrefix)) throw new Error(`unsafe zip entry path (escapes root): ${rawName}`);
  return { destPath: target, safeParts };
}

function readLocalEntryPayload(fd: number, entry: ZipCentralEntry, cdOffset: number): Buffer {
  const loc = entry.localHeaderOffset;
  if (loc > cdOffset - 30) throw new Error(`corrupt zip: invalid local header for ${entry.rawName}`);
  const lh = readFileSlice(fd, loc, 30);
  if (lh.readUInt32LE(0) !== ZIP_SIG_LOCAL) throw new Error(`corrupt zip: invalid local header for ${entry.rawName}`);
  if ((lh.readUInt16LE(6) & 0x0041) !== 0) throw new Error(`encrypted zip entry not supported: ${entry.rawName}`);
  if (lh.readUInt16LE(8) !== entry.method) throw new Error(`corrupt zip: method mismatch for ${entry.rawName}`);
  const localNameLen = lh.readUInt16LE(26);
  const localExtraLen = lh.readUInt16LE(28);
  const dataStart = loc + 30 + localNameLen + localExtraLen;
  if (dataStart > cdOffset || entry.compressedSize > cdOffset - dataStart) {
    throw new Error(`corrupt zip: entry data out of bounds for ${entry.rawName}`);
  }
  if (!readFileSlice(fd, loc + 30, localNameLen).equals(entry.rawNameBytes)) {
    throw new Error(`corrupt zip: local/central filename mismatch for ${entry.rawName}`);
  }
  return entry.compressedSize === 0 ? Buffer.alloc(0) : readFileSlice(fd, dataStart, entry.compressedSize);
}

function extractZipFile(zipPath: string, destDir: string, maxBytes: number, maxExtractedBytes: number): { compressedBytes: number; extractedBytes: number } {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) throw new Error(`invalid maxBytes: ${maxBytes}`);
  if (!Number.isFinite(maxExtractedBytes) || maxExtractedBytes < 0) throw new Error(`invalid maxExtractedBytes: ${maxExtractedBytes}`);
  const fd = fs.openSync(zipPath, 'r');
  try {
    const compressedBytes = fs.fstatSync(fd).size;
    if (compressedBytes > maxBytes) throw new Error(`archive exceeds size limit (${compressedBytes} > ${maxBytes} bytes)`);
    const { cdOffset, cdSize, totalEntries } = findZipCentralDirectory(fd, compressedBytes, MAX_ZIP_ENTRIES);
    const cdBuf = cdSize === 0 ? Buffer.alloc(0) : readFileSlice(fd, cdOffset, cdSize);
    const entries = parseZipCentralEntries(cdBuf, totalEntries);
    const resolvedRoot = fs.realpathSync(destDir);

    let declaredTotal = 0;
    const seenFiles = new Set<string>();
    const seenDirs = new Set<string>();
    const requiredDirs = new Set<string>();
    const validated = entries.map(entry => {
      if ((entry.flags & 0x0041) !== 0) throw new Error(`encrypted zip entry not supported: ${entry.rawName}`);
      const hostOs = entry.versionMadeBy >>> 8;
      const unixType = (entry.externalAttr >>> 16) & 0o170000;
      if (unixType === 0o120000) throw new Error(`symlink zip entry rejected: ${entry.rawName}`);
      if (unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) {
        throw new Error(`special file zip entry rejected: ${entry.rawName}`);
      }
      if ((hostOs === 0 || hostOs === 10 || hostOs === 11 || hostOs === 14) && (entry.externalAttr & 0x0400) !== 0) {
        throw new Error(`reparse-point zip entry rejected: ${entry.rawName}`);
      }
      const isDir = entry.rawName.endsWith('/') || entry.rawName.endsWith('\\')
        || ((hostOs === 3 || hostOs === 19) && unixType === 0o040000)
        || ((hostOs === 0 || hostOs === 10 || hostOs === 14) && (entry.externalAttr & 0x10) !== 0 && entry.uncompressedSize === 0);
      if (entry.method !== 0 && entry.method !== 8) throw new Error(`unsupported zip compression method ${entry.method} for ${entry.rawName}`);
      if (isDir && entry.uncompressedSize !== 0) throw new Error(`corrupt zip: directory entry has payload: ${entry.rawName}`);
      if (entry.method === 0 && entry.compressedSize !== entry.uncompressedSize) {
        throw new Error(`corrupt zip: stored entry size mismatch for ${entry.rawName}`);
      }
      if (entry.uncompressedSize > maxExtractedBytes || declaredTotal > maxExtractedBytes - entry.uncompressedSize) {
        throw new Error(`zip uncompressed size exceeds limit (${maxExtractedBytes} bytes)`);
      }
      declaredTotal += entry.uncompressedSize;
      const { destPath, safeParts } = resolveSafeZipEntryPath(entry.rawName, isDir, resolvedRoot);
      const relKey = safeParts.join('/').toLowerCase();
      for (let depth = 1; depth < safeParts.length; depth++) requiredDirs.add(safeParts.slice(0, depth).join('/').toLowerCase());
      if (isDir) {
        if (relKey) seenDirs.add(relKey);
      } else {
        if (seenFiles.has(relKey)) throw new Error(`duplicate zip entry path: ${entry.rawName}`);
        seenFiles.add(relKey);
      }
      return { entry, isDir, destPath };
    });
    for (const fileKey of seenFiles) {
      if (seenDirs.has(fileKey) || requiredDirs.has(fileKey)) {
        throw new Error(`conflicting file and directory zip entry: ${fileKey}`);
      }
    }

    let extractedBytes = 0;
    for (const { entry, isDir, destPath } of validated) {
      const compressed = readLocalEntryPayload(fd, entry, cdOffset);
      if (isDir) {
        if (entry.method === 8 && compressed.length > 0) {
          const decoded = zlib.inflateRawSync(compressed, { maxOutputLength: 1 });
          if (decoded.length !== 0 || (zlib.crc32(decoded) >>> 0) !== entry.crc32) {
            throw new Error(`corrupt zip: directory entry has payload: ${entry.rawName}`);
          }
        }
        if (destPath !== null) fs.mkdirSync(destPath, { recursive: true });
        continue;
      }
      const remaining = maxExtractedBytes - extractedBytes;
      let data: Buffer;
      if (entry.method === 0) {
        if (compressed.length > remaining) throw new Error(`zip uncompressed size exceeds limit (${maxExtractedBytes} bytes)`);
        data = compressed;
      } else {
        try {
          data = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, Math.min(remaining, MAX_INFLATE_OUTPUT)) });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
            throw new Error(`zip uncompressed size exceeds limit (${maxExtractedBytes} bytes)`);
          }
          throw error;
        }
        if (data.length > remaining) throw new Error(`zip uncompressed size exceeds limit (${maxExtractedBytes} bytes)`);
      }
      if (data.length !== entry.uncompressedSize) throw new Error(`corrupt zip: uncompressed size mismatch for ${entry.rawName}`);
      if ((zlib.crc32(data) >>> 0) !== entry.crc32) throw new Error(`corrupt zip: CRC mismatch for ${entry.rawName}`);
      extractedBytes += data.length;
      fs.mkdirSync(path.dirname(destPath!), { recursive: true });
      fs.writeFileSync(destPath!, data);
    }
    return { compressedBytes, extractedBytes };
  } finally {
    fs.closeSync(fd);
  }
}

function readCacheMarker(dir: string): CacheMarker | null {
  const markerPath = path.join(dir, '.complete');
  try {
    if (!fs.lstatSync(markerPath).isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (parsed && parsed.version === CACHE_MARKER_VERSION
      && Number.isSafeInteger(parsed.compressedBytes) && parsed.compressedBytes >= 0
      && Number.isSafeInteger(parsed.extractedBytes) && parsed.extractedBytes >= 0) {
      return parsed as CacheMarker;
    }
    return null;
  } catch {
    return null;
  }
}

function enforceCacheMarkerLimits(marker: CacheMarker, artifactName: string, maxBytes: number, maxExtractedBytes: number): void {
  if (marker.compressedBytes > maxBytes) {
    throw new Error(`unzip failed for ${artifactName}: archive exceeds size limit (${marker.compressedBytes} > ${maxBytes} bytes)`);
  }
  if (marker.extractedBytes > maxExtractedBytes) {
    throw new Error(`unzip failed for ${artifactName}: zip uncompressed size exceeds limit (${maxExtractedBytes} bytes)`);
  }
}

function publishExtractedDir(stageOut: string, dir: string, runDir: string, artifactName: string, maxBytes: number, maxExtractedBytes: number): void {
  if (fs.existsSync(dir)) {
    const existing = readCacheMarker(dir);
    if (existing) {
      enforceCacheMarkerLimits(existing, artifactName, maxBytes, maxExtractedBytes);
      return;
    }
    const staleDir = path.join(runDir, `.stale-${artifactName}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      fs.renameSync(dir, staleDir);
      fs.rmSync(staleDir, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        const raced = readCacheMarker(dir);
        if (raced) { enforceCacheMarkerLimits(raced, artifactName, maxBytes, maxExtractedBytes); return; }
      }
      if (code !== 'ENOENT') throw error;
    }
  }
  try {
    fs.renameSync(stageOut, dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM' || code === 'EACCES') {
      const winner = readCacheMarker(dir);
      if (winner) {
        enforceCacheMarkerLimits(winner, artifactName, maxBytes, maxExtractedBytes);
        return;
      }
    }
    throw error;
  }
}

/**
 * Download the artifacts of one run whose names match into a per-run cache
 * directory (reused on later calls) and return the extracted directories.
 * Oversized or oddly named artifacts are skipped: downloads are data only.
 */
export function downloadRunArtifacts(opts: { repo: string; run: Pick<WeeklyRun, 'id'>; match: (name: string) => boolean; cacheDir: string;
  fetcher?: HistoryFetcher; maxBytes?: number; maxExtractedBytes?: number; artifacts?: RunArtifact[] }): string[] {
  if (!Number.isSafeInteger(opts.run.id) || opts.run.id < 0) throw new Error(`invalid run id: ${opts.run.id}`);
  const fetcher = opts.fetcher ?? GH_HISTORY;
  const maxBytes = opts.maxBytes ?? TRIAL_OUTCOMES_MAX_BYTES;
  const maxExtractedBytes = opts.maxExtractedBytes ?? Math.max(maxBytes, Math.min(maxBytes * DEFAULT_MAX_EXTRACTION_RATIO, MAX_EXTRACTED_BYTES_CEILING));
  const runDir = path.join(opts.cacheDir, `${opts.run.id}`);
  const dirs: string[] = [];
  for (const artifact of opts.artifacts ?? fetcher.listArtifacts(opts.repo, opts.run.id)) {
    if (!opts.match(artifact.name) || artifact.name === '.' || artifact.name === '..' || !/^[A-Za-z0-9._-]+$/.test(artifact.name)) continue;
    if (WINDOWS_RESERVED_NAME.test(artifact.name.replace(/[. ]+$/, ''))) continue;
    if (!Number.isFinite(artifact.size) || artifact.size < 0 || artifact.size > maxBytes) continue;
    const dir = path.join(runDir, artifact.name);
    const cached = readCacheMarker(dir);
    if (cached) {
      enforceCacheMarkerLimits(cached, artifact.name, maxBytes, maxExtractedBytes);
      dirs.push(dir);
      continue;
    }
    fs.mkdirSync(runDir, { recursive: true });
    const stageDir = fs.mkdtempSync(path.join(runDir, `.tmp-${artifact.name}-`));
    const zip = path.join(stageDir, 'artifact.zip');
    const stageOut = path.join(stageDir, 'out');
    try {
      fs.mkdirSync(stageOut, { recursive: true });
      fetcher.downloadZip(opts.repo, artifact.id, zip);
      let stats: { compressedBytes: number; extractedBytes: number };
      try {
        stats = extractZipFile(zip, stageOut, maxBytes, maxExtractedBytes);
      } catch (error) {
        throw new Error(`unzip failed for ${artifact.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const marker: CacheMarker = { version: CACHE_MARKER_VERSION, compressedBytes: stats.compressedBytes, extractedBytes: stats.extractedBytes };
      fs.writeFileSync(path.join(stageOut, '.complete'), JSON.stringify(marker));
      publishExtractedDir(stageOut, dir, runDir, artifact.name, maxBytes, maxExtractedBytes);
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    dirs.push(dir);
  }
  return dirs;
}

/** Every regular file under `dir` whose basename matches, recursively. */
export function filesUnder(dir: string, match: (base: string) => boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter(name => match(path.basename(name)))
    .map(name => path.join(dir, name))
    .filter(full => { try { return fs.lstatSync(full).isFile(); } catch { return false; } });
}

// --- Free-lane flake ledgers (W7a) ---

/** Per-line parse: one torn or hand-edited JSONL line drops that line, never the file. */
export function parseFlakeLedger(text: string): FlakeLedgerEntry[] {
  const out: FlakeLedgerEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && entry.kind === 'flaky-pass' && typeof entry.file === 'string') out.push(entry);
    } catch { /* torn line: skip */ }
  }
  return out;
}

/** Every flaky-pass entry in the `*.jsonl` files under a directory of downloaded `flake-ledger-*` artifacts. */
export function readFlakeLedgerDir(dir: string): FlakeLedgerEntry[] {
  return filesUnder(dir, base => base.endsWith('.jsonl')).flatMap(file => parseFlakeLedger(fs.readFileSync(file, 'utf8')));
}

/** The pre-registered flaky-file rule (CEO-15): > 5% of main free-tests runs over a window of >= 20 runs. */
export const FLAKE_POLICY = { maxRate: 0.05, minRuns: 20 } as const;

export interface FlakyFile { file: string; flakyRuns: number; entries: number; rate: number; enforced: boolean; failing: boolean }
/** `skipped`: reused main pushes left out of the window (reuseChecker); `note`: runs that could not be checked. */
export interface FlakeWindow { runs: number; flakyRuns: number; since: string; files: FlakyFile[]; enforceable: boolean; skipped?: number; note?: string }

/** The most job listings one reuseChecker spends. */
export const REUSE_LOOKUPS_MAX = 40;

/**
 * Finds runs that reused their merged pull request's verified run (#3709): such
 * a run uploads no artifact but the planner's `free-plan` (the planner runs
 * beside `reuse`, GST-3303) and its `reuse` job succeeds, because every suite
 * job was skipped. It holds no flake evidence, so flake counts leave it out of
 * their runs and their denominator (#3725). A run with any other artifact costs
 * no call. A run with none costs one job listing, at most REUSE_LOOKUPS_MAX per
 * checker; past the cap, or when the listing fails, the run counts as it did
 * before #3725 and note() says so.
 */
export function reuseChecker(client: GhClient, repo: string) {
  let lookups = 0;
  let unchecked = 0;
  let reason = '';
  return {
    reused(run: Pick<CiRun, 'id' | 'attempt'>, artifactNames: string[]): boolean {
      if (artifactNames.some(name => name !== 'free-plan')) return false;
      if (lookups >= REUSE_LOOKUPS_MAX) { unchecked++; reason ||= `cap of ${REUSE_LOOKUPS_MAX} job listings reached`; return false; }
      lookups++;
      try {
        return listRunJobs(client, repo, run.id, run.attempt).some(job => job.name === 'reuse' && job.conclusion === 'success');
      } catch (error) { unchecked++; reason ||= unavailableReason(error); return false; }
    },
    note: (): string | undefined => (unchecked
      ? `${unchecked} run(s) with no shard artifacts not checked for main-push reuse (${reason}); counted as before #3725` : undefined),
  };
}

/**
 * Rank files by the share of runs in which they needed the retry pass. A file
 * fails only when the window holds at least `minRuns` runs and its rate is
 * strictly above `maxRate`; a thinner window is report-only.
 */
export function rankFlakyFiles(runEntries: Map<number, FlakeLedgerEntry[]>, runCount: number, since: string,
  policy: { maxRate: number; minRuns: number } = FLAKE_POLICY): FlakeWindow {
  const perFile = new Map<string, { runs: Set<number>; entries: number }>();
  for (const [runId, entries] of runEntries) for (const entry of entries) {
    const slot = perFile.get(entry.file) ?? { runs: new Set<number>(), entries: 0 };
    slot.runs.add(runId);
    slot.entries += 1;
    perFile.set(entry.file, slot);
  }
  const enforceable = runCount >= policy.minRuns;
  const files = [...perFile].map(([file, slot]) => {
    const rate = runCount ? slot.runs.size / runCount : 0;
    return { file, flakyRuns: slot.runs.size, entries: slot.entries, rate, enforced: enforceable, failing: enforceable && rate > policy.maxRate };
  }).sort((a, b) => b.rate - a.rate || a.file.localeCompare(b.file));
  return { runs: runCount, flakyRuns: runEntries.size, since, files, enforceable };
}

/**
 * Read the flake ledgers of main's completed free-tests runs: the runs created
 * in the last `sinceDays`, widened to the newest `minRuns` runs (within
 * `maxLookbackDays`) so the 5% rule has a window of at least 20 runs. Reused
 * main pushes (reuseChecker) are left out and older runs take their place. A
 * run with no `flake-ledger-*` artifact had no flaky passes (the upload is
 * skipped when the ledger file does not exist).
 */
export function readCiFlakeLedgers(opts: { client: GhClient; repo: string; sinceDays: number; now: number; cacheDir: string;
  minRuns?: number; maxLookbackDays?: number; workflow?: string }): FlakeWindow {
  const minRuns = opts.minRuns ?? FLAKE_POLICY.minRuns;
  const iso = (days: number) => new Date(opts.now - days * 86_400_000).toISOString();
  const rawAll = listWorkflowRuns(opts.client, opts.repo, opts.workflow ?? 'free-tests.yml',
    { since: iso(Math.max(opts.sinceDays, opts.maxLookbackDays ?? 60)), branch: 'main' });
  const all = rawAll.filter(run => run.conclusion === 'success' || run.conclusion === 'failure');
  const since = iso(opts.sinceDays);
  const recent = all.filter(run => run.createdAt >= since).length;
  const fetcher = historyFetcher(opts.client);
  const reuse = reuseChecker(opts.client, opts.repo);
  const window: CiRun[] = [];
  let skipped = 0;
  for (const [index, run] of all.entries()) {
    if (index >= recent && window.length >= minRuns) break;
    if (reuse.reused(run, fetcher.listArtifacts(opts.repo, run.id).map(artifact => artifact.name))) skipped++;
    else window.push(run);
  }
  const runEntries = new Map<number, FlakeLedgerEntry[]>();
  for (const run of window) {
    const dirs = downloadRunArtifacts({ repo: opts.repo, run, cacheDir: opts.cacheDir, fetcher, match: name => name.startsWith('flake-ledger-') });
    const entries = dirs.flatMap(readFlakeLedgerDir);
    if (entries.length) runEntries.set(run.id, entries);
  }
  const notes = [
    ...(rawAll.truncated ? ['workflow run history hit page cap (truncated); older runs in the lookback window were not scanned'] : []),
    ...(reuse.note() ? [reuse.note()!] : []),
  ];
  const note = notes.length > 0 ? notes.join('; ') : undefined;
  return { ...rankFlakyFiles(runEntries, window.length, window[window.length - 1]?.createdAt ?? since), skipped, ...(note ? { note } : {}) };
}

/** Markdown table of one run's merged flake ledgers, for a job summary. */
export function formatFlakeSummary(entries: FlakeLedgerEntry[]): string {
  if (entries.length === 0) return '### Free-suite flaky passes\n\nNone: every file passed on its first run.\n';
  const byFile = new Map<string, FlakeLedgerEntry[]>();
  for (const entry of entries) byFile.set(entry.file, [...(byFile.get(entry.file) ?? []), entry]);
  const rows = [...byFile].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([file, list]) => `| \`${file}\` | ${list.length} | ${[...new Set(list.map(entry => entry.shard).filter(shard => shard !== undefined))].join(', ') || '-'} |`);
  return ['### Free-suite flaky passes', '',
    `${entries.length} flaky pass(es) in ${byFile.size} file(s): each failed, then passed on the serial retry. They are green, not fixed.`, '',
    '| File | Flaky passes | Shard(s) |', '|---|---:|---|', ...rows, '',
    'Weekly enforcement: `bun run test:health --enforce` fails when a file flakes in more than 5% of main runs over at least 20 runs.', ''].join('\n');
}

// --- Repository ---

export function gitOutput(args: string[], cwd?: string): string | null {
  const result = spawnSync('git', args, { encoding: 'utf8', timeout: 5_000, cwd });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function repoSlug(cwd?: string): string {
  const url = gitOutput(['remote', 'get-url', 'origin'], cwd) ?? '';
  return url.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/)?.[1] ?? 'garrytan/gstack';
}
