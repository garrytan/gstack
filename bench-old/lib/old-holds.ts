/**
 * Holds an older gstack recorded with `gstack-ship-receipt stop`: this machine's round record (review-rounds/<branch>.json) and the
 * stop entries in a pull request's description. gstack no longer writes either; a new hold is `gstack-land-check hold`.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey } from './approval-record';
import { isAuthoritativeForChannel } from './lab-provenance';
import { resolveSlug } from './rejected-approvals';
import { receiptRuns } from './ship-receipt';
import { resolveStateRoot } from './state-root';
import { isTypedStop } from './typed-stop';

type Env = Record<string, string | undefined>;
export interface OldHold { id: string; at?: string; reason?: string }

/** The same on every machine: the local stop and its marker in the description share the run, commit and time. */
export const holdId = (h: { run?: string; head: string; at?: string }): string =>
  `hold-${createHash('sha256').update([h.run ?? '', h.head.toLowerCase(), h.at ?? ''].join('\n')).digest('hex').slice(0, 12)}`;

function localStops(file: string): Array<{ source?: string; run?: string; head: string; at?: string; reason?: string; explicit_human_stop?: true }> {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8').trim(); } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return [];
    throw e;
  }
  if (!raw) return [];
  const parsed = JSON.parse(raw) as { v?: unknown; stops?: unknown } | null;
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.stops) || parsed.stops.some(s => !s || typeof s !== 'object' || typeof s.head !== 'string')) throw new Error('its stops cannot be read');
  return parsed.stops;
}

/** Every hold a person typed for this branch, each once. Throws, naming the file, when the local record is damaged: it may hold one. */
export function oldHolds(cwd: string, branch: string, body: string, env: Env = process.env): OldHold[] {
  const file = path.join(resolveStateRoot(env), 'projects', resolveSlug(cwd, env), 'review-rounds', `${branchKey(branch)}.json`);
  let local: ReturnType<typeof localStops>;
  try { local = localStops(file); } catch (e) { throw new Error(`${file} may hold an owner's stop and is damaged (${(e as Error).message}); repair it, or move it away once you know it holds none`); }
  const stops = [...local, ...receiptRuns(body).filter(r => r.mark === 'stop').map(r => ({ ...r, source: 'stop' }))];
  const out = new Map<string, OldHold>();
  for (const s of stops) if (isTypedStop(s) && isAuthoritativeForChannel(s, env)) { const id = holdId(s); if (!out.has(id)) out.set(id, { id, at: s.at, reason: s.reason }); }
  return [...out.values()];
}
