import { ORDERED_CHECK_IDS, type CheckId, type CheckSummary, type Finding } from './types';

function statusRank(status: CheckSummary['status']): number {
  return status === 'findings' ? 5 : status === 'unavailable' ? 4 : status === 'unverified_dynamic' ? 3 : status === 'unverified' ? 2 : status === 'pass' ? 1 : 0;
}

/** Checks whose findings come from both the static suite and runtime profiling. */
const RUNTIME_ADJUSTED_CHECK_IDS: readonly CheckId[] = ['CI-04', 'CI-13', 'CI-14'];

/**
 * Merge per-source check summaries into one ordered row per check. CI-04, CI-13 and CI-14 are then
 * recounted from the final active findings (after runtime evidence, static suppression and
 * waivers), so checks[] can never disagree with findings[] for them. Candidate leads and
 * unverified-dynamic findings do not count.
 */
export function summarizeChecks(summaries: CheckSummary[], activeFindings: Finding[]): CheckSummary[] {
  const byId = new Map<CheckId, CheckSummary>();
  for (const s of summaries) {
    const prev = byId.get(s.id);
    if (!prev) {
      byId.set(s.id, { ...s });
      continue;
    }
    const notes = [prev.note, s.note].filter((n): n is string => Boolean(n));
    byId.set(s.id, {
      id: s.id,
      status: statusRank(s.status) > statusRank(prev.status) ? s.status : prev.status,
      findings_count: prev.findings_count + s.findings_count,
      note: notes.length > 0 ? [...new Set(notes)].join(' | ') : undefined,
    });
  }
  for (const id of RUNTIME_ADJUSTED_CHECK_IDS) {
    const open = activeFindings.filter((f) => f.id === id && f.status !== 'candidate' && f.status !== 'unverified_dynamic').length;
    const prev = byId.get(id);
    if (!prev && open === 0) continue;
    const settled = prev && prev.status !== 'findings' ? prev.status : 'pass';
    byId.set(id, { ...prev, id, status: open > 0 ? 'findings' : settled, findings_count: open });
  }
  return ORDERED_CHECK_IDS.filter((id) => byId.has(id)).map((id) => byId.get(id)!);
}
