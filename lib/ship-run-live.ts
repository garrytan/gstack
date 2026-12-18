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
import { isLabOriginatedRecord, isLabSession } from './lab-provenance';
import { mutateLedger } from './ship-budget';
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
const fresh = (file: string, within: number, now: number) => { try { return now - fs.statSync(file).mtimeMs < within; } catch { return false; } };
const json = (file: string): Record<string, any> | null => { try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const dirs = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(dir, d.name)).sort(); } catch { return []; } };
const files = (dir: string, ext: string) => { try { return fs.readdirSync(dir).filter(n => n.endsWith(ext)).map(n => path.join(dir, n)).sort(); } catch { return []; } };

type Ledgers = Array<{ file: string; l: Record<string, any> }>;
const shipLedgers = (stateRoot: string): Ledgers => dirs(path.join(stateRoot, 'ship-runs')).map(d => ({ file: path.join(d, 'budget.json'), l: json(path.join(d, 'budget.json')) }))
  .filter((x): x is Ledgers[number] => x.l?.kind === 'gstack-ship-budget');
const created = (l: Record<string, any>) => Date.parse(String(l.created_at));
/** Whether a run record is this ledger's: the ledger is the one newest same-channel ledger for its checkout created at or before the record opened. */
const owns = (ledgers: Ledgers, l: Record<string, any>) => (r: RunRecord) => {
  const isLab = isLabOriginatedRecord(l);
  const before = ledgers.filter(x => isLabOriginatedRecord(x.l) === isLab && x.l.checkout === l.checkout && created(x.l) <= Date.parse(r.started_at)).map(x => created(x.l));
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
  const candidates = shipLedgers(resolveStateRoot(env)).filter(({ l }) => isLabOriginatedRecord(l) === inLab && l.checkout === checkout && l.role !== 'child' && !l.closed_at && !l.superseded_by && !l.ship_run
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
function manifestHasActiveDispatch(outDir: string, ledgerPath?: string): boolean {
  const mf = json(path.join(outDir, 'pass-manifest.json'));
  if (!mf || !Array.isArray(mf.readers)) return true;
  if (mf.log_starts && typeof mf.log_starts === 'object' && Object.keys(mf.log_starts).length > 0) return true;
  if (mf.sweeps && typeof mf.sweeps === 'object' && Object.values(mf.sweeps).some((s: any) => Boolean(s && (s.start || s.end || (Array.isArray(s.history) && s.history.length > 0))))) return true;
  const effLedger = typeof ledgerPath === 'string' && ledgerPath ? ledgerPath : (typeof mf.ledger === 'string' ? mf.ledger : '');
  if (effLedger && fs.existsSync(effLedger)) {
    try {
      const lines = fs.readFileSync(effLedger, 'utf8').split('\n').filter(l => l.trim());
      for (const line of lines) {
        const ev = JSON.parse(line);
        if (['sent', 'output', 'judge', 'stage-resumed', 'quarantined', 'blocked'].includes(String(ev?.event ?? ''))) return true;
      }
    } catch {
      return true;
    }
  }
  return mf.readers.some((x: any) => Boolean(x?.path || x?.output || x?.quarantined || (x?.state && x.state !== 'planned' && x.state !== 'rendered')));
}

function runHasActiveReadersOrBlockers(stateRoot: string, run: string, inLab: boolean, recordStartedMs?: number): boolean {
  const sameRunId = (a: unknown, b: string) => typeof a === 'string' && a.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) === b.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1);
  for (const project of dirs(path.join(stateRoot, 'projects'))) {
    for (const file of files(path.join(project, 'review-rounds'), '.json')) {
      const ledger = json(file);
      if (!ledger) return true;
      const stops: any[] = Array.isArray(ledger.stops) ? ledger.stops : [];
      if (stops.some(s => isLabOriginatedRecord(s) === inLab && sameRunId(s?.run, run))) {
        return true;
      }
      const rounds: any[] = Array.isArray(ledger.rounds) ? ledger.rounds : [];
      for (const r of rounds) {
        if (!r || isLabOriginatedRecord(r) !== inLab || !sameRunId(r.run, run)) continue;
        if (r.unlocated_blocking === true || (Array.isArray(r.blocking_open) && r.blocking_open.some((b: unknown) => typeof b === 'string' && b && b !== '?::'))) {
          return true;
        }
        if (Array.isArray(r.superseded_attempts) && r.superseded_attempts.length > 0) return true;
        if (r.status === 'in_progress' && !r.completed_at) {
          if (typeof r.out !== 'string' || !r.out) return true;
          if (manifestHasActiveDispatch(r.out, r.ledger)) return true;
        }
      }
      const voiceSlots: any[] = Array.isArray(ledger.voice_slots) ? ledger.voice_slots : [];
      for (const v of voiceSlots) {
        if (!v || isLabOriginatedRecord(v) !== inLab) continue;
        if (typeof v.out !== 'string' || !v.out) return true;
        const vMf = json(path.join(v.out, 'pass-manifest.json'));
        const vStartedMs = Date.parse(String(v.started_at ?? ''));
        const belongsToRun = sameRunId(path.dirname(v.out), run)
          || sameRunId(v.out, run)
          || sameRunId(vMf?.run, run)
          || (recordStartedMs !== undefined && Number.isFinite(recordStartedMs) && (!Number.isFinite(vStartedMs) || vStartedMs >= recordStartedMs));
        if (!belongsToRun) continue;
        if (!vMf || manifestHasActiveDispatch(v.out)) return true;
      }
    }
    for (const startFile of files(path.join(project, '.review-starts'), '.json')) {
      const st = json(startFile);
      if (!st || isLabOriginatedRecord(st) !== inLab) continue;
      if (sameRunId(st.run, run) || sameRunId(st.claim?.run, run)) return true;
    }
  }
  return false;
}

export function endClosedRun(checkout: string, stateRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const inLab = isLabSession(env);
  const read = readRunRecord(checkout, undefined, env);
  if (read.kind !== 'record' || read.record.state !== 'open') return null;
  const run = read.record.run;
  const ledgers = shipLedgers(stateRoot);
  const closed = ledgers.find(x => isLabOriginatedRecord(x.l) === inLab && x.l.checkout === checkout && x.l.ship_run === run && x.l.closed_at);
  if (closed) {
    const done = changeRunRecord(checkout, 'close', run, { ended_by: 'gstack-ship-budget close' }, { env });
    return done.ok ? `RUN_ENDED: run=${run} state=finished ended_by=gstack-ship-budget close (its budget ledger ${path.basename(path.dirname(closed.file))} closed at ${closed.l.closed_at})` : null;
  }
  const startedMs = Date.parse(read.record.started_at);
  const superseded = ledgers.find(x => isLabOriginatedRecord(x.l) === inLab && x.l.checkout === checkout && x.l.ship_run === run && x.l.superseded_by);
  if (superseded && ownerGone(read.record.owner) && !read.record.stop && !read.record.claim && !runHasActiveReadersOrBlockers(stateRoot, run, inLab, startedMs)) {
    const done = changeRunRecord(checkout, 'close', run, { ended_by: 'auto-close:superseded-budget' }, { env });
    return done.ok ? `RUN_ENDED: run=${run} state=finished ended_by=auto-close:superseded-budget (its budget ledger ${path.basename(path.dirname(superseded.file))} was superseded by ${superseded.l.superseded_by})` : null;
  }
  const hasOpenBoundLedger = ledgers.some(x =>
    isLabOriginatedRecord(x.l) === inLab
    && x.l.checkout === checkout
    && !x.l.closed_at
    && !x.l.superseded_by
    && (x.l.ship_run === run || (!x.l.ship_run && (!Number.isFinite(startedMs) || !Number.isFinite(created(x.l)) || created(x.l) <= startedMs))),
  );
  if (ownerGone(read.record.owner) && !read.record.stop && !read.record.claim && !hasOpenBoundLedger && !runHasActiveReadersOrBlockers(stateRoot, run, inLab, startedMs)) {
    const done = changeRunRecord(checkout, 'close', run, { ended_by: 'auto-close:stale-zero-reader' }, { env });
    return done.ok ? `RUN_ENDED: run=${run} state=finished ended_by=auto-close:stale-zero-reader (owner process ${read.record.owner?.pid ?? 'unknown'} exited with zero active readers or unresolved blockers)` : null;
  }
  return null;
}

/** The first run that still holds upgrades, as "<kind> run <id> (<file>)", or undefined; ended lists what no longer holds and why. */
export function liveRun(stateRoot: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): { live?: string; ended: string[] } {
  const inLab = isLabSession(env);
  let live: string | undefined;
  const ended: string[] = [];
  const ledgers = shipLedgers(stateRoot);
  for (const { file, l } of ledgers) {
    if (!fresh(file, LEDGER_HOLD_MS, now)) continue;
    if (!l || l.closed_at || l.superseded_by) continue;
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
