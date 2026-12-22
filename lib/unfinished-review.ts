/** A review of this commit that was started and never finished: nobody has read what it would have said, so nothing ships over it. */
export interface ReviewEvent { voices: boolean; at: string; head?: string; tree?: string; label: string; token?: string }

const VOICE_SKILLS = new Set(['adversarial-review', 'codex-review', 'outside-voice', 'edge-case-audit']);
export const isVoiceSkill = (skill: unknown): boolean => VOICE_SKILLS.has(String(skill));

type Row = { skill?: unknown; status?: unknown; completed?: unknown; timestamp?: unknown; commit_full?: unknown; tree?: unknown };

/** What the log rows say. `unavailable` and `skipped` rows record that a review did not run, so they are neither. */
export function reviewEventsOf(rows: readonly Row[]): { unfinished: ReviewEvent[]; finished: ReviewEvent[] } {
  const unfinished: ReviewEvent[] = [], finished: ReviewEvent[] = [];
  for (const r of rows) {
    if (r.skill !== 'review' && !isVoiceSkill(r.skill)) continue;
    const event = { voices: isVoiceSkill(r.skill), at: String(r.timestamp ?? ''), head: String(r.commit_full ?? '').toLowerCase(), tree: String(r.tree ?? '').toLowerCase(), label: String(r.skill) };
    if (r.completed === true) finished.push(event);
    else if (r.status === 'stopped') unfinished.push(event);
  }
  return { unfinished, finished };
}

/** The newest unfinished review of `head` or its exact files that no later finished review of the same kind made good. */
export function unfinishedReviewAt(events: { unfinished: readonly ReviewEvent[]; finished: readonly ReviewEvent[] }, rev: { head: string; tree: string }): ReviewEvent | undefined {
  const here = (e: ReviewEvent) => e.head === rev.head || (!!rev.tree && e.tree === rev.tree);
  const finished = events.finished.filter(here);
  return events.unfinished.filter(here).filter(u => !finished.some(f => f.voices === u.voices && Date.parse(f.at) >= Date.parse(u.at))).at(-1);
}

export const unfinishedReviewReason = (e: ReviewEvent, head: string): string =>
  `REVIEW_UNFINISHED: a review of ${head.slice(0, 12)} (${e.label}) was started at ${e.at || 'an unknown time'} and never finished, so nobody has read its answer; finish it, or run ${e.voices ? 'the second-model review' : 'the review'} again on this commit${!e.token ? '' : e.label === 'codex-review' ? `, or log that it could not run with gstack-review-log --finish ${e.token} and status "unavailable"` : `, or drop the start with gstack-review-log --abort-start ${e.token}`}`;

const BEFORE_ANY_READER = new Set(['program', 'rendered', 'cancelled', 'blocked']);
/** Whether a prepared pass ever went to a reader. One nobody was sent has no answer to wait for; an unreadable one counts as sent. */
export function reachedReaders(manifest: { readers?: ReadonlyArray<{ state?: string; path?: string; output?: string; quarantined?: unknown }> } | null, events: ReadonlyArray<{ event?: unknown }>): boolean {
  return !manifest?.readers || manifest.readers.some(r => !!r.path || !!r.output || !!r.quarantined || !['planned', 'rendered'].includes(r.state ?? 'planned')) || events.some(e => !BEFORE_ANY_READER.has(String(e.event)));
}
