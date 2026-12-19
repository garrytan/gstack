/** Single canonical owner for cached git ancestry checks and stop-clearing policy. */
import { spawnSync } from './spawn-sync';
import { isAuthoritativeForChannel } from './lab-provenance';
import { isAttemptScopedStopReason, isHardPermanentStopLock, isMachineLocalRefusalReason, isPermanentStopLock, isPreservedMachineLocalStopReason, isTransientOrReversibleStop, isUnconditionalPermanentStop, type PermanentStopLike } from './review-stop-policy';

type Env = NodeJS.ProcessEnv;
const SHA40_RE = /^[0-9a-f]{40,64}$/i;
const ANCESTOR_CACHE_MAX = 4096;
const ancestorCache = new Map<string, boolean>();
const normSha = (v: unknown): string => (typeof v === 'string' && SHA40_RE.test(v.trim()) ? v.trim().toLowerCase() : '');

export type StopClearingStopLike = PermanentStopLike & { at?: string; head?: string; tree?: string; unresolved_blockers?: readonly string[]; tool_channel?: 'stable' | 'lab' };
export type StopClearingRecordLike = { source?: string; voices_only?: true; read_only?: true; status?: string; head?: string; tree?: string; started_at?: string; completed_at?: string; blocking_open?: readonly string[]; unlocated_blocking?: true; tool_channel?: 'stable' | 'lab' };

export function isAncestorCached(cwd: string, ancestor: string, descendant: string, env?: Env): boolean {
  const a = ancestor.trim(), d = descendant.trim();
  if (!a || !d) return false;
  const aSha = normSha(a), dSha = normSha(d);
  if (aSha && dSha && aSha === dSha) return true;
  const key = aSha && dSha ? `${cwd}\0${aSha}\0${dSha}` : '';
  if (key && ancestorCache.has(key)) return ancestorCache.get(key)!;
  const ok = spawnSync('git', ['merge-base', '--is-ancestor', aSha || a, dSha || d], { cwd, encoding: 'utf8', timeout: 15_000, ...(env ? { env: { ...env, GIT_TERMINAL_PROMPT: '0' } } : {}) }).status === 0;
  if (key) { if (ancestorCache.size >= ANCESTOR_CACHE_MAX) ancestorCache.clear(); ancestorCache.set(key, ok); }
  return ok;
}

export const isStrictAncestorCached = (cwd: string, ancestor: string, descendant: string, env?: Env): boolean => {
  const aSha = normSha(ancestor), dSha = normSha(descendant);
  return Boolean(aSha && dSha && aSha !== dSha && isAncestorCached(cwd, aSha, dSha, env));
};

export const isVerifiedCleanRecord = (r: StopClearingRecordLike): boolean =>
  r.status === 'clean' && (r.blocking_open?.length ?? 0) === 0 && !r.unlocated_blocking;

export function doesRecordClearStop(
  stop: StopClearingStopLike, record: StopClearingRecordLike, isStrictAncestorFn: (ancestor: string, descendant: string) => boolean,
): boolean {
  if (isUnconditionalPermanentStop(stop) || !isVerifiedCleanRecord(record) || record.voices_only) return false;
  const stopMs = Date.parse(stop.at ?? ''), recMs = Date.parse(record.completed_at ?? record.started_at ?? '');
  if (!Number.isFinite(stopMs) || !Number.isFinite(recMs) || recMs <= stopMs) return false;
  const sHead = normSha(stop.head), sTree = normSha(stop.tree), rHead = normSha(record.head), rTree = normSha(record.tree);
  return Boolean(sHead && sTree && rHead && rTree && rHead !== sHead && rTree !== sTree && isStrictAncestorFn(sHead, rHead));
}

export const isStopClearedByRecords = (
  stop: StopClearingStopLike, records: readonly StopClearingRecordLike[], isStrictAncestorFn: (ancestor: string, descendant: string) => boolean,
): boolean => records.some(r => doesRecordClearStop(stop, r, isStrictAncestorFn));

export function isSupersededCapRefusalStop(
  stop: StopClearingStopLike, rev: { head: string; tree: string }, state: { rounds: number; cap: number; records: readonly StopClearingRecordLike[] },
  env: Env = process.env, isStrictAncestorFn?: (ancestor: string, descendant: string) => boolean,
): boolean {
  if (stop.source !== 'cap-refusal') return false;
  const authRecs = state.records.filter(r => isAuthoritativeForChannel(r, env));
  if (isStrictAncestorFn && isStopClearedByRecords(stop, authRecs, isStrictAncestorFn)) return true;
  if (isPermanentStopLock(stop) || isPreservedMachineLocalStopReason(stop.reason)) return false;
  const isRevOrAtt = isTransientOrReversibleStop(stop) || isAttemptScopedStopReason(stop.reason);
  if (!isRevOrAtt && (stop.unresolved_blockers ?? []).some(b => b && b !== '?::')) return false;
  if (stop.head !== rev.head || stop.tree !== rev.tree) return false;
  if (state.rounds < state.cap && !isMachineLocalRefusalReason(stop.reason)) return true;
  const stopMs = Date.parse(stop.at ?? '');
  return Number.isFinite(stopMs) && authRecs.some(r => {
    if (r.source !== 'dispatch' || r.voices_only || r.head !== rev.head || r.tree !== rev.tree) return false;
    const mustDone = Boolean(r.read_only) || isRevOrAtt;
    if (mustDone && (!r.completed_at || (r.status !== 'clean' && r.status !== 'issues_found'))) return false;
    const t = Date.parse(mustDone ? (r.completed_at ?? r.started_at ?? '') : (r.started_at ?? ''));
    return Number.isFinite(t) && t > stopMs;
  });
}

export function findBlockingStopAt<T extends StopClearingStopLike>(
  stops: readonly T[], records: readonly StopClearingRecordLike[], rev: { head: string; tree: string },
  isStrictAncestorFn: (ancestor: string, descendant: string) => boolean,
  opts: { env?: Env; isSuperseded?: (s: T) => boolean; includeSameRevCap?: boolean } = {},
): T | null {
  const env = opts.env ?? process.env, authRecs = records.filter(r => isAuthoritativeForChannel(r, env));
  const active = stops.filter(s => isAuthoritativeForChannel(s, env) && !isStopClearedByRecords(s, authRecs, isStrictAncestorFn) && !opts.isSuperseded?.(s));
  const perm = active.filter(s => isHardPermanentStopLock(s)).at(-1);
  if (perm) return perm;
  const sameRev = active.filter(s => s.head === rev.head || (Boolean(rev.tree) && s.tree === rev.tree));
  return sameRev.filter(s => isPreservedMachineLocalStopReason(s.reason)).at(-1) ?? (opts.includeSameRevCap ? sameRev.at(-1) ?? null : null);
}
