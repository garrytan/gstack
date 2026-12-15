/**
 * review-trailer-clearing: when an open blocker closes without an owner ruling (#4597, docs/review-policy.md#what-closes-a-finding).
 * A later complete full review of the branch read it clean after a fix commit that either carries the finding's Review-Finding trailer
 * (clearByTrailer, cleared_by_trailer) or, with no trailer, changed the finding's file after the finding was raised (clearByReview,
 * cleared_by_review, GSKI-1 #4); gstack-ship-receipt write closes exactly those blockers and records them. Every
 * input is a record gstack's tools wrote (the review log and the branch's commits); the agent's --review-loop file only lists
 * which blockers are open. The granted fix-check route that shared this module was removed in GST-3562 part 4.
 */
import { spawnSync } from './spawn-sync';
import { parsePassQualifiedLedgerId, rowFindingMatchesOpenId } from './review-ledger-id';
import { parseFixTrailers, rowTime } from './review-scope';
import { traceFinding } from './ruled-notes';
import { rowHasOpenBlockingFinding } from './branch-review-starts';
import { isSecurityFinding } from './security-findings';

type Row = Record<string, any>;
/** One entry of the loop summary's `open` list: a ledger id or fingerprint, or both. */
export type OpenBlocker = string | { id: string; fingerprint: string };
export interface TrailerClearing { id: string; commit: string; review: string }

const SHA = /^[0-9a-f]{40}$/;
const git = (cwd: string, args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout ?? '' : null;
};
const ancestor = (cwd: string, a: string, d: string) => a === d || git(cwd, ['merge-base', '--is-ancestor', a, d]) !== null;
const treeOf = (cwd: string, c: string) => git(cwd, ['rev-parse', '--verify', '--quiet', `${c}^{tree}`])?.trim();
const findingsOf = (r: Row): Row[] => (Array.isArray(r?.findings) ? r.findings.filter((f: unknown) => !!f && typeof f === 'object') : []);
const nameOf = (b: OpenBlocker) => (typeof b === 'string' ? b : b.id);

/**
 * The later complete full review that read `fix` clean: a `review` row of /ship (not a fix-range or scoped repeat) that started after
 * `after`, finished and converged, bound to its own committed tree on this branch with `fix` inside its range and its commit, and
 * left nothing open (its status, findings_open from a findings file, an inline open finding). `whole` also requires it to have read
 * the whole PR (`range_base` null: a pass 1 or the read-only final review), not only a repeat round's range.
 */
const VOICE_SKILLS = new Set(['adversarial-review', 'codex-review', 'edge-case-audit']);

const rowTreeOf = (r: Row): string => {
  if (typeof r.tree === 'string' && r.tree.trim()) return r.tree.trim().toLowerCase();
  if (typeof r.review_binding?.end_wtree === 'string' && r.review_binding.end_wtree.trim()) return r.review_binding.end_wtree.trim().toLowerCase();
  return '';
};

const hasAnyOpenAction = (rows: readonly Row[]): boolean => rows.some(f => {
  const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
  return !act || act === 'open';
});

/** True when a sibling Step-11 voice row on the same commit or tree left any open finding. */
function hasOpenVoiceBlockerAt(rows: readonly Row[], review: Row): boolean {
  const commit = String(review.commit_full ?? '').toLowerCase();
  const tree = rowTreeOf(review);
  return rows.some(v => {
    if (!v || v.via !== 'ship' || !VOICE_SKILLS.has(String(v.skill ?? ''))) return false;
    const vCommit = typeof v.commit_full === 'string' && SHA.test(v.commit_full) ? v.commit_full.toLowerCase() : '';
    const vTree = rowTreeOf(v);
    if (vCommit !== commit && (!tree || vTree !== tree)) return false;
    const findings = findingsOf(v);
    if (rowHasOpenBlockingFinding(v) || Number(v.findings_open ?? 0) > 0 || hasAnyOpenAction(findings)) return true;
    if (typeof v.findings === 'number' && Number.isFinite(v.findings) && v.findings > Number(v.findings_fixed ?? 0)) return true;
    const st = typeof v.status === 'string' ? v.status.trim().toLowerCase() : '';
    return st === 'issues_found' || st === 'issues_open';
  });
}

/** True when a later via:ship review row on the same commit or tree reports open issues. */
function hasLaterOpenReviewAt(rows: readonly Row[], review: Row, reviewIdx: number): boolean {
  const commit = String(review.commit_full ?? '').toLowerCase();
  const tree = rowTreeOf(review);
  const t = rowTime(review);
  return rows.some((later, idx) => {
    if (later === review || !later || later.via !== 'ship' || later.skill !== 'review') return false;
    const lt = rowTime(later);
    const isLater = Number.isFinite(lt) && Number.isFinite(t) ? (lt > t || (lt === t && idx > reviewIdx)) : idx > reviewIdx;
    if (!isLater) return false;
    const lCommit = typeof later.commit_full === 'string' && SHA.test(later.commit_full) ? later.commit_full.toLowerCase() : '';
    const lTree = rowTreeOf(later);
    if (lCommit !== commit && (!tree || lTree !== tree)) return false;
    const st = typeof later.status === 'string' ? later.status.trim().toLowerCase() : '';
    return st === 'issues_found' || st === 'issues_open' || Number(later.findings_open ?? 0) > 0 || hasAnyOpenAction(findingsOf(later));
  });
}

function cleanReviewOf(cwd: string, rows: readonly Row[], after: number, fix: string, head: string, whole = false): Row | undefined {
  const inRange = (from: unknown) => from == null || (typeof from === 'string' && (b => !!b && !ancestor(cwd, fix, b))(git(cwd, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`])?.trim()));
  return rows.find((r, idx) => r?.skill === 'review' && r.via === 'ship' && r.completed === true && r.scope !== 'fix-range' && r.scope !== 'scoped' && rowTime(r) > after && (!whole || r.range_base == null)
    && r.converged === true && r.review_binding?.state === 'verified' && inRange(r.range_base) && typeof r.tree === 'string' && r.review_binding.start_wtree === r.tree && r.review_binding.end_wtree === r.tree
    && SHA.test(String(r.commit_full)) && treeOf(cwd, r.commit_full) === r.tree && ancestor(cwd, fix, r.commit_full) && ancestor(cwd, r.commit_full, head)
    && r.status !== 'issues_found' && r.status !== 'issues_open' && Number(r.findings_open ?? 0) === 0 && !hasAnyOpenAction(findingsOf(r))
    && !hasOpenVoiceBlockerAt(rows, r) && !hasLaterOpenReviewAt(rows, r, idx));
}

/** The rows that hold blocker `b` open, each with its finding. */
const raisedBy = (rows: readonly Row[], b: OpenBlocker) => {
  const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
  return rows.flatMap(r => findingsOf(r).filter(f => f.action === 'open' && rowFindingMatchesOpenId(r, f, id, fp)).map(f => ({ r, f })));
};

/**
 * The #4597 route: an open blocker closes when a branch commit carries its Review-Finding trailer (its exact ledger id, or its
 * fingerprint when no other open blocker shares it) and a later complete full review (cleanReviewOf) holding that commit read it
 * clean. Gate findings never close this way.
 */
export function clearByTrailer(cwd: string, o: { head: string; baseRef: string; rows: readonly Row[]; open: readonly OpenBlocker[] }): TrailerClearing[] {
  const log = git(cwd, ['log', '--no-merges', '--format=%H%x00%(trailers:key=Review-Finding,valueonly,separator=%x1f)%x1e', `${o.baseRef}..${o.head}`]);
  const trailers = (log ?? '').split('\x1e').flatMap(rec => { const [sha, values] = rec.trim().split('\0'); return sha && values ? parseFixTrailers(sha, values.split('\x1f').map(v => v.trim()).filter(Boolean)) : []; });
  return o.open.flatMap(b => {
    const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
    const raised = raisedBy(o.rows, b);
    const alone = o.open.filter(c => (typeof c === 'string' ? c : c.fingerprint) === fp).length === 1;
    const bare = parsePassQualifiedLedgerId(id)?.bareId;
    const bareOf = (v: unknown) => (typeof v === 'string' ? parsePassQualifiedLedgerId(v)?.bareId ?? v : undefined);
    const bareAlone = !!bare && raised.some(x => x.f.ledger_id === bare)
      && o.open.filter(c => { const n = nameOf(c); return bareOf(n) === bare || n.endsWith(':' + bare); }).length === 1
      && !o.rows.some(r => findingsOf(r).some(f => bareOf(f.ledger_id) === bare && !rowFindingMatchesOpenId(r, f, id, fp)));
    const t = trailers.find(x => x.finding === id || (alone && x.finding === fp) || (bareAlone && x.finding === bare));
    if (!t || !raised.length || raised.some(x => x.f.gate !== undefined || isSecurityFinding(x.f)) || isSecurityFinding(t.finding) || isSecurityFinding(fp) || isSecurityFinding(id)) return [];
    const review = cleanReviewOf(cwd, o.rows, Math.max(...raised.map(x => rowTime(x.r))), t.commit, o.head);
    return review ? [{ id, commit: t.commit, review: review.commit_full as string }] : [];
  });
}

/**
 * The GSKI-1 #4 route, for a fix commit with no trailer: an open blocker closes when a commit made after every row that holds it open
 * (not an ancestor of any of their commits) changed the finding's own line (its `path:line:category` fingerprint does not map unchanged
 * through that commit: traceFinding returns 'changed', never for a binary file or a git error), and a later complete full review that read the whole PR (cleanReviewOf with `whole`: a pass 1 or
 * the read-only final review, never a repeat round that read only its range) holding that commit read it clean. The invariant that keeps a
 * real blocker open: a finding with no line, a raising row with no commit or another fingerprint under the same ledger id (ids restart per
 * /ship run), a gate finding, a bare raw security fingerprint with no opaque ledger id (preventing public PR body leaks),
 * a commit that left the finding's line as it was, a change made only before it was raised, a review of only a range, and a
 * later round (or sibling voice row) that left anything open never close. A ledger-identified security finding closes here
 * only after a descendant commit changes its line and a completed whole-PR review verifies blocking=0 across voices.
 */
export function clearByReview(cwd: string, o: { head: string; baseRef: string; rows: readonly Row[]; open: readonly OpenBlocker[] }): TrailerClearing[] {
  return o.open.flatMap(b => {
    const id = nameOf(b), fp = typeof b === 'string' ? b : b.fingerprint;
    const raised = raisedBy(o.rows, b).filter(x => x.f.fingerprint === fp);
    const m = /^(.+):([1-9]\d*):[^:\s]+$/.exec(fp);
    const isSec = isSecurityFinding(fp) || raised.some(x => isSecurityFinding(x.f));
    if (!m || !raised.length || raised.some(x => x.f.gate !== undefined) || isSecurityFinding(id) || (isSec && id === fp)) return [];
    const at = raised.map(x => String(x.r.commit_full));
    if (!at.every(c => SHA.test(c))) return [];
    const newest = raised.reduce((a, x) => (rowTime(x.r) >= rowTime(a.r) ? x : a)).r.commit_full as string;
    const after = Math.max(...raised.map(x => rowTime(x.r)));
    const traceFp = isSecurityFinding(fp) ? `${m[1]}:${m[2]}:check` : fp;
    const touched = (git(cwd, ['--literal-pathspecs', 'log', '--no-merges', '--format=%H', `${o.baseRef}..${o.head}`, '--', m[1]!]) ?? '').split('\n').map(c => c.trim()).filter(c => SHA.test(c));
    for (const fix of touched.filter(c => at.every(a => !ancestor(cwd, c, a)) && ancestor(cwd, newest, c) && traceFinding(cwd, traceFp, newest, c) === 'changed')) {
      const review = cleanReviewOf(cwd, o.rows, after, fix, o.head, true);
      if (review) return [{ id, commit: fix, review: review.commit_full as string }];
    }
    return [];
  });
}
