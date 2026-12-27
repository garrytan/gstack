/**
 * The review log's rows (bin/gstack-review-log, bin/gstack-review-read): a review takes a token when it starts, and its row says which
 * content it read and whether that content is still what's checked out. The log informs the plan dashboard and `/review`'s Stop hook;
 * whether a pull request may merge is bin/gstack-land-check's question.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAuthoritativeForChannel, isLabOriginatedRecord, isLabSession, PROVENANCE_SPOOF_KEYS, stampToolProvenance } from './lab-provenance';
import { recordFinishProof } from './review-finish-proof';

const EDGE_CASE = ['edge-case-audit', 'adversarial-review'];
const DIFF_REVIEWS = new Set(['review', ...EDGE_CASE, 'codex-review', 'design-review-lite']);
const sameSkill = (a: unknown, b: string): boolean => a === b || (EDGE_CASE.includes(String(a)) && EDGE_CASE.includes(b));
/** What only the log writes, never the caller. */
const STAMPED = ['commit_full', 'tree', 'wtree', 'dirty', 'review_binding', 'review_freshness', 'finish_wtree', 'logged_branch_id'];
const TOKEN = /^[0-9a-f-]{36}$/;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
/** `converged` comes from /codex and from rows an older /review logged; a row without it is judged by the files alone. */
const unfinished = (rec: Record<string, any>): boolean => rec.completed !== true || rec.converged === false;
const startFile = (dir: string, token: string): string => join(dir, '.review-starts', `${token}.json`);

export function captureReviewStart(skill: string, env = process.env): string {
  if (!DIFF_REVIEWS.has(skill) || !env.GSTACK_STAMP_WTREE || !env.GSTACK_REVIEW_REPO) {
    throw new Error('cannot capture a diff review without a working-tree fingerprint');
  }
  mkdirSync(join(env.GSTACK_REVIEW_DIR!, '.review-starts'), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  writeFileSync(startFile(env.GSTACK_REVIEW_DIR!, token), JSON.stringify({
    skill, repo: env.GSTACK_REVIEW_REPO, branch: env.GSTACK_REVIEW_BRANCH, wtree: env.GSTACK_STAMP_WTREE, started_at: new Date().toISOString(),
    ...stampToolProvenance(env),
  }), { mode: 0o600, flag: 'wx' });
  return token;
}

/** True when `token` names an existing start that belongs to the opposite channel (lab or stable). */
export function isCrossChannelReviewToken(token: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!token || !TOKEN.test(token) || !env.GSTACK_REVIEW_DIR) return false;
  try { return isLabOriginatedRecord(JSON.parse(readFileSync(startFile(env.GSTACK_REVIEW_DIR, token), 'utf8'))) !== isLabSession(env); } catch { return false; }
}

/** The start `token` names, used up; undefined when it is gone or was another skill's, repository's or branch's. */
function takeStart(skill: string, token: string, env: NodeJS.ProcessEnv): Record<string, any> | undefined {
  if (!TOKEN.test(token)) return undefined;
  if (isCrossChannelReviewToken(token, env)) throw new Error(`gstack-review-log: refusing cross-channel review start token ${token}`);
  const file = startFile(env.GSTACK_REVIEW_DIR!, token);
  try {
    const saved = readFileSync(file, 'utf8');
    unlinkSync(file);
    const start = JSON.parse(saved);
    return sameSkill(start.skill, skill) && start.repo === env.GSTACK_REVIEW_REPO && start.branch === env.GSTACK_REVIEW_BRANCH && start.wtree ? start : undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`gstack-review-log: cannot consume review start: ${(e as Error).message}`);
    return undefined;
  }
}

/** The row as it is logged: the caller's fields plus what the log knows about the checkout. */
export function bindReview(given: Record<string, any>, token: string, env = process.env): Record<string, any> {
  const rec = { ...given };
  // /plan-eng-review's own rule: clean means nothing found and nothing left open.
  if (rec.skill === 'plan-eng-review' && rec.status === 'clean') {
    const open = ['issues_found', 'unresolved', 'critical_gaps'].filter(key => Number(rec[key]) > 0).map(key => `${key} ${rec[key]}`);
    if (open.length) throw new Error(`gstack-review-log: this review can't be logged as clean with ${open.join(', ')}. Log it with "status":"issues_open".`);
  }
  for (const key of [...STAMPED, ...PROVENANCE_SPOOF_KEYS]) delete rec[key];
  if (typeof rec.timestamp !== 'string' || !rec.timestamp.trim()) rec.timestamp = new Date().toISOString();
  if (env.GSTACK_STAMP_COMMIT_FULL) {
    rec.commit_full = env.GSTACK_STAMP_COMMIT_FULL;
    if (typeof rec.commit !== 'string' || !rec.commit.trim()) rec.commit = env.GSTACK_STAMP_COMMIT_SHORT || env.GSTACK_STAMP_COMMIT_FULL.slice(0, 7);
  }
  if (env.GSTACK_STAMP_TREE) rec.tree = env.GSTACK_STAMP_TREE;
  if (env.GSTACK_STAMP_DIRTY) rec.dirty = env.GSTACK_STAMP_DIRTY === 'true';
  Object.assign(rec, stampToolProvenance(env));
  if (env.GSTACK_REVIEW_BRANCH) rec.logged_branch_id = sha256(env.GSTACK_REVIEW_BRANCH);
  const end = env.GSTACK_STAMP_WTREE;
  if (!DIFF_REVIEWS.has(rec.skill)) return end ? { ...rec, wtree: end } : rec;

  const start = takeStart(rec.skill, token, env);
  // /review fixes what it finds, proves each fix and reads its own patch before it logs, so its fixes are part of what it read.
  const fixed = rec.skill === 'review' && Array.isArray(rec.findings) && rec.findings.some(f => f?.action === 'fixed' || f?.action === 'restored');
  const state = !start || !end ? 'uncaptured' : start.wtree !== end && !fixed ? 'changed' : unfinished(rec) ? 'incomplete' : 'verified';
  rec.review_binding = { state, start_wtree: start?.wtree, end_wtree: end, started_at: start?.started_at };
  if (state === 'verified') rec.wtree = end;
  // The Stop hook compares this fingerprint with the checkout later. A pass that changed files and reports no issue gets none: it read
  // something other than what it left behind.
  const reports = (Array.isArray(rec.findings) && rec.findings.length > 0) || [rec.issues_found, rec.auto_fixed, rec.fixed, rec.informational, rec.critical].some(n => Number(n) >= 1);
  if (start && rec.skill === 'review' && env.GSTACK_REVIEW_STATE_ROOT && (start.wtree === end || reports)) {
    const finish = recordFinishProof({ token, skill: rec.skill, repo: env.GSTACK_REVIEW_REPO!, stateRoot: env.GSTACK_REVIEW_STATE_ROOT,
      transientDirs: env.GSTACK_REVIEW_WTREE_OBJECTS ? [env.GSTACK_REVIEW_WTREE_OBJECTS] : [], env });
    if (finish) rec.finish_wtree = finish;
  }
  return rec;
}

/** Whether a review of the code read what is checked out now, and ended clean; undefined for rows about a plan. */
export function reviewFreshness(rec: Record<string, any>, currentWtree: string, env: Record<string, string | undefined> = process.env): { status: 'CURRENT' | 'STALE' | 'UNVERIFIED'; reason: string } | undefined {
  if (!DIFF_REVIEWS.has(rec.skill)) return undefined;
  if (!isAuthoritativeForChannel(rec, env)) return { status: 'UNVERIFIED', reason: 'a lab session logged it' };
  const binding = rec.review_binding;
  if (binding?.state === 'changed') return { status: 'STALE', reason: `the files changed while ${rec.skill} ran; read them again with nothing moving` };
  if (binding?.state !== 'verified' || unfinished(rec)) return { status: 'UNVERIFIED', reason: 'missing start capture or incomplete review' };
  if (!currentWtree || currentWtree === 'unknown' || binding.end_wtree !== currentWtree) return { status: 'STALE', reason: 'working-tree content differs from reviewed content' };
  const open = typeof rec.findings_open === 'number' ? rec.findings_open : typeof rec.issues_found === 'number' ? rec.issues_found : 0;
  return rec.status === 'clean' && open === 0 && !(rec.critical > 0) && !(rec.skill === 'codex-review' && rec.findings > (rec.findings_fixed ?? 0))
    ? { status: 'CURRENT', reason: 'completed clean pass on unchanged content' }
    : { status: 'UNVERIFIED', reason: 'review has unresolved findings or did not finish clean' };
}
