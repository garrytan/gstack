/**
 * owner-brief-choice — the choice id of an autoplan gate and the reply resolution that uses it. The id is
 * `<run slug>-<4 hex of run, gate_rev and rec_hash>` (lib/choice-page.ts), so a new revision or a changed
 * recommendation gets a new id and a reply pasted from an older page is refused. `gstack-owner-brief render
 * --choice-id <id>` replaces it for this gate revision and recommendation set by writing choice-id.json in the
 * run directory. A reply carrying the id is bound to the recommendations its page showed, as `--rec-hash` is.
 * `letteredItems` is the one order of the lettered ask (items, then the plan approval; each
 * item's recommendation first), shared by the Captain brief, its HTML page and `resolveGateReply`, which turns
 * `<id>: A2 C1` into `rec except <tokens>` and passes `rec`, `do it`, gate tokens and unprefixed replies through unchanged.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { choiceLabel, extractChoiceReply, makeChoiceId, validChoiceId } from './choice-page';
import { parseReply, recHash, type GateItem, type GateList, type GateOption } from './gate-list';

export const CHOICE_FILE = 'choice-id.json';

/** The letter-to-token map the page and brief show (`A1=d1a,d1b B1=…`); an answer given at the gate reorders it. */
export function letterMap(list: GateList, prior: Record<string, string> = {}): string {
  return letteredItems(list, prior).map(l => `${l.letter}=${l.options.map(o => l.item.id + o.key).join(',')}`).join(' ');
}

/**
 * The id a gate gets with no override. Run ids end `-<6 letters>-<14 digits>` (lib/autoplan-run.ts); the slug drops
 * that tail. The hash covers the letter map too, so a page shown before an answer at this gate reordered the options
 * gets a different id and its reply is refused rather than read against the new order.
 */
export function gateChoiceId(list: GateList, prior: Record<string, string> = {}): string {
  return makeChoiceId(list.run.replace(/-[a-z]{6}-\d{14}$/, ''), `${list.run}\n${list.gate_rev}\n${recHash(list)}\n${letterMap(list, prior)}`);
}

/** The override written for this gate revision, recommendation set and letter map, else the computed id. */
export function expectedChoiceId(outDir: string, list: GateList, prior: Record<string, string> = {}): string {
  try {
    const bound = JSON.parse(fs.readFileSync(path.join(outDir, CHOICE_FILE), 'utf8'));
    if (bound.gate_rev === list.gate_rev && bound.rec_hash === recHash(list) && bound.letters === letterMap(list, prior) && typeof bound.choice_id === 'string' && validChoiceId(bound.choice_id)) return bound.choice_id;
  } catch { /* no override */ }
  return gateChoiceId(list, prior);
}

export function bindChoiceId(outDir: string, list: GateList, id: string, prior: Record<string, string> = {}): void {
  if (!validChoiceId(id)) throw new Error(`--choice-id ${JSON.stringify(id)} must look like ui-craft-7f2a: lower-case words joined by dashes, ending in 4 hex characters`);
  const binding = { choice_id: id, gate_rev: list.gate_rev, rec_hash: recHash(list), letters: letterMap(list, prior) };
  let issued: Array<typeof binding> = [];
  try { const old = JSON.parse(fs.readFileSync(path.join(outDir, CHOICE_FILE), 'utf8')); issued = old.issued ?? [{ choice_id: old.choice_id, gate_rev: old.gate_rev, rec_hash: old.rec_hash, letters: old.letters }]; } catch { /* first binding */ }
  const same = (b: typeof binding) => b.gate_rev === binding.gate_rev && b.rec_hash === binding.rec_hash && b.letters === binding.letters;
  if (issued.some(b => b.choice_id === id && !same(b))) throw new Error(`--choice-id ${id} was already sent for another version of this gate, so a reply to that page would pass against these choices; give this page a new id, or leave --choice-id off for the computed one`);
  fs.writeFileSync(path.join(outDir, CHOICE_FILE), JSON.stringify({ ...binding, issued: [...issued.filter(b => !(b.choice_id === id && same(b))), binding] }) + '\n');
}

export interface LetteredItem { letter: string; item: GateItem; options: GateOption[] }

/** The lettered ask's order: every item but p1, then p1; options with the effective recommendation (an earlier answer at this gate counts) first. */
export function letteredItems(list: GateList, prior: Record<string, string> = {}): LetteredItem[] {
  const rec = parseReply('rec', list, undefined, prior).choices;
  const recKey = (i: GateItem) => rec.find(c => c.id === i.id)?.chosen ?? i.recommended;
  const asked = [...list.items.filter(i => i.id !== 'p1'), ...list.items.filter(i => i.id === 'p1')];
  return asked.map((item, n) => ({ letter: choiceLabel(n), item, options: [...item.options.filter(o => o.key === recKey(item)), ...item.options.filter(o => o.key !== recKey(item))] }));
}

const REC_LEAD = /^\s*(rec|all|approve all|accept all|take all recommendations|do it)\b\s*(except\b)?\s*/i;

/**
 * A pasted reply in gate tokens. Lines prefixed with another ask's id are refused. In a reply carrying this gate's id,
 * letters (A2) become their `<id><option>` tokens, and naming letters (after an optional `do it` or `rec`) becomes
 * `rec except …`, because in the lettered ask an unnamed choice takes its recommendation; `d1 b` stays a gate token
 * pair. A reply with no id is returned as written, so a bare `A2`, which could be meant for any open ask, still fails.
 */
export function resolveGateReply(text: string, list: GateList, prior: Record<string, string>, expected: string): { ok: true; reply: string; bound: boolean } | { ok: false; expected: string; received: string[] } {
  const part = extractChoiceReply(text, expected);
  if (!part.ok || !part.choiceId) return part.ok ? { ok: true, reply: part.reply, bound: false } : part;
  const letters = new Map(letteredItems(list, prior).map(l => [l.letter, l]));
  const ids = new Set(list.items.map(i => i.id));
  const tokens = part.reply.split(/\s+/).filter(Boolean);
  let named = false;
  const out = tokens.map((t, k) => {
    const m = /^([a-z]{1,3})([0-9]+)[.,;]?$/i.exec(t);
    const l = m ? letters.get(m[1]!.toUpperCase()) : undefined;
    const option = l?.options[Number(m![2]) - 1];
    if (!l || !option || (ids.has(t.toLowerCase()) && /^[a-z]$/i.test(tokens[k + 1] ?? ''))) return t;
    named = true;
    return `${l.item.id}${option.key}`;
  }).join(' ');
  return { ok: true, reply: named && !/^\s*as-is\b/i.test(out) ? `rec except ${out.replace(REC_LEAD, '')}` : out, bound: true };
}
