import { parseGapRows } from './gap-rows';
import { readBaseBlob, runGit } from './git';
import { PortError, type GapRow } from './types';

export const MAX_BASELINE_BYTES = 4 * 1024 * 1024;
export const MIN_REASON_CHARS = 30;
export const UNREVIEWED_BASELINE_REASON = 'unreviewed: mark safe with a cited reason, or replace the call';
export const UNREVIEWED_REASON_RE = /^unreviewed\b/i;

const QUOTED_CITE_RE = /`([^`\r\n]+?):(\d+)`|"([^"\r\n]+?):(\d+)"|'([^'\r\n]+?):(\d+)'/g;
const UNQUOTED_CITE_RE = /(?:^|[\s([,])([A-Za-z0-9_@.\/-]+\.[A-Za-z0-9]+):(\d+)(?=$|[\s,.;:)\]}])/g;
const SAFE_STATUS_RE = /^safe(?:-[a-z0-9][a-z0-9_-]*)?$/;
const COLUMN_ALIASES: Record<string, string> = {
  function: 'symbol',
  fn: 'symbol',
  kind: 'status',
  file: 'path',
  location: 'cite',
};

export interface BaselineGroup {
  row: GapRow;
  entries: GapRow[];
}

/** Folds a lone member or callee into one slot so three-column and four-column emitters agree. */
export function canonGapRow(row: GapRow): GapRow {
  if (row.member && !row.callee) return { ...row, member: '', callee: row.member };
  return row;
}

export function gapIdentity(row: Pick<GapRow, 'path' | 'symbol' | 'member' | 'callee' | 'site_id'>): string {
  return JSON.stringify([row.path, row.symbol, row.member, row.callee, row.site_id ?? '']);
}

export function assertNoConflictingBaselineIdentities(rows: readonly GapRow[]): void {
  const seen = new Map<string, GapRow['status']>();
  for (const raw of rows) {
    const row = canonGapRow(raw);
    const key = gapIdentity(row);
    const prev = seen.get(key);
    if (prev !== undefined && prev !== row.status) {
      throw new PortError(
        'PORT_CONFIG_INVALID',
        `gaps.baseline_file has conflicting duplicate identity "${row.path}" (${row.symbol || '-'} ${row.callee || '-'}): statuses "${prev}" and "${row.status}"`,
      );
    }
    seen.set(key, row.status);
  }
}

export function aggregateByIdentity(rows: readonly GapRow[]): Map<string, GapRow> {
  const map = new Map<string, GapRow>();
  for (const raw of rows) {
    const row = canonGapRow(raw);
    const key = gapIdentity(row);
    const prev = map.get(key);
    if (!prev) map.set(key, { ...row });
    else {
      prev.count += row.count;
      if (!prev.cite && row.cite) prev.cite = row.cite;
    }
  }
  return map;
}

export function aggregateBaseline(rows: readonly GapRow[]): Map<string, BaselineGroup> {
  assertNoConflictingBaselineIdentities(rows);
  const map = new Map<string, BaselineGroup>();
  for (const raw of rows) {
    const row = canonGapRow(raw);
    const key = gapIdentity(row);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { row: { ...row }, entries: [row] });
    } else {
      prev.row.count += row.count;
      if (!prev.row.cite && row.cite) prev.row.cite = row.cite;
      prev.entries.push(row);
    }
  }
  return map;
}

function baselineInvalid(lineNo: number, message: string): never {
  throw new PortError('PORT_CONFIG_INVALID', 'gaps.baseline_file line ' + lineNo + ': ' + message);
}

function baselineHeader(lines: readonly string[]): { header: string[]; skipFirstData: boolean } | null {
  for (const line of lines) {
    const m = /^#\s*columns:\s*(.+)$/i.exec(line.trim());
    if (!m) continue;
    const header: string[] = [];
    for (const piece of m[1]!.split(/<TAB>|\t|,\s*/i)) {
      const name = /^[a-z0-9_]+/.exec(piece.trim().toLowerCase());
      if (!name) break;
      header.push(name[0]);
      if (name[0].length !== piece.trim().length) break;
    }
    if (header.length >= 2) return { header, skipFirstData: false };
  }
  const first = lines.find((l) => l.trim() && !l.trim().startsWith('#'));
  if (!first) return null;
  const cols = first.split('\t').map((c) => c.trim().toLowerCase());
  if (cols.some((c) => ['path', 'file', 'symbol', 'function', 'callee'].includes(c))) return { header: cols, skipFirstData: true };
  return null;
}

function parseBaselineStatus(
  raw: string | undefined,
  lineNo: number,
  lenientStatus: boolean,
): GapRow['status'] {
  const val = (raw ?? '').trim().toLowerCase();
  if (val === 'known-gap') return 'known-gap';
  if (val === 'refused') return 'refused';
  if (SAFE_STATUS_RE.test(val)) return 'safe';
  if (lenientStatus) return 'safe';
  baselineInvalid(
    lineNo,
    'unknown status "' + (raw ?? '').trim() + '"; expected "safe", "safe-<category>", "known-gap", or "refused" (rename legacy safe categories to "safe" or "safe-<category>")',
  );
}

export interface ParseBaselineRowsOpts {
  /** Only for reading a pre-upgrade base baseline so legacy safe kinds can migrate in-band. */
  lenientStatus?: boolean;
}

/** Baseline rows: status must explicitly be known-gap, refused, safe, or safe-<category> (head is always strict). */
export function parseBaselineRows(text: string, opts?: ParseBaselineRowsOpts): GapRow[] {
  const lines = text.split(/\r?\n/);
  const firstData = lines.find((l) => l.trim() && !l.trim().startsWith('#'))?.trim() ?? '';
  if (firstData.startsWith('{') || firstData.startsWith('[')) {
    const jsonRows = parseGapRows(text).map(canonGapRow);
    assertNoConflictingBaselineIdentities(jsonRows);
    return jsonRows;
  }
  const hdr = baselineHeader(lines);
  if (!hdr) {
    if (!firstData) return [];
    throw new PortError('PORT_CONFIG_INVALID', 'gaps.baseline_file needs a header row or a "# Columns:" comment naming its columns');
  }
  const header = hdr.header.map((h) => COLUMN_ALIASES[h] ?? h);
  const rows: GapRow[] = [];
  let skipped = !hdr.skipFirstData;
  lines.forEach((line, idx) => {
    if (!line.trim() || line.trim().startsWith('#')) return;
    if (!skipped) {
      skipped = true;
      return;
    }
    const cols = line.split('\t');
    const by: Record<string, string> = {};
    header.forEach((name, c) => {
      by[name] = (cols[c] ?? '').trim();
    });
    if (!by.path) baselineInvalid(idx + 1, 'missing path');
    const count = by.count ? Number(by.count) : 1;
    if (!Number.isInteger(count) || count < 1) baselineInvalid(idx + 1, 'count must be a positive integer');
    const status = parseBaselineStatus(by.status, idx + 1, Boolean(opts?.lenientStatus));
    rows.push(canonGapRow({
      path: by.path!,
      symbol: by.symbol ?? '',
      member: by.member ?? '',
      callee: by.callee ?? '',
      site_id: by.site_id || undefined,
      count,
      status,
      cite: by.cite || undefined,
      reason: by.reason || undefined,
    }));
  });
  assertNoConflictingBaselineIdentities(rows);
  return rows;
}

function countBlobLines(text: string): number {
  if (text.length === 0) return 0;
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (trimmed.length === 0) return 1;
  let lines = 1;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

export function extractCitations(row: GapRow): Array<{ file: string; line: number }> {
  const out: Array<{ file: string; line: number }> = [];
  const citeRaw = (row.cite ?? '').trim();
  if (citeRaw) {
    const m = /^(.+):(\d+)$/.exec(citeRaw);
    if (m && m[1]!.trim()) out.push({ file: m[1]!.trim(), line: Number(m[2]!) });
  }
  const reason = row.reason ?? '';
  const stripped = reason.replace(QUOTED_CITE_RE, (full, b1, b2, d1, d2, s1, s2) => {
    const file = (b1 ?? d1 ?? s1 ?? '').trim();
    const line = Number(b2 ?? d2 ?? s2);
    if (file && !file.includes('://') && (file.includes('/') || /\.[A-Za-z0-9]+$/.test(file) || b1 !== undefined)) {
      out.push({ file, line });
      return ' ';
    }
    return full;
  });
  for (const m of stripped.matchAll(UNQUOTED_CITE_RE)) {
    out.push({ file: m[1]!, line: Number(m[2]!) });
  }
  return out;
}

export function citeResolves(repoRoot: string, headSha: string, row: GapRow): boolean | null {
  const citations = extractCitations(row);
  if (citations.length === 0) return null;
  const lineCounts = new Map<string, number | null>();
  for (const { file, line } of citations) {
    if (file.startsWith('/') || file.includes('\0')) return false;
    let total = lineCounts.get(file);
    if (total === undefined) {
      const ls = runGit(repoRoot, ['ls-tree', headSha, '--', file], { timeout: 15_000 });
      const isRegularBlob = ls.ok && /^100(?:644|755)\s+blob\s+[0-9a-f]+\t/.test(ls.stdout.trim());
      if (!isRegularBlob) {
        total = null;
      } else {
        const blob = runGit(repoRoot, ['show', headSha + ':' + file], { timeout: 15_000, maxBuffer: MAX_BASELINE_BYTES * 4 });
        total = blob.ok ? countBlobLines(blob.stdout) : null;
      }
      lineCounts.set(file, total);
    }
    if (total === null || !Number.isInteger(line) || line < 1 || line > total) return false;
  }
  return true;
}

export function validateReviewedEntryEvidence(opts: {
  entry: GapRow;
  repoRoot: string;
  headSha: string;
  priorReasons?: ReadonlySet<string> | null;
  prevStatus?: GapRow['status'];
  newStatus?: GapRow['status'];
}): string | null {
  const { entry, repoRoot, headSha, priorReasons, prevStatus, newStatus } = opts;
  const reason = (entry.reason ?? '').trim();
  if (reason.length < MIN_REASON_CHARS) {
    return 'needs a reason of at least ' + MIN_REASON_CHARS + ' characters';
  }
  if (UNREVIEWED_REASON_RE.test(reason)) {
    return 'placeholder unreviewed reason is not accepted; write a reviewed reason';
  }
  if (priorReasons?.has(reason.toLowerCase())) {
    return 'reclassifying from ' + prevStatus + ' to ' + newStatus + ' requires a new reason instead of reusing the prior reason';
  }
  const citeOk = citeResolves(repoRoot, headSha, entry);
  if (citeOk === null) {
    return 'needs at least one resolving file:line citation in cite or reason';
  }
  if (citeOk === false) {
    return 'its cited file:line does not exist at the head commit';
  }
  return null;
}

function codeownersPatternMatches(pattern: string, normPath: string): boolean {
  let pat = pattern.trim();
  if (!pat || pat.startsWith('!')) return false;
  const anchored = pat.startsWith('/') || pat.slice(0, -1).includes('/');
  pat = pat.replace(/^\/+/, '');
  if (pat.endsWith('/')) {
    const dir = pat.slice(0, -1);
    return anchored ? normPath.startsWith(dir + '/') : ('/' + normPath).includes('/' + dir + '/');
  }
  const reSrc = pat
    .replace(/[.+^$()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DS___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___DS___/g, '.*');
  if (anchored) return new RegExp('^' + reSrc + '(?:/.*)?$').test(normPath);
  return new RegExp('(?:^|/)' + reSrc + '(?:/.*)?$').test(normPath);
}

export function warnIfBaselineMissingCodeowners(
  repoRoot: string,
  headSha: string,
  baselineFile: string,
  warnings: string[],
): void {
  const normBase = baselineFile.replace(/\\/g, '/').replace(/^\.\//, '');
  const candidates = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];
  for (const rel of candidates) {
    const blob = readBaseBlob(repoRoot, headSha, rel, 512 * 1024);
    if (!blob.found) continue;
    const lines = blob.content.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    let covered = false;
    for (const line of lines) {
      const parts = line.split(/\s+/);
      const pattern = parts[0] ?? '';
      const owners = parts.slice(1).filter((o) => !o.startsWith('#'));
      if (codeownersPatternMatches(pattern, normBase)) {
        covered = owners.length > 0;
      }
    }
    if (covered) return;
  }
  warnings.push(
    'gaps.accept_new_rows uses "codeowners" policy, but no CODEOWNERS rule covers "' + normBase + '"; add a CODEOWNERS entry or set accept_new_rows to "label" or "never"',
  );
}
