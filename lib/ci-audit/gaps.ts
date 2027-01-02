import { CiAuditError, type CheckSummary, type UncoveredRangeSummary } from './types';

/** What a CiAuditError carries as `detail` when GitHub kept failing (5xx, timeout, network) rather than refusing. */
export const TRANSIENT = 'transient';
export const GITHUB_ERRORS_FLAG = 'github-errors';

export type UnreadList = 'merged pull requests' | 'Actions caches';

/** Why collection can go on without this page: the deadline passed, or GitHub kept failing. Null for anything else. */
export function skippablePage(err: unknown): { flag: string; reason: 'deadline' | 'api_error' } | null {
  if (!(err instanceof CiAuditError)) return null;
  if (err.code === 'CI_AUDIT_TRUNCATED') return { flag: '--deadline-s', reason: 'deadline' };
  return err.detail === TRANSIENT ? { flag: GITHUB_ERRORS_FLAG, reason: 'api_error' } : null;
}

/** Why some of the chosen runs have no jobs. */
export function jobStop(flags: string[]): { flag: string; reason: 'deadline' | 'job_call_cap' | 'api_error' } {
  if (flags.includes('--deadline-s')) return { flag: '--deadline-s', reason: 'deadline' };
  return flags.includes(GITHUB_ERRORS_FLAG) && !flags.includes('--max-job-calls')
    ? { flag: GITHUB_ERRORS_FLAG, reason: 'api_error' }
    : { flag: '--max-job-calls', reason: 'job_call_cap' };
}

/** What one repository's collection could not read. */
export class CollectionGaps {
  readonly uncoveredRanges: UncoveredRangeSummary[] = [];
  readonly truncationFlags = new Set<string>();
  readonly unreadLists: UnreadList[] = [];

  constructor(private readonly repo: string, private readonly startIso: string, private readonly endIso: string) {}

  add(part: { uncoveredRanges: UncoveredRangeSummary[]; truncationFlags: string[] }): void {
    this.uncoveredRanges.push(...part.uncoveredRanges);
    for (const f of part.truncationFlags) this.truncationFlags.add(f);
  }

  /** The list, or `empty` with the gap noted when GitHub kept failing. */
  async listOr<T>(list: UnreadList, read: Promise<T>, empty: T): Promise<T> {
    try {
      return await read;
    } catch (err) {
      const skip = skippablePage(err);
      if (skip?.reason !== 'api_error') throw err;
      this.unreadLists.push(list);
      this.add({
        uncoveredRanges: [{ repo: this.repo, workflow: `(${list})`, start_iso: this.startIso, end_iso: this.endIso, reason: skip.reason }],
        truncationFlags: [skip.flag],
      });
      return empty;
    }
  }
}

/** An empty list GitHub failed to return must not read as a pass. */
export function markUnreadLists(unread: UnreadList[] | undefined, checks: Record<UnreadList, { summary: CheckSummary }>): void {
  for (const list of unread ?? []) {
    checks[list].summary = { id: checks[list].summary.id, status: 'unverified', findings_count: 0, note: `GitHub failed to return the ${list}; rerun to check.` };
  }
}

export function formatTruncationMessage(flags: string[], ranges: UncoveredRangeSummary[]): string {
  const parts: string[] = [];
  const raiseFlags = flags.filter((f) => f.startsWith('--'));
  if (raiseFlags.length > 0) parts.push(`raise ${raiseFlags.join(' / ')}`);
  if (flags.includes('unsplittable-1s-burst')) {
    parts.push('unsplittable 1-second burst (>1,000 runs in 1s cannot be bisected further)');
  }
  if (flags.includes(GITHUB_ERRORS_FLAG)) {
    const missing = [...new Set(ranges.filter((r) => r.reason === 'api_error').map((r) => (r.workflow === '*' ? r.repo ?? '*' : r.workflow)))];
    const more = missing.length > 5 ? ` and ${missing.length - 5} more` : '';
    parts.push(`GitHub kept failing on some requests, so data is missing for ${missing.slice(0, 5).join(', ')}${more}; rerun to try them again (finished job pages come from the cache)`);
  }
  const detail = parts.length > 0 ? parts.join('; ') : 'history coverage incomplete';
  return `History collection truncated (${ranges.length} uncovered range(s)): ${detail}. Pass --allow-partial to accept a lower-bound report.`;
}
