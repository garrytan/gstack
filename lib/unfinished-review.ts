/**
 * unfinished-review: the reviews of a branch that started and never ended. What such a review found is unknown, so `gstack-ship-queue
 * ready`, `verify --pin` and `land` refuse while one is on record. A review ends when its result is logged, or when it is cancelled
 * with a reason; one that already reported a serious finding can only be logged.
 *
 * Read from this machine's own records: the start tokens, each dispatched pass's run folder, and the review log.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ABORT_UUID_RE, isPlainRecord, verifyTokenFindingsDirZeroEvidence } from './branch-review-abort';
import { canonicalPath, isZeroReaderCancelledLedger, readLedgerEvents } from './branch-review-starts';
import { isRetiredReader } from './code-reviewers';
import { isAuthoritativeForChannel, stampToolProvenance } from './lab-provenance';
import { lostReviewHint, lostReviewId, reviewIsGone } from './lost-review';
import { ledgerBlockers } from './review-ledger';

type Env = Record<string, string | undefined>;
type Row = Record<string, any>;

export const CANCELLED_REVIEW_SKILL = 'review-cancelled';
/** What `--abort-start` records when its caller gives no reason. */
export const UNEXPLAINED_ABORT = 'zero-reader orphan start aborted';

const REVIEW_SKILLS = new Set(['review', 'codex-review', 'adversarial-review', 'edge-case-audit']);
const VOICE_SKILLS = new Set(['adversarial-review', 'edge-case-audit', 'codex-review']);
/** A row that says no review ran, as when the second model could not be reached. */
const NEVER_RAN = /^(?:unavailable|skipped|not_run|not_required)$/i;
const NOT_SENT = new Set([undefined, 'planned', 'rendered']);
const READER_ENDED = new Set(['output', 'cancelled', 'quarantined', 'blocked']);

/** One dispatched pass of the branch: a Step 9 review, or its second-model readers when `voices`. */
export interface DispatchedPass { out?: string; ledger?: string; voices?: boolean; head: string; tree: string; started_at: string }
export interface ReviewHistory {
  stateRoot: string; slug: string; branches: readonly string[]; logs: readonly string[]; passes: readonly DispatchedPass[];
  /** Whether a commit is one of the branch's own, for a review started with no branch checked out. */
  holds: (sha: string) => boolean;
  /** The commit about to ship, and whether the owner ruled that it ships without the lost review `id`. */
  shipping: string; ruled: (id: string) => boolean;
}

export interface UnfinishedReview {
  /** What `--cancel` takes: the start token, or the run folder of a pass that has none. */
  id: string;
  skill: string; head: string; started_at: string;
  why: 'open' | 'logged_incomplete' | 'cancelled_without_reason';
  tokens: string[]; out?: string;
  /** A result was logged while a reviewer was still out, or before its findings were judged. */
  unread?: true;
  /** Why it can only be logged, never cancelled. */
  serious?: string;
  /** Set when nothing of it is left: how the owner ships without it. */
  lost?: string;
}

interface Start { token: string; file: string; skill: string; head: string; started_at: string; out?: string }

const finishedRow = (r: Row, voice: boolean): boolean => r.completed === true && (voice ? VOICE_SKILLS.has(r.skill) : r.skill === 'review');
const ms = (at: unknown): number => Date.parse(String(at ?? '')) || 0;
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const startsDir = (h: ReviewHistory) => path.join(h.stateRoot, 'projects', h.slug, '.review-starts');

function readStarts(h: ReviewHistory, env: Env): Start[] {
  let names: string[];
  try { names = fs.readdirSync(startsDir(h)).sort(); } catch { return []; }
  return names.flatMap(name => {
    const token = name.replace(/(?:\.aborting)?\.json$/, ''), file = path.join(startsDir(h), name);
    if (token === name || !ABORT_UUID_RE.test(token)) return [];
    let s: unknown;
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; }
    if (!isPlainRecord(s)) return [{ token, file, skill: 'unreadable', head: '', started_at: '' }];
    const branch = text(s.branch), head = text(s.head).toLowerCase(), skill = text(s.skill);
    if (!isAuthoritativeForChannel(s, env) || !REVIEW_SKILLS.has(skill)) return [];
    if (branch && branch.toLowerCase() !== head ? !h.branches.includes(branch) : !h.holds(head)) return [];
    return [{ token, file, skill, head, started_at: text(s.started_at), ...(text(s.pass_out) ? { out: canonicalPath(text(s.pass_out)) } : {}) }];
  });
}

function readRows(h: ReviewHistory, env: Env): Row[] {
  return [...new Set(h.logs)].flatMap(file => {
    let log = '';
    try { log = fs.readFileSync(file, 'utf8'); } catch { return []; }
    return log.split('\n').flatMap(line => { try { const r = JSON.parse(line); return isPlainRecord(r) && isAuthoritativeForChannel(r, env) ? [r as Row] : []; } catch { return []; } });
  });
}

const manifestOf = (out: string | undefined): Row | undefined => {
  try { const m = JSON.parse(fs.readFileSync(path.join(out!, 'pass-manifest.json'), 'utf8')); return isPlainRecord(m) ? m : undefined; } catch { return undefined; }
};

/** Why what a pass reported rules out cancelling it. A folder that is gone, or that cannot be read, may have held anything. */
function seriousIn(pass: DispatchedPass, manifest: Row | undefined): string | undefined {
  if (!manifest) return `its run folder ${pass.out ?? ''} is gone or unreadable, so what it reported is unknown`.replace('  ', ' ');
  const ledger = pass.ledger ?? text(manifest.ledger);
  if (!ledger || !fs.existsSync(ledger)) return (manifest.readers ?? []).some((r: Row) => r.state === 'collected') ? 'its record of what the reviewers reported is gone' : undefined;
  try {
    const found = ledgerBlockers(ledger);
    return found.length ? `it already reported ${found.length} serious finding${found.length === 1 ? '' : 's'}: ${found.map(f => f.locus ?? f.id).join(', ')}` : undefined;
  } catch (e) { return `what its reviewers reported cannot be read (${(e as Error).message})`; }
}

/** Whether a reviewer is still out, or answered with findings nobody has judged. gstack no longer waits for a reviewer it has removed. */
function stillWaiting(ledger: string, manifest: Row | undefined): boolean {
  const events = readLedgerEvents(ledger), last = new Map<string, string>();
  const closed = new Set<string>((manifest?.readers ?? []).filter((r: Row) => r.quarantined || r.superseded_by || r.state === 'failed' || r.state === 'collected').map((r: Row) => String(r.reader)));
  for (const e of events) if (typeof e.reader === 'string' && !isRetiredReader(e.reader) && (e.event === 'sent' || READER_ENDED.has(String(e.event)))) last.set(e.reader, String(e.event));
  if ([...last].some(([reader, event]) => event === 'sent' && !closed.has(reader))) return true;
  const judged = events.findLastIndex(e => e.event === 'judge' && e.ok === true);
  return events.slice(judged + 1).some(e => e.event === 'output' && Array.isArray(e.ids) && e.ids.length > 0);
}

/** Whether no reviewer was ever given the change: a pass that was planned and dropped found nothing. */
const neverSent = (ledger: string, manifest: Row | undefined): boolean => Boolean(manifest) && !(manifest!.readers ?? []).some((r: Row) => !NOT_SENT.has(r.state) || r.path || r.output)
  && !readLedgerEvents(ledger).some(e => e.event === 'sent' || e.event === 'output' || e.event === 'judge');

/** Whether a log row records this pass, for one that never took a start token. Once its folder is gone, only a finished review begun later answers it. */
const loggedWithoutToken = (pass: DispatchedPass, rows: readonly Row[], gone: boolean): boolean => rows.some(r => gone
  ? finishedRow(r, pass.voices === true) && ms(r.review_binding?.started_at) > ms(pass.started_at)
  : (pass.voices ? VOICE_SKILLS.has(r.skill) : r.skill === 'review') && ms(r.timestamp) >= Math.floor(ms(pass.started_at) / 1000) * 1000
  && ([r.tree, r.wtree, r.review_binding?.start_wtree].includes(pass.tree) || (text(r.commit_full) || text(r.commit)) !== '' && pass.head.startsWith(text(r.commit_full) || text(r.commit))));

function unfinishedPass(h: ReviewHistory, pass: DispatchedPass, starts: readonly Start[], rows: readonly Row[]): UnfinishedReview | undefined {
  const manifest = manifestOf(pass.out), ledger = pass.ledger ?? text(manifest?.ledger);
  if (manifest?.retired_zero_readers === true || (ledger && isZeroReaderCancelledLedger(ledger, manifest))) return;
  const bound = Object.entries(isPlainRecord(manifest?.log_starts) ? manifest!.log_starts : {}).map(([key, token]) => ({ voice: /^voices|adversarial-review|edge-case-audit|codex-review/.test(key), token: String(token) }));
  const open = starts.filter(s => bound.some(b => b.token === s.token) || (s.out && s.out === (pass.out && canonicalPath(pass.out))));
  const openVoices = open.filter(s => VOICE_SKILLS.has(s.skill)), voices = bound.filter(b => b.voice);
  const serious = seriousIn(pass, manifest);
  // One row can stand for a pass whose other second-model reader never ran, so a leftover token counts only when none was used or something serious is waiting.
  const logged = bound.length || open.length
    ? open.length === openVoices.length && (!openVoices.length || (openVoices.length < voices.length && !serious))
    : loggedWithoutToken(pass, rows, !manifest);
  if (!bound.length && !open.length && neverSent(ledger, manifest)) return;
  if (logged && (!manifest || !stillWaiting(ledger, manifest))) return;
  const lost = reviewIsGone(pass) ? lostReviewId(pass, h.shipping) : undefined;
  if (lost && h.ruled(lost)) return;
  const first = open[0];
  return { id: first?.token ?? pass.out ?? '', skill: first?.skill ?? (pass.voices ? 'adversarial-review' : 'review'), head: pass.head, started_at: pass.started_at, why: 'open',
    tokens: open.map(s => s.token), ...(pass.out ? { out: pass.out } : {}), ...(logged ? { unread: true as const } : {}), ...(serious ? { serious } : {}),
    ...(lost ? { lost: lostReviewHint(lost, h.shipping, h.branches[0] ?? '') } : {}) };
}

function unfinishedStart(h: ReviewHistory, s: Start): UnfinishedReview {
  const said = verifyTokenFindingsDirZeroEvidence(h.stateRoot, s.token, s.token.toLowerCase());
  return { id: s.token, skill: s.skill, head: s.head, started_at: s.started_at, why: 'open', tokens: [s.token], ...(said.ok ? {} : { serious: `it already saved findings (${said.reason})` }) };
}

/** Every review of the branch that began on this machine and neither finished nor was cancelled with a reason. */
export function unfinishedReviews(h: ReviewHistory, env: Env = process.env): UnfinishedReview[] {
  const starts = readStarts(h, env), rows = readRows(h, env);
  const outs = new Set(h.passes.flatMap(p => (p.out ? [canonicalPath(p.out)] : [])));
  const passes = [...h.passes, ...starts.filter(s => s.out && !outs.has(s.out)).map(s => ({ out: s.out, voices: VOICE_SKILLS.has(s.skill), head: s.head, tree: '', started_at: s.started_at }))];
  const open = [...new Map(passes.flatMap(p => { const u = unfinishedPass(h, p, starts, rows); return u ? [[u.id, u] as const] : []; })).values()];
  const inPass = new Set(passes.flatMap(p => { const m = manifestOf(p.out); return isPlainRecord(m?.log_starts) ? Object.values(m!.log_starts).map(String) : []; }));
  const loose = starts.filter(s => !s.out && !inPass.has(s.token)).map(s => unfinishedStart(h, s));
  const cancelled = rows.filter(r => r.skill === CANCELLED_REVIEW_SKILL && text(r.reason));
  const names = (r: Row) => [text(r.cancelled), text(r.cancelled_out), ...(Array.isArray(r.cancelled_tokens) ? r.cancelled_tokens : [])];
  const isCancelled = (u: UnfinishedReview) => !u.serious && cancelled.some(r => names(r).some(n => n && (n === u.id || n === u.out)) && ms(r.timestamp) >= ms(u.started_at));
  const incomplete = rows.flatMap((r, i): UnfinishedReview[] => {
    const abort = r.skill === 'review-start-abort' && r.reason === UNEXPLAINED_ABORT;
    if (!abort && !(REVIEW_SKILLS.has(r.skill) && r.completed !== true && text(r.review_binding?.started_at) && !NEVER_RAN.test(text(r.status)))) return [];
    const skill = abort ? text(r.aborted_skill) : r.skill;
    if (rows.slice(i + 1).some(later => finishedRow(later, VOICE_SKILLS.has(skill)))) return [];
    const token = text(r.aborted_token);
    return [{ id: token, skill, head: text(r.commit_full).toLowerCase(), started_at: text(abort ? r.aborted_started_at : r.review_binding.started_at), why: abort ? 'cancelled_without_reason' : 'logged_incomplete', tokens: token ? [token] : [] }];
  });
  return [...open, ...loose, ...incomplete].filter(u => !isCancelled(u)).sort((a, b) => ms(a.started_at) - ms(b.started_at));
}

const LOG = 'gstack-review-log';
const cancelWith = (u: UnfinishedReview) => `${LOG} --cancel ${u.id} --reason "<why>"`;

/** The landing refusal for the oldest of them. */
export function unfinishedReviewProblem(open: readonly UnfinishedReview[]): { reason: string; fix: string } | undefined {
  const u = open[0];
  if (!u) return;
  const named = `a ${u.skill} of this branch that started${u.started_at ? ` ${u.started_at}` : ''}${u.head ? ` at ${u.head.slice(0, 12)}` : ''}${u.id ? ` (${u.id})` : ''}`;
  const more = open.length > 1 ? `; ${open.length - 1} more did not finish either` : '';
  if (u.why === 'cancelled_without_reason') return { reason: `${named} was cancelled with no reason on record${more}`, fix: `record why: ${cancelWith(u)}` };
  if (u.why === 'logged_incomplete') return { reason: `${named} was logged as not completed, so what it would have found is unknown${more}`, fix: `run that review again and let it finish, then log it with ${LOG}` };
  const gone = u.out !== undefined && !manifestOf(u.out), key = VOICE_SKILLS.has(u.skill) ? 'voices' : 'pass:review';
  const finish = u.unread ? 'collect and judge what its reviewers still owe with gstack-review-dispatch' : u.tokens.length ? `log its result with ${LOG} --finish ${u.tokens[0]}`
    : `log its result: ${LOG} --start ${u.skill}, then gstack-review-dispatch mark --manifest ${u.out}/pass-manifest.json --log-start ${key} --token <token>, then ${LOG} --finish <token>`;
  return { reason: `${named} never finished, so what it found is unknown${u.serious ? ` (${u.serious})` : ''}${more}`,
    fix: (u.unread ? `${finish}${u.serious ? '; it cannot be cancelled' : `, or cancel it with ${cancelWith(u)}`}` : gone && !u.tokens.length ? 'review the change again and let that review finish; this one cannot be cancelled' : u.serious ? `finish it and ${finish}; it cannot be cancelled` : `finish it and ${finish}, or cancel it with ${cancelWith(u)}`) + (u.lost ? `; ${u.lost}` : '') };
}

/** Cancel one unfinished review: its reason goes into the review log and its start tokens are used up. */
export function cancelReview(h: ReviewHistory, at: { log: string; head: string }, o: { id: string; reason: string }, env: Env = process.env): { ok: true; line: string } | { ok: false; error: string } {
  const fail = (why: string) => ({ ok: false as const, error: `CANCEL_REFUSED: ${why}` });
  const id = o.id.trim(), reason = o.reason.replace(/\s+/g, ' ').trim();
  if (!reason) return fail('a cancelled review needs a reason (--reason "<why>")');
  const names = new Set([id, canonicalPath(id)]);
  const open = unfinishedReviews(h, env), u = open.find(x => (x.id && names.has(x.id)) || (x.out && names.has(x.out)) || x.tokens.includes(id));
  if (!u) return fail(`no unfinished review ${id} on this branch`);
  if (u.why === 'logged_incomplete') return fail(`that review is already logged as not completed; run it again and let it finish`);
  if (u.serious) return fail(`${u.serious}; finish that review and log it instead`);
  const row = { event: CANCELLED_REVIEW_SKILL, skill: CANCELLED_REVIEW_SKILL, via: 'cancel', timestamp: new Date().toISOString(), status: 'cancelled', completed: false, converged: false,
    cancelled: u.id, cancelled_skill: u.skill, cancelled_tokens: u.tokens, ...(u.out ? { cancelled_out: u.out } : {}), cancelled_started_at: u.started_at, reason,
    commit: at.head.slice(0, 7), commit_full: at.head, ...stampToolProvenance(env) };
  fs.mkdirSync(path.dirname(at.log), { recursive: true, mode: 0o700 });
  fs.appendFileSync(at.log, JSON.stringify(row) + '\n', { mode: 0o600 });
  for (const s of readStarts(h, env)) if (u.tokens.includes(s.token)) fs.rmSync(s.file, { force: true });
  return { ok: true, line: `REVIEW_CANCELLED: ${u.id} skill=${u.skill} head=${u.head.slice(0, 12) || 'unknown'} reason=${JSON.stringify(reason)}` };
}
