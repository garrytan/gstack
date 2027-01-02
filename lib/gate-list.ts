/**
 * gate-list — one gate list instead of four-option sequences (plan B9).
 * A gate list is numbered items, each with a stable id, a recommended default
 * and lettered options; `auto` items take their recommendation when
 * unanswered (one whose recommendation changes the plan keeps the plan's
 * direction instead, unless the reply approves with the recommended changes,
 * `p1b`), `approval` items stay pending until answered. One reply
 * grammar: `rec` (every item takes its recommendation, plan changes
 * included), `<id><option>` tokens (`d3b uc1a`), or `rec except <tokens>`
 * (the same operation as listing the overrides). `all`, `approve all`,
 * `accept all`, `take all recommendations` and `do it` are silent aliases of `rec`;
 * `as-is` (alias `all as-is`) keeps every direction: each item takes its
 * option that does not change the plan (`changes_plan: false`). Bare yes/no
 * is ambiguous across multi-option items and is reported as unparsed, never
 * guessed. A reply binds to the gate revision it answers (`gate_rev`), and a
 * `rec` reply to the recommendations it saw (`rec_hash`, bumped by
 * `gstack-autoplan recommend`; it also names the run and its plan, so two
 * runs with the same decision shape never share one). Earlier answers at the same revision
 * (`prior`) are kept unless a token names the item again: only unresolved
 * items default.
 * Rendered by bin/gstack-gate; rows land in decisions.jsonl (lib/headless-artifacts.ts).
 */
import { createHash } from 'node:crypto';
import { ownerWordsLine, type OwnerLine } from './autoplan-owner-text';
import type { DecisionRow } from './headless-artifacts';

/** `changes_plan`: choosing this option is an accepted plan change (reopens its phase plus Eng, prints APPLY:). */
export interface GateOption { key: string; text: string; changes_plan?: boolean }
export interface GateItem {
  id: string; title: string; options: GateOption[]; recommended: string; kind: 'auto' | 'approval';
  phase?: string; cost?: string; why?: string;
  /** false: an agent decision; no option reopens a phase. */
  reopens?: boolean;
  /** Only the owner's own pick settles it: `rec`, "do it" and `as-is` leave it and the plan approval open, and the renders show no recommendation. */
  owner_picks?: boolean;
  /** Why `recommended` (e.g. `both voices; shared proposal`, `plan direction; voices disagree`). */
  recommended_basis?: string; changes?: string;
  /** Set when the relaying parent chose this recommendation (`gstack-autoplan recommend`); shown in the render. */
  recommended_by?: string;
  /** Stable carry-forward identity (phase, finding ids, phase close, snapshot, option text). */
  origin?: string;
  /** Advisory lines rendered under the item (PLAN_REALITY: a plan term with no number, arm list or rule body). */
  flags?: string[];
  /** Answered at an earlier revision on an unchanged proposal from a phase that did not rerun, or an owner-page item the owner answered whose basis is unchanged. */
  carried?: { from: string; chosen: string; gate_rev: number };
  /** A round-cap item (lib/autoplan-budget.ts): `b` grants the phase one more round and reopens it. */
  cap?: { phase: string; kind: 'deferred' | 'blocker' | 'delta'; ref?: string; /** A delta item for every phase revise `ref` passed at its cap; absent on a gate written with one delta item per phase. */ phases?: string[] };
  /** The buildGate branch that wrote it (lib/autoplan-gate.ts); `kind` alone mislabels disagreements and single-voice challenges. */
  item_class?: ItemClass;
  /** An open Critical or High finding (its ids, a paired twin included): `a` applies the reviewer's fix to the plan. */
  finding?: string[];
}
export type ItemClass = 'challenge2' | 'challenge1' | 'disagree' | 'agent' | 'cap_deferred' | 'cap_blocker' | 'cap_delta' | 'finding' | 'p1'
  | 'proposal' | 'confirm_direction' | 'day_one' | 'cut' | 'cuts' | 'owner_words' | 'owner_choice' | 'coverage';
export interface GateList { schema_version: 1; run: string; gate_rev: number; items: GateItem[]; title?: string;
  /** Adaptive Crossfire "What Actually Changed" summary rendered before final approval. */
  what_changed?: import('./autoplan-crossfire').WhatChangedSummary;
  /** Bumped by every `recommend`, so a `rec` relayed before it no longer matches `recHash`. */
  rec_rev?: number;
  /** 2: rendered with the run-bound `recHash`; absent on a gate written before it, whose renders printed `legacyRecHash`. */
  rec_hash_v?: 2;
  /** The plan's plain-language ask, read from the reviewed plan (lib/captain-brief.ts `buildEli5`); printed first. */
  eli5?: GateEli5;
  /** What the owner always sees before approving, in the plan's own words (lib/autoplan-direct.ts). */
  disclosures?: GateDisclosures;
  /** Who read the plan, what they raised and what became of it, or why nobody did (lib/autoplan-direct.ts reviewStatement). Absent on a run whose reviewers were asked for. */
  review?: string;
  /** The plan's `### Owner's words` (lib/autoplan-owner-text.ts): the quotes a challenge must name to keep the plan's direction; `verified` when a recorded owner reply holds it. */
  owner_words?: { status: 'ok' | 'malformed' | 'none'; quotes: Array<{ n: number; who: string; text: string; verified: boolean; ruling_verified?: boolean; line?: OwnerLine }>; reason?: string; fix?: string };
  /** A first version (a Day one section or `--first-version`): the owner brief adds the gstack-first-use line. */
  first_version?: boolean;
  /** The one-reviewer check of an unreviewed post-cap delta before a carry (lib/autoplan-carry.ts). */
  carry_check?: { attempt: string; model: string; verdict: 'passed' | 'failed' | 'unavailable'; max_severity: string; findings: number; at: string } }
/** The captain approvals shape (capy/skill/gstack/captain.md § 3), section text taken from the reviewed plan; '' when absent. */
export interface GateEli5 { summary: string; before_after: string; why: string; cause: string; decisions: string; plan_file_sha256: string }
export interface GateDisclosures { alternatives: string; trade_offs: string; cannot_undo: string; uncertain: string }
export const DISCLOSURE_FIELDS = [['alternatives', 'Alternatives'], ['trade_offs', 'Trade-offs'], ['cannot_undo', "What can't be undone"], ['uncertain', "What's still uncertain"]] as const;
export const ELI5_FIELDS = [['before_after', 'Before → after'], ['why', 'Why it matters'], ['cause', 'What caused this work'], ['decisions', 'Big decisions']] as const;

export const DISCLOSURE_TEMPLATE = [
  '### Alternatives', '<each other way you considered, and why this one>',
  '### Trade-offs', '<what this choice costs>',
  "### What can't be undone", `<"Nothing: <why>", or what stays done after a revert: data lost for good, private data exposed, access widened, money spent, a message sent, a release published>`,
  "### What's still uncertain", '<what you do not know yet, or "Nothing: <why>">',
].join('\n');

export interface GateChoice { id: string; chosen: string; kind: 'auto' | 'approval'; how: 'recommended' | 'override' | 'auto_default'; prior?: boolean }
export interface ParsedReply {
  valid: boolean; gate_rev: number; reply: string; choices: GateChoice[]; pending: string[]; unparsed: string[];
  /** `rec`: the reply took the recommendations (any alias, with or without `except`). */
  mode?: 'rec' | 'as-is' | 'tokens';
  error?: 'GATE_REV_STALE' | 'GATE_REPLY_UNPARSED' | 'GATE_EMPTY';
  /** True when the reply opened an `except`/`but` exception clause with no override tokens (truncated syntax, never free prose). */
  incomplete?: boolean;
}

export const PAGE_SIZE = 7;
/** Reply openers that take every recommendation: `rec` and its silent aliases. */
const REC_ALIASES: string[][] = [['rec'], ['all'], ['approve', 'all'], ['accept', 'all'], ['take', 'all', 'recommendations'], ['do', 'it']];
const ID_RE = /^[a-z]*[0-9]+$/;
const DANGLING_EXCEPT_RE = /^(except|but)[.\u2026\u2014-]*$/;

export function parseReplyDetail(parsed: Pick<ParsedReply, 'error' | 'incomplete' | 'unparsed'>): string {
  if (parsed.error === 'GATE_EMPTY') return 'empty reply';
  if (parsed.incomplete) return `incomplete exception list after ${parsed.unparsed.join(' ')}; expected at least one <id><option> override`;
  return `unparsed: ${parsed.unparsed.join(', ')}`;
}

export function validateGateList(list: unknown): string[] {
  const problems: string[] = [];
  const g = list as Partial<GateList>;
  if (!g || typeof g !== 'object') return ['gate list is not an object'];
  if (g.schema_version !== 1) problems.push('schema_version must be 1');
  if (typeof g.run !== 'string' || !g.run) problems.push('run is required');
  if (!Number.isInteger(g.gate_rev) || (g.gate_rev as number) < 1) problems.push('gate_rev must be an integer >= 1');
  if (g.eli5 !== undefined) {
    if (!g.eli5 || typeof g.eli5 !== 'object') problems.push('eli5 must be an object');
    else for (const k of ['summary', 'before_after', 'why', 'cause', 'decisions', 'plan_file_sha256'] as const) if (typeof g.eli5[k] !== 'string') problems.push(`eli5.${k} must be a string`);
  }
  if (g.disclosures !== undefined) for (const [k] of DISCLOSURE_FIELDS) if (typeof g.disclosures?.[k] !== 'string' || !g.disclosures[k].trim()) problems.push(`disclosures.${k} must be a non-empty string`);
  if (g.review !== undefined && (typeof g.review !== 'string' || !g.review.trim())) problems.push('review must be a non-empty string');
  if (!Array.isArray(g.items) || g.items.length === 0) return [...problems, 'items must be a non-empty array'];
  const seen = new Set<string>();
  g.items.forEach((item, i) => {
    const at = `items[${i}]`;
    if (typeof item.id !== 'string' || !ID_RE.test(item.id)) problems.push(`${at}.id must match [a-z]*[0-9]+ (lowercase label plus a number, e.g. d3, uc1, 12)`);
    else if (seen.has(item.id)) problems.push(`${at}.id ${item.id} is duplicated`); else seen.add(item.id);
    if (typeof item.title !== 'string' || !item.title) problems.push(`${at}.title is required`);
    if (item.kind !== 'auto' && item.kind !== 'approval') problems.push(`${at}.kind must be auto or approval`);
    if (!Array.isArray(item.options) || item.options.length < 2) problems.push(`${at}.options needs at least two options`);
    else {
      const keys = item.options.map(o => o?.key);
      if (keys.some(k => typeof k !== 'string' || !/^[a-z]$/.test(k))) problems.push(`${at}.options[*].key must be one lowercase letter`);
      if (new Set(keys).size !== keys.length) problems.push(`${at}.options keys repeat`);
      if (!keys.includes(item.recommended)) problems.push(`${at}.recommended must be one of its option keys`);
    }
  });
  return problems;
}

/**
 * The recommendations a `rec` reply takes, as a short hash the render prints and `answer --rec-hash` checks. It names
 * the run, the reviewed plan's sha256 and each item's title and option keys, so another run's gate never shares it.
 */
export function recHash(list: GateList): string {
  const recs = list.items.map(i => [i.id, i.recommended, i.recommended_basis ?? '', i.recommended_by ?? '']);
  const shape = list.items.map(i => [i.id, i.kind, i.title, i.options.map(o => [o.key, o.changes_plan ?? null])]);
  return createHash('sha256').update(JSON.stringify(['rec_hash/2', list.run, list.eli5?.plan_file_sha256 ?? '', list.gate_rev, list.rec_rev ?? 0, recs, shape])).digest('hex').slice(0, 12);
}

/** The hash a gate written before `rec_hash_v` printed (gate revision and recommendations only); `answer` accepts it for that gate alone. */
export function legacyRecHash(list: GateList): string {
  const recs = list.items.map(i => [i.id, i.recommended, i.recommended_basis ?? '', i.recommended_by ?? '']);
  return createHash('sha256').update(JSON.stringify([list.gate_rev, list.rec_rev ?? 0, recs])).digest('hex').slice(0, 12);
}

/** The `GATE_PENDING` hint: exact tokens per pending item, or `rec`. */
export function pendingHint(list: GateList, pending: string[]): string {
  const items = pending.map(id => list.items.find(i => i.id === id)).filter((i): i is GateItem => !!i);
  const tokens = (of: GateItem[]) => of.map(i => i.options.map(o => `${i.id}${o.key}`).join('|')).join(' ');
  const picks = items.filter(i => i.owner_picks);
  return picks.length ? `the owner picks: reply with rec except ${tokens(picks)}` : `reply with ${tokens(items) || 'p1a..p1e'} or rec`;
}

export function renderGate(list: GateList, page = 1, pageSize = PAGE_SIZE): string {
  const pages = Math.max(1, Math.ceil(list.items.length / pageSize));
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * pageSize;
  const lines: string[] = [];
  lines.push(`GATE: run=${list.run} gate_rev=${list.gate_rev} items=${list.items.length} page=${current}/${pages}${list.title ? ` — ${list.title}` : ''}`);
  lines.push('');
  if (list.eli5 && current === 1) lines.push(...renderEli5(list.eli5), '');
  if (list.review && current === 1) lines.push(`Review: ${list.review}`, '');
  if (list.disclosures && current === 1) for (const [key, title] of DISCLOSURE_FIELDS) lines.push(`${title}:`, list.disclosures[key].trim(), '');
  if (list.owner_words && current === 1) lines.push(...renderOwnerWords(list.owner_words), '');
  if (list.carry_check) lines.push(`Carry check ${list.carry_check.attempt}: ${list.carry_check.verdict} (${list.carry_check.model}; ${list.carry_check.findings} finding(s), highest ${list.carry_check.max_severity}).`, '');
  list.items.slice(start, start + pageSize).forEach((item, i) => {
    const n = start + i + 1;
    lines.push(`${n}. [${item.id}] ${item.title} (${item.kind}; ${item.owner_picks ? 'no recommendation: name your pick' : `recommended: ${item.recommended}`}${item.recommended_basis ? ` (${item.recommended_basis}${item.recommended_by ? `; set by ${item.recommended_by}` : ''})` : ''}${item.phase ? `; from ${item.phase}` : ''})`);
    if (item.why) lines.push(`   ${item.why}`);
    if (item.carried) lines.push(`   decided at gate_rev ${item.carried.gate_rev}: ${item.id}${item.carried.chosen} (carried forward; name it again to change it)`);
    for (const o of item.options) lines.push(`   ${item.id}${o.key}) ${o.text}${o.key === item.recommended && !item.owner_picks ? ' (recommended)' : ''}`);
    if (item.cost) lines.push(`   cost: ${item.cost}`);
    for (const flag of item.flags ?? []) lines.push(`   flagged: ${flag}`);
  });
  lines.push('');
  if (pages > 1) lines.push(`Ids are stable across pages; render page N with \`gstack-gate render <file> --page N\`, or every page with \`--all\`. Relay every page.`);
  lines.push('Reply with exactly one of: `rec` (default: take every recommendation, plan changes included) · `rec except <tokens>` · `<id><option>` tokens, e.g. `' + exampleTokens(list) + '` · `as-is` (the plan as written).');
  lines.push('Items marked auto take their recommendation if unanswered; approval items stay pending until answered. Bare yes/no is not accepted.');
  const rec = parseReply('rec', list);
  lines.push(`Reply binds to gate_rev=${list.gate_rev} rec_hash=${recHash(list)}. \`rec\` resolves to: ${JSON.stringify({ gate_rev: list.gate_rev, rec_hash: recHash(list), choices: Object.fromEntries(rec.choices.map(c => [c.id, c.chosen])) })}`);
  return lines.join('\n') + '\n';
}

/** The ELI5 block: the summary, then each approvals-shape section under its title. An empty summary says so (CAPTAIN_BRIEF_INCOMPLETE). */
export function renderEli5(e: GateEli5): string[] {
  const lines = e.summary.trim() ? ['ELI5', e.summary.trim()] : [];
  for (const [key, title] of ELI5_FIELDS) if (e[key].trim()) lines.push(...(lines.length ? [''] : []), `${title}:`, e[key].trim());
  return lines;
}

/** The OWNER_WORDS line, then each quote a challenge must name to keep the plan's direction, marked when no recorded owner reply holds it. */
export function renderOwnerWords(w: NonNullable<GateList['owner_words']>): string[] {
  return [ownerWordsLine(w, w.quotes.filter(q => !q.verified).length), "Owner's words (a reviewer's challenge to one of these keeps the plan's direction; anything else the plan says is a proposal):",
    ...w.quotes.map(q => `${q.n}. ${q.who}: "${q.text}"${q.verified ? '' : ' (unverified: no recorded owner reply holds it)'}`)];
}

function exampleTokens(list: GateList): string {
  return list.items.slice(0, 2).map(i => `${i.id}${i.options.find(o => o.key !== i.recommended)?.key ?? i.recommended}`).join(' ');
}

/** Tokenize a reply: lowercase, strip separators, merge `<id> <option>` pairs into one token. */
export function tokenize(reply: string, list: GateList): string[] {
  const raw = reply.toLowerCase().replace(/[,;:=)`"'\u2018\u2019\u201c\u201d]/g, ' ').split(/\s+/).filter(Boolean);
  const ids = new Set(list.items.map(i => i.id));
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!;
    const next = raw[i + 1];
    if (ids.has(t) && next && /^[a-z]$/.test(next)) { out.push(t + next); i++; continue; }
    out.push(t);
  }
  return out;
}

/**
 * Parse one reply against the list. Returns the resolved choices, the ids
 * still pending (approval items with no answer), and unparsed tokens. Any
 * unparsed token makes the whole reply invalid: nothing is guessed.
 */
export function parseReply(reply: string, list: GateList, gateRev?: number, prior: Record<string, string> = {}): ParsedReply {
  const base: ParsedReply = { valid: false, gate_rev: list.gate_rev, reply, choices: [], pending: [], unparsed: [] };
  if (gateRev !== undefined && gateRev !== list.gate_rev) return { ...base, error: 'GATE_REV_STALE' };
  const tokens = tokenize(reply, list);
  if (tokens.length === 0) return { ...base, error: 'GATE_EMPTY' };

  let rec = false;
  let asIs = false;
  let rest = tokens;
  const lead = REC_ALIASES.find(a => a.every((w, i) => tokens[i] === w));
  if (lead && tokens[lead.length] === 'as-is' && lead.length === 1 && lead[0] === 'all') { asIs = true; rest = tokens.slice(2); }
  else if (lead) { rec = true; rest = tokens.slice(lead.length); }
  else if (tokens[0] === 'as-is') { asIs = true; rest = tokens.slice(1); }
  if (rec || asIs) {
    if (rest[0] === 'except') {
      rest = rest.slice(1);
      if (rest.length === 0) return { ...base, unparsed: ['except'], error: 'GATE_REPLY_UNPARSED', incomplete: true };
    } else if (rest.length === 1 && DANGLING_EXCEPT_RE.test(rest[0]!)) {
      return { ...base, unparsed: rest, error: 'GATE_REPLY_UNPARSED', incomplete: true };
    } else if (rest.length > 0) return { ...base, unparsed: rest, error: 'GATE_REPLY_UNPARSED' };
  } else if ((tokens.length === 1 && DANGLING_EXCEPT_RE.test(tokens[0]!)) || (tokens.length === 2 && tokens[0] === 'defaults' && DANGLING_EXCEPT_RE.test(tokens[1]!))) {
    return { ...base, unparsed: tokens, error: 'GATE_REPLY_UNPARSED', incomplete: true };
  }
  const overrides = new Map<string, string>();
  const unparsed: string[] = [];
  for (const token of rest) {
    const m = /^([a-z]*[0-9]+)([a-z])$/.exec(token);
    const item = m ? list.items.find(i => i.id === m[1]) : undefined;
    const option = item?.options.find(o => o.key === m![2]);
    if (!item || !option) { unparsed.push(token); continue; }
    if (overrides.has(item.id) && overrides.get(item.id) !== option.key) { unparsed.push(`${token} (conflicts with ${item.id}${overrides.get(item.id)})`); continue; }
    overrides.set(item.id, option.key);
  }
  if (unparsed.length) return { ...base, unparsed, error: 'GATE_REPLY_UNPARSED' };

  const choices: GateChoice[] = [];
  const pending: string[] = [];
  const how = (item: GateItem, chosen: string) => (chosen === item.recommended ? 'recommended' : 'override') as GateChoice['how'];
  const withChanges = overrides.get('p1') === 'b';
  const stops = ['c', 'e'].includes(overrides.get('p1') ?? '');
  for (const item of list.items) {
    const chosen = overrides.get(item.id);
    const earlier = prior[item.id] ?? item.carried?.chosen;
    if (chosen !== undefined) choices.push({ id: item.id, chosen, kind: item.kind, how: how(item, chosen) });
    else if (earlier !== undefined && item.options.some(o => o.key === earlier)) choices.push({ id: item.id, chosen: earlier, kind: item.kind, how: how(item, earlier), prior: true });
    else if ((asIs || rec) && item.owner_picks && !stops) pending.push(item.id);
    else if (asIs) { const keep = keepDirection(item); choices.push({ id: item.id, chosen: keep, kind: item.kind, how: how(item, keep) }); }
    else if (rec) choices.push({ id: item.id, chosen: item.recommended, kind: item.kind, how: 'recommended' });
    else if (item.kind === 'auto') choices.push({ id: item.id, chosen: withChanges ? item.recommended : autoDefault(item), kind: item.kind, how: 'auto_default' });
    else pending.push(item.id);
  }
  const p1 = choices.findIndex(c => c.id === 'p1');
  if (p1 >= 0 && !stops && pending.some(id => list.items.find(i => i.id === id)?.owner_picks)) { choices.splice(p1, 1); pending.push('p1'); }
  return { ...base, valid: true, choices, pending, mode: rec ? 'rec' : asIs ? 'as-is' : 'tokens' };
}

/** The option that keeps the plan's direction: the first with `changes_plan: false`; plan approval `a`; else the recommendation. */
export function keepDirection(item: GateItem): string {
  return item.options.find(o => o.changes_plan === false)?.key ?? (item.id === 'p1' && item.options.some(o => o.key === 'a') ? 'a' : item.recommended);
}

/** The driver's own pick when nobody answers (a CEO-only run, and the shadow's free baseline): the direction kept; a cap approval stays undecided. */
export function ruleKept(item: GateItem): string | null {
  return ((item.cap || item.item_class === 'coverage') && item.kind === 'approval') || item.finding ? null : keepDirection(item);
}

/** How the owner's own words answered: their reply mode, and the item ids they named with an `<id><option>` token. */
export function replyShape(words: string, list: GateList, parsed: ParsedReply): { mode: 'rec' | 'rec_except' | 'tokens' | 'as_is' | 'unparsed'; named: Set<string> } {
  if (!parsed.valid) return { mode: 'unparsed', named: new Set() };
  const tokens = tokenize(words, list);
  const named = new Set(tokens.flatMap(t => { const m = /^([a-z]*[0-9]+)([a-z])$/.exec(t); return m && list.items.some(i => i.id === m[1]) ? [m[1]!] : []; }));
  const mode = parsed.mode === 'rec' ? (tokens.includes('except') ? 'rec_except' : 'rec') : parsed.mode === 'as-is' ? 'as_is' : 'tokens';
  return { mode, named };
}

/** What an unanswered `auto` item resolves to: its recommendation, unless that changes the plan (then the plan's direction). */
export function autoDefault(item: GateItem): string {
  return item.options.find(o => o.key === item.recommended)?.changes_plan ? keepDirection(item) : item.recommended;
}

/** The decisions.jsonl id for a gate item. Item ids restart at every gate revision, so revisions after the first carry `r<rev>-`. */
export function decisionId(run: string, gateRev: number, itemId: string): string {
  return gateRev > 1 ? `${run}-r${gateRev}-${itemId}` : `${run}-${itemId}`;
}

/** decisions.jsonl rows for a gate list (status pending; `applyReply` fills chosen/status). */
export function decisionRows(list: GateList, extra: Partial<DecisionRow> = {}): DecisionRow[] {
  return list.items.map(item => ({
    schema_version: 1, run: list.run, id: decisionId(list.run, list.gate_rev, item.id), label: item.id.toUpperCase(), title: item.title,
    options: item.options.map(o => o.key), recommended: item.recommended, kind: item.kind, status: 'pending',
    default_if_unanswered: item.kind === 'auto' ? autoDefault(item) : null, gate_rev: list.gate_rev,
    ...(item.phase ? { phase: item.phase } : {}), ...(item.cost ? { cost: item.cost } : {}),
    ...(item.recommended_basis ? { recommended_basis: item.recommended_basis } : {}), ...(item.changes ? { changes: item.changes } : {}),
    ...(item.origin ? { origin: item.origin } : {}), ...(item.reopens === false ? { source: 'agent' } : {}), ...extra,
  }));
}

/** `--by` values: the owner typing tokens, or an agent relaying or deciding them. */
export const ANSWERED_BY_RE = /^(human|agent:[A-Za-z0-9_.:-]+)$/;

/** The agent whose own words (`--words-by agent:<id>`) an answer was in; never the owner's words, so they approve no plan, carry no gate and settle no user challenge. */
export const agentWords = (r: { words_by?: string }): string | undefined => r.words_by || undefined;

/** Who answered and in whose words: a new answer replaces all of it, so an earlier answerer's fields never survive under a later one. */
const PROVENANCE = ['answered_by', 'owner_reply', 'owner_reply_parsed', 'answer_words', 'answer_words_parsed', 'words_by', 'carried_gate_from', 'carried_gate_rev', 'carry_reason', 'carried_answered_by'] as const;

export function applyReply(rows: DecisionRow[], parsed: ParsedReply, answeredAt: string, answeredBy?: string, extra: Partial<DecisionRow> = {}): DecisionRow[] {
  if (!parsed.valid) return rows;
  const byId = new Map(parsed.choices.map(c => [c.id, c]));
  return rows.map(row => {
    const choice = byId.get(row.label?.toLowerCase() ?? '') ?? byId.get(row.id.slice(row.run.length + 1).replace(/^r\d+-/, ''));
    if (!choice || choice.prior || row.gate_rev !== parsed.gate_rev) return row;
    const fresh = { ...row };
    for (const k of PROVENANCE) delete (fresh as Record<string, unknown>)[k];
    return {
      ...fresh, chosen: choice.chosen, answered_at: answeredAt, reply: parsed.reply, ...(answeredBy ? { answered_by: answeredBy } : {}), ...extra,
      status: choice.how === 'override' ? 'overridden' : 'approved',
    };
  });
}
