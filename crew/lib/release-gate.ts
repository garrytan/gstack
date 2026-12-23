/**
 * The release gate (docs/ship-policy.md#release-gate): what a commit must pass before
 * crew/scripts/release-cut.ts may release it.
 *
 *   run     picks the newest commit on the gated branch that could be released, reruns the
 *           full-gate cases a change since the last gated commit can reach (every case when
 *           no earlier gate counts), and records the verdict in refs/notes/gstack-trains
 *           with the commit each pass came from. A case that failed once and passed its one
 *           rule-16 rerun is green and listed as flaky.
 *   status  stable, the last gate and pending commits.
 *
 * A failing case blocks only that commit, and only when it passes on Stable: a red gate
 * runs its failing cases on Stable's commit once, and one that fails there too is an
 * existing problem for the release notes. The gate never writes the stable branch.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DISPATCH_INPUTS, makeNonce } from '../../scripts/eval-bg';
import { pollDelayMs } from '../../lib/gh-poll';
import { ghFailureReason, type GhRunner } from '../scripts/recover-receipts';
import { type Git } from '../scripts/train-gate';
import type { CaseResult } from '../../scripts/lib/paid-rerun';
import { E2E_TIERS } from '../../test/helpers/touchfiles-data';
import { versionAtRef } from '../../lib/restamp';
import type { ReleaseGatePolicy } from '../../lib/release-gate-policy';
import { loadPolicyFromBase, mergePolicy, validatePolicy, type ShipPolicy } from '../../lib/ship-policy';
import { cmpVersion, parseVersion } from '../../lib/version-source';
import {
  NOTES_REF, fetchNotes, persistExclusive, repoIdentity,
  type ReleasePass, type ReleaseRecord,
} from './ship-queue-train-record';

/** The gate plus the one re-dispatch EVAL_POLICY.infraRedispatch allows an incomplete census. */
export const MAX_RELEASE_ATTEMPTS = 2;
/** Cron start jitter the cadence forgives. */
export const CADENCE_GRACE_HOURS = 1;
/** An open gate (a run past its budget) on an older commit is finished first for this many cadences; after that it stops holding up main's head. */
export const OPEN_GATE_CADENCES = 3;
/** Clock-skew margin subtracted from record timestamps when querying GitHub workflow_runs by created time. */
export const CLOCK_SKEW_MARGIN_MS = 120_000;
/** Minimum delay after a pre-dispatch PENDING record timestamp before an empty nonce search may authorize a dispatch. */
export const MIN_INDEXING_DELAY_MS = 60_000;
/** Window after dispatch acceptance before a missing run is recorded as INCOMPLETE (dispatch_unconfirmed). */
export const DISPATCH_CONFIRMATION_WINDOW_MS = 15 * 60_000;
/** Page size for GitHub Actions workflow_runs pagination. */
export const RUNS_PER_PAGE = 100;
/** Upper bound on paginated pages scanned before failing closed as an incomplete listing (GitHub caps filtered workflow_runs queries at 1,000 results = 10 pages of 100). */
export const MAX_RUN_PAGES = 10;
const SHA = /^[0-9a-f]{40}$/;
const HOUR = 3_600_000;
const GH_MS = 60_000;

export interface Run {
  id: number; status: string; conclusion: string | null; head_sha: string;
  display_title?: string; html_url?: string; run_attempt?: number; created_at?: string; event?: string;
}
export interface GateEnv {
  repo: string; repoRoot: string; remote: string; gh: GhRunner; git: Git;
  now: () => number; sleep: (ms: number) => void; random: () => string; pollMs: number;
  /** Epoch ms after which nothing waits on a run any more; the record stays resumable. */
  deadline: number;
}
export type GateAction = 'inert' | 'skipped' | 'dry-run' | 'gated' | 'held' | 'failed';
export interface GateOut { action: GateAction; sha: string | null; lines: string[] }

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 12) : 'none');
const usd = (n: number | null) => (n === null ? 'unknown' : n.toFixed(2));

/** The validated ship policy and its release_gate block from origin/<base> or --policy <file>. */
export function loadReleaseGatePolicy(
  repoRoot: string,
  o: { policyFile?: string; base?: string },
): { gate: ReleaseGatePolicy | null; policy: ShipPolicy; label: string } | { error: string } {
  if (o.policyFile) {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(o.policyFile, 'utf8')); } catch (e: any) { return { error: `${o.policyFile} is not readable JSON: ${e.message}` }; }
    const errors = validatePolicy(raw);
    if (errors.length) return { error: `${o.policyFile}: ${errors.map(e => `${e.path} ${e.message}`).join('; ')}` };
    const { policy } = mergePolicy(raw as Record<string, unknown>, o.policyFile);
    return { gate: policy.release_gate, policy, label: o.policyFile };
  }
  const loaded = loadPolicyFromBase(repoRoot, o.base ?? 'main');
  if ('unavailable' in loaded) return { error: `no reviewed policy: ${loaded.detail}` };
  if (loaded.errors.length) return { error: `${loaded.source.label}: ${loaded.errors.map(e => `${e.path} ${e.message}`).join('; ')}` };
  return { gate: loaded.policy.release_gate, policy: loaded.policy, label: loaded.source.label };
}

/** The release_gate block from origin/<base>'s reviewed policy, or from --policy <file> (validated the same way). */
export function loadReleaseGate(repoRoot: string, o: { policyFile?: string; base?: string }): { gate: ReleaseGatePolicy | null; label: string } | { error: string } {
  const loaded = loadReleaseGatePolicy(repoRoot, o);
  return 'error' in loaded ? loaded : { gate: loaded.gate, label: loaded.label };
}

export type ReleaseRecordsResult = { ok: true; records: ReleaseRecord[] } | { ok: false; error: string };

/** Max unique note OIDs sent to one git cat-file --batch process to bound peak stdout memory while reading live note trees in one call. */
export const RELEASE_NOTES_BATCH_MAX_OIDS = 4_096;
const RELEASE_NOTES_SINGLE_MAX_BUFFER = 256 * 1024 * 1024;
const NOTE_OID = /^[0-9a-f]{40,64}$/i;

function parseReleaseBatchChunk(
  buf: Buffer,
  expectedOids: readonly string[],
  repoKey: string,
  parsedByOid: Map<string, ReleaseRecord | null>,
): string | null {
  let offset = 0;
  for (const expected of expectedOids) {
    if (offset >= buf.length) {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: truncated batch output`;
    }
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: truncated batch header`;
    }
    const hdr = buf.subarray(offset, nl).toString('utf8');
    const parts = hdr.split(' ');
    if (parts.length === 2 && parts[1] === 'missing') {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: missing object`;
    }
    if (parts.length !== 3) {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: malformed batch header`;
    }
    const [gotOid, gotType, sizeStr] = parts as [string, string, string];
    if (gotOid.toLowerCase() !== expected.toLowerCase()) {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: unexpected object ${gotOid.slice(0, 12)} in batch output`;
    }
    if (gotType !== 'blob') {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: expected blob, got ${gotType}`;
    }
    if (!/^\d+$/.test(sizeStr)) {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: invalid blob size ${sizeStr.slice(0, 32)}`;
    }
    const size = Number(sizeStr);
    if (!Number.isSafeInteger(size) || size < 0) {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: invalid blob size ${sizeStr.slice(0, 32)}`;
    }
    const bodyStart = nl + 1;
    const bodyEnd = bodyStart + size;
    if (bodyEnd >= buf.length) {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: truncated blob body (expected ${size} bytes)`;
    }
    if (buf[bodyEnd] !== 0x0a) {
      return `cannot read note ${expected.slice(0, 12)} in ${NOTES_REF}: missing record terminator after ${size} bytes`;
    }
    const text = buf.subarray(bodyStart, bodyEnd).toString('utf8');
    offset = bodyEnd + 1;
    let rec: ReleaseRecord | null = null;
    try {
      const parsed = JSON.parse(text) as ReleaseRecord;
      if (parsed?.kind === 'release' && parsed.repo_key === repoKey && SHA.test(parsed.sha)) rec = parsed;
    } catch { /* non-JSON or malformed note: skipped */ }
    parsedByOid.set(expected.toLowerCase(), rec);
  }
  if (offset !== buf.length) {
    return `cannot read notes in ${NOTES_REF}: unexpected trailing bytes (${buf.length - offset}) in batch output`;
  }
  return null;
}

/** This repository's release records from the local notes ref, newest first. Reads via bounded git cat-file --batch and fails closed on list, batch, or framing errors. */
export function releaseRecords(git: Git, repoKey: string): ReleaseRecordsResult {
  const listed = git(['notes', `--ref=${NOTES_REF}`, 'list']);
  if (!listed.ok) return { ok: false, error: `cannot list ${NOTES_REF}: ${listed.out.replace(/\s+/g, ' ').trim().slice(0, 160) || 'git notes list failed'}` };
  if (!listed.out.trim()) return { ok: true, records: [] };
  const blobs: string[] = [];
  const uniqueBlobs: string[] = [];
  const seen = new Set<string>();
  for (const line of listed.out.split('\n')) {
    const blob = line.trim().split(/\s+/)[0];
    if (!blob) continue;
    if (!NOTE_OID.test(blob)) {
      return { ok: false, error: `cannot read note ${blob.slice(0, 12)} in ${NOTES_REF}: invalid object id` };
    }
    const key = blob.toLowerCase();
    blobs.push(key);
    if (!seen.has(key)) { seen.add(key); uniqueBlobs.push(blob); }
  }
  if (!uniqueBlobs.length) return { ok: true, records: [] };
  const parsedByOid = new Map<string, ReleaseRecord | null>();
  const isOverflow = (r: { ok: boolean; out: string; enobufs?: boolean }) =>
    !r.ok && Boolean(r.enobufs || /\bENOBUFS\b|SPAWN_OUTPUT_INCOMPLETE|maxBuffer/i.test(r.out));
  const pending: string[][] = [];
  for (let i = 0; i < uniqueBlobs.length; i += RELEASE_NOTES_BATCH_MAX_OIDS) {
    pending.push(uniqueBlobs.slice(i, i + RELEASE_NOTES_BATCH_MAX_OIDS));
  }
  pending.reverse();
  while (pending.length) {
    const chunk = pending.pop()!;
    let cat = git(['cat-file', '--batch', '--buffer'], { input: chunk.join('\n') + '\n', raw: true });
    if (isOverflow(cat)) {
      if (chunk.length > 1) {
        const mid = Math.floor(chunk.length / 2);
        pending.push(chunk.slice(mid), chunk.slice(0, mid));
        continue;
      }
      cat = git(['cat-file', '--batch', '--buffer'], { input: chunk[0] + '\n', raw: true, maxBuffer: RELEASE_NOTES_SINGLE_MAX_BUFFER });
    }
    if (!cat.ok) {
      const detail = cat.out.replace(/\s+/g, ' ').trim().slice(0, 160) || 'git cat-file --batch failed';
      return { ok: false, error: `cannot read notes in ${NOTES_REF}: ${detail}` };
    }
    const buf = cat.buf ?? Buffer.from(cat.out, 'utf8');
    const err = parseReleaseBatchChunk(buf, chunk, repoKey, parsedByOid);
    if (err) return { ok: false, error: err };
  }
  const records: ReleaseRecord[] = [];
  const emitted = new Set<string>();
  for (const key of blobs) {
    const rec = parsedByOid.get(key);
    if (!rec) continue;
    records.push(emitted.has(key) ? structuredClone(rec) : rec);
    emitted.add(key);
  }
  records.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''));
  return { ok: true, records };
}

/** The gate with a verdict on the closest earlier commit of `history` (newest first, the candidate itself left out), whenever it ran: its passes still count wherever no change reaches them. */
export function reusableGate(records: readonly ReleaseRecord[], history: readonly string[]): ReleaseRecord | null {
  const judged = new Map(records.filter(r => r.verdict === 'GREEN' || r.verdict === 'RED').map(r => [r.sha, r]));
  return judged.get(history.find(sha => judged.has(sha)) ?? '') ?? null;
}

export interface ReportFacts { verdict: 'GREEN' | 'RED' | 'NONE'; cost: number | null }

/** report-verdict's report.txt: the verdict and the known cost. Its case lines are for people; the gate reads caseFacts. */
export function parseReport(text: string): ReportFacts {
  const cost = /· cost \$(\d+(?:\.\d+)?)/.exec(text)?.[1];
  return { verdict: (/VERDICT (GREEN|RED)/.exec(text)?.[1] as 'GREEN' | 'RED' | undefined) ?? 'NONE', cost: cost ? Number(cost) : null };
}

/** What a finished gate run says about each case it planned (scripts/lib/paid-rerun.ts caseResults), by the tested commit's own list of cases; a planned case in none of the sets has no result. */
export interface CaseFacts { planned: string[]; all: boolean; passed: Set<string>; failed: Set<string>; failedTwice: Set<string>; skipped: Set<string> }

/** Null when the run published no readable plan or case results. A run with a problem no case explains passes nothing. */
export function caseFacts(files: Record<'manifest.json' | 'collector-outcomes.json', string | null>): CaseFacts | null {
  try {
    const manifest = JSON.parse(files['manifest.json']!);
    const { planned, cases, passesCount, failedTwice } = JSON.parse(files['collector-outcomes.json']!) as { planned: string[]; cases: Record<string, CaseResult>; passesCount: boolean; failedTwice: string[] };
    const having = (result: CaseResult) => new Set(Object.keys(cases).filter(id => cases[id] === result));
    return { planned: planned.slice(), all: manifest.selection.e2e === null, failed: having('failed'), failedTwice: new Set(failedTwice),
      passed: passesCount === true ? having('passed') : new Set(), skipped: passesCount === true ? having('skipped') : new Set() };
  } catch { return null; }
}

/** A finished gate run as one verdict; green needs the run's own success, which follows its rule-16 report, and red a failing case. */
export function classifyRun(run: Pick<Run, 'status' | 'conclusion'>, report: ReportFacts | null, failed: readonly string[]): { verdict: ReleaseRecord['verdict']; red: string[]; detail: string } {
  if (run.status !== 'completed') return { verdict: 'PENDING', red: [], detail: `run is ${run.status}` };
  if (run.conclusion === 'success') {
    if (report?.verdict === 'GREEN' && !failed.length) return { verdict: 'GREEN', red: [], detail: 'run and report green' };
    return { verdict: 'INCOMPLETE', red: [], detail: report ? `the run concluded success but its report says ${failed.length ? `${failed.join(', ')} failed` : report.verdict}` : 'the run concluded success but its report artifact is missing' };
  }
  if (report?.verdict === 'RED' && failed.length) return { verdict: 'RED', red: [...failed].sort(), detail: `${failed.length} red case(s)` };
  return { verdict: 'INCOMPLETE', red: [], detail: `run concluded ${run.conclusion ?? 'unknown'}; report ${report?.verdict ?? 'missing'}, no case verdict failed` };
}

function ghJson<T>(env: GateEnv, args: string[]): T | null {
  const r = env.gh(args, GH_MS);
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout) as T; } catch { return null; }
}

/** Read one or more files from a single downloaded artifact directory; each missing file maps to null. */
function artifactFiles<const K extends readonly string[]>(env: GateEnv, run: number, name: string, files: K): Record<K[number], string | null> {
  const out = Object.fromEntries(files.map(f => [f, null])) as Record<K[number], string | null>;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-'));
  try {
    if (env.gh(['run', 'download', String(run), '-R', env.repo, '-n', name, '-D', dir], GH_MS).status !== 0) return out;
    const wanted = new Set<string>(files);
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (wanted.has(e.name) && out[e.name as K[number]] === null) out[e.name as K[number]] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    return out;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** One file of a run's artifact, or null when the artifact or the file is missing. */
function artifactFile(env: GateEnv, run: number, name: string, file: string): string | null {
  return artifactFiles(env, run, name, [file] as const)[file];
}

function dispatch(env: GateEnv, workflow: string, ref: string, inputs: Record<string, string>): string | null {
  const r = env.gh(['workflow', 'run', workflow, '--repo', env.repo, '--ref', ref, ...Object.entries(inputs).flatMap(([k, v]) => ['-f', `${k}=${v}`])], GH_MS);
  return r.status === 0 ? null : ghFailureReason(r.stderr);
}

const envNowIso = (env: GateEnv) => new Date(env.now()).toISOString();

function recordAnchorMs(rec: Pick<ReleaseRecord, 'created_at' | 'dispatched_at'>): number | null {
  const c = Date.parse(rec.created_at);
  const d = rec.dispatched_at ? Date.parse(rec.dispatched_at) : NaN;
  if (Number.isFinite(c) && Number.isFinite(d)) return Math.min(c, d);
  if (Number.isFinite(c)) return c;
  if (Number.isFinite(d)) return d;
  return null;
}

function recordLastAttemptMs(rec: Pick<ReleaseRecord, 'created_at' | 'updated_at'>): number | null {
  const c = Date.parse(rec.created_at);
  const u = Date.parse(rec.updated_at);
  if (Number.isFinite(c) && Number.isFinite(u)) return Math.max(c, u);
  if (Number.isFinite(u)) return u;
  if (Number.isFinite(c)) return c;
  return null;
}

function createdWindowStart(anchorMs: number | null): string | null {
  if (anchorMs === null || !Number.isFinite(anchorMs)) return null;
  return new Date(anchorMs - CLOCK_SKEW_MARGIN_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export type NonceSearchResult =
  | { status: 'found'; run: Run }
  | { status: 'absent' }
  | { status: 'error'; error: string };

/**
 * Search every page of workflow_dispatch runs for `workflow` (starting at anchorMs minus CLOCK_SKEW_MARGIN_MS)
 * for an exact `[eval-bg <nonce>]` match. Distinguishes API, parse, and truncation errors from a complete
 * negative result so callers only dispatch on an authoritative `absent`.
 */
export function findRunByNonce(env: GateEnv, workflow: string, nonce: string, anchorMs: number | null): NonceSearchResult {
  const createdFrom = createdWindowStart(anchorMs);
  const needle = `[eval-bg ${nonce}]`;
  const seenIds = new Set<number>();
  let seenWithoutId = 0;
  let maxTotalCount: number | null = null;
  let duplicateDetected = false;
  const uniqueSeen = () => seenIds.size + seenWithoutId;
  for (let page = 1; page <= MAX_RUN_PAGES; page++) {
    const args = [
      'api', '-X', 'GET', `repos/${env.repo}/actions/workflows/${workflow}/runs`,
      '-f', 'event=workflow_dispatch',
      '-f', `per_page=${RUNS_PER_PAGE}`,
      '-f', `page=${page}`,
      ...(createdFrom ? ['-f', `created=>=${createdFrom}`] : []),
    ];
    const r = env.gh(args, GH_MS);
    if (r.status !== 0) return { status: 'error', error: ghFailureReason(r.stderr) || `gh api exited ${r.status}` };
    let parsed: { total_count?: unknown; workflow_runs?: unknown };
    try { parsed = JSON.parse(r.stdout) as { total_count?: unknown; workflow_runs?: unknown }; }
    catch { return { status: 'error', error: `unreadable workflow runs JSON on page ${page}` }; }
    if (!parsed || !Array.isArray(parsed.workflow_runs)) {
      return { status: 'error', error: `missing workflow_runs array on page ${page}` };
    }
    const runs = parsed.workflow_runs as Run[];
    for (const run of runs) {
      if ((!run.event || run.event === 'workflow_dispatch') && (run.display_title ?? '').includes(needle)) {
        return { status: 'found', run };
      }
    }
    const pageTotal = typeof parsed.total_count === 'number' && Number.isFinite(parsed.total_count) ? parsed.total_count : null;
    if (pageTotal !== null && (maxTotalCount === null || pageTotal > maxTotalCount)) maxTotalCount = pageTotal;
    if (runs.length === 0) {
      if (duplicateDetected) {
        return { status: 'error', error: `workflow run pagination overlapped across pages (${uniqueSeen()} unique runs seen; incomplete listing)` };
      }
      if (maxTotalCount !== null && uniqueSeen() < maxTotalCount) {
        return { status: 'error', error: `workflow run search truncated at ${uniqueSeen()} of ${maxTotalCount} unique runs on page ${page} (incomplete listing)` };
      }
      return { status: 'absent' };
    }
    let newOnPage = 0;
    for (const run of runs) {
      if (typeof run.id === 'number') {
        if (seenIds.has(run.id)) duplicateDetected = true;
        else { seenIds.add(run.id); newOnPage++; }
      } else {
        seenWithoutId++;
        newOnPage++;
      }
    }
    if (page > 1 && newOnPage === 0) {
      return { status: 'error', error: `workflow run pagination stalled on page ${page} (${uniqueSeen()} unique runs seen)` };
    }
    if (runs.length < RUNS_PER_PAGE) {
      if (duplicateDetected) {
        return { status: 'error', error: `workflow run pagination overlapped across pages (${uniqueSeen()} unique runs seen; incomplete listing)` };
      }
      if (maxTotalCount !== null && uniqueSeen() < maxTotalCount) {
        return { status: 'error', error: `workflow run search returned short page ${page} with only ${uniqueSeen()} of ${maxTotalCount} unique runs (incomplete listing)` };
      }
      return { status: 'absent' };
    }
  }
  return {
    status: 'error',
    error: `workflow run search reached ${MAX_RUN_PAGES}-page cap (${uniqueSeen()} unique runs seen${maxTotalCount !== null ? ` of ${maxTotalCount}` : ''}; incomplete listing)`,
  };
}

type FollowResult =
  | { outcome: 'completed'; run: Run }
  | { outcome: 'pending'; run: Run | null; error?: string }
  | { outcome: 'unconfirmed' };

/** Find a dispatch's run by its nonce across all pages, then follow it until it completes, expires confirmation, or hits the deadline. */
function follow(
  env: GateEnv,
  workflow: string,
  nonce: string,
  known: number | null,
  lines: string[],
  opts: { anchorMs?: number | null; confirmUntilMs?: number | null; initialRun?: Run | null } = {},
): FollowResult {
  let run: Run | null = opts.initialRun ?? (known ? ghJson<Run>(env, ['api', `repos/${env.repo}/actions/runs/${known}`]) : null);
  let lastSearchError: string | undefined;
  for (;;) {
    if (!run) {
      const search = findRunByNonce(env, workflow, nonce, opts.anchorMs ?? null);
      if (search.status === 'found') {
        run = search.run;
        lastSearchError = undefined;
        lines.push(`RELEASE: run ${run.id} ${run.html_url ?? ''}`.trim());
        if (run.status === 'completed') return { outcome: 'completed', run };
      } else if (search.status === 'error') {
        lastSearchError = search.error;
      } else {
        lastSearchError = undefined;
        if (!known && opts.confirmUntilMs != null && env.now() >= opts.confirmUntilMs) {
          return { outcome: 'unconfirmed' };
        }
      }
    } else if (run.status === 'completed') {
      return { outcome: 'completed', run };
    }
    if (env.now() >= env.deadline) break;
    const before = env.now();
    env.sleep(pollDelayMs(env.pollMs));
    if (run) {
      run = ghJson<Run>(env, ['api', `repos/${env.repo}/actions/runs/${run.id}`]) ?? run;
    } else if (env.now() === before) {
      break;
    }
  }
  lines.push(
    run
      ? `RELEASE: run ${run.id} is still ${run.status} at the deadline; the record stays resumable`
      : lastSearchError
        ? `RELEASE: workflow run search failed for nonce ${nonce} (${lastSearchError}) at the deadline; the record stays resumable`
        : `RELEASE: no run for nonce ${nonce} yet at the deadline; the record stays resumable`,
  );
  return { outcome: 'pending', run, ...(lastSearchError ? { error: lastSearchError } : {}) };
}

const runRef = (env: GateEnv, run: Run) => ({ id: run.id, attempt: run.run_attempt ?? 1, url: run.html_url ?? `https://github.com/${env.repo}/actions/runs/${run.id}` });

function claimRecord(
  env: GateEnv,
  rec: ReleaseRecord,
  expected: (remoteRec: ReleaseRecord | null) => boolean,
  lines: string[],
): 'claimed' | 'conflict' | 'error' {
  rec.updated_at = envNowIso(env);
  const p = persistExclusive(env.repoRoot, rec, { remote: env.remote, expected });
  if (p.status !== 'claimed') lines.push(`RELEASE: record ${p.detail}`);
  return p.status;
}

interface Context { gate: ReleaseGatePolicy; repoKey: string; stable: string | null; records: ReleaseRecord[]; isAncestor: (a: string, b: string) => boolean }

function context(env: GateEnv, gate: ReleaseGatePolicy): Context | { error: string } {
  const f = fetchNotes(env.repoRoot, env.remote);
  if (!f.ok) return { error: f.detail };
  const repoKey = repoIdentity(env.repoRoot).key;
  const recs = releaseRecords(env.git, repoKey);
  if (!recs.ok) return { error: recs.error };
  const stableRes = env.git(['ls-remote', env.remote, `refs/heads/${gate.stable_ref}`]);
  if (!stableRes.ok) {
    return { error: `cannot resolve ${gate.stable_ref} on ${env.remote}: ${stableRes.out.replace(/\s+/g, ' ').trim().slice(0, 160) || 'git ls-remote failed'}` };
  }
  const stable = stableRes.out.split(/\s/)[0] || null;
  const isAncestor = (a: string, b: string) => env.git(['merge-base', '--is-ancestor', a, b]).ok;
  return { gate, repoKey, stable: stable && SHA.test(stable) ? stable : null, records: recs.records, isAncestor };
}

/** Make sure the gated branch and stable ref histories are present locally so ancestry and stamp checks read true. */
function ensureHistory(
  env: GateEnv,
  gate: ReleaseGatePolicy,
  commits: ReadonlyArray<string | null | undefined>,
  stableSha?: string | null,
): void {
  const missing = (sha: string | null | undefined) => Boolean(sha && SHA.test(sha) && !env.git(['cat-file', '-e', `${sha}^{commit}`]).ok);
  if (env.git(['rev-parse', '--is-shallow-repository']).out === 'true') {
    const refs = stableSha ? [gate.branch, gate.stable_ref] : [gate.branch];
    env.git(['fetch', '--no-tags', '-q', '--unshallow', env.remote, ...refs]);
  }
  if (commits.some(missing)) env.git(['fetch', '--no-tags', '-q', env.remote, gate.branch]);
  if (missing(stableSha)) env.git(['fetch', '--no-tags', '-q', env.remote, gate.stable_ref]);
}

const firstParents = (env: GateEnv, from: string, to: string): string[] | null => {
  const r = env.git(['rev-list', '--first-parent', '--reverse', `${from}..${to}`]);
  return r.ok ? r.out.split('\n').filter(Boolean) : null;
};

function normalizeFragmentsDir(dir: string): { ok: true; prefix: string } | { ok: false; error: string } {
  const raw = dir.trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || raw.includes(':') || raw.includes('\0')) {
    return { ok: false, error: `invalid changelog_fragments.dir (${dir})` };
  }
  const prefix = path.posix.normalize(raw).replace(/^\/+|\/+$/g, '');
  if (!prefix || prefix === '.' || prefix === '..' || prefix.startsWith('../')) {
    return { ok: false, error: `invalid changelog_fragments.dir (${dir})` };
  }
  return { ok: true, prefix };
}

/** List unstamped changelog fragment markdown files under `dir/` at `sha` (excluding README.md). Fails closed on git errors. */
export function listUnstampedFragments(git: Git, sha: string, dir: string): { ok: true; files: string[] } | { ok: false; error: string } {
  const norm = normalizeFragmentsDir(dir);
  if (!norm.ok) return norm;
  const prefix = norm.prefix;
  const listed = git(['ls-tree', '-r', '-z', '--full-tree', sha, '--', prefix]);
  if (!listed.ok) return { ok: false, error: `cannot list ${prefix} at ${short(sha)}: ${listed.out.replace(/\s+/g, ' ').trim().slice(0, 160) || 'git ls-tree failed'}` };
  if (!listed.out) return { ok: true, files: [] };
  const files: string[] = [];
  for (const entry of listed.out.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const file = entry.slice(tab + 1);
    if (!file.startsWith(`${prefix}/`)) continue;
    const rel = file.slice(prefix.length + 1);
    if (rel === 'README.md' || !rel.endsWith('.md')) continue;
    files.push(file);
  }
  files.sort();
  return { ok: true, files };
}

/** Why a commit could not be released whatever its gate says, or null: it still has unreleased notes, or its version is not above Stable's. */
function notReleasable(env: GateEnv, policy: ShipPolicy, stable: string | null, sha: string): { reason: string; fatal?: boolean } | null {
  const notes = listUnstampedFragments(env.git, sha, policy.changelog_fragments!.dir);
  if (!notes.ok) return { reason: notes.error, fatal: true };
  if (notes.files.length) return { reason: `carries unstamped fragment(s): ${notes.files.join(', ')}` };
  const now = versionAtRef(env.repoRoot, sha);
  const was = stable ? versionAtRef(env.repoRoot, stable) : null;
  if ('error' in now) return { reason: now.error, fatal: true };
  if (was && 'error' in was) return { reason: was.error, fatal: true };
  return was && cmpVersion(parseVersion(now.version)!, parseVersion(was.version)!) <= 0
    ? { reason: `VERSION ${now.version} is not above ${was.version}, the version ${short(stable)} already released` } : null;
}

function resolveEffectivePolicy(
  env: GateEnv,
  branchHead: string,
  explicit: ShipPolicy | null | undefined,
): { ok: true; policy: ShipPolicy | null } | { ok: false; error: string } {
  if (explicit !== undefined) return { ok: true, policy: explicit };
  const listed = env.git(['ls-tree', '--full-tree', branchHead, '--', '.gstack/ship-policy.json']);
  if (!listed.ok) return { ok: false, error: `cannot check .gstack/ship-policy.json at ${short(branchHead)}: ${listed.out}` };
  if (!listed.out.trim()) return { ok: true, policy: null };
  const shown = env.git(['show', `${branchHead}:.gstack/ship-policy.json`]);
  if (!shown.ok) return { ok: false, error: `cannot read .gstack/ship-policy.json at ${short(branchHead)}: ${shown.out}` };
  let raw: unknown;
  try { raw = JSON.parse(shown.out); } catch (e: any) { return { ok: false, error: `.gstack/ship-policy.json at ${short(branchHead)} is not readable JSON: ${e.message}` }; }
  const errors = validatePolicy(raw);
  if (errors.length) return { ok: false, error: `.gstack/ship-policy.json at ${short(branchHead)}: ${errors.map(e => `${e.path} ${e.message}`).join('; ')}` };
  return { ok: true, policy: mergePolicy(raw as Record<string, unknown>, `${short(branchHead)}:.gstack/ship-policy.json`).policy };
}

type CandidateSelection =
  | { status: 'selected'; sha: string; skippedAbove: number }
  | { status: 'skip'; sha: string | null; reason: string }
  | { status: 'error'; sha: string | null; reason: string };

function selectReleaseCandidate(
  env: GateEnv,
  c: Context,
  gate: ReleaseGatePolicy,
  branchHead: string,
  policy: ShipPolicy | null,
  explicitSha?: string,
): CandidateSelection {
  if (!policy?.changelog_fragments) {
    const sha = explicitSha ?? branchHead;
    if (explicitSha && !env.git(['cat-file', '-e', `${explicitSha}^{commit}`]).ok) {
      return { status: 'error', sha: null, reason: `cannot resolve --sha ${short(explicitSha)} in repository history` };
    }
    return { status: 'selected', sha, skippedAbove: 0 };
  }

  const fragDir = normalizeFragmentsDir(policy.changelog_fragments.dir);
  if (!fragDir.ok) return { status: 'error', sha: null, reason: fragDir.error };
  if (c.stable && !c.isAncestor(c.stable, branchHead)) {
    return { status: 'error', sha: null, reason: `${gate.stable_ref} (${short(c.stable)}) is not an ancestor of ${gate.branch} (${short(branchHead)}); refusing to select a release candidate` };
  }
  if (explicitSha) {
    if (!env.git(['cat-file', '-e', `${explicitSha}^{commit}`]).ok) {
      return { status: 'error', sha: null, reason: `cannot resolve --sha ${short(explicitSha)} in repository history` };
    }
    const fp = env.git(['rev-list', '--first-parent', branchHead]);
    if (!fp.ok) return { status: 'error', sha: null, reason: `cannot walk ${gate.branch} first-parent history: ${fp.out}` };
    if (!fp.out.split('\n').includes(explicitSha)) {
      return { status: 'error', sha: null, reason: `refused --sha ${short(explicitSha)}: not on ${gate.branch}'s first-parent history` };
    }
    if (c.stable && explicitSha !== c.stable && c.isAncestor(explicitSha, c.stable)) {
      return { status: 'error', sha: null, reason: `refused --sha ${short(explicitSha)}: commit is already behind ${gate.stable_ref} (${short(c.stable)})` };
    }
    if (explicitSha === c.stable || c.records.some(r => r.sha === explicitSha && (r.verdict === 'GREEN' || r.verdict === 'RED'))) {
      return { status: 'selected', sha: explicitSha, skippedAbove: 0 };
    }
    const not = notReleasable(env, policy, c.stable, explicitSha);
    if (not) return { status: 'error', sha: null, reason: `refused --sha ${short(explicitSha)}: it cannot be released (${not.reason})` };
    return { status: 'selected', sha: explicitSha, skippedAbove: 0 };
  }

  if (branchHead === c.stable) return { status: 'skip', sha: branchHead, reason: `${gate.branch} has not moved since ${gate.stable_ref}` };
  const revList = env.git(c.stable
    ? ['rev-list', '--first-parent', `${c.stable}..${branchHead}`]
    : ['rev-list', '--first-parent', '--max-count=200', branchHead]);
  if (!revList.ok) {
    return { status: 'error', sha: null, reason: `cannot walk ${gate.branch} commits in (${short(c.stable)}, ${short(branchHead)}]: ${revList.out}` };
  }
  const commits = revList.out.split('\n').filter(Boolean);
  let headReason: string | null = null;
  for (let i = 0; i < commits.length; i++) {
    const cand = commits[i]!;
    const not = notReleasable(env, policy, c.stable, cand);
    if (!not) return { status: 'selected', sha: cand, skippedAbove: i };
    if (not.fatal) return { status: 'error', sha: null, reason: not.reason };
    if (i === 0) headReason = not.reason;
  }
  return {
    status: 'skip',
    sha: null,
    reason: `no releasable commit on ${gate.branch} in (${short(c.stable)}, ${short(branchHead)}] (checked ${commits.length} commit(s)${headReason ? `; head ${short(branchHead)}: ${headReason}` : ''})`,
  };
}

export interface RunOptions {
  gate: ReleaseGatePolicy | null;
  label: string;
  policy?: ShipPolicy | null;
  sha?: string;
  skipOpenGates?: boolean;
  dryRun: boolean;
  ignoreCadence: boolean;
}

type ReconcileResult =
  | { status: 'found'; run: Run }
  | { status: 'absent' }
  | { status: 'blocked'; detail: string };

/**
 * Reconcile a PENDING record that has neither a run nor dispatched_at: probe for an existing run,
 * enforce MIN_INDEXING_DELAY_MS before trusting a negative result, and return 'absent' only on a
 * complete paginated negative result (distinguishing API errors from zero matches).
 */
function reconcilePendingWithoutDispatch(env: GateEnv, workflow: string, rec: ReleaseRecord): ReconcileResult {
  const anchorMs = recordAnchorMs(rec);
  const lastAttemptMs = recordLastAttemptMs(rec);
  const indexingReadyAt = lastAttemptMs !== null ? lastAttemptMs + MIN_INDEXING_DELAY_MS : env.now() + MIN_INDEXING_DELAY_MS;
  if (env.now() < indexingReadyAt) {
    const probe = findRunByNonce(env, workflow, rec.nonce, anchorMs);
    if (probe.status === 'found') return { status: 'found', run: probe.run };
    if (probe.status === 'error') return { status: 'blocked', detail: `workflow run search failed for nonce ${rec.nonce} (${probe.error}); not dispatching` };
    if (env.deadline < indexingReadyAt) {
      return { status: 'blocked', detail: `minimum indexing delay (${Math.round(MIN_INDEXING_DELAY_MS / 1000)}s) not elapsed for nonce ${rec.nonce} before deadline; not dispatching` };
    }
    const before = env.now();
    env.sleep(pollDelayMs(Math.max(0, indexingReadyAt - before)));
    if (env.now() < indexingReadyAt) {
      return { status: 'blocked', detail: `minimum indexing delay (${Math.round(MIN_INDEXING_DELAY_MS / 1000)}s) not elapsed for nonce ${rec.nonce}; not dispatching` };
    }
  }
  const search = findRunByNonce(env, workflow, rec.nonce, anchorMs);
  if (search.status === 'found') return { status: 'found', run: search.run };
  if (search.status === 'error') return { status: 'blocked', detail: `workflow run search failed for nonce ${rec.nonce} (${search.error}); not dispatching` };
  return { status: 'absent' };
}

/** The cases a gate on `sha` must pass however little changed: every one the gate at `from` did not pass, and every one that failed on a commit between them. */
function owedCases(env: GateEnv, records: readonly ReleaseRecord[], from: ReleaseRecord, sha: string): string[] {
  const between = new Set(firstParents(env, from.sha, sha) ?? []);
  const failed = (r: ReleaseRecord) => [...r.red_cases, ...(r.existing_red ?? [])];
  return [...new Set([...failed(from), ...(from.no_result ?? []), ...records.filter(r => between.has(r.sha)).flatMap(failed)])].sort();
}

/** Fills rec.passes and rec.no_result: the run's own passes at rec.sha, then the earlier gate's wherever the planner found that no changed file reaches the case. A case the lane is green without (skipped, or quarantined) counts, unless it is owed. */
function countPasses(rec: ReleaseRecord, from: ReleaseRecord | undefined, facts: CaseFacts): void {
  const owed = new Set(rec.owed ?? []);
  const due = new Set([...facts.planned, ...owed]);
  const passed = (id: string) => facts.passed.has(id) || (facts.skipped.has(id) && !owed.has(id));
  rec.removed_red = rec.removed_red?.filter(id => !due.has(id));
  rec.no_result = [...due].filter(id => !passed(id) && !facts.failed.has(id)).sort();
  const earlier: ReleasePass[] = facts.all || !from ? [] : from.passes ?? [{ sha: from.sha, run: from.run!.id, cases: null }];
  rec.passes = [
    { sha: rec.sha, run: rec.run!.id, cases: facts.all && !rec.no_result.length ? null : facts.planned.filter(passed) },
    ...earlier.map(p => ({ ...p, cases: p.cases?.filter(id => !due.has(id)) ?? null, why: `no file they use changed in ${short(p.sha)}..${short(rec.sha)}` })),
  ].filter(p => p.cases === null || p.cases.length > 0);
}

/** A commit whose planner can rerun chosen cases; an older one would run the whole gate instead. */
const canRerun = (env: GateEnv, sha: string) => env.git(['grep', '-q', 'EVALS_RERUN_FROM', sha, '--', 'scripts/lib/paid-select.ts']).ok;

/** Runs a red gate's failing cases once on Stable's commit and returns those that fail there too; null while that run is still going. Anything it cannot show counts as new. */
function failingOnStable(env: GateEnv, c: Context, rec: ReleaseRecord, failing: readonly string[], lines: string[]): { red: string[]; cost: number | null } | null {
  const unknown = (why: string) => { lines.push(`RELEASE: ${why}, so its failing cases count as new`); return { red: [], cost: 0 }; };
  if (!c.stable || !canRerun(env, c.stable)) return unknown(`cannot run chosen cases on ${c.gate.stable_ref}`);
  if (!rec.stable_check) {
    rec.stable_check = { sha: c.stable, nonce: makeNonce('gate', c.stable, c.stable, env.random(), { purpose: 'backstop' }), dispatched_at: envNowIso(env) };
    if (claimRecord(env, rec, r => r !== null && r.nonce === rec.nonce && r.verdict === 'PENDING', lines) !== 'claimed') return null;
    const failed = dispatch(env, c.gate.gate_workflow, c.gate.branch, rerunInputs(rec.stable_check.sha, rec.stable_check.nonce, rec.stable_check.sha, failing));
    if (failed) return unknown(`the run on ${c.gate.stable_ref} was not accepted (${failed})`);
  }
  const { sha, nonce, dispatched_at } = rec.stable_check;
  const sent = Date.parse(dispatched_at);
  const followed = follow(env, c.gate.gate_workflow, nonce, null, lines, { anchorMs: sent, confirmUntilMs: sent + DISPATCH_CONFIRMATION_WINDOW_MS });
  if (followed.outcome === 'pending') return null;
  if (followed.outcome === 'unconfirmed') return unknown(`the run on ${c.gate.stable_ref} never appeared`);
  const files = artifactFiles(env, followed.run.id, `report-verdict-a${followed.run.run_attempt ?? 1}`, ['report.txt', 'tested-sha.txt', 'manifest.json', 'collector-outcomes.json'] as const);
  if (files['report.txt'] === null || files['tested-sha.txt']?.trim() !== sha) return unknown(`run ${followed.run.id} did not report on ${c.gate.stable_ref} ${short(sha)}`);
  const facts = caseFacts(files);
  if (!facts) return unknown(`run ${followed.run.id} published no readable case results`);
  return { red: failing.filter(id => facts.failed.has(id) && facts.failedTwice.has(id)), cost: parseReport(files['report.txt']).cost };
}

function rerunInputs(sha: string, nonce: string, from: string, cases: readonly string[]): Record<string, string> {
  return { [DISPATCH_INPUTS.evalsAll]: 'false', [DISPATCH_INPUTS.expectedSha]: sha, [DISPATCH_INPUTS.nonce]: nonce, [DISPATCH_INPUTS.rerunFrom]: from, [DISPATCH_INPUTS.cases]: cases.join(',') };
}

function recordCompletedRun(env: GateEnv, c: Context, rec: ReleaseRecord, run: Run, lines: string[], out: (a: GateAction, s: string | null) => GateOut): GateOut {
  const sha = rec.sha;
  rec.run = runRef(env, run);
  rec.dispatched_at ??= run.created_at ?? envNowIso(env);
  rec.incomplete_reason = null;
  const attempt = run.run_attempt ?? 1;
  const verdictFiles = artifactFiles(env, run.id, `report-verdict-a${attempt}`, ['report.txt', 'tested-sha.txt', 'manifest.json', 'collector-outcomes.json'] as const);
  const reportText = verdictFiles['report.txt'];
  const testedShaRaw = verdictFiles['tested-sha.txt'];
  const report = reportText === null ? null : parseReport(reportText);
  const flakes = artifactFile(env, run.id, `flake-records-a${attempt}`, 'flake-records.jsonl') ?? '';
  const facts = caseFacts(verdictFiles);
  let k = classifyRun(run, report, [...(facts?.failed ?? [])]);
  if (testedShaRaw !== null) {
    const testedSha = testedShaRaw.trim();
    if (!SHA.test(testedSha) || testedSha !== sha) {
      k = {
        verdict: 'INCOMPLETE',
        red: [],
        detail: `run ${run.id} tested ${testedSha ? short(testedSha) : 'unknown'} instead of expected ${short(sha)}`,
      };
    }
  } else if ((k.verdict === 'GREEN' || k.verdict === 'RED') && (!SHA.test(run.head_sha) || run.head_sha !== sha)) {
    k = {
      verdict: 'INCOMPLETE',
      red: [],
      detail: `run ${run.id} omitted tested-sha.txt while head_sha ${run.head_sha ? short(run.head_sha) : 'unknown'} differs from expected ${short(sha)}`,
    };
  }
  const failing = k.red;
  rec.existing_red = [];
  rec.no_result = [];
  rec.passes = [{ sha, run: run.id, cases: null }];
  const from = rec.rerun_from ? c.records.find(r => r.sha === rec.rerun_from) : undefined;
  if (rec.rerun_from && (!facts || !from)) k = { verdict: 'INCOMPLETE', red: [], detail: `run ${run.id} published no readable plan and case results, so it cannot say which passes to reuse` };
  else if (facts && (k.verdict === 'GREEN' || k.verdict === 'RED')) {
    countPasses(rec, from, facts);
    if (k.verdict === 'GREEN' && rec.no_result.length) k = { verdict: 'INCOMPLETE', red: [], detail: `no result for ${rec.no_result.join(', ')}` };
  }
  let cost = report?.cost ?? null;
  if (k.verdict === 'RED') {
    const onStable = failingOnStable(env, c, rec, failing, lines);
    if (!onStable) {
      rec.detail = `run ${run.id} is red; its failing cases are still running on ${c.gate.stable_ref}`;
      claimRecord(env, rec, r => r !== null && r.nonce === rec.nonce && r.verdict === 'PENDING', lines);
      return out('failed', sha);
    }
    rec.existing_red = onStable.red;
    if (cost !== null && onStable.cost !== null) cost = Math.round((cost + onStable.cost) * 100) / 100;
    const fresh = failing.filter(id => !onStable.red.includes(id));
    k = fresh.length ? { ...k, red: fresh }
      : rec.no_result.length ? { verdict: 'INCOMPLETE', red: [], detail: `no result for ${rec.no_result.join(', ')}` }
        : { verdict: 'GREEN', red: [], detail: `every failing case also fails on ${c.gate.stable_ref}` };
  }
  Object.assign(rec, {
    verdict: k.verdict, red_cases: k.red, detail: k.detail, cost_usd: cost, incomplete_reason: null,
    flaky: [...new Set(flakes.split('\n').flatMap(l => { try { const f = JSON.parse(l); return typeof f?.case === 'string' ? [f.case] : []; } catch { return []; } }))].sort(),
  });
  claimRecord(env, rec, r => r === null || (r.nonce === rec.nonce && r.verdict !== 'GREEN' && r.verdict !== 'RED'), lines);
  if (rec.flaky.length) lines.push(`RELEASE: flaky (failed once, passed its one rule-16 rerun in run ${run.id}): ${rec.flaky.join(', ')}`);
  for (const p of rec.passes ?? []) if (p.why) lines.push(`RELEASE: reused passes from ${short(p.sha)} (run ${p.run}): ${p.cases?.join(', ') ?? 'every other case'}; ${p.why}`);
  if (rec.existing_red.length) lines.push(`RELEASE: also failing on ${c.gate.stable_ref}, so not new: ${rec.existing_red.join(', ')}; name each in the release notes with an owner and a date`);
  if (rec.verdict === 'GREEN') {
    lines.push(`RELEASE: green sha=${sha} stable=${c.stable ?? 'none'} run=${run.id} cost=${usd(rec.cost_usd)}`,
      `RELEASE: ${c.gate.check_name} success goes on ${short(sha)}; crew/scripts/release-cut.ts moves ${c.gate.stable_ref} on its own schedule and floor`);
    return out('gated', sha);
  }
  if (rec.verdict === 'RED') {
    lines.push(`RELEASE: red sha=${sha} run=${run.id} new since ${c.gate.stable_ref}: ${rec.red_cases.join(', ')}`,
      'RELEASE: land the fix; the next gate reruns these cases and whatever the fix reaches, nothing else');
    return out('held', sha);
  }
  lines.push(`RELEASE: incomplete sha=${sha} run=${run.id} (${rec.detail})${rec.attempts < MAX_RELEASE_ATTEMPTS ? '; the next run re-dispatches it once' : ''}`);
  return out('failed', sha);
}

function followAndFinalize(
  env: GateEnv,
  c: Context,
  rec: ReleaseRecord,
  lines: string[],
  out: (a: GateAction, s: string | null) => GateOut,
  initialRun?: Run | null,
): GateOut {
  const anchorMs = recordAnchorMs(rec);
  const dispatchedMs = rec.dispatched_at ? Date.parse(rec.dispatched_at) : NaN;
  const confirmUntilMs = !rec.run && Number.isFinite(dispatchedMs) ? dispatchedMs + DISPATCH_CONFIRMATION_WINDOW_MS : null;
  const followed = follow(env, c.gate.gate_workflow, rec.nonce, rec.run?.id ?? null, lines, { anchorMs, confirmUntilMs, initialRun });
  if (followed.outcome === 'completed') return recordCompletedRun(env, c, rec, followed.run, lines, out);
  if (followed.outcome === 'unconfirmed') {
    const mins = Math.round(DISPATCH_CONFIRMATION_WINDOW_MS / 60_000);
    Object.assign(rec, {
      verdict: 'INCOMPLETE',
      incomplete_reason: 'dispatch_unconfirmed',
      detail: `dispatch_unconfirmed: no run appeared for nonce ${rec.nonce} within ${mins}m of dispatch`,
    });
    claimRecord(env, rec, r => r !== null && r.nonce === rec.nonce && r.verdict === 'PENDING' && !r.run, lines);
    lines.push(`RELEASE: incomplete sha=${rec.sha} run=- (${rec.detail}); not re-dispatching automatically — later runs will keep following nonce ${rec.nonce}`);
    return out('failed', rec.sha);
  }
  if (followed.run) {
    rec.run = runRef(env, followed.run);
    rec.dispatched_at ??= followed.run.created_at ?? envNowIso(env);
  }
  rec.verdict = 'PENDING';
  rec.incomplete_reason = null;
  rec.detail = followed.run
    ? `run ${followed.run.id} ${followed.run.status}`
    : followed.error
      ? `workflow run search error (${followed.error})`
      : 'no run found for the nonce yet';
  claimRecord(
    env,
    rec,
    r => r !== null && r.nonce === rec.nonce
      && (r.verdict === 'PENDING' || (r.verdict === 'INCOMPLETE' && r.incomplete_reason === 'dispatch_unconfirmed'))
      && (!r.run || rec.run?.id === r.run.id),
    lines,
  );
  return out('failed', rec.sha);
}

function dispatchAndFollow(env: GateEnv, c: Context, rec: ReleaseRecord, lines: string[], out: (a: GateAction, s: string | null) => GateOut): GateOut {
  const from = rec.rerun_from ? c.records.find(r => r.sha === rec.rerun_from) : undefined;
  const failed = dispatch(env, c.gate.gate_workflow, c.gate.branch, from ? rerunInputs(rec.sha, rec.nonce, from.sha, rec.owed ?? [])
    : { [DISPATCH_INPUTS.evalsAll]: 'true', [DISPATCH_INPUTS.expectedSha]: rec.sha, [DISPATCH_INPUTS.nonce]: rec.nonce });
  if (failed) {
    Object.assign(rec, { verdict: 'PENDING', dispatched_at: null, incomplete_reason: null, detail: `the gate dispatch failed (${failed})` });
    claimRecord(env, rec, r => r !== null && r.nonce === rec.nonce && r.verdict === 'PENDING' && !r.run && !r.dispatched_at, lines);
    lines.push(`RELEASE: incomplete sha=${rec.sha} run=- (${rec.detail}; keeping PENDING with nonce ${rec.nonce} for reconciliation)`);
    return out('failed', rec.sha);
  }
  rec.dispatched_at = envNowIso(env);
  rec.incomplete_reason = null;
  rec.detail = 'dispatched';
  lines.push(`RELEASE: dispatched ${c.gate.gate_workflow} on ${c.gate.branch}@${short(rec.sha)} (nonce ${rec.nonce})`);
  if (claimRecord(env, rec, r => r !== null && r.nonce === rec.nonce && r.verdict === 'PENDING', lines) !== 'claimed') {
    lines.push(`RELEASE: post-dispatch record save failed for sha=${rec.sha} (nonce ${rec.nonce}); stopping so the next run reconciles nonce ${rec.nonce} without re-dispatching`);
    return out('failed', rec.sha);
  }
  return followAndFinalize(env, c, rec, lines, out);
}

/** `run`: reconcile open gates first, then gate the newest eligible stamped release candidate (or branch head when no changelog_fragments policy is declared). */
export function runGate(env: GateEnv, o: RunOptions): GateOut {
  const lines: string[] = [];
  const out = (action: GateAction, sha: string | null): GateOut => ({ action, sha, lines });
  if (!o.gate) { lines.push(`RELEASE: inert (${o.label} declares no release_gate block; the per-push main backstop gates main)`); return out('inert', null); }
  const gate = o.gate;
  const c = context(env, gate);
  if ('error' in c) { lines.push(`RELEASE: cannot read refs/notes/gstack-trains (${c.error}); nothing dispatched`); return out('failed', null); }
  const branchHead = env.git(['ls-remote', env.remote, `refs/heads/${gate.branch}`]).out.split(/\s/)[0] ?? '';
  if (!SHA.test(branchHead)) { lines.push(`RELEASE: cannot resolve ${gate.branch} on ${env.remote} (${JSON.stringify(branchHead)})`); return out('failed', null); }
  if (o.sha !== undefined && !SHA.test(o.sha)) { lines.push(`RELEASE: invalid --sha (${JSON.stringify(o.sha)})`); return out('failed', null); }
  ensureHistory(env, gate, [branchHead, o.sha], c.stable);
  const resolvedPolicy = resolveEffectivePolicy(env, branchHead, o.policy);
  if (!resolvedPolicy.ok) { lines.push(`RELEASE: policy refused: ${resolvedPolicy.error}`); return out('failed', null); }
  const effectivePolicy = resolvedPolicy.policy;
  const targetLabel = o.sha ? short(o.sha) : `${gate.branch}@${short(branchHead)}`;

  const recordLatestMs = (r: Pick<ReleaseRecord, 'created_at' | 'dispatched_at'>) => {
    const cr = Date.parse(r.created_at);
    const dp = r.dispatched_at ? Date.parse(r.dispatched_at) : NaN;
    return Number.isFinite(cr) && Number.isFinite(dp) ? Math.max(cr, dp) : Number.isFinite(dp) ? dp : cr;
  };
  const fresh = (r: ReleaseRecord) => env.now() - recordLatestMs(r) < OPEN_GATE_CADENCES * gate.cadence_hours * HOUR;
  let cachedTarget: CandidateSelection | null = null;
  const getTarget = () => (cachedTarget ??= selectReleaseCandidate(env, c, gate, branchHead, effectivePolicy, o.sha));

  let open: ReleaseRecord | null = null;
  let openFoundRun: Run | null = null;
  let openReconciledAbsent = false;
  if (!o.skipOpenGates) {
    for (;;) {
      const candidate = c.records.find(r => fresh(r) && r.verdict === 'PENDING') ?? null;
      if (!candidate) break;
      const sameAsRequested = o.sha ? candidate.sha === o.sha : candidate.sha === branchHead;
      if (o.dryRun) {
        const tgt = sameAsRequested ? null : getTarget();
        if (sameAsRequested || (tgt?.status === 'selected' && tgt.sha === candidate.sha)) {
          open = candidate;
          break;
        }
        lines.push(`RELEASE: dry run: would finish the open gate on ${short(candidate.sha)} (${candidate.verdict}, run ${candidate.run?.id ?? '-'}) before gating ${targetLabel}; nothing written`);
        return out('dry-run', candidate.sha);
      }
      if (candidate.verdict === 'PENDING' && !candidate.run && !candidate.dispatched_at) {
        if (!sameAsRequested) {
          lines.push(`RELEASE: finishing the open gate on ${short(candidate.sha)} (${candidate.verdict}, run -) before gating ${targetLabel}`);
        } else {
          lines.push(`RELEASE: reconciling pending gate without dispatch confirmation on ${short(candidate.sha)} (nonce ${candidate.nonce})`);
        }
        const reconciled = reconcilePendingWithoutDispatch(env, gate.gate_workflow, candidate);
        if (reconciled.status === 'blocked') {
          lines.push(`RELEASE: incomplete sha=${candidate.sha} run=- (${reconciled.detail})`);
          return out('failed', candidate.sha);
        }
        if (reconciled.status === 'absent') {
          const tgt = getTarget();
          if (tgt.status === 'error') {
            lines.push(`RELEASE: ${tgt.reason}`);
            return out('failed', tgt.sha);
          }
          if (tgt.status === 'selected' && tgt.sha === candidate.sha) {
            open = candidate;
            openReconciledAbsent = true;
            break;
          }
          if (o.sha && (tgt.status !== 'selected' || !c.isAncestor(candidate.sha, tgt.sha))) {
            lines.push(`RELEASE: open pending gate on ${short(candidate.sha)} (nonce ${candidate.nonce}) had no matching workflow run; refusing to close it for explicit --sha ${short(o.sha)}`);
            return out('failed', candidate.sha);
          }
          const movedTo = tgt.status === 'selected' ? tgt.sha : branchHead;
          const prevAttempts = candidate.attempts;
          const prevNonce = candidate.nonce;
          Object.assign(candidate, { verdict: 'INCOMPLETE', incomplete_reason: null, detail: `never dispatched before ${gate.branch} moved to ${short(movedTo)}` });
          const claimed = claimRecord(env, candidate, r =>
            r !== null && r.verdict === 'PENDING' && r.nonce === prevNonce && r.attempts === prevAttempts && !r.run && !r.dispatched_at,
            lines);
          if (claimed !== 'claimed') {
            lines.push(`RELEASE: incomplete sha=${candidate.sha} run=- (${claimed === 'conflict' ? 'another release-gate run updated this pending record concurrently' : 'could not close stranded pending gate'}; nothing dispatched)`);
            return out('failed', candidate.sha);
          }
          lines.push(`RELEASE: closed stranded pending gate on ${short(candidate.sha)} (nonce ${candidate.nonce}: ${candidate.detail})`);
          continue;
        }
        open = candidate;
        openFoundRun = reconciled.run;
        if (sameAsRequested) {
          lines.push(`RELEASE: adopted existing run ${openFoundRun.id} for nonce ${candidate.nonce} on ${short(candidate.sha)}`);
        } else {
          lines.push(`RELEASE: run ${openFoundRun.id} ${openFoundRun.html_url ?? ''}`.trim());
        }
        break;
      }
      open = candidate;
      break;
    }
    if (!open && !o.dryRun) {
      for (const unconfirmed of c.records.filter(r => fresh(r) && r.verdict === 'INCOMPLETE' && r.incomplete_reason === 'dispatch_unconfirmed')) {
        const late = findRunByNonce(env, gate.gate_workflow, unconfirmed.nonce, recordAnchorMs(unconfirmed));
        if (late.status === 'error') {
          lines.push(`RELEASE: cannot check late run for unconfirmed nonce ${unconfirmed.nonce} on ${short(unconfirmed.sha)} (${late.error}); nothing dispatched`);
          return out('failed', unconfirmed.sha);
        }
        if (late.status === 'found') {
          open = unconfirmed;
          openFoundRun = late.run;
          const sameAsRequested = o.sha ? unconfirmed.sha === o.sha : unconfirmed.sha === branchHead;
          lines.push(`RELEASE: found late run ${late.run.id} for unconfirmed nonce ${unconfirmed.nonce} on ${short(unconfirmed.sha)}${sameAsRequested ? '' : ` before gating ${targetLabel}`}`);
          break;
        }
      }
    }
  }

  let sha: string;
  if (open) {
    const sameAsRequested = o.sha ? open.sha === o.sha : open.sha === branchHead;
    if (!openFoundRun && !openReconciledAbsent && !sameAsRequested && !o.dryRun) {
      lines.push(`RELEASE: finishing the open gate on ${short(open.sha)} (${open.verdict}, run ${open.run?.id ?? '-'}) before gating ${targetLabel}`);
    }
    sha = open.sha;
    ensureHistory(env, gate, [sha], c.stable);
  } else {
    const target = getTarget();
    if (target.status === 'error') {
      lines.push(`RELEASE: ${target.reason}`);
      return out('failed', target.sha);
    }
    if (target.status === 'skip') {
      lines.push(`RELEASE: skip sha=${target.sha ?? 'none'} (${target.reason})`);
      return out('skipped', target.sha);
    }
    sha = target.sha;
    if (target.skippedAbove > 0) {
      lines.push(`RELEASE: selected releasable commit sha=${sha}, skipping ${target.skippedAbove} newer commit(s) below ${gate.branch}@${short(branchHead)}`);
    }
  }
  const prior = open ?? c.records.find(r => r.sha === sha) ?? null;
  const skip = (why: string) => { lines.push(`RELEASE: skip sha=${sha} (${why})`); return out('skipped', sha); };
  if (!open && sha === c.stable) return skip(`${gate.branch} has not moved since ${gate.stable_ref}`);
  if (prior?.verdict === 'GREEN' || prior?.verdict === 'RED') return skip(`${gate.branch} has not moved since the last gate: ${prior.verdict} run ${prior.run?.id ?? '-'}`);
  if (prior?.verdict === 'INCOMPLETE' && prior.incomplete_reason === 'dispatch_unconfirmed') {
    if (o.dryRun) {
      lines.push(`RELEASE: dry run: would check for a late run for unconfirmed nonce ${prior.nonce} on ${short(sha)} (not re-dispatching); nothing written`);
      return out('dry-run', sha);
    }
    let foundRun = openFoundRun;
    if (!foundRun) {
      const search = findRunByNonce(env, gate.gate_workflow, prior.nonce, recordAnchorMs(prior));
      if (search.status === 'error') {
        lines.push(`RELEASE: incomplete sha=${sha} run=- (dispatch_unconfirmed: workflow run search failed for nonce ${prior.nonce}: ${search.error}; not re-dispatching)`);
        return out('failed', sha);
      }
      if (search.status === 'found') {
        foundRun = search.run;
        lines.push(`RELEASE: found late run ${foundRun.id} for unconfirmed nonce ${prior.nonce} on ${short(sha)}`);
      }
    }
    if (foundRun) {
      prior.run = runRef(env, foundRun);
      prior.dispatched_at ??= foundRun.created_at ?? envNowIso(env);
      prior.incomplete_reason = null;
      return followAndFinalize(env, c, prior, lines, out, foundRun);
    }
    return skip(`dispatch unconfirmed for nonce ${prior.nonce} (${prior.detail}); not re-dispatching automatically — diagnose workflow runs before retrying`);
  }
  if (prior?.verdict === 'INCOMPLETE' && prior.attempts >= MAX_RELEASE_ATTEMPTS) return skip(`the gate on this commit was incomplete ${prior.attempts} times (${prior.detail}); diagnose run ${prior.run?.url ?? prior.run?.id ?? '-'}`);
  const newest = c.records.find(r => r.run !== null || r.dispatched_at != null || r.verdict !== 'INCOMPLETE' || r.incomplete_reason === 'dispatch_unconfirmed');
  const age = newest ? (env.now() - recordLatestMs(newest)) / HOUR : Infinity;
  if (!o.ignoreCadence && prior?.verdict !== 'PENDING' && age < gate.cadence_hours - CADENCE_GRACE_HOURS) {
    return skip(`the last gate was dispatched ${age.toFixed(1)} h ago on ${short(newest!.sha)}; cadence ${gate.cadence_hours} h`);
  }
  const history = env.git(['rev-list', '--first-parent', `${sha}^`]);
  let from = canRerun(env, sha) && history.ok ? reusableGate(c.records, history.out.split('\n')) : null;
  const owed = from ? owedCases(env, c.records, from, sha) : [];
  const removed = owed.filter(id => E2E_TIERS[id] !== 'gate');
  const carried = from && !(c.stable && c.isAncestor(from.sha, c.stable)) ? (from.removed_red ?? []).filter(id => E2E_TIERS[id] !== 'gate') : [];
  if (removed.length) {
    lines.push(`RELEASE: ${removed.join(', ')} did not pass on ${short(from!.sha)} and is no longer in the gate, so every case runs`);
    from = null;
  }
  const pending = c.stable ? firstParents(env, c.stable, sha)?.length ?? null : null;
  lines.push(`RELEASE: gate sha=${sha} ${from ? `reusing ${short(from.sha)} (${from.verdict} run ${from.run?.id ?? '-'}) where no change reaches a case` : 'full'} pending=${pending ?? 'unknown'} stable=${short(c.stable)}`);
  if (o.dryRun) {
    lines.push(prior?.verdict === 'PENDING'
      ? `RELEASE: dry run: would reconcile pending gate on ${gate.branch}@${short(sha)} (nonce ${prior.nonce}); nothing written`
      : `RELEASE: dry run: would dispatch ${gate.gate_workflow} on ${gate.branch}@${short(sha)} (${from ? 'only the cases a change reaches' : 'full gate, about $37'}); nothing written`);
    return out('dry-run', sha);
  }
  if (prior?.verdict === 'PENDING') {
    if (openFoundRun) {
      prior.run = runRef(env, openFoundRun);
      prior.dispatched_at ??= openFoundRun.created_at ?? envNowIso(env);
      return followAndFinalize(env, c, prior, lines, out, openFoundRun);
    }
    if (prior.run || prior.dispatched_at) {
      lines.push(`RELEASE: resuming the pending gate on ${short(sha)} (nonce ${prior.nonce})`);
      return followAndFinalize(env, c, prior, lines, out);
    }
    if (!openReconciledAbsent) {
      lines.push(`RELEASE: reconciling pending gate without dispatch confirmation on ${short(sha)} (nonce ${prior.nonce})`);
      const reconciled = reconcilePendingWithoutDispatch(env, gate.gate_workflow, prior);
      if (reconciled.status === 'blocked') {
        lines.push(`RELEASE: incomplete sha=${sha} run=- (${reconciled.detail})`);
        return out('failed', sha);
      }
      if (reconciled.status === 'found') {
        lines.push(`RELEASE: adopted existing run ${reconciled.run.id} for nonce ${prior.nonce} on ${short(sha)}`);
        prior.run = runRef(env, reconciled.run);
        prior.dispatched_at = reconciled.run.created_at ?? envNowIso(env);
        return followAndFinalize(env, c, prior, lines, out, reconciled.run);
      }
    }
    if (prior.attempts >= MAX_RELEASE_ATTEMPTS) {
      const prevAttempts = prior.attempts;
      const prevNonce = prior.nonce;
      Object.assign(prior, {
        verdict: 'INCOMPLETE',
        incomplete_reason: null,
        detail: `dispatch failed ${prior.attempts} times with no run found for nonce ${prior.nonce} (${prior.detail})`,
      });
      if (claimRecord(env, prior, r => r !== null && r.verdict === 'PENDING' && r.nonce === prevNonce && r.attempts === prevAttempts && !r.run && !r.dispatched_at, lines) !== 'claimed') {
        return out('failed', sha);
      }
      lines.push(`RELEASE: incomplete sha=${sha} run=- (${prior.detail}); diagnose before retrying`);
      return out('failed', sha);
    }
    const prevAttempts = prior.attempts;
    const prevNonce = prior.nonce;
    prior.attempts = prevAttempts + 1;
    prior.detail = 're-dispatching after authoritative empty nonce search';
    const claimed = claimRecord(env, prior, r =>
      r !== null && r.verdict === 'PENDING' && r.nonce === prevNonce && r.attempts === prevAttempts && !r.run && !r.dispatched_at,
      lines);
    if (claimed !== 'claimed') {
      lines.push(`RELEASE: incomplete sha=${sha} run=- (${claimed === 'conflict' ? 'another release-gate run already claimed this retry on origin; reconcile on next run' : `could not persist attempt ${prior.attempts} before re-dispatch`}; nothing dispatched)`);
      return out('failed', sha);
    }
    return dispatchAndFollow(env, c, prior, lines, out);
  }
  const now = envNowIso(env);
  const rec: ReleaseRecord = {
    schema: 1, kind: 'release', repo_key: c.repoKey, sha, tree: env.git(['rev-parse', `${sha}^{tree}`]).out, branch: gate.branch, stable: c.stable, rerun_from: from?.run ? from.sha : null, ...(from?.run ? { owed } : {}), ...(removed.length || carried.length ? { removed_red: [...new Set([...carried, ...removed])].sort() } : {}),
    nonce: makeNonce('gate', sha, sha, env.random(), { purpose: 'backstop' }), attempts: (prior?.attempts ?? 0) + 1, run: null, dispatched_at: null, incomplete_reason: null, verdict: 'PENDING',
    red_cases: [], flaky: [], cost_usd: null, detail: 'dispatching', created_at: now, updated_at: now,
  };
  const claimed = claimRecord(env, rec, r =>
    prior === null ? r === null : (r !== null && r.verdict === prior.verdict && r.attempts === prior.attempts && r.nonce === prior.nonce),
    lines);
  if (claimed !== 'claimed') {
    lines.push(`RELEASE: incomplete sha=${sha} run=- (${claimed === 'conflict' ? 'another release-gate run already claimed this commit on origin; nothing dispatched' : `the record did not reach ${env.remote}; nothing dispatched, so no run repeats a paid gate`})`);
    return out('failed', sha);
  }
  return dispatchAndFollow(env, c, rec, lines, out);
}

/** `status`: never spends and never writes. */
export function gateStatus(env: GateEnv, o: { gate: ReleaseGatePolicy | null; label: string; policy?: ShipPolicy | null }): GateOut {
  const lines: string[] = [];
  if (!o.gate) { lines.push(`RELEASE: inert (${o.label} declares no release_gate block; the per-push main backstop gates main)`); return { action: 'inert', sha: null, lines }; }
  const c = context(env, o.gate);
  if ('error' in c) { lines.push(`RELEASE: cannot read refs/notes/gstack-trains (${c.error})`); return { action: 'failed', sha: null, lines }; }
  const head = env.git(['ls-remote', env.remote, `refs/heads/${o.gate.branch}`]).out.split(/\s/)[0] ?? '';
  if (SHA.test(head)) ensureHistory(env, o.gate, [head], c.stable);
  const last = c.records[0];
  const pending = c.stable && SHA.test(head) ? firstParents(env, c.stable, head)?.length ?? null : null;
  lines.push(
    `STABLE: ${o.gate.stable_ref} ${c.stable ?? 'absent'} (crew/scripts/release-cut.ts moves it; the gate never does)`,
    `LAST_GATE: ${last ? `${last.verdict} sha=${last.sha} run=${last.run?.id ?? '-'} at=${last.created_at} cost=${usd(last.cost_usd)}${last.incomplete_reason ? ` reason=${last.incomplete_reason}` : ''}${last.flaky.length ? ` flaky=${last.flaky.join(',')}` : ''}` : 'none'}`,
    `PENDING: ${pending ?? 'unknown'} commit(s) on ${o.gate.branch} ${short(head)} since ${short(c.stable)}`,
    `NEW_RED: ${last?.red_cases.join(', ') || 'none'}`,
  );
  return { action: last?.verdict === 'RED' ? 'held' : 'skipped', sha: SHA.test(head) ? head : null, lines };
}
