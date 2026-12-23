/**
 * autoplan-gate-items — the gate items that keep a product challenge on the
 * owner's page (GST-2947). Only the owner's own words are the plan's
 * direction (lib/autoplan-owner-text.ts): a reviewer's scope, ordering,
 * direction, cost or packaging change to anything else the plan says becomes
 * a lettered proposal recommending the reviewer's change, at any severity and
 * from one voice; a challenge that names a quoted owner line keeps today's
 * keep-direction rules in buildGate (lib/autoplan-gate.ts). A plan with no
 * Owner's words section keeps today's defaults and gets one item asking the
 * owner to confirm its direction. The day-one items ask about every assumed
 * day-one row, a missing day-one page on an app plan, and each cut that drops
 * a day-one row (the other cuts are one grouped item, or one item each on a
 * first version). A quote the plan leaves for later (its line says `choice`),
 * a cut that drops a quote, and a reviewer's `narrows_quote` finding each become
 * one choice to build what the owner asked for, recommended unless the plan
 * gives a reason to leave it out (GST-3608), and so does each `Asked for:` cut on any plan (R140). On a later revision, an ordering or
 * packaging proposal after the owner's approval is a `d` item, and an owner-page
 * item the owner already answered carries while its basis is unchanged (GST-4217).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { branchKey, captainApprovalsDir } from './approval-record';
import { isAuthoritativeForChannel, validateApprovalSchemaVersion } from './lab-provenance';
import { readVersionedSlugCache, sanitizeSlug } from './bin-context';
import { cutDrops, cutQuote, droppedAsk, isFirstVersion, parseCuts, parseDayOne, parseOwnerWords, quoteGaps, quoteWhen, wordKey, type CheckedQuote, type DayOneTable, type DroppedAsk, type OwnerQuote, type OwnerWordsSection } from './autoplan-owner-text';
import { SETTLEABLE_CHANGES } from './autoplan-reconcile';
import { readDecisions, readJournal, type RunState } from './autoplan-state';
import { agentWords } from './gate-list';
import { resolveStateRoot } from './state-root';
import type { GateItem } from './gate-list';
import type { DecisionRow, FindingRow } from './headless-artifacts';

export type ChallengeRow = FindingRow & { user_challenge?: boolean; changes?: string; settled_by?: string; owner_quote?: number; narrows_quote?: number; resolves?: string };
/** `basis`: what the owner decides on an owner-page item; an owner answer to the same key and basis at an earlier revision carries (ownerSettled). */
export type NewItem = Omit<GateItem, 'id'> & { idKind: 'd' | 'uc'; key: string; basis?: string };
export interface GateOwnerWords { status: OwnerWordsSection['status']; quotes: Array<CheckedQuote & { verified: boolean }>; reason?: string; fix?: string }
/** `verified`: quotes whose words are in a recorded owner reply; `ruled`: ruled-out lines whose ruling is (GST-3646). */
export interface OwnerContext { words: OwnerWordsSection; verified: Set<number>; ruled: Set<number>; dayOne: DayOneTable; cuts: string[]; app: boolean; lean: boolean; firstVersion: boolean }

/**
 * The owner's words in this repository's approvals record for the branch checked out at `cwd` (lib/approval-record.ts
 * layout: <state root>/projects/<slug>/approvals/<branch key>.jsonl and <mirror>/<slug>/<branch key>.jsonl). Read-only:
 * the slug comes from GSTACK_PROJECT_SLUG or the repository's slug cache entry gstack-slug already wrote (repository
 * scope, which ignores project markers, as the writer resolves it), never a fresh resolution (that
 * writes the cache, and building a gate must not write outside the run). No known slug reads no record, so a quote stays
 * unverified rather than matching another repository's branch of the same name.
 */
/** One recorded owner reply: its words, and when available its time and record id, which a ruled-out line cites. */
export interface OwnerReply { text: string; at?: string; id?: string }

export function ledgerWords(cwd: string, env: NodeJS.ProcessEnv = process.env): OwnerReply[] {
  const head = spawnSync('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd, encoding: 'utf8', timeout: 10_000 });
  const branch = head.status === 0 ? head.stdout.trim() : '';
  if (!branch) return [];
  const stateRoot = resolveStateRoot(env);
  const pinned = sanitizeSlug((env.GSTACK_PROJECT_SLUG ?? '').trim());
  const slug = pinned && pinned !== '.' && pinned !== '..' ? pinned : readVersionedSlugCache(stateRoot, cwd, { scope: 'repository' });
  if (!slug) return [];
  const name = `${branchKey(branch)}.jsonl`;
  const files = [path.join(stateRoot, 'projects', slug, 'approvals', name),
    ...[env.GSTACK_APPROVALS_DIR, captainApprovalsDir(env)].flatMap(root => (root ? [path.join(root, slug, name)] : []))];
  const words: OwnerReply[] = [];
  for (const file of files) {
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      try { const row = JSON.parse(line); if (row && typeof row === 'object' && !Array.isArray(row) && validateApprovalSchemaVersion(row).ok && isAuthoritativeForChannel(row, env) && typeof row.words === 'string' && !row.words_by) words.push({ text: row.words, at: row.recorded_at, id: row.id }); } catch { /* a torn line */ }
    }
  }
  return words;
}

/** Every owner reply this run recorded, plus the owner's words in the approvals records for the plan's branch. */
export function recordedOwnerWords(state: RunState, env: NodeJS.ProcessEnv = process.env): OwnerReply[] {
  const out: OwnerReply[] = [];
  for (const r of readJournal(state.out)) if (typeof r.owner_reply === 'string') out.push({ text: r.owner_reply, at: r.ts });
  for (const d of readDecisions(state.out)) if (typeof d.owner_reply === 'string') out.push({ text: d.owner_reply, at: d.answered_at, id: d.id });
  return [...out, ...ledgerWords(path.dirname(state.plan_input ?? state.plan_source), env)];
}

/** A decision answered in the owner's words (relayed verbatim as owner_reply, or typed with `--by human`), never an agent's own; an item carried forward counts as the answer it came from. */
export function ownerAnswered(rows: DecisionRow[]): (r: DecisionRow | undefined) => boolean {
  const byId = new Map(rows.map(r => [r.id, r]));
  const own = (r: DecisionRow | undefined) => !!r && r.chosen != null && r.status !== 'pending' && !agentWords(r) && (typeof r.owner_reply === 'string' || r.answered_by === 'human');
  return r => own(r) || (!!r?.carried_from && r.chosen != null && own(byId.get(r.carried_from)));
}

/**
 * The latest earlier plan answer approved the plan (p1 a or b) in the owner's words, with nothing left pending at that
 * revision: the plan's direction is theirs. A later rerun (p1 d) or an unfinished gate grants nothing.
 */
export function ownerApprovedEarlier(rows: DecisionRow[], gateRev: number): boolean {
  const p1 = rows.filter(r => r.gate_rev < gateRev && (r.label ?? '').toLowerCase() === 'p1' && r.chosen != null && r.status !== 'pending').sort((a, b) => b.gate_rev - a.gate_rev)[0];
  return !!p1 && (p1.chosen === 'a' || p1.chosen === 'b') && ownerAnswered(rows)(p1) && !rows.some(r => r.gate_rev === p1.gate_rev && r.status === 'pending');
}

/** The answer kept the plan as it is: its option on this item changes nothing. */
export const keepsPlan = (item: Pick<GateItem, 'options'>, row: DecisionRow): boolean => item.options.find(o => o.key === row.chosen)?.changes_plan === false;

/** The owner-page key an origin names (`owner|<key>[+finding ids]|...`), and with its basis (`|basis=<hash>`) when it has one. */
function ownerKey(origin: string | undefined): string | undefined {
  const parts = origin?.split('|') ?? [];
  return parts[0] === 'owner' ? (parts[1] ?? '').split('+')[0] : undefined;
}
function settledIdentity(origin: string | undefined): string | undefined {
  const basis = origin?.split('|').find(p => p.startsWith('basis='));
  return ownerKey(origin) !== undefined && basis ? `${ownerKey(origin)}|${basis}` : undefined;
}

/**
 * The owner's latest earlier answer to an owner-page item's key, when it was given on the same basis (a quote with the
 * same words, line and cuts; the same cut, day-one row or missing section) and kept the plan as it is: nothing they
 * decided has changed, so a reviewer flagging it again asks nothing new. A later answer on another basis wins over an
 * older one on this basis, and an answer that asked for a plan change (build the quote, put the cut back) coming back
 * with the same basis means the change did not land, so the owner is asked again. An agent's own words never count.
 */
export function ownerSettled(rows: DecisionRow[], gateRev: number, item: Pick<GateItem, 'origin' | 'options'>): DecisionRow | undefined {
  const id = settledIdentity(item.origin);
  if (!id) return undefined;
  const owner = ownerAnswered(rows);
  const prev = rows.filter(r => r.gate_rev < gateRev && ownerKey(r.origin) === ownerKey(item.origin) && owner(r)).sort((a, b) => b.gate_rev - a.gate_rev)[0];
  return prev && settledIdentity(prev.origin) === id && keepsPlan(item, prev) ? prev : undefined;
}

/** The replies a ruled-out line's citation names: a record id, or a time (`YYYY-MM-DD` or `YYYY-MM-DD HH:MMZ`) its timestamp starts with. One reply is stored on every row it answered, so copies of the same words count once. */
export function citedReplies(cite: string, replies: OwnerReply[]): OwnerReply[] {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})Z?)?$/.exec(cite.trim());
  const stamp = m ? `${m[1]}${m[2] ? `T${m[2]}` : ''}` : undefined;
  const cited = replies.filter(r => r.id === cite.trim() || (!!stamp && !!r.at && r.at.startsWith(stamp)));
  return [...new Map(cited.map(r => [r.text.trim(), r])).values()];
}

export function ownerContext(state: RunState, recorded: Array<string | OwnerReply> = recordedOwnerWords(state)): OwnerContext {
  let text = '';
  try { text = fs.readFileSync(state.active_plan, 'utf8'); } catch { /* no plan text: nothing is quoted */ }
  const words = parseOwnerWords(text);
  const replies = recorded.map(r => (typeof r === 'string' ? { text: r } : r));
  const keys = replies.map(r => wordKey(r.text));
  const verified = new Set(words.quotes.filter(q => keys.some(k => k.includes(wordKey(q.text)))).map(q => q.n));
  const ruledBy = (q: OwnerQuote) => {
    if (q.line?.kind !== 'ruled_out') return false;
    const key = wordKey(q.line.ruling);
    const cited = citedReplies(q.line.date, replies);
    return key.trim().split(/\s+/).length >= 3 && !wordKey(q.text).includes(key) && cited.length === 1 && wordKey(cited[0]!.text).includes(key);
  };
  const ruled = new Set(words.quotes.filter(ruledBy).map(q => q.n));
  return { words, verified, ruled, dayOne: parseDayOne(text), cuts: parseCuts(text), app: !!state.scope?.ui, lean: Boolean(state.lean && state.crossfire?.size_risk !== 'high_risk_irreversible'),
    firstVersion: isFirstVersion(text, !!state.scope?.first_version) };
}

export function gateOwnerWords(ctx: OwnerContext): GateOwnerWords {
  return { status: ctx.words.status, quotes: ctx.words.quotes.map(q => ({ ...q, verified: ctx.verified.has(q.n), ...(q.line?.kind === 'ruled_out' ? { ruling_verified: ctx.ruled.has(q.n) } : {}) })),
    ...(ctx.words.reason ? { reason: ctx.words.reason, fix: ctx.words.fix } : {}) };
}

/** The quote a reviewer says the plan narrows (a cut or a "does it" line that does less than the owner asked), when the plan quotes it. */
export const narrowedQuoteOf = (ctx: OwnerContext, f: ChallengeRow | undefined): OwnerQuote | undefined =>
  f?.narrows_quote ? ctx.words.quotes.find(q => q.n === f.narrows_quote) : undefined;

/** The owner line a challenge names, when the plan quotes one there. */
export const ownerQuoteOf = (ctx: OwnerContext, f: ChallengeRow | undefined): OwnerQuote | undefined =>
  f?.owner_quote ? ctx.words.quotes.find(q => q.n === f.owner_quote) : undefined;

/** Today's keep-direction rules apply: the plan quotes no owner, or the challenge goes against a quoted owner line. */
export const directionIsOwners = (ctx: OwnerContext, rows: Array<ChallengeRow | undefined>): boolean =>
  ctx.words.status === 'none' || rows.some(r => !!ownerQuoteOf(ctx, r));

/** What choosing the reviewer's change costs, as revise actually discharges it (lib/autoplan-revise.ts). */
export function proposalCost(ctx: OwnerContext, phase: string, changes: string): string {
  if (ctx.lean) return 'a applies without re-review (lean run: one gate revision)';
  if (SETTLEABLE_CHANGES.includes(changes)) return 'a is settled with revise --settle: no plan edit, no re-review';
  return `a reopens ${phase}${phase === 'eng' ? '' : ' and eng'} once the plan is revised`;
}

/** A proposal behind a Critical or High row keeps the finding path's b: the draft stands and the finding becomes a blocking build task. */
export const blockingProposal = (rows: ChallengeRow[]): boolean => rows.some(r => r.severity === 'Critical' || r.severity === 'High');

/** The heaviest `changes` any row names: scope, cost or direction before packaging or ordering, so a pair never settles a scope change. */
export function heaviestChanges(rows: Array<{ changes?: string } | undefined>): string | undefined {
  const named = rows.flatMap(r => (r?.changes ? [r.changes] : []));
  return ['scope', 'cost', 'direction'].find(c => named.includes(c)) ?? named[0];
}

/**
 * One proposal from one or both voices (a paired twin) against agent-written plan text: a takes the change, b keeps the draft.
 * Its `changes` is the heaviest any row names (scope, cost, direction, then packaging or ordering), so a pair never settles a scope change.
 * After the owner approved an earlier revision (`approved`), a packaging or ordering proposal only rearranges the plan they
 * approved, so it is a `d` item the relaying agent may settle; scope, cost and direction stay the owner's `uc` items.
 */
export function proposalItem(ctx: OwnerContext, phase: string, rows: ChallengeRow[], o: { carried?: boolean; approved?: boolean; verifiedDefense?: { seat: string; title: string; ref: string } } = {}): NewItem {
  const changes = heaviestChanges(rows) ?? 'direction';
  const settleable = !!o.approved && rows.every(r => !!r.changes && SETTLEABLE_CHANGES.includes(r.changes));
  const def = o.verifiedDefense;
  const keepBase = blockingProposal(rows) ? "keep the plan's draft; carry it into the build as a blocking task (no plan change)" : "keep the plan's draft";
  const keep = def ? `${keepBase} (verified by ${def.seat}: ${def.title})` : keepBase;
  const fixes = [...new Set(rows.map(r => r.resolution).filter((r): r is string => !!r))];
  const voices = rows.map(r => r.voice).join(' + ');
  const ids = rows.map(r => r.id).join(' + ');
  return { idKind: settleable ? 'd' : 'uc', key: rows.map(r => r.id).join('+'), title: `${rows[0]!.title} [${ids}]`, kind: settleable ? 'auto' : 'approval', recommended: def ? 'b' : 'a', phase, item_class: 'proposal', changes,
    recommended_basis: def ? `verified evidence defends plan (${def.ref})`
      : settleable ? `the reviewer's change: it only changes the ${changes} of a plan the owner approved at an earlier revision, so the agent may settle it`
      : "the reviewer's change: only the owner's words are direction, and this changes text the planning agent wrote",
    why: `${voices} recommend${rows.length > 1 ? '' : 's'} changing the plan's ${changes} (${rows[0]!.severity}); no quoted owner line says otherwise${o.carried ? '; raised in an earlier round and still open' : ''}${def ? `; verified defense (${def.seat}): ${def.title}` : ''}`,
    cost: proposalCost(ctx, phase, changes),
    options: [{ key: 'a', text: `take the change: ${fixes.length ? fixes.join('; ') : rows[0]!.title}`, changes_plan: true }, { key: 'b', text: keep, changes_plan: false }] };
}

/**
 * No Owner's words section: a one-voice challenge keeps the plan's direction by default, so the owner is asked to confirm
 * the direction is theirs (auto: today's default stands unanswered). A two-voice challenge already recommends the change
 * on a shared proposal (challengeDefault), so it adds no confirm item.
 */
export function confirmDirectionItem(challenges: string[]): NewItem {
  return { idKind: 'd', key: 'confirm-direction', kind: 'auto', recommended: 'a', item_class: 'confirm_direction',
    title: `Confirm the plan's direction is yours: the plan quotes no owner words, so ${challenges.join(', ')} default to the plan as written`,
    recommended_basis: "today's default for a plan with no Owner's words section",
    why: "only the owner's words are direction; without an Owner's words section the gate cannot tell your direction from the planning agent's draft",
    options: [{ key: 'a', text: 'yes, the plan as written is what I asked for', changes_plan: false },
      { key: 'b', text: "no, it is a draft: quote what I said in an Owner's words section and revise, so the challenges are judged against it", changes_plan: true }] };
}

/**
 * The owner-page questions: on a first version, missing quotes or lines; each assumed day-one row; a missing page on an
 * app plan; one build-it choice per quote the plan leaves out (its `choice` line, a cut that drops it, or a reviewer's
 * narrows_quote finding); and the cuts, one item each on a first version, else those matching a day-one row alone.
 */
export function dayOneItems(ctx: OwnerContext, narrowed: ChallengeRow[] = []): NewItem[] {
  const items: NewItem[] = [];
  const reopen = ctx.lean ? 'applies without re-review (lean run)' : 'reopens ceo and eng once the plan is revised';
  if (ctx.firstVersion && ctx.words.status === 'none') {
    items.push({ idKind: 'uc', key: 'owner-words', basis: 'owner-words', kind: 'approval', recommended: 'a', item_class: 'owner_words', changes: 'scope', cost: `a ${reopen}`,
      title: 'This is a first version, but the plan quotes none of your messages that ask for it',
      why: 'a first version is checked against your own words for the job, not against the plan: each quoted message, with its time, gets a line saying what this version does with it',
      options: [{ key: 'a', text: "add it: an ### Owner's words section quoting each message that states the job, with its time and a line each (does it, choice or ruled out), then revise", changes_plan: true },
        { key: 'b', text: 'approve without it', changes_plan: false }] });
  }
  const gaps = ctx.firstVersion ? ctx.words.quotes.filter(q => quoteGaps(q).length) : [];
  if (gaps.length) {
    items.push({ idKind: 'uc', key: `owner-lines:${gaps.map(q => q.n).join(',')}`, basis: JSON.stringify(gaps.map(q => [q.who, q.text, quoteGaps(q)])), kind: 'approval', recommended: 'a', item_class: 'owner_words', changes: 'scope', cost: `a ${reopen}`,
      title: `${gaps.length} of your quoted messages ${gaps.length === 1 ? 'has' : 'have'} no time or no line saying what this version does with ${gaps.length === 1 ? 'it' : 'them'}: ${gaps.map(q => `“${q.text}” (missing ${quoteGaps(q).join(' and ')})`).join('; ')}`,
      why: 'on a first version every quote says when it was said and whether this version does it, leaves it as a lettered choice, or follows your own ruling against it',
      options: [{ key: 'a', text: 'add the time and the line to each, then revise', changes_plan: true }, { key: 'b', text: 'approve without them', changes_plan: false }] });
  }
  if (ctx.app && ctx.dayOne.status !== 'ok') {
    items.push({ idKind: 'uc', key: 'day-one-page', basis: ctx.dayOne.reason ?? ctx.dayOne.status, kind: 'approval', recommended: 'a', item_class: 'day_one', changes: 'scope', cost: `a ${reopen}`,
      title: `The plan has no day-one page${ctx.dayOne.reason ? ` (${ctx.dayOne.reason})` : ''}: the first things you will do with it, how often, and which build puts each on your device`,
      why: 'an app plan names what its owner does on day one so the most-used thing is built first and every feature has a way in',
      options: [{ key: 'a', text: 'add it: a ### Day one table (action, frequency, source, feature, route, first build, check), then revise', changes_plan: true }, { key: 'b', text: 'approve without it', changes_plan: false }] });
  }
  for (const row of ctx.dayOne.rows.filter(r => r.assumed)) {
    items.push({ idKind: 'uc', key: `day-one:${wordKey(row.action).trim()}`, basis: JSON.stringify([row.action, row.frequency, row.feature, row.first_build]), kind: 'approval', recommended: 'a', item_class: 'day_one', cost: `b ${reopen}`,
      title: `Day one: the plan assumes you will do "${row.action.replace(/[.]$/, '')}" (${row.frequency || 'how often unstated'}); is that right?`,
      why: `no owner words or owner evidence back this row; feature: ${row.feature || 'none named'}; first build: ${row.first_build || 'none named'}`,
      options: [{ key: 'a', text: 'yes, I do that: keep the row', changes_plan: false }, { key: 'b', text: 'no, or not like that: say what you do instead, then revise', changes_plan: true }] });
  }
  const left = new Map<number, string[]>();
  const note = (q: OwnerQuote, why: string) => left.set(q.n, [...(left.get(q.n) ?? []), why]);
  for (const q of ctx.words.quotes) if (q.line?.kind === 'choice') note(q, "the plan's line for it says this version doesn't do it yet");
  for (const q of ctx.words.quotes) if (q.line?.kind === 'ruled_out' && !ctx.ruled.has(q.n)) note(q, `the plan says you ruled it out on ${q.line.date}: “${q.line.ruling}”, but no recorded reply of yours says that`);
  const open = ctx.words.quotes.filter(q => !(q.line?.kind === 'ruled_out' && ctx.ruled.has(q.n)));
  const quoteCuts = ctx.cuts.filter(c => cutQuote(c, open));
  for (const cut of quoteCuts) note(cutQuote(cut, open)!, `the plan cuts it: "${cut}"`);
  for (const f of narrowed) { const q = open.find(x => x.n === f.narrows_quote); if (q) note(q, `a reviewer (${f.voice}) says the plan narrows it: ${f.title}`); }
  const VAGUE_CLAUSE_RE = /^(?:(?:just\s+)?(?:for\s+now|until\s+(?:later|confirmed|approved|settled|reviewed|sign-?off))|(?:policy|governance|compliance|legal)(?:\s+review)?\s+(?:is\s+)?(?:not(?:\s+yet)?\s+(?:confirmed|approved|finalized|settled)|pending|awaiting|unclear|unconfirmed|tbd|on\s+hold|hold)|(?:unconfirmed|unclear|tbd|pending|awaiting|waiting\s+on|until)\s+(?:policy|governance|compliance|legal)(?:\s+(?:hold|review|approval|sign-?off|signs?\s+off))?|(?:policy|governance|compliance|legal)(?:\s+(?:hold|tbd))?|out\s+of\s+(?:an?\s+)?abundance\s+of\s+caution|(?:just\s+)?to\s+be\s+(?:extra\s+)?safe)$/i;
  const isVagueHold = (reason: string): boolean => {
    const trimmed = reason.trim();
    if (!trimmed || trimmed.length > 240) return false;
    const clauses = trimmed.split(/[.;,!?:]+/).map(c => c.trim().replace(/^(?:for\s+now\s+|just\s+)/i, '').replace(/\s+(?:for\s+now|yet)$/i, '').trim()).filter(Boolean);
    return clauses.length > 0 && clauses.every(c => VAGUE_CLAUSE_RE.test(c));
  };
  const concreteLeave = (reason: string | undefined): string | undefined => (reason && !isVagueHold(reason) ? reason : undefined);
  for (const q of ctx.words.quotes.filter(x => left.has(x.n))) {
    const choice = q.line?.kind === 'choice' ? q.line : undefined;
    const ruling = q.line?.kind === 'ruled_out' ? q.line : undefined;
    const blocking = narrowed.find(f => f.narrows_quote === q.n && (f.severity === 'Critical' || f.severity === 'High'));
    const rawLeave = blocking ? undefined : choice?.leave_out;
    const leave = concreteLeave(rawLeave);
    const size = choice?.size ? `about ${choice.size}` : 'size not stated';
    items.push({ idKind: 'uc', key: `quote:${q.n}`, basis: JSON.stringify([q.who, q.text, quoteWhen(q), q.line ?? null, ctx.ruled.has(q.n), [...ctx.cuts].sort()]), kind: 'approval', recommended: leave || ruling ? 'b' : 'a', item_class: 'owner_choice', changes: 'scope',
      recommended_basis: ruling ? `your ruling as the plan quotes it; it isn't in your recorded replies, so this asks you${blocking ? ` beside the ${blocking.severity} finding` : ''}` : blocking ? `your own words asked for it, and a ${blocking.severity} finding says the plan falls short of them` : leave ? `the plan's reason to leave it out: ${leave}` : rawLeave ? `your own words asked for it; the plan's reason to leave it out: ${rawLeave} (names no concrete harm)` : 'your own words asked for it, and only your words are direction',
      cost: `a adds ${size} to this version and ${reopen}`,
      title: `Your words${quoteWhen(q) ? ` (${quoteWhen(q)})` : ''}: “${q.text}”, which this version doesn't fully do`,
      why: left.get(q.n)!.join('; '),
      options: [{ key: 'a', text: `build it in this version (${size})`, changes_plan: true }, { key: 'b', text: ruling ? `leave it out, as your ruling says: “${ruling.ruling}”` : `leave it out for now${rawLeave ? `: ${rawLeave}` : ''}`, changes_plan: false }] });
  }
  const asked = ctx.cuts.filter(c => !quoteCuts.includes(c)).map(droppedAsk).filter((a): a is DroppedAsk => !!a);
  for (const a of asked) {
    const size = a.size ? `about ${a.size}` : 'size not stated';
    const leave = concreteLeave(a.leave_out);
    items.push({ idKind: 'uc', key: `asked:${wordKey(a.what).trim()}`, basis: JSON.stringify([a.what, a.size ?? null, a.leave_out ?? null]), kind: 'approval', recommended: leave ? 'b' : 'a', item_class: 'owner_choice', changes: 'scope',
      recommended_basis: leave ? `the plan's reason to leave it out: ${leave}` : a.leave_out ? `you asked for it; the plan's reason to leave it out: ${a.leave_out} (names no concrete harm)` : 'you asked for it, and the plan gives no reason to leave it out',
      cost: `a adds ${size} to this version and ${reopen}`,
      title: `You asked for ${a.what}, which this plan leaves out`,
      why: 'the plan lists it under "What it won\'t do yet" as something you asked for, and only you decide to drop it',
      options: [{ key: 'a', text: `build it in this version (${size})`, changes_plan: true }, { key: 'b', text: `leave it out for now${a.leave_out ? `: ${a.leave_out}` : ''}`, changes_plan: false }] });
  }
  const rest = ctx.cuts.filter(c => !quoteCuts.includes(c) && !droppedAsk(c));
  const rowTargets = ctx.dayOne.rows.flatMap(r => [r.action, r.feature]).filter(Boolean);
  const named = ctx.firstVersion ? rest : rest.filter(c => rowTargets.some(t => cutDrops(c, t)));
  for (const cut of named) {
    const drops = rowTargets.some(t => cutDrops(cut, t));
    items.push({ idKind: 'uc', key: `cut:${wordKey(cut).trim()}`, basis: JSON.stringify([cut, drops]), kind: 'approval', recommended: 'a', item_class: 'cut', changes: 'scope', cost: `b ${reopen}`,
      title: `Cut: ${cut}`, why: drops ? 'this cut drops something on the day-one page' : 'on a first version every cut is your decision, one letter each',
      options: [{ key: 'a', text: 'keep the cut: not in the first build', changes_plan: false }, { key: 'b', text: 'put it back in the first build', changes_plan: true }] });
  }
  const grouped = rest.filter(c => !named.includes(c));
  if (grouped.length) {
    items.push({ idKind: 'd', key: 'cuts', kind: 'auto', recommended: 'a', item_class: 'cuts', changes: 'scope', cost: `b ${reopen}`,
      title: `${grouped.length} other cut${grouped.length === 1 ? '' : 's'}: ${grouped.join('; ')}`, why: 'none of these drops a day-one row or a quoted owner line',
      options: [{ key: 'a', text: 'keep these cuts', changes_plan: false }, { key: 'b', text: 'put some back: name them, then revise', changes_plan: true }] });
  }
  return items;
}
