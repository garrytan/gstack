/**
 * review-scope-drift — the scope-drift stop for a branch with too few rounds to compare.
 *
 * The convergence evaluator reads scope_drift_detected once two local rounds exist. Before that, this reads
 * the newest reviewed head straight from the review log, so the stop never depends on how many rounds ran.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { isAuthoritativeForChannel } from './lab-provenance';

type Env = NodeJS.ProcessEnv;

export const SCOPE_DRIFT_STOP = 'convergence stopped (stop_scope_drift: material_scope_drift)';

/** SCOPE_DRIFT_STOP when any completed /ship review row of this branch on its newest reviewed head recorded drift, else null. */
export function latestReviewScopeDriftStop(reviewLog: string, branch: string, env: Env): string | null {
  let raw: string;
  try { raw = fs.readFileSync(reviewLog, 'utf8'); } catch { return null; }
  const branchId = createHash('sha256').update(branch).digest('hex');
  const rows: Array<{ head: string; review: boolean; drift: boolean }> = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (!row || typeof row !== 'object' || row.event === 'start' || row.via !== 'ship' || row.completed === false || !isAuthoritativeForChannel(row, env)) continue;
    const binding = row.review_binding as { branch_id?: unknown } | null | undefined;
    const rowBranchId = typeof binding?.branch_id === 'string' ? binding.branch_id : row.logged_branch_id;
    if (typeof rowBranchId === 'string' && rowBranchId && rowBranchId.trim().toLowerCase() !== branchId) continue;
    const head = typeof row.commit_full === 'string' ? row.commit_full : typeof row.commit === 'string' ? row.commit : '';
    rows.push({ head, review: row.skill === 'review', drift: row.scope_drift_detected === true });
  }
  const latest = rows.findLast(r => r.review);
  return latest && rows.some(r => r.head === latest.head && r.drift) ? SCOPE_DRIFT_STOP : null;
}
