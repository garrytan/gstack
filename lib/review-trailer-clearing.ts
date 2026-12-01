/**
 * review-trailer-clearing: when an open blocker closes without an owner ruling (#4597, docs/review-policy.md#what-closes-a-finding).
 * A later complete full review of the branch read it clean after a fix commit that either carries the finding's Review-Finding trailer
 * (clearByTrailer, cleared_by_trailer) or, with no trailer, changed the finding's file after the finding was raised (clearByReview,
 * cleared_by_review, GSKI-1 #4); gstack-ship-receipt write closes exactly those blockers and records them. Every
 * input is a record gstack's tools wrote (the review log and the branch's commits); the agent's --review-loop file only lists
 * which blockers are open. The granted fix-check route that shared this module was removed in GST-3562 part 4.
 */
import { isCriticalFinding, isOpenFinding } from './headless-artifacts';
import { holdsOpen, RULABLE } from './review-evidence';
import { findingIdentity, parseFixTrailers, rowTime } from './review-scope';
import { isGstackActor, traceFinding, type RuledNote } from './ruled-notes';
import { isSecurityFinding } from './security-findings';
import { spawnSync } from './spawn-sync';

type Row = Record<string, any>;
type RaisedEntry = { r: Row; f: Row };
/** One entry of the loop summary's `open` list: a ledger id or fingerprint, or both. */
export type OpenBlocker = string | { id: string; fingerprint: string };
export interface TrailerClearing { id: string; commit: string; review: string }

const SHA = /^[0-9a-f]{40}$/;
const APPROVAL_ID = /^a-[0-9a-f]{12}$/;
const PASS_PREFIX = /^(?:p\d+|fc)$/i;
const PATH_LINE = /^(.+:[1-9]\d*):[^:\s]+$/;
const git = (cwd: string, args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout ?? '' : null;
};
const ancestor = (cwd: string, a: string, d: string) => a === d || git(cwd, ['merge-base', '--is-ancestor', a, d]) !== null;
const treeOf = (cwd: string, c: string) => git(cwd, ['rev-parse', '--verify', '--quiet', `${c}^{tree}`])?.trim();
const findingsOf = (r: Row): Row[] => (Array.isArray(r?.findings) ? r.findings.filter((f: unknown) => !!f && typeof f === 'object' && !Array.isArray(f)) : []);
const nameOf = (b: OpenBlocker) => (typeof b === 'string' ? b : b.id);
const countOf = (v: unknown): number | null => (v == null ? 0 : typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const isGateFinding = (f: Row): boolean => Boolean(f.gate) || Boolean(f.gate_id);
const isSecurityReader = (s: unknown): boolean =>
  typeof s === 'string' && s.split('#')[0]!.split('/').some(seg => seg.length > 0 && isSecurityFinding({ specialist: seg }));
const isSecurityLedgerId = (s: unknown): boolean => {
  if (typeof s !== 'string' || s.includes(':') || !s.includes('#')) return false;
  const segs = s.split('#')[0]!.split('/').filter(Boolean);
  const body = segs.length > 1 && PASS_PREFIX.test(segs[0]!) ? segs.slice(1) : segs;
  return body.some(seg => isSecurityFinding({ specialist: seg }));
};
const isSecurityId = (s: unknown): boolean => typeof s === 'string' && (isSecurityFinding(s) || isSecurityLedgerId(s));
const isSecurityRowFinding = (f: Row): boolean =>
  isSecurityFinding(f)
  || isSecurityReader(f.specialist)
  || isSecurityReader(f.raised_by)
  || isSecurityId(f.ledger_id);
const hasStatusField = (f: Row): boolean => typeof f.status === 'string' || typeof f.disposition === 'string';
const isAdvisorySkip = (f: Row): boolean =>
  f.advisory === true
  && typeof f.severity === 'string' && f.severity.toLowerCase() === 'informational'
  && f.action === 'skipped'
  && !isSecurityRowFinding(f);
const holdingGate = (f: Row): boolean =>
  isGateFinding(f)
  && !(typeof f.gate === 'string' && f.gate.length > 0 && f.actor === 'interactive' && (f.action === 'kept' || f.action === 'restored'));
const holdingFinding = (f: Row, derived: boolean): boolean =>
  holdsOpen(f)
  || holdingGate(f)
  || (isGateFinding(f)
    ? (derived || hasStatusField(f)) && isOpenFinding(f)
    : (derived || hasStatusField(f) || !isAdvisorySkip(f)) && isOpenFinding(f));
const fingerprintOf = (f: Row): string => {
  if (typeof f.fingerprint === 'string' && f.fingerprint.length > 0) return f.fingerprint;
  if (typeof f.path === 'string' && f.path.length > 0 && typeof f.category === 'string' && f.category.length > 0) return findingIdentity(f);
  return '';
};
const pathLineOf = (f: Row): string => {
  const fp = fingerprintOf(f);
  const fromFp = PATH_LINE.exec(fp)?.[1];
  if (fromFp) return fromFp;
  if (typeof f.path === 'string' && f.path.length > 0 && typeof f.line === 'number' && Number.isInteger(f.line) && f.line > 0) {
    return `${f.path}:${f.line}`;
  }
  return '';
};

const isVerifiedRuling = (n: RuledNote): boolean =>
  !!n && typeof n === 'object'
  && typeof n.finding === 'string' && n.finding.length > 0 && !isSecurityId(n.finding)
  && typeof n.head === 'string' && SHA.test(n.head)
  && typeof n.approval === 'string' && APPROVAL_ID.test(n.approval)
  && typeof n.by === 'string' && n.by.trim().length > 0 && !isGstackActor(n.by)
  && typeof n.reason === 'string' && n.reason.trim().length > 0
  && typeof n.at === 'string' && Number.isFinite(Date.parse(n.at))
  && !('outcome' in n && (n as Row).outcome !== 'approved');

function activeRulings(notes?: readonly RuledNote[]): RuledNote[] {
  const byKey = new Map<string, RuledNote>();
  for (const n of notes ?? []) {
    if (!n || typeof n !== 'object' || typeof n.finding !== 'string' || typeof n.head !== 'string') continue;
    const key = `${n.finding} ${n.head}`;
    if ('outcome' in n && (n as Row).outcome !== 'approved') { byKey.delete(key); continue; }
    if (isVerifiedRuling(n)) byKey.set(key, n);
  }
  return [...byKey.values()];
}

const closedByRuling = (f: Row, commit: string, rulings: readonly RuledNote[]): boolean => {
  if (!RULABLE.has(f.action) || isGateFinding(f) || isSecurityRowFinding(f)) return false;
  const fp = typeof f.fingerprint === 'string' && f.fingerprint.length > 0 ? f.fingerprint : '';
  const lid = typeof f.ledger_id === 'string' && f.ledger_id.length > 0 ? f.ledger_id : '';
  if (!fp && !lid) return false;
  return rulings.some(n => n.head === commit && (n.finding === fp || n.finding === lid));
};

function stillRaisedIn(cwd: string, r: Row, b: OpenBlocker, raised: readonly RaisedEntry[]): boolean {
  const commit = String(r.commit_full);
  const ids = new Set<string>([nameOf(b)]);
  const fps = new Set<string>();
  const pathLines = new Set<string>();
  const addPrint = (fp: string) => {
    if (!fp) return;
    fps.add(fp);
    const pl = PATH_LINE.exec(fp)?.[1];
    if (pl) pathLines.add(pl);
  };
  const rawFp = typeof b === 'string' ? b : b.fingerprint;
  addPrint(rawFp);
  const fromPrints: Array<{ fp: string; from: string }> = [];
  for (const x of raised) {
    if (typeof x.f.ledger_id === 'string' && x.f.ledger_id) ids.add(x.f.ledger_id);
    const xfp = fingerprintOf(x.f);
    addPrint(xfp);
    const xpl = pathLineOf(x.f);
    if (xpl) pathLines.add(xpl);
    const from = String(x.r.commit_full ?? '');
    if (SHA.test(from)) {
      if (xfp) fromPrints.push({ fp: xfp, from });
      if (rawFp && rawFp !== xfp) fromPrints.push({ fp: rawFp, from });
      if (!xfp && xpl) fromPrints.push({ fp: `${xpl}:_`, from });
    }
  }
  const traced = new Set<string>();
  const seenTrace = new Set<string>();
  for (const { fp, from } of fromPrints) {
    const key = `${from}\0${fp}`;
    if (seenTrace.has(key)) continue;
    seenTrace.add(key);
    const t = traceFinding(cwd, fp, from, commit, { allowSecurity: true });
    if (t && t !== 'changed') {
      traced.add(t);
      const tpl = PATH_LINE.exec(t)?.[1];
      if (tpl) pathLines.add(tpl);
    }
  }
  return findingsOf(r).some(f => {
    if ((f.action === 'fixed' || f.action === 'auto-fixed') && !isOpenFinding(f)) return false;
    const lid = typeof f.ledger_id === 'string' ? f.ledger_id : '';
    const fp = fingerprintOf(f);
    const pl = pathLineOf(f);
    return (!!lid && ids.has(lid)) || (!!fp && (fps.has(fp) || traced.has(fp))) || (!!pl && pathLines.has(pl));
  });
}

function rowCleanAfterRulings(r: Row, rulings: readonly RuledNote[]): boolean {
  if (r.findings != null && !Array.isArray(r.findings)) return false;
  if (r.findings_file != null && typeof r.findings_file !== 'string') return false;
  const rawFindings = Array.isArray(r.findings) ? r.findings : [];
  const allFindings = findingsOf(r);
  if (rawFindings.length !== allFindings.length || r.findings_unread) return false;
  if (r.status_source === 'derived' && typeof r.findings_file === 'string' && r.status !== 'clean' && r.findings_from !== r.findings_file) return false;
  const findingsOpen = countOf(r.findings_open);
  const unresolved = countOf(r.unresolved);
  const issuesFound = countOf(r.issues_found);
  const critical = countOf(r.critical);
  const criticalGaps = countOf(r.critical_gaps);
  const findingsTotal = countOf(r.findings_total);
  if (findingsOpen === null || unresolved === null || issuesFound === null || critical === null || criticalGaps === null || findingsTotal === null) return false;

  const openFindings = allFindings.filter(f => holdingFinding(f, r.status_source === 'derived'));
  const claimedOpen = typeof r.findings_open === 'number' ? findingsOpen : issuesFound;
  const rawClean = r.converged === true && r.review_binding?.state === 'verified'
    && r.status === 'clean'
    && claimedOpen === 0 && unresolved === 0 && critical === 0 && criticalGaps === 0 && openFindings.length === 0;
  if (rawClean) return true;

  if (!rulings.length) return false;
  if (r.status_source === 'derived' && typeof r.findings_file === 'string' && r.findings_from !== r.findings_file) return false;
  if (r.status !== 'clean' && r.status !== 'issues_found' && r.status !== 'issues_open') return false;
  const bindingState = r.review_binding?.state;
  const validBinding = (r.converged === true && bindingState === 'verified')
    || (r.converged === false && bindingState === 'incomplete');
  if (!validBinding) return false;

  if (openFindings.length === 0
    || openFindings.length < findingsOpen
    || openFindings.length < unresolved
    || allFindings.length < issuesFound
    || allFindings.length < findingsTotal
    || allFindings.filter(isCriticalFinding).length < critical
    || openFindings.filter(isCriticalFinding).length < criticalGaps) return false;

  const commit = String(r.commit_full);
  return openFindings.every(f => closedByRuling(f, commit, rulings));
}

/**
 * The later complete full review that read `fix` clean: a `review` row of /ship (not a fix-range or scoped repeat) that started after
 * `after`, completed on an unchanged committed tree holding `fix` inside its range and its commit, did not re-raise `blocker`, and
 * either finished clean (converged, verified, nothing open) or had every one of its own enumerated non-security, non-gate open
 * findings closed by a verified owner ruling bound to `r.commit_full` (including a stopped round bound `incomplete` on unchanged
 * content). `whole` also requires it to have read the whole PR (`range_base` null: a pass 1 or the read-only final review), not
 * only a repeat round's range.
 */
function cleanReviewOf(cwd: string, o: {
  rows: readonly Row[]; after: number; fix: string; head: string; whole: boolean;
  blocker: OpenBlocker; raised: readonly RaisedEntry[]; rulings: readonly RuledNote[];
}): Row | undefined {
  const inRange = (from: unknown) => from == null || (typeof from === 'string' && (b => !!b && !ancestor(cwd, o.fix, b))(git(cwd, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`])?.trim()));
  return o.rows.find(r => r?.skill === 'review' && r.via === 'ship' && r.completed === true && r.scope !== 'fix-range' && r.scope !== 'scoped' && rowTime(r) > o.after && (!o.whole || r.range_base == null)
    && typeof r.tree === 'string' && r.review_binding?.start_wtree === r.tree && r.review_binding?.end_wtree === r.tree
    && SHA.test(String(r.commit_full)) && rowCleanAfterRulings(r, o.rulings)
    && inRange(r.range_base) && treeOf(cwd, r.commit_full) === r.tree && ancestor(cwd, o.fix, r.commit_full) && ancestor(cwd, r.commit_full, o.head)
    && !stillRaisedIn(cwd, r, o.blocker, o.raised));
}

/** The rows that hold blocker `b` open, each with its finding. */
const raisedBy = (rows: readonly Row[], b: OpenBlocker) => {
  const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
  return rows.flatMap(r => findingsOf(r).filter(f => f.action === 'open' && (f.ledger_id === id || (f.ledger_id === undefined && f.fingerprint === fp))).map(f => ({ r, f })));
};

/**
 * The #4597 route: an open blocker closes when a branch commit carries its Review-Finding trailer (its exact ledger id, or its
 * fingerprint when no other open blocker shares it) and a later complete full review (cleanReviewOf) holding that commit read it
 * clean. Gate findings never close this way.
 */
export function clearByTrailer(cwd: string, o: { head: string; baseRef: string; rows: readonly Row[]; open: readonly OpenBlocker[]; ruledNotes?: readonly RuledNote[] }): TrailerClearing[] {
  const log = git(cwd, ['log', '--no-merges', '--format=%H%x00%(trailers:key=Review-Finding,valueonly,separator=%x1f)%x1e', `${o.baseRef}..${o.head}`]);
  const trailers = (log ?? '').split('\x1e').flatMap(rec => { const [sha, values] = rec.trim().split('\0'); return sha && values ? parseFixTrailers(sha, values.split('\x1f').map(v => v.trim()).filter(Boolean)) : []; });
  const rulings = activeRulings(o.ruledNotes);
  return o.open.flatMap(b => {
    const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
    const raised = raisedBy(o.rows, b);
    const alone = o.open.filter(c => (typeof c === 'string' ? c : c.fingerprint) === fp).length === 1;
    const t = trailers.find(x => x.finding === id || (alone && x.finding === fp));
    if (!t || !raised.length || raised.some(x => isGateFinding(x.f))
      || isSecurityFinding(t.finding) || isSecurityFinding(id)
      || (raised.some(x => isSecurityRowFinding(x.f))
        && !(t.finding === id && !id.includes(':') && id.includes('#') && raised.every(x => x.f.ledger_id === id)))) return [];
    const review = cleanReviewOf(cwd, { rows: o.rows, after: Math.max(...raised.map(x => rowTime(x.r))), fix: t.commit, head: o.head, whole: false, blocker: b, raised, rulings });
    return review ? [{ id, commit: t.commit, review: review.commit_full as string }] : [];
  });
}

/**
 * The GSKI-1 #4 route, for a fix commit with no trailer: an open blocker closes when a commit made after every row that holds it open
 * (not an ancestor of any of their commits) changed the finding's own line (its `path:line:category` fingerprint does not map unchanged
 * through that commit: traceFinding returns 'changed', never for a binary file or a git error), and a later complete full review that read the whole PR (cleanReviewOf with `whole`: a pass 1 or
 * the read-only final review, never a repeat round that read only its range) holding that commit read it clean. The invariant that keeps a
 * real blocker open: a finding with no line, a raising row with no commit or another fingerprint under the same ledger id (ids restart per
 * /ship run), a gate or security-class finding, a commit that left the finding's line as it was, a change made only before it was raised,
 * a review of only a range, and a later round that left anything open never close.
 */
export function clearByReview(cwd: string, o: { head: string; baseRef: string; rows: readonly Row[]; open: readonly OpenBlocker[]; ruledNotes?: readonly RuledNote[] }): TrailerClearing[] {
  const rulings = activeRulings(o.ruledNotes);
  return o.open.flatMap(b => {
    const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
    const raised = raisedBy(o.rows, b).filter(x => x.f.fingerprint === fp);
    const m = /^(.+):[1-9]\d*:[^:\s]+$/.exec(fp);
    if (!m || !raised.length || raised.some(x => isGateFinding(x.f) || isSecurityRowFinding(x.f)) || isSecurityId(fp) || isSecurityId(id)) return [];
    const at = raised.map(x => String(x.r.commit_full));
    if (!at.every(c => SHA.test(c))) return [];
    const newest = raised.reduce((a, x) => (rowTime(x.r) >= rowTime(a.r) ? x : a)).r.commit_full as string;
    const after = Math.max(...raised.map(x => rowTime(x.r)));
    const touched = (git(cwd, ['--literal-pathspecs', 'log', '--no-merges', '--format=%H', `${o.baseRef}..${o.head}`, '--', m[1]!]) ?? '').split('\n').map(c => c.trim()).filter(c => SHA.test(c));
    for (const fix of touched.filter(c => at.every(a => !ancestor(cwd, c, a)) && ancestor(cwd, newest, c) && traceFinding(cwd, fp, newest, c) === 'changed')) {
      const review = cleanReviewOf(cwd, { rows: o.rows, after, fix, head: o.head, whole: true, blocker: b, raised, rulings });
      if (review) return [{ id, commit: fix, review: review.commit_full as string }];
    }
    return [];
  });
}
