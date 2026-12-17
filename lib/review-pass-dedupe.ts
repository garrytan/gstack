import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

type Row = Record<string, any>;

const TREE_SHA = /^[0-9a-f]{40,64}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const RANGE_BASE_SHA = /^[0-9a-f]{7,64}$/i;
const MAX_EMPTY_FINDINGS_BYTES = 1_048_576;
const REVIEW_SCOPE_POLICIES = new Set(['frozen', 'diff-plus-blocking', 'all']);
const CLOSED_DERIVED_DISPOSITIONS = new Set(['fixed', 'auto-fixed', 'resolved', 'closed']);
const NON_BLOCKING_ACTIONS = new Set(['noted', 'deferred', 'skipped', 'kept']);
const ZERO_COUNTERS = [
  'issues_found',
  'critical',
  'findings_total',
  'findings_open',
  'findings_resolved',
  'unresolved',
  'critical_gaps',
  'issues_open',
  'blocking_count',
] as const;

const isPositiveInt = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) > 0;

function isCriticalSeverity(severity: unknown): boolean {
  if (typeof severity !== 'string') return false;
  const norm = severity.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return norm === 'critical' || norm === 'p0';
}

function isCleanClosureFinding(f: unknown): boolean {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  const item = f as Row;
  if (item.reopened === true || item.is_regression === true) return false;
  if (item.blocking !== undefined && item.blocking !== null && typeof item.blocking !== 'boolean') return false;
  for (const k of ['action', 'status', 'disposition'] as const) {
    if (item[k] !== undefined && item[k] !== null && (typeof item[k] !== 'string' || item[k].trim().length === 0)) {
      return false;
    }
  }
  const act = typeof item.action === 'string' ? item.action : '';
  const fst = typeof item.status === 'string' ? item.status : '';
  const disp = typeof item.disposition === 'string' ? item.disposition : '';
  if (!act && !fst && !disp) return false;
  if (fst && !CLOSED_DERIVED_DISPOSITIONS.has(fst)) return false;
  if (disp && !CLOSED_DERIVED_DISPOSITIONS.has(disp)) return false;
  if (item.gate !== undefined || item.gate_id !== undefined) {
    return act === 'restored' && typeof item.gate === 'string' && item.gate.trim().length > 0 && item.actor === 'interactive';
  }
  if (act === 'fixed' || act === 'auto-fixed') return true;
  if (NON_BLOCKING_ACTIONS.has(act)) return item.blocking === false && !isCriticalSeverity(item.severity);
  return !act && item.blocking !== true && !isCriticalSeverity(item.severity);
}

function isContainedPath(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function verifyNoSymlinkSegments(filePath: string): fs.Stats | null {
  if (!path.isAbsolute(filePath) || path.resolve(filePath) !== filePath) return null;
  let leafStat: fs.Stats;
  try {
    leafStat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!leafStat.isFile() || leafStat.isSymbolicLink() || leafStat.size > MAX_EMPTY_FINDINGS_BYTES) return null;

  const rawRoots = [os.tmpdir(), os.homedir(), process.cwd()];
  const expandedRoots: string[] = [];
  for (const r of rawRoots) {
    expandedRoots.push(path.resolve(r));
    try { expandedRoots.push(fs.realpathSync(r)); } catch { /* ignore */ }
  }
  const knownRoots = [...new Set(expandedRoots)]
    .filter(r => isContainedPath(r, filePath))
    .sort((a, b) => b.length - a.length);
  const anchor = knownRoots[0];
  const walkRoot = anchor ?? path.parse(filePath).root;
  const rel = path.relative(walkRoot, filePath);
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = walkRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return null;
    } catch {
      return null;
    }
  }
  try {
    const realFile = fs.realpathSync(filePath);
    if (anchor) {
      const realAnchor = fs.realpathSync(anchor);
      if (path.relative(realAnchor, realFile) !== path.relative(anchor, filePath)) return null;
    } else if (realFile !== filePath) {
      return null;
    }
  } catch {
    return null;
  }
  return leafStat;
}

function readBoundedFd(fd: number, maxBytes: number): Buffer | null {
  const chunks: Buffer[] = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(Math.min(4096, maxBytes + 1));
  while (true) {
    const n = fs.readSync(fd, scratch, 0, scratch.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) return null;
    chunks.push(Buffer.from(scratch.subarray(0, n)));
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

function verifyEmptyDerivedFindingsFile(r: Row): boolean {
  if (r.status_source !== 'derived') return false;
  if (typeof r.findings_file !== 'string' || !r.findings_file.trim() || r.findings_file !== r.findings_file.trim()) return false;
  if (typeof r.findings_sha256 !== 'string' || !SHA256_HEX.test(r.findings_sha256)) return false;
  if (r.findings !== undefined && (!Array.isArray(r.findings) || r.findings.length !== 0)) return false;
  const leafStat = verifyNoSymlinkSegments(r.findings_file);
  if (!leafStat) return false;
  let fd: number | undefined;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    fd = fs.openSync(r.findings_file, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_EMPTY_FINDINGS_BYTES) return false;
    if (st.dev !== leafStat.dev || st.ino !== leafStat.ino) return false;
    const buf = readBoundedFd(fd, MAX_EMPTY_FINDINGS_BYTES);
    if (!buf) return false;
    const actual = createHash('sha256').update(buf).digest('hex');
    if (actual !== r.findings_sha256.toLowerCase()) return false;
    if (buf.toString('utf8').trim().length !== 0) return false;
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function isVerifiedCleanPassRow(r: Row): boolean {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  if (!isPositiveInt(r.pass) || !REVIEW_SCOPE_POLICIES.has(r.review_scope)) return false;
  if (r.completed !== true || r.converged !== true) return false;
  if (r.status !== 'clean') return false;
  for (const k of ZERO_COUNTERS) {
    if (r[k] !== undefined && r[k] !== null && r[k] !== 0) return false;
  }
  if (r.dirty !== undefined && r.dirty !== null && r.dirty !== false) return false;
  if (r.findings_unread !== undefined && r.findings_unread !== null && r.findings_unread !== false && r.findings_unread !== 0) return false;
  if (r.scope !== undefined && r.scope !== null && (typeof r.scope !== 'string' || r.scope === 'fix-range')) return false;
  if (r.read_only !== undefined && r.read_only !== null && typeof r.read_only !== 'boolean') return false;
  if (r.review_freshness !== undefined && r.review_freshness !== null) {
    if (typeof r.review_freshness !== 'object' || Array.isArray(r.review_freshness)) return false;
    if (r.review_freshness.status !== 'CURRENT' && r.review_freshness.status !== 'STALE') return false;
  }
  if (r.review_binding?.state !== 'verified') return false;
  const tree = typeof r.tree === 'string' && TREE_SHA.test(r.tree) ? r.tree : '';
  if (!tree) return false;
  if (r.wtree !== tree || r.review_binding?.start_wtree !== tree || r.review_binding?.end_wtree !== tree) return false;
  if (r.findings !== undefined && !Array.isArray(r.findings)) return false;
  const hasDerivedArtifact =
    r.status_source === 'derived' ||
    (r.findings_file !== undefined && r.findings_file !== null) ||
    (r.findings_sha256 !== undefined && r.findings_sha256 !== null);
  if (hasDerivedArtifact && !verifyEmptyDerivedFindingsFile(r)) return false;
  if (Array.isArray(r.findings) && !r.findings.every(isCleanClosureFinding)) return false;
  return true;
}

export function exactRowDedupeKey(
  r: Row,
  findingId: (f: Row) => string,
  includeStart = false,
): string {
  const strictAction =
    includeStart ||
    r.status !== undefined ||
    r.tree !== undefined ||
    r.wtree !== undefined ||
    r.review_binding?.state !== undefined ||
    r.review_freshness !== undefined;
  const findings = Array.isArray(r.findings)
    ? r.findings.map((f: unknown) => {
        if (!f || typeof f !== 'object' || Array.isArray(f)) return JSON.stringify(['non-object', f ?? null]);
        const item = f as Row;
        const actionKey = strictAction
          ? (item.action ?? null)
          : (item.action === 'open' || item.action === 'fixed' ? 'open|fixed' : (item.action ?? null));
        return JSON.stringify([
          findingId(item),
          actionKey,
          item.status ?? null,
          item.disposition ?? null,
          item.severity ?? null,
          item.blocking ?? null,
          item.gate ?? null,
          item.gate_id ?? null,
          item.reopened ?? null,
          item.is_regression ?? null,
          item.actor ?? null,
        ]);
      }).sort()
    : r.findings === undefined
      ? null
      : ['non-array', r.findings];
  return JSON.stringify([
    r.skill ?? null,
    r.via ?? null,
    r.pass ?? null,
    r.commit_full ?? r.commit ?? '',
    includeStart ? (r.review_binding?.started_at ?? r.timestamp ?? '') : null,
    r.status ?? null,
    r.completed ?? null,
    r.converged ?? null,
    r.tree ?? null,
    r.wtree ?? null,
    r.dirty ?? null,
    r.review_binding?.state ?? null,
    r.review_binding?.start_wtree ?? null,
    r.review_binding?.end_wtree ?? null,
    r.review_binding?.branch_id ?? null,
    r.review_freshness?.status ?? null,
    r.review_scope ?? null,
    r.scope ?? null,
    r.read_only ?? null,
    r.range_base ?? null,
    r.status_source ?? null,
    r.findings_file ?? null,
    r.findings_sha256 ?? null,
    r.findings_unread ?? null,
    ...ZERO_COUNTERS.map(k => r[k] ?? null),
    findings,
  ]);
}

function normalizedMetadataKey(r: Row): string | null {
  const scope = r.scope ?? null;
  const readOnly = Boolean(r.read_only);
  if (r.via !== undefined && r.via !== null && typeof r.via !== 'string') return null;
  const via = r.via ?? null;
  const rawBranchId = r.review_binding?.branch_id;
  if (rawBranchId !== undefined && rawBranchId !== null && typeof rawBranchId !== 'string') return null;
  const branchId = rawBranchId ?? null;
  const freshness = r.review_freshness?.status ?? null;
  let rangeBase: string | null = null;
  if (r.range_base !== undefined && r.range_base !== null) {
    if (typeof r.range_base !== 'string' || !RANGE_BASE_SHA.test(r.range_base.trim())) return null;
    rangeBase = r.range_base.trim().toLowerCase();
  }
  return JSON.stringify([r.review_scope, scope, readOnly, via, branchId, freshness, rangeBase]);
}

export function collapseVerifiedCleanPassRows<T extends Row>(rows: readonly T[]): T[] {
  const groups = new Map<string, number[]>();
  rows.forEach((r, idx) => {
    const commitFull = typeof r.commit_full === 'string' ? r.commit_full.toLowerCase() : '';
    const head = TREE_SHA.test(commitFull) ? commitFull : '';
    const tree = typeof r.tree === 'string' && TREE_SHA.test(r.tree) ? r.tree : '';
    if (!isPositiveInt(r.pass) || !head || !tree) return;
    const gk = JSON.stringify([r.pass, head, tree]);
    const list = groups.get(gk) ?? [];
    list.push(idx);
    groups.set(gk, list);
  });
  const drop = new Set<number>();
  const mergedAt = new Map<number, T>();
  for (const idxs of groups.values()) {
    if (idxs.length <= 1) continue;
    const groupRows = idxs.map(i => rows[i]!);
    if (!groupRows.every(isVerifiedCleanPassRow)) continue;
    const metaKeys = groupRows.map(normalizedMetadataKey);
    if (metaKeys.some(k => k === null) || metaKeys.some(k => k !== metaKeys[0])) continue;
    const mergedFindings: Row[] = [];
    for (const gr of groupRows) {
      if (Array.isArray(gr.findings)) mergedFindings.push(...gr.findings);
    }
    const lastIdx = idxs[idxs.length - 1]!;
    let base = groupRows[groupRows.length - 1]!;
    if (mergedFindings.length > 0 && base.status_source === 'derived') {
      const lastNonDerived = [...groupRows].reverse().find(gr => gr.status_source !== 'derived');
      if (lastNonDerived) base = lastNonDerived;
    }
    for (let j = 0; j < idxs.length - 1; j++) drop.add(idxs[j]!);
    mergedAt.set(lastIdx, (mergedFindings.length ? { ...base, findings: mergedFindings } : base) as T);
  }
  return rows.flatMap((r, idx) => (drop.has(idx) ? [] : [mergedAt.get(idx) ?? r]));
}
