import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { deriveReviewStatus } from './headless-artifacts';
import { resolveStateRoot } from './state-root';

export const MAX_COLLECTED_FINDINGS_BYTES = 2 * 1024 * 1024;
export const DERIVED_COUNT_KEYS = [
  'unresolved', 'issues_found', 'critical_gaps', 'findings_total', 'findings_open', 'findings_resolved',
] as const;

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const GATE_ACTIONS = new Set(['kept', 'restored', 'open']);
const DERIVED_CLOSED_DISPOSITIONS = new Set(['fixed']);
const DERIVED_CLOSED_STATUSES = new Set(['resolved', 'fixed', 'closed']);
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
  return [rec.issues_found, rec.findings_total, rec.findings_resolved]
    .some(v => v !== undefined && v !== null && Number(v) !== 0);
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
  if (isGateTaggedFinding(f)) return false;
  const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
  const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
  const st = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
  if (f.action !== undefined && !act) return false;
  if (f.disposition !== undefined && !disp) return false;
  if (f.status !== undefined && !st) return false;
  if (act && act !== 'fixed' && act !== 'auto-fixed') return false;
  if (disp && !DERIVED_CLOSED_DISPOSITIONS.has(disp)) return false;
  if (st && !DERIVED_CLOSED_STATUSES.has(st)) return false;
  return Boolean(act || disp || st);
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

export function readContainedFindingsFile(
  rawPath: string,
  allowedRoots: readonly string[],
): { ok: true; rawBuf: Buffer } | { ok: false; reason: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, reason: 'its findings_file path is empty' };
  if (trimmed.includes('\0')) return { ok: false, reason: `its findings file ${rawPath} is invalid` };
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
    fd = openSync(realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_COLLECTED_FINDINGS_BYTES) {
      return { ok: false, reason: `its findings file ${rawPath} is a symlink, non-file, or oversize` };
    }
    const rawBuf = readFileSync(fd);
    if (rawBuf.length > MAX_COLLECTED_FINDINGS_BYTES) {
      return { ok: false, reason: `its findings file ${rawPath} is a symlink, non-file, or oversize` };
    }
    return { ok: true, rawBuf };
  } catch (e: any) {
    return { ok: false, reason: `its findings file ${rawPath} is unreadable (${e.code ?? e.message})` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function allowedDerivedFindingsRoots(opts?: DerivedFindingsReadOpts): string[] {
  const cwd = opts?.cwd?.trim() || process.cwd();
  const repoRoot = opts?.repoRoot?.trim() || '';
  const stateRoot = opts?.stateRoot !== undefined ? opts.stateRoot.trim() : resolveStateRoot();
  return [
    cwd,
    ...(repoRoot && repoRoot !== cwd ? [repoRoot] : []),
    ...(stateRoot ? [stateRoot] : []),
    tmpdir(),
  ];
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

function sameJsonValue(a: unknown, b: unknown): boolean {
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

function hydratedMatchesDiskRow(inlineItem: unknown, diskItem: Record<string, any>): boolean {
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
