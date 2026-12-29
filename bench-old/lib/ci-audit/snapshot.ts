import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { SafeReportRootError, assertNoUserSymlinks, readRegularFileBounded } from '../safe-report-root';
import { escapePublicMarkdown } from './report';
import { CiAuditError, type CiAuditWeeklySnapshot } from './types';

const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_RETAINED_WEEKS = 12;
const SNAPSHOT_MARKER_PREFIX = '<!-- gstack-ci-audit:snapshot ';
const SNAPSHOT_MARKER_SUFFIX = ' -->';
const SNAPSHOT_MARKER_RE = /<!--\s*gstack-ci-audit:snapshot\s+([\s\S]*?)\s*-->/;

function isValidSnapshot(raw: unknown): raw is CiAuditWeeklySnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  return o.schema_version === 1
    && typeof o.week_end === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(o.week_end)
    && typeof o.window_days === 'number' && Number.isFinite(o.window_days)
    && Array.isArray(o.repos)
    && typeof o.total_minutes === 'number' && Number.isFinite(o.total_minutes)
    && typeof o.estimated_usd === 'number' && Number.isFinite(o.estimated_usd)
    && (o.cost_basis === 'billed_csv' || o.cost_basis === 'estimated_minutes_only')
    && typeof o.ci95_half_width_minutes === 'number' && Number.isFinite(o.ci95_half_width_minutes)
    && (o.coverage === 'exact' || o.coverage === 'lower_bound')
    && typeof o.runs_count === 'number' && Number.isFinite(o.runs_count);
}

/** Extract rolling weekly snapshots from a JSON file or an issue body containing <!-- gstack-ci-audit:snapshot ... -->. */
export function extractSnapshotsFromText(rawText: string): CiAuditWeeklySnapshot[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  let jsonText = trimmed;
  const marker = trimmed.match(SNAPSHOT_MARKER_RE);
  if (marker) {
    jsonText = marker[1]!.trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { snapshots?: unknown }).snapshots)
      ? (parsed as { snapshots: unknown[] }).snapshots
      : [parsed];
  return arr.filter(isValidSnapshot).sort((a, b) => a.week_end.localeCompare(b.week_end));
}

/** Read prior weekly snapshots from disk (JSON file or saved tracking issue body). Missing file returns []. */
export function readSnapshotHistoryFile(filePath: string): CiAuditWeeklySnapshot[] {
  try {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) return [];
    const safe = assertNoUserSymlinks(resolved);
    const read = readRegularFileBounded(safe, MAX_SNAPSHOT_BYTES);
    if (read.oversize) return [];
    return extractSnapshotsFromText(read.data.toString('utf8'));
  } catch (err) {
    if (err instanceof SafeReportRootError) {
      throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, err.message);
    }
    throw new CiAuditError('CI_AUDIT_CONFIG_INVALID', 2, `Failed to read snapshot history: ${(err as Error).message}`);
  }
}

/** Append or replace this week's snapshot and keep the most recent 12 weeks sorted chronologically. */
export function mergeWeeklySnapshot(
  prior: CiAuditWeeklySnapshot[],
  current: CiAuditWeeklySnapshot,
): CiAuditWeeklySnapshot[] {
  const byWeek = new Map<string, CiAuditWeeklySnapshot>();
  for (const s of prior) byWeek.set(s.week_end, s);
  byWeek.set(current.week_end, current);
  return [...byWeek.values()]
    .sort((a, b) => a.week_end.localeCompare(b.week_end))
    .slice(-MAX_RETAINED_WEEKS);
}

/** Return a strict allowlisted snapshot object (stripping any unknown fields from untrusted prior files). */
export function serializeSnapshotAllowlist(
  s: CiAuditWeeklySnapshot,
  opts: { publicSafe?: boolean; repoRoot?: string } = {},
): CiAuditWeeklySnapshot {
  return {
    schema_version: 1,
    week_end: s.week_end,
    window_days: s.window_days,
    repos: opts.publicSafe ? s.repos.map((r) => escapePublicMarkdown(r, opts.repoRoot)) : [...s.repos],
    total_minutes: s.total_minutes,
    estimated_usd: s.estimated_usd,
    ...(typeof s.billed_usd === 'number' ? { billed_usd: s.billed_usd } : {}),
    ...(s.billed_scope === 'actions_only' || s.billed_scope === 'account_total' ? { billed_scope: s.billed_scope } : {}),
    cost_basis: s.cost_basis,
    ci95_half_width_minutes: s.ci95_half_width_minutes,
    ...(s.sample_insufficient ? { sample_insufficient: true } : {}),
    coverage: s.coverage,
    runs_count: s.runs_count,
    ...(typeof s.pr_wall_p50_s === 'number' && Number.isFinite(s.pr_wall_p50_s) ? { pr_wall_p50_s: s.pr_wall_p50_s } : {}),
    ...(typeof s.pr_wall_p95_s === 'number' && Number.isFinite(s.pr_wall_p95_s) ? { pr_wall_p95_s: s.pr_wall_p95_s } : {}),
    ...(typeof s.pr_long_pole_job === 'string' && s.pr_long_pole_job.trim()
      ? { pr_long_pole_job: opts.publicSafe ? escapePublicMarkdown(s.pr_long_pole_job, opts.repoRoot) : s.pr_long_pole_job }
      : {}),
    ...(typeof s.pr_long_pole_p50_s === 'number' && Number.isFinite(s.pr_long_pole_p50_s) ? { pr_long_pole_p50_s: s.pr_long_pole_p50_s } : {}),
    ...(typeof s.pr_rerun_rate_pct === 'number' && Number.isFinite(s.pr_rerun_rate_pct) ? { pr_rerun_rate_pct: s.pr_rerun_rate_pct } : {}),
  };
}

/** Persist rolling snapshot history atomically as compact JSON. */
export function writeSnapshotHistoryFile(
  outPath: string,
  snapshots: CiAuditWeeklySnapshot[],
  opts: { publicSafe?: boolean; repoRoot?: string } = {},
): string {
  try {
    const resolved = path.resolve(outPath);
    const parent = path.dirname(resolved);
    if (!fs.existsSync(parent)) {
      assertNoUserSymlinks(parent);
      fs.mkdirSync(parent, { recursive: true });
    }
    const safe = assertNoUserSymlinks(resolved);
    const outSnaps = snapshots.map((s) => serializeSnapshotAllowlist(s, opts));
    const body = JSON.stringify({ schema_version: 1, snapshots: outSnaps }, null, 2) + '\n';
    atomicWriteSync(safe, body, opts.publicSafe ? {} : { mode: 0o600 });
    return safe;
  } catch (err) {
    if (err instanceof SafeReportRootError) {
      throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, err.message);
    }
    throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, (err as Error).message);
  }
}

/** Format a compact HTML comment marker carrying rolling weekly snapshots for tracking-issue persistence. */
export function formatSnapshotMarker(snapshots: CiAuditWeeklySnapshot[], opts: { publicSafe?: boolean; repoRoot?: string } = {}): string {
  const clean = snapshots.slice(-MAX_RETAINED_WEEKS).map((s) => serializeSnapshotAllowlist(s, opts));
  // The payload sits inside an HTML comment, so no field may spell a comment delimiter
  // (<!--, -->, --!>). JSON reads \u003c and \u003e back as < and >, so the round trip is exact.
  const payload = JSON.stringify({ schema_version: 1, snapshots: clean })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');
  return `${SNAPSHOT_MARKER_PREFIX}${payload}${SNAPSHOT_MARKER_SUFFIX}`;
}
