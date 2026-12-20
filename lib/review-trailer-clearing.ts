/**
 * review-trailer-clearing: when an open blocker closes without an owner ruling (#4597, docs/review-policy.md#what-closes-a-finding).
 * A later complete full review of the branch read it clean after a fix commit that either carries the finding's Review-Finding trailer
 * (clearByTrailer, cleared_by_trailer) or, with no trailer, changed the finding's file after the finding was raised (clearByReview,
 * cleared_by_review); gstack-ship-receipt write closes exactly those blockers and records them. Every
 * input is a record gstack's tools wrote (the review log and the branch's commits); the agent's --review-loop file only lists
 * which blockers are open.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey } from './approval-record';
import { isAuthoritativeForChannel } from './lab-provenance';
import { spawnSync } from './spawn-sync';
import { dispositionedOn, gateKey, readGateDispositions, ruledOn, type GateDisposition } from './gate-dispositions';
import { deriveReviewStatus, isOpenFinding, readJsonl } from './headless-artifacts';
import { isPathExcludedByManifests } from './review-clean-row-dedupe';
import type { Manifest } from './review-pass';
import { parsePassQualifiedLedgerId, rowFindingMatchesOpenId } from './review-ledger-id';
import { isVerifiedOutsideDeferred, prOutsideDiffChecker } from './review-outside-defer';
import { parseFixTrailers, rowTime } from './review-scope';
import { readRuledNotes, traceFinding, type RuledNote } from './ruled-notes';
import { isSecurityFinding, SECURITY_CATEGORIES } from './security-findings';
import { resolveStateRoot } from './state-root';

type Row = Record<string, any>;
type OutsideDiffProvider = () => ((path: string) => boolean) | undefined;
type RuledResolver = (items: readonly Row[]) => ReadonlySet<string>;
type VerifiedGates = {
  verified: ReadonlyMap<string, GateDisposition>;
  display: ReadonlyMap<string, readonly GateDisposition[]>;
};
type GateResolver = (items: readonly Row[]) => VerifiedGates | undefined;
/** One entry of the loop summary's `open` list: a ledger id or fingerprint, or both. */
export type OpenBlocker = string | { id: string; fingerprint: string };
export interface TrailerClearing { id: string; commit: string; review: string }

const SHA = /^[0-9a-f]{40}$/i;
const HEX_COMMIT = /^[0-9a-f]{7,64}$/i;
const VOICE_SKILLS = new Set(['adversarial-review', 'codex-review', 'edge-case-audit']);
const LATE_DEFER_SKILL = 'review-late-defer';
const CLEAN_STATUS = new Set(['clean', 'passed']);
const CLOSED_ACTIONS = new Set(['fixed', 'auto-fixed']);
const BELOW_FLOOR_ACTIONS = new Set(['noted', 'deferred', 'skipped', 'kept']);
const RULABLE_ACTIONS = new Set(['open', 'skipped', 'noted', 'deferred']);
const CLOSED_DERIVED = new Set(['fixed', 'auto-fixed', 'resolved', 'closed']);
const DERIVED_COMPARE_KEYS = ['status', 'unresolved', 'issues_found', 'critical_gaps', 'findings_total', 'findings_open', 'findings_resolved'] as const;
const SECURITY_CATS = new Set(SECURITY_CATEGORIES.map(c => c.toLowerCase()));
const OPAQUE_SECURITY_HASH_ID = /^sf-[0-9a-f]{12}$/;
const OPAQUE_PASS_DIR = /^(?:p[1-9]\d*(?:-voices)?|fc\d*|fix-check)$/;
const OPAQUE_READER_ROLE = '(?:specialist-batched|specialist|red-team|cross-cutting|adversarial-native|outside-voice|fix-check|targeted|audit)';
const OPAQUE_BARE_READER_ID = new RegExp(`^${OPAQUE_READER_ROLE}(?:\\/[a-z0-9][a-z0-9_-]*)?(?:#[1-9]\\d*(?:\\/[1-9]\\d*)?)?#(?:[1-9]\\d*\\.)?v?[1-9]\\d*$`);

const git = (repoRoot: string, args: string[], input?: string) => {
  const r = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', input, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout ?? '' : null;
};
const resolveRepoRoot = (cwd: string): string | null => {
  const root = git(cwd, ['rev-parse', '--show-toplevel'])?.trim() ?? '';
  return root.length > 0 ? root : null;
};
const safeBaseRef = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (!s || s.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(s) || s.includes('..')) return undefined;
  const afterOrigin = s.startsWith('origin/') ? s.slice('origin/'.length) : s;
  if (!afterOrigin || afterOrigin.startsWith('-')) return undefined;
  return s;
};
const ancestor = (repoRoot: string, a: string, d: string) =>
  a.toLowerCase() === d.toLowerCase() || git(repoRoot, ['merge-base', '--is-ancestor', '--end-of-options', a, d]) !== null;
const strictlyNotAncestor = (repoRoot: string, a: string, d: string): boolean =>
  a.toLowerCase() !== d.toLowerCase()
  && spawnSync('git', ['merge-base', '--is-ancestor', '--end-of-options', a, d], { cwd: repoRoot, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }).status === 1;
const fileUnchanged = (repoRoot: string, from: string, to: string, file: string): boolean =>
  from.toLowerCase() === to.toLowerCase()
  || git(repoRoot, ['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', '--no-textconv', '--end-of-options', from, to, '--', file]) !== null;
const treeOf = (repoRoot: string, c: string) =>
  git(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${c}^{tree}`])?.trim().toLowerCase();
const commitTouchedFiles = (repoRoot: string, commit: string): string[] | null => {
  const out = git(repoRoot, ['-c', 'core.quotePath=false', 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--no-renames', '--root', '--end-of-options', commit]);
  return out === null ? null : out.split('\0').filter(Boolean);
};
const diffFilesBetween = (repoRoot: string, from: string, to: string): string[] | null => {
  if (from.toLowerCase() === to.toLowerCase()) return [];
  const out = git(repoRoot, ['-c', 'core.quotePath=false', 'diff', '--name-only', '-z', '--no-renames', '--end-of-options', from, to]);
  return out === null ? null : out.split('\0').filter(Boolean);
};
const guardedFilesUnchanged = (
  repoRoot: string,
  newest: string,
  reviewCommit: string,
  head: string,
  guardedPaths: ReadonlySet<string>,
): boolean => {
  if (reviewCommit.toLowerCase() === head.toLowerCase()) return true;
  const rangeFiles = diffFilesBetween(repoRoot, newest, reviewCommit);
  if (rangeFiles === null) return false;
  const allGuarded = new Set<string>([...guardedPaths, ...rangeFiles]);
  if (allGuarded.size === 0) return false;
  return [...allGuarded].every(file => fileUnchanged(repoRoot, reviewCommit, head, file));
};
const findingsOf = (r: Row): Row[] => (Array.isArray(r?.findings) ? r.findings.filter((f: unknown) => !!f && typeof f === 'object' && !Array.isArray(f)) : []);
const nameOf = (b: OpenBlocker) => (typeof b === 'string' ? b : b.id);
const isRank4 = (s: unknown): boolean => typeof s === 'string' && /^(?:critical|p0)$/i.test(s.trim().replace(/^\[|\]$/g, ''));
const isKnownBelowFloorSeverity = (s: unknown): boolean =>
  typeof s === 'string' && /^(?:high|medium|p2|informational|low|p3|investigate)$/i.test(s.trim().replace(/^\[|\]$/g, ''));
const isNonBlockingAllowedSeverity = (s: unknown): boolean =>
  s === undefined || isKnownBelowFloorSeverity(s)
  || (typeof s === 'string' && /^(?:p1|fixable)$/i.test(s.trim().replace(/^\[|\]$/g, '')));
const isZeroCount = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && v === 0);
const isNonNegFinite = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
const isGateFinding = (f: Row): boolean =>
  (f.gate !== undefined && f.gate !== null && f.gate !== '' && f.gate !== false)
  || (f.gate_id !== undefined && f.gate_id !== null && f.gate_id !== '' && f.gate_id !== false);

function cleanRepoPath(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed || trimmed !== v) return undefined;
  const p = trimmed.replace(/^\.\//, '');
  if (!p || p === '?' || /^[A-Za-z]:|[\\\x00-\x1f\x7f]/.test(p)) return undefined;
  if (p.split('/').some(seg => !seg || seg === '.' || seg === '..' || seg === '.git')) return undefined;
  return p;
}

function extractFingerprintPath(fp: unknown): string | undefined {
  if (typeof fp !== 'string' || fp.startsWith('shared-libs:')) return undefined;
  const m = /^(.+):\d*:[^:\s]+$/.exec(fp);
  return m ? cleanRepoPath(m[1]) : undefined;
}

function collectFindingPaths(fp: string, raised: ReadonlyArray<{ f: Row }>): string[] {
  const paths = new Set<string>();
  const add = (p: string | undefined) => { if (p) paths.add(p); };
  add(extractFingerprintPath(fp));
  for (const { f } of raised) {
    add(extractFingerprintPath(f.fingerprint));
    add(cleanRepoPath(f.path));
    if (f.cause && typeof f.cause === 'object') add(cleanRepoPath((f.cause as Row).path));
  }
  return [...paths];
}

function makeOutsideDiffFactory(repoRoot: string, baseRef: string, head: string): (commit?: string) => ((path: string) => boolean) | undefined {
  const cache = new Map<string, ((path: string) => boolean) | undefined>();
  return (commit?: string) => {
    const key = commit === undefined ? '__head__' : 'c:' + commit.toLowerCase();
    if (!cache.has(key)) cache.set(key, prOutsideDiffChecker(repoRoot, baseRef, commit, head));
    return cache.get(key);
  };
}

/** Strict opaque security ledger ID check: accepts only reader finding IDs or sf- hashes, never file paths. */
function isOpaqueSecurityLedgerId(id: string): boolean {
  if (OPAQUE_SECURITY_HASH_ID.test(id)) return true;
  const parsed = parsePassQualifiedLedgerId(id);
  if (parsed) return OPAQUE_PASS_DIR.test(parsed.passDir) && OPAQUE_BARE_READER_ID.test(parsed.bareId);
  return OPAQUE_BARE_READER_ID.test(id);
}

function isSecurityRaiser(v: unknown): boolean {
  if (typeof v !== 'string' || v.includes(':') || v.includes('.')) return false;
  const norm = v.trim().replace(/#.*$/, '').toLowerCase().replace(/[\s_]+/g, '-');
  return norm.length > 0 && norm.split('/').some(seg => SECURITY_CATS.has(seg));
}

export function isSecurityLedgerId(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (OPAQUE_SECURITY_HASH_ID.test(trimmed)) return true;
  if (!trimmed.includes('#') || trimmed.includes(':')) return false;
  const parsed = parsePassQualifiedLedgerId(trimmed);
  const effective = parsed && OPAQUE_PASS_DIR.test(parsed.passDir) ? parsed.bareId : trimmed;
  const prefix = effective.split('#')[0] ?? '';
  return prefix.split('/').some(seg => SECURITY_CATS.has(seg.trim().toLowerCase().replace(/[\s_]+/g, '-')));
}

export const isSecurityClassFinding = (f: Row): boolean =>
  isSecurityFinding(f) || isSecurityRaiser(f.raised_by) || isSecurityLedgerId(f.ledger_id);

const parseFindingToken = (v: unknown): string | null => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return null;
  const trimmed = v.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
};

const loadLiveRulings = (repoRoot: string, head: string): readonly RuledNote[] => {
  try {
    return readRuledNotes(repoRoot).filter(n => SHA.test(n.head) && ancestor(repoRoot, n.head, head));
  } catch {
    return [];
  }
};

function hasPossibleApprovalsStore(repoRoot: string): boolean {
  if (process.env.GSTACK_APPROVALS_DIR && fs.existsSync(process.env.GSTACK_APPROVALS_DIR)) return true;
  if (process.env.GSTACK_CAPY === '1' && process.env.GSTACK_APPROVALS_MIRROR !== '0') return true;
  const projectsDir = path.join(resolveStateRoot(process.env), 'projects');
  if (!fs.existsSync(projectsDir)) return false;
  const branch = git(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD'])?.trim() ?? '';
  if (!branch) return false;
  const target = `${branchKey(branch)}.jsonl`;
  try {
    return fs.readdirSync(projectsDir).some(ent => fs.existsSync(path.join(projectsDir, ent, 'approvals', target)));
  } catch {
    return true;
  }
}

const loadLiveGateDispositions = (repoRoot: string, head: string, rows: readonly Row[]): readonly GateDisposition[] => {
  const mayHaveGate = rows.some(r => r && (r.status_source === 'derived' || findingsOf(r).some(isGateFinding)));
  if (!mayHaveGate || !hasPossibleApprovalsStore(repoRoot)) return [];
  try {
    return readGateDispositions(repoRoot).filter(d => SHA.test(d.head) && ancestor(repoRoot, d.head, head));
  } catch {
    return [];
  }
};

function buildVerifiedGates(exact: readonly GateDisposition[], ranged: readonly GateDisposition[]): VerifiedGates | undefined {
  if (!exact.length) return undefined;
  const verified = new Map(exact.map(d => [gateKey(d.finding, d.gate_id), d]));
  const display = new Map<string, GateDisposition[]>();
  for (const d of [...exact, ...ranged]) {
    const key = gateKey(d.finding, d.gate_id);
    if (!verified.has(key)) continue;
    const list = display.get(key) ?? [];
    list.push(d);
    display.set(key, list);
  }
  return { verified, display };
}

const isNonBlockingInformationalNote = (f: Row): boolean =>
  typeof f.severity === 'string' && f.severity.trim().toLowerCase() === 'informational'
  && (f.action === 'skipped' || f.action === 'noted')
  && f.blocking !== true && !isGateFinding(f)
  && f.disposition === undefined && f.status === undefined;

function isRuledByOwner(f: Row, ruledFps?: ReadonlySet<string>, derived = false): boolean {
  if (!ruledFps?.size || isGateFinding(f) || typeof f.fingerprint !== 'string' || !ruledFps.has(f.fingerprint)) return false;
  const act = parseFindingToken(f.action);
  const disp = parseFindingToken(f.disposition);
  const st = parseFindingToken(f.status);
  if (act === null || disp === null || st === null) return false;
  if (act) return RULABLE_ACTIONS.has(act) && (!disp || disp === 'open' || BELOW_FLOOR_ACTIONS.has(disp)) && (!st || st === 'open');
  return derived && (((disp === 'open' || BELOW_FLOOR_ACTIONS.has(disp)) && (!st || st === 'open')) || (!disp && st === 'open'));
}

/** Pure inline open-finding check (keeps this module leaf-only, zero branch-review-starts import). */
function isOpenFindingItem(
  f: Row,
  verifiedGates?: VerifiedGates,
  getOutsideDiff?: OutsideDiffProvider,
  derived = false,
  ruledFps?: ReadonlySet<string>,
): boolean {
  const act = parseFindingToken(f.action);
  const disp = parseFindingToken(f.disposition);
  const st = parseFindingToken(f.status);
  if (act === null || disp === null || st === null) return true;
  if (f.blocking !== undefined && f.blocking !== null && typeof f.blocking !== 'boolean') return true;
  if (isGateFinding(f)) {
    if (act === 'restored' && typeof f.gate === 'string' && f.gate.trim().length > 0 && f.actor === 'interactive'
      && (!disp || CLOSED_DERIVED.has(disp)) && (!st || CLOSED_DERIVED.has(st))) return false;
    const key = typeof f.gate === 'string' && f.gate.trim().length > 0
      && typeof f.fingerprint === 'string' && typeof f.gate_id === 'string' && f.gate_id.trim().length > 0
      ? gateKey(f.fingerprint, f.gate_id)
      : undefined;
    const verified = key ? verifiedGates?.verified.get(key) : undefined;
    const allowedDisps = verified ? (verifiedGates?.display.get(key!) ?? [verified]) : [];
    if (verified && (act === 'open' || (act === 'kept' && f.actor !== 'interactive'))
      && (!disp || disp === 'open' || CLOSED_DERIVED.has(disp) || allowedDisps.some(d => f.disposition === d.approval))
      && (!st || st === 'open' || CLOSED_DERIVED.has(st))) return false;
    return true;
  }
  if (isRuledByOwner(f, ruledFps, derived)) return false;
  if (act === 'open' || disp === 'open' || st === 'open') return true;
  if (f.action === 'deferred' && f.locus === 'outside' && f.scope === 'defer'
    && (!disp || disp === 'deferred') && (!st || st === 'deferred') && getOutsideDiff) {
    if (isVerifiedOutsideDeferred(f, getOutsideDiff())) return false;
  }
  if (derived && isOpenFinding(f) && !isNonBlockingInformationalNote(f)) return true;
  const belowFloor = (f.blocking === false && isNonBlockingAllowedSeverity(f.severity))
    || (f.blocking !== true && isKnownBelowFloorSeverity(f.severity));
  if (!act && !disp && !st) return true;
  if (!derived && !act && !belowFloor) return true;
  if (act && !CLOSED_ACTIONS.has(act) && !(BELOW_FLOOR_ACTIONS.has(act) && belowFloor)) return true;
  if (disp && !CLOSED_DERIVED.has(disp) && !(BELOW_FLOOR_ACTIONS.has(disp) && belowFloor)) return true;
  if (st && !CLOSED_DERIVED.has(st)) return true;
  return false;
}

function hasNumericUnfixedFindings(r: Row): boolean {
  if (typeof r.findings !== 'number') return false;
  if (r.skill !== 'codex-review') return true;
  if (!Number.isFinite(r.findings) || r.findings < 0) return true;
  if (!isNonNegFinite(r.findings_fixed)) return true;
  if (r.findings === 0) return false;
  if (r.findings_fixed === undefined || r.findings_fixed === null) return true;
  return r.findings > r.findings_fixed;
}

const isPlainRecord = (v: unknown): v is Row =>
  !!v && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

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

function hydratedMatchesDiskRow(inlineItem: Row, diskItem: Row): boolean {
  if (!isPlainRecord(inlineItem) || !isPlainRecord(diskItem)) return false;
  if (inlineItem.disposition !== undefined && !sameJsonValue(inlineItem.disposition, diskItem.disposition)) return false;
  const ki = Object.keys(inlineItem).filter(k => k !== 'disposition' && inlineItem[k] !== undefined);
  const kd = Object.keys(diskItem).filter(k => k !== 'disposition' && diskItem[k] !== undefined);
  return ki.length === kd.length
    && ki.every(k => Object.prototype.hasOwnProperty.call(diskItem, k) && sameJsonValue(inlineItem[k], diskItem[k]));
}

function hydratedMatchesStampedRow(inlineItem: Row, stampedItem: Row, verifiedGates?: VerifiedGates): boolean {
  if (hydratedMatchesDiskRow(inlineItem, stampedItem)) return true;
  if (typeof stampedItem.gate === 'string' && stampedItem.gate.length > 0
    && typeof stampedItem.fingerprint === 'string' && typeof stampedItem.gate_id === 'string') {
    const key = gateKey(stampedItem.fingerprint, stampedItem.gate_id);
    const verified = verifiedGates?.verified.get(key);
    if (verified) {
      const candidates = verifiedGates?.display.get(key) ?? [verified];
      return candidates.some(d => sameJsonValue(inlineItem, {
        ...stampedItem,
        action: 'kept',
        reason: `owner disposition ${d.approval}: ${d.reason}`,
        disposition: d.approval,
      }));
    }
  }
  return false;
}

/** Fail-closed verification of a derived --findings file so autoplan dispositions cannot mask unfixed blockers. */
function derivedFindingsOpenOrUnreadable(
  r: Row,
  getOutsideDiff?: OutsideDiffProvider,
  resolveRuledFps?: RuledResolver,
  resolveGateDisps?: GateResolver,
  hydratedInline?: readonly Row[],
): boolean {
  if (typeof r.findings_file !== 'string' || !r.findings_file.trim()) return true;
  let read: ReturnType<typeof readJsonl>;
  try { read = readJsonl(r.findings_file); }
  catch { return true; }
  if (read.errors.length > 0) return true;
  const rows = read.rows.filter((f): f is Row => !!f && typeof f === 'object' && !Array.isArray(f));
  if (rows.length !== read.rows.length) return true;
  const stamped = rows.map(f => {
    if (!isGateFinding(f)) return f;
    if (typeof f.gate === 'string' && f.gate.length > 0) {
      const copy: Row = { ...f, actor: 'unattended', action: 'open' };
      delete copy.reason;
      return copy;
    }
    return { ...f, action: 'open' };
  });
  const derived = deriveReviewStatus(stamped);
  for (const key of DERIVED_COMPARE_KEYS) {
    if (r[key] !== undefined && r[key] !== null && r[key] !== derived[key]) return true;
  }
  if (typeof r.critical === 'number' && r.critical > stamped.filter(f => isRank4(f.severity)).length) return true;
  const verifiedGates = resolveGateDisps?.(stamped);
  if (hydratedInline !== undefined) {
    if (hydratedInline.length !== stamped.length
      || !stamped.every((stampedRow, i) => hydratedMatchesStampedRow(hydratedInline[i]!, stampedRow, verifiedGates))) return true;
  }
  const ruledFps = resolveRuledFps?.(stamped);
  if (stamped.some(f => isOpenFindingItem(f, verifiedGates, getOutsideDiff, true, ruledFps))) return true;
  const hasClearedOpen = stamped.some(f => isOpenFinding(f) && (!isNonBlockingInformationalNote(f) || isRuledByOwner(f, ruledFps, true)));
  if ((derived.status !== 'clean' || derived.findings_open > 0) && !hasClearedOpen) return true;
  return false;
}

function rowHasOpenBlocker(
  r: Row,
  getOutsideDiff?: OutsideDiffProvider,
  resolveRuledFps?: RuledResolver,
  resolveGateDisps?: GateResolver,
): boolean {
  if (r.findings_unread) return true;
  if (r.findings !== undefined && r.findings !== null && typeof r.findings !== 'number' && !Array.isArray(r.findings)) return true;
  if (Array.isArray(r.findings) && r.findings.some((f: unknown) => !f || typeof f !== 'object' || Array.isArray(f))) return true;
  const findings = findingsOf(r);
  const ownFindings = typeof r.findings_from === 'string' ? [] : findings;
  const isDerived = r.status_source === 'derived';
  if (!isNonNegFinite(r.findings_open)) return true;
  if (hasNumericUnfixedFindings(r)) return true;
  for (const v of [r.issues_found, r.critical, r.findings_total, r.findings_resolved, r.unresolved, r.critical_gaps, r.findings_fixed]) {
    if (!isNonNegFinite(v)) return true;
  }
  if (isDerived) {
    if (r.findings_total === 0 && findings.length > 0) return true;
    const hydratedFromFile = Array.isArray(r.findings)
      && typeof r.findings_from === 'string'
      && typeof r.findings_file === 'string'
      && r.findings_from === r.findings_file;
    if (findings.length > 0 && !hydratedFromFile) {
      const inlineRuled = typeof r.findings_from === 'string' ? undefined : resolveRuledFps?.(findings);
      const inlineGates = typeof r.findings_from === 'string' ? undefined : resolveGateDisps?.(findings);
      if (findings.some(f => isOpenFindingItem(f, inlineGates, getOutsideDiff, false, inlineRuled))) return true;
    }
    return derivedFindingsOpenOrUnreadable(r, getOutsideDiff, resolveRuledFps, resolveGateDisps, hydratedFromFile ? findings : undefined);
  }
  const ruledFps = ownFindings.length > 0 ? resolveRuledFps?.(ownFindings) : undefined;
  const verifiedGates = ownFindings.length > 0 ? resolveGateDisps?.(ownFindings) : undefined;
  if (findings.some(f => isOpenFindingItem(f, verifiedGates, getOutsideDiff, false, ruledFps))) return true;
  const approvedItems = (ruledFps?.size || verifiedGates?.verified.size)
    ? ownFindings.filter(f =>
      isOpenFindingItem(f, undefined, getOutsideDiff, false, undefined)
      && !isOpenFindingItem(f, verifiedGates, getOutsideDiff, false, ruledFps))
    : [];
  const approvedCount = approvedItems.length;
  const approvedCritCount = approvedItems.filter(f => isRank4(f.severity)).length;
  if (typeof r.findings_open === 'number' && r.findings_open > approvedCount) return true;
  if (Number(r.unresolved ?? 0) > approvedCount || Number(r.critical_gaps ?? 0) > approvedCritCount) return true;
  const st = typeof r.status === 'string' ? r.status.trim().toLowerCase() : '';
  if (st === 'issues_open' && approvedCount === 0) return true;
  if (typeof r.findings === 'number') {
    if (typeof r.critical === 'number' && r.critical > 0) return true;
    const fixed = typeof r.findings_fixed === 'number' ? Math.min(r.findings_fixed, r.findings) : 0;
    if (typeof r.issues_found === 'number' && r.issues_found > fixed) return true;
  } else {
    if (typeof r.issues_found === 'number' && r.issues_found > ownFindings.length) return true;
    if (typeof r.critical === 'number' && r.critical > ownFindings.filter(f => isRank4(f.severity)).length) return true;
  }
  if (st === 'issues_found' && ownFindings.length === 0) return true;
  return false;
}

/** True when any sibling voice/late-defer row at `review` or any review/review-fix-check/voice/late-defer row on `review.commit_full..head` left open blockers. */
function hasOpenRowAtOrAfterReview(
  repoRoot: string,
  rows: readonly Row[],
  review: Row,
  reviewIdx: number,
  head: string,
  outsideCheckerFor?: (commit?: string) => ((path: string) => boolean) | undefined,
  liveRulings: readonly RuledNote[] = [],
  liveGateDispositions: readonly GateDisposition[] = [],
  resolveRef: (raw: unknown) => string | null = makeCommitRefResolver(repoRoot),
): boolean {
  const reviewCommit = String(review.commit_full).toLowerCase();
  const reviewTree = typeof review.tree === 'string' ? review.tree.toLowerCase() : '';
  const headLower = head.toLowerCase();
  const reviewAllowsOutside = review.review_scope === undefined || review.review_scope === 'frozen';
  const treeCache = new Map<string, string>();
  const cachedTree = (c: string): string => {
    if (!treeCache.has(c)) treeCache.set(c, treeOf(repoRoot, c) ?? '');
    return treeCache.get(c)!;
  };
  const headTree = cachedTree(headLower);
  const resolveRowCommit = (r: Row): string | null => {
    if (r.commit_full !== undefined && r.commit_full !== null) {
      return typeof r.commit_full === 'string' && SHA.test(r.commit_full) ? resolveRef(r.commit_full) : null;
    }
    return typeof r.commit === 'string' && HEX_COMMIT.test(r.commit) ? resolveRef(r.commit) : null;
  };
  const resolveRowTree = (r: Row, commit: string | null): string => {
    if (typeof r.tree === 'string' && SHA.test(r.tree.trim())) return r.tree.trim().toLowerCase();
    if (typeof r.review_binding?.end_wtree === 'string' && SHA.test(r.review_binding.end_wtree.trim())) return r.review_binding.end_wtree.trim().toLowerCase();
    return commit ? cachedTree(commit) : '';
  };
  const t = rowTime(review);
  return rows.some((other, idx) => {
    if (!other || other === review || other.via !== 'ship' || !isAuthoritativeForChannel(other)) return false;
    const skill = String(other.skill ?? '');
    const isVoiceOrLateDefer = VOICE_SKILLS.has(skill) || skill === LATE_DEFER_SKILL;
    const isReviewOrFixCheck = skill === 'review' || skill === 'review-fix-check';
    if (!isVoiceOrLateDefer && !isReviewOrFixCheck) return false;
    const c = resolveRowCommit(other);
    const tc = resolveRowTree(other, c);
    const boundTime = typeof other.review_binding?.started_at === 'string' ? Date.parse(other.review_binding.started_at) : NaN;
    const lt = rowTime(other);
    const isLater = Number.isFinite(boundTime) && Number.isFinite(t)
      ? (boundTime > t || (boundTime === t && idx > reviewIdx))
      : (idx > reviewIdx || (Number.isFinite(lt) && Number.isFinite(t) && lt > t));
    const samePoint = Boolean((c && c === reviewCommit) || (reviewTree && tc === reviewTree));
    const strictDescendant = Boolean(c && c !== reviewCommit && ancestor(repoRoot, reviewCommit, c) && ancestor(repoRoot, c, headLower));
    const matchesHeadTree = Boolean(headTree && tc === headTree && (!c || isLater));
    const unanchoredLater = Boolean(!c && isLater);
    if (!samePoint && !strictDescendant && !matchesHeadTree && !unanchoredLater) return false;
    if (isReviewOrFixCheck && !strictDescendant && !unanchoredLater && !isLater) return false;
    const allowOutside = reviewAllowsOutside && (other.review_scope === undefined || other.review_scope === 'frozen');
    const getOutsideDiff = allowOutside && outsideCheckerFor && c ? () => outsideCheckerFor(c) : undefined;
    const resolveRuledFps: RuledResolver | undefined = c && liveRulings.length
      ? items => new Set(ruledOn(repoRoot, { ...other, commit_full: c, range_base: undefined, findings: items }, liveRulings).map(n => n.finding))
      : undefined;
    const resolveGateDisps: GateResolver | undefined = c && liveGateDispositions.length
      ? items => buildVerifiedGates(
          dispositionedOn(repoRoot, { ...other, commit_full: c, range_base: undefined, findings: items }, liveGateDispositions),
          other.range_base == null ? [] : dispositionedOn(repoRoot, { ...other, commit_full: c, findings: items }, liveGateDispositions),
        )
      : undefined;
    return rowHasOpenBlocker(other, getOutsideDiff, resolveRuledFps, resolveGateDisps);
  });
}

const ALLOWED_ROW_SCOPES = new Set(['full']);
const ALLOWED_REVIEW_SCOPES = new Set(['frozen', 'diff-plus-blocking', 'all']);

function makeCommitRefResolver(repoRoot: string): (raw: unknown) => string | null {
  const cache = new Map<string, string | null>();
  return (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!HEX_COMMIT.test(trimmed)) return null;
    const key = trimmed.toLowerCase();
    if (!cache.has(key)) {
      const rawOids = git(repoRoot, ['rev-parse', `--disambiguate=${key}`]);
      const cands = rawOids ? [...new Set(rawOids.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(s => SHA.test(s) && s.startsWith(key)))] : [];
      let resolved: string | null = null;
      if (cands.length > 0) {
        const lines = (git(repoRoot, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], `${cands.join('\n')}\n`) ?? '').split(/\r?\n/).filter(Boolean);
        if (lines.length === cands.length) {
          const commits = cands.filter((cand, idx) => lines[idx].trim().toLowerCase() === `commit ${cand}`);
          if (commits.length === 1) resolved = commits[0];
        }
      }
      cache.set(key, resolved);
    }
    return cache.get(key)!;
  };
}

function makeMergeBaseResolver(repoRoot: string, baseRef: string): (commit: string) => string | undefined {
  const cache = new Map<string, string | undefined>();
  return (commit: string): string | undefined => {
    const key = commit.toLowerCase();
    if (!cache.has(key)) {
      const raw = git(repoRoot, ['merge-base', '--all', '--end-of-options', baseRef, key]);
      const bases = raw ? [...new Set(raw.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean))] : [];
      cache.set(key, bases.length === 1 && SHA.test(bases[0]) ? bases[0] : undefined);
    }
    return cache.get(key);
  };
}

const hasExplicitDiffBase = (row: Row): boolean => row.diff_base !== undefined && row.diff_base !== null;

function hasAllowedRowScopes(row: Row): boolean {
  if (row.fix_base !== undefined && row.fix_base !== null) return false;
  if (row.scope != null && (typeof row.scope !== 'string' || !ALLOWED_ROW_SCOPES.has(row.scope))) return false;
  if (row.review_scope != null && (typeof row.review_scope !== 'string' || !ALLOWED_REVIEW_SCOPES.has(row.review_scope))) return false;
  return true;
}

/**
 * Whether a verified review row's effective diff covered the whole PR (`reviewMergeBase..commit_full`).
 * Requires an exact merge-base match against the review commit's unique merge-base with `baseRef` (older
 * ancestors can cancel branch changes and hide defects). Checks `diff_base` first so a mismatched, blank,
 * or invalid `diff_base` always fails closed; without `diff_base`, requires `range_base == null` or
 * `range_base === mergeBase` (a narrower `range_base` never proves whole-PR coverage even under `review_scope === 'all'`).
 */
function coversWholePr(
  row: Row,
  resolveRef: (raw: unknown) => string | null,
  mergeBase?: string,
): boolean {
  const mb = mergeBase && SHA.test(mergeBase) ? mergeBase.toLowerCase() : '';
  if (!mb) return false;
  if (hasExplicitDiffBase(row)) return resolveRef(row.diff_base) === mb;
  if (row.range_base == null) return true;
  return resolveRef(row.range_base) === mb;
}

/**
 * The later complete full review that read `fix` clean: a `review` row of /ship (not a fix-range or scoped repeat) that started after
 * `after`, finished and converged, bound to its own committed tree on this branch with `fix` inside its range and its commit, and
 * left nothing open (allowlisted clean/passed status, zero issues_found/critical/findings_open, verified derived findings_file,
 * no open inline findings, and no sibling voice, review-late-defer, or later review/review-fix-check/voice row on
 * review.commit_full..head with open blockers). `whole` also requires it to have read the whole PR (via `coversWholePr`: no
 * mismatched `diff_base`, with `range_base` null or `diff_base` / `range_base` equal to the review commit's unique merge-base),
 * not only a repeat round's partial range.
 */
export interface VerifiedNarrowRecheckProof {
  anchorHead: string;
  reviewHead: string;
  reviewTree: string;
  rangeChangedPaths: ReadonlySet<string>;
  excludedManifests?: readonly Manifest[];
}

function hasVerifiedFullAnchorRow(
  repoRoot: string,
  rows: readonly Row[],
  anchorHead: string,
  mergeBaseFor: ((commit: string) => string | undefined) | undefined,
  resolveRef: (raw: unknown) => string | null,
): boolean {
  const anchorMb = mergeBaseFor?.(anchorHead);
  if (!anchorMb) return false;
  return rows.some(r => {
    if (!r || !isAuthoritativeForChannel(r) || r.skill !== 'review' || r.via !== 'ship' || r.completed !== true || !hasAllowedRowScopes(r)) return false;
    if (!SHA.test(String(r.commit_full)) || String(r.commit_full).toLowerCase() !== anchorHead) return false;
    if (typeof r.tree !== 'string' || !SHA.test(r.tree) || treeOf(repoRoot, r.commit_full) !== r.tree.toLowerCase()) return false;
    return coversWholePr(r, resolveRef, anchorMb);
  });
}

function cleanReviewOf(
  repoRoot: string,
  rows: readonly Row[],
  after: number,
  fix: string,
  head: string,
  whole = false,
  extraCheck?: (review: Row) => boolean,
  outsideCheckerFor?: (commit?: string) => ((path: string) => boolean) | undefined,
  liveRulings: readonly RuledNote[] = [],
  liveGateDispositions: readonly GateDisposition[] = [],
  mergeBaseFor?: (commit: string) => string | undefined,
  resolveRef: (raw: unknown) => string | null = makeCommitRefResolver(repoRoot),
  baseRef?: string,
  verifiedNarrowRecheck?: VerifiedNarrowRecheckProof,
): Row | undefined {
  const fixLower = fix.toLowerCase();
  const inRange = (r: Row, reviewCommit: string, mb: string): boolean => {
    const checkBound = (b: string | null): boolean => {
      if (!b || !baseRef) return false;
      if (!ancestor(repoRoot, b, reviewCommit)) return false;
      if (b === mb) return strictlyNotAncestor(repoRoot, fixLower, mb) && strictlyNotAncestor(repoRoot, fixLower, baseRef);
      return b !== fixLower && ancestor(repoRoot, b, fixLower) && strictlyNotAncestor(repoRoot, b, baseRef);
    };
    if (hasExplicitDiffBase(r)) {
      const db = resolveRef(r.diff_base);
      if (!checkBound(db)) return false;
      if (r.range_base != null) {
        const rb = resolveRef(r.range_base);
        if (db === mb ? (!rb || !ancestor(repoRoot, rb, reviewCommit)) : !checkBound(rb)) return false;
      }
      return true;
    }
    return r.range_base == null ? checkBound(mb) : checkBound(resolveRef(r.range_base));
  };
  const narrowAnchorOk = verifiedNarrowRecheck
    ? hasVerifiedFullAnchorRow(repoRoot, rows, verifiedNarrowRecheck.anchorHead.toLowerCase(), mergeBaseFor, resolveRef)
    : false;
  return rows.find((r, idx) => {
    if (!r || !isAuthoritativeForChannel(r) || r.skill !== 'review' || r.via !== 'ship' || r.completed !== true) return false;
    const reviewCommit = SHA.test(String(r.commit_full)) ? String(r.commit_full).toLowerCase() : '';
    const isVerifiedAnchoredScoped = Boolean(
      narrowAnchorOk
      && verifiedNarrowRecheck
      && reviewCommit === verifiedNarrowRecheck.reviewHead.toLowerCase()
      && typeof r.tree === 'string' && r.tree.toLowerCase() === verifiedNarrowRecheck.reviewTree.toLowerCase()
      && r.fix_base == null
      && (r.scope == null || r.scope === 'full' || r.scope === 'scoped')
      && (r.review_scope == null || (typeof r.review_scope === 'string' && ALLOWED_REVIEW_SCOPES.has(r.review_scope)))
      && resolveRef(r.range_base) === verifiedNarrowRecheck.anchorHead.toLowerCase()
      && (!hasExplicitDiffBase(r) || resolveRef(r.diff_base) === verifiedNarrowRecheck.anchorHead.toLowerCase()),
    );
    if (!isVerifiedAnchoredScoped && !hasAllowedRowScopes(r)) return false;
    if (!(rowTime(r) > after)) return false;
    const st = typeof r.status === 'string' ? r.status.trim().toLowerCase() : '';
    const openCount = r.findings_open !== undefined && r.findings_open !== null ? r.findings_open : r.issues_found;
    if (!CLEAN_STATUS.has(st) || !isZeroCount(openCount) || !isZeroCount(r.critical) || !isZeroCount(r.findings_open) || !isZeroCount(r.unresolved) || !isZeroCount(r.critical_gaps)) return false;
    if (r.converged !== true || r.review_binding?.state !== 'verified') return false;
    if (typeof r.tree !== 'string' || !SHA.test(r.tree) || r.review_binding.start_wtree?.toLowerCase() !== r.tree.toLowerCase() || r.review_binding.end_wtree?.toLowerCase() !== r.tree.toLowerCase()) return false;
    if (!reviewCommit || treeOf(repoRoot, r.commit_full) !== r.tree.toLowerCase() || !ancestor(repoRoot, fix, r.commit_full) || !ancestor(repoRoot, r.commit_full, head)) return false;
    const mb = mergeBaseFor?.(reviewCommit);
    if (!mb) return false;
    if (!inRange(r, reviewCommit, mb)) return false;
    if (whole && !isVerifiedAnchoredScoped && !coversWholePr(r, resolveRef, mb)) return false;
    const reviewOutsideDiff = (r.review_scope === undefined || r.review_scope === 'frozen') && outsideCheckerFor
      ? () => outsideCheckerFor(r.commit_full as string)
      : undefined;
    if (rowHasOpenBlocker(r, reviewOutsideDiff)) return false;
    if (hasOpenRowAtOrAfterReview(repoRoot, rows, r, idx, head, outsideCheckerFor, liveRulings, liveGateDispositions, resolveRef)) return false;
    return !extraCheck || extraCheck(r);
  });
}

/** The rows that hold blocker `b` open, each with its finding. */
const raisedBy = (rows: readonly Row[], b: OpenBlocker) => {
  const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
  return rows.filter(r => isAuthoritativeForChannel(r)).flatMap(r => findingsOf(r).filter(f => (f.action === 'open' || f.disposition === 'open' || f.status === 'open') && rowFindingMatchesOpenId(r, f, id, fp)).map(f => ({ r, f })));
};

/**
 * The #4597 route: an open blocker closes when a post-raise branch commit carries its Review-Finding trailer (its exact ledger id,
 * or its fingerprint when no other open blocker shares it) and a later complete full review (cleanReviewOf) holding that commit
 * read it clean with all affected paths unchanged through `head`. Gate and security findings never close this way.
 */
export function clearByTrailer(cwd: string, o: { head: string; baseRef: string; rows: readonly Row[]; open: readonly OpenBlocker[]; verifiedNarrowRecheck?: VerifiedNarrowRecheckProof }): TrailerClearing[] {
  const repoRoot = resolveRepoRoot(cwd);
  const baseRef = safeBaseRef(o.baseRef);
  if (!repoRoot || !baseRef || !SHA.test(String(o.head))) return [];
  const head = o.head;
  const log = git(repoRoot, ['log', '--no-merges', '--format=%H%x00%(trailers:key=Review-Finding,valueonly,separator=%x1f)%x1e', '--end-of-options', `${baseRef}..${head}`]);
  const trailers = (log ?? '').split('\x1e').flatMap(rec => {
    const [sha, values] = rec.trim().split('\0');
    return sha && values ? parseFixTrailers(sha, values.split('\x1f').map(v => v.trim()).filter(Boolean)) : [];
  });
  const mergeBaseFor = makeMergeBaseResolver(repoRoot, baseRef);
  const resolveRef = makeCommitRefResolver(repoRoot);
  const outsideCheckerFor = makeOutsideDiffFactory(repoRoot, baseRef, head);
  const liveRulings = o.open.length ? loadLiveRulings(repoRoot, head) : [];
  const liveGateDispositions = o.open.length ? loadLiveGateDispositions(repoRoot, head, o.rows) : [];
  return o.open.flatMap(b => {
    const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
    const raised = raisedBy(o.rows, b);
    if (!raised.length || raised.some(x => isGateFinding(x.f) || isSecurityClassFinding(x.f)) || isSecurityFinding(fp) || isSecurityFinding(id) || isSecurityLedgerId(id)) return [];
    const at = raised.map(x => String(x.r.commit_full));
    if (!at.every(c => SHA.test(c))) return [];
    const newest = raised.reduce((a, x) => (rowTime(x.r) >= rowTime(a.r) ? x : a)).r.commit_full as string;
    const after = Math.max(...raised.map(x => rowTime(x.r)));
    if (!Number.isFinite(after)) return [];
    const alone = o.open.filter(c => (typeof c === 'string' ? c : c.fingerprint) === fp).length === 1;
    const bare = parsePassQualifiedLedgerId(id)?.bareId;
    const bareOf = (v: unknown) => (typeof v === 'string' ? parsePassQualifiedLedgerId(v)?.bareId ?? v : undefined);
    const bareAlone = !!bare && raised.some(x => x.f.ledger_id === bare)
      && o.open.filter(c => { const n = nameOf(c); return bareOf(n) === bare || n.endsWith(':' + bare); }).length === 1
      && !o.rows.some(r => isAuthoritativeForChannel(r) && findingsOf(r).some(f => bareOf(f.ledger_id) === bare && !rowFindingMatchesOpenId(r, f, id, fp)));
    const matching = trailers.filter(x => x.finding === id || (alone && x.finding === fp) || (bareAlone && x.finding === bare));
    const postRaise = matching.filter(t => SHA.test(t.commit) && at.every(a => strictlyNotAncestor(repoRoot, t.commit, a)) && ancestor(repoRoot, newest, t.commit));
    if (!postRaise.length || postRaise.some(t => isSecurityFinding(t.finding) || isSecurityLedgerId(t.finding) || isSecurityRaiser(t.reader))) return [];
    const basePaths = collectFindingPaths(fp, raised);
    for (const t of postRaise) {
      const commitFiles = commitTouchedFiles(repoRoot, t.commit);
      if (commitFiles === null) continue;
      const guardedPaths = new Set<string>([...basePaths, ...commitFiles]);
      const narrowForFinding = o.verifiedNarrowRecheck
        && [...basePaths].length > 0
        && [...basePaths].every(p => {
          const clean = p.replace(/^\.\//, '');
          return o.verifiedNarrowRecheck!.rangeChangedPaths.has(clean)
            && !isPathExcludedByManifests(clean, o.verifiedNarrowRecheck!.excludedManifests ?? []);
        })
        ? o.verifiedNarrowRecheck
        : undefined;
      const review = cleanReviewOf(
        repoRoot,
        o.rows,
        after,
        t.commit,
        head,
        false,
        r => guardedFilesUnchanged(repoRoot, newest, r.commit_full as string, head, guardedPaths),
        outsideCheckerFor,
        liveRulings,
        liveGateDispositions,
        mergeBaseFor,
        resolveRef,
        baseRef,
        narrowForFinding,
      );
      if (review) return [{ id, commit: t.commit, review: review.commit_full as string }];
    }
    return [];
  });
}

/**
 * Trailerless clearing route: an open blocker closes when a commit made after every row that holds it open
 * (not an ancestor of any of their commits) changed the finding's own line (its `path:line:category` fingerprint does not map unchanged
 * through that commit: traceFinding returns 'changed', never for a binary file or a git error), and a later complete full review that
 * read the whole PR (cleanReviewOf with `whole`: verified via `coversWholePr`, never a repeat round that read only a narrower range)
 * holding that commit read it clean, with the finding's line still changed at that review and its file unchanged across
 * review.commit_full..head. Security findings close here only with strict opaque reader/hash ledger IDs after a descendant line fix
 * and a completed whole-PR review confirming zero open blockers across voices.
 */
export function clearByReview(cwd: string, o: { head: string; baseRef: string; rows: readonly Row[]; open: readonly OpenBlocker[]; verifiedNarrowRecheck?: VerifiedNarrowRecheckProof }): TrailerClearing[] {
  const repoRoot = resolveRepoRoot(cwd);
  const baseRef = safeBaseRef(o.baseRef);
  if (!repoRoot || !baseRef || !SHA.test(String(o.head))) return [];
  const head = o.head;
  const mergeBaseFor = makeMergeBaseResolver(repoRoot, baseRef);
  const resolveRef = makeCommitRefResolver(repoRoot);
  const outsideCheckerFor = makeOutsideDiffFactory(repoRoot, baseRef, head);
  const liveRulings = o.open.length ? loadLiveRulings(repoRoot, head) : [];
  const liveGateDispositions = o.open.length ? loadLiveGateDispositions(repoRoot, head, o.rows) : [];
  return o.open.flatMap(b => {
    const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
    const m = /^(.+):([1-9]\d*):([^:\s]+)$/.exec(fp);
    const targetFile = m ? cleanRepoPath(m[1]) : undefined;
    const matched = raisedBy(o.rows, b);
    const raised = matched.filter(x => x.f.fingerprint === fp);
    if (!m || !targetFile || !raised.length) return [];
    const isSec = isSecurityFinding(fp) || isSecurityLedgerId(id) || matched.some(x => isSecurityClassFinding(x.f));
    const minRaisedTime = Math.min(...raised.map(x => rowTime(x.r)));
    const hasAmbiguousCollision = matched.some(x => {
      if (isGateFinding(x.f)) return true;
      if (x.f.fingerprint === fp) return false;
      if (typeof x.f.fingerprint !== 'string' || !x.f.fingerprint.trim()) return true;
      if (isSec || isSecurityClassFinding(x.f)) return true;
      const xt = rowTime(x.r);
      return !Number.isFinite(xt) || !Number.isFinite(minRaisedTime) || xt >= minRaisedTime;
    });
    if (hasAmbiguousCollision) return [];
    const hasValidOpaqueId = isOpaqueSecurityLedgerId(id);
    const allRowsHaveOpaqueLedgerId = raised.every(x => typeof x.f.ledger_id === 'string' && isOpaqueSecurityLedgerId(x.f.ledger_id));
    if (isSecurityFinding(id) || (isSec && (id === fp || !hasValidOpaqueId || !allRowsHaveOpaqueLedgerId))) return [];
    const at = raised.map(x => String(x.r.commit_full));
    if (!at.every(c => SHA.test(c))) return [];
    const newest = raised.reduce((a, x) => (rowTime(x.r) >= rowTime(a.r) ? x : a)).r.commit_full as string;
    const after = Math.max(...raised.map(x => rowTime(x.r)));
    if (!Number.isFinite(after)) return [];
    const traceFp = isSec ? `${targetFile}:${m[2]}:check` : `${targetFile}:${m[2]}:${m[3]}`;
    const baseGuardedPaths = new Set<string>([targetFile, ...collectFindingPaths(fp, raised)]);
    const touched = (git(repoRoot, ['--literal-pathspecs', 'log', '--no-merges', '--format=%H', '--end-of-options', `${baseRef}..${head}`, '--', targetFile]) ?? '')
      .split('\n').map(c => c.trim()).filter(c => SHA.test(c));
    for (const fix of touched.filter(c => at.every(a => strictlyNotAncestor(repoRoot, c, a)) && ancestor(repoRoot, newest, c) && traceFinding(repoRoot, traceFp, newest, c) === 'changed')) {
      const commitFiles = commitTouchedFiles(repoRoot, fix);
      if (commitFiles === null) continue;
      const guardedPaths = new Set<string>([...baseGuardedPaths, ...commitFiles]);
      const cleanTarget = targetFile.replace(/^\.\//, '');
      const narrowForFinding = !isSec
        && o.verifiedNarrowRecheck
        && o.verifiedNarrowRecheck.rangeChangedPaths.has(cleanTarget)
        && !isPathExcludedByManifests(cleanTarget, o.verifiedNarrowRecheck.excludedManifests ?? [])
        ? o.verifiedNarrowRecheck
        : undefined;
      const review = cleanReviewOf(
        repoRoot,
        o.rows,
        after,
        fix,
        head,
        true,
        r => traceFinding(repoRoot, traceFp, newest, r.commit_full as string) === 'changed'
          && guardedFilesUnchanged(repoRoot, newest, r.commit_full as string, head, guardedPaths),
        outsideCheckerFor,
        liveRulings,
        liveGateDispositions,
        mergeBaseFor,
        resolveRef,
        baseRef,
        narrowForFinding,
      );
      if (review) return [{ id, commit: fix, review: review.commit_full as string }];
    }
    return [];
  });
}
