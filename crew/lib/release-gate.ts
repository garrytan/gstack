/**
 * The release gate (docs/ship-policy.md#release-gate; plan ship-90-90 choice A):
 * the full paid gate on the gated branch's head every cadence_hours, only when
 * the branch moved since the last gate, instead of a gate per train or per push.
 *
 *   run     skip when the branch head equals the stable branch, already has a
 *           green or red record, or the last gate is younger than the cadence;
 *           otherwise write a PENDING `release` record to refs/notes/gstack-trains,
 *           dispatch gate_workflow on the head (eval-bg's backstop nonce), follow
 *           it, and record GREEN, RED or INCOMPLETE. Rule-16 reruns happen inside
 *           the gate run (scripts/lib/paid-rerun.ts): a case that failed once and
 *           passed its one rerun is green and listed as flaky here.
 *   bisect  a red record's red verdict cases, one trial each, on up to
 *           MAX_PREFIXES first-parent commits between the last green gate (or
 *           the stable branch) and the red head, dispatched on release-gate/<id>
 *           and narrowed round by round until first_bad is the commit right after
 *           a green one; spend-capped and resumable.
 *   status  stable, the last gate, pending commits and the hold.
 *
 * The gate never writes the stable branch. crew/scripts/release-cut.ts is its only
 * writer: it reads a green record (or the check_name check run this gate's
 * workflow publishes) as gated, and refuses every cut while a red record is not
 * followed by a green gate on a later commit (the hold, on_red hold-release).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DISPATCH_INPUTS, makeNonce } from '../../scripts/eval-bg';
import { pollDelayMs } from '../../lib/gh-poll';
import { ghFailureReason, type GhRunner } from '../scripts/recover-receipts';
import { MAX_BISECT_CASES, MAX_PREFIXES, RELEASE_BISECT_ARTIFACT, RELEASE_BISECT_REF, type Git } from '../scripts/train-gate';
import { classifyRelease } from '../../lib/release-stamp';
import { versionAtRef } from '../../lib/restamp';
import type { ReleaseGatePolicy } from '../../lib/release-gate-policy';
import { loadPolicyFromBase, mergePolicy, validatePolicy, type ShipPolicy } from '../../lib/ship-policy';
import { cmpVersion, parseVersion } from '../../lib/version-source';
import {
  CASE_ID, NOTES_REF, fetchNotes, persist, persistExclusive, repoIdentity,
  type PrefixResult, type ReleaseBisect, type ReleaseBisectRound, type ReleaseRecord,
} from './ship-queue-train-record';

export const RELEASE_TRIAL_RESERVATION_USD = 1.5;
/** A bisect case runs one trial and, on a VERDICT failure, its one rule-16 rerun (crew/scripts/train-gate.ts runBisectPrefix). */
export const RELEASE_TRIALS_PER_CASE = 2;
/** The gate plus the one re-dispatch EVAL_POLICY.infraRedispatch allows an incomplete census. */
export const MAX_RELEASE_ATTEMPTS = 2;
/** Cron start jitter the cadence forgives. */
export const CADENCE_GRACE_HOURS = 1;
export const MAX_BISECT_ROUNDS = 4;
/** An open gate (a run past its budget, or a red gate's running bisect) on an older commit is finished first for this many cadences; after that it stops holding up main's head. */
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

/** The red record that holds releases: red, and no green record sits on a later commit that contains it. Null when none. */
export function activeHold(records: readonly ReleaseRecord[], isAncestor: (older: string, newer: string) => boolean): ReleaseRecord | null {
  const greens = records.filter(r => r.verdict === 'GREEN');
  return records.filter(r => r.verdict === 'RED').find(red => !greens.some(g => g.sha !== red.sha && isAncestor(red.sha, g.sha))) ?? null;
}

/** The newest green record on an ancestor of sha: where pending commits and a bisect start. */
export function greenBase(records: readonly ReleaseRecord[], sha: string, isAncestor: (older: string, newer: string) => boolean): ReleaseRecord | null {
  return records.find(r => r.verdict === 'GREEN' && r.sha !== sha && isAncestor(r.sha, sha)) ?? null;
}

export interface ReportFacts { verdict: 'GREEN' | 'RED' | 'NONE'; red: string[]; other: string[]; cost: number | null }

/** report-verdict's report.txt: the verdict, each failed case (a verdict red, or another class), and the known cost. */
export function parseReport(text: string): ReportFacts {
  const verdict = (/VERDICT (GREEN|RED)/.exec(text)?.[1] as 'GREEN' | 'RED' | undefined) ?? 'NONE';
  const red: string[] = [];
  const other: string[] = [];
  for (const m of text.matchAll(/^\s+✗ (\S(?:.*?\S)?) {2,}(\w+) {2,}(\w+)(?: {2,}([A-Z_]+))?/gm)) {
    (m[3] === 'FAIL' && (!m[4] || m[4] === 'VERDICT') ? red : other).push(m[1]!);
  }
  const cost = /· cost \$(\d+(?:\.\d+)?)/.exec(text)?.[1];
  return { verdict, red: [...new Set(red)].sort(), other: [...new Set(other)].sort(), cost: cost ? Number(cost) : null };
}

/** A finished gate run as one verdict; green needs the run's own success, which follows its rule-16 report. */
export function classifyRun(run: Pick<Run, 'status' | 'conclusion'>, report: ReportFacts | null): { verdict: ReleaseRecord['verdict']; red: string[]; detail: string } {
  if (run.status !== 'completed') return { verdict: 'PENDING', red: [], detail: `run is ${run.status}` };
  if (run.conclusion === 'success') {
    if (report?.verdict === 'GREEN') return { verdict: 'GREEN', red: [], detail: 'run and report green' };
    return { verdict: 'INCOMPLETE', red: [], detail: report ? `the run concluded success but its report says ${report.verdict}` : 'the run concluded success but its report artifact is missing' };
  }
  if (report?.verdict === 'RED' && report.red.length) {
    return { verdict: 'RED', red: report.red, detail: `${report.red.length} red case(s)${report.other.length ? `; also not green: ${report.other.join(', ')}` : ''}` };
  }
  return { verdict: 'INCOMPLETE', red: [], detail: `run concluded ${run.conclusion ?? 'unknown'}; report ${report ? `${report.verdict}${report.other.length ? ` (${report.other.join(', ')})` : ''}` : 'missing'}` };
}

/** Up to max commits spread evenly over the interior of a range (oldest first), never the endpoints. */
export function planPrefixes(interior: readonly string[], max = MAX_PREFIXES): string[] {
  if (interior.length <= max) return [...interior];
  const picked = Array.from({ length: max }, (_, i) => interior[Math.round(((i + 1) * (interior.length + 1)) / (max + 1)) - 1]!);
  return [...new Set(picked)];
}

/**
 * One round's results narrow (good, bad]: the earliest prefix where any case is
 * red becomes bad, the prefix before it good. Every case must be monotone
 * (green, then red) over the tested prefixes and have a result on each.
 */
export function narrow(range: { good: string; bad: string }, tested: ReadonlyArray<{ sha: string; results: Record<string, PrefixResult> }>, cases: readonly string[]): { good: string; bad: string } | { unknown: string } {
  let firstRed = tested.length;
  for (const c of cases) {
    const seq = tested.map(p => (p.results[c] === 'red' ? 'R' : p.results[c] === 'green' ? 'G' : '?')).join('');
    if (seq.includes('?')) return { unknown: `no result for ${c} on ${tested.filter(p => !p.results[c]).map(p => short(p.sha)).join(', ')}` };
    const at = seq.indexOf('R');
    if (at >= 0 && seq.slice(at).includes('G')) return { unknown: `${c} is not monotone over the tested commits (${seq})` };
    if (at >= 0) firstRed = Math.min(firstRed, at);
  }
  return { good: firstRed > 0 ? tested[firstRed - 1]!.sha : range.good, bad: firstRed < tested.length ? tested[firstRed]!.sha : range.bad };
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

const runRef = (env: GateEnv, run: Run) => ({ id: run.id, url: run.html_url ?? `https://github.com/${env.repo}/actions/runs/${run.id}` });

/** Writes the record and pushes it to origin's notes; false when the push failed, so no paid dispatch may follow. */
function save(env: GateEnv, rec: ReleaseRecord, lines: string[]): boolean {
  rec.updated_at = envNowIso(env);
  const p = persist(env.repoRoot, [rec], { remote: env.remote });
  if (!p.pushed) lines.push(`RELEASE: record ${p.detail}`);
  return p.pushed;
}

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

const OPERATIONAL_STAMP_ERROR = /^(?:invalid ref \(|unknown ref \(|gated head |current head |git diff |cannot list the fragments |cannot create a staging directory|cannot stage |release_tool `|the merge base has no VERSION to regenerate)|escapes the repository/;

export type StampCheckResult =
  | { ok: true; version: string; fragments: string[] }
  | { ok: false; reason: string; fatal?: boolean };

/**
 * Positively verify that `sha` is a canonical release-stamp commit against its first parent under `policy`:
 * zero unstamped fragments left in `changelog_fragments.dir`, at least one fragment folded/deleted and none
 * added or edited, strict VERSION increase, and full `classifyRelease` proof.
 */
export function verifyReleaseStampCommit(env: GateEnv, policy: ShipPolicy, sha: string): StampCheckResult {
  if (!policy.changelog_fragments) return { ok: false, reason: 'policy declares no changelog_fragments' };
  const norm = normalizeFragmentsDir(policy.changelog_fragments.dir);
  if (!norm.ok) return { ok: false, reason: norm.error, fatal: true };
  const dir = norm.prefix;
  const parent = env.git(['rev-parse', '--verify', '-q', `${sha}^1`]);
  if (!parent.ok || !SHA.test(parent.out)) return { ok: false, reason: 'commit has no first parent' };
  const unstamped = listUnstampedFragments(env.git, sha, dir);
  if (!unstamped.ok) return { ok: false, reason: unstamped.error, fatal: true };
  if (unstamped.files.length) return { ok: false, reason: `carries unstamped fragment(s): ${unstamped.files.join(', ')}` };
  const diff = env.git(['diff', '--name-status', '--no-renames', parent.out, sha, '--', `${dir}/`]);
  if (!diff.ok) return { ok: false, reason: `cannot inspect fragment diff at ${short(sha)}: ${diff.out.replace(/\s+/g, ' ').trim().slice(0, 160) || 'git diff failed'}`, fatal: true };
  const rows = diff.out.split('\n').filter(Boolean).map(l => l.split('\t') as [string, string]);
  if (!rows.length) return { ok: false, reason: `deletes no fragment under ${dir}/` };
  const nonDelete = rows.filter(([status]) => status !== 'D').map(([, file]) => file);
  if (nonDelete.length) return { ok: false, reason: `adds or edits fragment(s): ${nonDelete.join(', ')}` };
  const was = versionAtRef(env.repoRoot, parent.out);
  const now = versionAtRef(env.repoRoot, sha);
  if ('error' in was) return { ok: false, reason: was.error, fatal: OPERATIONAL_STAMP_ERROR.test(was.error) };
  if ('error' in now) return { ok: false, reason: now.error, fatal: OPERATIONAL_STAMP_ERROR.test(now.error) };
  const pvWas = parseVersion(was.version);
  const pvNow = parseVersion(now.version);
  if (!pvWas || !pvNow || cmpVersion(pvNow, pvWas) <= 0) {
    return { ok: false, reason: `VERSION did not increase (${was.version} -> ${now.version})` };
  }
  const normalizedPolicy: ShipPolicy = { ...policy, changelog_fragments: { ...policy.changelog_fragments, dir } };
  const verdict = classifyRelease({ repoRoot: env.repoRoot, policy: normalizedPolicy, mergeBase: parent.out, head: sha, wasVersion: was, nowVersion: now });
  return verdict.ok ? verdict : { ok: false, reason: verdict.reason, fatal: OPERATIONAL_STAMP_ERROR.test(verdict.reason) };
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
  | { status: 'selected'; sha: string; skippedAbove: number; version?: string }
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
  let lastGreen: string | null = null;
  for (const r of c.records) {
    if (r.verdict !== 'GREEN') continue;
    if (r.sha !== branchHead && !c.isAncestor(r.sha, branchHead)) continue;
    if (c.stable && r.sha === c.stable) { lastGreen = r.sha; break; }
    const frags = listUnstampedFragments(env.git, r.sha, fragDir.prefix);
    if (!frags.ok) return { status: 'error', sha: null, reason: frags.error };
    if (frags.files.length === 0) { lastGreen = r.sha; break; }
  }
  let floor: string | null = null;
  if (lastGreen && c.stable) {
    if (lastGreen === c.stable) floor = c.stable;
    else if (c.isAncestor(c.stable, lastGreen)) floor = lastGreen;
    else if (c.isAncestor(lastGreen, c.stable)) floor = c.stable;
    else {
      return { status: 'error', sha: null, reason: `last green gate ${short(lastGreen)} and ${gate.stable_ref} ${short(c.stable)} diverge on ${gate.branch}` };
    }
  } else {
    floor = lastGreen ?? c.stable ?? null;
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
    const check = verifyReleaseStampCommit(env, policy, explicitSha);
    if (!check.ok) {
      return { status: 'error', sha: null, reason: `refused --sha ${short(explicitSha)}: not a valid release-stamp commit (${check.reason})` };
    }
    return { status: 'selected', sha: explicitSha, skippedAbove: 0, version: check.version };
  }

  if (floor && floor === branchHead) {
    if (branchHead === c.stable) return { status: 'skip', sha: branchHead, reason: `${gate.branch} has not moved since ${gate.stable_ref}` };
    return { status: 'selected', sha: branchHead, skippedAbove: 0 };
  }
  const revList = env.git(floor
    ? ['rev-list', '--first-parent', `${floor}..${branchHead}`]
    : ['rev-list', '--first-parent', '--max-count=200', branchHead]);
  if (!revList.ok) {
    return { status: 'error', sha: null, reason: `cannot walk ${gate.branch} commits in (${short(floor)}, ${short(branchHead)}]: ${revList.out}` };
  }
  const commits = revList.out.split('\n').filter(Boolean);
  let headReason: string | null = null;
  for (let i = 0; i < commits.length; i++) {
    const cand = commits[i]!;
    const check = verifyReleaseStampCommit(env, policy, cand);
    if (check.ok) return { status: 'selected', sha: cand, skippedAbove: i, version: check.version };
    if (check.fatal) return { status: 'error', sha: null, reason: check.reason };
    if (i === 0) headReason = check.reason;
  }
  return {
    status: 'skip',
    sha: null,
    reason: `no eligible release-stamp commit on ${gate.branch} in (${short(floor)}, ${short(branchHead)}] (checked ${commits.length} commit(s)${headReason ? `; head ${short(branchHead)}: ${headReason}` : ''})`,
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

function recordCompletedRun(env: GateEnv, c: Context, rec: ReleaseRecord, run: Run, lines: string[], out: (a: GateAction, s: string | null) => GateOut): GateOut {
  const sha = rec.sha;
  rec.run = runRef(env, run);
  rec.dispatched_at ??= run.created_at ?? envNowIso(env);
  rec.incomplete_reason = null;
  const attempt = run.run_attempt ?? 1;
  const verdictFiles = artifactFiles(env, run.id, `report-verdict-a${attempt}`, ['report.txt', 'tested-sha.txt'] as const);
  const reportText = verdictFiles['report.txt'];
  const testedShaRaw = verdictFiles['tested-sha.txt'];
  const report = reportText === null ? null : parseReport(reportText);
  const flakes = artifactFile(env, run.id, `flake-records-a${attempt}`, 'flake-records.jsonl') ?? '';
  let k = classifyRun(run, report);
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
  Object.assign(rec, {
    verdict: k.verdict, red_cases: k.red, detail: k.detail, cost_usd: report?.cost ?? null, incomplete_reason: null,
    flaky: [...new Set(flakes.split('\n').flatMap(l => { try { const f = JSON.parse(l); return typeof f?.case === 'string' ? [f.case] : []; } catch { return []; } }))].sort(),
  });
  claimRecord(env, rec, r => r === null || (r.nonce === rec.nonce && r.verdict !== 'GREEN' && r.verdict !== 'RED'), lines);
  if (rec.flaky.length) lines.push(`RELEASE: flaky (failed once, passed its one rule-16 rerun in run ${run.id}): ${rec.flaky.join(', ')}`);
  if (rec.verdict === 'GREEN') {
    lines.push(`RELEASE: green sha=${sha} stable=${c.stable ?? 'none'} run=${run.id} cost=${usd(rec.cost_usd)}`,
      `RELEASE: ${c.gate.check_name} success goes on ${short(sha)}; crew/scripts/release-cut.ts moves ${c.gate.stable_ref} on its own schedule and floor`);
    return out('gated', sha);
  }
  if (rec.verdict === 'RED') return finishRed(env, c, rec, lines, out);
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
  const failed = dispatch(env, c.gate.gate_workflow, c.gate.branch, {
    [DISPATCH_INPUTS.evalsAll]: 'true', [DISPATCH_INPUTS.expectedSha]: rec.sha, [DISPATCH_INPUTS.nonce]: rec.nonce,
  });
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
      const candidate = c.records.find(r => fresh(r) && (r.verdict === 'PENDING' || (r.verdict === 'RED' && r.bisect?.state === 'running'))) ?? null;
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
      lines.push(`RELEASE: selected stamped candidate sha=${sha}${target.version ? ` (v${target.version})` : ''}, skipping ${target.skippedAbove} newer commit(s) below ${gate.branch}@${short(branchHead)}`);
    }
  }
  const prior = open ?? c.records.find(r => r.sha === sha) ?? null;
  const skip = (why: string) => { lines.push(`RELEASE: skip sha=${sha} (${why})`); return out('skipped', sha); };
  if (!open && sha === c.stable) return skip(`${gate.branch} has not moved since ${gate.stable_ref}`);
  if (prior?.verdict === 'GREEN' || prior?.verdict === 'RED') {
    if (prior.verdict === 'RED' && prior.bisect?.state === 'running') {
      if (o.dryRun) {
        lines.push(`RELEASE: dry run: would resume bisect on ${short(sha)} (RED, run ${prior.run?.id ?? '-'}); nothing written`);
        return out('dry-run', sha);
      }
      return finishRed(env, c, prior, lines, out);
    }
    return skip(`${gate.branch} has not moved since the last gate: ${prior.verdict} run ${prior.run?.id ?? '-'}`);
  }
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
  const since = greenBase(c.records, sha, c.isAncestor)?.sha ?? c.stable;
  const pending = since ? firstParents(env, since, sha)?.length ?? null : null;
  lines.push(`RELEASE: gate sha=${sha} since=${short(since)} (${since === c.stable ? gate.stable_ref : 'last green gate'}) pending=${pending ?? 'unknown'} stable=${short(c.stable)}`);
  if (o.dryRun) {
    lines.push(prior?.verdict === 'PENDING'
      ? `RELEASE: dry run: would reconcile pending gate on ${gate.branch}@${short(sha)} (nonce ${prior.nonce}); nothing written`
      : `RELEASE: dry run: would dispatch ${gate.gate_workflow} on ${gate.branch}@${short(sha)} (full gate, about $37); nothing written`);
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
    schema: 1, kind: 'release', repo_key: c.repoKey, sha, tree: env.git(['rev-parse', `${sha}^{tree}`]).out, branch: gate.branch, stable: c.stable, since,
    nonce: makeNonce('gate', sha, sha, env.random(), { purpose: 'backstop' }), attempts: (prior?.attempts ?? 0) + 1, run: null, dispatched_at: null, incomplete_reason: null, verdict: 'PENDING',
    red_cases: [], flaky: [], cost_usd: null, detail: 'dispatching', bisect: null, created_at: now, updated_at: now,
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

function finishRed(env: GateEnv, c: Context, rec: ReleaseRecord, lines: string[], out: (a: GateAction, s: string | null) => GateOut): GateOut {
  bisectRecord(env, c, rec, { dryRun: false }, lines);
  lines.push(`RELEASE: red sha=${rec.sha} first_bad=${rec.bisect?.first_bad ?? 'unknown'} run=${rec.run?.id ?? '-'}`,
    `RELEASE: hold: crew/scripts/release-cut.ts refuses to move ${c.gate.stable_ref} until a gate on a later commit is green (red: ${rec.red_cases.join(', ')}); land the revert or the fix-forward`);
  return out('held', rec.sha);
}

/**
 * Collect a bisect round's prefix records into its results. Each case on each prefix adds its reported cost to the spend, or
 * RELEASE_TRIAL_RESERVATION_USD for each trial it ran when the cost is null: two for a VERDICT failure or a flaky pass (the
 * rule-16 rerun), one otherwise, and two when the prefix record is missing, so the cap holds across rounds.
 */
function collectRound(env: GateEnv, b: ReleaseBisect, round: ReleaseBisectRound, run: Run): void {
  for (const p of round.prefixes) {
    const text = artifactFile(env, run.id, `${RELEASE_BISECT_ARTIFACT}-bisect-${p.sha.slice(0, 12)}`, 'bisect-prefix.json');
    let rec: { kind?: string; nonce?: string; prefix_sha?: string; checked_out_sha?: string; panels?: Array<{ case: string; status: string; red_class: string | null; cost_usd: number | null; flaky?: unknown }> } | null = null;
    try { rec = text ? JSON.parse(text) : null; } catch { rec = null; }
    const valid = rec && rec.kind === 'train-bisect-prefix' && rec.nonce === round.nonce && rec.prefix_sha === p.sha && rec.checked_out_sha === p.sha && Array.isArray(rec.panels);
    for (const c of b.cases) {
      const panel = valid ? rec!.panels!.find(x => x.case === c) : undefined;
      const trials = !panel || panel.flaky || (panel.status === 'FAIL' && panel.red_class === 'VERDICT') ? RELEASE_TRIALS_PER_CASE : 1;
      b.spent_usd = Math.round((b.spent_usd + (typeof panel?.cost_usd === 'number' ? panel.cost_usd : trials * RELEASE_TRIAL_RESERVATION_USD)) * 100) / 100;
      if (!panel) continue;
      if (panel.status === 'PASS') p.results[panel.case] = 'green';
      else if (panel.status === 'FAIL' && panel.red_class === 'VERDICT') p.results[panel.case] = 'red';
    }
  }
}

/**
 * Bisect a red record (resumable): finish a round still running, then narrow
 * (good, bad] with up to MAX_PREFIXES commits a round until they are adjacent,
 * the pattern is not monotone, the cap is spent, or MAX_BISECT_ROUNDS pass.
 * Without o.spendCap the bisect runs under the policy's current cap (stored as spend_cap), so lowering the policy stops further
 * rounds and raising it lets `bisect` resume; a one-off `bisect --spend-cap` (o.spendCap) applies to that invocation only and is never stored.
 */
export function bisectRecord(env: GateEnv, c: Context, rec: ReleaseRecord, o: { spendCap?: number; dryRun: boolean }, lines: string[]): void {
  const policyCap = c.gate.bisect_spend_cap_usd;
  const b: ReleaseBisect = rec.bisect ?? { cases: rec.red_cases, good: rec.since, bad: rec.sha, first_bad: null, spend_cap: policyCap, spent_usd: 0, state: 'running', detail: '', rounds: [] };
  b.spend_cap = policyCap;
  const cap = o.spendCap ?? policyCap;
  const stop = (state: ReleaseBisect['state'], detail: string) => { Object.assign(b, { state, detail }); };
  if (!o.dryRun) rec.bisect = b;
  if (b.state === 'running' && cap <= 0 && !b.rounds.length) stop('unknown', 'bisect_spend_cap_usd is 0: no bisect');
  else if (b.state === 'running' && (!b.cases.length || b.cases.length > MAX_BISECT_CASES || b.cases.some(id => !CASE_ID.test(id)))) stop('unknown', `the red cases cannot be bisected (${b.cases.length} case ids, at most ${MAX_BISECT_CASES})`);
  else if (b.state === 'running' && !b.good) stop('unknown', 'no green gate and no stable branch before the red commit to bisect from');
  while (b.state === 'running') {
    const open = b.rounds.at(-1);
    if (open && open.prefixes.some(p => b.cases.some(cs => !p.results[cs])) && open.run?.id !== -1) {
      if (o.dryRun) { lines.push(`RELEASE: dry run: round ${b.rounds.length} (nonce ${open.nonce}) still has prefixes to collect`); return; }
      const roundCreatedMs = open.created_at ? Date.parse(open.created_at) : NaN;
      const anchorMs = Number.isFinite(roundCreatedMs) ? roundCreatedMs : recordAnchorMs(rec);
      const followed = follow(env, c.gate.gate_workflow, open.nonce, open.run?.id ?? null, lines, { anchorMs });
      if (followed.outcome !== 'completed') {
        if (followed.outcome === 'pending' && followed.run) open.run = runRef(env, followed.run);
        b.detail = `round ${b.rounds.length} is still running`;
        save(env, rec, lines);
        return;
      }
      open.run = runRef(env, followed.run);
      collectRound(env, b, open, followed.run);
      env.git(['push', '-q', env.remote, '--delete', `refs/heads/${open.ref}`]);
      const n = narrow({ good: b.good!, bad: b.bad }, open.prefixes, b.cases);
      if ('unknown' in n) { stop('unknown', n.unknown); break; }
      Object.assign(b, n);
      lines.push(`RELEASE: bisect round ${b.rounds.length}: good=${short(b.good)} bad=${short(b.bad)} spent=$${b.spent_usd.toFixed(2)}`);
      save(env, rec, lines);
    }
    const interior = firstParents(env, b.good!, b.bad);
    if (!interior) { stop('unknown', `cannot list ${short(b.good)}..${short(b.bad)}`); break; }
    interior.pop();
    if (!interior.length) { b.first_bad = b.bad; stop('found', `${short(b.bad)} is the first red commit after green ${short(b.good)}`); break; }
    if (b.rounds.length >= MAX_BISECT_ROUNDS) { stop('unknown', `${MAX_BISECT_ROUNDS} rounds left ${interior.length} commit(s) between ${short(b.good)} and ${short(b.bad)}`); break; }
    const perPrefix = b.cases.length * RELEASE_TRIALS_PER_CASE * RELEASE_TRIAL_RESERVATION_USD;
    const fits = Math.max(0, Math.floor((cap - b.spent_usd + 1e-9) / perPrefix));
    const prefixes = planPrefixes(interior, Math.min(MAX_PREFIXES, fits));
    if (!prefixes.length) { stop('capped', `the next round needs $${perPrefix.toFixed(2)} a prefix; $${Math.max(0, cap - b.spent_usd).toFixed(2)} of the $${cap.toFixed(2)} cap is left`); break; }
    lines.push(`RELEASE: bisect round ${b.rounds.length + 1}: ${b.cases.length} case(s) on ${prefixes.length} of ${interior.length} commit(s) between ${short(b.good)} and ${short(b.bad)}, $${(perPrefix * prefixes.length).toFixed(2)} reserved`);
    if (o.dryRun) { lines.push('RELEASE: dry run: nothing dispatched'); return; }
    const nonce = makeNonce('gate', b.bad, b.good!, env.random(), { purpose: 'bisect' });
    const ref = `${RELEASE_BISECT_REF}${nonce.slice(-6)}-${b.bad.slice(0, 12)}`;
    const round: ReleaseBisectRound = { nonce, ref, run: null, prefixes: prefixes.map(sha => ({ sha, results: {} })), created_at: envNowIso(env) };
    b.rounds.push(round);
    if (!save(env, rec, lines)) { b.rounds.pop(); lines.push('RELEASE: bisect round not dispatched: the record did not reach ' + env.remote); return; }
    const pushed = env.git(['push', '-q', env.remote, `${b.bad}:refs/heads/${ref}`]);
    const failed = pushed.ok ? dispatch(env, c.gate.gate_workflow, ref, {
      [DISPATCH_INPUTS.cases]: b.cases.join(','), [DISPATCH_INPUTS.prefixShas]: prefixes.join(','), [DISPATCH_INPUTS.expectedSha]: b.bad, [DISPATCH_INPUTS.nonce]: nonce,
    }) : `git push ${ref} failed: ${pushed.out.slice(0, 120)}`;
    if (failed) { round.run = { id: -1, url: '' }; env.git(['push', '-q', env.remote, '--delete', `refs/heads/${ref}`]); stop('unknown', `round ${b.rounds.length} dispatch failed: ${failed}`); }
  }
  lines.push(`RELEASE: bisect ${b.state}: ${b.detail} (spent $${b.spent_usd.toFixed(2)} of $${cap.toFixed(2)})`);
  if (!o.dryRun) save(env, rec, lines);
}

/** `bisect`: resume or start the bisect of the newest red record (or the one at sha). */
export function bisectGate(env: GateEnv, o: { gate: ReleaseGatePolicy | null; label: string; sha?: string; spendCap?: number; dryRun: boolean }): GateOut {
  const lines: string[] = [];
  if (!o.gate) { lines.push(`RELEASE: inert (${o.label} declares no release_gate block)`); return { action: 'inert', sha: null, lines }; }
  const c = context(env, o.gate);
  if ('error' in c) { lines.push(`RELEASE: cannot read refs/notes/gstack-trains (${c.error})`); return { action: 'failed', sha: null, lines }; }
  const rec = o.sha ? c.records.find(r => r.sha === o.sha) : c.records.find(r => r.verdict === 'RED');
  if (!rec || rec.verdict !== 'RED') { lines.push(`RELEASE: no red release record${o.sha ? ` at ${o.sha}` : ''} to bisect`); return { action: 'failed', sha: o.sha ?? null, lines }; }
  ensureHistory(env, o.gate, [rec.sha], c.stable);
  if (rec.bisect?.state === 'capped' && (o.spendCap ?? o.gate.bisect_spend_cap_usd) > rec.bisect.spent_usd) rec.bisect.state = 'running';
  bisectRecord(env, c, rec, { spendCap: o.spendCap, dryRun: o.dryRun }, lines);
  lines.push(`RELEASE: red sha=${rec.sha} first_bad=${rec.bisect?.first_bad ?? 'unknown'} run=${rec.run?.id ?? '-'}`);
  return { action: o.dryRun ? 'dry-run' : 'held', sha: rec.sha, lines };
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
  const base = SHA.test(head) ? greenBase(c.records, head, c.isAncestor)?.sha ?? c.stable : null;
  const pending = base && SHA.test(head) ? (base === head ? 0 : firstParents(env, base, head)?.length ?? null) : null;
  const hold = activeHold(c.records, c.isAncestor);
  lines.push(
    `STABLE: ${o.gate.stable_ref} ${c.stable ?? 'absent'} (crew/scripts/release-cut.ts moves it; the gate never does)`,
    `LAST_GATE: ${last ? `${last.verdict} sha=${last.sha} run=${last.run?.id ?? '-'} at=${last.created_at} cost=${usd(last.cost_usd)}${last.incomplete_reason ? ` reason=${last.incomplete_reason}` : ''}${last.flaky.length ? ` flaky=${last.flaky.join(',')}` : ''}` : 'none'}`,
    `PENDING: ${pending ?? 'unknown'} commit(s) on ${o.gate.branch} ${short(head)} since ${short(base)}`,
    `HOLD: ${hold ? `red on ${hold.sha} since ${hold.created_at} (red: ${hold.red_cases.join(', ')}; first_bad=${hold.bisect?.first_bad ?? 'unknown'}, bisect ${hold.bisect?.state ?? 'not run'}); release-cut refuses until a gate on a later commit is green` : 'none'}`,
  );
  return { action: hold ? 'held' : 'skipped', sha: SHA.test(head) ? head : null, lines };
}
