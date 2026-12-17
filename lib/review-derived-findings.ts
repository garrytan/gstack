import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { deriveReviewStatus, isOpenFinding } from './headless-artifacts';
import { resolveStateRoot } from './state-root';

export const MAX_COLLECTED_FINDINGS_BYTES = 2 * 1024 * 1024;
export const DERIVED_COUNT_KEYS = [
  'unresolved', 'issues_found', 'critical_gaps', 'findings_total', 'findings_open', 'findings_resolved',
] as const;

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const GATE_ACTIONS = new Set(['kept', 'restored', 'open']);
const NON_GATE_DERIVED_ACTIONS = new Set(['fixed', 'auto-fixed', 'deferred', 'noted', 'skipped', 'open']);
const DERIVED_CLOSED_DISPOSITIONS = new Set(['fixed']);
const DERIVED_CLOSED_STATUSES = new Set(['resolved', 'fixed', 'closed']);
const CANONICAL_RULABLE_DISPOSITIONS = new Set(['open', 'deferred', 'noted', 'skipped', 'accepted', 'partially_accepted', 'rejected']);
const CANONICAL_RULABLE_STATUSES = new Set(['open', 'unresolved', 'deferred', 'noted', 'skipped']);
const NON_FIXED_COMPAT_DISPOSITIONS = new Set(['deferred', 'noted', 'skipped', 'accepted', 'partially_accepted', 'rejected']);
const NON_FIXED_COMPAT_STATUSES = new Set(['deferred', 'noted', 'skipped']);
const APPROVAL_ID_RE = /^a-[0-9a-f]{12}$/;

export interface DerivedFindingsReadOpts {
  stateRoot?: string;
  cwd?: string;
  repoRoot?: string;
}

function isPlainRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isGateTaggedFinding(f: Record<string, any>): boolean {
  return (f.gate !== undefined && f.gate !== null && f.gate !== '' && f.gate !== false)
    || (f.gate_id !== undefined && f.gate_id !== null && f.gate_id !== '' && f.gate_id !== false);
}

export function isRank4Severity(severity: unknown): boolean {
  if (typeof severity !== 'string') return false;
  const norm = severity.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return norm === 'critical' || norm === 'p0';
}

export function hasNonZeroDerivedCount(rec: Record<string, any>): boolean {
  if (rec.findings_total !== 0 || rec.issues_found !== 0) return true;
  return DERIVED_COUNT_KEYS.some(key => {
    const v = rec[key];
    if (v === undefined) return false;
    return typeof v !== 'number' || !Number.isSafeInteger(v) || v !== 0;
  });
}

export function hasInvalidDerivedFindingsFileField(rec: Record<string, any>): boolean {
  return rec.status_source === 'derived' && rec.findings_file !== undefined && typeof rec.findings_file !== 'string';
}

function parseDerivedToken(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const norm = value.trim().toLowerCase();
  return norm.length > 0 ? norm : null;
}

export function isDerivedOutsideDeferredAllowed(f: Record<string, any>): boolean {
  const disp = parseDerivedToken(f.disposition);
  const st = parseDerivedToken(f.status);
  if (disp === null || st === null) return false;
  return (!disp || disp === 'deferred') && (!st || st === 'deferred');
}

export function isDerivedCanonicalRulable(f: Record<string, any>): boolean {
  if (isGateTaggedFinding(f) || f.action !== undefined) return false;
  const disp = parseDerivedToken(f.disposition);
  const st = parseDerivedToken(f.status);
  if (disp === null || st === null) return false;
  if (disp !== undefined) {
    return CANONICAL_RULABLE_DISPOSITIONS.has(disp) && (st === undefined || CANONICAL_RULABLE_STATUSES.has(st));
  }
  return st !== undefined && CANONICAL_RULABLE_STATUSES.has(st);
}

export function isDerivedContradictory(f: Record<string, any>): boolean {
  if (isGateTaggedFinding(f)) return false;
  const disp = parseDerivedToken(f.disposition);
  const st = parseDerivedToken(f.status);
  if (disp === null || st === null) return true;
  if (f.action !== undefined) {
    if (typeof f.action !== 'string' || !NON_GATE_DERIVED_ACTIONS.has(f.action)) return true;
    if (f.action === 'fixed' || f.action === 'auto-fixed') return !isDerivedBlockingResolved(f);
    if (f.action === 'open') {
      return (disp !== undefined && !CANONICAL_RULABLE_DISPOSITIONS.has(disp))
        || (st !== undefined && !CANONICAL_RULABLE_STATUSES.has(st));
    }
    const allowClosedStatus = st === 'closed' && f.blocking !== true && !isRank4Severity(f.severity);
    return (disp !== undefined && !NON_FIXED_COMPAT_DISPOSITIONS.has(disp))
      || (st !== undefined && !NON_FIXED_COMPAT_STATUSES.has(st) && !allowClosedStatus);
  }
  if (disp !== undefined && !DERIVED_CLOSED_DISPOSITIONS.has(disp) && !CANONICAL_RULABLE_DISPOSITIONS.has(disp)) return true;
  if (st !== undefined && !DERIVED_CLOSED_STATUSES.has(st) && !CANONICAL_RULABLE_STATUSES.has(st)) return true;
  if (disp !== undefined && st !== undefined) {
    return DERIVED_CLOSED_DISPOSITIONS.has(disp) !== DERIVED_CLOSED_STATUSES.has(st);
  }
  return false;
}

/**
 * Gate findings (any finding carrying a non-empty gate or gate_id tag) are stamped by the logger,
 * never by the caller: actor comes from gstack-session-kind through GSTACK_STAMP_SESSION_KIND, and
 * a session no human is watching cannot record a disposition, so its gate findings are forced to
 * action: "open". Only interactive with a non-empty string gate keeps kept/restored/open.
 */
export function stampGateFindings(findings: unknown, sessionKind: string | undefined): void {
  if (!Array.isArray(findings)) return;
  const actor = sessionKind === 'spawned' || sessionKind === 'headless' || sessionKind === 'unattended' ? sessionKind : 'interactive';
  for (const finding of findings) {
    if (!isPlainRecord(finding) || !isGateTaggedFinding(finding)) continue;
    finding.actor = actor;
    const hasStringGate = typeof finding.gate === 'string' && finding.gate.trim().length > 0;
    if (actor !== 'interactive' || !hasStringGate || !GATE_ACTIONS.has(finding.action)) finding.action = 'open';
    if (finding.action === 'open') delete finding.reason;
  }
}

export function isDerivedBlockingResolved(f: Record<string, any>): boolean {
  if (isGateTaggedFinding(f) || isOpenFinding(f)) return false;
  if (f.action !== undefined && f.action !== 'fixed' && f.action !== 'auto-fixed') return false;
  if (f.disposition !== undefined && (typeof f.disposition !== 'string' || !DERIVED_CLOSED_DISPOSITIONS.has(f.disposition))) return false;
  if (f.status !== undefined && (typeof f.status !== 'string' || !DERIVED_CLOSED_STATUSES.has(f.status))) return false;
  return f.action !== undefined || f.disposition !== undefined || f.status !== undefined;
}

function isContainedFindingsPath(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
}

function tryRealpath(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

function isWithinAllowedRoots(roots: readonly string[], candidate: string, requireRealRoots: boolean): boolean {
  for (const root of roots) {
    if (!requireRealRoots && isContainedFindingsPath(root, candidate)) return true;
    const realRoot = tryRealpath(root);
    if (realRoot && isContainedFindingsPath(realRoot, candidate)) return true;
  }
  return false;
}

export function parseJsonlBuffer(rawBuf: Buffer): { rows: Record<string, any>[]; malformed: boolean } {
  const rows: Record<string, any>[] = [];
  const lines = rawBuf.toString('utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    if (line.trim() === '') return { rows: [], malformed: true };
    try {
      const parsed = JSON.parse(line);
      if (!isPlainRecord(parsed)) return { rows: [], malformed: true };
      rows.push(parsed);
    } catch {
      return { rows: [], malformed: true };
    }
  }
  return { rows, malformed: false };
}

function readFdBounded(fd: number, maxBytes: number): Buffer | null {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(64 * 1024);
  while (true) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) return null;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

export function readContainedFindingsFile(
  rawPath: string,
  allowedRoots: readonly string[],
): { ok: true; rawBuf: Buffer } | { ok: false; reason: string } {
  if (/[\x00-\x1f\x7f]/.test(rawPath)) return { ok: false, reason: `its findings file ${JSON.stringify(rawPath)} is invalid` };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, reason: 'its findings_file path is empty' };
  if (!allowedRoots.length) return { ok: false, reason: 'its findings_file allowed roots are empty' };
  const isAbs = isAbsolute(trimmed);
  const filePath = isAbs ? resolve(trimmed) : resolve(allowedRoots[0]!, trimmed);
  const roots = isAbs ? allowedRoots : [allowedRoots[0]!];
  if (!isWithinAllowedRoots(roots, filePath, false)) {
    return { ok: false, reason: `its findings file ${rawPath} escapes allowed roots` };
  }
  let st;
  try { st = lstatSync(filePath); }
  catch (e: any) { return { ok: false, reason: `its findings file ${rawPath} is unreadable (${e.code ?? e.message})` }; }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_COLLECTED_FINDINGS_BYTES) {
    return { ok: false, reason: `its findings file ${rawPath} is a symlink, non-file, or oversize` };
  }
  let realPath: string;
  try {
    realPath = realpathSync(filePath);
  } catch (e: any) {
    return { ok: false, reason: `its findings file ${rawPath} is unreadable (${e.code ?? e.message})` };
  }
  if (!isWithinAllowedRoots(roots, realPath, true)) {
    return { ok: false, reason: `its findings file ${rawPath} escapes allowed roots` };
  }
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(realPath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_COLLECTED_FINDINGS_BYTES || fst.dev !== st.dev || fst.ino !== st.ino) {
      return { ok: false, reason: `its findings file ${rawPath} is a symlink, non-file, or oversize` };
    }
    const rawBuf = readFdBounded(fd, MAX_COLLECTED_FINDINGS_BYTES);
    if (!rawBuf) {
      return { ok: false, reason: `its findings file ${rawPath} is a symlink, non-file, or oversize` };
    }
    return { ok: true, rawBuf };
  } catch (e: any) {
    return { ok: false, reason: `its findings file ${rawPath} is unreadable (${e.code ?? e.message})` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function normalizeAllowedRoot(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (process.platform === 'win32') {
    const m = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(trimmed);
    if (m) return `${m[1]!.toUpperCase()}:/${m[2] ?? ''}`;
  }
  return trimmed;
}

export function allowedDerivedFindingsRoots(opts?: DerivedFindingsReadOpts): string[] {
  const cwd = normalizeAllowedRoot(opts?.cwd ?? '') || process.cwd();
  const repoRoot = normalizeAllowedRoot(opts?.repoRoot ?? '');
  const stateRoot = opts?.stateRoot !== undefined
    ? normalizeAllowedRoot(opts.stateRoot)
    : normalizeAllowedRoot(resolveStateRoot());
  return [
    cwd,
    ...(repoRoot && repoRoot !== cwd ? [repoRoot] : []),
    ...(stateRoot ? [stateRoot] : []),
    tmpdir(),
  ];
}

const BORROWED_DERIVED_FROM = /^the pass ([^ ]+) review row \((.+)\)$/;

export function isBorrowedDerivedFromString(value: unknown): boolean {
  return typeof value === 'string' && BORROWED_DERIVED_FROM.test(value);
}

export function findBorrowedDerivedSource(
  row: Record<string, any>,
  allRows: readonly Record<string, any>[],
): { borrowed: false } | { borrowed: true; source?: Record<string, any>; findingsFile: string } {
  if (row.status_source === 'derived' || typeof row.findings_from !== 'string') return { borrowed: false };
  const m = BORROWED_DERIVED_FROM.exec(row.findings_from);
  if (!m) return { borrowed: false };
  const [, passStr, filePath] = m;
  for (let i = allRows.length - 1; i >= 0; i--) {
    const r = allRows[i];
    if (!r || r.skill !== 'review' || r.status_source !== 'derived' || r.findings_file !== filePath) continue;
    if (r.via !== row.via || String(r.pass) !== passStr) continue;
    if (typeof row.commit_full === 'string' && typeof r.commit_full === 'string' && r.commit_full !== row.commit_full) continue;
    if (typeof row.review_binding?.end_wtree === 'string' && typeof r.review_binding?.end_wtree === 'string' &&
        r.review_binding.end_wtree !== row.review_binding.end_wtree) continue;
    return { borrowed: true, source: r, findingsFile: filePath! };
  }
  return { borrowed: true, findingsFile: filePath! };
}

export function loadVerifiedDerivedFindings(
  rec: Record<string, any>,
  opts?: DerivedFindingsReadOpts,
): { ok: true; rows: Record<string, any>[] } | { ok: false; reason: string } {
  if (typeof rec.findings_file !== 'string') {
    return { ok: false, reason: 'its findings_file path is empty' };
  }
  const loaded = readContainedFindingsFile(rec.findings_file, allowedDerivedFindingsRoots(opts));
  if (!loaded.ok) return loaded;
  const parsed = parseJsonlBuffer(loaded.rawBuf);
  stampGateFindings(parsed.rows, 'unattended');
  const derived: Record<string, any> = deriveReviewStatus(parsed.rows);
  const countMismatch = rec.status !== derived.status ||
    DERIVED_COUNT_KEYS.some(key => rec[key] !== undefined && rec[key] !== derived[key]);
  if (parsed.malformed || countMismatch) {
    return {
      ok: false,
      reason: `its findings file ${rec.findings_file} no longer holds what the row recorded (${parsed.malformed ? 'malformed' : `${derived.findings_open} open of ${derived.findings_total} now, ${rec.findings_open} of ${rec.findings_total} logged`})`,
    };
  }
  if (rec.findings_sha256 !== undefined) {
    if (typeof rec.findings_sha256 !== 'string' || !SHA256_HEX.test(rec.findings_sha256.trim())) {
      return { ok: false, reason: `its findings file ${rec.findings_file} has an invalid findings_sha256 digest` };
    }
    const digest = createHash('sha256').update(loaded.rawBuf).digest('hex');
    if (digest !== rec.findings_sha256.trim().toLowerCase()) {
      return { ok: false, reason: `its findings file ${rec.findings_file} digest mismatch` };
    }
  }
  return { ok: true, rows: parsed.rows };
}

export function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJsonValue(v, b[i]));
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
  const ka = Object.keys(a).filter(k => a[k] !== undefined);
  const kb = Object.keys(b).filter(k => b[k] !== undefined);
  return ka.length === kb.length
    && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && sameJsonValue(a[k], b[k]));
}

export function hydratedMatchesDiskRow(inlineItem: unknown, diskItem: Record<string, any>): boolean {
  if (!isPlainRecord(inlineItem) || !isPlainRecord(diskItem)) return false;
  const stripDispOk = (inlineItem.disposition === undefined || sameJsonValue(inlineItem.disposition, diskItem.disposition)) && (() => {
    const ki = Object.keys(inlineItem).filter(k => k !== 'disposition' && inlineItem[k] !== undefined);
    const kd = Object.keys(diskItem).filter(k => k !== 'disposition' && diskItem[k] !== undefined);
    return ki.length === kd.length
      && ki.every(k => Object.prototype.hasOwnProperty.call(diskItem, k) && sameJsonValue(inlineItem[k], diskItem[k]));
  })();
  if (stripDispOk) return true;
  if (typeof diskItem.gate === 'string' && diskItem.gate.trim().length > 0 &&
      inlineItem.action === 'kept' &&
      typeof inlineItem.disposition === 'string' && APPROVAL_ID_RE.test(inlineItem.disposition) &&
      typeof inlineItem.reason === 'string' && inlineItem.reason.startsWith(`owner disposition ${inlineItem.disposition}: `)) {
    const skip = new Set(['action', 'reason', 'disposition']);
    const ki = Object.keys(inlineItem).filter(k => !skip.has(k) && inlineItem[k] !== undefined);
    const kd = Object.keys(diskItem).filter(k => !skip.has(k) && diskItem[k] !== undefined);
    return ki.length === kd.length
      && ki.every(k => Object.prototype.hasOwnProperty.call(diskItem, k) && sameJsonValue(inlineItem[k], diskItem[k]));
  }
  return false;
}

export function hydratedMatchesDiskRows(inline: readonly unknown[], disk: readonly Record<string, any>[]): boolean {
  return inline.length === disk.length && disk.every((diskRow, idx) => hydratedMatchesDiskRow(inline[idx], diskRow));
}
