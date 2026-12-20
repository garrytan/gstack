/**
 * ship-run-live — whether a /ship or review run on this machine still holds gstack upgrades (GST-3546, bin/gstack-capy-session's
 * open_run, R75's workflow boundary). The candidates are the ones open_run always read: an unclosed ship-budget ledger written in
 * the last 6 hours and an unconsumed review start under 120 minutes old. A candidate no longer holds once its run provably ended:
 * its owner process is gone (ownerGone: the harness it ran under exited or the machine restarted; a shared harness such as
 * capy-server proves nothing), or the checkout's /ship run record says the run finished or was abandoned and the record is this
 * ledger's: the ledger is the one newest ledger for that checkout created at or before the record opened, so neither an earlier
 * run's record nor a later run started on the same checkout releases it (for a review start, the record naming the run its claim
 * stamped). A stopped run can still claim its fix-check grant and resume, so it keeps
 * the hold, and so does a record that is missing, open, legacy, unreadable, older than the ledger or another ledger's.
 * A ledger a later start superseded (superseded_by) no longer holds either.
 * A finished run ends (endClosedRun, GST-4109): an open record whose own ledger closed (Step 22's close) is marked finished, so it no
 * longer blocks the next /ship on the checkout, while a record whose ledger is still open keeps blocking. Its own ledger is the one its
 * preflight bound to its run id (bindPreflightLedger, GST-4132), never one picked by timing.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { slugFromEnvironment } from './bin-context';
import { isUnstartedZeroReaderManifest, updateLedgerFileJson, type BranchLedgerFileBase } from './branch-review-starts';
import { isOpenFinding } from './headless-artifacts';
import { isLabOriginatedRecord, isLabSession } from './lab-provenance';
import { withCollectedFindings } from './review-evidence';
import { ledgerBlockers, mayBeUnavailable, readerKey, verify as verifyReviewLedger } from './review-ledger';
import { spawnSync } from './spawn-sync';
import { isRetiredChildLedger, mutateLedger, parseBudgetMarker } from './ship-budget';
import { changeRunRecord, ownerGone, readRunRecord, type RunOwner, type RunRecord } from './ship-run-record';
import { resolveStateRoot } from './state-root';

export const LEDGER_HOLD_MS = 360 * 60_000;
export const REVIEW_START_HOLD_MS = 120 * 60_000;
const PREFLIGHT_AFTER_START_MS = 5 * 60_000;

const ENDED = new Set(['finished', 'abandoned']);
const channelEnv = (forLab: boolean): NodeJS.ProcessEnv =>
  forLab ? { ...process.env, GSTACK_LAB_ACTIVE: 'lab' } : { ...process.env, GSTACK_LAB_ACTIVE: '' };
const recordEnded = (checkout: unknown, ours: (r: RunRecord) => boolean, forLab = false) => {
  if (typeof checkout !== 'string' || !checkout) return false;
  const read = readRunRecord(checkout, undefined, channelEnv(forLab));
  return read.kind === 'record' && ENDED.has(read.record.state) && ours(read.record);
};
const fresh = (file: string, within: number, now: number) => {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return true;
    return now - st.mtimeMs < within;
  } catch { return false; }
};
const json = (file: string): Record<string, any> | null => {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
};
const isRegularFileInDir = (filePath: string, dirPath: string): boolean => {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const dirReal = fs.realpathSync(dirPath);
    const fileReal = fs.realpathSync(filePath);
    return fileReal === dirReal || fileReal.startsWith(dirReal + path.sep);
  } catch { return false; }
};
const readManifestInDir = (outDir: string): Record<string, any> | null => {
  const mfPath = path.join(outDir, 'pass-manifest.json');
  return isRegularFileInDir(mfPath, outDir) ? json(mfPath) : null;
};
const dirs = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(dir, d.name)).sort(); } catch { return []; } };
const files = (dir: string, ext: string) => { try { return fs.readdirSync(dir).filter(n => n.endsWith(ext)).map(n => path.join(dir, n)).sort(); } catch { return []; } };

type Ledgers = Array<{ file: string; l: Record<string, any> }>;
type AgeBound = { within: number; now: number };
const withinAge = (st: fs.Stats | null, age?: AgeBound): boolean => !age || !st || (age.now - st.mtimeMs < age.within);
const shipLedgers = (stateRoot: string, age?: AgeBound): { ledgers: Ledgers; unreadableLedger: boolean } => {
  const ledgers: Ledgers = [];
  let unreadableLedger = false;
  for (const d of dirs(path.join(stateRoot, 'ship-runs'))) {
    const file = path.join(d, 'budget.json');
    let st: fs.Stats;
    try { st = fs.lstatSync(file); } catch (e: any) {
      if (e?.code !== 'ENOENT') unreadableLedger = true;
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      if (withinAge(st, age)) unreadableLedger = true;
      continue;
    }
    const l = json(file);
    if (!l || l.kind !== 'gstack-ship-budget' || (l.schema_version !== undefined && l.schema_version !== 1)) {
      if (withinAge(st, age)) unreadableLedger = true;
      continue;
    }
    ledgers.push({ file, l });
  }
  return { ledgers, unreadableLedger };
};
const samePath = (a: unknown, b: string): boolean => {
  if (typeof a !== 'string' || !a.trim() || !b.trim()) return false;
  const norm = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return norm(a) === norm(b);
};

const created = (l: Record<string, any>) => Date.parse(String(l.created_at));
/** Whether a run record is this ledger's: the ledger is the one newest same-channel ledger for its checkout created at or before the record opened. */
const owns = (ledgers: Ledgers, l: Record<string, any>) => (r: RunRecord) => {
  const isLab = isLabOriginatedRecord(l);
  const targetCheckout = typeof l.checkout === 'string' ? l.checkout : '';
  const before = ledgers.filter(x => isLabOriginatedRecord(x.l) === isLab && samePath(x.l.checkout, targetCheckout) && created(x.l) <= Date.parse(r.started_at)).map(x => created(x.l));
  const newest = Math.max(...before);
  return created(l) === newest && before.filter(t => t === newest).length === 1;
};

/**
 * Bind the ledger of the /ship whose preflight just opened `run`'s record (GST-4132): the one newest parent ledger for the checkout that is
 * open, unsuperseded and unbound, and started at most PREFLIGHT_AFTER_START_MS before this preflight began (/ship's start-then-preflight;
 * measured from the preflight's start, so a slow fetch or merge never pushes its own ledger out of the window), and not started under
 * another harness process than this preflight's `owner` (a harness every session shares, such as capy-server, proves nothing).
 * No such ledger (an unmetered /ship, a start long before its preflight, two started at once) binds nothing, so its close ends no record.
 * A bind that cannot take the ledger's lock is skipped: the record then stays open until skill-end, stop or abandon end it.
 */
export function bindPreflightLedger(checkout: string, env: NodeJS.ProcessEnv, run: string, preflightAt: string, owner: RunOwner | null = null): void {
  const began = Date.parse(preflightAt);
  const otherSession = (o: RunOwner | undefined) => !!o && !!owner && !o.shared && !owner.shared
    && (o.machine !== owner.machine || o.boot !== owner.boot || o.pid !== owner.pid || o.start !== owner.start);
  const inLab = isLabSession(env);
  const { ledgers } = collectShipLedgers(resolveStateRoot(env), checkout, inLab, env);
  const candidates = ledgers.filter(({ l }) => isLabOriginatedRecord(l) === inLab && samePath(l.checkout, checkout) && l.role !== 'child' && !l.closed_at && !l.superseded_by && !l.ship_run
    && created(l) <= began && began - created(l) <= PREFLIGHT_AFTER_START_MS && !otherSession(l.owner));
  const newest = Math.max(...candidates.map(x => created(x.l)));
  const mine = candidates.filter(x => created(x.l) === newest);
  if (mine.length !== 1) return;
  try { mutateLedger(mine[0]!.file, env, l => { if (!l.closed_at && !l.superseded_by && !l.ship_run) l.ship_run = run; }); } catch { /* unbound: fails closed */ }
}

/**
 * End a finished run: when the checkout's record is open and the ledger its preflight bound to its run (bindPreflightLedger) has closed,
 * mark it finished (ended_by gstack-ship-budget close) and return the RUN_ENDED line; null when there is nothing to end. Any other
 * ledger belongs to another run (a later run that wrote no ledger of its own, such as an unmetered start, sits behind it), so its late
 * close never ends that record, however close in time the two started. `checkout` is the git toplevel a ledger records.
 */
function manifestHasActiveDispatch(outDir: string, ledgerPath?: string, mergedPath?: string): boolean {
  const mf = readManifestInDir(outDir);
  if (!mf) return true;
  return !isUnstartedZeroReaderManifest(outDir, mf, ledgerPath, mergedPath);
}

function manifestCheckoutDir(mf: Record<string, any> | null): string | null {
  if (!mf) return null;
  for (const field of [mf.repo, mf.workdir, mf.checkout]) {
    if (typeof field === 'string' && field.trim()) return field.trim();
  }
  if (Array.isArray(mf.readers)) {
    for (const r of mf.readers) {
      const m = typeof r?.tree === 'string' ? /^[0-9a-f]{40,64}\s+(.+)$/i.exec(r.tree.trim()) : null;
      if (m?.[1]) return m[1].trim();
    }
  }
  return null;
}

const sameRunId = (a: unknown, b: string) =>
  typeof a === 'string' && a.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) === b.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1);

function gitQuick(checkout: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8', timeout: 5_000 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

function resolveCheckoutSlug(stateRoot: string, checkout: string, env: NodeJS.ProcessEnv): string | null {
  let realCheckout = checkout;
  try { realCheckout = fs.realpathSync(checkout); } catch {}
  const slug = slugFromEnvironment(stateRoot, realCheckout, { scope: 'repository', env });
  return slug && slug !== '.' && slug !== '..' ? slug : null;
}

function voiceManifestCompletedCleanly(outDir: string, mf: Record<string, any>): boolean {
  if (!Array.isArray(mf.readers)) return false;
  const active = mf.readers.filter((x: any) => x && !x.quarantined && !x.superseded_by && !x.prompt_file);
  if (active.length === 0 || !active.every((x: any) => x.state === 'collected')) return false;
  const isRegularInOut = (filePath: string): boolean => {
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      const outReal = fs.realpathSync(outDir);
      const fileReal = fs.realpathSync(filePath);
      return fileReal === outReal || fileReal.startsWith(outReal + path.sep);
    } catch { return false; }
  };
  const merged = typeof mf.merged === 'string' && mf.merged ? mf.merged : path.join(outDir, 'merged.jsonl');
  let mergedPresent = false;
  try { fs.lstatSync(merged); mergedPresent = true; } catch (e: any) { if (e?.code !== 'ENOENT') return false; }
  if (mergedPresent && !isRegularInOut(merged)) return false;
  const mergedEmpty = !mergedPresent || !fs.readFileSync(merged, 'utf8').trim();
  const ledger = typeof mf.ledger === 'string' && mf.ledger ? mf.ledger : path.join(outDir, 'review-ledger.jsonl');
  if (!isRegularInOut(ledger)) return false;
  try {
    const verified = verifyReviewLedger(ledger);
    if (!verified.clean || verified.briefs === 0 || verified.blocked.length > 0) return false;
    if (verified.rows.some(row => row.kind === 'BRIEF' && (row.status === 'CANCELLED' || (row.status === 'UNAVAILABLE' && !mayBeUnavailable(row.reader))))) return false;
    const latestBrief = new Map<string, string>();
    for (const row of verified.rows) if (row.kind === 'BRIEF') latestBrief.set(row.reader.replace(/@\d+$/, ''), row.status);
    const events = fs.readFileSync(ledger, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
    const latestRend = new Map<string, Record<string, any>>();
    for (const ev of events) if (ev?.event === 'rendered' && typeof ev.reader === 'string') latestRend.set(ev.reader, ev);
    let matchedCount = 0;
    for (const x of active) {
      const xReader = typeof x.reader === 'string' ? x.reader : '';
      const xKey = typeof x.role === 'string' && x.role
        ? readerKey(x.role, typeof x.name === 'string' ? x.name : undefined, x.slice && typeof x.slice.index === 'number' && typeof x.slice.total === 'number' ? { index: x.slice.index, total: x.slice.total } : undefined)
        : xReader.replace(/#[1-9]\d*$/, '');
      const bSt = (xReader ? latestBrief.get(xReader) : undefined) ?? (xKey ? latestBrief.get(xKey) : undefined);
      const allowUnavail = (xReader && mayBeUnavailable(xReader)) || (xKey && mayBeUnavailable(xKey)) || String(x.role ?? '') === 'outside-voice';
      if (bSt === 'MATCH') matchedCount += 1;
      else if (!(bSt === 'UNAVAILABLE' && allowUnavail)) return false;
      const rend = (xReader ? latestRend.get(xReader) : undefined) ?? (xKey ? latestRend.get(xKey) : undefined);
      if (!rend || typeof x.sha256 !== 'string' || !x.sha256 || rend.sha256 !== x.sha256) return false;
    }
    if (matchedCount === 0) return false;
    let lastJudgeIdx = -1;
    for (let i = events.length - 1; i >= 0; i -= 1) if (events[i]?.event === 'judge') { lastJudgeIdx = i; break; }
    const lastJudge = lastJudgeIdx >= 0 ? events[lastJudgeIdx] : undefined;
    const outputAfter = lastJudgeIdx >= 0 && events.slice(lastJudgeIdx + 1).some(e => e?.event === 'output');
    if (outputAfter) return false;
    if (lastJudge && lastJudge.ok !== true) return false;
    const blockers = ledgerBlockers(ledger);
    if (blockers.length > 0) return false;
    if (lastJudge && lastJudge.ok === true) return true;
    return mergedEmpty;
  } catch {
    return false;
  }
}

function startHasActiveReadersAt(projectDir: string, token: string, stHead: string, stTree: string, inLab: boolean): boolean {
  if (!token) return true;
  for (const file of files(path.join(projectDir, 'review-rounds'), '.json')) {
    const ledger = json(file);
    if (!ledger) return true;
    const candidates: any[] = [
      ...(Array.isArray(ledger.rounds) ? ledger.rounds : []),
      ...(Array.isArray(ledger.voice_slots) ? ledger.voice_slots : []),
    ];
    for (const r of candidates) {
      if (!r || isLabOriginatedRecord(r) !== inLab) continue;
      const sameRev = (typeof r.head === 'string' && r.head.toLowerCase() === stHead)
        || (typeof r.tree === 'string' && r.tree.toLowerCase() === stTree);
      if (typeof r.out !== 'string' || !r.out) {
        if (sameRev) return true;
        continue;
      }
      const mf = json(path.join(r.out, 'pass-manifest.json'));
      if (mf?.log_starts && typeof mf.log_starts === 'object' && Object.values(mf.log_starts).includes(token)) return true;
      if (sameRev && manifestHasActiveDispatch(r.out, r.ledger ?? mf?.ledger, r.merged ?? mf?.merged)) return true;
    }
  }
  for (const logFile of files(projectDir, '-reviews.jsonl')) {
    let raw: string;
    try {
      const lst = fs.lstatSync(logFile);
      if (lst.isSymbolicLink() || !lst.isFile()) return true;
      raw = fs.readFileSync(logFile, 'utf8');
    } catch { return true; }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: any;
      try { row = JSON.parse(trimmed); } catch { return true; }
      if (!row || typeof row !== 'object' || isLabOriginatedRecord(row) !== inLab) continue;
      if (row.review_binding?.start_token === token || row.start_token === token) return true;
      const rowHead = typeof row.commit_full === 'string' ? row.commit_full.toLowerCase() : '';
      const rowTree = typeof row.tree === 'string' ? row.tree.toLowerCase() : '';
      const rowWtree = typeof row.wtree === 'string' ? row.wtree.toLowerCase() : '';
      if ((stHead && rowHead === stHead) || (stTree && (rowTree === stTree || rowWtree === stTree))) return true;
    }
  }
  return false;
}

function runHasActiveReadersOrBlockers(stateRoot: string, checkout: string, run: string, inLab: boolean, env: NodeJS.ProcessEnv, recordStartedMs?: number): boolean {
  const slug = resolveCheckoutSlug(stateRoot, checkout, env);
  if (!slug) return true;
  const project = path.join(stateRoot, 'projects', slug);
  const headRes = gitQuick(checkout, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const liveHead = headRes.ok ? headRes.out.toLowerCase() : '';
  const headTreeRes = gitQuick(checkout, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']);
  const liveHeadTree = headTreeRes.ok ? headTreeRes.out.toLowerCase() : '';
  const statusRes = gitQuick(checkout, ['status', '--porcelain']);
  const workdirClean = statusRes.ok && statusRes.out === '';

  for (const file of files(path.join(project, 'review-rounds'), '.json')) {
    const ledger = json(file);
    if (!ledger) return true;
    const hasRunId = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
    const afterStart = (iso: unknown) => {
      if (recordStartedMs === undefined || !Number.isFinite(recordStartedMs)) return false;
      const ms = Date.parse(String(iso ?? ''));
      return !Number.isFinite(ms) || ms >= recordStartedMs;
    };
    const stops: any[] = Array.isArray(ledger.stops) ? ledger.stops : [];
    if (stops.some(s => isLabOriginatedRecord(s) === inLab && (sameRunId(s?.run, run) || (!hasRunId(s?.run) && afterStart(s?.at))))) {
      return true;
    }
    const rounds: any[] = Array.isArray(ledger.rounds) ? ledger.rounds : [];
    for (const r of rounds) {
      if (!r || isLabOriginatedRecord(r) !== inLab) continue;
      if (!sameRunId(r.run, run)) {
        if (hasRunId(r.run) || !afterStart(r.started_at ?? r.completed_at)) continue;
        const rMf = typeof r.out === 'string' && r.out ? readManifestInDir(r.out) : null;
        const rDir = manifestCheckoutDir(rMf);
        if (rDir && !samePath(rDir, checkout)) continue;
      }
      if (
        r.status === 'stopped'
        || r.status === 'issues_found'
        || r.unlocated_blocking === true
        || (Array.isArray(r.blocking_open) && r.blocking_open.length > 0)
      ) {
        return true;
      }
      if (Array.isArray(r.superseded_attempts) && r.superseded_attempts.length > 0) return true;
      if (r.status === 'in_progress' && !r.completed_at) {
        if (typeof r.out !== 'string' || !r.out) return true;
        if (manifestHasActiveDispatch(r.out, r.ledger, r.merged)) return true;
      }
    }
    const voiceSlots: any[] = Array.isArray(ledger.voice_slots) ? ledger.voice_slots : [];
    for (const v of voiceSlots) {
      if (!v || isLabOriginatedRecord(v) !== inLab) continue;
      if (typeof v.out !== 'string' || !v.out) return true;
      const vMf = readManifestInDir(v.out);
      const vStartedMs = Date.parse(String(v.started_at ?? ''));
      const explicitRunMatch = sameRunId(path.dirname(v.out), run) || sameRunId(v.out, run) || sameRunId(vMf?.run, run);
      if (explicitRunMatch) {
        if (!vMf || manifestHasActiveDispatch(v.out, vMf.ledger, vMf.merged)) return true;
        continue;
      }
      const vDir = manifestCheckoutDir(vMf);
      if (vDir && !samePath(vDir, checkout)) continue;
      const timeFallbackMatch = recordStartedMs !== undefined && Number.isFinite(recordStartedMs) && (!Number.isFinite(vStartedMs) || vStartedMs >= recordStartedMs);
      if (!timeFallbackMatch) continue;
      if (!vMf) return true;
      if (voiceManifestCompletedCleanly(v.out, vMf)) continue;
      if (manifestHasActiveDispatch(v.out, vMf.ledger, vMf.merged)) return true;
    }
  }
  for (const logFile of files(project, '-reviews.jsonl')) {
    let raw: string;
    try {
      const st = fs.lstatSync(logFile);
      if (st.isSymbolicLink() || !st.isFile()) return true;
      raw = fs.readFileSync(logFile, 'utf8');
    } catch { return true; }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: any;
      try { row = JSON.parse(trimmed); } catch { return true; }
      if (!row || typeof row !== 'object' || isLabOriginatedRecord(row) !== inLab) continue;
      const rowMs = Date.parse(String(row.timestamp ?? row.review_binding?.started_at ?? ''));
      const hasExplicitRun = typeof row.run === 'string' && row.run.trim().length > 0;
      const rowRepo = typeof row.review_binding?.repo === 'string' && row.review_binding.repo.trim()
        ? row.review_binding.repo.trim()
        : (typeof row.repo === 'string' && row.repo.trim() ? row.repo.trim() : '');
      const sameCheckout = !rowRepo || samePath(rowRepo, checkout);
      const belongsToRun = sameRunId(row.run, run)
        || (!hasExplicitRun && sameCheckout && recordStartedMs !== undefined && Number.isFinite(recordStartedMs) && (!Number.isFinite(rowMs) || rowMs >= recordStartedMs));
      if (!belongsToRun) continue;
      if (row.status === 'stopped' || row.status === 'issues_found' || row.status === 'issues_open' || row.completed === false || row.converged === false) return true;
      if (row.status_source === 'derived' || typeof row.findings_file === 'string') {
        withCollectedFindings([row]);
        if (row.findings_unread) return true;
      }
      if (Array.isArray(row.findings) && row.findings.some((f: unknown) => f && typeof f === 'object' && isOpenFinding(f as Record<string, unknown>))) return true;
    }
  }
  for (const startFile of files(path.join(project, '.review-starts'), '.json')) {
    const st = json(startFile);
    if (!st) return true;
    if (isLabOriginatedRecord(st) !== inLab) continue;
    if (sameRunId(st.run, run) || sameRunId(st.claim?.run, run) || sameRunId(st.fix_check?.run, run)) return true;
    if (samePath(st.repo, checkout)) {
      const rawStHead = typeof st.head === 'string' ? st.head.trim() : '';
      const rawStTree = typeof st.tree === 'string' ? st.tree.trim() : '';
      const rawStWtree = typeof st.wtree === 'string' ? st.wtree.trim() : '';
      const stHead = /^[0-9a-f]{40,64}$/i.test(rawStHead) ? rawStHead.toLowerCase() : '';
      const stTree = /^[0-9a-f]{40,64}$/i.test(rawStTree) ? rawStTree.toLowerCase() : '';
      const stWtree = /^[0-9a-f]{40,64}$/i.test(rawStWtree) ? rawStWtree.toLowerCase() : '';
      const stToken = typeof st.token === 'string' ? st.token.trim() : path.basename(startFile, '.json');
      const stHeadTree = stHead ? gitQuick(checkout, ['rev-parse', '--verify', '--quiet', `${stHead}^{tree}`]) : { ok: false, out: '' };
      const isUnconsumableZeroReaderAncestor = Boolean(
        st.skill === 'review'
        && workdirClean && liveHead && liveHeadTree && stHead && stTree && stWtree === stTree
        && stHeadTree.ok && stHeadTree.out.toLowerCase() === stTree
        && stHead !== liveHead && stTree !== liveHeadTree && stWtree !== liveHeadTree
        && gitQuick(checkout, ['merge-base', '--is-ancestor', stHead, liveHead]).ok
        && !startHasActiveReadersAt(project, stToken, stHead, stTree, inLab),
      );
      if (!isUnconsumableZeroReaderAncestor) {
        if (!ownerGone(st.owner)) return true;
        const stMs = Date.parse(String(st.started_at ?? ''));
        if (recordStartedMs !== undefined && Number.isFinite(recordStartedMs) && (!Number.isFinite(stMs) || stMs >= recordStartedMs)) return true;
      }
    }
  }
  return false;
}

function isPrunableZeroReaderRound(r: any, run: string, inLab: boolean): boolean {
  if (!r || isLabOriginatedRecord(r) !== inLab || r.source !== 'dispatch' || !sameRunId(r.run, run)) return false;
  if (r.status !== 'in_progress' || r.completed_at) return false;
  if (r.unlocated_blocking === true || (Array.isArray(r.blocking_open) && r.blocking_open.length > 0)) return false;
  if (Array.isArray(r.superseded_attempts) && r.superseded_attempts.length > 0) return false;
  if (typeof r.out !== 'string' || !r.out || manifestHasActiveDispatch(r.out, r.ledger, r.merged)) return false;
  return true;
}

function pruneEndedRunZeroReaderRounds(stateRoot: string, checkout: string, run: string, inLab: boolean, env: NodeJS.ProcessEnv): void {
  const slug = resolveCheckoutSlug(stateRoot, checkout, env);
  if (!slug) return;
  const project = path.join(stateRoot, 'projects', slug);
  for (const file of files(path.join(project, 'review-rounds'), '.json')) {
    const preview = json(file);
    if (!preview || preview.v !== 1 || !Array.isArray(preview.rounds)) continue;
    if (!preview.rounds.some((r: any) => isPrunableZeroReaderRound(r, run, inLab))) continue;
    const branch = typeof preview.branch === 'string' && preview.branch.trim() ? preview.branch.trim() : path.basename(file, '.json');
    const ledgerSlug = typeof preview.slug === 'string' && preview.slug.trim() ? preview.slug.trim() : slug;
    try {
      updateLedgerFileJson<BranchLedgerFileBase & { rounds?: any[] }>(file, branch, ledgerSlug, (locked) => {
        if (!Array.isArray(locked.rounds)) return false;
        let changed = false;
        locked.rounds = locked.rounds.filter((r: any) => {
          if (!isPrunableZeroReaderRound(r, run, inLab)) return true;
          changed = true;
          return false;
        });
        return changed;
      }, env);
    } catch { /* best-effort durable prune; reconcileRounds also retires mismatches */ }
  }
}

function collectMarkerLedgers(projectDirs: readonly string[], suffixes: readonly string[], base: { ledgers: Ledgers; unreadableLedger: boolean }, age?: AgeBound): { ledgers: Ledgers; unreadableMarker: boolean } {
  const seenLedgerFiles = new Set(base.ledgers.map(x => { try { return fs.realpathSync(x.file); } catch { return path.resolve(x.file); } }));
  const ledgers: Ledgers = [...base.ledgers];
  let unreadableMarker = base.unreadableLedger;
  for (const pDir of projectDirs) {
    for (const suffix of suffixes) {
      for (const mf of files(pDir, suffix)) {
        let mfSt: fs.Stats | null = null;
        try { mfSt = fs.lstatSync(mf); } catch {}
        let parsed: ReturnType<typeof parseBudgetMarker>;
        try { parsed = parseBudgetMarker(mf); } catch { if (withinAge(mfSt, age)) unreadableMarker = true; continue; }
        if (!parsed) continue;
        for (const customFile of [parsed.ledger, ...parsed.custom_ledgers]) {
          let st: fs.Stats | null = null;
          try { st = fs.lstatSync(customFile); } catch (e: any) {
            if (e?.code !== 'ENOENT' && withinAge(mfSt, age)) unreadableMarker = true;
          }
          if (!st) continue;
          if (st.isSymbolicLink() || !st.isFile()) {
            if (withinAge(st, age)) unreadableMarker = true;
            continue;
          }
          let key: string;
          try { key = fs.realpathSync(customFile); } catch { key = path.resolve(customFile); }
          if (seenLedgerFiles.has(key)) continue;
          const l = json(customFile);
          if (l?.kind !== 'gstack-ship-budget' || l?.schema_version !== 1) {
            if (withinAge(st, age)) unreadableMarker = true;
            continue;
          }
          seenLedgerFiles.add(key);
          ledgers.push({ file: customFile, l });
        }
      }
    }
  }
  return { ledgers, unreadableMarker };
}

function collectShipLedgers(stateRoot: string, checkout: string, inLab: boolean, env: NodeJS.ProcessEnv): { ledgers: Ledgers; unreadableMarker: boolean } {
  const base = shipLedgers(stateRoot);
  const markerSuffix = inLab ? '-ship-budget.lab.json' : '-ship-budget.json';
  const resolvedSlug = resolveCheckoutSlug(stateRoot, checkout, env);
  const projectDirs = resolvedSlug
    ? [path.join(stateRoot, 'projects', resolvedSlug)]
    : dirs(path.join(stateRoot, 'projects'));
  return collectMarkerLedgers(projectDirs, [markerSuffix], base);
}

export function endClosedRun(checkout: string, stateRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const inLab = isLabSession(env);
  const read = readRunRecord(checkout, undefined, env);
  if (read.kind !== 'record' || read.record.state !== 'open') return null;
  const run = read.record.run;
  const { ledgers, unreadableMarker } = collectShipLedgers(stateRoot, checkout, inLab, env);
  const closed = ledgers.find(x => isLabOriginatedRecord(x.l) === inLab && samePath(x.l.checkout, checkout) && x.l.ship_run === run && x.l.closed_at);
  if (closed) {
    const done = changeRunRecord(checkout, 'close', run, { ended_by: 'gstack-ship-budget close' }, { env });
    if (done.ok) pruneEndedRunZeroReaderRounds(stateRoot, checkout, run, inLab, env);
    return done.ok ? `RUN_ENDED: run=${run} state=finished ended_by=gstack-ship-budget close (its budget ledger ${path.basename(path.dirname(closed.file))} closed at ${closed.l.closed_at})` : null;
  }
  const startedMs = Date.parse(read.record.started_at);
  const hasOpenBoundLedger = unreadableMarker || ledgers.some(x =>
    isLabOriginatedRecord(x.l) === inLab
    && samePath(x.l.checkout, checkout)
    && !x.l.closed_at
    && !x.l.superseded_by
    && !isRetiredChildLedger({ ...x.l, file: x.file })
    && (x.l.ship_run === run || !x.l.ship_run),
  );
  const superseded = ledgers.find(x => isLabOriginatedRecord(x.l) === inLab && samePath(x.l.checkout, checkout) && x.l.ship_run === run && x.l.superseded_by);
  if (superseded && !hasOpenBoundLedger && ownerGone(read.record.owner) && !read.record.stop && !read.record.claim && !runHasActiveReadersOrBlockers(stateRoot, checkout, run, inLab, env, startedMs)) {
    const done = changeRunRecord(checkout, 'close', run, { ended_by: 'auto-close:superseded-budget' }, { env });
    if (done.ok) pruneEndedRunZeroReaderRounds(stateRoot, checkout, run, inLab, env);
    return done.ok ? `RUN_ENDED: run=${run} state=finished ended_by=auto-close:superseded-budget (its budget ledger ${path.basename(path.dirname(superseded.file))} was superseded by ${superseded.l.superseded_by})` : null;
  }
  if (ownerGone(read.record.owner) && !read.record.stop && !read.record.claim && !hasOpenBoundLedger && !runHasActiveReadersOrBlockers(stateRoot, checkout, run, inLab, env, startedMs)) {
    const done = changeRunRecord(checkout, 'close', run, { ended_by: 'auto-close:stale-zero-reader' }, { env });
    if (done.ok) pruneEndedRunZeroReaderRounds(stateRoot, checkout, run, inLab, env);
    return done.ok ? `RUN_ENDED: run=${run} state=finished ended_by=auto-close:stale-zero-reader (owner process ${read.record.owner?.pid ?? 'unknown'} exited with zero active readers or unresolved blockers)` : null;
  }
  return null;
}

/** The first run that still holds upgrades, as "<kind> run <id> (<file>)", or undefined; ended lists what no longer holds and why. */
export function liveRun(stateRoot: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): { live?: string; ended: string[] } {
  const inLab = isLabSession(env);
  let live: string | undefined;
  const ended: string[] = [];
  const liveAge: AgeBound = { within: LEDGER_HOLD_MS, now };
  const { ledgers, unreadableMarker } = collectMarkerLedgers(
    dirs(path.join(stateRoot, 'projects')),
    inLab ? ['-ship-budget.json', '-ship-budget.lab.json'] : ['-ship-budget.json'],
    shipLedgers(stateRoot, liveAge),
    liveAge,
  );
  if (unreadableMarker) live ??= '/ship run (unreadable budget marker)';
  for (const { file, l } of ledgers) {
    if (!fresh(file, LEDGER_HOLD_MS, now)) continue;
    if (!l || l.closed_at || l.superseded_by || isRetiredChildLedger({ ...l, file })) continue;
    const isLab = isLabOriginatedRecord(l);
    if (!inLab && isLab) continue;
    const id = path.basename(path.dirname(file));
    if (ownerGone(l.owner)) { ended.push(`/ship run ${id}: its owner process ${l.owner.pid} is gone`); continue; }
    if (recordEnded(l.checkout, owns(ledgers, l), isLab)) { ended.push(`/ship run ${id}: the run record in ${l.checkout} has ended`); continue; }
    live ??= `/ship run ${id} (${file})`;
  }
  for (const project of dirs(path.join(stateRoot, 'projects'))) {
    for (const file of files(path.join(project, '.review-starts'), '.json')) {
      if (!fresh(file, REVIEW_START_HOLD_MS, now)) continue;
      const s = json(file);
      const isLab = s ? isLabOriginatedRecord(s) : false;
      if (!inLab && isLab) continue;
      const id = path.basename(file, '.json');
      if (ownerGone(s?.owner)) { ended.push(`review run ${id}: its owner process ${s!.owner.pid} is gone`); continue; }
      if (s?.fix_check && recordEnded(s.repo, r => r.run === s.fix_check.run, isLab)) { ended.push(`review run ${id}: the /ship run record in ${s.repo} has ended`); continue; }
      live ??= `review run ${id} (${file})`;
    }
  }
  return live ? { live, ended } : { ended };
}
