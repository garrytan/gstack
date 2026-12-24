/** row-findings: the findings a review log row holds, read from the file it names when it keeps them there. */
import { resolveAuthoritativeRowFindings } from './review-finding-state';

export const VOICE_BLOCKER_COUNT_KEYS = [
  'blocking_count', 'blocking_found', 'critical', 'critical_gaps',
  'findings_open', 'unresolved', 'issues_open', 'unrecorded',
] as const;
export const VOICE_ALL_COUNT_KEYS = [...VOICE_BLOCKER_COUNT_KEYS, 'issues_found', 'findings_total', 'findings_fixed', 'informational'] as const;

export function stripNullVoiceCounts(row: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const k of VOICE_ALL_COUNT_KEYS) if (out[k] === null) delete out[k];
  if (out.findings === null) delete out.findings;
  return out;
}

export function resolveRowFindingsIfDerived(
  row: Record<string, any>,
  findingsCtx?: { stateRoot: string; cwd: string },
): { row: Record<string, any>; failed: boolean } {
  const hasFileRef = (row.findings_file !== undefined && row.findings_file !== null)
    || (row.findings_sha256 !== undefined && row.findings_sha256 !== null);
  if (hasFileRef && row.findings !== undefined && row.findings !== null && !(Array.isArray(row.findings) && row.findings.length === 0)) {
    return { row, failed: true };
  }
  const needs = row.status_source === 'derived' || hasFileRef || typeof row.findings === 'number';
  if (!needs) return { row, failed: false };
  if (hasFileRef && !findingsCtx) return { row, failed: true };
  if (!findingsCtx && row.status_source !== 'derived') return { row, failed: false };
  const res = resolveAuthoritativeRowFindings(stripNullVoiceCounts(row), findingsCtx?.stateRoot ?? '', findingsCtx?.cwd ?? '');
  if (!res.ok) return { row, failed: true };
  const { findings_file: _ff, findings_sha256: _fs, ...rest } = row;
  return { row: res.findings.length > 0 ? { ...rest, findings: res.findings } : (row.findings_file != null ? { ...rest, findings: [] } : row), failed: false };
}
