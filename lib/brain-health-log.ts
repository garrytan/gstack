/**
 * brain-health.jsonl: what the brain round trip has learned (#5671).
 *
 * Every check (and every repair) of bin/gstack-brain-roundtrip appends one
 * line under the gstack state root: when, which page, from which directory,
 * the class before and after, and what the repair did. Metadata only: page
 * content never reaches the log, and the slug is already restricted to
 * letters, digits, ".", "_", "-" and "/" by validateSlug, so no free text is
 * stored. pendingRechecks turns the log into standing checks: every page whose
 * latest check (per directory) did not end in `found` is checked again by
 * `gstack-brain-roundtrip --recheck` until it is.
 */

import { mkdirSync } from 'fs';
import { join } from 'path';
import { appendJsonl, readJsonl } from './jsonl-store';
import { resolveStateRoot } from './state-root';
import type { RoundTripClass } from './brain-routes';
import type { RepairAction } from './brain-repair';

export interface BrainHealthEntry {
  ts: string;
  slug: string;
  /** The directory the next session reads from, as checked. */
  cwd: string;
  memorySource: string | null;
  before: RoundTripClass;
  action: RepairAction;
  reason: string;
  after: RoundTripClass;
  /** Sources holding the page at the final measure. */
  foundIn: string[];
}

export function brainHealthLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveStateRoot(env), 'brain-health.jsonl');
}

/** Appends one entry. Throws when the log cannot be written; callers warn. */
export function recordBrainHealth(entry: BrainHealthEntry, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(resolveStateRoot(env), { recursive: true });
  appendJsonl(brainHealthLogPath(env), entry, { mode: 0o600 });
}

/** Every readable entry, oldest first; a corrupt line is skipped. */
export function readBrainHealth(env: NodeJS.ProcessEnv = process.env): BrainHealthEntry[] {
  return readJsonl<BrainHealthEntry>(brainHealthLogPath(env)).filter(
    e => !!e && typeof e.slug === 'string' && typeof e.cwd === 'string' && typeof e.after === 'string',
  );
}

/** Pages whose latest check from a directory did not end in `found`, in first-seen order. */
export function pendingRechecks(env: NodeJS.ProcessEnv = process.env): { slug: string; cwd: string }[] {
  // A Map keeps first-insertion order when a key is set again: first seen, latest value.
  const latest = new Map<string, BrainHealthEntry>();
  for (const e of readBrainHealth(env)) latest.set(JSON.stringify([e.slug, e.cwd]), e);
  return [...latest.values()].filter(e => e.after !== 'found').map(e => ({ slug: e.slug, cwd: e.cwd }));
}
