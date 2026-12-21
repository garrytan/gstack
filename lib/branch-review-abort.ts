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
const PRE_DISPATCH_VOICE_EVENTS = new Set(['program']);
const VOICE_LOG_START_SKILLS = new Set(['adversarial-review', 'edge-case-audit', 'codex-review']);
const REVIEW_LOG_CORE_SKILLS = new Set(['review', 'review-fix-check', 'ship-review']);
const REVIEW_LOG_AUX_SHIP_SKILLS = new Set(['design-review-lite', 'review-late-defer', 'ship']);
const CLOSED_OR_UNLAUNCHED_READER_STATES = new Set(['planned', 'rendered', 'collected', 'failed']);
const TERMINAL_READER_EVENTS = new Set(['output', 'cancelled', 'quarantined', 'blocked']);
const VOICE_READER_ROLES = new Set(['adversarial-native', 'outside-voice']);
const VOICE_READER_PREFIX_RE = /^(?:adversarial-native|outside-voice)(?:[/#-]|$)/i;
const OUTSIDE_VOICE_PREFIX_RE = /^outside-voice(?:[/#-]|$)/i;
const TARGETED_PREFIX_RE = /^targeted(?:[/#-]|$)/i;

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
  if (!k) return false;
  if (k.startsWith('voices')) return true;
  const firstTok = k.replace(/^[^:]+:/, '').trim().split(/\s+/)[0] ?? '';
  return VOICE_LOG_START_SKILLS.has(firstTok.replace(/#.*$/, ''));
}

function isStep11VoiceReader(x: Record<string, unknown>): boolean {
  const role = typeof x.role === 'string' ? x.role.trim().toLowerCase() : '';
  if (role) return VOICE_READER_ROLES.has(role);
  const reader = typeof x.reader === 'string' ? x.reader.trim() : '';
  return VOICE_READER_PREFIX_RE.test(reader);
}

function isOutsideVoiceName(reader: string, role: string): boolean {
  if (role) return role === 'outside-voice';
  return OUTSIDE_VOICE_PREFIX_RE.test(reader);
}

function isVerifiedUnavailableOutsideVoice(ev: Record<string, unknown>): boolean {
  if (ev.event !== 'output' || ev.review !== false) return false;
  if (typeof ev.unavailable !== 'string' || !ev.unavailable.trim()) return false;
  if (ev.blocked_kind) return false;
  const reader = typeof ev.reader === 'string' ? ev.reader.trim() : '';
  const role = typeof ev.role === 'string' ? ev.role.trim().toLowerCase() : '';
  return isOutsideVoiceName(reader, role);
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
  const voiceReaders = new Set<string>();
  let hasNonVoiceInVoicesStage = false;
  for (const x of mf.readers as unknown[]) {
    if (!isPlainRecord(x)) return false;
    if (isStep11VoiceReader(x)) {
      if (typeof x.reader === 'string' && x.reader.trim()) voiceReaders.add(x.reader.trim());
      if (Boolean(x.quarantined) || Boolean(x.superseded_by) || Boolean(x.path) || Boolean(x.output) || Boolean(x.error) || Boolean(x.findings_sha256) || Boolean(x.retry_of) || Boolean(x.resume_attempts) || Boolean(x.fetch_audit) || (typeof x.attempt === 'number' && x.attempt > 1)) {
        return false;
      }
      if (x.state !== 'planned') return false;
    } else if (x.stage === 'voices') {
      hasNonVoiceInVoicesStage = true;
    }
  }
  if (mf.sweeps !== undefined && mf.sweeps !== null) {
    if (!isPlainRecord(mf.sweeps)) return false;
    const vs = mf.sweeps.voices;
    if (vs !== undefined && vs !== null) {
      if (!isPlainRecord(vs)) return false;
      const sweepRan = Boolean(vs.start) || Boolean(vs.end) || (Array.isArray(vs.history) && vs.history.length > 0) || (typeof vs.attempt === 'number' && vs.attempt > 1);
      if (sweepRan && !(voiceReaders.size === 0 && hasNonVoiceInVoicesStage)) return false;
    }
  }
  for (const ev of events) {
    const roleStr = typeof ev.role === 'string' ? ev.role.trim().toLowerCase() : '';
    const readerStr = typeof ev.reader === 'string' ? ev.reader.trim() : '';
    const isTargetedEv = roleStr === 'targeted' || (!roleStr && TARGETED_PREFIX_RE.test(readerStr));
    if (isTargetedEv) continue;
    const isVoiceEv = (ev.stage === 'voices' && !(voiceReaders.size === 0 && hasNonVoiceInVoicesStage))
      || (readerStr !== '' && (voiceReaders.has(readerStr) || VOICE_READER_PREFIX_RE.test(readerStr)))
      || VOICE_READER_ROLES.has(roleStr);
    if (!isVoiceEv) continue;
    const evName = typeof ev.event === 'string' ? ev.event : '';
    if (!PRE_DISPATCH_VOICE_EVENTS.has(evName)) return false;
  }
  return true;
}

function summarizeLedgerOutputs(events: readonly Record<string, unknown>[]) {
  const inFlightSent = new Set<string>();
  const latestOutput = new Map<string, { reviewFalse: boolean; unavailableOutside: boolean; atMs: number | null }>();
  for (const ev of events) {
    const reader = typeof ev.reader === 'string' ? ev.reader.trim() : '';
    if (!reader) continue;
    const evName = typeof ev.event === 'string' ? ev.event : '';
    if (evName === 'sent') inFlightSent.add(reader);
    else if (TERMINAL_READER_EVENTS.has(evName)) inFlightSent.delete(reader);
    if (evName === 'rendered' || evName === 'cancelled' || evName === 'quarantined' || evName === 'blocked') latestOutput.delete(reader);
    if (evName === 'output') {
      const unavail = isVerifiedUnavailableOutsideVoice(ev);
      latestOutput.set(reader, { reviewFalse: ev.review === false && !unavail, unavailableOutside: unavail, atMs: parseStrictAbortIsoMs(ev.at) });
    }
  }
  return { inFlightSent, latestOutput };
}

function isReaderCollected(
  x: Record<string, unknown>,
  summary: ReturnType<typeof summarizeLedgerOutputs>,
  lastJudgeIdx: number,
): boolean {
  const reader = typeof x.reader === 'string' ? x.reader.trim() : '';
  const outInfo = reader ? summary.latestOutput.get(reader) : undefined;
  if (outInfo?.reviewFalse) return false;
  if (x.state === 'collected') return true;
  if (lastJudgeIdx < 0 || !outInfo || outInfo.atMs === null) return false;
  if (x.state === 'planned') return true;
  if (x.state === 'failed') {
    const stateMs = parseStrictAbortIsoMs(x.state_at);
    return stateMs !== null && outInfo.atMs >= stateMs;
  }
  return false;
}

function allManifestLogStartsAccountedFor(
  mf: Record<string, unknown>,
  startsDir: string | undefined,
  allowedUnconsumedVoices: number,
): boolean {
  if (!isPlainRecord(mf.log_starts)) return true;
  const entries = Object.entries(mf.log_starts);
  if (entries.length === 0) return true;
  if (!startsDir) return false;
  let remaining = allowedUnconsumedVoices;
  for (const [k, v] of entries) {
    if (typeof v !== 'string' || !ABORT_UUID_RE.test(v.trim())) return false;
    if (!isTokenConsumedOnDisk(startsDir, v.trim())) {
      if (isVoiceLogStartKey(k) && remaining > 0) {
        remaining -= 1;
        continue;
      }
      return false;
    }
  }
  return true;
}

function countVoiceSlotRequirements(
  mf: Record<string, unknown>,
  latestOutput: Map<string, { reviewFalse: boolean; unavailableOutside: boolean; atMs: number | null }>,
): { total: number; unavailableOutside: number } {
  const byName = new Map<string, Record<string, unknown>>();
  for (const x of mf.readers as unknown[]) {
    if (isPlainRecord(x) && !x.quarantined && typeof x.reader === 'string' && x.reader.trim()) {
      byName.set(x.reader.trim(), x);
    }
  }
  let total = 0;
  let unavailableOutside = 0;
  for (const x of mf.readers as unknown[]) {
    if (!isPlainRecord(x) || !isStep11VoiceReader(x)) continue;
    if (x.quarantined || x.retry_of) continue;
    if (isPlainRecord(x.slice) && x.slice.index !== 1) continue;
    if (x.state === 'planned') continue;
    total += 1;
    let term: Record<string, unknown> = x;
    const seen = new Set<string>();
    while (typeof term.superseded_by === 'string' && term.superseded_by.trim() && !seen.has(term.superseded_by.trim())) {
      const next = byName.get(term.superseded_by.trim());
      if (!next) break;
      seen.add(term.superseded_by.trim());
      term = next;
    }
    const reader = typeof term.reader === 'string' ? term.reader.trim() : '';
    const role = typeof term.role === 'string' ? term.role.trim().toLowerCase() : '';
    if (isOutsideVoiceName(reader, role) && latestOutput.get(reader)?.unavailableOutside) {
      unavailableOutside += 1;
    }
  }
  return { total: Math.max(1, total), unavailableOutside };
}

function hasSeparateConsumedLogStarts(
  mf: Record<string, unknown>,
  tokenLower: string,
  startsDir: string | undefined,
  keyMatches: (key: string) => boolean,
  opts?: { minMatched?: number; allowedUnconsumedVoices?: number },
): boolean {
  if (!startsDir || !isPlainRecord(mf.log_starts)) return false;
  const entries = Object.entries(mf.log_starts);
  if (entries.length === 0) return false;
  const matchedTokens = new Set<string>();
  let allowedUnconsumed = opts?.allowedUnconsumedVoices ?? 0;
  for (const [k, v] of entries) {
    if (typeof v !== 'string' || !ABORT_UUID_RE.test(v.trim())) return false;
    const tok = v.trim();
    const tokLower = tok.toLowerCase();
    if (tokLower === tokenLower) return false;
    const consumed = isTokenConsumedOnDisk(startsDir, tok);
    if (!consumed) {
      if (isVoiceLogStartKey(k) && allowedUnconsumed > 0) {
        allowedUnconsumed -= 1;
        continue;
      }
      return false;
    }
    if (keyMatches(k)) matchedTokens.add(tokLower);
  }
  return matchedTokens.size >= (opts?.minMatched ?? 1);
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

function validateSupersededChains(readers: readonly unknown[]): { ok: true; supersededStages: Set<string> } | { ok: false } {
  const byName = new Map<string, Record<string, unknown>>();
  const supersededStages = new Set<string>();
  for (const x of readers) {
    if (!isPlainRecord(x)) return { ok: false };
    const name = typeof x.reader === 'string' ? x.reader.trim() : '';
    if (name && !x.quarantined) byName.set(name, x);
  }
  for (const x of readers) {
    if (!isPlainRecord(x)) return { ok: false };
    if (x.quarantined && typeof x.stage === 'string' && x.stage.trim()) supersededStages.add(x.stage.trim());
    if (x.superseded_by === undefined || x.superseded_by === null || x.superseded_by === false) continue;
    if (typeof x.superseded_by !== 'string' || !x.superseded_by.trim()) return { ok: false };
    if (typeof x.stage === 'string' && x.stage.trim()) supersededStages.add(x.stage.trim());
    const seen = new Set<string>();
    const startName = typeof x.reader === 'string' ? x.reader.trim() : '';
    if (startName) seen.add(startName);
    let cur: Record<string, unknown> = x;
    while (cur.superseded_by !== undefined && cur.superseded_by !== null && cur.superseded_by !== false) {
      if (typeof cur.superseded_by !== 'string' || !cur.superseded_by.trim()) return { ok: false };
      const targetName = cur.superseded_by.trim();
      if (seen.has(targetName)) return { ok: false };
      const next = byName.get(targetName);
      if (!next) return { ok: false };
      seen.add(targetName);
      cur = next;
    }
  }
  return { ok: true, supersededStages };
}

function verifyMergedFilesReadable(paths: readonly string[]): boolean {
  for (const mp of paths) {
    const mr = readRegularFileSafe(mp);
    if (!mr.ok && !mr.missing) return false;
  }
  return true;
}

function lastPassingJudgeIndex(events: readonly Record<string, unknown>[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.event === 'judge' && events[i]?.ok === true) return i;
  }
  return -1;
}

function isManifestClosedAndQuiescent(
  mf: Record<string, unknown>,
  events: readonly Record<string, unknown>[],
  lastPassingJudgeIdx: number,
  summary: ReturnType<typeof summarizeLedgerOutputs>,
  opts?: { allowRetiredFailed?: boolean },
): boolean {
  if (hasOpenSweep(mf.sweeps) || summary.inFlightSent.size > 0) return false;
  const chains = validateSupersededChains(mf.readers as unknown[]);
  if (!chains.ok) return false;
  const launchedStages = new Set<string>(chains.supersededStages);
  if (isPlainRecord(mf.sweeps)) {
    for (const [stName, s] of Object.entries(mf.sweeps)) {
      if (isPlainRecord(s) && (Boolean(s.start) || Boolean(s.end) || (Array.isArray(s.history) && s.history.length > 0))) {
        launchedStages.add(stName);
      }
    }
  }
  for (const x of mf.readers as unknown[]) {
    if (!isPlainRecord(x) || x.quarantined || x.superseded_by) continue;
    if (typeof x.state !== 'string' || !CLOSED_OR_UNLAUNCHED_READER_STATES.has(x.state)) return false;
    if (typeof x.stage === 'string' && x.state !== 'planned' && x.state !== 'rendered') launchedStages.add(x.stage);
  }
  if (!opts?.allowRetiredFailed) {
    for (const x of mf.readers as unknown[]) {
      if (!isPlainRecord(x) || x.quarantined || x.superseded_by) continue;
      if (isReaderCollected(x, summary, lastPassingJudgeIdx)) continue;
      const stageLaunched = typeof x.stage === 'string' && launchedStages.has(x.stage);
      if (x.state === 'planned' && !stageLaunched && !x.retry_of && !(typeof x.attempt === 'number' && x.attempt > 1)) continue;
      return false;
    }
  }
  if (lastPassingJudgeIdx >= 0) {
    for (let i = lastPassingJudgeIdx + 1; i < events.length; i++) {
      if (!(events[i]?.event === 'judge' && events[i]?.ok === true)) return false;
    }
    const judgeMs = parseStrictAbortIsoMs(events[lastPassingJudgeIdx]?.at);
    if (judgeMs === null || !checkManifestSweepsBefore(mf.sweeps, judgeMs + 1) || !checkManifestReadersBefore(mf.readers as unknown[], judgeMs + 1)) {
      return false;
    }
  }
  return true;
}

function supersededAttemptIsSeparateClosed(
  sa: Record<string, unknown>,
  opts: SeparateClosedRoundOpts,
): boolean {
  const saOut = typeof sa.out === 'string' ? sa.out.trim() : '';
  if (!saOut) return false;
  const mfRes = readValidManifestForClosedCheck(saOut, opts.expectedRev, opts.tokenLower);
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
  const summary = summarizeLedgerOutputs(led.events);
  const saZeroVoices = manifestHasZeroVoiceDispatch(mf, led.events);
  if (opts.tokenSkill === 'adversarial-review' && !opts.isPriorHead && !saZeroVoices) return false;
  if (!isManifestClosedAndQuiescent(mf, led.events, lastPassingJudgeIndex(led.events), summary, { allowRetiredFailed: true })) return false;
  const voiceReqs = countVoiceSlotRequirements(mf, summary.latestOutput);
  const allowedUnconsumedVoices = saZeroVoices ? 0 : voiceReqs.unavailableOutside;
  const saStrictlyPrior = (() => {
    if (opts.tokenStartedMs === null || led.events.length === 0) return false;
    if (!allManifestLogStartsAccountedFor(mf, opts.startsDir, allowedUnconsumedVoices)) return false;
    const saAtMs = parseStrictAbortIsoMs(sa.at);
    if (saAtMs === null || saAtMs >= opts.tokenStartedMs) return false;
    if (!checkManifestSweepsBefore(mf.sweeps, opts.tokenStartedMs) || !checkManifestReadersBefore(mf.readers as unknown[], opts.tokenStartedMs)) return false;
    return led.events.every(ev => { const ms = parseStrictAbortIsoMs(ev.at); return ms !== null && ms < opts.tokenStartedMs!; });
  })();
  if (saStrictlyPrior) return true;
  const voicesOwned = saZeroVoices || hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, isVoiceLogStartKey, { minMatched: Math.max(1, voiceReqs.total - voiceReqs.unavailableOutside), allowedUnconsumedVoices });
  const nonVoiceOwned = mf.voices_only === true || hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, k => !isVoiceLogStartKey(k), { allowedUnconsumedVoices });
  return voicesOwned && nonVoiceOwned;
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
 * and already closed ONLY when every launched stage is quiescent and closed,
 * every stage is proven owned elsewhere (strictly prior timestamps or separate
 * consumed log_starts), and every superseded attempt is independently verified.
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

  const summary = summarizeLedgerOutputs(led.events);
  const lastJudgeIdx = lastPassingJudgeIndex(led.events);
  if (!isManifestClosedAndQuiescent(mf, led.events, lastJudgeIdx, summary)) return NOT_SEPARATE_CLOSED;

  const nonVoiceReaders = (mf.readers as unknown[]).filter(
    (x): x is Record<string, unknown> => isPlainRecord(x) && !x.quarantined && !x.superseded_by && !isStep11VoiceReader(x),
  );
  const voiceReaders = (mf.readers as unknown[]).filter(
    (x): x is Record<string, unknown> => isPlainRecord(x) && !x.quarantined && !x.superseded_by && isStep11VoiceReader(x),
  );
  const finalized = (r.status === 'clean' || r.status === 'issues_found') && typeof r.completed_at === 'string' && r.completed_at.trim().length > 0;
  const zeroVoices = manifestHasZeroVoiceDispatch(mf, led.events);

  const voiceReqs = countVoiceSlotRequirements(mf, summary.latestOutput);
  const allowedUnconsumedVoices = zeroVoices ? 0 : voiceReqs.unavailableOutside;
  const strictlyPrior = (() => {
    if (opts.tokenStartedMs === null || lastJudgeIdx < 0) return false;
    if (!allManifestLogStartsAccountedFor(mf, opts.startsDir, allowedUnconsumedVoices)) return false;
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

  const nonVoiceAllCollected = nonVoiceReaders.length > 0 && nonVoiceReaders.every(x => isReaderCollected(x, summary, lastJudgeIdx));
  const nonVoiceClosed = mf.voices_only !== true && nonVoiceAllCollected && (lastJudgeIdx >= 0 || finalized);
  const nonVoiceOwned = mf.voices_only !== true && (hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, k => !isVoiceLogStartKey(k), { allowedUnconsumedVoices }) || strictlyPrior);
  const voicesAllCollected = voiceReaders.length > 0 && voiceReaders.every(x => isReaderCollected(x, summary, lastJudgeIdx));
  const voicesClosed = !zeroVoices && voicesAllCollected && (lastJudgeIdx >= 0 || finalized);
  const voicesOwned = !zeroVoices && (hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, isVoiceLogStartKey, { minMatched: Math.max(1, voiceReqs.total - voiceReqs.unavailableOutside), allowedUnconsumedVoices }) || strictlyPrior);

  let closedReview = false;
  let closedVoices = false;
  if (mf.voices_only === true) {
    if (!opts.isPriorHead || !voicesClosed || !voicesOwned) return NOT_SEPARATE_CLOSED;
    closedVoices = true;
  } else if (!zeroVoices) {
    if (!opts.isPriorHead || !nonVoiceClosed || !nonVoiceOwned || !voicesClosed || !voicesOwned) return NOT_SEPARATE_CLOSED;
    closedReview = true;
    closedVoices = true;
  } else {
    if (opts.tokenSkill !== 'adversarial-review' && !opts.isPriorHead) return NOT_SEPARATE_CLOSED;
    if (!nonVoiceClosed || !nonVoiceOwned) return NOT_SEPARATE_CLOSED;
    closedReview = true;
  }

  if (r.superseded_attempts !== undefined) {
    if (!Array.isArray(r.superseded_attempts)) return NOT_SEPARATE_CLOSED;
    for (const sa of r.superseded_attempts) {
      if (!isPlainRecord(sa) || !supersededAttemptIsSeparateClosed(sa, opts)) return NOT_SEPARATE_CLOSED;
    }
  }
  return { ok: true, closedReview, closedVoices, strictlyPrior };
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
  const summary = summarizeLedgerOutputs(led.events);
  const lastJudgeIdx = lastPassingJudgeIndex(led.events);
  const voiceReaders = (mf.readers as unknown[]).filter(
    (x): x is Record<string, unknown> => isPlainRecord(x) && !x.quarantined && !x.superseded_by && isStep11VoiceReader(x),
  );
  const allCollected = voiceReaders.length > 0 && voiceReaders.every(x => isReaderCollected(x, summary, lastJudgeIdx));
  if (!allCollected) return { ok: false, strictlyPrior: false };
  if (!isManifestClosedAndQuiescent(mf, led.events, lastJudgeIdx, summary)) return { ok: false, strictlyPrior: false };
  const voiceReqs = countVoiceSlotRequirements(mf, summary.latestOutput);
  const strictlyPrior = (() => {
    if (opts.tokenStartedMs === null) return false;
    if (!allManifestLogStartsAccountedFor(mf, opts.startsDir, voiceReqs.unavailableOutside)) return false;
    const vStartMs = parseStrictAbortIsoMs(v.started_at);
    if (vStartMs === null || vStartMs >= opts.tokenStartedMs) return false;
    if (lastJudgeIdx < 0 && !voiceReaders.every(x => { const ms = parseStrictAbortIsoMs(x.state_at); return ms !== null && ms < opts.tokenStartedMs!; })) return false;
    if (led.events.length === 0) return false;
    if (!led.events.every(ev => { const ms = parseStrictAbortIsoMs(ev.at); return ms !== null && ms < opts.tokenStartedMs!; })) return false;
    return checkManifestSweepsBefore(mf.sweeps, opts.tokenStartedMs) && checkManifestReadersBefore(mf.readers as unknown[], opts.tokenStartedMs);
  })();
  if (hasSeparateConsumedLogStarts(mf, opts.tokenLower, opts.startsDir, isVoiceLogStartKey, { minMatched: Math.max(1, voiceReqs.total - voiceReqs.unavailableOutside), allowedUnconsumedVoices: voiceReqs.unavailableOutside })) {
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
  const isReviewRow = REVIEW_LOG_CORE_SKILLS.has(meta.skill);
  const isAuxShipRow = REVIEW_LOG_AUX_SHIP_SKILLS.has(meta.skill);
  const sameHeadReviewForVoice = opts?.tokenSkill === 'adversarial-review' && isReviewRow;
  const matchingPriorClosed = opts?.isPriorHead === true
    && ((isVoiceRow && opts.closedVoiceRoundOnRev === true) || ((isReviewRow || isAuxShipRow) && opts.closedReviewRoundOnRev === true));
  if (!sameHeadReviewForVoice && !matchingPriorClosed) return false;

  const matchingStrictlyPriorClosed = opts?.isPriorHead === true
    && ((isVoiceRow && opts.strictlyPriorClosedVoiceOnRev === true) || ((isReviewRow || isAuxShipRow) && opts.strictlyPriorClosedReviewOnRev === true));
  const isStrictlyPriorRow = (): boolean => {
    if (rowTsMs === null || rowTsMs >= tokenStartedMs) return false;
    if (bindingStartedMs !== null && bindingState !== 'uncaptured') {
      return bindingStartedMs <= rowTsMs;
    }
    if (row.via === 'ship' && rowStatus === 'unavailable' && isVoiceRow) {
      return matchingPriorClosed;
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
