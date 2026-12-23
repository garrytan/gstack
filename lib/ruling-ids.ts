/**
 * ruling-ids: one ruling settles a finding under every id it is open by (docs/review-policy.md#one-ruling). A line reviewed again after
 * lines above it moved is open under both line numbers, and a pull request shows a finding to other machines under a marker id.
 * `gstack-approvals rule` records the ruling for each of those ids, so every later check finds the one it looks for.
 */
import type { Env } from './approval-record';
import { openFindings } from './finding-proof-log';
import type { UnprovenFinding } from './review-finding-closure';
import { isSecurityFinding } from './security-findings';

/** `record`: each id to record the ruling for, the files of the finding it names, and whether its reason stays private because the finding also goes by a security-class id. `unmatched`: given ids that name no open finding here. */
export interface RulingIds { record: Map<string, { hideReason: boolean; files: string[] }>; unmatched: string[] }

const names = (f: UnprovenFinding): string[] => [f.finding, ...(f.also ?? [])];

export function idsToRule(open: readonly UnprovenFinding[], given: readonly string[]): RulingIds {
  const record: RulingIds['record'] = new Map(), unmatched: string[] = [], ruled = open.filter(f => !f.gate);
  for (const id of given) {
    const named = ruled.filter(f => names(f).includes(id)), byReader = named.length ? [] : ruled.filter(f => f.reader_id === id);
    const same = new Set((byReader.length === 1 ? byReader : named).flatMap(names));
    if (!same.size) { unmatched.push(id); record.set(id, { hideReason: false, files: [] }); continue; }
    for (let size = 0; size !== same.size;) {
      size = same.size;
      for (const f of ruled) if (names(f).some(n => same.has(n))) for (const n of names(f)) same.add(n);
    }
    const secret = [...same].some(isSecurityFinding), files = [...new Set(ruled.filter(f => names(f).some(n => same.has(n))).flatMap(f => f.raised?.paths ?? []))];
    for (const n of same) record.set(n, { hideReason: secret && !isSecurityFinding(n), files });
  }
  return { record, unmatched };
}

/** What a ruling leaves to do, said when it is recorded: an id that settled nothing, and the findings still open. */
export function afterRuling(cwd: string, env: Env, unmatched: readonly string[]): string {
  const left = openFindings(cwd, env).map(f => f.finding);
  return `${unmatched.length ? `RULING_NOT_MATCHED: ${unmatched.join(', ')} names no open finding here, so this ruling closes nothing yet\n` : ''}${left.length ? `STILL_OPEN: ${left.join(', ')}\n` : ''}`;
}
