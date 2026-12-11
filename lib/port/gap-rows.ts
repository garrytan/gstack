import { PortError, type GapDiff, type GapRow } from './types';

export function gapRowKey(row: Pick<GapRow, 'path' | 'symbol' | 'member' | 'callee' | 'site_id'> & { status?: GapRow['status'] }): string {
  return JSON.stringify([row.path, row.symbol, row.member, row.callee, row.site_id ?? '', row.status ?? 'refused']);
}

function normalizeStatus(raw: string | undefined): GapRow['status'] {
  const val = (raw ?? 'refused').trim().toLowerCase();
  if (val === 'safe' || val === 'known-gap' || val === 'refused') return val;
  return 'refused';
}

function parseCite(raw: string | undefined): { path?: string; cite?: string } {
  if (!raw) return {};
  const trimmed = raw.trim();
  const match = /^(.+?):(\d+)$/.exec(trimmed);
  if (match) return { path: match[1], cite: trimmed };
  return { cite: trimmed };
}

function parseJsonLine(line: string, lineNo: number): GapRow {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch (err) {
    throw new PortError('PORT_ADAPTER_FAILED', `gap_cmd JSONL parse error on line ${lineNo}: ${(err as Error).message}`);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new PortError('PORT_ADAPTER_FAILED', `gap_cmd JSONL line ${lineNo} must be an object`);
  }
  const rec = obj as Record<string, unknown>;
  const citeInfo = parseCite(typeof rec.cite === 'string' ? rec.cite : typeof rec.location === 'string' ? rec.location : undefined);
  const rowPath = typeof rec.path === 'string' && rec.path.trim().length > 0
    ? rec.path
    : citeInfo.path ?? '';
  if (!rowPath) {
    throw new PortError('PORT_ADAPTER_FAILED', `gap_cmd JSONL line ${lineNo} missing path or cite`);
  }
  const countRaw = rec.count === undefined ? 1 : Number(rec.count);
  if (!Number.isInteger(countRaw) || countRaw < 1) {
    throw new PortError('PORT_ADAPTER_FAILED', `gap_cmd JSONL line ${lineNo} count must be a positive integer`);
  }
  const extra: Record<string, string> = {};
  const known = new Set(['path', 'symbol', 'member', 'callee', 'site_id', 'count', 'status', 'cite', 'location', 'reason']);
  for (const [k, v] of Object.entries(rec)) {
    if (!known.has(k) && v !== undefined && v !== null) extra[k] = String(v);
  }
  return {
    path: rowPath,
    symbol: typeof rec.symbol === 'string' ? rec.symbol.trim() : '',
    member: typeof rec.member === 'string' ? rec.member.trim() : '',
    callee: typeof rec.callee === 'string' ? rec.callee.trim() : '',
    site_id: typeof rec.site_id === 'string' && rec.site_id.trim() ? rec.site_id.trim() : undefined,
    count: countRaw,
    status: normalizeStatus(typeof rec.status === 'string' ? rec.status : undefined),
    cite: citeInfo.cite,
    reason: typeof rec.reason === 'string' ? rec.reason.trim() : undefined,
    extra_columns: Object.keys(extra).length > 0 ? extra : undefined,
  };
}

function parseHeaderedTsv(lines: string[]): GapRow[] {
  const header = lines[0]!.split('\t').map((h) => h.trim().toLowerCase());
  const rows: GapRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const cols = line.split('\t');
    const byName: Record<string, string> = {};
    for (let c = 0; c < header.length; c++) {
      byName[header[c]!] = (cols[c] ?? '').trim();
    }
    const citeInfo = parseCite(byName.cite || byName.location || byName.file_line);
    const rowPath = byName.path || byName.file || citeInfo.path || '';
    if (!rowPath) {
      throw new PortError('PORT_ADAPTER_FAILED', `gap_cmd TSV line ${i + 1} missing path`);
    }
    const countRaw = byName.count ? Number.parseInt(byName.count, 10) : 1;
    if (!Number.isInteger(countRaw) || countRaw < 1) {
      throw new PortError('PORT_ADAPTER_FAILED', `gap_cmd TSV line ${i + 1} invalid count "${byName.count}"`);
    }
    const extra: Record<string, string> = {};
    const known = new Set(['path', 'file', 'symbol', 'member', 'callee', 'site_id', 'count', 'status', 'cite', 'location', 'file_line', 'reason']);
    for (const [k, v] of Object.entries(byName)) {
      if (!known.has(k) && v) extra[k] = v;
    }
    rows.push({
      path: rowPath,
      symbol: byName.symbol ?? '',
      member: byName.member ?? '',
      callee: byName.callee ?? '',
      site_id: byName.site_id || undefined,
      count: countRaw,
      status: normalizeStatus(byName.status),
      cite: citeInfo.cite,
      reason: byName.reason || undefined,
      extra_columns: Object.keys(extra).length > 0 ? extra : undefined,
    });
  }
  return rows;
}

function parseSimpleTsv(lines: string[]): GapRow[] {
  const rows: GapRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const cols = line.split('\t').map((c) => c.trim());
    const citeInfo = parseCite(cols[0]);
    const rowPath = citeInfo.path ?? cols[0] ?? '';
    if (!rowPath) continue;
    rows.push({
      path: rowPath,
      symbol: cols[1] ?? '',
      member: cols[2] ?? '',
      callee: cols[3] ?? '',
      site_id: cols[4] || undefined,
      count: 1,
      status: normalizeStatus(cols[5]),
      cite: citeInfo.cite,
    });
  }
  return rows;
}

export function aggregateGapRows(rows: GapRow[]): Map<string, GapRow> {
  const map = new Map<string, GapRow>();
  for (const row of rows) {
    const key = gapRowKey(row);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...row });
    } else {
      prev.count += row.count;
      if (!prev.cite && row.cite) prev.cite = row.cite;
      if (!prev.reason && row.reason) prev.reason = row.reason;
    }
  }
  return map;
}

export function parseGapRows(raw: string): GapRow[] {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length === 0) return [];
  const first = lines[0]!.trim();
  if (first.startsWith('{')) {
    return lines.map((line, idx) => parseJsonLine(line, idx + 1));
  }
  if (first.startsWith('[')) {
    let arr: unknown;
    try {
      arr = JSON.parse(raw);
    } catch (err) {
      throw new PortError('PORT_ADAPTER_FAILED', `gap_cmd JSON parse error: ${(err as Error).message}`);
    }
    if (!Array.isArray(arr)) {
      throw new PortError('PORT_ADAPTER_FAILED', 'gap_cmd JSON output must be an array of row objects');
    }
    return arr.map((item, idx) => parseJsonLine(JSON.stringify(item), idx + 1));
  }
  const firstCols = first.split('\t').map((c) => c.trim().toLowerCase());
  const hasHeader =
    firstCols.includes('path') ||
    firstCols.includes('file') ||
    firstCols.includes('symbol') ||
    firstCols.includes('callee') ||
    firstCols.includes('member');
  return hasHeader ? parseHeaderedTsv(lines) : parseSimpleTsv(lines);
}

export function diffGapRows(beforeRows: GapRow[], afterRows: GapRow[]): GapDiff {
  const before = aggregateGapRows(beforeRows.filter((r) => r.status !== 'safe'));
  const after = aggregateGapRows(afterRows.filter((r) => r.status !== 'safe'));
  const added: GapRow[] = [];
  const increased: GapDiff['increased'] = [];
  const removed: GapRow[] = [];
  const decreased: GapDiff['decreased'] = [];

  for (const [key, row] of after.entries()) {
    const prev = before.get(key);
    if (!prev) {
      added.push(row);
    } else if (row.count > prev.count) {
      increased.push({ key, before: prev.count, after: row.count, delta: row.count - prev.count, row });
    } else if (row.count < prev.count) {
      decreased.push({ key, before: prev.count, after: row.count, delta: prev.count - row.count, row });
    }
  }
  for (const [key, row] of before.entries()) {
    if (!after.has(key)) removed.push(row);
  }
  added.sort((a, b) => gapRowKey(a).localeCompare(gapRowKey(b)));
  increased.sort((a, b) => a.key.localeCompare(b.key));
  removed.sort((a, b) => gapRowKey(a).localeCompare(gapRowKey(b)));
  decreased.sort((a, b) => a.key.localeCompare(b.key));
  return { added, increased, removed, decreased };
}
