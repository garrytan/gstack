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
import { isLabOriginatedRecord, isLabSession, LAB_ACTIVE_ENV } from './lab-provenance';
import { isGstackActor } from './ruled-notes';
import { withFileLock } from './spend-ledger';
import { resolveStateRoot } from './state-root';
import { basePolicy, isAncestor, mergedTree, readView, riskOf, sha256, type View } from './simple-review-view';

type Env = NodeJS.ProcessEnv;
export type Mode = 'full' | 'recheck';
export interface Blocker { id: string; path: string; line: number; harm: string; proof: string; security: boolean; raised_by: string; raised_tree: string }
/** A blocker a reviewer claimed without proof. It holds the review open until a later reviewer answers it with proof. */
export interface Claim { id: string; text: string }
export interface Resolution { id: string; verdict: 'fixed' | 'not_a_bug'; by: string; commit: string; harm: string; proof: string; security: boolean; review: number }
export interface Review { reviewer: string; family: string; mode: Mode; complete: boolean; commit: string; tree: string; merge_base: string; product: string[]; reply: string; reply_sha256: string; at: string; /** What this reviewer said cannot be undone; null when it said nothing can. Read from the saved reply every time. */ lasting: string | null; /** Recorded in an experimental lab session: its blockers count, its passes and rechecks never do. */ lab?: true; /** Saved by version 1, which counted lab reviews and could keep half an answer: it is held to the same rule as a lab review. */ old?: true }
/** Whether a review's pass and rechecks count. Its blockers always do. */
const counts = (r: Review) => !r.lab && !r.old;
export interface State {
  /** 2 since a lab review never counts and `runs` counts every reviewer run. An older copy does neither, so it refuses to read or write this. */
  version: 1 | 2; branch: string; commit: string | null; reviewer: string[]; open_blockers: Blocker[]; resolutions: Resolution[]; unproven: Claim[];
  reviews: Review[];
  spent_usd: number; unpriced: number; /** Every run saved so far, priced or not; only ever grows. */ runs?: number;
}
export interface Reply { commit: string; tree: string; base: string; mode: Mode; checked: string[]; blockers: Array<{ path: string; line: number; harm: string; proof: string; security: boolean; claim: string }>; claims: string[]; recheck: Array<{ id: string; verdict: string; proof: string }>; notes: string[]; lasting: string | null }
export interface Status { open: Blocker[]; needs: string[]; families: string[] }

const REVIEW_REJECTION = /^\s*read_only_review\b/i;
const ONE_COMMIT = /^read_only_review\s+([0-9a-f]{40})$/i;
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every(text);

/** A usable reply, or why it is not one. An unusable reply is never a pass. Blockers without proof come back as claims. `saved` is for a reply already in the record: an earlier version kept one with more text after its answer, which is fine unless that text starts another answer. */
export function parseReply(raw: string, saved = false): { ok: true; reply: Reply } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!raw.trim()) return no('the reply is empty');
  const start = [...raw.matchAll(/(?<=^|\n)```json/g)].at(-1)?.index;
  let r: any;
  try {
    const [, json, after = ''] = start === undefined ? ['', raw] : /^```json[^\S\n]*\n([^]*?)\n```[^\S\n]*(?:\n([^]*))?$/.exec(raw.slice(start))!;
    if ((saved ? /```\s*json|\{\s*(?:"|$)/i : /\S/).test(after)) return no('the reply goes on after its json result');
    r = JSON.parse(json!);
  } catch { return no('the reply has no complete json result (crashed, refused or cut short)'); }
  if (!r || typeof r !== 'object' || !text(r.commit) || !text(r.tree) || !text(r.base) || (r.mode !== 'full' && r.mode !== 'recheck')) return no('the reply does not name the commit, tree, base and mode it reviewed');
  if (!texts(r.checked) || !r.checked.length) return no('the reply does not say what was checked');
  if (!Array.isArray(r.blockers) || !Array.isArray(r.recheck) || !texts(r.notes)) return no('blockers, recheck and notes must be lists, and every note must be text');
  const claims: string[] = [], blockers: Reply['blockers'] = [];
  for (const b of r.blockers) {
    const proven = b && text(b.harm) && b.proof && ['test', 'repro', 'trace'].includes(b.proof.kind) && text(b.proof.detail);
    if (!proven) claims.push(`${b?.path ?? 'unknown file'}:${b?.line ?? '?'} ${b?.harm ?? 'no description'}`);
    else blockers.push({ path: text(b.path) ? b.path : 'unknown file', line: Number.isInteger(b.line) ? b.line : 0, harm: b.harm, proof: `${b.proof.kind}: ${b.proof.detail}`, security: b.security !== false, claim: text(b.claim) ? b.claim : '' });
  }
  const recheck = r.recheck.filter((c: any) => c && text(c.id) && text(c.verdict)).map((c: any) => ({ id: c.id, verdict: c.verdict, proof: text(c.proof) ? c.proof : '' }));
  const h = r.lasting_harm, answered = h && typeof h.possible === 'boolean' && text(h.why);
  const lasting = !answered ? 'the reviewer did not answer whether harm could last' : h.possible ? h.why.trim() : null;
  return { ok: true, reply: { commit: r.commit, tree: r.tree, base: r.base, mode: r.mode, checked: r.checked, blockers, claims, recheck, notes: r.notes, lasting } };
}

export interface Store { file: string; replies: string }
export function storeFor(cwd: string, branch: string, env: Env = process.env): Store {
  const dir = path.join(resolveStateRoot(env), 'projects', slugFromEnvironment(resolveStateRoot(env), cwd, { scope: 'repository', env }), 'simple-review');
  return { file: path.join(dir, `${branchKey(branch)}.json`), replies: path.join(dir, branchKey(branch)) };
}

/** Replays the saved replies in order. The only way a blocker opens or closes. */
function fold(reviews: readonly Review[], replies: readonly Reply[]): Pick<State, 'open_blockers' | 'resolutions' | 'unproven'> {
  let open: Blocker[] = [], unproven: Claim[] = [];
  const resolutions: Resolution[] = [];
  reviews.forEach((review, i) => {
    const reply = replies[i]!;
    for (const c of counts(review) ? reply.recheck : []) {
      if (c.proof && ['fixed', 'not_a_bug'].includes(c.verdict)) unproven = unproven.filter(u => u.id !== c.id);
      const b = open.find(o => o.id === c.id);
      if (!b || !c.proof) continue;
      const closes = c.verdict === 'fixed' ? review.tree !== b.raised_tree : c.verdict === 'not_a_bug' && review.reviewer === b.raised_by;
      if (!closes) continue;
      open = open.filter(o => o !== b);
      resolutions.push({ id: b.id, verdict: c.verdict as Resolution['verdict'], by: review.reviewer, commit: review.commit, harm: `${b.path}:${b.line} ${b.harm}`, proof: c.proof, security: b.security, review: i });
    }
    reply.blockers.forEach(({ claim, ...b }, n) => {
      if (counts(review)) unproven = unproven.filter(u => u.id !== claim);
      open.push({ id: `B${i + 1}.${n + 1}`, ...b, raised_by: review.reviewer, raised_tree: review.tree });
    });
    reply.claims.forEach((text, n) => unproven.push({ id: `C${i + 1}.${n + 1}`, text }));
  });
  return { open_blockers: open, resolutions, unproven };
}

/** The branch's record, checked against its saved replies. Throws when a reply is missing or changed, or the record disagrees with the replies. `retrying` is the hash of a reply being recorded again after a crash left its file behind. */
export function load(store: Store, branch: string, retrying?: string): State {
  const saved = (fs.existsSync(store.replies) ? fs.readdirSync(store.replies) : []).filter(f => !f.includes('.tmp.') && !(retrying && f.endsWith(`-${retrying.slice(0, 12)}.txt`)));
  if (!fs.existsSync(store.file)) {
    if (saved.length) throw new Error(`the review record is gone but ${saved.length} saved reply file(s) remain in ${store.replies}: restore ${store.file}`);
    return { version: 2, branch, commit: null, reviewer: [], open_blockers: [], resolutions: [], unproven: [], reviews: [], spent_usd: 0, unpriced: 0, runs: 0 };
  }
  const s = JSON.parse(fs.readFileSync(store.file, 'utf8')) as State;
  if ((s.version !== 1 && s.version !== 2) || s.branch !== branch || !Array.isArray(s.reviews) || !(Number.isFinite(s.spent_usd) && s.spent_usd >= 0) || !(Number.isInteger(s.unpriced) && s.unpriced >= 0) || !(s.runs === undefined || Number.isInteger(s.runs))) throw new Error(`the review record ${store.file} is not readable`);
  const replies = s.reviews.map(r => {
    const file = path.join(store.replies, path.basename(r.reply));
    if (!fs.existsSync(file)) throw new Error(`the saved reply from ${r.reviewer} is missing (${file}); restore it`);
    const raw = fs.readFileSync(file, 'utf8');
    if (sha256(raw) !== r.reply_sha256) throw new Error(`the saved reply from ${r.reviewer} no longer matches its hash (${file}); restore it`);
    const p = parseReply(raw, true);
    if (!p.ok) throw new Error(`the saved reply from ${r.reviewer} is not complete: ${p.reason}`);
    if (p.reply.commit !== r.commit || p.reply.tree !== r.tree || p.reply.base !== r.merge_base || p.reply.mode !== r.mode || r.complete !== (!p.reply.claims.length && counts(r))) throw new Error(`the record of the review by ${r.reviewer} does not match its saved reply; restore ${store.file}`);
    return p.reply;
  });
  s.runs = Math.max(s.runs ?? 0, s.reviews.length, s.unpriced);
  s.reviews.forEach((r, i) => { r.lasting = replies[i]!.lasting; });
  const known = new Set(s.reviews.map(r => path.basename(r.reply))), stray = saved.find(f => !known.has(f));
  if (stray) throw new Error(`${path.join(store.replies, stray)} is a saved reply the record does not list: record it again`);
  const derived = fold(s.reviews, replies);
  if (JSON.stringify(derived) !== JSON.stringify({ open_blockers: s.open_blockers, resolutions: s.resolutions, unproven: s.unproven })) throw new Error(`the open blockers in ${store.file} do not match the saved replies; restore the file`);
  if (s.version === 1) {
    s.reviews.forEach(r => { r.old = true; r.complete = false; });
    Object.assign(s, fold(s.reviews, replies), { version: 2, reviewer: [] });
  }
  return s;
}

/** Why this branch needs a second reviewer: what the diff shows, plus what any reviewer raised. A reviewer can add a reason and never remove one. */
export const risks = (v: View, s: State): string[] => [...v.risk, ...new Set(s.reviews.flatMap(r => r.lasting === null ? [] : [`harm that may last: ${r.lasting}`]))];

/** Whether complete full reviews read every product file in this range. A review of a narrower range (another base) does not count. */
const covered = (cwd: string, v: View, reviews: readonly Review[]) => {
  const full = reviews.filter(r => r.complete && r.mode === 'full' && isAncestor(cwd, r.merge_base, v.mergeBase)), read = new Set(full.flatMap(r => r.product));
  return full.length > 0 && v.product.every(p => read.has(p));
};
/** Whether a review saw what is here now: this tree on this base, or that tree with a newer base merged in and nothing else. */
const current = (cwd: string, v: View, r: Review) => isAncestor(cwd, r.commit, v.commit)
  && (r.merge_base === v.mergeBase ? r.tree === v.tree : isAncestor(cwd, r.merge_base, v.mergeBase) && mergedTree(cwd, r.commit, v.mergeBase) === v.tree);
/** The last complete review, by one family or by anyone. An older review never counts: later ones may have fixed what it saw. */
export const lastReview = (s: State, family?: string) => s.reviews.findLast(r => r.complete && (!family || r.family === family));

/** Whether a family's last review still stands: it saw exactly this, or nothing risky changed since and no later reviewer raised lasting harm in contents this family did not read; and no security blocker was closed after it. */
function stands(cwd: string, v: View, s: State, family: string): boolean {
  const r = lastReview(s, family);
  if (!r || s.resolutions.some(x => x.security && x.review > s.reviews.indexOf(r))) return false;
  if (current(cwd, v, r)) return true;
  if (!isAncestor(cwd, r.commit, v.commit) || s.reviews.slice(s.reviews.indexOf(r) + 1).some(x => x.lasting !== null && (x.tree !== r.tree || x.merge_base !== r.merge_base))) return false;
  return riskOf(cwd, r.commit, v.commit, [...new Set([...v.files, ...r.product])], basePolicy(cwd, v.mergeBase, v.base).riskPaths).length === 0;
}

export function modeFor(cwd: string, v: View, s: State, family: string): Mode {
  return covered(cwd, v, risks(v, s).length ? s.reviews.filter(r => r.family === family) : s.reviews) ? 'recheck' : 'full';
}

export function status(cwd: string, v: View, s: State): Status {
  const needs: string[] = [], open = s.open_blockers, last = lastReview(s), whole = covered(cwd, v, s.reviews), sensitive = risks(v, s).length > 0;
  if (!v.clean) needs.push('commit or remove the uncommitted changes');
  if (open.length) needs.push(`${open.length} open blocker(s): ${open.map(b => b.id).join(', ')}; fix each one, then have a reviewer recheck it`);
  if (s.unproven.length) needs.push(`${s.unproven.length} claim(s) without proof: ${s.unproven.map(c => c.id).join(', ')}; the next reviewer must prove or dismiss each one`);
  if (!whole) needs.push(`a full review of commit ${v.commit.slice(0, 12)}`);
  else if (!last || !current(cwd, v, last)) needs.push(`a recheck review of commit ${v.commit.slice(0, 12)}`);
  const families = [...new Set(s.reviews.map(r => r.family))].filter(f => (!sensitive || covered(cwd, v, s.reviews.filter(r => r.family === f))) && stands(cwd, v, s, f));
  if (sensitive && families.length < 2) needs.push(`a sensitive change needs reviewers from two model families (have: ${families.join(', ') || 'none'})`);
  return { open, needs, families };
}

/** Owner holds: a rejected ship, merge or owner-hold approval, or a refused review no person has since approved for the same scope or this commit. An unreadable store holds. A refusal counts from any session; an approval from a lab session never lifts one. */
export function holds(cwd: string, branch: string, commit: string, env: Env = process.env): string[] {
  const out = [...new Set([env, { ...env, [LAB_ACTIVE_ENV]: undefined }].flatMap(e => readActiveRejectedShipHolds(cwd, e, branch, { requireBranch: true, labRejections: true })).map(h => `owner hold on ${h.scope} (${h.id})`))];
  const loc = locate({ cwd, env, branch });
  if ('code' in loc) return [...out, `the approval record cannot be read (${loc.code})`];
  const read = readRecord(loc);
  if (read.state === 'unavailable') return [...out, 'the approval record cannot be read'];
  const rows = read.rows.filter(r => REVIEW_REJECTION.test(r.scope));
  const lifts = (a: (typeof rows)[number], r: (typeof rows)[number]) => a.outcome === 'approved' && !isLabOriginatedRecord(a)
    && !!a.by?.trim() && !isGstackActor(a.by) && !!a.words?.trim() && !a.words_by && Date.parse(a.recorded_at) > Date.parse(r.recorded_at)
    && (a.scope.trim() === r.scope.trim() || ONE_COMMIT.exec(a.scope.trim())?.[1]?.toLowerCase() === commit);
  return [...out, ...rows.filter(r => r.outcome === 'rejected' && !rows.some(a => lifts(a, r))).map(r => `the owner refused this review (${r.id})`)];
}

/** Why no new reviewer may start, from the owner's spend cap: reached, unreadable, or set while an earlier review has no known price. */
export function spendStop(s: State, env: Env = process.env): string | null {
  const raw = env.GSTACK_OBJECTIVE_MAX_COST_USD?.trim();
  if (!raw) return null;
  const cap = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(cap)) return `GSTACK_OBJECTIVE_MAX_COST_USD is not a number`;
  if (s.unpriced) return `a spend cap is set but ${s.unpriced} of ${s.runs} reviewer run(s), refused replies included, have no recorded cost; add their total with: gstack-simple-review settle --through ${s.runs} --cost <total usd>`;
  return s.spent_usd + 1e-9 >= cap ? `the spend cap is reached ($${s.spent_usd.toFixed(2)} of $${cap.toFixed(2)})` : null;
}

function addCost(s: State, usd: number): void {
  const total = s.spent_usd + usd;
  if (!(usd >= 0) || !Number.isFinite(total)) throw new Error('a cost must be a dollar amount');
  s.spent_usd = total;
}

/** Adds the total cost of the reviewer runs saved without one, refused replies included. `through` is how many runs the caller saw in all: the total only grows, so a run saved since then is never priced by accident. */
export function settle(store: Store, branch: string, usd: number, through: number): { ok: true; state: State } | { ok: false; reason: string } {
  return withFileLock(store.file, () => {
    const s = load(store, branch);
    if (!s.unpriced) return { ok: false, reason: 'every reviewer run already has a cost' };
    if (s.runs !== through) return { ok: false, reason: `${s.runs} reviewer run(s) are saved now, not ${through}, and ${s.unpriced} have no cost; add those up and use --through ${s.runs}` };
    addCost(s, usd); s.unpriced = 0;
    atomicWriteSync(store.file, JSON.stringify(s, null, 1) + '\n', { mode: 0o600 });
    return { ok: true, state: s };
  });
}

export interface RecordInput { reviewer: string; family: string; raw: string; cost?: number }
/** Saves one reviewer reply. An unusable reply, or one for another commit, is not a review; only its cost is kept. A reply with unproven claims keeps its proven blockers but does not count as a finished review. Neither does one recorded in a lab session. */
export function record(cwd: string, store: Store, v: View, input: RecordInput, env: Env = process.env): { ok: true; state: State; notes: string[] } | { ok: false; reason: string } {
  const reviewer = input.reviewer.trim(), family = input.family.trim().toLowerCase();
  if (!reviewer || !family || /^(author|self|me)$/i.test(reviewer)) return { ok: false, reason: 'name the independent reviewer and its model family; the author cannot review' };
  return withFileLock(store.file, () => {
    const s = load(store, v.branch, sha256(input.raw));
    const save = () => atomicWriteSync(store.file, JSON.stringify(s, null, 1) + '\n', { mode: 0o600 });
    const refuse = (reason: string) => { save(); return { ok: false as const, reason }; };
    if (input.cost === undefined) s.unpriced += 1; else addCost(s, input.cost);
    s.runs! += 1;
    const p = parseReply(input.raw);
    if (!p.ok) return refuse(`${p.reason}. Nothing passed; run the review again`);
    if (!v.clean || p.reply.commit !== v.commit || p.reply.tree !== v.tree || p.reply.base !== v.mergeBase) return refuse('the code or its base changed since this review started. Run the review again on the current commit');
    const need = modeFor(cwd, v, s, family);
    if (need === 'full' && p.reply.mode !== 'full') return refuse('this commit needs a full review, and the reply only rechecked corrections');
    const name = `${String(s.reviews.length + 1).padStart(3, '0')}-${sha256(input.raw).slice(0, 12)}.txt`;
    fs.mkdirSync(store.replies, { recursive: true, mode: 0o700 });
    atomicWriteSync(path.join(store.replies, name), input.raw, { mode: 0o600 });
    const lab = isLabSession(env);
    s.reviews.push({ reviewer, family, mode: p.reply.mode, ...(lab ? { lab } : {}), complete: !p.reply.claims.length && !lab, commit: v.commit, tree: v.tree, merge_base: v.mergeBase, product: v.product, reply: name, reply_sha256: sha256(input.raw), at: new Date().toISOString(), lasting: p.reply.lasting });
    const replies = s.reviews.map(r => parseReply(fs.readFileSync(path.join(store.replies, r.reply), 'utf8'), true)).map(r => (r as { reply: Reply }).reply);
    Object.assign(s, fold(s.reviews, replies), { commit: v.commit, reviewer: [...new Set(s.reviews.filter(r => r.complete && current(cwd, v, r)).map(r => r.reviewer))] });
    save();
    return { ok: true, state: s, notes: lab ? [...p.reply.notes, 'recorded in a lab session: its blockers count, but it does not count as a review'] : p.reply.notes };
  });
}

/** Every reason this exact commit may not ship; empty means it may. Reads GitHub first and the record last, so a blocker or hold saved meanwhile counts. */
export async function shipProblems(cwd: string, store: Store, v: View, pr: { repo: string; number: string }, gh: GhRunner, env: Env = process.env): Promise<string[]> {
  const out: string[] = [];
  const ci = await runCiGate({ repo: pr.repo, pr: pr.number, expectHead: v.commit, excludes: [], waitSeconds: 0, intervalSeconds: 60, registrationWaitSeconds: 0 }, gh);
  if (ci.verdict !== 'PASS') out.push(`required checks: ${ci.verdict} ${ci.lines.find(l => /^(CHECK|CAUSE)/.test(l)) ?? ''}`.trim());
  const r = gh(['pr', 'view', pr.number, '--repo', pr.repo, '--json', 'state,isDraft,headRefOid,headRefName,baseRefName,mergeStateStatus']);
  let info: any = null;
  try { info = r.status === 0 ? JSON.parse(r.stdout) : null; } catch { info = null; }
  if (!info) out.push('GitHub did not return the pull request');
  else {
    if (info.state !== 'OPEN' || info.isDraft) out.push('the pull request is not open and ready');
    if (info.headRefOid !== v.commit || info.headRefName !== v.branch || info.baseRefName !== v.base) out.push('the pull request is not this branch at this commit');
    if (info.mergeStateStatus !== 'CLEAN') out.push(`GitHub's branch rules are not satisfied (${info.mergeStateStatus})`);
  }
  const now = readView(cwd, v.base);
  if (now.commit !== v.commit || now.branch !== v.branch) out.push('the commit moved while it was being checked');
  return [...status(cwd, now, load(store, v.branch)).needs, ...holds(cwd, v.branch, v.commit, env), ...out];
}

/** The line that may go in a public pull request: counts only, never a finding's text, file or line. */
export function publicLine(v: View, s: State, st: Status): string {
  const reviews = s.reviews.filter(counts).length, resolved = s.resolutions.length;
  return `Independent review of ${v.commit.slice(0, 12)}: ${st.needs.length ? 'not finished' : 'passed'}. ${reviews} review(s), ${resolved} blocker(s) resolved, ${st.open.length} open${st.open.length ? ' (details are kept private)' : ''}.`;
}
