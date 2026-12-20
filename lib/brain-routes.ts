/**
 * The gstack memory route table and the round-trip classifier (#5671).
 *
 * A memory survives to the next session only when three things agree: who
 * writes it, the gbrain source it is meant to live in, and what the next
 * session's reader can see from its working directory. BRAIN_ROUTES states
 * that contract once, per memory kind. classifyRoundTrip turns one observed
 * round trip (where the page actually is, and whether the reader sees it)
 * into one class with the exact repair to show the user.
 *
 * Pure: no gbrain calls, no filesystem, no network. lib/brain-roundtrip.ts
 * gathers the observation from a real gbrain.
 */

/** The gbrain source a memory must live in. Only the gstack memory source today. */
export type BrainHome = 'artifacts';

/** How a reader scopes its gbrain read: `pinned` follows the repo's `.gbrain-source`. */
export type ReaderScope = 'pinned';

export interface BrainReader {
  name: string;
  /** Repo-relative file that renders or runs the reader. */
  path: string;
  scope: ReaderScope;
}

export interface BrainRoute {
  kind: 'plan-put' | 'plan-file' | 'learning' | 'decision' | 'retro' | 'checkpoint';
  /** Repo-relative template block or bin that writes this memory. */
  writer: string;
  home: BrainHome;
  reader: BrainReader;
}

const CONTEXT_LOAD: BrainReader = { name: 'Brain Context Load', path: 'scripts/resolvers/gbrain.ts', scope: 'pinned' };
const SEARCH_GUIDANCE: BrainReader = { name: 'CLAUDE.md search guidance', path: 'sync-gbrain/SKILL.md.tmpl', scope: 'pinned' };
const DECISION_SEARCH: BrainReader = { name: 'gstack-decision-search --semantic', path: 'bin/gstack-decision-search', scope: 'pinned' };

export const BRAIN_ROUTES: readonly BrainRoute[] = [
  { kind: 'plan-put', writer: 'scripts/resolvers/gbrain.ts', home: 'artifacts', reader: CONTEXT_LOAD },
  { kind: 'plan-file', writer: 'plan-ceo-review/sections/review-sections.md.tmpl', home: 'artifacts', reader: CONTEXT_LOAD },
  { kind: 'learning', writer: 'bin/gstack-learnings-log', home: 'artifacts', reader: SEARCH_GUIDANCE },
  { kind: 'decision', writer: 'bin/gstack-decision-log', home: 'artifacts', reader: DECISION_SEARCH },
  { kind: 'retro', writer: 'retro/SKILL.md.tmpl', home: 'artifacts', reader: CONTEXT_LOAD },
  { kind: 'checkpoint', writer: 'context-save/SKILL.md.tmpl', home: 'artifacts', reader: SEARCH_GUIDANCE },
];

export const ROUND_TRIP_CLASSES = [
  'found',
  'wrong_source',
  'scope_too_narrow',
  'not_stored',
  'no_memory_source',
  'gbrain_unavailable',
] as const;

export type RoundTripClass = (typeof ROUND_TRIP_CLASSES)[number];

export interface RoundTripObservation {
  slug: string;
  /** The registered gstack memory source id, or null when none is registered. */
  memorySource: string | null;
  /** Sources holding the page; null when gbrain gave no readable answer. */
  foundIn: readonly string[] | null;
  /** Whether `gbrain get <slug>` from the reader's directory returned the page. */
  readerSees: boolean;
  /** Why gbrain gave no readable answer, shown in the repair line. */
  unavailableReason?: string;
}

export interface RoundTripVerdict {
  class: RoundTripClass;
  slug: string;
  memorySource: string | null;
  foundIn: string[];
  repair: string;
}

const SLUG_RE = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

/** Returns the slug when gbrain can take it as one argument; throws otherwise. */
export function validateSlug(slug: string): string {
  if (slug.trim() === '') throw new Error('slug is required');
  if (!SLUG_RE.test(slug)) {
    throw new Error(`invalid slug "${slug}": use letters, digits, ".", "_", "-" and "/", and do not start with "-"`);
  }
  return slug;
}

export function classifyRoundTrip(obs: RoundTripObservation): RoundTripVerdict {
  const slug = validateSlug(obs.slug);
  const foundIn = obs.foundIn ? [...obs.foundIn] : [];
  const verdict = (cls: RoundTripClass, repair: string): RoundTripVerdict =>
    ({ class: cls, slug, memorySource: obs.memorySource, foundIn, repair });

  if (obs.foundIn === null) {
    return verdict('gbrain_unavailable', `Not checked: ${obs.unavailableReason || 'gbrain did not answer'}. Run gbrain doctor.`);
  }
  const mem = obs.memorySource;
  if (!mem) return verdict('no_memory_source', 'Register the gstack memory source: run /setup-gbrain.');
  if (foundIn.includes(mem)) {
    return obs.readerSees
      ? verdict('found', 'Nothing to repair.')
      : verdict('scope_too_narrow', `Reads from this directory miss it; read it with: gbrain get "${slug}" --source ${mem}`);
  }
  if (foundIn.length > 0) {
    return verdict('wrong_source', `Save it to the memory source: gbrain put "${slug}" --source ${mem} < "<page-file>"`);
  }
  return verdict('not_stored', `Save it again: gbrain put "${slug}" --source ${mem} < "<page-file>"`);
}
