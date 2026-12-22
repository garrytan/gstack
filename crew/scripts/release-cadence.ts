/**
 * release-cadence: when stable moves, and the daily check's decision (crew/docs/release-cut.md#the-daily-check).
 * Garry, 2026-11-06 (R74): "make sure anything important makes it to stable as frequently as once a day
 * and as infrequently as once a week".
 *
 * One stable release a day (gapEndsAt): a scheduled run waits MIN_GAP_HOURS (23) and for the next UTC day, anything
 * started by hand HAND_GAP_HOURS (24); only a security cut the owner approved for that release goes sooner
 * (release-cut.ts). The triggers sit on top.
 *
 * .github/workflows/weekly-release.yml runs crew/scripts/release-cut.ts --daily every day at 14:00 UTC. A
 * day's run cuts when one trigger holds, each over its own floor since stable last moved:
 *   important  a changelog.d fragment with `important: security|regression|data-loss|blocker` was added
 *              in stable..candidate (the newest green, gated commit): the one-a-day gap;
 *   forced     main has gated changes stable lacks and stable is FORCED_AFTER_HOURS (168, 7 days) old;
 *   regular    Monday or Thursday (UTC): FLOOR_HOURS (72), the twice-weekly cut.
 * A scheduled run gets SCHEDULED_GRACE_HOURS of slack on the 72-hour and 7-day floors, never on the gap: Monday to
 * Thursday is exactly 72 hours, so without it a Monday cut that finishes minutes late loses Thursday's. With no trigger it does
 * nothing and says why. A trigger whose candidate carries a VERSION that is already released (no
 * release PR landed since the last cut) is NO_RELEASE_PR: the cut tags the VERSION it finds, so the
 * Captain stamps one (gstack-release-stamp open) and the next run cuts. A week-old stable whose main
 * moved with nothing newer green and gated is STABLE_STALE. Both are blocked: the run goes red. Fragments are read from the
 * commits that added them, so the release stamp deleting the files does not hide them.
 */
import { parseFragment, type Importance } from '../../lib/changelog-fragments';
import type { Git } from './release-cut';

export const FLOOR_HOURS = 72;
export const SCHEDULED_GRACE_HOURS = 3;
/** The one-a-day gap between two stable releases, also the important floor: for a scheduled run, which waits for the next UTC day too, and for anything started by hand. */
export const MIN_GAP_HOURS = 23;
export const HAND_GAP_HOURS = 24;
export const FORCED_AFTER_HOURS = 7 * 24;
/** Monday and Thursday, as Date.getUTCDay() numbers them. */
export const REGULAR_DAYS = [1, 4];
export const FRAGMENTS_DIR = 'changelog.d';
const HOUR = 3_600_000;
/** The hours a run waits on the 72-hour or 7-day floor. */
export const waitHours = (floor: number, scheduled: boolean) => (scheduled ? floor - SCHEDULED_GRACE_HOURS : floor);
/** When the gap after a release at that time ends. A plain 23 hours would allow 00:10 and 23:10 on one day. */
export const gapEndsAt = (releasedAt: number, scheduled: boolean) => (scheduled
  ? Math.max(releasedAt + MIN_GAP_HOURS * HOUR, (Math.floor(releasedAt / (24 * HOUR)) + 1) * 24 * HOUR)
  : releasedAt + HAND_GAP_HOURS * HOUR);
export const gapRule = (scheduled: boolean) => (scheduled
  ? 'a scheduled run waits ' + MIN_GAP_HOURS + ' h after a stable release and for the next UTC day'
  : 'a run started by hand waits ' + HAND_GAP_HOURS + ' h after a stable release');
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface ImportantChange { kind: Importance; path: string; commit: string; pr: string | null }
export type Trigger = 'important' | 'forced' | 'regular';
export interface DailyDecision { action: 'cut' | 'wait' | 'noop' | 'blocked'; trigger: Trigger | null; lines: string[] }
export interface DailyInput {
  now: number;
  /** GITHUB_EVENT_NAME=schedule: the 72-hour and 7-day floors allow SCHEDULED_GRACE_HOURS of cron jitter. */
  scheduled: boolean;
  /** The release candidate (the newest green, gated commit on main), for the log. */
  candidate: string;
  /** When stable last moved (epoch ms); null when there is no stable yet. */
  stableMovedAt: number | null;
  /** A release or a started cut newer than the one stable points at (stable was rolled back, or a cut stopped half-way): the gap counts from it. */
  newer?: { at: number; what: string } | null;
  /** The candidate's tag when it is a cut that stopped before moving stable: its regular cut was due already, so it does not wait for another Monday or Thursday. */
  finishing?: string | null;
  /** The candidate is newer than stable. */
  gatedChanges: boolean;
  /** origin/main is ahead of stable, gated or not. */
  mainAhead: boolean;
  /** Important fragments added in stable..candidate. */
  important: ImportantChange[];
  /** Important fragments added in candidate..main: landed, not yet in a green gated commit. */
  ungated: ImportantChange[];
  /** The candidate's VERSION is not yet released on an older commit: a release PR landed since the last cut. */
  releasePr: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const describe = (changes: ImportantChange[]) => changes.map(c => c.kind + ' in ' + (c.pr ? '#' + c.pr : c.commit.slice(0, 12)) + ' (' + c.path + ')').join(', ');

/** The day's verdict. Lines go to the log and the step summary; the first says what happened and why. */
export function decideDaily(i: DailyInput): DailyDecision {
  const floorOf = (hours: number) => waitHours(hours, i.scheduled);
  const movedAt = i.stableMovedAt === null ? null : Math.min(i.stableMovedAt, i.now);
  const age = movedAt === null ? Infinity : (i.now - movedAt) / HOUR;
  const since = movedAt === null ? 'no stable yet' : 'stable moved ' + age.toFixed(1) + ' h ago';
  const ungated = i.ungated.length ? ['IMPORTANT_UNGATED: ' + describe(i.ungated) + ' landed after the candidate; no green, gated commit holds it yet (the release gate runs every 8 h), so a later daily run picks it up'] : [];
  if (!i.gatedChanges && i.mainAhead && age >= floorOf(FORCED_AFTER_HOURS)) {
    return { action: 'blocked', trigger: 'forced', lines: ['STABLE_STALE: stable is 7 days old (' + since + ') and main has moved, but no newer commit is green and gated; see why the release gate or the checks hold main', ...ungated] };
  }
  if (!i.gatedChanges) return { action: 'noop', trigger: null, lines: ['DAILY: no-op: nothing gated since stable (' + since + ')', ...ungated] };
  const day = new Date(i.now).getUTCDay();
  const newerAt = i.newer ? Math.min(i.newer.at, i.now) : -Infinity;
  const pastGap = (at: number) => i.now >= gapEndsAt(at, i.scheduled);
  const nextAllowed = (at: number) => 'NEXT_ALLOWED: ' + iso(gapEndsAt(at, i.scheduled)) + ' (the first ' + (i.scheduled ? 'scheduled' : 'hand-run') + ' daily check after it cuts)';
  const trigger: Trigger | null = i.important.length && pastGap(movedAt ?? -Infinity) ? 'important'
    : age >= floorOf(FORCED_AFTER_HOURS) ? 'forced'
    : (REGULAR_DAYS.includes(day) || i.finishing) && age >= floorOf(FLOOR_HOURS) ? 'regular'
    : null;
  const why = {
    important: 'important: ' + describe(i.important) + '; ' + since + '; ' + gapRule(i.scheduled),
    forced: 'forced: ' + since + ', past the 7-day limit, and main has gated changes',
    regular: 'regular: ' + (i.finishing ? 'finishing the cut that pushed the tag ' + i.finishing : DAY_NAMES[day]) + ', ' + since + ', the regular floor is ' + floorOf(FLOOR_HOURS) + ' h',
  };
  if (trigger && !pastGap(newerAt)) {
    return { action: 'wait', trigger: null, lines: ['DAILY: wait: ' + why[trigger] + '; but ' + i.newer!.what + ' ' + ((i.now - newerAt) / HOUR).toFixed(1) + ' h ago; ' + gapRule(i.scheduled), nextAllowed(newerAt), ...ungated] };
  }
  if (trigger && !i.releasePr) {
    const what = trigger === 'important' ? 'important change waiting, no release PR' : trigger === 'forced' ? 'stable is 7 days old, no release PR' : 'regular cut due, no release PR';
    return { action: 'blocked', trigger, lines: ['NO_RELEASE_PR: ' + what + ': the VERSION at candidate ' + i.candidate.slice(0, 12) + ' is already released (' + why[trigger] + '); the Captain runs gstack-release-stamp open and lands the release PR, and the next daily run cuts', ...ungated] };
  }
  if (trigger) return { action: 'cut', trigger, lines: ['DAILY: cut (' + why[trigger] + ')', ...ungated] };
  if (i.important.length && movedAt !== null) {
    return { action: 'wait', trigger: null, lines: ['DAILY: wait: important: ' + describe(i.important) + '; ' + since + '; ' + gapRule(i.scheduled), nextAllowed(Math.max(movedAt, newerAt)), ...ungated] };
  }
  const forcedAt = movedAt === null ? '' : ' (' + iso(movedAt + floorOf(FORCED_AFTER_HOURS) * HOUR) + ')';
  return { action: 'noop', trigger: null, lines: ['DAILY: no-op: nothing important since stable; ' + since + '; the regular cut runs Monday and Thursday past ' + floorOf(FLOOR_HOURS) + ' h, the forced cut past ' + floorOf(FORCED_AFTER_HOURS) + ' h' + forcedAt, ...ungated] };
}

/**
 * Important fragments added in (from, to]: each commit that added a file directly under dir, read at
 * that commit, so a fragment the release stamp has since folded and deleted still counts. A
 * fragment that does not parse is not important. With no from (no stable yet) the newest 200
 * commits up to to are read.
 */
export function importantChanges(git: Git, from: string | null, to: string, dir = FRAGMENTS_DIR): ImportantChange[] {
  if (from === to) return [];
  const prefix = dir.replace(/\/+$/, '') + '/';
  const log = git(['log', '--diff-filter=A', '--no-renames', '--format=%x1e%H%x1f%s', '--name-only', ...(from ? [from + '..' + to] : ['--max-count=200', to]), '--', prefix]);
  if (!log.ok) return [];
  const out: ImportantChange[] = [];
  for (const record of log.out.split('\x1e').filter(r => r.trim())) {
    const [head, ...files] = record.split('\n');
    const [commit, subject] = head!.split('\x1f');
    for (const file of files.map(f => f.trim()).filter(f => f.startsWith(prefix) && f.endsWith('.md') && !f.slice(prefix.length).includes('/') && f !== prefix + 'README.md')) {
      const blob = git(['show', commit + ':' + file]);
      const parsed = blob.ok ? parseFragment(file, blob.out) : null;
      if (!parsed || 'code' in parsed || !parsed.important) continue;
      out.push({ kind: parsed.important, path: file, commit: commit!, pr: /\(#(\d+)\)\s*$/.exec(subject ?? '')?.[1] ?? null });
    }
  }
  return out;
}
