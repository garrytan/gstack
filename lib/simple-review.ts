/**
 * simple-review: a small review path (docs/simple-review.md). One independent
 * review of the final diff, a second one from another model family when the
 * diff is risky, and one record per branch: the commit, the reviewers, the
 * open blockers and how each closed one was resolved.
 *
 * Only a saved reviewer reply can add a review, open a blocker or close one.
 * Open blockers are recomputed from those replies on every read, so no caller
 * can supply a count, a status or an approval in their place.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey, locate, readRecord } from './approval-record';
import { slugFromEnvironment } from './bin-context';
import { readActiveRejectedShipHolds } from './branch-review-rounds';
import { runCiGate, type GhRunner } from './ci-gate';
import { atomicWriteSync } from './fs-atomic';
import { isGstackActor } from './ruled-notes';
import { withFileLock } from './spend-ledger';
import { resolveStateRoot } from './state-root';
import { basePolicy, git, isAncestor, riskOf, sha256, type View } from './simple-review-view';

type Env = NodeJS.ProcessEnv;
export type Mode = 'full' | 'recheck';
export interface Blocker { id: string; path: string; line: number; harm: string; proof: string; security: boolean; raised_by: string; raised_diff: string }
export interface Resolution { id: string; verdict: 'fixed' | 'not_a_bug'; by: string; commit: string; proof: string; security: boolean; review: number }
export interface Review { reviewer: string; family: string; mode: Mode; commit: string; tree: string; diff_id: string; product: string[]; reply: string; reply_sha256: string; at: string }
export interface State {
  version: 1; branch: string; commit: string | null; reviewer: string[]; open_blockers: Blocker[]; resolutions: Resolution[];
  reviews: Review[];
  /** Blockers a rejected reply claimed without proof; the next reviewer must prove or dismiss them. */
  unproven: string[];
  spent_usd: number; unpriced: number;
}
export interface Reply { commit: string; tree: string; mode: Mode; checked: string[]; blockers: Array<{ path: string; line: number; harm: string; proof: string; security: boolean }>; recheck: Array<{ id: string; verdict: string; proof: string }>; notes: string[] }
export interface Status { open: Blocker[]; needs: string[]; families: string[] }

const REVIEW_REJECTION = /^\s*read_only_review\b/i;
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every(text);

/** A complete reply, or why it is not one. An incomplete reply is never a pass; claims it could not prove are returned so they are not lost. */
export function parseReply(raw: string): { ok: true; reply: Reply } | { ok: false; reason: string; claims: string[] } {
  const no = (reason: string, claims: string[] = []) => ({ ok: false as const, reason, claims });
  if (!raw.trim()) return no('the reply is empty');
  const fences = [...raw.matchAll(/^```json\s*\n([\s\S]*?)\n```\s*$/gm)];
  let r: any;
  try { r = JSON.parse(fences.length ? fences.at(-1)![1]! : raw); } catch { return no('the reply has no complete json result (crashed, refused or cut short)'); }
  if (!r || typeof r !== 'object' || !text(r.commit) || !text(r.tree) || (r.mode !== 'full' && r.mode !== 'recheck')) return no('the reply does not name the commit, tree and mode it reviewed');
  if (!texts(r.checked) || !r.checked.length) return no('the reply does not say what was checked');
  if (!Array.isArray(r.blockers) || !Array.isArray(r.recheck) || !texts(r.notes)) return no('blockers, recheck and notes must be lists, and every note must be text');
  const claims: string[] = [], blockers: Reply['blockers'] = [];
  for (const b of r.blockers) {
    const proven = b && text(b.harm) && b.proof && ['test', 'repro', 'trace'].includes(b.proof.kind) && text(b.proof.detail);
    if (!proven) claims.push(`${b?.path ?? 'unknown file'}:${b?.line ?? '?'} ${b?.harm ?? 'no description'}`);
    else blockers.push({ path: text(b.path) ? b.path : 'unknown file', line: Number.isInteger(b.line) ? b.line : 0, harm: b.harm, proof: `${b.proof.kind}: ${b.proof.detail}`, security: b.security !== false });
  }
  if (claims.length) return no(`${claims.length} blocker(s) came without a harm and a test, reproduction or trace: ${claims.join('; ')}`, claims);
  const recheck = r.recheck.filter((c: any) => c && text(c.id) && text(c.verdict)).map((c: any) => ({ id: c.id, verdict: c.verdict, proof: text(c.proof) ? c.proof : '' }));
  return { ok: true, reply: { commit: r.commit, tree: r.tree, mode: r.mode, checked: r.checked, blockers, recheck, notes: r.notes } };
}

export interface Store { file: string; replies: string }
export function storeFor(cwd: string, branch: string, env: Env = process.env): Store {
  const dir = path.join(resolveStateRoot(env), 'projects', slugFromEnvironment(resolveStateRoot(env), cwd, { scope: 'repository', env }), 'simple-review');
  return { file: path.join(dir, `${branchKey(branch)}.json`), replies: path.join(dir, branchKey(branch)) };
}

/** Replays the saved replies in order. The only way a blocker opens or closes. */
function fold(reviews: readonly Review[], replies: readonly Reply[]): Pick<State, 'open_blockers' | 'resolutions'> {
  let open: Blocker[] = [];
  const resolutions: Resolution[] = [];
  reviews.forEach((review, i) => {
    const reply = replies[i]!;
    for (const c of reply.recheck) {
      const b = open.find(o => o.id === c.id);
      if (!b || !c.proof) continue;
      const closes = c.verdict === 'fixed' ? review.diff_id !== b.raised_diff : c.verdict === 'not_a_bug' && review.reviewer === b.raised_by;
      if (!closes) continue;
      open = open.filter(o => o !== b);
      resolutions.push({ id: b.id, verdict: c.verdict as Resolution['verdict'], by: review.reviewer, commit: review.commit, proof: c.proof, security: b.security, review: i });
    }
    reply.blockers.forEach((b, n) => open.push({ id: `B${i + 1}.${n + 1}`, ...b, raised_by: review.reviewer, raised_diff: review.diff_id }));
  });
  return { open_blockers: open, resolutions };
}

/** The branch's record, checked against its saved replies. Throws when a reply is missing or changed, or the record disagrees with the replies. `retrying` is the hash of a reply being recorded again after a crash left its file behind. */
export function load(store: Store, branch: string, retrying?: string): State {
  const saved = (fs.existsSync(store.replies) ? fs.readdirSync(store.replies) : []).filter(f => !f.includes('.tmp.') && !(retrying && f.endsWith(`-${retrying.slice(0, 12)}.txt`)));
  if (!fs.existsSync(store.file)) {
    if (saved.length) throw new Error(`the review record is gone but ${saved.length} saved reply file(s) remain in ${store.replies}: restore ${store.file}`);
    return { version: 1, branch, commit: null, reviewer: [], open_blockers: [], resolutions: [], reviews: [], unproven: [], spent_usd: 0, unpriced: 0 };
  }
  const s = JSON.parse(fs.readFileSync(store.file, 'utf8')) as State;
  if (s.version !== 1 || s.branch !== branch || !Array.isArray(s.reviews)) throw new Error(`the review record ${store.file} is not readable`);
  const replies = s.reviews.map(r => {
    const file = path.join(store.replies, path.basename(r.reply));
    if (!fs.existsSync(file)) throw new Error(`the saved reply from ${r.reviewer} is missing (${file}); restore it`);
    const raw = fs.readFileSync(file, 'utf8');
    if (sha256(raw) !== r.reply_sha256) throw new Error(`the saved reply from ${r.reviewer} no longer matches its hash (${file}); restore it`);
    const p = parseReply(raw);
    if (!p.ok) throw new Error(`the saved reply from ${r.reviewer} is not complete: ${p.reason}`);
    return p.reply;
  });
  const known = new Set(s.reviews.map(r => path.basename(r.reply))), stray = saved.find(f => !known.has(f));
  if (stray) throw new Error(`${path.join(store.replies, stray)} is a saved reply the record does not list: record it again`);
  const derived = fold(s.reviews, replies);
  if (JSON.stringify(derived) !== JSON.stringify({ open_blockers: s.open_blockers, resolutions: s.resolutions })) throw new Error(`the open blockers in ${store.file} do not match the saved replies; restore the file`);
  return s;
}

const covered = (reviews: readonly Review[], product: readonly string[]) => {
  const read = new Set(reviews.filter(r => r.mode === 'full').flatMap(r => r.product));
  return reviews.some(r => r.mode === 'full') && product.every(p => read.has(p));
};
const current = (cwd: string, v: View, r: Review) => (r.commit === v.commit && r.tree === v.tree) || (r.diff_id === v.diffId && isAncestor(cwd, r.commit, v.commit));

/** Whether a family's last review still stands: it saw this exact diff, or nothing risky changed since and no security blocker was closed after it. */
function stands(cwd: string, v: View, s: State, family: string): boolean {
  const last = s.reviews.findLastIndex(r => r.family === family), r = s.reviews[last]!;
  if (s.reviews.some(x => x.family === family && current(cwd, v, x)) && !s.resolutions.some(x => x.security && x.review > last)) return true;
  if (!isAncestor(cwd, r.commit, v.commit) || s.resolutions.some(x => x.security && x.review > last)) return false;
  return riskOf(cwd, r.commit, v.commit, [...new Set([...v.files, ...r.product])], basePolicy(cwd, v.mergeBase, v.base).riskPaths).length === 0;
}

export function modeFor(v: View, s: State, family?: string): Mode {
  const mine = v.risk.length && family ? s.reviews.filter(r => r.family === family) : s.reviews;
  return covered(mine, v.product) ? 'recheck' : 'full';
}

export function status(cwd: string, v: View, s: State): Status {
  const needs: string[] = [], open = s.open_blockers;
  if (!v.clean) needs.push('commit or remove the uncommitted changes');
  if (open.length) needs.push(`${open.length} open blocker(s): ${open.map(b => b.id).join(', ')}; fix each one, then have a reviewer recheck it`);
  const families = [...new Set(s.reviews.map(r => r.family))].filter(f => (v.risk.length ? covered(s.reviews.filter(r => r.family === f), v.product) : true) && stands(cwd, v, s, f));
  if (!s.reviews.some(r => current(cwd, v, r))) needs.push(`a ${modeFor(v, s)} review of commit ${v.commit.slice(0, 12)}`);
  else if (!covered(s.reviews, v.product)) needs.push('a full review: files were added that no full review has read');
  if (v.risk.length && families.length < 2) needs.push(`a sensitive change needs reviewers from two model families (have: ${families.join(', ') || 'none'})`);
  return { open, needs, families };
}

/** Owner holds: a rejected ship, merge or owner-hold approval, or a rejected review authorization no person has since approved. An unreadable store holds. */
export function holds(cwd: string, branch: string, env: Env = process.env): string[] {
  const out = readActiveRejectedShipHolds(cwd, env, branch, { requireBranch: true }).map(h => `owner hold on ${h.scope} (${h.id})`);
  const loc = locate({ cwd, env, branch });
  if ('code' in loc) return [...out, `the approval record cannot be read (${loc.code})`];
  const read = readRecord(loc);
  if (read.state === 'unavailable') return [...out, 'the approval record cannot be read'];
  const last = read.rows.filter(r => REVIEW_REJECTION.test(r.scope) && (r.outcome === 'rejected' || (r.outcome === 'approved' && !isGstackActor(r.by)))).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at)).at(-1);
  return last?.outcome === 'rejected' ? [...out, `the owner refused this review (${last.id})`] : out;
}

/** Why no new reviewer may start, from the owner's spend cap: reached, unreadable, or set while an earlier review has no known price. */
export function spendStop(s: State, env: Env = process.env): string | null {
  const raw = env.GSTACK_OBJECTIVE_MAX_COST_USD?.trim();
  if (!raw) return null;
  const cap = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(cap)) return `GSTACK_OBJECTIVE_MAX_COST_USD is not a number`;
  if (s.unpriced) return `a spend cap is set but ${s.unpriced} review(s) have no recorded cost; pass --cost when recording`;
  return s.spent_usd >= cap ? `the spend cap is reached ($${s.spent_usd.toFixed(2)} of $${cap.toFixed(2)})` : null;
}

export interface RecordInput { reviewer: string; family: string; raw: string; cost?: number }
/** Saves one reviewer reply. An incomplete reply, or one for another commit, is not saved as a review; its cost and any unproven claims are. */
export function record(cwd: string, store: Store, v: View, input: RecordInput): { ok: true; state: State; notes: string[] } | { ok: false; reason: string } {
  const reviewer = input.reviewer.trim(), family = input.family.trim().toLowerCase();
  if (!reviewer || !family || /^(author|self|me)$/i.test(reviewer)) return { ok: false, reason: 'name the independent reviewer and its model family; the author cannot review' };
  return withFileLock(store.file, () => {
    const s = load(store, v.branch, sha256(input.raw));
    const save = () => atomicWriteSync(store.file, JSON.stringify(s, null, 1) + '\n', { mode: 0o600 });
    const refuse = (reason: string, claims: string[] = []) => { s.unproven = [...new Set([...s.unproven, ...claims])]; save(); return { ok: false as const, reason }; };
    if (input.cost === undefined) s.unpriced += 1; else s.spent_usd += input.cost;
    const p = parseReply(input.raw);
    if (!p.ok) return refuse(`${p.reason}. Nothing passed; run the review again`, p.claims);
    if (!v.clean || p.reply.commit !== v.commit || p.reply.tree !== v.tree) return refuse('the code changed since this review started. Run the review again on the current commit');
    const need = modeFor(v, s, family);
    if (need === 'full' && p.reply.mode !== 'full') return refuse('this commit needs a full review, and the reply only rechecked corrections');
    const name = `${String(s.reviews.length + 1).padStart(3, '0')}-${sha256(input.raw).slice(0, 12)}.txt`;
    fs.mkdirSync(store.replies, { recursive: true, mode: 0o700 });
    atomicWriteSync(path.join(store.replies, name), input.raw, { mode: 0o600 });
    s.reviews.push({ reviewer, family, mode: p.reply.mode, commit: v.commit, tree: v.tree, diff_id: v.diffId, product: v.product, reply: name, reply_sha256: sha256(input.raw), at: new Date().toISOString() });
    const replies = s.reviews.map(r => parseReply(fs.readFileSync(path.join(store.replies, r.reply), 'utf8'))).map(r => (r as { reply: Reply }).reply);
    Object.assign(s, fold(s.reviews, replies), { commit: v.commit, reviewer: [...new Set(s.reviews.filter(r => current(cwd, v, r)).map(r => r.reviewer))], unproven: [] });
    save();
    return { ok: true, state: s, notes: p.reply.notes };
  });
}

/** Every reason this exact commit may not ship; empty means it may. Reads GitHub for the required checks, the branch rules and the PR's head. */
export async function shipProblems(cwd: string, v: View, s: State, pr: { repo: string; number: string }, gh: GhRunner, env: Env = process.env): Promise<string[]> {
  const out = [...status(cwd, v, s).needs, ...holds(cwd, v.branch, env)];
  const ci = await runCiGate({ repo: pr.repo, pr: pr.number, expectHead: v.commit, excludes: [], waitSeconds: 0, intervalSeconds: 60, registrationWaitSeconds: 0 }, gh);
  if (ci.verdict !== 'PASS') out.push(`required checks: ${ci.verdict} ${ci.lines.find(l => /^(CHECK|CAUSE)/.test(l)) ?? ''}`.trim());
  const r = gh(['pr', 'view', pr.number, '--repo', pr.repo, '--json', 'state,isDraft,headRefOid,headRefName,baseRefName,mergeStateStatus']);
  let info: any = null;
  try { info = r.status === 0 ? JSON.parse(r.stdout) : null; } catch { info = null; }
  if (!info) return [...out, 'GitHub did not return the pull request'];
  if (info.state !== 'OPEN' || info.isDraft) out.push('the pull request is not open and ready');
  if (info.headRefOid !== v.commit || info.headRefName !== v.branch || info.baseRefName !== v.base) out.push('the pull request is not this branch at this commit');
  if (info.mergeStateStatus !== 'CLEAN') out.push(`GitHub's branch rules are not satisfied (${info.mergeStateStatus})`);
  if (git(cwd, ['rev-parse', 'HEAD']).trim() !== v.commit) out.push('the commit moved while it was being checked');
  return out;
}

/** The line that may go in a public pull request: counts only, never a finding's text, file or line. */
export function publicLine(v: View, s: State, st: Status): string {
  const reviews = s.reviews.length, resolved = s.resolutions.length;
  return `Independent review of ${v.commit.slice(0, 12)}: ${st.needs.length ? 'not finished' : 'passed'}. ${reviews} review(s), ${resolved} blocker(s) resolved, ${st.open.length} open${st.open.length ? ' (details are kept private)' : ''}.`;
}
