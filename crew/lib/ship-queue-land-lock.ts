/**
 * The repository land lock (docs/ship-policy.md#land, #3599): one ref, refs/notes/gstack-land, whose commit
 * holds lock.json, shared by `gstack-ship-queue land` (owner `{ pr }`) and `train land` (owner
 * `{ train, slot, pr }`), so a standalone land and a train slot never both publish onto one main. Every write
 * is an exact lease on the sha read, so two writers racing one sha leave one winner. A push that reports failure is
 * checked against origin's ref (GitHub can apply a push and still answer HTTP 502, GST-1344), and a read whose fetch
 * fails takes origin's sha from ls-remote when this clone already holds that commit. A lock is resumed only by
 * the same owner kind, identity and journal; anything else is a takeover the caller allows (a drift repair, a
 * train's next slot, the admitted repair train) or a --break-lock under the staleness, mid-push, drift, freeze
 * and live-train rules.
 *
 * A direct land (`land --pin`) holds the lock only while it runs, so its lock is a lease (AcquireOptions.lease):
 * every write carries the run's random id, the time (phase_at) and how long it holds without another sign of life
 * (expires_at), and the run renews it while it waits (HeldLandLock.beat). Nothing else says whether a land runs: host
 * name, boot id and process numbers are equal on machines started from one snapshot. Until its lease ends a lock is
 * never taken over, by --break-lock or by another run of the same PR included; after that the first land takes it over
 * and logs that (LOCK_TAKEOVER, and took_over in the new lock), so a land that died or slept frees it by itself. A land
 * that comes back finds the lock moved at its next write, which it makes right before the merge, and stops. A lock an
 * older gstack wrote has no run id: it expires 90 minutes after its last phase, or by --break-lock.
 * A run also keeps a mark file under the state root until it releases. One that says the run ended without releasing
 * frees the lock on this machine at once. One that records a deliberate hold (land.merged_checks were running, or
 * changed the checkout) keeps the lock refused on this machine after its lease; another machine, whose checkout was
 * never touched, takes it over. A takeover writes under the exact lease on the sha
 * it judged, and a retry adopts only a lock carrying this run's own id, so a stalled takeover or a late release never
 * replaces a newer owner's lock.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveStateRoot } from '../../lib/state-root';
import { git, type QueueFailure } from './ship-queue-gate';

export const LAND_LOCK_REF = 'refs/notes/gstack-land';
export const PUSH_STALE_MS = 10 * 60_000;
/** How long a direct land's lock holds without another sign of life; land renews it at least every 75 seconds while it waits for CI. */
export const LAND_LEASE_MS = 5 * 60_000;
/** How long a direct land's lock from an older gstack, which never renewed it, holds after its last phase. */
export const OLD_LOCK_MS = 90 * 60_000;
export type LandLockPhase = 'stamping' | 'pushing' | 'waiting' | 'merging' | 'drift' | 'between' | 'freeze';
export interface LockTakeover { pr: string; holder: string; sha: string; why: string; at: string }
export interface LandLock { pr: string; holder: string; started_at: string; phase: LandLockPhase; journal: string; phase_at?: string; repair_pr?: string; drift_of?: string; train?: string; slot?: number; run?: string; /** An older gstack's land. */ proc?: { mark?: string }; expires_at?: string; took_over?: LockTakeover }
export type LockOwner = { pr: string; train?: undefined; slot?: undefined } | { pr: string; train: string; slot: number };
export type LockRead = { state: 'absent'; sha: '' } | { state: 'released'; sha: string } | { state: 'held'; sha: string; lock: LandLock } | { state: 'unreadable'; sha: string; detail: string };
type Released = { released: true; by: string; at: string };

const isSha = (s: string | undefined) => /^[0-9a-f]{40,64}$/.test(s ?? '');
/** How a lock names its owner in every message: `#<pr>`, or `train <nonce> slot <i> (#<pr>)`. */
export const lockLabel = (lock: LandLock): string => (lock.train ? `train ${lock.train} slot ${lock.slot} (#${lock.pr})` : `#${lock.pr}`);
/** The same owner kind, identity and journal: a resume of this run's journal, never just the same PR. */
export const ownsLock = (lock: LandLock, owner: LockOwner, journal: string): boolean =>
  lock.pr === owner.pr && (lock.train ?? null) === (owner.train ?? null) && (lock.slot ?? null) === (owner.slot ?? null) && lock.journal === journal;

/** This machine as a mark file records it, so a hold read through a shared state root is known to be another machine's. */
function thisMachine(): string {
  let id = '';
  try { id = fs.readFileSync('/etc/machine-id', 'utf8').trim(); } catch { /* none */ }
  return `${os.hostname()}/${id}`;
}

export const lockMarkDir = (env: NodeJS.ProcessEnv = process.env) => path.join(resolveStateRoot(env), 'ship-queue', 'land-owners');
const markFile = (dir: string, mark: string) => path.join(dir, `${mark.replace(/[^A-Za-z0-9-]/g, '')}.json`);
function readMark(dir: string, mark: string): { hold?: string; ended?: boolean; machine?: string } | null {
  try { return JSON.parse(fs.readFileSync(markFile(dir, mark), 'utf8')); } catch { return null; }
}
function writeMark(dir: string, mark: string, value: object): boolean {
  const file = markFile(dir, mark);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(value) + '\n');
    fs.renameSync(`${file}.${process.pid}.tmp`, file);
    return true;
  } catch { return false; }
}
const dropMark = (dir: string, mark: string) => { try { fs.rmSync(markFile(dir, mark), { force: true }); } catch { /* already gone */ } };

/** Whether a lock is held only while its land runs: a lease, or a direct land's from before leases. */
export const leasedLock = (lock: LandLock): boolean => !!lock.expires_at || (!lock.train && lock.journal?.startsWith('land-pin:'));
const lastSign = (lock: LandLock): string => lock.phase_at ?? lock.started_at;
export const lockExpiry = (lock: LandLock): number => Date.parse(lock.expires_at ?? '') || Date.parse(lastSign(lock)) + OLD_LOCK_MS || 0;

/** running: the lease has not ended. held: its land left it held on purpose, here. stopped: the lease ended with no newer sign of life. */
export interface OwnerVerdict { state: 'running' | 'held' | 'stopped'; why: string }
/** Held because checks changed the checkout's git directory, which a land writes only when it ends. */
const changedCheckout = (v: OwnerVerdict | null): boolean => v?.state === 'held' && /changed this checkout/.test(v.why);
export function judgeOwner(lock: LandLock, now: number, marks: string): OwnerVerdict {
  const id = lock.run ?? lock.proc?.mark;
  const mark = id ? readMark(marks, id) : null;
  const mine = mark?.machine === thisMachine() ? mark : null;
  const held: OwnerVerdict | null = mine?.hold ? { state: 'held', why: `its land left it held on purpose: ${mine.hold}` } : null;
  if (mine?.ended || (!lock.run && changedCheckout(held))) return held ?? { state: 'stopped', why: 'its land ended on this machine and could not release it' };
  const until = new Date(lockExpiry(lock)).toISOString();
  if (now < lockExpiry(lock)) return { state: 'running', why: `its last sign of life was at ${lastSign(lock)}, and the lock is its until ${until}` };
  return held ?? { state: 'stopped', why: `its last sign of life was at ${lastSign(lock)}, and none came by ${until}` };
}

/** The sha origin's lock ref holds: '' when origin has none, null when origin cannot be read. */
function originSha(root: string, remote: string): string | null {
  const listed = git(root, ['ls-remote', remote, LAND_LOCK_REF]);
  if (!listed.ok) return null;
  return listed.out.split('\n').map(l => l.split('\t')).find(([, ref]) => ref === LAND_LOCK_REF)?.[0] ?? '';
}

export function readLock(root: string, remote = 'origin'): LockRead {
  const fetched = git(root, ['fetch', '-q', remote, `+${LAND_LOCK_REF}:${LAND_LOCK_REF}`]);
  if (!fetched.ok) {
    const at = originSha(root, remote);
    if (at === '') git(root, ['update-ref', '-d', LAND_LOCK_REF]);
    else if (at && git(root, ['cat-file', '-e', `${at}^{commit}`]).ok) git(root, ['update-ref', LAND_LOCK_REF, at]);
  }
  const sha = git(root, ['rev-parse', '--verify', '--quiet', LAND_LOCK_REF]).out;
  if (!sha) return { state: 'absent', sha: '' };
  const body = git(root, ['show', `${sha}:lock.json`]);
  if (!body.ok) return { state: 'unreadable', sha, detail: 'no lock.json' };
  let value: Partial<LandLock> & { released?: boolean };
  try { value = JSON.parse(body.out); } catch { return { state: 'unreadable', sha, detail: 'lock.json is not JSON' }; }
  if (value?.released === true) return { state: 'released', sha };
  if (!/^\d+$/.test(String(value?.pr)) || typeof value.phase !== 'string' || typeof value.holder !== 'string') return { state: 'unreadable', sha, detail: 'lock.json names no PR, holder and phase' };
  return { state: 'held', sha, lock: value as LandLock };
}

/** Push the lock under the lease. On a failed push, `origin` is the sha origin's ref now holds ('' none, null unreadable); a push origin applied anyway is a success. */
export function writeLock(root: string, expected: string, value: LandLock | Released, remote = 'origin'): { ok: boolean; sha: string; origin?: string | null } {
  const blob = git(root, ['hash-object', '-w', '--stdin'], undefined, JSON.stringify(value, null, 2) + '\n').out;
  const tree = git(root, ['mktree'], undefined, `100644 blob ${blob}\tlock.json\n`).out;
  const message = 'released' in value ? `land lock released by ${value.by}` : `land lock ${value.train ? `train ${value.train} slot ${value.slot} ` : ''}#${value.pr} ${value.phase}${value.took_over ? ` (took over #${value.took_over.pr}: ${value.took_over.why})` : ''}`;
  const commit = git(root, ['commit-tree', tree, ...(expected ? ['-p', expected] : []), '-m', message]).out;
  if (![blob, tree, commit].every(isSha)) return { ok: false, sha: '', origin: expected };
  const push = git(root, ['push', '-q', `--force-with-lease=${LAND_LOCK_REF}:${expected}`, remote, `${commit}:${LAND_LOCK_REF}`]);
  const origin = push.ok ? commit : originSha(root, remote);
  if (origin !== commit) return { ok: false, sha: commit, origin };
  git(root, ['update-ref', LAND_LOCK_REF, commit]);
  return { ok: true, sha: commit };
}

export interface HeldLandLock {
  /** The lock as this run last wrote it. */
  readonly lock: LandLock;
  /** This owner's lock as it was before this run took it back (a resume), else null. */
  readonly resumed: LandLock | null;
  /** Move to a phase under the exact lease; a failure is another lander's lock (QUEUE_LAND_LOCKED) or a refused push (QUEUE_NOT_READY). */
  set(phase: LandLockPhase, extra?: Partial<LandLock>): QueueFailure | null;
  release(): boolean;
  /** A sign of life: renew the lease. A failure only when another lander holds the lock; a push that did not get through is left to the next one. With leaseMs, before work that long without another sign of life, a push that fails twice is a failure too. */
  beat(leaseMs?: number): QueueFailure | null;
  /** Another lander holds the lock now, so this run has nothing to release and must not merge. */
  readonly lost: boolean;
  /** Mark a leased lock as held on purpose (no git call): if this land stops while a reason is set, later lands here refuse the lock with that reason; null clears it. `ended`: this land is over, so the reason counts before the lease ends. False when the mark could not be written. */
  hold(reason: string | null, ended?: boolean): boolean;
}
export interface AcquireOptions {
  root: string; remote?: string; holder: string; owner: LockOwner; journal: string; now: () => Date;
  /** The first phase, given this owner's own lock when this run resumes it. */
  phase: (own: LandLock | null) => LandLockPhase;
  breakLock?: boolean; breakTrainLock?: boolean;
  /** A takeover the caller allows (a drift repair, a train's next slot, the admitted repair train): its LOCK: line, else null. */
  takeover?: (lock: LandLock) => string | null;
  /** Whether a train still lands (its record is not terminal); unknown counts as live. */
  liveTrain?: (nonce: string) => boolean;
  /** Fields every write of this run carries (land's drift_of), given this owner's own lock when resumed. */
  extra?: (own: LandLock | null) => Partial<LandLock>;
  /** The lock holds `ms` from each write and is this run's while it renews it (land --pin). run and marks are for tests. */
  lease?: { ms: number; run?: string; marks?: string };
  /** This run may replace a lock held on purpose by its own PR's earlier run (land --pin without --allow-repo-commands, the documented release). */
  releasesHold?: boolean;
}

/** Why --break-lock may not break a foreign lock, or null when it may. */
function unbreakable(lock: LandLock, o: AcquireOptions, age: number): QueueFailure | null {
  const label = lockLabel(lock);
  if (lock.phase === 'drift' || lock.drift_of) return { code: 'QUEUE_LAND_DRIFT', message: `#${lock.drift_of ?? lock.pr} holds a drift lock; --break-lock never breaks it, only its repair PR's land takes it over`, fix: `gstack-ship-queue land --pr ${lock.drift_of ?? lock.pr} --repair` };
  if (lock.phase === 'freeze') return { code: 'QUEUE_TRAIN_FROZEN', message: `${label} holds the land lock for a frozen queue; --break-lock never breaks it, only the repair train the freeze admits takes it over` };
  if (lock.train && (o.liveTrain?.(lock.train) ?? true) && !o.breakTrainLock) return { code: 'QUEUE_LAND_LOCKED', message: `${label} is a live train run's lock (phase ${lock.phase}); --break-lock refused without --break-train-lock` };
  if ((lock.phase === 'pushing' || lock.phase === 'merging') && age < PUSH_STALE_MS) return { code: 'QUEUE_LAND_LOCKED', message: `${label}'s holder is mid-${lock.phase === 'pushing' ? 'push' : 'merge'} (${Math.round(age / 1000)} s ago); --break-lock refused` };
  if (lock.phase === 'between' && age < PUSH_STALE_MS) return { code: 'QUEUE_LAND_LOCKED', message: `${label} is between slots (${Math.round(age / 1000)} s ago); --break-lock refused until it is ${PUSH_STALE_MS / 60_000} minutes old` };
  return null;
}

/** The fix a refusal of a leased lock names: wait for the lease, or how a deliberate hold is released. */
function leaseFix(lock: LandLock, state: OwnerVerdict['state'], now: number, tampered = false): string {
  if (state === 'held') return `make sure nothing that land started still runs and restore any path of the checkout's git directory it changed from a trusted copy, then release it: gstack-ship-queue land --pr ${lock.pr} --pin ${lock.journal.replace(/^land-pin:/, '')} (without --allow-repo-commands)${tampered ? '' : ', or pass --break-lock'}`;
  const until = `${new Date(lockExpiry(lock)).toISOString()} (in ${Math.max(1, Math.ceil((lockExpiry(lock) - now) / 60_000))} min)`;
  if (lock.run) return `rerun land once it finished; a land that runs renews its lock, and one that stopped loses it at ${until}, when the first land takes it over`;
  return `the lock expires at ${until}, and the first land after that takes it over; an older gstack wrote it, so to take it sooner, make sure that land has stopped, then rerun with --break-lock`;
}

/**
 * Take the land lock for `owner`: resume this owner's own lock, take over one the caller allows, or (with
 * --break-lock, which always names the holder) break a foreign one the rules permit; then write the first
 * phase under the exact lease on the sha read.
 */
export function acquireLandLock(o: AcquireOptions): { held: HeldLandLock; lines: string[] } | { failure: QueueFailure; lines: string[] } {
  const remote = o.remote ?? 'origin';
  const lines: string[] = [];
  const read = readLock(o.root, remote);
  let sha = read.sha;
  let current: LandLock | null = read.state === 'held' ? read.lock : null;
  const own = current && ownsLock(current, o.owner, o.journal) ? current : null;
  const lease = o.lease;
  const run = lease ? lease.run ?? crypto.randomUUID() : undefined;
  const marks = lease?.marks ?? lockMarkDir();
  const previousRun = current?.run ?? current?.proc?.mark;
  let tookOver: LockTakeover | undefined;
  if (read.state === 'unreadable') {
    if (!o.breakLock) return { failure: { code: 'QUEUE_LAND_LOCKED', message: `the land lock at ${read.sha.slice(0, 12)} cannot be read (${read.detail}); --break-lock replaces it` }, lines };
    lines.push(`LOCK: broke an unreadable lock at ${read.sha.slice(0, 12)} (${read.detail})`);
  } else if (current) {
    const at = o.now().getTime();
    const verdict = leasedLock(current) ? judgeOwner(current, at, marks) : null;
    const tampered = changedCheckout(verdict);
    const fix = verdict ? { fix: leaseFix(current, verdict.state, at, tampered) } : {};
    if (verdict?.state === 'running' && (current.run || !o.breakLock)) return { failure: { code: 'QUEUE_LAND_LOCKED', message: `${lockLabel(current)} holds the land lock (${current.holder}, phase ${current.phase}, since ${current.started_at}): ${verdict.why}${o.breakLock ? '; --break-lock never breaks a running land\'s lock' : ''}`, ...fix }, lines };
    if (verdict?.state === 'held' && !(o.releasesHold && current.pr === o.owner.pr) && !o.breakLock) return { failure: { code: 'QUEUE_LAND_LOCKED', message: `#${current.pr}'s earlier land left the lock held on purpose: ${verdict.why.replace(/^its land left it held on purpose: /, '')}`, ...fix }, lines };
    const allowed = own ? null : o.takeover?.(current) ?? null;
    if (own) { /* this owner's own lock: resumed below */ } else if (allowed) lines.push(allowed);
    else if (verdict?.state === 'stopped') {
      tookOver = { pr: current.pr, holder: current.holder, sha: read.sha, why: verdict.why, at: o.now().toISOString() };
      lines.push(`LOCK_TAKEOVER: ${lockLabel(current)}'s land lock (holder ${current.holder}, phase ${current.phase}, since ${current.started_at}): ${verdict.why}`);
    } else {
      const age = at - Date.parse(lastSign(current));
      if (!o.breakLock) return { failure: { code: 'QUEUE_LAND_LOCKED', message: `${lockLabel(current)} holds the land lock (${current.holder}, phase ${current.phase}, since ${current.started_at})${verdict ? `; ${verdict.why}` : ''}`, ...fix }, lines };
      lines.push(`LOCK_HOLDER: ${lockLabel(current)} holder=${current.holder} phase=${current.phase} since=${current.started_at}`);
      const refusal = unbreakable(current, o, age);
      if (refusal) return { failure: refusal, lines };
      lines.push(`LOCK: broke ${lockLabel(current)}'s lock (${current.holder}, phase ${current.phase})`);
    }
  }
  const startedAt = own?.started_at ?? o.now().toISOString();
  const always = o.extra?.(own) ?? {};
  const write = (value: LandLock | Released) => {
    const w = writeLock(o.root, sha, value, remote);
    if (w.ok || w.origin === sha) return w;
    const seen = readLock(o.root, remote);
    if (seen.state !== 'held' || seen.sha === sha || !ownsLock(seen.lock, o.owner, o.journal) || seen.lock.holder !== o.holder || seen.lock.run !== run) return w;
    sha = seen.sha;
    return writeLock(o.root, sha, value, remote);
  };
  let lost: QueueFailure | null = null;
  let unsure = false;
  const set = (phase: LandLockPhase, extra: Partial<LandLock> = {}, leaseMs = lease?.ms): QueueFailure | null => {
    if (lost) return lost;
    const at = o.now();
    const next: LandLock = {
      pr: o.owner.pr, ...(o.owner.train ? { train: o.owner.train, slot: o.owner.slot } : {}), holder: o.holder, started_at: startedAt, phase, journal: o.journal, phase_at: at.toISOString(),
      ...(run ? { run, expires_at: new Date(at.getTime() + leaseMs!).toISOString() } : {}), ...always, ...extra,
    };
    const w = write(next);
    if (!w.ok) {
      unsure = w.origin === null;
      if (unsure) return { code: 'QUEUE_NOT_READY', message: `the land lock push to ${remote} failed and ${remote}'s lock could not be read, so this run cannot tell whether the push landed`, fix: 'rerun the same command once origin answers; it resumes this run\'s own lock' };
      if (w.origin === sha) return { code: 'QUEUE_NOT_READY', message: `the land lock push to ${remote} failed and the lock there is unchanged; nothing was pushed` };
      return lost = { code: 'QUEUE_LAND_LOCKED', message: 'the land lock moved under this run (another lander took it)' };
    }
    sha = w.sha; current = next;
    return null;
  };
  const markOf = (hold: string | null, ended = false) => ({ pr: o.owner.pr, journal: o.journal, machine: thisMachine(), at: o.now().toISOString(), ...(hold ? { hold } : {}), ...(ended ? { ended } : {}) });
  if (run) writeMark(marks, run, markOf(null));
  const failed = set(o.phase(own), tookOver ? { took_over: tookOver } : {});
  if (failed) {
    if (run) unsure || sha !== read.sha ? writeMark(marks, run, markOf(null, true)) : dropMark(marks, run);
    return { failure: failed, lines };
  }
  if (previousRun) dropMark(marks, previousRun);
  const held: HeldLandLock = {
    get lock() { return current!; },
    get lost() { return !!lost; },
    resumed: own,
    set,
    beat: leaseMs => {
      let failure = set(current!.phase, {}, leaseMs);
      if (failure && !lost && leaseMs) failure = set(current!.phase, {}, leaseMs);
      return lost || leaseMs ? failure : null;
    },
    release: () => {
      const ok = !lost && write({ released: true, by: o.holder, at: o.now().toISOString() }).ok;
      if (run) ok || lost ? dropMark(marks, run) : writeMark(marks, run, markOf(null, true));
      return ok;
    },
    hold: (reason, ended) => !run || writeMark(marks, run, markOf(reason, ended)),
  };
  return { held, lines };
}
