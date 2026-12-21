/**
 * branch-review-abort — fail-closed evidence verification helpers for
 * gstack-review-log --abort-start and superseded-tree stale-start filtering.
 *
 * Proves that a target unconsumed start token neither recorded findings nor
 * dispatched readers, while distinguishing separate already-closed rounds on
 * the same or superseded commit without weakening fail-closed refusals.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ABORTABLE_START_SKILLS } from './branch-review-starts';

export { ABORTABLE_START_SKILLS };

export const ABORT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA40_RE = /^[0-9a-f]{40,64}$/i;
const STRICT_ABORT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;
const PRE_DISPATCH_VOICE_EVENTS = new Set(['program', 'rendered', 'cancelled', 'blocked']);
const VOICE_LOG_START_SKILLS = new Set(['adversarial-review', 'edge-case-audit', 'codex-review']);
const CLOSED_OR_UNLAUNCHED_READER_STATES = new Set(['planned', 'rendered', 'collected', 'failed']);
const TERMINAL_READER_EVENTS = new Set(['output', 'cancelled', 'quarantined', 'blocked']);
const VOICE_READER_ROLES = new Set(['adversarial-native', 'outside-voice']);
const VOICE_READER_PREFIX_RE = /^(?:adversarial-native|outside-voice)(?:[/#]|$)/i;

export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export const uniqueResolvedPaths = (list: Array<string | undefined>): string[] =>
  [...new Map(list.filter((p): p is string => Boolean(p && p.trim())).map(p => [path.resolve(p), p])).values()];

export function readRegularFileSafe(filePath: string): { ok: true; text: string } | { ok: false; missing?: true; reason: string } {
  let st: fs.Stats;
  try { st = fs.lstatSync(filePath); } catch (e: unknown) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { ok: false, missing: true, reason: `missing file ${filePath}` }
      : { ok: false, reason: `cannot stat ${filePath}: ${(e as Error)?.message ?? String(e)}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: `refusing non-regular or symlink file ${filePath}` };
  try { return { ok: true, text: fs.readFileSync(filePath, 'utf8') }; }
  catch (e: unknown) { return { ok: false, reason: `cannot read ${filePath}: ${(e as Error)?.message ?? String(e)}` }; }
}

export function parseStrictAbortIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = STRICT_ABORT_ISO_RE.exec(raw.trim());
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const h = Number(m[4]), mi = Number(m[5]), s = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return null;
  let offsetMs = 0;
  if (m[8] !== 'Z') {
    const offH = Number(m[9]), offM = Number(m[10]);
    if (offH > 23 || offM > 59) return null;
    offsetMs = (m[8]!.startsWith('-') ? -1 : 1) * (offH * 60 + offM) * 60_000;
  }
  const fracMs = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
  const utcMs = Date.UTC(y, mo - 1, d, h, mi, s, fracMs) - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

export function findingsFileCitesStartToken(findingsFile: unknown, tokenLower: string): boolean {
  if (typeof findingsFile !== 'string' || !findingsFile.trim()) return false;
  const normalized = findingsFile.replace(/\\/g, '/').toLowerCase();
  const re = /(?:^|\/)review-runs\/([0-9a-f-]{36})(?:\/|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized)) !== null) {
    if (m[1]?.toLowerCase() === tokenLower) return true;
  }
  return false;
}

export function verifyTokenFindingsDirZeroEvidence(
  stateRoot: string,
  token: string,
  tokenLower: string,
): { ok: true } | { ok: false; reason: string } {
  const runsParent = path.join(stateRoot, 'review-runs');
  try {
    const parentSt = fs.lstatSync(runsParent);
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      return { ok: false, reason: `unsafe review-runs directory ${runsParent}` };
    }
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true };
    return { ok: false, reason: `cannot inspect review-runs directory ${runsParent}: ${(e as Error)?.message ?? String(e)}` };
  }
  for (const dirPath of uniqueResolvedPaths([path.join(runsParent, token), path.join(runsParent, tokenLower)])) {
    let st: fs.Stats;
    try { st = fs.lstatSync(dirPath); } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      return { ok: false, reason: `cannot inspect token findings directory ${dirPath}: ${(e as Error)?.message ?? String(e)}` };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: `unsafe token findings path ${dirPath}` };
    }
    let entries: string[];
    try { entries = fs.readdirSync(dirPath); } catch (e: unknown) {
      return { ok: false, reason: `cannot read token findings directory ${dirPath}: ${(e as Error)?.message ?? String(e)}` };
    }
    if (entries.length > 0) {
      return { ok: false, reason: `start token ${token} has recorded findings or outputs in ${dirPath}` };
    }
  }
  return { ok: true };
}

function isVoiceLogStartKey(key: string): boolean {
  const k = key.trim().toLowerCase();
  if (k.startsWith('voices')) return true;
  const normalized = k.replace(/^(?:pass|voices):/, '').replace(/#\d+$/, '');
  return VOICE_LOG_START_SKILLS.has(normalized);
}

function isTokenConsumedOnDisk(startsDir: string, token: string): boolean {
  const trimmed = token.trim();
  const lower = trimmed.toLowerCase();
  for (const base of uniqueResolvedPaths([path.join(startsDir, trimmed), path.join(startsDir, lower)])) {
    for (const suffix of ['.json', '.aborting.json']) {
      try {
        fs.lstatSync(`${base}${suffix}`);
        return false;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
      }
    }
  }
  return true;
}

function checkManifestSweepsBefore(sweeps: unknown, tokenStartedMs: number): boolean {
  if (sweeps === undefined || sweeps === null) return true;
  if (!isPlainRecord(sweeps)) return false;
  for (const s of Object.values(sweeps)) {
    if (!isPlainRecord(s)) return false;
    if (s.start !== undefined && s.start !== null) {
      if (!isPlainRecord(s.start)) return false;
      const ms = parseStrictAbortIsoMs(s.start.at);
      if (ms === null || ms >= tokenStartedMs) return false;
    }
    if (s.end !== undefined && s.end !== null) {
      if (!isPlainRecord(s.end)) return false;
      const ms = parseStrictAbortIsoMs(s.end.at);
      if (ms === null || ms >= tokenStartedMs) return false;
    }
    if (s.history !== undefined && s.history !== null) {
      if (!Array.isArray(s.history)) return false;
      for (const h of s.history) {
        if (!isPlainRecord(h)) return false;
        if (h.start !== undefined && h.start !== null) {
          if (!isPlainRecord(h.start)) return false;
          const ms = parseStrictAbortIsoMs(h.start.at);
          if (ms === null || ms >= tokenStartedMs) return false;
        }
        if (h.end !== undefined && h.end !== null) {
          if (!isPlainRecord(h.end)) return false;
          const ms = parseStrictAbortIsoMs(h.end.at);
          if (ms === null || ms >= tokenStartedMs) return false;
        }
      }
    }
  }
  return true;
}

function checkManifestReadersBefore(readers: readonly unknown[], tokenStartedMs: number): boolean {
  for (const x of readers) {
    if (!isPlainRecord(x)) return false;
    if (x.state_at !== undefined && x.state_at !== null) {
      const ms = parseStrictAbortIsoMs(x.state_at);
      if (ms === null || ms >= tokenStartedMs) return false;
    }
    if (x.quarantined !== undefined && x.quarantined !== null && x.quarantined !== false) {
      if (!isPlainRecord(x.quarantined)) return false;
      const ms = parseStrictAbortIsoMs(x.quarantined.at);
      if (ms === null || ms >= tokenStartedMs) return false;
    }
  }
  return true;
}

function readVerifiedLedgerEvents(paths: readonly string[]): { ok: true; events: Record<string, unknown>[]; foundFile: boolean } | { ok: false } {
  const events: Record<string, unknown>[] = [];
  let foundFile = false;
  for (const lp of paths) {
    const lr = readRegularFileSafe(lp);
    if (!lr.ok) {
      if (lr.missing) continue;
      return { ok: false };
    }
    foundFile = true;
    for (const line of lr.text.split('\n')) {
      if (!line.trim()) continue;
      let ev: unknown;
      try { ev = JSON.parse(line); } catch { return { ok: false }; }
      if (!isPlainRecord(ev)) return { ok: false };
      events.push(ev);
    }
  }
  return { ok: true, events, foundFile };
}

function readValidManifestForClosedCheck(
  outDir: string,
  expectedRev: { head: string; tree: string },
  tokenLower: string,
): { ok: true; mf: Record<string, unknown> } | { ok: false } {
  let dirSt: fs.Stats;
  try { dirSt = fs.lstatSync(outDir); } catch { return { ok: false }; }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { ok: false };
  const mfRead = readRegularFileSafe(path.join(outDir, 'pass-manifest.json'));
  if (!mfRead.ok) return { ok: false };
  let mf: unknown;
  try { mf = JSON.parse(mfRead.text); } catch { return { ok: false }; }
  if (!isPlainRecord(mf) || !Array.isArray(mf.readers) || mf.readers.length === 0) return { ok: false };
  if (mf.bound_head !== undefined && mf.bound_head !== null && (typeof mf.bound_head !== 'string' || !SHA40_RE.test(mf.bound_head.trim()) || mf.bound_head.trim().toLowerCase() !== expectedRev.head)) return { ok: false };
  if (mf.bound_tree !== undefined && mf.bound_tree !== null && (typeof mf.bound_tree !== 'string' || !SHA40_RE.test(mf.bound_tree.trim()) || mf.bound_tree.trim().toLowerCase() !== expectedRev.tree)) return { ok: false };
  if ((mf.ledger !== undefined && mf.ledger !== null && typeof mf.ledger !== 'string') || (mf.merged !== undefined && mf.merged !== null && typeof mf.merged !== 'string')) return { ok: false };
  if (mf.log_starts !== undefined && mf.log_starts !== null) {
    if (!isPlainRecord(mf.log_starts)) return { ok: false };
    for (const v of Object.values(mf.log_starts)) {
      if (typeof v !== 'string' || !ABORT_UUID_RE.test(v.trim())) return { ok: false };
      if (v.trim().toLowerCase() === tokenLower) return { ok: false };
    }
  }
  return { ok: true, mf };
}

function manifestHasZeroVoiceDispatch(mf: Record<string, unknown>, events: readonly Record<string, unknown>[]): boolean {
  if (mf.voices_only === true || Boolean(mf.before_voices)) return false;
  if (isPlainRecord(mf.log_starts)) {
    for (const k of Object.keys(mf.log_starts)) {
      if (isVoiceLogStartKey(k)) return false;
    }
  }
  if (mf.sweeps !== undefined && mf.sweeps !== null) {
    if (!isPlainRecord(mf.sweeps)) return false;
    const vs = mf.sweeps.voices;
    if (vs !== undefined && vs !== null) {
      if (!isPlainRecord(vs)) return false;
      if (Boolean(vs.start) || Boolean(vs.end) || (Array.isArray(vs.history) && vs.history.length > 0) || (typeof vs.attempt === 'number' && vs.attempt > 1)) return false;
    }
  }
  const voiceReaders = new Set<string>();
  for (const x of mf.readers as unknown[]) {
    if (!isPlainRecord(x)) return false;
    if (x.stage !== 'voices') continue;
    if (typeof x.reader === 'string' && x.reader.trim()) voiceReaders.add(x.reader);
    if (Boolean(x.quarantined) || Boolean(x.superseded_by) || Boolean(x.path) || Boolean(x.output) || Boolean(x.error) || Boolean(x.findings_sha256) || Boolean(x.retry_of) || Boolean(x.resume_attempts) || Boolean(x.fetch_audit) || (typeof x.attempt === 'number' && x.attempt > 1)) {
      return false;
    }
    if (x.state !== 'planned' && x.state !== 'rendered') return false;
  }
  for (const ev of events) {
    const roleStr = typeof ev.role === 'string' ? ev.role.trim().toLowerCase() : '';
    const readerStr = typeof ev.reader === 'string' ? ev.reader.trim() : '';
    const isVoiceEv = ev.stage === 'voices'
      || (readerStr !== '' && (voiceReaders.has(readerStr) || VOICE_READER_PREFIX_RE.test(readerStr)))
      || VOICE_READER_ROLES.has(roleStr);
    if (!isVoiceEv) continue;
    const evName = typeof ev.event === 'string' ? ev.event : '';
    if (!PRE_DISPATCH_VOICE_EVENTS.has(evName)) return false;
    if (evName === 'blocked' && ev.kind !== 'pre_dispatch_incompatible') return false;
  }
  return true;
}

function countDispatchedVoiceRows(mf: Record<string, unknown>): number {
  let count = 0;
  for (const x of mf.readers as unknown[]) {
    if (!isPlainRecord(x) || x.stage !== 'voices') continue;
    if (x.quarantined || x.retry_of) continue;
    if (isPlainRecord(x.slice) && x.slice.index !== 1) continue;
    if (x.state !== 'planned') count += 1;
  }
  return Math.max(1, count);
}

function hasSeparateConsumedLogStarts(
  mf: Record<string, unknown>,
  tokenLower: string,
  startsDir: string | undefined,
  keyMatches: (key: string) => boolean,
  requireAllVoiceRows = false,
): boolean {
  if (!startsDir || !isPlainRecord(mf.log_starts)) return false;
  const entries = Object.entries(mf.log_starts);
  if (entries.length === 0) return false;
  const matchedTokens = new Set<string>();
  for (const [k, v] of entries) {
    if (typeof v !== 'string' || !ABORT_UUID_RE.test(v.trim())) return false;
    const tok = v.trim();
    const tokLower = tok.toLowerCase();
    if (tokLower === tokenLower) return false;
    if (!isTokenConsumedOnDisk(startsDir, tok)) return false;
    if (keyMatches(k)) matchedTokens.add(tokLower);
  }
  const needed = requireAllVoiceRows ? countDispatchedVoiceRows(mf) : 1;
  return matchedTokens.size >= needed;
}

function hasOpenSweep(sweeps: unknown): boolean {
  if (sweeps === undefined || sweeps === null) return false;
  if (!isPlainRecord(sweeps)) return true;
  for (const s of Object.values(sweeps)) {
    if (!isPlainRecord(s)) return true;
    if (Boolean(s.start) && !s.end) return true;
    if (s.history !== undefined && s.history !== null) {
      if (!Array.isArray(s.history)) return true;
      for (const h of s.history) {
        if (!isPlainRecord(h) || (Boolean(h.start) && !h.end)) return true;
      }
    }
  }
  return false;
}

function checkSweepsAndReadersAtOrBefore(mf: Record<string, unknown>, cutoffMs: number): boolean {
  if (!checkManifestSweepsBefore(mf.sweeps, cutoffMs + 1)) return false;
  return checkManifestReadersBefore(mf.readers as unknown[], cutoffMs + 1);
}

function verifyMergedFilesReadable(paths: readonly string[]): boolean {
  for (const mp of paths) {
    const mr = readRegularFileSafe(mp);
    if (!mr.ok && !mr.missing) return false;
  }
  return true;
}

function isManifestClosedAndQuiescent(
  mf: Record<string, unknown>,
  events: readonly Record<string, unknown>[],
  lastPassingJudgeIdx: number,
): boolean {
  if (hasOpenSweep(mf.sweeps)) return false;
  const inFlightSent = new Set<string>();
  const latestOutput = new Map<string, { reviewFalse: boolean; atMs: number | null }>();
  for (const ev of events) {
    const reader = typeof ev.reader === 'string' ? ev.reader : '';
    if (!reader) continue;
    const evName = typeof ev.event === 'string' ? ev.event : '';
    if (evName === 'sent') inFlightSent.add(reader);
    else if (TERMINAL_READER_EVENTS.has(evName)) inFlightSent.delete(reader);
    if (evName === 'output') {
      latestOutput.set(reader, { reviewFalse: ev.review === false, atMs: parseStrictAbortIsoMs(ev.at) });
    }
  }
  if (inFlightSent.size > 0) return false;
  const launchedStages = new Set<string>();
  if (isPlainRecord(mf.sweeps)) {
    for (const [stName, s] of Object.entries(mf.sweeps)) {
      if (isPlainRecord(s) && (Boolean(s.start) || Boolean(s.end))) launchedStages.add(stName);
    }
  }
  for (const x of mf.readers as unknown[]) {
    if (!isPlainRecord(x)) return false;
    if (x.quarantined || x.superseded_by) continue;
    if (typeof x.state !== 'string' || !CLOSED_OR_UNLAUNCHED_READER_STATES.has(x.state)) return false;
    if (typeof x.stage === 'string' && x.state !== 'planned') launchedStages.add(x.stage);
  }
  for (const x of mf.readers as unknown[]) {
    if (!isPlainRecord(x) || x.quarantined || x.superseded_by) continue;
    const reader = typeof x.reader === 'string' ? x.reader : '';
    const outInfo = reader ? latestOutput.get(reader) : undefined;
    if (outInfo?.reviewFalse) return false;
    if (x.state === 'rendered' && typeof x.stage === 'string' && launchedStages.has(x.stage)) return false;
    if (x.state === 'failed') {
      const stateMs = parseStrictAbortIsoMs(x.state_at);
      const recoveredOutput = lastPassingJudgeIdx >= 0 && outInfo && !outInfo.reviewFalse
        && (stateMs === null || (outInfo.atMs !== null && outInfo.atMs >= stateMs));
      if (!recoveredOutput) return false;
    }
  }
  if (lastPassingJudgeIdx >= 0) {
    for (let i = lastPassingJudgeIdx + 1; i < events.length; i++) {
      const ev = events[i];
      if (!(ev?.event === 'judge' && ev?.ok === true)) return false;
    }
    const judgeMs = parseStrictAbortIsoMs(events[lastPassingJudgeIdx]?.at);
    if (judgeMs === null || !checkSweepsAndReadersAtOrBefore(mf, judgeMs)) return false;
  }
  return true;
}

function lastPassingJudgeIndex(events: readonly Record<string, unknown>[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.event === 'judge' && events[i]?.ok === true) return i;
  }
  return -1;
}

function supersededAttemptIsSeparateClosed(
  sa: Record<string, unknown>,
  expectedRev: { head: string; tree: string },
  tokenLower: string,
  tokenStartedMs: number | null,
  startsDir: string | undefined,
  keyMatches: (key: string) => boolean,
  requireAllVoiceRows: boolean,
  requireZeroVoices: boolean,
): boolean {
  const saOut = typeof sa.out === 'string' ? sa.out.trim() : '';
  if (!saOut) return false;
  const mfRes = readValidManifestForClosedCheck(saOut, expectedRev, tokenLower);
  if (!mfRes.ok) return false;
  const mf = mfRes.mf;
  if (!verifyMergedFilesReadable(uniqueResolvedPaths([
    typeof sa.merged === 'string' ? sa.merged : undefined,
    typeof mf.merged === 'string' ? mf.merged : undefined,
    path.join(saOut, 'merged.jsonl'),
  ]))) return false;
  const led = readVerifiedLedgerEvents(uniqueResolvedPaths([
    typeof sa.ledger === 'string' ? sa.ledger : undefined,
    typeof mf.ledger === 'string' ? mf.ledger : undefined,
    path.join(saOut, 'review-ledger.jsonl'),
  ]));
  if (!led.ok || !led.foundFile) return false;
  if (requireZeroVoices && !manifestHasZeroVoiceDispatch(mf, led.events)) return false;
  if (!isManifestClosedAndQuiescent(mf, led.events, lastPassingJudgeIndex(led.events))) return false;
  if (hasSeparateConsumedLogStarts(mf, tokenLower, startsDir, keyMatches, requireAllVoiceRows)) return true;
  if (tokenStartedMs === null || led.events.length === 0) return false;
  const saAtMs = parseStrictAbortIsoMs(sa.at);
  if (saAtMs === null || saAtMs >= tokenStartedMs) return false;
  if (!checkManifestSweepsBefore(mf.sweeps, tokenStartedMs)) return false;
  if (!checkManifestReadersBefore(mf.readers as unknown[], tokenStartedMs)) return false;
  return led.events.every(ev => {
    const ms = parseStrictAbortIsoMs(ev.at);
    return ms !== null && ms < tokenStartedMs;
  });
}

export interface SeparateClosedRoundOpts {
  tokenLower: string;
  expectedRev: { head: string; tree: string };
  tokenStartedMs: number | null;
  startsDir?: string;
  isPriorHead: boolean;
  tokenSkill: string;
}

export interface SeparateClosedRoundResult {
  ok: boolean;
  closedReview: boolean;
  closedVoices: boolean;
  strictlyPrior: boolean;
}

const NOT_SEPARATE_CLOSED: SeparateClosedRoundResult = {
  ok: false, closedReview: false, closedVoices: false, strictlyPrior: false,
};

/**
 * Classifies a dispatch round matching expectedRev on disk as provably separate
 * and already closed ONLY when it cannot have been dispatched by the target
 * start token (either explicitly bound to different consumed log_starts tokens
 * covering its launched rows, or completely finished with a passing judge
 * strictly before tokenStartedMs) and has no open sweeps or in-flight/unrecovered
 * failed readers.
 */
export function isSeparateClosedDispatchRoundForAbort(
  r: Record<string, unknown>,
  opts: SeparateClosedRoundOpts,
): SeparateClosedRoundResult {
  if (r.source !== 'dispatch') return NOT_SEPARATE_CLOSED;
  const outDir = typeof r.out === 'string' ? r.out.trim() : '';
  if (!outDir) return NOT_SEPARATE_CLOSED;
  const mfRes = readValidManifestForClosedCheck(outDir, opts.expectedRev, opts.tokenLower);
  if (!mfRes.ok) return NOT_SEPARATE_CLOSED;
  const mf = mfRes.mf;
  if (!verifyMergedFilesReadable(uniqueResolvedPaths([
    typeof r.merged === 'string' ? r.merged : undefined,
    typeof mf.merged === 'string' ? mf.merged : undefined,
    path.join(outDir, 'merged.jsonl'),
  ]))) return NOT_SEPARATE_CLOSED;
  const led = readVerifiedLedgerEvents(uniqueResolvedPaths([
    typeof r.ledger === 'string' ? r.ledger : undefined,
    typeof mf.ledger === 'string' ? mf.ledger : undefined,
    path.join(outDir, 'review-ledger.jsonl'),
  ]));
  if (!led.ok || !led.foundFile) return NOT_SEPARATE_CLOSED;

  const lastJudgeIdx = lastPassingJudgeIndex(led.events);
  const activeReaders = (mf.readers as unknown[]).filter(
    (x): x is Record<string, unknown> => isPlainRecord(x) && !x.quarantined && !x.superseded_by && (mf.voices_only === true ? x.stage === 'voices' : x.stage !== 'voices'),
  );
  const allCollected = activeReaders.length > 0 && activeReaders.every(x => x.state === 'collected');
  const finalized = (r.status === 'clean' || r.status === 'issues_found') && typeof r.completed_at === 'string' && r.completed_at.trim().length > 0;
  if (lastJudgeIdx < 0 && !(finalized && allCollected)) return NOT_SEPARATE_CLOSED;
  if (!isManifestClosedAndQuiescent(mf, led.events, lastJudgeIdx)) return NOT_SEPARATE_CLOSED;

  const strictlyPrior = (() => {
    if (opts.tokenStartedMs === null || lastJudgeIdx < 0) return false;
    const rStartMs = parseStrictAbortIsoMs(r.started_at);
    if (rStartMs === null || rStartMs >= opts.tokenStartedMs) return false;
    if (r.completed_at !== undefined && r.completed_at !== null) {
      const rEndMs = parseStrictAbortIsoMs(r.completed_at);
      if (rEndMs === null || rEndMs >= opts.tokenStartedMs) return false;
    }
    if (led.events.length === 0) return false;
    if (!led.events.every(ev => { const ms = parseStrictAbortIsoMs(ev.at); return ms !== null && ms < opts.tokenStartedMs!; })) return false;
    return checkManifestSweepsBefore(mf.sweeps, opts.tokenStartedMs) && checkManifestReadersBefore(mf.readers as unknown[], opts.tokenStartedMs);
  })();

  const zeroVoices = manifestHasZeroVoiceDispatch(mf, led.events);
  let ownedElsewhere = false;
  let saKeyMatches: (key: string) => boolean = k => !isVoiceLogStartKey(k);
  let saRequireAllVoiceRows = false;
  const saRequireZeroVoices = opts.tokenSkill === 'adversarial-review' && !opts.isPriorHead;
  if (opts.tokenSkill === 'adversarial-review') {
    if (zeroVoices && (hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, k => !isVoiceLogStartKey(k)) || strictlyPrior)) {
      ownedElsewhere = true;
    } else if (opts.isPriorHead && (hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, isVoiceLogStartKey, true) || strictlyPrior)) {
      ownedElsewhere = true;
      saKeyMatches = isVoiceLogStartKey;
      saRequireAllVoiceRows = true;
    }
  } else if (opts.isPriorHead) {
    if (mf.voices_only === true) {
      ownedElsewhere = hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, isVoiceLogStartKey, true) || strictlyPrior;
      saKeyMatches = isVoiceLogStartKey;
      saRequireAllVoiceRows = true;
    } else {
      ownedElsewhere = hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, k => !isVoiceLogStartKey(k)) || strictlyPrior;
    }
  }
  if (!ownedElsewhere) return NOT_SEPARATE_CLOSED;

  if (r.superseded_attempts !== undefined) {
    if (!Array.isArray(r.superseded_attempts)) return NOT_SEPARATE_CLOSED;
    for (const sa of r.superseded_attempts) {
      if (!isPlainRecord(sa)) return NOT_SEPARATE_CLOSED;
      if (!supersededAttemptIsSeparateClosed(sa, opts.expectedRev, opts.tokenLower, opts.tokenStartedMs, opts.startsDir, saKeyMatches, saRequireAllVoiceRows, saRequireZeroVoices)) {
        return NOT_SEPARATE_CLOSED;
      }
    }
  }
  return { ok: true, closedReview: mf.voices_only !== true, closedVoices: !zeroVoices, strictlyPrior };
}

export function isSeparateClosedVoiceSlotForAbort(
  v: Record<string, unknown>,
  opts: SeparateClosedRoundOpts,
): { ok: boolean; strictlyPrior: boolean } {
  if (!opts.isPriorHead) return { ok: false, strictlyPrior: false };
  const outDir = typeof v.out === 'string' ? v.out.trim() : '';
  if (!outDir) return { ok: false, strictlyPrior: false };
  const mfRes = readValidManifestForClosedCheck(outDir, opts.expectedRev, opts.tokenLower);
  if (!mfRes.ok) return { ok: false, strictlyPrior: false };
  const mf = mfRes.mf;
  if (!verifyMergedFilesReadable(uniqueResolvedPaths([
    typeof mf.merged === 'string' ? mf.merged : undefined,
    path.join(outDir, 'merged.jsonl'),
  ]))) return { ok: false, strictlyPrior: false };
  const led = readVerifiedLedgerEvents(uniqueResolvedPaths([
    typeof mf.ledger === 'string' ? mf.ledger : undefined,
    path.join(outDir, 'review-ledger.jsonl'),
  ]));
  if (!led.ok || !led.foundFile) return { ok: false, strictlyPrior: false };
  const lastJudgeIdx = lastPassingJudgeIndex(led.events);
  const voiceReaders = (mf.readers as unknown[]).filter(
    (x): x is Record<string, unknown> => isPlainRecord(x) && !x.quarantined && !x.superseded_by && x.stage === 'voices',
  );
  const allCollected = voiceReaders.length > 0 && voiceReaders.every(x => x.state === 'collected');
  if (lastJudgeIdx < 0 && !allCollected) return { ok: false, strictlyPrior: false };
  if (!isManifestClosedAndQuiescent(mf, led.events, lastJudgeIdx)) return { ok: false, strictlyPrior: false };
  const strictlyPrior = (() => {
    if (opts.tokenStartedMs === null) return false;
    const vStartMs = parseStrictAbortIsoMs(v.started_at);
    if (vStartMs === null || vStartMs >= opts.tokenStartedMs) return false;
    if (lastJudgeIdx < 0 && !voiceReaders.every(x => { const ms = parseStrictAbortIsoMs(x.state_at); return ms !== null && ms < opts.tokenStartedMs!; })) return false;
    if (led.events.length === 0) return false;
    if (!led.events.every(ev => { const ms = parseStrictAbortIsoMs(ev.at); return ms !== null && ms < opts.tokenStartedMs!; })) return false;
    return checkManifestSweepsBefore(mf.sweeps, opts.tokenStartedMs) && checkManifestReadersBefore(mf.readers as unknown[], opts.tokenStartedMs);
  })();
  if (hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, isVoiceLogStartKey, true)) {
    return { ok: true, strictlyPrior };
  }
  return strictlyPrior ? { ok: true, strictlyPrior: true } : { ok: false, strictlyPrior: false };
}

export interface ClosedAncestorRowMeta {
  skill: string;
  rawCommitFull: string;
  rawCommitShort: string;
  rawTree: string;
  rawStartWtree: string;
  rawEndWtree: string;
}

export interface ClosedRoundCoverage {
  closedReviewRoundOnRev?: boolean;
  closedVoiceRoundOnRev?: boolean;
  strictlyPriorClosedReviewOnRev?: boolean;
  strictlyPriorClosedVoiceOnRev?: boolean;
}

export function isSeparateClosedReviewLogRowForAbort(
  row: Record<string, unknown>,
  meta: ClosedAncestorRowMeta,
  rev: { head: string; tree: string },
  tokenStartedMs: number | null,
  opts?: { tokenSkill?: string; isPriorHead?: boolean } & ClosedRoundCoverage,
): boolean {
  if (tokenStartedMs === null) return false;
  if (meta.rawCommitFull && meta.rawCommitShort && !meta.rawCommitFull.startsWith(meta.rawCommitShort)) return false;
  if (meta.rawTree && meta.rawTree !== rev.tree) return false;
  const binding = isPlainRecord(row.review_binding) ? row.review_binding : null;
  const bindingState = binding && typeof binding.state === 'string' ? binding.state.trim().toLowerCase() : '';
  const rowStatus = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  const rowTsMs = parseStrictAbortIsoMs(row.timestamp);
  const bindingStartedMs = binding && binding.started_at !== undefined && binding.started_at !== null
    ? parseStrictAbortIsoMs(binding.started_at)
    : null;
  if (binding && binding.started_at !== undefined && binding.started_at !== null && bindingStartedMs === null) return false;

  const isVoiceRow = isVoiceLogStartKey(meta.skill);
  const isReviewRow = meta.skill === 'review' || meta.skill === 'ship-review';
  const sameHeadReviewForVoice = opts?.tokenSkill === 'adversarial-review' && isReviewRow;
  const matchingPriorClosed = opts?.isPriorHead === true
    && ((isVoiceRow && opts.closedVoiceRoundOnRev === true) || (isReviewRow && opts.closedReviewRoundOnRev === true));
  if (!sameHeadReviewForVoice && !matchingPriorClosed) return false;

  const matchingStrictlyPriorClosed = opts?.isPriorHead === true
    && ((isVoiceRow && opts.strictlyPriorClosedVoiceOnRev === true) || (isReviewRow && opts.strictlyPriorClosedReviewOnRev === true));
  const isStrictlyPriorRow = (): boolean => {
    if (rowTsMs === null || rowTsMs >= tokenStartedMs) return false;
    if (bindingStartedMs !== null && bindingState !== 'uncaptured') {
      return bindingStartedMs <= rowTsMs;
    }
    return row.via === 'ship' && rowStatus === 'clean' && row.completed !== false
      && (sameHeadReviewForVoice || matchingStrictlyPriorClosed);
  };
  const isSeparateVerifiedRow = (): boolean => {
    if (!binding || bindingState !== 'verified') return false;
    if (row.completed !== true || row.converged !== true) return false;
    if (!SHA40_RE.test(meta.rawStartWtree) || !SHA40_RE.test(meta.rawEndWtree)) return false;
    if (meta.rawStartWtree !== rev.tree || meta.rawEndWtree !== rev.tree) return false;
    if (rowTsMs === null || bindingStartedMs === null) return false;
    return bindingStartedMs <= rowTsMs && bindingStartedMs !== tokenStartedMs;
  };
  return isStrictlyPriorRow() || isSeparateVerifiedRow();
}
