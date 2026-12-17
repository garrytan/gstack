/**
 * review-ledger — the proof that /ship's reviewers got their briefs unchanged and that the
 * parent changed nothing they returned (GSTA-167 no-loss gate). One JSONL ledger per run:
 *
 *   rendered  a brief gstack-review-dispatch render wrote (role, name, file, sha256)
 *   sent      the prompt a dispatch program actually passed, by hash; a mismatch fails the pass
 *   output    a reader's raw output (sha256), the merged.jsonl ids collect wrote from it, and whether it was a review at all
 *   judgment  each lead-judgment change: an added or promoted finding, with its reason
 *   judge     the verdict on the parent's judged set (ok, or the dropped and downgraded ids)
 *
 * Findings reach merged.jsonl only through collect, with each voice's label as written (a prose finding's own Severity field when
 * it has one, else its line's most severe label), except that a prose voice's `Blocks: yes` and the native voice's FIXABLE collect
 * as CRITICAL (GSTA-167 normalizer v2).
 * The parent's judged set may add or promote a finding and may fold a duplicate into one at least
 * as severe; it never drops or downgrades one. verify replays every check from the ledger alone.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkRequiredInput, checkReviewedTree, isReviewedTreeLine, promptHash, type TreeCheck } from './review-brief-check';
import { isStateMatrixRecord } from './state-matrix';
import { parseVerdict, withoutVerdictLines } from './review-verdict';
import { UNPROVEN_FAMILY, unprovenCoverage, unverifiedRead, type OutsideProvenance, type OutsideVoiceRecord } from './outside-voice-record';
import { GATE_OUTCOMES } from './gate-outcomes';
import { detectReturnedRefusal } from './outside-review-result';

export type ReviewBlockedKind = 'pre_dispatch_incompatible' | 'returned_refusal';
export interface ReviewBlockedRecord {
  kind: ReviewBlockedKind;
  reader: string;
  role: string;
  pass: string;
  brief_sha: string;
  reason: string;
  review_complete: false;
  next_action: string;
  tree?: string;
  code?: string;
}
export const DEFAULT_BLOCKED_NEXT_ACTION: Record<ReviewBlockedKind, string> = {
  pre_dispatch_incompatible: GATE_OUTCOMES.pre_dispatch_incompatible.next_action ?? 'escalate_to_owner_for_brief_or_scope_repair',
  returned_refusal: GATE_OUTCOMES.review_refused.next_action ?? 'escalate_to_owner_for_refused_review',
};
export function formatReviewBlockedLine(r: Pick<ReviewBlockedRecord, 'kind' | 'role' | 'pass' | 'brief_sha' | 'next_action' | 'reason'>): string {
  const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
  return `REVIEW_BLOCKED: kind=${r.kind} role=${r.role} pass=${r.pass} brief_sha=${r.brief_sha} review_complete=false next_action=${oneLine(r.next_action)} reason=${JSON.stringify(oneLine(r.reason))}`;
}

export interface LedgerEvent { event: 'rendered' | 'sent' | 'output' | 'judgment' | 'judge' | 'program' | 'quarantined' | 'fetch-sweep' | 'cancelled' | 'blocked' | 'stage-resumed'; [k: string]: unknown }
export const readerKey = (role: string, name?: string, slice?: { index: number; total: number }) => `${name ? `${role}/${name}` : role}${slice ? `#${slice.index}/${slice.total}` : ''}`;
/** A reader key's role: its first segment before a name (`/`) or a slice of an over-ceiling diff (`#i/k`, lib/review-slices.ts). */
export const roleOf = (reader: string) => reader.split(/[/#]/)[0]!;

export function appendEvent(ledger: string, e: LedgerEvent): void {
  fs.appendFileSync(ledger, JSON.stringify({ ...e, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
}
export function readLedger(ledger: string): LedgerEvent[] {
  let text: string;
  try { text = fs.readFileSync(ledger, 'utf8'); } catch { return []; }
  return text.split('\n').filter(l => l.trim()).flatMap(l => { try { return [JSON.parse(l) as LedgerEvent]; } catch { return []; } });
}
const lastRendered = (events: LedgerEvent[], reader: string) => [...events].reverse().find(e => e.event === 'rendered' && e.reader === reader);

/** Compare a dispatched prompt with the brief rendered for that reader; records the sent event. */
export function recordSent(ledger: string, reader: string, sentText: string): { ok: boolean; rendered: string | null; sent: string } {
  const r = lastRendered(readLedger(ledger), reader);
  const sent = promptHash(sentText);
  const rendered = typeof r?.sha256 === 'string' ? r.sha256 : null;
  const ok = rendered === sent;
  appendEvent(ledger, { event: 'sent', reader, sha256: sent, rendered, match: ok });
  return { ok, rendered, sent };
}

/** Whether a reader's latest rendered episode was validly cancelled (terminal until a replacement render). */
export function activeCancel(events: LedgerEvent[], reader: string): { reason: string; rendered: string } | null {
  const at = events.reduce((last, e, i) => (e.event === 'rendered' && e.reader === reader ? i : last), -1);
  if (at < 0) return null;
  const rendered = typeof events[at]!.sha256 === 'string' ? events[at]!.sha256 : '';
  if (!rendered) return null;
  const inside = events.slice(at + 1).filter(e => e.reader === reader);
  const idx = inside.findIndex(e => e.event === 'cancelled' && typeof e.reason === 'string' && e.reason.trim().length > 0 && e.rendered === rendered);
  if (idx < 0) return null;
  if (inside.slice(0, idx).some(e => e.event === 'output' || e.event === 'quarantined')) return null;
  return { reason: String(inside[idx]!.reason).trim(), rendered };
}

/** Record an intentionally stopped brief before collection; refuses missing renders, collected outputs, duplicates and open prompt mismatches. */
export function recordCancelled(ledger: string, reader: string, reason: string): { ok: true; rendered: string } | { ok: false; error: string } {
  const why = reason.trim();
  if (!why) return { ok: false, error: 'cancel requires a non-empty reason' };
  const events = readLedger(ledger);
  const at = events.reduce((last, e, i) => (e.event === 'rendered' && e.reader === reader ? i : last), -1);
  if (at < 0) return { ok: false, error: `no rendered brief for ${reader} in ${ledger}` };
  const r = events[at]!;
  const rendered = typeof r.sha256 === 'string' ? r.sha256 : '';
  if (!rendered) return { ok: false, error: `rendered brief for ${reader} has no sha256` };
  const inside = events.map((e, i) => ({ e, i })).filter(({ e, i }) => i > at && e.reader === reader);
  if (inside.some(({ e }) => e.event === 'output')) return { ok: false, error: `${reader} already has a collected output in this episode; cancelling cannot discard outputs` };
  if (inside.some(({ e }) => e.event === 'quarantined')) return { ok: false, error: `${reader} is already quarantined in this episode` };
  if (inside.some(({ e }) => e.event === 'cancelled')) return { ok: false, error: `${reader} is already cancelled in this episode` };
  const sent = inside.filter(({ e }) => e.event === 'sent');
  const mismatched = sent.some(s => s.e.sha256 !== r.sha256 && !inside.some(({ e, i }) => i > s.i && e.event === 'sent' && e.sha256 === r.sha256));
  if (mismatched) return { ok: false, error: `${reader} has an unvoided prompt mismatch in this episode; re-send verbatim or start a fresh pass` };
  appendEvent(ledger, { event: 'cancelled', reader, reason: why, rendered });
  return { ok: true, rendered };
}

/** Whether a reader's latest rendered episode was blocked before dispatch (pre_dispatch_incompatible). */
export function activeBlocked(events: LedgerEvent[], reader: string): ReviewBlockedRecord | null {
  const at = events.reduce((last, e, i) => (e.event === 'rendered' && e.reader === reader ? i : last), -1);
  if (at < 0) return null;
  const r = events[at]!;
  const rendered = typeof r.sha256 === 'string' ? r.sha256 : '';
  if (!rendered) return null;
  const inside = events.slice(at + 1).filter(e => e.reader === reader);
  const idx = inside.findIndex(e => e.event === 'blocked' && e.kind === 'pre_dispatch_incompatible' && typeof e.reason === 'string' && e.reason.trim().length > 0 && e.brief_sha === rendered);
  if (idx < 0) return null;
  if (inside.slice(0, idx).some(e => e.event === 'sent' || e.event === 'output' || e.event === 'quarantined' || e.event === 'cancelled')) return null;
  const b = inside[idx]!;
  return {
    kind: 'pre_dispatch_incompatible',
    reader,
    role: roleOf(reader),
    pass: typeof b.pass === 'string' && b.pass.trim() ? b.pass.trim() : (typeof r.pass === 'string' && r.pass.trim() ? r.pass.trim() : 'none'),
    brief_sha: rendered,
    reason: String(b.reason).trim(),
    review_complete: false,
    next_action: typeof b.next_action === 'string' && b.next_action.trim() ? b.next_action.trim() : DEFAULT_BLOCKED_NEXT_ACTION.pre_dispatch_incompatible,
  };
}

/**
 * Record a fail-closed pre-dispatch prompt incompatibility for a rendered brief that was never sent.
 * Refuses unrendered readers, briefs already sent or collected, duplicates, and invalid actions.
 */
export function recordPreDispatchIncompatible(
  ledger: string,
  reader: string,
  opts: { pass?: string; reason: string; nextAction?: string },
): { ok: true; record: ReviewBlockedRecord } | { ok: false; error: string } {
  const why = opts.reason.trim();
  if (!why) return { ok: false, error: 'incompatible requires a non-empty reason' };
  const nextAction = opts.nextAction?.trim() || DEFAULT_BLOCKED_NEXT_ACTION.pre_dispatch_incompatible;
  if (!/^[^\s\x00-\x1f]+$/.test(nextAction)) return { ok: false, error: 'next_action must be a single non-whitespace token' };
  const events = readLedger(ledger);
  const at = events.reduce((last, e, i) => (e.event === 'rendered' && e.reader === reader ? i : last), -1);
  if (at < 0) return { ok: false, error: `no rendered brief for ${reader} in ${ledger}` };
  const r = events[at]!;
  const rendered = typeof r.sha256 === 'string' ? r.sha256 : '';
  if (!rendered) return { ok: false, error: `rendered brief for ${reader} has no sha256` };
  const inside = events.slice(at + 1).filter(e => e.reader === reader);
  if (inside.some(e => e.event === 'sent')) return { ok: false, error: `${reader} was already sent in this episode; post-dispatch refusals are recorded via collect (returned_refusal), not incompatible (pre_dispatch_incompatible)` };
  if (inside.some(e => e.event === 'output')) return { ok: false, error: `${reader} already has a collected output in this episode` };
  if (inside.some(e => e.event === 'quarantined')) return { ok: false, error: `${reader} is already quarantined in this episode` };
  if (inside.some(e => e.event === 'cancelled')) return { ok: false, error: `${reader} is already cancelled in this episode` };
  if (inside.some(e => e.event === 'blocked')) return { ok: false, error: `${reader} is already recorded blocked in this episode` };
  const pass = opts.pass?.trim() || (typeof r.pass === 'string' && r.pass.trim() ? r.pass.trim() : 'none');
  if (!/^[^\s\x00-\x1f]+$/.test(pass)) return { ok: false, error: 'pass must be a single non-whitespace token' };
  const record: ReviewBlockedRecord = {
    kind: 'pre_dispatch_incompatible',
    reader,
    role: roleOf(reader),
    pass,
    brief_sha: rendered,
    reason: why,
    review_complete: false,
    next_action: nextAction,
  };
  appendEvent(ledger, { event: 'blocked', ...record });
  return { ok: true, record };
}

/** Severity ranks across the voices' vocabularies; a label with no severity (FIXABLE, INVESTIGATE) ranks 0. */
const RANKS: Record<string, number> = { critical: 4, p0: 4, high: 3, p1: 3, medium: 2, p2: 2, informational: 2, low: 1, p3: 1, fixable: 0, investigate: 0 };
export function rank(label: unknown): number | null {
  if (typeof label !== 'string') return null;
  const r = RANKS[label.trim().replace(/^\[|\]$/g, '').toLowerCase()];
  return r === undefined ? null : r;
}
const LABELS = 'CRITICAL|INFORMATIONAL|Critical|Informational|High|HIGH|Medium|MEDIUM|Low|LOW|P[0-3]|FIXABLE|INVESTIGATE';
/** A label anywhere on a line makes it a finding, headings and table rows included: losing a finding costs more than keeping a phantom one, which the judge may fold. */
const ANY_LABEL = new RegExp(`(?<![A-Za-z0-9])(${LABELS})(?![A-Za-z0-9])`);
/** A heading that is only a label ("## High", "**Critical findings**") gives its label to the top-level list items under it, until the next heading or bold-only line. */
const LABEL_HEADING = new RegExp(`^(?:#{1,6}\\s*|\\*\\*)(${LABELS})(?:\\s+(?:findings?|severity|issues?))?\\s*:?\\**\\s*$`);
const HEADING = /^(?:#{1,6}\s|\*\*[^*]+\*\*:?$)/;
/**
 * A heading over what the reader checked and found sound ("## What I checked and found sound", "### What holds up", "**Verified:**",
 * GSTA-830 #4800): the whole heading is the title and nothing else, so "## Summary: … found sound", "## Strengths and one critical problem"
 * and "What I verified" alone never are (p3/red-team#2 on #4875). Its bullet items and their indented lines are not findings unless shaped
 * as one (a lead label, a delimited severity tag such as "(Critical)", "[High]", "**Low**" or "High:", a Severity or Blocks field,
 * Blocks: yes, JSON), so "- The Critical path in a.ts:42 handles it" never blocks. Any other line (a heading, a numbered
 * item, a bold finding lead, a paragraph) ends the section, so a finding after it still collects. A skipped bullet stays the context of
 * a Severity or Blocks field line after it, which collects with that bullet's text. A "Summary" heading is not one: its
 * lines may be the only copy of a finding. "Verified issues" and "Looks good except" headings keep collecting.
 */
const SOUND_HEADING = /^(?:#{1,6}\s*|\*\*\s*)(?:(?:what (?:else )?(?:i |we )?)?(?:checked|verified|read) and (?:found )?(?:sound|clean|correct|fine|no (?:defects?|issues?|problems?)(?: in)?)|(?:everything (?:else )?)?found (?:sound|clean|correct|fine)|what (?:holds|held) up|verified|(?:what )?looks? (?:good|sound|correct|fine)|strengths|no (?:issues|problems|findings) found)\s*[:.]?\s*(?:\*\*)?\s*[:.]?\s*$/i;
/** A severity label set off as a tag ("(Critical)", "[High]", "**Low**", "High:"), unlike the bare word in "the Critical path". */
const SEVERITY_TAG = new RegExp(`[([]\\s*(?:${LABELS})\\s*[,)\\]]|\\*\\*\\s*(?:${LABELS})\\s*\\*\\*|(?<![A-Za-z0-9])(?:${LABELS})\\s*:`);
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s+\S/;
/** A numbered finding heading ("**1. …**", "### 2) …", GST-1031) or a finding lead that names its number ("**Finding 1 (FIXABLE): …**", GST-1657). */
const NUMBERED_HEAD = /^(?:#{1,6}\s+|\*\*\s*)(?:\d+[.)]\s|Finding\s+\d+\b)/;
/**
 * A severity word that names something in the code under review rather than rating a finding (GSTA-711: "the redact-doc HIGH and
 * scanner-failure branches", "runs after the HIGH branch"): in capitals, as code spells a constant, after "the" and at most one
 * qualifier, and before a noun (after an optional "and X") that is not a word for a finding or its rating. CRITICAL never counts, so
 * "reaches the CRITICAL write path" and "the HIGH and CRITICAL write paths" still block until judged: X is a name only when it is
 * HIGH, MEDIUM or LOW. nameUses gives each such word's index; a line whose every label is one
 * collects at INFORMATIONAL, kept on record without a severity it never stated.
 */
const RATING_NOUN = '(?:findings?|fix(?:es)?|issues?|severity|severities|risks?|priority|impact|bugs?|defects?|problems?|concerns?|blockers?|items?|notes?|regressions?|ones?|levels?|rating|labels?|bar|floor|threshold|confidence|vulnerabilit(?:y|ies)|chances?|likelihood|probability|exposures?)';
const NAME_USE = new RegExp(`(?<![A-Za-z0-9])[Tt]he\\s+(?:[\\w.\\x60-]+\\s+)?(HIGH|MEDIUM|LOW)(?:\\s+(?:and|or)\\s+(?:(HIGH|MEDIUM|LOW)|[\\w.\\x60-]+))?\\s+(?!${RATING_NOUN}(?![\\w-]))[a-z][\\w-]*`, 'dg');
const nameUses = (t: string) => new Set([...t.matchAll(NAME_USE)].flatMap(m => [m.indices![1]![0], m.indices![2]?.[0] ?? -1]));
const stronger = (a: string, b: string) => ((rank(a) ?? 0) >= (rank(b) ?? 0) ? a : b);
/** A prose voice's `Blocks: yes` (GSTA-167 normalizer v2): the finding is CRITICAL whatever its label; `Blocks: no` never lowers one. */
const BLOCKS_YES = /(?<![A-Za-z0-9])Blocks:?\**:?\s*\**\s*yes(?![A-Za-z0-9])/i;
const ALL_LABELS = new RegExp(ANY_LABEL.source, 'g');
/** A file:line locus ("auth.ts:9"): prose naming one after a finding's fields starts the next finding. */
const LOCUS = /[\w./-]+\.\w+:\d+/;
/** A line that is only a finding's `Severity` or `Blocks` field ("Severity: High", "- Blocks: yes", "Severity High"). */
const META = new RegExp(`^(?:[-*+]\\s+)?\\**\\s*(Severity|Blocks)\\**\\s*(?::|\\s+\\**(?:${LABELS}|yes|no)(?![A-Za-z0-9]))`, 'i');
/** A finding's classification attribute line ("**Classification:** FIXABLE", "- **Classification:** FIXABLE", "Classification: INVESTIGATE") — binds to its owning finding without splitting into a standalone CRITICAL or promoting Medium/Low findings. */
const CLASSIFICATION_ATTR = /^(?:[-*+]\s+)?\**\s*(?:Classification|Category|Class|Disposition)\**\s*:[*`\s]*(FIXABLE|INVESTIGATE)[*`\s]*\.?$/i;
const isClassAttr = (t: string): RegExpExecArray | null => {
  const m = CLASSIFICATION_ATTR.exec(t);
  return m && (m[1] === 'FIXABLE' || m[1] === 'INVESTIGATE') ? m : null;
};
const ATTR_LINE_RE = /^(?:[-*+]\s+)?\**\s*([A-Za-z][A-Za-z0-9 _/()-]{0,30})\**\s*:\**/;
const RAW_FIXABLE = /(?<![A-Za-z0-9])FIXABLE(?![A-Za-z0-9])/;

/** The severity and Blocks a prose finding's own fields state (GST-766): recorded beside the collected label, never in its place. */
export interface Stated { severity?: string; blocks?: string }
const STATED_SEVERITY = new RegExp(`(?<![A-Za-z0-9])Severity\\**\\s*:?\\s*\\**\\s*(${LABELS})(?![A-Za-z0-9])`, 'gi');
/**
 * A finding's own `Severity` field: at the line's start (its colon optional there, "Severity Low"), or after a separator with its colon
 * ("1. Drops rows (q.ts:7). Severity: Low", "(t.md:3) Severity: Low", "- Severity: P0"), its label closing the clause. With one present a severity word in the body never raises the label (GST-976); prose that mentions a
 * severity ("pass 1 had Severity: Low", "filed at severity low", "(Severity: Low in pass 1)") is not a field.
 */
const LEGACY_SEVERITY_FIELD = new RegExp(`(?:^(?:[-*+>]\\s+|\\d+[.)]\\s+)?\\**\\s*Severity\\**\\s*:?\\s*\\**\\s*((?:${LABELS})(?:\\s*[/→]\\s*\\**\\s*(?:${LABELS}))*)(?![A-Za-z0-9])|(?:[.;,|()]["'”’\`]*\\s*|\\s[—–-]\\s*)\\**\\s*Severity\\**\\s*:\\s*\\**\\s*((?:${LABELS})(?:\\s*[/→]\\s*\\**\\s*(?:${LABELS}))*)(?![A-Za-z0-9])(?=\\**\\s*(?:$|[.;,|()*—–]|-\\s|Blocks)))`, 'gi');
const SEVERITY_FIELD = new RegExp(`(?:(?:^|\\| )(?:[-*+>]\\s+|\\d+[.)]\\s+)?\\**\\s*Severity\\**\\s*:?\\s*\\**\\s*((?:${LABELS})(?:\\s*[/→]\\s*\\**\\s*(?:${LABELS}))*)(?![A-Za-z0-9])|(?:[.;,|()]["'”’\`]*\\s*|\\s[—–-]\\s*)\\**\\s*Severity\\**\\s*:\\s*\\**\\s*((?:${LABELS})(?:\\s*[/→]\\s*\\**\\s*(?:${LABELS}))*)(?![A-Za-z0-9])(?=\\**\\s*(?:$|[.;,|()*—–]|-\\s|Blocks)))`, 'gi');
/**
 * A label leading its line past list, quote, heading, emphasis and emoji marks (one mark per step, so a long divider stays linear)
 * and an optional file:line, closed by a mark or a separator, or by a space, comma or parenthesis after an all-caps word ("[P0] …",
 * "1. **High**: …", "### CRITICAL: …", "1. api.ts:10 CRITICAL: …", "1. CRITICAL missing auth"): the reader's own label, which a
 * Severity field never lowers. "P0 pilot …" is not one.
 */
const FIELD_LABELS = new RegExp(ANY_LABEL.source, 'gi');
const LEAD_LABEL = new RegExp(`^(?:[^\\p{L}\\p{N}\\s]\\s*|\\d+[.)]\\s*)*(?:\\w[\\w./-]*:\\d+(?:[-–:,]\\s*\\d+)*[^\\p{L}\\p{N}\\s]*\\s+(?:[^\\p{L}\\p{N}\\s]\\s*)*)?(${LABELS})(?=[*_\`\\])]|\\s*[:|—–]|\\s+-\\s|\\s*$|(?<=[A-Z]{3})[\\s,(.])`, 'u');
const STATED_BLOCKS = /(?<![A-Za-z0-9])Blocks\**\s*:?\s*\**\s*(yes|no)(?![A-Za-z0-9])/gi;
/** A prose reader's `Blocks` field as it can lower a count (GST-1031): its colon required, so prose ("blocks no other writer") never does, and a JSON finding (no Blocks field in its schema) never has one. */
const BLOCKS_FIELD = /(?<![A-Za-z0-9])Blocks\**\s*:\s*\**\s*(yes|no)(?![A-Za-z0-9-])/gi;
/** A native voice's finding whose reader stated `Blocks: no` and one Severity (GST-1031 ruling A): lead judgment may lower it to that Severity, never below, on record with a reason (GST-1406). */
const statedLowering = (reader: string, raw: string, to: number) => {
  const ls = [...raw.matchAll(SEVERITY_FIELD)].flatMap(m => (m[1] ?? m[2]!).match(FIELD_LABELS)!);
  return roleOf(reader) === 'adversarial-native' && statesNoBlocks(raw) && ls.length === 1 && to >= (rank(ls[0]!) || Infinity);
};
export const statesNoBlocks = (raw: string) => { if (raw.startsWith('{') || BLOCKS_YES.test(raw)) return false; const said = [...raw.matchAll(BLOCKS_FIELD)].map(m => m[1]!.toLowerCase()); return said.length > 0 && !said.includes('yes'); };
/**
 * A summary candidate (GST-1031): a prose finding whose every severity word is denied ("so nothing is CRITICAL", "No CRITICAL issues", "nothing reaches CRITICAL")
 * or names a fix ("the test covers the CRITICAL fix"), with no lead label, no Severity or Blocks field, no FIXABLE or INVESTIGATE tag,
 * and no file:line or exception clause in any sentence naming a label. A defect called CRITICAL ("this is CRITICAL") is none. It still collects at its label (a blocker named in another sentence stays on record), unless closingSummary reads it as a no-defect sentence (GST-435); lead
 * judgment may lower it with a reason, which judge records as dismissed. "No CRITICAL issues except the token leak in log.ts:3" is no candidate.
 */
const SENTENCE = /(?<=[.!?])\s+/;
const EXCEPTION = /(?<![A-Za-z])(?:except|but|other than|apart from|aside from|besides|unless|save for)(?![A-Za-z])/i;
const PATH_LOCUS = /(?:[\w.-]+\/)+[\w.-]+:\d+|[\w.-]+\.\w+:\d+/;
/** A verb rating its subject against a severity (GST-1628: "rises to CRITICAL", "reaches the CRITICAL floor", "would meet", "qualifies as"), denying like "is" does; the severity it names closes the clause.
 * "the <label>" rates only with a floor noun after it: without one the verb may take the finding as its object ("Neither fix hits the P0"). */
const RATE_VERB = `(?:(?:would|could|will|can|does|do|did)\\s+)?(?:ris(?:e|es|en)|rose|reach(?:es|ed)?|hits?|meets?|met|cross(?:es|ed)?|climb(?:s|ed)?|escalat(?:e|es|ed)|qualif(?:y|ies|ied)|count(?:s|ed)?|amount(?:s|ed)?)`
  + `(?:\\s+(?:up\\s+)?(?:to|as|at))?\\s+`;
const rates = (labels: string, nouns: string) => `${RATE_VERB}(?:(?:the\\s+level\\s+of\\s+)?${labels}(?:\\s+${nouns}(?![A-Za-z]))?|the\\s+${labels}\\s+${nouns}(?![A-Za-z]))`;
const LABEL_LIST = `[*\`]*(?:${LABELS})[*\`]*(?:\\s*(?:,|/|\\bor\\b|\\band\\b|\\bnor\\b)\\s*[*\`]*(?:${LABELS})[*\`]*)*(?![A-Za-z0-9])`;
const DENIED_OR_FIXED = new RegExp(`(?:(?<![A-Za-z])(?:nothing|none|no|neither|zero)(?:\\s+(?:of\\s+)?(?:these|them|this|it|other|else|further|new|remaining|the\\s+\\w+|\\w+\\s+findings?|findings?|issues?))?\\s+(?:else\\s+)?(?:(?:(?:is|are|was|were|would\\s+be|at)\\s+)?${LABEL_LIST}|${rates(LABEL_LIST, '(?:floor|bar|threshold|level)')})(?=\\s*(?:issues?|findings?|problems?|regressions?|bugs?|defects?|blockers?|concerns?|items?|severity|impact|remains?|to\\s+report|here|found|introduced|[.;:,!?)—–-]|$))|(?<![A-Za-z])(?:cover(?:s|ed)?|fix(?:es|ed)?|address(?:es|ed)?|resolve[sd]?|close[sd]?)\\s+(?:the|that|this)\\s+${LABEL_LIST}\\s+(?:fix|finding|issue|bug|defect|blocker)(?:e?s)?(?![A-Za-z]))`, 'gi');
export const summaryCandidate = (t: string) => ANY_LABEL.test(t) && !ANY_LABEL.test(t.replace(DENIED_OR_FIXED, ' ')) && !t.startsWith('{') && !t.startsWith('**') && !LIST_ITEM.test(t) && !HEADING.test(t) && !LEAD_LABEL.test(t)
  && !t.match(SEVERITY_FIELD) && !t.match(STATED_BLOCKS) && [...t.matchAll(ALL_LABELS)].every(m => !!rank(m[1]))
  && t.split(SENTENCE).filter(s => ANY_LABEL.test(s)).every(s => !PATH_LOCUS.test(s) && !EXCEPTION.test(s));
/**
 * A reader's own no-defect closing sentence (GST-435: gstack-evals #194 "I found nothing CRITICAL.", #202 "I found no defect that is
 * CRITICAL..."): a prose line whose paragraph has no line above it that runs on or names an exception, with no list, heading, bold or lead label, no
 * Severity or Blocks field, no FIXABLE or INVESTIGATE, no file:line or path and no exception clause, whose every labelled sentence is
 * wholly one of these clauses, its labels spelled as ALL_LABELS spells them: a denial (`no CRITICAL issues`, `no defect that is
 * CRITICAL`, `nothing at CRITICAL`, `there are no High findings`, `neither finding is CRITICAL`, or with a rating verb, GST-1628:
 * `none of these rises to CRITICAL`, `nothing reaches the CRITICAL floor`), a count (`I found three
 * INFORMATIONAL issues`) or `nothing blocks`. It yields the labels its counts name and whether the line also holds an unlabelled
 * sentence, which may describe a defect, so parseFindings keeps that line on record at INFORMATIONAL; the denied label is never a
 * finding. A quantifier that points at a finding elsewhere (`nothing else`, `no other`, `remaining`), a named defect in the same
 * sentence (`No auth check guards the admin route, so nothing CRITICAL`) or any other labelled sentence keeps the line as it was.
 */
const SEV = `[*\`]*(?:CRITICAL|INFORMATIONAL|Critical|Informational|High|HIGH|Medium|MEDIUM|Low|LOW|P[0-3])[*\`]*`;
const SEV_LIST = `${SEV}(?:\\s*(?:,|/|\\bor\\b|\\band\\b|\\bnor\\b)\\s*${SEV})*(?![A-Za-z0-9])`;
const NOUN = '(?:issues?|findings?|defects?|bugs?|problems?|regressions?|blockers?|concerns?|items?|notes?|ones?)';
const RATES = rates(SEV_LIST, '(?:severity|level|floor|bar|threshold)');
const DENY = `(?<![A-Za-z])(?:(?:no|neither|none\\s+of\\s+(?:the|these|them|those))(?:\\s+[A-Za-z]+){1,2}?\\s+(?:introduced|introduces|caused|causes|created|creates|added|adds|left|leaves)\\s+(?:a|an|any)\\s+${SEV_LIST}\\s+${NOUN}|(?:no|zero)\\s+${SEV_LIST}(?:\\s+${NOUN})?|(?:no|zero)\\s+${NOUN}\\s+(?:(?:that\\s+is|that's|that\\s+are|which\\s+is|which\\s+are|at|rated)\\s+(?:at\\s+)?${SEV_LIST}(?:\\s+(?:severity|level))?|(?:(?:that|which)\\s+)?${RATES})`
  + `|nothing\\s+(?:at\\s+)?${SEV_LIST}(?:\\s+(?:severity|level))?|there(?:'s|\\s+is|\\s+are|\\s+was|\\s+were)\\s+(?:still\\s+)?(?:no|zero|nothing(?:\\s+at)?)\\s+${SEV_LIST}(?:\\s+${NOUN})?`
  + `|(?:nothing|none\\s+of\\s+(?:them|these|those|the\\s+(?:findings|fixes|notes|issues|changes))|neither(?:\\s+(?:finding|fix|note|issue|change|one)|\\s+of\\s+(?:them|these|the\\s+(?:findings|fixes|notes))))`
  + `(?:\\s+(?:here|in\\s+(?:this|the)\\s+(?:diff|change|fix|patch|range|PR)))?\\s+(?:(?:is|are|was|were)\\s+(?:at\\s+)?${SEV_LIST}|${RATES}))`;
const SUMMARY_ITEM = `(?:(?:(?:I|we)\\s+(?:also\\s+)?(?:found|find|see|saw|spotted|identified|noticed|observed|have|had|raised|report)\\s+)?`
  + `(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|\\d+|a\\s+few|several|some|an?)\\s+${SEV_LIST}\\s+${NOUN}|${DENY})`
  + `|(?:nothing|none\\s+of\\s+(?:them|these|the\\s+(?:findings|fixes|notes))|no\\s+(?:finding|issue)s?)\\s+(?:is\\s+|are\\s+)?(?:blocking|blocks?)(?:\\s+(?:landing|the\\s+merge|merging))?)`
  + `(?:\\s+(?:here|found|to\\s+report|remain(?:s|ing)?|in\\s+(?:this|the)\\s+(?:diff|change|changes|fix|fixes|patch|range|PR|review|pass|commit)))*`;
const SUMMARY_SENTENCE = new RegExp(`^(?:(?:so|overall|in\\s+short|in\\s+summary|in\\s+total|to\\s+sum\\s+up)[,:]?\\s+)?${SUMMARY_ITEM}(?:(?:\\s*[,;]\\s*|\\s+)(?:and\\s+)?${SUMMARY_ITEM})*\\s*[.!…]*$`);
const DENIED = new RegExp(DENY, 'g');
export const closingSummary = (t: string): { labels: string[]; prose: boolean } | undefined => {
  if (t.startsWith('{') || t.startsWith('**') || LIST_ITEM.test(t) || HEADING.test(t) || LEAD_LABEL.test(t) || t.match(SEVERITY_FIELD) || t.match(STATED_BLOCKS) || BLOCKS_YES.test(t)
    || LOCUS.test(t) || PATH_LOCUS.test(t) || EXCEPTION.test(t) || /(?<![A-Za-z0-9])(?:FIXABLE|INVESTIGATE)(?![A-Za-z0-9])/i.test(t)) return undefined;
  const sentences = t.split(SENTENCE).map(s => s.trim());
  const labelled = sentences.filter(s => ANY_LABEL.test(s)).map(s => s.replace(/^[A-Z](?=[a-z])/, c => c.toLowerCase()));
  if (!labelled.length || !labelled.every(s => SUMMARY_SENTENCE.test(s))) return undefined;
  return { labels: labelled.flatMap(s => [...s.replace(DENIED, ' ').matchAll(ALL_LABELS)].map(m => m[1]!)), prose: labelled.length < sentences.length };
};
/**
 * The native reader's own verdict line (GSTA-258 L4: #3901 "There are three low-severity findings, all FIXABLE, and none blocks."): a prose
 * line, no list item, heading, lead label, file:line, Severity or Blocks field, whose only labels are FIXABLE or INVESTIGATE and which says
 * nothing blocks. It collects at FIXABLE as written, never raised to CRITICAL; the findings it summarizes collect on their own lines.
 */
const NONE_BLOCKS = /(?<![A-Za-z])(?:(?:none|nothing|neither)(?:\s+of\s+(?:them|these|those))?\s+(?:blocks?|is\s+blocking|are\s+blocking|would\s+block)|no\s+(?:finding|issue|one)s?\s+(?:blocks?|would\s+block)|no\s+blocking\s+(?:defects?|findings?|issues?))(?![A-Za-z])/i;
const quietSummary = (t: string) => ANY_LABEL.test(t) && NONE_BLOCKS.test(t) && !LOCUS.test(t) && !PATH_LOCUS.test(t) && !LIST_ITEM.test(t) && !HEADING.test(t) && !LEAD_LABEL.test(t)
  && !t.match(SEVERITY_FIELD) && !t.match(STATED_BLOCKS) && [...t.matchAll(ALL_LABELS)].every(m => rank(m[1]) === 0);
export function stated(raw: string): Stated | undefined {
  if (raw.startsWith('{')) return undefined;
  const severity = [...raw.matchAll(STATED_SEVERITY)].at(-1)?.[1];
  const said = [...raw.matchAll(BLOCKS_FIELD)].map(m => m[1]!.toLowerCase());
  const blocks = said.includes('yes') || (said.length && BLOCKS_YES.test(raw)) ? 'yes' : said.at(-1);
  return severity || blocks ? { ...(severity ? { severity } : {}), ...(blocks ? { blocks } : {}) } : undefined;
}

export interface MergedLine { id: string; reader: string; label: string; stated?: Stated; summary_candidate?: true; raw: string; output_sha256: string }

/**
 * One reader's findings as written: a JSON object per line (severity kept as written); else each prose line carrying a severity or
 * FIXABLE/INVESTIGATE label, at the most severe label on it, and each top-level list item under a label-only heading (the stronger
 * of the two labels). A line with a `Severity` field takes that field's label instead (a field stating more than one label, "High/Critical", counts as none), whatever its
 * body names (GST-976: "the P0 pilot" collected as P0 under `Severity: Low`); a label leading the line and an earlier field of the same
 * finding are its floor. A `Severity` or `Blocks` field line continues the open finding, once per field: `Severity` sets its label, `Blocks: yes` makes it CRITICAL, `Blocks: no` never lowers it; with no finding open it is one, carrying
 * the paragraph's subject.
 * A list item, a heading, a bold or post-blank paragraph at the margin, or a line naming a file:line after the open finding's fields
 * starts the next finding, except an unlabeled, unnumbered bullet with no file:line under a paragraph finding whose fields have not
 * come yet, which is its detail and joins its text (GSTA-196: 4 findings with detail bullets collected as 8). An inline
 * `Blocks: yes` is CRITICAL too. The native voice's FIXABLE collects as CRITICAL; other labels stay as written for lead judgment. When in doubt the parser merges rather than drops: a lost blocker costs the gate.
 * A numbered finding heading ("**1. …**", or a lead naming its number, "**Finding 1 (FIXABLE): …**", GST-1657) keeps every unlabeled line
 * under it, located or listed or bold, until its fields come (GST-1031), so its Severity and Blocks never split off as a second record;
 * the line right under it that carries those fields, no other label and no file:line joins it at the stronger label, as a paragraph after
 * a blank line does (a located line there is another finding), unless the heading itself names CRITICAL or P0, whose blocker another
 * subject's Blocks: no must not lift. The native voice's numbered list item ("1. **FIXABLE. …**") with no fields of its own owns, after an
 * unlabelled nested list, its indented lines and the first paragraph after a blank line (ALPH-93), until its fields come; their Severity
 * and Blocks bind to it as a field line's do, except that an item naming CRITICAL or P0 is never lowered. A list item, heading, lead label,
 * file:line, bold margin lead, verdict line or any later margin paragraph there starts the next finding.
 * A prose line that only names a severity in passing is a summary (summaryLine).
 * A native FIXABLE finding that states `Blocks: no` and one Severity field collects at that field on every class (GST-1031 ruling A);
 * a standalone `Classification: FIXABLE` (or `Category`/`Class`/`Disposition`) attribute line binds to its owning finding and preserves
 * stated Medium/Low severity (rank 1–2) without inflating to CRITICAL, while High/Critical, `Blocks: yes`, unrated `Classification: FIXABLE`,
 * and lead/heading/inline `FIXABLE` without `Blocks: no` still collect CRITICAL. fixableRaises false (a code or docs review with no
 * risk, error, history or floor reason, GST-987) also drops FIXABLE's raise from label headings and leads.
 * In a reply that says NO FINDINGS (GST-2122) a finding with no file:line in its prose or on the line it runs on from, and no structure
 * (JSON, lead label, label heading, numbered finding heading, Severity or Blocks: yes field, the native voice's FIXABLE or INVESTIGATE),
 * collects nothing. One with a file:line but no structure still collects, since it may name a real blocker. parseReply anchors a row
 * there only by a field, lead label, heading or JSON: a file:line, a list item or the FIXABLE or INVESTIGATE tag does not (GST-2972: a
 * reader confirming code names its lines). Elsewhere it collects as above. A line led by a bold, unlabelled lead ("**1. Coverage:** …") is read for a closing summary after it.
 */
/** A bulleted key-value attribute line (`- **Classification:** FIXABLE`, `- **Location:** a.ts:4`, `- Fix: clamp to 0`). */
const KEY_BULLET = /^[-*+]\s+(?:\*\*([A-Za-z][A-Za-z0-9 _/()-]{0,30})(?::\*\*|\*\*:)|([A-Za-z][A-Za-z0-9 _/()-]{0,30}):)(?:\s|$)/;
const CLASSIFICATION_BULLET_KEYS = new Set(['classification', 'category', 'class', 'type', 'tag', 'disposition']);
const FIELD_BULLET_KEYS = new Set([
  'location', 'file', 'files', 'line', 'lines', 'where', 'path', 'locus', 'symbol', 'function',
  'problem', 'issue', 'finding', 'bug', 'defect', 'detail', 'details', 'description', 'summary', 'what', 'why', 'cause', 'root cause', 'mechanism', 'behavior', 'observed', 'expected', 'trigger', 'repro', 'reproduction', 'scenario', 'failure mode',
  'impact', 'risk', 'effect', 'consequence', 'blast radius', 'confidence', 'scope', 'affected', 'reachability',
  'fix', 'remediation', 'resolution', 'suggestion', 'recommendation', 'mitigation', 'action', 'change', 'patch', 'workaround', 'verification', 'test', 'tests',
  'evidence', 'proof', 'notes', 'note', 'context', 'rationale', 'tradeoff', 'status', 'reference', 'references',
]);
const ATTR_KEY_ALIASES: Record<string, string> = {
  classification: 'classification', category: 'classification', class: 'classification', disposition: 'classification',
  location: 'location', locus: 'location', path: 'location', where: 'location', file: 'location', files: 'location',
  problem: 'problem', issue: 'problem', bug: 'problem', defect: 'problem',
};
const CROSS_FILE_BULLET_KEYS = new Set([...FIELD_BULLET_KEYS].filter(k => ATTR_KEY_ALIASES[k] !== 'location'));
const ATTR_LINE_KEYS = new Set([...FIELD_BULLET_KEYS, ...CLASSIFICATION_BULLET_KEYS, 'severity', 'blocks']);
const SUFFIX_RATING = new RegExp(`(?:[—–]|\\s-\\s)\\s*(${LABELS})[*_\`]*\\s*$`);
const SEVERITY_TAG_ALL = new RegExp(SEVERITY_TAG.source, 'g');
const ATTR_LEAD_STRIP = /^(?:[-*+]\s+)?(?:\*\*[^*]+?(?::\*\*|\*\*:)|[A-Za-z][A-Za-z0-9 _/()-]{0,30}:)\s+/;
const isBodyAttrKey = (k: string | null) => k !== null && k !== 'location' && k !== 'classification' && k !== 'severity' && k !== 'blocks';
function hasActiveClassAttr(rawLines: readonly string[]): boolean {
  let fence: { ch: string; len: number } | null = null;
  let inSound = false;
  for (const line of rawLines) {
    const t = line.trim();
    if (!t) continue;
    if (fence) {
      const close = /^(`{3,}|~{3,})\s*$/.exec(t);
      if (close && close[1]![0] === fence.ch && close[1]!.length >= fence.len) fence = null;
      continue;
    }
    const open = /^(`{3,}|~{3,})(.*)$/.exec(t);
    if (open) {
      const ch = open[1]![0]!;
      const rest = open[2]!;
      if (!(ch === '`' && rest.includes('`'))) fence = { ch, len: open[1]!.length };
      continue;
    }
    const indented = line !== line.trimStart();
    if (LABEL_HEADING.test(t)) { inSound = false; continue; }
    if (!(inSound && (indented || /^[-*+]\s/.test(t))) && isClassAttr(t)) return true;
    if (!indented && HEADING.test(t)) { inSound = SOUND_HEADING.test(t); continue; }
    if (inSound && !indented && !/^[-*+]\s/.test(t)) inSound = false;
    if (inSound && (indented || /^[-*+]\s/.test(t))) continue;
  }
  return false;
}
const normAttrKey = (raw: string): string => {
  const k = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  return ATTR_KEY_ALIASES[k] ?? k;
};
const attrKeyOf = (t: string): string | null => {
  const m = ATTR_LINE_RE.exec(t);
  if (!m) return null;
  const k = m[1]!.trim().toLowerCase().replace(/\s+/g, ' ');
  return ATTR_LINE_KEYS.has(k) ? normAttrKey(k) : null;
};
const bulletKeyOf = (t: string): string | null => {
  const m = KEY_BULLET.exec(t);
  if (!m) return null;
  const key = (m[1] ?? m[2]!).trim().toLowerCase().replace(/\s+/g, ' ');
  return rank(key) === null ? key : null;
};
type LedgerParseMode = 'current' | 'grouped-v1' | 'legacy';

function parseLabelled(reader: string, output: string, fixableRaises: boolean, parseMode: LedgerParseMode = 'current'): Array<{ label: string; raw: string; shaped: boolean; fielded: boolean; anchored: boolean }> {
  const rawLines = output.replace(/\r\n/g, '\n').split('\n');
  const groupFieldBullets = parseMode !== 'legacy';
  const classAttrMode = parseMode === 'current' && hasActiveClassAttr(rawLines);
  type Finding = { label: string; raw: string; fields: Set<string>; list: boolean; bulletAttrs?: boolean; lead?: string; fixable?: boolean; nonClassFixable?: boolean; explicitCrit?: boolean; rated?: boolean; locVal?: string | null; bodyLocVal?: string | null; fromHeading?: boolean; syntheticInfo?: boolean; classified?: boolean; classFixable?: boolean; classAttrLead?: boolean; hasBody?: boolean; heading?: boolean; item?: boolean; nested?: boolean; closed?: boolean; section?: boolean; context?: string; bulletKeys?: Set<string>; attrKeys?: Set<string> };
  const out: Finding[] = [];
  let section: string | null = null;
  let sound = false;
  let current: Finding | null = null;
  let attrOwner: Finding | null = null;
  let head = '';
  let unemittedHead = '';
  let gap = false;
  let prev = '';
  let treeSeen = false;
  let prevBulletKeys: string[] | null = null;
  let prevAttrKeys: string[] | null = null;
  const role = roleOf(reader);
  const hasNonClassFixable = (f: Finding) => (classAttrMode ? !!f.nonClassFixable : RAW_FIXABLE.test(f.raw));
  const named = (l: string) => (role === 'adversarial-native' && l.toUpperCase() === 'FIXABLE' ? 'CRITICAL' : l);
  const strongestOf = (labels: Array<string | undefined>) => labels.reduce<string | undefined>((a, b) => (a === undefined ? b : b === undefined ? a : stronger(a, b)), undefined);
  const strongest = (t: string) => strongestOf([...t.matchAll(ALL_LABELS)].map(m => named(m[1]!)));
  const namesOnly = (t: string) => { const at = nameUses(t); const ms = [...t.matchAll(ALL_LABELS)]; return ms.length > 0 && ms.every(m => at.has(m.index!)); };
  const severityFieldRe = groupFieldBullets ? SEVERITY_FIELD : LEGACY_SEVERITY_FIELD;
  const fieldOf = (t: string) => { const ls = [...t.matchAll(severityFieldRe)].flatMap(m => (m[1] ?? m[2]!).match(FIELD_LABELS)!); return ls.length === 1 && (fixableRaises || role !== 'adversarial-native' || rank(ls[0]!)) ? ls[0] : undefined; };
  const criticalLine = (t: string) => BLOCKS_YES.test(t) || (fixableRaises && role === 'adversarial-native' && RAW_FIXABLE.test(t));
  const criticalFinding = (f: Finding) => BLOCKS_YES.test(f.raw) || (fixableRaises && role === 'adversarial-native' && hasNonClassFixable(f));
  const leadOf = (t: string) => { const l = LEAD_LABEL.exec(t)?.[1]; return l === undefined || !fixableRaises ? l : named(l); };
  const lineSummary = (t: string, continued: boolean) => {
    const led = /^(?:(?:[-*+]|\d+[.)])\s+)?\*\*([^*]+?)(?::\*\*|\*\*:)\s+(.+)$/.exec(t);
    return continued ? undefined : closingSummary(led && !ANY_LABEL.test(led[1]!) ? led[2]! : t);
  };
  const labelOf = (t: string, continued: boolean) => {
    if (role === 'adversarial-native' && quietSummary(t)) return 'FIXABLE';
    const summary = lineSummary(t, continued);
    if (summary) return strongestOf([...summary.labels.map(named), summary.prose ? 'INFORMATIONAL' : undefined]);
    const field = fieldOf(t);
    if (field === undefined) return namesOnly(t) && !criticalLine(t) ? 'INFORMATIONAL' : strongest(t);
    return criticalLine(t) ? 'CRITICAL' : strongestOf([leadOf(t), field])!;
  };
  const isSyntheticInfo = (t: string, continued: boolean, label: string | undefined) => {
    if (label !== 'INFORMATIONAL') return false;
    const summary = lineSummary(t, continued);
    if (summary) return summary.prose && !summary.labels.some(l => l.toUpperCase() === 'INFORMATIONAL');
    return fieldOf(t) === undefined && namesOnly(t) && !criticalLine(t);
  };
  const tagHasRank = (s: string, minRank: number) => [...s.matchAll(SEVERITY_TAG_ALL)].some(m => [...m[0].matchAll(ALL_LABELS)].some(l => (rank(l[1]) ?? 0) >= minRank));
  const isExplicitRatingLine = (t: string) => (rank(fieldOf(t)) ?? 0) >= 1
    || (rank(leadOf(t)) ?? 0) >= 1
    || tagHasRank(t, 1)
    || (rank(SUFFIX_RATING.exec(t)?.[1]) ?? 0) >= 1;
  const locusOf = (s: string) => PATH_LOCUS.exec(s)?.[0] ?? null;
  const fileOfLocus = (s: string) => locusOf(s)?.replace(/:\d+$/, '') ?? null;
  const hasExplicitCritWord = (s: string) => [...s.matchAll(ALL_LABELS)].some(m => rank(m[1]) === 4);
  const isExplicitCritLine = (t: string, lbl: string | undefined, continued: boolean) => {
    if (BLOCKS_YES.test(t)) return true;
    if (rank(lbl) !== 4 || !hasExplicitCritWord(t)) return false;
    const sum = lineSummary(t, continued);
    if (sum) return sum.labels.some(l => rank(l) === 4);
    const body = t.replace(ATTR_LEAD_STRIP, '');
    return rank(fieldOf(t)) === 4 || rank(leadOf(t)) === 4 || tagHasRank(t, 4) || rank(SUFFIX_RATING.exec(t)?.[1]) === 4
      || rank(LEAD_LABEL.exec(body)?.[1]) === 4 || tagHasRank(body, 4);
  };
  const appendRaw = (f: Finding, seg: string, isClass = false) => { f.raw += ` | ${seg}`; if (!isClass && RAW_FIXABLE.test(seg)) f.nonClassFixable = true; };
  const initialLocOf = (raw: string): string | null => {
    const segs = raw.split(' | ');
    for (const seg of segs) {
      if (attrKeyOf(seg.trim()) === 'location') return locusOf(seg);
    }
    const firstKey = attrKeyOf(segs[0]!.trim());
    if (firstKey !== null && CROSS_FILE_BULLET_KEYS.has(firstKey)) return null;
    return locusOf(segs[0]!);
  };
  const initialBodyLocOf = (raw: string): string | null => {
    for (const seg of raw.split(' | ')) {
      if (isBodyAttrKey(attrKeyOf(seg.trim()))) {
        const l = locusOf(seg);
        if (l) return l;
      }
    }
    return null;
  };
  const push = (label: string, raw: string, fields: string[] = [], lead?: string, isClass = false): Finding => {
    const fSet = new Set(fields);
    const segs = raw.split(' | ');
    let hasBody = false;
    if (classAttrMode) {
      if (fieldOf(raw) !== undefined) fSet.add('severity');
      if (raw.match(BLOCKS_FIELD)) fSet.add('blocks');
      hasBody = segs.some(s => isBodyAttrKey(attrKeyOf(s.trim())));
    }
    const f: Finding = { label, raw, fields: fSet, list: LIST_ITEM.test(raw), bulletAttrs: /^[-*+]\s/.test(raw) ? true : undefined, lead, nonClassFixable: !isClass && RAW_FIXABLE.test(raw), locVal: initialLocOf(raw), bodyLocVal: initialBodyLocOf(raw), hasBody };
    out.push(f); attrOwner = f; unemittedHead = ''; if (classAttrMode) head = ''; return f;
  };
  const owner = (): Finding | null => attrOwner;
  const active = (): Finding | null => current;
  const nextUnemitted = (t: string, afterGap: boolean, attrKey: string | null) => {
    if (!!t.match(BLOCKS_FIELD)) return '';
    if (HEADING.test(t)) return classAttrMode && (LOCUS.test(t) || PATH_LOCUS.test(t) || NUMBERED_HEAD.test(t)) ? t : '';
    if (classAttrMode && !afterGap && attrKey !== null && attrKey !== 'location' && unemittedHead) {
      const firstUh = unemittedHead.split(' | ')[0]!;
      if (attrKeyOf(firstUh) === 'location' || HEADING.test(firstUh) || NUMBERED_HEAD.test(firstUh) || LOCUS.test(firstUh) || PATH_LOCUS.test(firstUh)) {
        return `${unemittedHead} | ${t}`;
      }
    }
    return t;
  };
  const nextOpensBody = (idx: number): boolean => {
    for (let j = idx + 1; j < rawLines.length && j - idx <= 6; j++) {
      const nt = rawLines[j]!.trim();
      if (!nt) break;
      if (HEADING.test(nt) || NUMBERED_HEAD.test(nt) || isClassAttr(nt) || /^NO FINDINGS\.?$/i.test(nt) || /^Recommendation:/i.test(nt)) break;
      const nk = attrKeyOf(nt);
      const nm = META.exec(nt);
      if (BLOCKS_YES.test(nt)) return true;
      if (nm && nm[1]!.toLowerCase() === 'severity') return true;
      if (nk !== null && nk !== 'blocks' && nk !== 'classification') return true;
    }
    return false;
  };
  const nextHasConflictingLocationFile = (idx: number, headFile: string): boolean => {
    for (let j = idx + 1; j < rawLines.length && j - idx <= 8; j++) {
      const nt = rawLines[j]!.trim();
      if (!nt) break;
      if (HEADING.test(nt) || NUMBERED_HEAD.test(nt) || isClassAttr(nt) || /^NO FINDINGS\.?$/i.test(nt) || /^Recommendation:/i.test(nt)) break;
      if (attrKeyOf(nt) === 'location') {
        const nf = fileOfLocus(nt);
        if (nf && nf !== headFile) return true;
      }
    }
    return false;
  };
  const nextParagraphConflicts = (idx: number, f: Finding, afterGap: boolean, allowPostGapBlank = false, conflictOnClassAttr = false): boolean => {
    const fFile = f.locVal ? fileOfLocus(f.locVal) : null;
    const fLocus = f.locVal ?? null;
    const idxLine = rawLines[idx] ?? '';
    const idxIndented = idxLine !== idxLine.trimStart();
    const idxTrim = idxLine.trim();
    const idxIsAttrBullet = /^[-*+]\s/.test(idxTrim) && (attrKeyOf(idxTrim) !== null || META.test(idxTrim) || !!isClassAttr(idxTrim));
    let blanks = 0;
    let postBlankConflict = false;
    let postBlankHasOwnSev = false;
    for (let j = idx + 1; j < rawLines.length && j - idx <= 12; j++) {
      const nlRaw = rawLines[j]!;
      const nt = nlRaw.trim();
      if (!nt) {
        if (!allowPostGapBlank || ++blanks > 1) break;
        continue;
      }
      if (/^NO FINDINGS\.?$/i.test(nt) || /^Recommendation:/i.test(nt)) break;
      if (isClassAttr(nt)) {
        if (blanks === 0 && !!f.classified && (afterGap || conflictOnClassAttr)) return true;
        break;
      }
      if (HEADING.test(nt) || NUMBERED_HEAD.test(nt) || (LIST_ITEM.test(nt) && !/^[-*+]\s/.test(nt)) || LEAD_LABEL.test(nt)) {
        if (blanks === 0 && afterGap) return true;
        break;
      }
      const ntIndented = nlRaw !== nlRaw.trimStart();
      if (blanks === 0 && !afterGap && /^[-*+]\s/.test(nt)) {
        if (idxIndented && !ntIndented) break;
        if (idxIsAttrBullet && attrKeyOf(nt) === null && !META.test(nt) && !nt.match(BLOCKS_FIELD)) break;
      }
      const nk = attrKeyOf(nt);
      const nm = META.exec(nt);
      const nf = fileOfLocus(nt);
      const nl = locusOf(nt);
      const isConflict = (!!nf && !!fFile && nf !== fFile && (!nk || !CROSS_FILE_BULLET_KEYS.has(nk)))
        || (nk === 'location' && !!nl && !!fLocus && nl !== fLocus)
        || (!!nk && nk !== 'severity' && nk !== 'blocks' && !!f.attrKeys?.has(nk))
        || (!!nm && f.fields.has(nm[1]!.toLowerCase()));
      if (blanks === 0) {
        if (isConflict) return true;
        if (afterGap) {
          if (nm && nm[1]!.toLowerCase() !== 'blocks') return true;
          if (nk !== null && nk !== 'blocks') return true;
          if (ATTR_LINE_RE.test(nt) && !nt.match(BLOCKS_FIELD)) return true;
          if (LOCUS.test(nt)) return true;
          if (!/^[-*+]\s/.test(nt) && !nt.match(BLOCKS_FIELD)) return true;
        }
      } else {
        if (nm && nm[1]!.toLowerCase() === 'severity') postBlankHasOwnSev = true;
        if (isConflict || nk === 'location') postBlankConflict = true;
      }
    }
    return postBlankConflict && !postBlankHasOwnSev;
  };
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx]!;
    const t = line.trim();
    if (!t) { gap = true; prev = ''; prevBulletKeys = null; prevAttrKeys = null; if (classAttrMode) head = ''; continue; }
    if (!treeSeen && isReviewedTreeLine(t)) { treeSeen = true; continue; }
    const afterGap = gap;
    const continued = !!prev && !HEADING.test(prev) && (EXCEPTION.test(prev) || !/[.!?…}]["'”’)\]*_`]*$/.test(prev));
    const before = prev;
    prev = t;
    gap = false;
    if (/^NO FINDINGS\.?$/.test(t) || /^Recommendation:/i.test(t)) { current = null; attrOwner = null; unemittedHead = ''; prevBulletKeys = null; prevAttrKeys = null; continue; }
    const indented = line !== line.trimStart();
    const isBullet = /^[-*+]\s/.test(t);
    const label = labelOf(t, continued);
    const blocks = BLOCKS_YES.test(t);
    const listItem = !indented && LIST_ITEM.test(t);
    const locus = LOCUS.test(t);
    const lineLocusVal = locusOf(t);
    const lineFileVal = fileOfLocus(t);
    const hasDiffFile = (f: Finding | null) => { if (!f || !lineFileVal || !f.locVal) return false; const fl = fileOfLocus(f.locVal); return fl !== null && fl !== lineFileVal; };
    const hasDiffLocus = (f: Finding | null) => { if (!f || !lineLocusVal || !f.locVal) return false; return f.locVal !== lineLocusVal; };
    const isClassOwned = (f: Finding | null) => !!(f?.classified || f?.classFixable || f?.classAttrLead);
    const attrKey = classAttrMode ? attrKeyOf(t) : null;
    const classMeta = classAttrMode && !(sound && (isBullet || indented)) && !blocks && !locus ? isClassAttr(t) : null;
    if (classMeta) {
      if (sound && !indented && !isBullet) sound = false;
      const own = owner();
      const inherited = section && listItem ? section : undefined;
      const interveningDiffFile = (f: Finding) => {
        if (!unemittedHead || !f.locVal) return false;
        const uf = fileOfLocus(unemittedHead);
        const ff = fileOfLocus(f.locVal);
        return !!uf && !!ff && uf !== ff;
      };
      const canBind = (f: Finding | null): f is Finding => !!f && !/^[|{]/.test(f.raw) && !f.classified
        && !interveningDiffFile(f)
        && !(afterGap && isBullet)
        && !(isBullet && !indented && f.list && !/^[-*+]\s/.test(f.raw))
        && !(afterGap && (f.fields.has('blocks') || statesNoBlocks(f.raw)))
        && !(!afterGap && (f.fields.has('blocks') || statesNoBlocks(f.raw)) && nextOpensBody(idx))
        && !(afterGap && !!f.bulletKeys)
        && !(inherited && !f.section)
        && !nextParagraphConflicts(idx, f, afterGap, afterGap);
      const target: Finding | null = canBind(current) ? current : canBind(own) ? own : null;
      if (target) {
        target.classified = true;
        target.bulletAttrs = isBullet;
        if (isBullet) {
          const bk = bulletKeyOf(t);
          if (bk) (target.bulletKeys ??= new Set()).add(bk);
        }
        const hasExplicitCrit = !!target.explicitCrit || (rank(target.label) === 4 && target.raw.split(' | ').some(s => { const st = s.trim(); return !isClassAttr(st) && isExplicitCritLine(st, labelOf(st, false), false); }));
        appendRaw(target, t, true);
        const clsWord = classMeta[1]!;
        const tRank = rank(target.label) ?? 0;
        if (hasExplicitCrit) target.explicitCrit = true;
        if (target.rated && tRank >= 1 && !target.syntheticInfo && !target.nonClassFixable) target.lead = strongestOf([target.lead, target.label]);
        const preserveOwnSeverity = role === 'adversarial-native' && clsWord === 'FIXABLE' && !BLOCKS_YES.test(target.raw) && !target.syntheticInfo && !!target.rated && ((tRank >= 1 && tRank <= 2) || (!fixableRaises && tRank >= 1));
        if (role === 'adversarial-native' && clsWord === 'FIXABLE' && !hasExplicitCrit) target.classFixable = true;
        if (!preserveOwnSeverity && label) target.label = stronger(target.label, label);
        current = target;
        unemittedHead = '';
        head = '';
        prevBulletKeys = null;
        prevAttrKeys = null;
        continue;
      }
      const clsWord = classMeta[1]!;
      const isNativeFixable = role === 'adversarial-native' && clsWord === 'FIXABLE';
      const secRank = inherited ? (rank(inherited) ?? 0) : 0;
      const secFixable = inherited?.toUpperCase() === 'FIXABLE';
      const initLabel = isNativeFixable
        ? (inherited
          ? (secRank >= 4 || (secRank >= 1 && secRank <= 2) || (!fixableRaises && secRank >= 1) ? inherited : named(clsWord))
          : named(clsWord))
        : (inherited ? stronger(inherited, clsWord) : clsWord);
      const firstHeadPart = unemittedHead.split(' | ')[0] ?? '';
      const uhFile = afterGap && unemittedHead ? fileOfLocus(unemittedHead) : null;
      const prefixAllowed = !!unemittedHead && !unemittedHead.match(BLOCKS_FIELD)
        && !(uhFile && nextHasConflictingLocationFile(idx, uhFile))
        && (!afterGap
          ? (isBullet ? (/^[-*+]\s/.test(firstHeadPart) || NUMBERED_HEAD.test(firstHeadPart) || /^\d+[.)]\s/.test(firstHeadPart) || HEADING.test(firstHeadPart)) : !/^[-*+]\s/.test(firstHeadPart))
          : (!isBullet && (NUMBERED_HEAD.test(firstHeadPart) || /^\d+[.)]\s/.test(firstHeadPart) || attrKeyOf(firstHeadPart) === 'location')));
      const prefix = prefixAllowed ? unemittedHead : '';
      const created = push(initLabel, prefix ? `${prefix} | ${t}` : t, [], inherited, true);
      if (prefix && RAW_FIXABLE.test(prefix)) created.nonClassFixable = true;
      created.classified = true;
      created.section = !!inherited;
      created.fixable = secFixable;
      created.list = isBullet || (!!prefix && LIST_ITEM.test(firstHeadPart));
      created.bulletAttrs = isBullet;
      if (!isBullet && prefix && NUMBERED_HEAD.test(firstHeadPart)) created.fromHeading = true;
      if (secRank >= 1) created.rated = true;
      if (secRank >= 4 && !secFixable) created.explicitCrit = true;
      else if (isNativeFixable && !secFixable) created.classFixable = true;
      else if (!secFixable) created.classAttrLead = true;
      const headAttrKey = prefix ? attrKeyOf(firstHeadPart) : null;
      created.attrKeys = new Set(['classification', ...(headAttrKey ? [headAttrKey] : []), ...(!afterGap && prevAttrKeys ? prevAttrKeys : [])]);
      if (isBullet) {
        const bk = bulletKeyOf(t);
        if (bk) created.bulletKeys = new Set([bk, ...(!afterGap && prevBulletKeys ? prevBulletKeys : [])]);
      }
      current = created;
      prevBulletKeys = null;
      prevAttrKeys = null;
      continue;
    }
    const meta = listItem && locus ? null : META.exec(t);
    if (meta) {
      const field = meta[1]!.toLowerCase();
      const savedPrevAttr = prevAttrKeys;
      const savedHeadAttr = unemittedHead ? attrKeyOf(unemittedHead.split(' | ')[0]!) : null;
      const savedUnemitted = unemittedHead;
      prevBulletKeys = null;
      prevAttrKeys = null;
      const own = owner();
      const cur = active();
      const curIsClass = isClassOwned(cur);
      const targetBulletStyle = (f: Finding) => (f.bulletAttrs !== undefined ? f.bulletAttrs : f.list);
      const rejectStyleMismatch = (f: Finding) => classAttrMode && isClassOwned(f) && (
        (isBullet && f.bulletAttrs === false && ((field === 'blocks' && !blocks) || !!f.explicitCrit || !!f.classFixable || (rank(f.label) ?? 0) >= 4))
        || (!!f.explicitCrit && f.bulletAttrs !== undefined && isBullet !== f.bulletAttrs)
        || (field === 'blocks' && !blocks && !!f.explicitCrit && !f.list && isBullet)
      );
      const rejectBlocksNo = (f: Finding) => classAttrMode && isClassOwned(f) && field === 'blocks' && !blocks && (
        rejectStyleMismatch(f)
        || nextParagraphConflicts(idx, f, afterGap, false, false)
      );
      const rejectPostGapCur = classAttrMode && afterGap && curIsClass && !!cur && (
        (isBullet !== targetBulletStyle(cur))
        || (field === 'blocks' && !blocks && (!cur.rated || !!cur.explicitCrit || nextParagraphConflicts(idx, cur, true, false, false)))
        || (field === 'severity' && nextParagraphConflicts(idx, cur, true, false, false))
      );
      const metaTarget: Finding | null = cur && !cur.fields.has(field) && !rejectPostGapCur && !rejectStyleMismatch(cur) && !rejectBlocksNo(cur)
        ? cur
        : classAttrMode && !afterGap && isClassOwned(own) && !own!.fields.has(field)
          && (targetBulletStyle(own!) === isBullet)
          && !rejectBlocksNo(own!)
          ? own
          : null;
      if (metaTarget) {
        metaTarget.fields.add(field);
        if (field === 'severity' && (blocks || t.match(BLOCKS_FIELD))) metaTarget.fields.add('blocks');
        if (field === 'severity' && fieldOf(t) !== undefined) { metaTarget.syntheticInfo = false; metaTarget.rated = true; }
        if (blocks) { metaTarget.label = 'CRITICAL'; metaTarget.explicitCrit = true; metaTarget.classFixable = false; metaTarget.classAttrLead = false; }
        else if (field === 'severity' && fieldOf(t) !== undefined && !criticalFinding(metaTarget) && !(classAttrMode && metaTarget.explicitCrit)) {
          const sevLabel = strongestOf([metaTarget.lead, label])!;
          const sevRank = rank(sevLabel) ?? 0;
          if (sevRank >= 4) { metaTarget.label = classAttrMode ? stronger(metaTarget.label, sevLabel) : sevLabel; metaTarget.explicitCrit = true; metaTarget.classFixable = false; metaTarget.classAttrLead = false; }
          else metaTarget.label = classAttrMode && role === 'adversarial-native' && metaTarget.classFixable
            ? ((sevRank >= 1 && sevRank <= 2) || (!fixableRaises && sevRank >= 1) ? sevLabel : 'CRITICAL')
            : sevLabel;
        } else if (label) metaTarget.label = stronger(metaTarget.label, label);
        appendRaw(metaTarget, t);
        current = metaTarget;
        unemittedHead = '';
        if (classAttrMode) head = '';
      } else if (blocks || label) {
        const metaHead = classAttrMode ? savedUnemitted : head;
        current = push(blocks ? 'CRITICAL' : label!, metaHead ? `${metaHead} | ${t}` : t, [field]);
        if (field === 'severity' && fieldOf(t) !== undefined) current.rated = true;
        if (savedPrevAttr?.length || savedHeadAttr) current.attrKeys = new Set([...(savedHeadAttr ? [savedHeadAttr] : []), ...(savedPrevAttr ?? [])]);
        if (blocks || isExplicitCritLine(t, label, continued)) current.explicitCrit = true;
      } else {
        current = null;
        if (classAttrMode) { attrOwner = null; unemittedHead = ''; }
      }
      continue;
    }
    const heading = LABEL_HEADING.exec(t);
    if (heading) { section = fixableRaises ? named(heading[1]!) : heading[1]!; sound = false; current = null; attrOwner = null; head = ''; unemittedHead = ''; prevBulletKeys = null; prevAttrKeys = null; continue; }
    if (!indented && HEADING.test(t) && (sound = SOUND_HEADING.test(t))) { section = null; current = null; attrOwner = null; head = ''; unemittedHead = ''; prevBulletKeys = null; prevAttrKeys = null; continue; }
    if (sound && !indented && !isBullet) sound = false;
    if (sound && !(LEAD_LABEL.test(t) || SEVERITY_TAG.test(t) || !!t.match(STATED_SEVERITY) || BLOCKS_YES.test(t) || t.startsWith('{'))) { current = null; attrOwner = null; head = classAttrMode && !!t.match(BLOCKS_FIELD) ? '' : t; unemittedHead = ''; continue; }
    const field = fieldOf(t);
    if (!afterGap && current?.heading && !current.fields.size && (field !== undefined || t.match(BLOCKS_FIELD)) && !ANY_LABEL.test(t.replace(severityFieldRe, ' '))
      && !LIST_ITEM.test(t) && !LOCUS.test(t) && !HEADING.test(t) && !NUMBERED_HEAD.test(t) && !t.startsWith('{')
      && ![...current.raw.split(' | ')[0]!.matchAll(ALL_LABELS)].some(m => rank(m[1]) === 4)) {
      appendRaw(current, t);
      current.label = blocks ? 'CRITICAL' : stronger(current.label, label ?? current.label);
      if (field !== undefined) current.fields.add('severity');
      if (t.match(BLOCKS_FIELD)) current.fields.add('blocks');
      continue;
    }
    const postGapLocAfterProblem = (f: Finding | null) => classAttrMode && afterGap && attrKey === 'location' && (!!f?.attrKeys?.has('problem') || !!f?.hasBody);
    const nextIsClassAttr = classAttrMode && (() => {
      for (let j = idx + 1; j < rawLines.length && j - idx <= 3; j++) {
        const nt = rawLines[j]!.trim();
        if (!nt) break;
        if (isClassAttr(nt)) return true;
        if (HEADING.test(nt) || NUMBERED_HEAD.test(nt)) break;
      }
      return false;
    })();
    if (current?.heading && !current.fields.size && !label && !blocks && !/^#{1,6}\s/.test(t) && !NUMBERED_HEAD.test(t) && !t.startsWith('{')
      && !(classAttrMode && !!t.match(BLOCKS_FIELD))
      && !(classAttrMode && isBullet && current.bulletAttrs === false)
      && !(classAttrMode && afterGap && !attrKey && (current.hasBody || nextIsClassAttr))
      && !(classAttrMode && afterGap && LIST_ITEM.test(t) && (isBullet && current.classified || locus || !!lineLocusVal || hasDiffFile(current)))) {
      const dupAttr = classAttrMode && attrKey !== null && !!current.attrKeys?.has(attrKey);
      const diffHeadingFile = classAttrMode && (attrKey === 'location' || !attrKey || (afterGap && !CROSS_FILE_BULLET_KEYS.has(attrKey))) && hasDiffFile(current);
      const diffHeadingLoc = classAttrMode && attrKey === 'location' && hasDiffLocus(current);
      if (!dupAttr && !diffHeadingFile && !diffHeadingLoc && !postGapLocAfterProblem(current)) {
        if (attrKey !== null) (current.attrKeys ??= new Set()).add(attrKey);
        if (attrKey === 'location' && lineLocusVal) current.locVal = lineLocusVal;
        if (isBodyAttrKey(attrKey)) { current.hasBody = true; if (!current.bodyLocVal && lineLocusVal) current.bodyLocVal = lineLocusVal; }
        appendRaw(current, t);
        continue;
      }
    }
    if (!indented && HEADING.test(t)) { section = null; current = null; attrOwner = null; unemittedHead = classAttrMode && (LOCUS.test(t) || PATH_LOCUS.test(t) || NUMBERED_HEAD.test(t)) ? t : ''; prevBulletKeys = null; prevAttrKeys = null; }
    if (t.startsWith('{')) {
      try {
        const o = JSON.parse(t) as Record<string, unknown>;
        if (typeof o.severity === 'string') { current = push(o.severity, t, [], o.severity); current.rated = true; continue; }
        if ((role === 'specialist' || role === 'specialist-batched' || role === 'adversarial-native') && isStateMatrixRecord(o)) { current = null; attrOwner = null; unemittedHead = ''; continue; }
      } catch { /* prose that starts with a brace */ }
    }
    const detail = listItem && isBullet && !locus && !label && !section && !!current && !current.list && !current.fields.size && !(classAttrMode && (!!current.bulletKeys || (afterGap && !!current.classified)));
    if (detail && !blocks) { appendRaw(current!, t); continue; }
    const bKey = groupFieldBullets && isBullet ? bulletKeyOf(t) : null;
    const normBKey = bKey !== null ? normAttrKey(bKey) : null;
    const allowInlineSevOnBody = (f: Finding | null) => classAttrMode && !!f?.classified && field !== undefined
      && (!f.fields.has('severity') || (!!f.classFixable && !afterGap && (rank(field) ?? 0) >= 3));
    const applyInlineSev = (f: Finding) => {
      if (field === undefined) return;
      f.fields.add('severity');
      f.syntheticInfo = false;
      f.rated = true;
      const sevRank = rank(field) ?? 0;
      if (sevRank >= 4) { f.label = stronger(f.label, field); f.explicitCrit = true; f.classFixable = false; f.classAttrLead = false; }
      else if (role === 'adversarial-native' && f.classFixable && sevRank >= 3) { f.label = 'CRITICAL'; }
      else if (label) { f.label = stronger(f.label, label); }
    };
    const knownFieldBullet = bKey !== null && FIELD_BULLET_KEYS.has(bKey) && !LEAD_LABEL.test(t) && (field === undefined || allowInlineSevOnBody(current)) && !t.match(BLOCKS_FIELD);
    const fieldBullet = groupFieldBullets && !afterGap && isBullet && !blocks && (!section || (classAttrMode && !!current?.classified && (!listItem || (!!current.section && (rank(section) ?? 0) <= (rank(current.label) ?? 0)))))
      && !!current?.bulletKeys && (!current.fields.size || allowInlineSevOnBody(current))
      && (bKey !== null
        ? !current.bulletKeys.has(bKey) && (!classAttrMode || !current.attrKeys?.has(normBKey!))
          && !(classAttrMode && hasDiffFile(current) && (normBKey === 'location' || (!!current.classified && !CROSS_FILE_BULLET_KEYS.has(normBKey!))))
          && !(classAttrMode && normBKey === 'location' && hasDiffLocus(current))
          && (knownFieldBullet || (!section && !label && !locus && !current.fields.size))
        : !section && !label && !locus && !current.fields.size && !(classAttrMode && hasDiffFile(current) && !!current.classified));
    if (fieldBullet) {
      if (bKey !== null) {
        current!.bulletKeys!.add(bKey);
        if (classAttrMode) {
          (current!.attrKeys ??= new Set()).add(normBKey!);
          if (normBKey === 'location' && lineLocusVal) current!.locVal = lineLocusVal;
          if (isBodyAttrKey(normBKey)) { current!.hasBody = true; if (!current!.bodyLocVal && lineLocusVal) current!.bodyLocVal = lineLocusVal; }
        }
      }
      appendRaw(current!, t);
      if (field !== undefined) applyInlineSev(current!);
      else if (label) {
        current!.label = stronger(current!.label, label);
        if (classAttrMode && isExplicitCritLine(t, label, continued)) current!.explicitCrit = true;
      }
      continue;
    }
    const own = owner();
    const newFileOnOwn = classAttrMode && hasDiffFile(own) && (!attrKey || !CROSS_FILE_BULLET_KEYS.has(attrKey));
    const newLocOnOwn = classAttrMode && attrKey === 'location' && hasDiffLocus(own);
    const classAttrBullet = classAttrMode && attrKey !== null && !isBullet && !blocks && (!section || !!own?.classified) && !LEAD_LABEL.test(t) && (field === undefined || allowInlineSevOnBody(own)) && !t.match(BLOCKS_FIELD)
      && !!(own?.classFixable || own?.classAttrLead) && !own.bulletKeys && (!own.fields.size || allowInlineSevOnBody(own)) && !own.attrKeys?.has(attrKey) && !newFileOnOwn && !newLocOnOwn
      && !postGapLocAfterProblem(own)
      && !(afterGap && (!!own.hasBody || !!own.attrKeys?.has('problem')));
    if (classAttrBullet && own) {
      (own.attrKeys ??= new Set()).add(attrKey);
      if (attrKey === 'location' && lineLocusVal) own.locVal = lineLocusVal;
      if (isBodyAttrKey(attrKey)) { own.hasBody = true; if (!own.bodyLocVal && lineLocusVal) own.bodyLocVal = lineLocusVal; }
      appendRaw(own, t);
      if (field !== undefined) applyInlineSev(own);
      else if (label) {
        own.label = stronger(own.label, label);
        if (isExplicitCritLine(t, label, continued)) own.explicitCrit = true;
      }
      current = own;
      unemittedHead = '';
      continue;
    }
    if (afterGap && current?.heading && !current.fields.size && !LIST_ITEM.test(t) && !HEADING.test(t) && !NUMBERED_HEAD.test(t) && !LEAD_LABEL.test(t) && !LOCUS.test(t) && !(classAttrMode && !label && (current.hasBody || nextIsClassAttr))) {
      appendRaw(current, t);
      if (blocks) { current.label = 'CRITICAL'; current.explicitCrit = true; }
      else if (label) {
        current.label = stronger(current.label, label);
        if (classAttrMode && isExplicitCritLine(t, label, continued)) current.explicitCrit = true;
      }
      continue;
    }
    if (current?.item && !current.fields.size && !HEADING.test(t) && !NUMBERED_HEAD.test(t) && !t.startsWith('{')) {
      const nestedConflict = classAttrMode && indented && LIST_ITEM.test(t) && !label && !blocks && (
        (afterGap && (attrKey !== null || !!lineLocusVal || !!current.hasBody))
        || (attrKey === 'location' && (hasDiffFile(current) || hasDiffLocus(current)))
        || (attrKey !== null && !!current.attrKeys?.has(attrKey))
      );
      if (nestedConflict) {
        current = null; attrOwner = null; prevBulletKeys = null; prevAttrKeys = null;
        unemittedHead = nextUnemitted(t, afterGap, attrKey);
        head = classAttrMode && !!t.match(BLOCKS_FIELD) ? '' : t;
        continue;
      }
      if (indented && LIST_ITEM.test(t) && !label && !blocks) {
        if (classAttrMode && attrKey !== null) {
          (current.attrKeys ??= new Set()).add(attrKey);
          if (attrKey === 'location' && lineLocusVal && !current.locVal) current.locVal = lineLocusVal;
          if (isBodyAttrKey(attrKey)) { current.hasBody = true; if (!current.bodyLocVal && lineLocusVal) current.bodyLocVal = lineLocusVal; }
        }
        current.nested = true;
        continue;
      }
      if (current.nested && (indented || (afterGap && !t.startsWith('**'))) && !(afterGap && current.closed) && !LIST_ITEM.test(t) && !LEAD_LABEL.test(t)
        && !LOCUS.test(t) && !quietSummary(t) && !(classAttrMode && afterGap && nextIsClassAttr)) {
        const pinned = [...current.raw.split(' | ')[0]!.matchAll(ALL_LABELS)].some(m => rank(m[1]) === 4);
        appendRaw(current, t);
        if (afterGap) current.closed = true;
        if (blocks) { current.label = 'CRITICAL'; current.explicitCrit = true; }
        else if (field !== undefined && !criticalFinding(current) && !pinned) current.label = strongestOf([current.lead, label])!;
        else if (label) current.label = stronger(current.label, label);
        if (field !== undefined) current.fields.add('severity');
        if (t.match(BLOCKS_FIELD)) current.fields.add('blocks');
        continue;
      }
    }
    const attrConflict = classAttrMode && attrKey !== null && (!!own?.attrKeys?.has(attrKey) || newFileOnOwn || newLocOnOwn);
    const fresh = (listItem && !detail) || (!indented && !detail && (t.startsWith('**') || afterGap)) || (!!current?.fields.size && locus) || attrConflict;
    if (fresh) {
      current = null;
      const ownEffectiveFile = own ? fileOfLocus(own.locVal ?? own.bodyLocVal ?? '') : null;
      const uhInterveningDiffFile = !!own && !!unemittedHead && !!own.locVal && (() => { const uf = fileOfLocus(unemittedHead); const ff = fileOfLocus(own.locVal); return !!uf && !!ff && uf !== ff; })();
      const postSevNewFinding = !!own && own.fields.size > 0 && (
        nextParagraphConflicts(idx, own, afterGap, false, true)
        || (!!own.hasBody && !!lineFileVal && !!ownEffectiveFile && lineFileVal !== ownEffectiveFile)
      );
      const breakOwn = !classAttrMode
        || NUMBERED_HEAD.test(t)
        || attrKey === null
        || !!label
        || blocks
        || !!t.match(BLOCKS_FIELD)
        || !!own?.attrKeys?.has(attrKey)
        || newFileOnOwn
        || newLocOnOwn
        || uhInterveningDiffFile
        || postSevNewFinding
        || (isBullet && own?.bulletAttrs === false)
        || (!!own && statesNoBlocks(own.raw) && attrKey === 'location')
        || (afterGap && (!!own?.bulletKeys || isBullet))
        || (afterGap && !!own && own.list && !own.classFixable && !own.classAttrLead)
        || (afterGap && !!own && (!!own.hasBody || !!own.attrKeys?.has('problem')))
        || (afterGap && !!own && own.fields.size > 0 && (!!own.locVal || attrKey !== 'location' || nextParagraphConflicts(idx, own, true, false, true)))
        || (afterGap && !!own && !!own.rated && (attrKey !== 'location' || nextParagraphConflicts(idx, own, true, false, true)))
        || (afterGap && !!own && !own.locVal && !!lineFileVal && attrKey !== 'location')
        || postGapLocAfterProblem(own);
      if (breakOwn || !own) {
        attrOwner = null;
        if (NUMBERED_HEAD.test(t)) { prevAttrKeys = null; prevBulletKeys = null; }
        unemittedHead = nextUnemitted(t, afterGap, attrKey);
      } else {
        (own.attrKeys ??= new Set()).add(attrKey);
        if (attrKey === 'location' && lineLocusVal) own.locVal = lineLocusVal;
        if (isBodyAttrKey(attrKey)) { own.hasBody = true; if (!own.bodyLocVal && lineLocusVal) own.bodyLocVal = lineLocusVal; }
        if (!own.raw.includes(t)) appendRaw(own, t);
        current = own;
        unemittedHead = '';
      }
      head = classAttrMode && !!t.match(BLOCKS_FIELD) ? '' : t;
    }
    const inherited = section && listItem ? section : undefined;
    const found = label && inherited ? stronger(inherited, label) : label ?? inherited;
    if (found) {
      current = push(blocks ? 'CRITICAL' : found, t, [], strongestOf([leadOf(t), inherited, fieldOf(t)]));
      current.fixable = inherited?.toUpperCase() === 'FIXABLE';
      current.section = !!inherited;
      if ((inherited !== undefined && (rank(inherited) ?? 0) >= 1) || isExplicitRatingLine(t)) current.rated = true;
      if (classAttrMode && (blocks || isExplicitCritLine(t, label, continued))) current.explicitCrit = true;
      if (classAttrMode && !inherited && !blocks && isSyntheticInfo(t, continued, label)) current.syntheticInfo = true;
      if (continued) current.context = before;
      current.heading = !indented && NUMBERED_HEAD.test(t);
      current.item = role === 'adversarial-native' && !indented && /^\d+[.)]\s/.test(t) && field === undefined && !t.match(BLOCKS_FIELD);
      const hasCritWord = hasExplicitCritWord(t);
      if (bKey && CLASSIFICATION_BULLET_KEYS.has(bKey) && !blocks && !locus && !hasCritWord && field === undefined && !t.match(BLOCKS_FIELD)) {
        current.bulletKeys = new Set([bKey, ...(!afterGap && prevBulletKeys ? prevBulletKeys : [])]);
      }
      prevBulletKeys = null;
      prevAttrKeys = null;
      if (!indented) head = classAttrMode ? '' : t;
      continue;
    }
    if (blocks && !t.startsWith('{')) {
      prevBulletKeys = null;
      prevAttrKeys = null;
      if (current) { current.label = 'CRITICAL'; current.explicitCrit = true; appendRaw(current, t); continue; }
      current = push('CRITICAL', head && head !== t ? `${head} | ${t}` : t);
      continue;
    }
    if (classAttrMode && (attrKey === 'location' || (isClassOwned(current ?? attrOwner) && (!attrKey || !CROSS_FILE_BULLET_KEYS.has(attrKey)))) && hasDiffFile(current ?? attrOwner)) {
      current = null;
      attrOwner = null;
      prevBulletKeys = null;
      prevAttrKeys = null;
      unemittedHead = nextUnemitted(t, afterGap, attrKey);
    } else if (classAttrMode && !attrKey && hasDiffFile(current ?? attrOwner)) {
      unemittedHead = nextUnemitted(t, afterGap, attrKey);
    } else if (classAttrMode && current && current.fields.size > 0 && attrKey === null && !isBullet) {
      current = null;
      attrOwner = null;
      prevBulletKeys = null;
      prevAttrKeys = null;
      unemittedHead = nextUnemitted(t, afterGap, attrKey);
      head = classAttrMode && !!t.match(BLOCKS_FIELD) ? '' : t;
    } else if (classAttrMode && !afterGap && (current?.classFixable || current?.classAttrLead) && !HEADING.test(t)) {
      current.hasBody = true;
    }
    if (!current && bKey !== null && !afterGap) {
      (prevBulletKeys ??= []).push(bKey);
    } else if (!current && bKey !== null) {
      prevBulletKeys = [bKey];
    } else if (!current) {
      prevBulletKeys = null;
    }
    if (!current && attrKey !== null && !afterGap) {
      (prevAttrKeys ??= []).push(attrKey);
    } else if (!current && attrKey !== null) {
      prevAttrKeys = [attrKey];
    } else if (!current) {
      prevAttrKeys = null;
    }
    if (!fresh && !current && (!LIST_ITEM.test(head) || locus)) {
      head = classAttrMode && !!t.match(BLOCKS_FIELD) ? '' : t;
      unemittedHead = nextUnemitted(t, afterGap, attrKey);
    }
  }
  const isMedLowClassFixableOnly = (f: Finding) => {
    const r = rank(f.label);
    return classAttrMode && role === 'adversarial-native' && !!f.rated && r !== null && r >= 1 && r <= 2 && !BLOCKS_YES.test(f.raw) && (rank(f.lead) ?? 0) < 4 && !f.explicitCrit && !f.syntheticInfo && !f.fixable && !hasNonClassFixable(f);
  };
  const needsClassFixableRaise = (f: Finding) =>
    classAttrMode && role === 'adversarial-native' && !!f.classFixable && !isMedLowClassFixableOnly(f) && !statesNoBlocks(f.raw);
  const unblocked = (f: Finding) =>
    !needsClassFixableRaise(f) && (fixableRaises || role !== 'adversarial-native' || !(f.fixable || f.label.toUpperCase() === 'FIXABLE' || hasNonClassFixable(f)) || statesNoBlocks(f.raw) || isMedLowClassFixableOnly(f));
  const relaxed = fixableRaises && role === 'adversarial-native' ? parseLabelled(reader, output, false, parseMode) : undefined;
  const statesSeverity = (raw: string) => { const ls = [...raw.matchAll(severityFieldRe)].flatMap(m => (m[1] ?? m[2]!).match(FIELD_LABELS)!); return ls.length === 1 && !!rank(ls[0]); };
  const shaped = (f: Finding, tag = true, loci = true) => f.section || f.heading || f.fromHeading || [...f.raw.split(' | '), f.context ?? ''].some(t => t.startsWith('{') || LEAD_LABEL.test(t) || META.test(t) || !!t.match(STATED_SEVERITY) || BLOCKS_YES.test(t)
    || (loci && (LOCUS.test(t) || PATH_LOCUS.test(t))) || (tag && role === 'adversarial-native' && /(?<![A-Za-z0-9])(?:FIXABLE|INVESTIGATE)(?![A-Za-z0-9])/i.test(t)));
  return out.map((f, i) => {
    const own = relaxed?.length === out.length && relaxed[i]!.raw === f.raw && statesNoBlocks(f.raw) && statesSeverity(f.raw) ? relaxed[i]!.label : undefined;
    return { label: own ?? (unblocked(f) ? f.label : 'CRITICAL'), raw: f.raw, shaped: shaped(f), fielded: shaped(f, false, false), anchored: f.list || shaped(f, false, false) };
  });
}

export function parseFindings(reader: string, output: string, fixableRaises = true): Array<{ label: string; raw: string }> {
  return parseReply(reader, output, fixableRaises, false).findings.map(({ label, raw }) => ({ label, raw }));
}

export interface VerdictCheck { state: 'valid' | 'missing' | 'malformed'; parsed: number; declared?: number; agrees?: boolean; why?: string }
export interface ReplyFinding { label: string; raw: string; summary?: true; synthetic?: true }
const KIND_STATUS = '(?:noted|deferred|ruled|dismissed|lowered|downgraded|duplicate|folded)';
const FINDING_KIND = new RegExp(`(?<![A-Za-z0-9])(?:${SEV_LIST}\\s+(?:findings?|duplicates?)|${KIND_STATUS}\\s+${SEV_LIST}|${SEV}(?:\\s*(?:,|/|\\bor\\b|\\band\\b|\\bnor\\b)\\s*${SEV})+)(?![A-Za-z0-9])(?!\\s*:)`, 'g');
const blockingRow = (f: { label: string; raw: string }) => (rank(f.label) ?? 0) >= 4 && !statesNoBlocks(f.raw);

/**
 * A reply's findings, and with asked (its render carried the verdict ask, GST-2495) the check of its REVIEW_VERDICT line
 * (lib/review-verdict.ts, docs/review-policy.md#verdict-line). A well-formed verdict line never parses as a finding, and a valid
 * line lowers nothing by itself. Declared more than parsed adds CRITICAL rows, one per unmatched at= location and one for the
 * rest; declared fewer marks each blocking row with no anchor (no list item, heading, field, lead label or JSON; a file:line in prose
 * is not one, and in a NO FINDINGS reply a list item is not one either, GST-2972) and no Blocks: yes a summary candidate, whether a CRITICAL or P0 word or the native voice's FIXABLE raise made it block. It still
 * blocks until lead judgment lowers it with a reason. A reply whose valid line declares blocking=0 marks the same way, at its own label,
 * each single-line bullet with no structure, no file:line and no label beyond severities naming findings as a kind (`- a HIGH finding still
 * refused;`, `- \`missing_verdict\` can't occur alongside P0 or P1 findings.`, #4518 and #4519), a list of severities (`P0 or P1`), or a
 * status a finding already has (`noted CRITICAL duplicates`, `a deferred CRITICAL`, #4553): a scope list or passed check the lead
 * may lower with a reason, though `- Two P0 findings remain unfixed.` has the same shape, so it still blocks until judged.
 */
function parseReplyWithMode(reader: string, output: string, fixableRaises = true, asked = false, parseMode: LedgerParseMode = 'current'): { findings: ReplyFinding[]; verdict?: VerdictCheck } {
  const verdict = asked ? parseVerdict(output) : undefined;
  const text = asked ? withoutVerdictLines(output) : output;
  const clean = text.split('\n').some(l => /^NO FINDINGS\.?$/.test(l.trim()));
  const rows = parseLabelled(reader, text, fixableRaises, parseMode).filter(r => r.shaped || !clean).map(r => clean ? { ...r, anchored: r.fielded } : r);
  if (verdict?.state !== 'valid') {
    const findings = rows.map(({ label, raw }) => ({ label, raw }));
    return { findings, ...(verdict ? { verdict: { state: verdict.state, parsed: findings.filter(blockingRow).length, ...(verdict.state === 'malformed' ? { why: verdict.why } : {}) } } : {}) };
  }
  const n = verdict.blocking;
  const parsed = rows.filter(blockingRow).length;
  const kindOnly = (f: { raw: string; shaped: boolean }) => n === 0 && !f.shaped && /^[-*+]\s/.test(f.raw) && !f.raw.includes(' | ') && !ANY_LABEL.test(f.raw.replace(FINDING_KIND, ' '));
  const findings: ReplyFinding[] = rows.map(f => ({ label: f.label, raw: f.raw, ...((n < parsed && blockingRow(f) && !f.anchored && !BLOCKS_YES.test(f.raw)) || kindOnly(f) ? { summary: true as const } : {}) }));
  if (n > parsed) {
    const loci = new Set(rows.filter(blockingRow).map(f => lineLocus(f.raw)));
    const unmatched = verdict.at.map(a => a.replace(/^\.\//, '')).filter(a => !loci.has(a)).slice(0, n - parsed);
    const rest = n - parsed - unmatched.length;
    const note = `REVIEW_VERDICT declared blocking=${n}, but collect parsed ${parsed} blocking finding${parsed === 1 ? '' : 's'} in this reply`;
    for (const a of unmatched) findings.push({ label: 'CRITICAL', raw: `${a}: ${note}; this declared blocker names this location`, synthetic: true });
    if (rest > 0) findings.push({ label: 'CRITICAL', raw: `${note}; ${rest} declared blocker${rest === 1 ? '' : 's'} with no location named`, synthetic: true });
  }
  return { findings, verdict: { state: 'valid', parsed, declared: n, agrees: n === parsed } };
}

export function parseReply(reader: string, output: string, fixableRaises = true, asked = false): { findings: ReplyFinding[]; verdict?: VerdictCheck } {
  return parseReplyWithMode(reader, output, fixableRaises, asked, 'current');
}

const advanceParts = (mParts: readonly string[], startPos: number, parts: readonly string[]): number => {
  let pos = startPos;
  for (const tp of parts) {
    const found = mParts.indexOf(tp, pos);
    if (found < 0) return -1;
    for (let s = pos; s < found; s++) {
      const seg = mParts[s]!;
      if (ANY_LABEL.test(seg) || BLOCKS_YES.test(seg) || !!seg.match(BLOCKS_FIELD)) return -1;
    }
    pos = found + 1;
  }
  return pos;
};

interface LegacySplitReconciliation {
  ghosts: Map<string, { label: string; raw: string; legacyRank: number }>;
}

/**
 * Verify whether an already-written merged.jsonl for an untampered (SHA-256 verified) output file matches the
 * exact byte-for-byte pre-grouping field-bullet split, and align its split rows with the current grouped parse.
 * Fails closed (returns null) on any mismatch, tampering, or non-split discrepancy; never waives genuine blockers.
 */
function alignLegacyParts(mParts: readonly string[], hParts: readonly string[]): number {
  if (mParts.length <= hParts.length || !hParts.length) return -1;
  let start = 0;
  while (start < mParts.length && mParts[start] !== hParts[0]) {
    const seg = mParts[start]!;
    if (ANY_LABEL.test(seg) || BLOCKS_YES.test(seg) || !!seg.match(BLOCKS_FIELD)) return -1;
    start++;
  }
  if (start >= mParts.length) return -1;
  if (start > 0 && !isClassAttr(hParts[0]!.trim())) return -1;
  let mi = start + 1;
  for (let hi = 1; hi < hParts.length; hi++) {
    while (mi < mParts.length && mParts[mi] !== hParts[hi]) {
      const seg = mParts[mi]!.trim();
      if (attrKeyOf(seg) === null || ANY_LABEL.test(seg) || BLOCKS_YES.test(seg) || !!seg.match(BLOCKS_FIELD)) return -1;
      mi++;
    }
    if (mi >= mParts.length) return -1;
    mi++;
  }
  return mi;
}

function matchLegacyParseMode(
  reader: string,
  text: string,
  raises: boolean,
  asked: boolean,
  parseMode: 'grouped-v1' | 'legacy',
  ids: readonly string[],
  lines: readonly MergedLine[],
  current: readonly ReplyFinding[],
): LegacySplitReconciliation | null {
  const legacy = parseReplyWithMode(reader, text, raises, asked, parseMode).findings;
  if (legacy.length !== ids.length) return null;
  for (let k = 0; k < ids.length; k++) {
    const m = lines.find(l => l.id === ids[k]);
    const l = legacy[k]!;
    if (!m || m.reader !== reader || l.label !== m.label || l.raw !== m.raw
      || !!(l.summary || summaryCandidate(m.raw)) !== (m.summary_candidate === true)) {
      return null;
    }
  }
  const nonDismissible = (r: ReplyFinding) => blockingRow(r) && !(r.summary || summaryCandidate(r.raw));
  const ghosts = new Map<string, { label: string; raw: string; legacyRank: number }>();
  let li = 0, ci = 0, mergedAny = false;
  while (li < legacy.length && ci < current.length) {
    const l = legacy[li]!;
    const c = current[ci]!;
    const hasNoCritSev = (raw: string) => {
      if (BLOCKS_YES.test(raw)) return false;
      const sevFields = [...raw.matchAll(SEVERITY_FIELD)].flatMap(m => (m[1] ?? m[2]!).match(FIELD_LABELS)!);
      return !sevFields.some(s => (rank(s) ?? 0) >= 4);
    };
    if (l.raw === c.raw) {
      if (blockingRow(c) && !blockingRow(l)) return null;
      if (nonDismissible(c) && !nonDismissible(l)) return null;
      if (l.label !== c.label) {
        mergedAny = true;
        if (blockingRow(l) && !blockingRow(c)) {
          if (!hasNoCritSev(l.raw) || !l.raw.split(' | ').some(s => !!isClassAttr(s.trim()))) return null;
          ghosts.set(ids[li]!, { label: c.label, raw: c.raw, legacyRank: rank(l.label) ?? 0 });
        }
      }
      li++; ci++;
      continue;
    }
    const mParts = c.raw.split(' | ');
    const hParts = l.raw.split(' | ');
    let pos = alignLegacyParts(mParts, hParts);
    if (pos < 0) return null;
    let end = li + 1;
    while (end < legacy.length) {
      const nextParts = legacy[end]!.raw.split(' | ');
      const nextPos = advanceParts(mParts, pos, nextParts);
      if (nextPos < 0) break;
      pos = nextPos;
      end++;
    }
    for (let s = pos; s < mParts.length; s++) {
      const seg = mParts[s]!;
      if (ANY_LABEL.test(seg) || BLOCKS_YES.test(seg) || !!seg.match(BLOCKS_FIELD)) return null;
    }
    mergedAny = true;
    if (blockingRow(c)) {
      const slice = legacy.slice(li, end);
      if (!slice.some(blockingRow)) return null;
      if (nonDismissible(c) && !slice.some(nonDismissible)) return null;
    } else {
      const isGhostable = (row: ReplyFinding, idxInSlice: number) => {
        if (idxInSlice > li && statesNoBlocks(legacy[li]!.raw) && !statesNoBlocks(row.raw) && !isClassAttr(row.raw.trim())) return false;
        if (!hasNoCritSev(row.raw)) return false;
        return RAW_FIXABLE.test(row.raw) || row.raw.split(' | ').some(s => !!isClassAttr(s.trim()));
      };
      for (let k = li; k < end; k++) {
        const row = legacy[k]!;
        if (blockingRow(row)) {
          if (!isGhostable(row, k)) return null;
          ghosts.set(ids[k]!, { label: c.label, raw: c.raw, legacyRank: rank(row.label) ?? 0 });
        }
      }
    }
    li = end;
    ci++;
  }
  if (!mergedAny || li !== legacy.length || ci !== current.length) return null;
  return { ghosts };
}

function matchLegacyFieldBulletSplit(
  reader: string,
  text: string,
  raises: boolean,
  asked: boolean,
  ids: readonly string[],
  lines: readonly MergedLine[],
  current: readonly ReplyFinding[],
): LegacySplitReconciliation | null {
  for (const mode of ['grouped-v1', 'legacy'] as const) {
    const matched = matchLegacyParseMode(reader, text, raises, asked, mode, ids, lines, current);
    if (matched) return matched;
  }
  return null;
}

/**
 * Whether the native voice's FIXABLE raises a finding with its own Severity field to CRITICAL (GST-987): true on the gate class, on any
 * risk reason (security, secret, auth, money, user data), a depth error, a history or floor escalation, and whenever the plan's
 * REVIEW_CLASS or REVIEW_DEPTH reasons cannot be read: only a code or docs plan whose every reason is `runtime=<n>` relaxes it.
 */
export function fixableRaises(planLines?: readonly string[]): boolean {
  const cls = planLines?.map(l => /^REVIEW_CLASS: (\S+)/.exec(l)?.[1]).find(Boolean);
  const reasons = planLines?.map(l => /^REVIEW_DEPTH: .*?\breasons=(\S+)/.exec(l)?.[1]).find(Boolean);
  if (!cls || !reasons) return true;
  return !['code', 'docs'].includes(cls) || !reasons.split(',').every(r => /^runtime=\d+$/.test(r));
}

/**
 * The clean marker each reader's own brief prescribes for a review that found nothing: `NO FINDINGS` alone on a line for the
 * specialists, the batched specialist and the targeted reader (ship/sections/review-army.md, the specialist brief; review/specialists/*.md),
 * the Red Team (its brief in ship/sections/review-army.md) and fix-check (scripts/resolvers/fix-check.ts); the `Recommendation:` line
 * for the outside voice (ship/sections/adversarial.md, the outside prompt); either for the native adversarial voice, whose brief asks
 * for both. A reply with no finding and no marker (a refusal, an empty reply, a reader that never saw the diff) is not a review.
 */
const NO_FINDINGS: [string, RegExp] = ['NO FINDINGS', /^[`*]*NO FINDINGS\.?[`*]*$/];
const RECOMMENDATION: [string, RegExp] = ['Recommendation:', /^[`*]*Recommendation:/i];
const CLEAN_MARKERS: Record<string, Array<[string, RegExp]>> = {
  specialist: [NO_FINDINGS], 'specialist-batched': [NO_FINDINGS], targeted: [NO_FINDINGS], 'red-team': [NO_FINDINGS], 'fix-check': [NO_FINDINGS],
  'adversarial-native': [NO_FINDINGS, RECOMMENDATION], 'outside-voice': [RECOMMENDATION],
};
/** The markers a reader's zero-finding reply may carry; a role outside the brief roles takes either. */
export const cleanMarkers = (reader: string) => CLEAN_MARKERS[roleOf(reader)] ?? [NO_FINDINGS, RECOMMENDATION];
export const hasCleanMarker = (reader: string, output: string) => output.replace(/\r\n/g, '\n').split('\n').some(l => cleanMarkers(reader).some(([, re]) => re.test(l.trim())));

/**
 * collect: hash the raw output, append its findings to merged.jsonl and record both; a reply with no finding and no clean marker records
 * review: false. With unavailable (the outside voice only) the output is its failure text, recorded as missing coverage. With a
 * failed tree check (GST-482: the reply reviewed another checkout, or names none) nothing is merged and the output is no review.
 */
export function collect(ledger: string, reader: string, output: string, mergedFile: string, outputFile?: string, unavailable?: string, tree?: TreeCheck, raises = true, outside?: OutsideProvenance): { sha: string; lines: MergedLine[]; review: boolean; verdict?: VerdictCheck; incompleteInput?: string; returnedRefusal?: { code: 'cyber_policy_refused' | 'review_refused'; reason: string } } {
  const sha = promptHash(output);
  const events = readLedger(ledger);
  const prior = events.filter(e => e.event === 'output' && e.reader === reader).length;
  const wrongTree = !unavailable && tree !== undefined && !tree.ok;
  const inputCheck = unavailable ? { ok: true } : checkRequiredInput(output);
  const explicitIncomplete = !inputCheck.ok && !!inputCheck.explicit;
  const parsedReply = unavailable || wrongTree || explicitIncomplete ? { findings: [] } : parseReply(reader, output, raises, lastRendered(events, reader)?.verdict === 1);
  const policyRefusal = !unavailable && !wrongTree && !explicitIncomplete && parsedReply.findings.length === 0 ? detectReturnedRefusal(output) : null;
  const incomplete = !unavailable && !wrongTree && !inputCheck.ok && !policyRefusal;
  const reply = incomplete ? { findings: [] } : parsedReply;
  let parsedNo = 0, addedNo = 0;
  const lines = reply.findings.map(f => {
    const s = stated(f.raw);
    const id = `${reader}#${prior ? `${prior + 1}.` : ''}${f.synthetic ? `v${++addedNo}` : ++parsedNo}`;
    return { id, reader, label: f.label, ...(s ? { stated: s } : {}), ...(f.summary || summaryCandidate(f.raw) ? { summary_candidate: true as const } : {}), raw: f.raw, output_sha256: sha };
  });
  const review = !unavailable && !wrongTree && !incomplete && !policyRefusal && (lines.length > 0 || hasCleanMarker(reader, output));
  const returnedRefusal = !unavailable && !wrongTree && !incomplete && !review ? policyRefusal ?? undefined : undefined;
  fs.appendFileSync(mergedFile, lines.map(l => JSON.stringify(l) + '\n').join(''), { mode: 0o600 });
  appendEvent(ledger, { event: 'output', reader, sha256: sha, file: outputFile ? path.resolve(outputFile) : null, merged: path.resolve(mergedFile), ids: lines.map(l => l.id), review, ...(unavailable ? { unavailable } : {}), ...(incomplete ? { incomplete_input: inputCheck.reason ?? 'missing required review input' } : {}), ...(returnedRefusal ? { blocked_kind: 'returned_refusal', refusal_code: returnedRefusal.code, refusal_reason: returnedRefusal.reason, review_complete: false, next_action: DEFAULT_BLOCKED_NEXT_ACTION.returned_refusal } : {}), ...(raises ? {} : { fixable_raises: false }),
    ...(tree && !unavailable ? { tree: tree.expected, reported_tree: tree.reported, tree_ok: tree.ok } : {}), ...('verdict' in reply && reply.verdict ? { verdict: reply.verdict } : {}), ...(outside ? { outside } : {}) });
  return { sha, lines, review, ...('verdict' in reply && reply.verdict ? { verdict: reply.verdict } : {}), ...(incomplete ? { incompleteInput: inputCheck.reason ?? 'missing required review input' } : {}), ...(returnedRefusal ? { returnedRefusal } : {}) };
}
/** The outside voice may fail without blocking (ship/sections/adversarial.md): its failure is recorded as unavailable coverage, never as a review. */
export const mayBeUnavailable = (reader: string) => roleOf(reader) === 'outside-voice';
const unavailableOutput = (o: LedgerEvent) => typeof o.unavailable === 'string' && mayBeUnavailable(String(o.reader));
const provenance = (o: LedgerEvent) => (o.outside && typeof o.outside === 'object' ? o.outside as OutsideProvenance : undefined);
/** A collected read by the lane's own family (GST-4140): never outside coverage, so verify fails it. */
const sameFamilyOutput = (o: LedgerEvent) => { const p = provenance(o); return !unavailableOutput(o) && !!p?.native_family && p.native_family !== 'unknown' && p.family !== 'unknown' && p.family === p.native_family; };

/**
 * The outside voice's record for the receipt (GST-4140): its last collected output, a review (completed) or missing coverage
 * (unavailable), with the provider, model and family collect recorded. A review is completed only when its recognized family differs
 * from a recognized native family (unprovenCoverage); any other review is unavailable with the reason, never a completed read the
 * receipt would refuse. undefined when no outside voice output was collected; the plan that skipped it is recorded as skipped by the
 * caller. verify prints it only on a clean ledger.
 */
export function outsideVoiceRecord(ledger: string): OutsideVoiceRecord | undefined {
  const o = readLedger(ledger).filter(e => e.event === 'output' && mayBeUnavailable(String(e.reader)) && (e.review === true || unavailableOutput(e))).at(-1);
  if (!o) return undefined;
  const p = provenance(o);
  const family = p?.family ?? 'unknown';
  const reason = unavailableOutput(o) ? String(o.unavailable) : p?.reported ? unverifiedRead(p.reported) : p ? unprovenCoverage(p) : UNPROVEN_FAMILY;
  return { status: reason ? 'unavailable' : 'completed', provider: p?.provider ?? 'unknown', model: p?.model ?? 'unknown', family,
    ...(p?.native_family ? { native_family: p.native_family } : {}), ...(reason ? { reason } : {}) };
}

export function readJsonl<T>(file: string): T[] {
  return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T);
}

export interface JudgedLine { id: string; severity: string; reason?: string; duplicate_of?: string }
export interface Judgment { ok: boolean; dropped: string[]; downgraded: string[]; unexplained: string[]; invalid: string[]; added: string[]; promoted: string[]; folded: string[]; dismissed: string[] }

/** The lead-judgment rule: every merged finding survives at its severity or above, except a summary candidate lowered with a reason (dismissed); additions and promotions carry a reason. */
export function judge(merged: MergedLine[], judged: JudgedLine[]): Judgment {
  const byId = new Map(judged.map(j => [j.id, j]));
  const mergedIds = new Set(merged.map(m => m.id));
  const res: Judgment = { ok: true, dropped: [], downgraded: [], unexplained: [], invalid: [], added: [], promoted: [], folded: [], dismissed: [] };
  for (const j of judged) if (rank(j.severity) === null) res.invalid.push(j.id);
  for (const m of merged) {
    const j = byId.get(m.id);
    if (!j) { res.dropped.push(m.id); continue; }
    const target = j.duplicate_of ? byId.get(j.duplicate_of) : j;
    // A duplicate folds into a different line that stands on its own; a self-fold, a cycle or a chain keeps no survivor.
    if (!target || (j.duplicate_of && (j.duplicate_of === j.id || target.duplicate_of))) { res.dropped.push(m.id); continue; }
    const from = rank(m.label) ?? 0;
    const to = rank(target.severity);
    if (to === null) continue;
    if (to < from) (!j.duplicate_of && j.reason?.trim() && (m.summary_candidate === true || summaryCandidate(m.raw) || statedLowering(m.reader, m.raw, to)) ? res.dismissed : res.downgraded).push(m.id);
    else if (j.duplicate_of) res.folded.push(m.id);
    else if (to > from) { res.promoted.push(m.id); if (!j.reason?.trim()) res.unexplained.push(m.id); }
  }
  for (const j of judged) if (!mergedIds.has(j.id) && !j.duplicate_of) { res.added.push(j.id); if (!j.reason?.trim()) res.unexplained.push(j.id); }
  res.ok = !res.dropped.length && !res.downgraded.length && !res.unexplained.length && !res.invalid.length;
  return res;
}

/** judge, logged: one judgment event per addition and promotion, then the verdict. */
export function recordJudgment(ledger: string, merged: MergedLine[], judged: JudgedLine[], judgedFile: string, mergedFile: string): Judgment {
  const res = judge(merged, judged);
  const given = new Set(merged.map(m => m.id));
  const absent = collectedIds(readLedger(ledger)).filter(id => !given.has(id));
  if (absent.length) { res.dropped.push(...absent); res.ok = false; }
  const byId = new Map(judged.map(j => [j.id, j]));
  const labels = new Map(merged.map(m => [m.id, m.label]));
  if (res.ok) {
    for (const id of res.added) appendEvent(ledger, { event: 'judgment', kind: 'added', id, to: byId.get(id)!.severity, reason: byId.get(id)!.reason });
    for (const id of res.promoted) appendEvent(ledger, { event: 'judgment', kind: 'promoted', id, from: labels.get(id), to: byId.get(id)!.severity, reason: byId.get(id)!.reason });
    for (const id of res.dismissed) appendEvent(ledger, { event: 'judgment', kind: 'dismissed', id, from: labels.get(id), to: byId.get(id)!.severity, reason: byId.get(id)!.reason });
  }
  appendEvent(ledger, { event: 'judge', ok: res.ok, judged: path.resolve(judgedFile), judged_sha256: promptHash(fs.readFileSync(judgedFile, 'utf8')), merged: path.resolve(mergedFile), merged_ids: merged.map(m => m.id), dropped: res.dropped, downgraded: res.downgraded, unexplained: res.unexplained, invalid: res.invalid, added: res.added.length, promoted: res.promoted.length, folded: res.folded.length, dismissed: res.dismissed.length });
  return res;
}

/** A recorded output's file text while it still hashes to what collect recorded. */
function unchangedOutput(o: LedgerEvent): string | undefined {
  try {
    const text = typeof o.file === 'string' ? fs.readFileSync(o.file, 'utf8') : undefined;
    return text !== undefined && promptHash(text) === o.sha256 ? text : undefined;
  } catch { return undefined; }
}

/** Whether a reply names the tree its render recorded (GST-482), checked on the reply itself, never on an output event's editable fields. */
const treeHolds = (render: LedgerEvent | undefined, reply: string | undefined) => !render || !('tree' in render)
  || (reply !== undefined && checkReviewedTree(reply, typeof render.tree === 'string' ? render.tree : null).ok);

/** One file however its path is spelled, resolving existing ancestor symlinks even before the leaf exists. */
export function canonicalPath(f: string): string {
  const abs = path.resolve(f);
  try { return fs.realpathSync(abs); } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(canonicalPath(parent), path.basename(abs));
  }
}

/** The merged.jsonl path this ledger's collected findings live in, if any output recorded findings. */
export function collectedMergedPath(events: readonly LedgerEvent[]): string | null {
  const hit = events.find(e => e.event === 'output' && Array.isArray(e.ids) && e.ids.length > 0 && typeof e.merged === 'string');
  return hit ? String(hit.merged) : null;
}

/**
 * The blocking findings a run's ledger holds (GST-951): every collected line whose label ranks CRITICAL and whose reader did not state
 * `Blocks: no` (GST-1031: the count keys on Blocks; lead judgment raising such a line above its label counts it), raised to its judged
 * severity when the newest judge accepted a judged set that is unchanged since; lead judgment's additions count and a folded
 * duplicate does not. Every reader counts the same way, whatever it is and whether or not Step 9.4 classified its findings.
 * Each carries its locus (a JSON finding's path:line, else the first path:line its text names, an extensionless bin/ path
 * included) so the summary can find its row.
 * A ledger, merged file or judged set it cannot read, or a judged set changed since judge, throws: the count is never a guess.
 */
export interface LedgerBlocker { id: string; locus: string | null; /** The run-unique `<pass dir>/<id>` a row's ledger_id and a fix trailer name (GST-1168); the caller sets it. */ key?: string }
function lineLocus(raw: string): string | null {
  try {
    const o = JSON.parse(raw);
    if (o && typeof o.path === 'string' && Number.isInteger(o.line)) return `${o.path.replace(/^\.\//, '')}:${o.line}`;
  } catch { /* a prose finding */ }
  return /(?:[\w.-]+\/)+[\w.-]+:\d+|[\w.-]+\.\w+:\d+/.exec(raw)?.[0]?.replace(/^\.\//, '') ?? null;
}
export function ledgerBlockers(ledger: string): LedgerBlocker[] {
  const fail = (why: string): never => { throw new Error(`${ledger}: ${why}`); };
  const read = (file: unknown, what: string): string => {
    try { return fs.readFileSync(String(file), 'utf8'); } catch { return fail(`${what} ${String(file)} is unreadable`); }
  };
  const jsonLines = (text: string, what: string): any[] =>
    text.split('\n').filter(l => l.trim()).map(l => { try { return JSON.parse(l); } catch { return fail(`${what} has a line that is not JSON`); } });
  const events = jsonLines(read(ledger, 'ledger'), 'the ledger') as LedgerEvent[];
  const ranks = new Map<string, number>();
  const unblocking = new Map<string, number>();
  const ghostIds = new Set<string>();
  const raws = new Map<string, string>();
  const readers = new Map<string, string>();
  const loci = new Map<string, string | null>();
  const candidates = new Set<string>();
  const gone = quarantinedIds(events);
  const renders = events.flatMap((e, i) => (e.event === 'rendered' ? [i] : []));
  for (const [oi, o] of events.entries()) {
    if (o.event !== 'output' || !idsOf(o).some(id => !gone.has(id))) continue;
    const lines = jsonLines(read(o.merged, `merged file of ${String(o.reader)}`), String(o.merged)) as MergedLine[];
    const oIds = idsOf(o);
    const reader = String(o.reader);
    const renderIdx = renders.filter(ri => ri < oi && String(events[ri]!.reader) === reader).at(-1);
    const render = renderIdx !== undefined ? events[renderIdx] : undefined;
    const text = unchangedOutput(o);
    let ghosts: LegacySplitReconciliation['ghosts'] | undefined;
    if (text !== undefined) {
      const asked = render?.verdict === 1;
      const raises = o.fixable_raises !== false;
      const current = parseReplyWithMode(reader, text, raises, asked, 'current').findings;
      const exactCurrent = current.length === oIds.length && oIds.every((id, k) => {
        const m = lines.find(l => l.id === id);
        const c = current[k]!;
        return !!m && m.reader === reader && c.label === m.label && c.raw === m.raw
          && !!(c.summary || summaryCandidate(m.raw)) === (m.summary_candidate === true);
      });
      if (!exactCurrent) {
        ghosts = matchLegacyFieldBulletSplit(reader, text, raises, asked, oIds, lines, current)?.ghosts;
      }
    }
    for (const id of oIds.filter(id => !gone.has(id))) {
      const line = lines.find(l => l.id === id) ?? fail(`collected id ${id} is missing from ${String(o.merged)}`);
      const ghost = ghosts?.get(id);
      if (ghost) {
        ranks.set(id, rank(ghost.label) ?? 0);
        unblocking.set(id, ghost.legacyRank);
        ghostIds.add(id);
        raws.set(id, ghost.raw);
        readers.set(id, reader);
        loci.set(id, lineLocus(ghost.raw));
        continue;
      }
      ranks.set(id, rank(line.label) ?? 0);
      if (statesNoBlocks(line.raw)) unblocking.set(id, rank(line.label) ?? 0);
      raws.set(id, line.raw);
      if (line.summary_candidate === true) candidates.add(id);
      readers.set(id, reader);
      loci.set(id, lineLocus(line.raw));
    }
  }
  const verdict = [...events].reverse().find(e => e.event === 'judge');
  if (verdict?.ok === true) {
    const text = read(verdict.judged, 'judged set');
    if (promptHash(text) !== verdict.judged_sha256) fail(`judged set ${String(verdict.judged)} changed since judge`);
    const judgedRows = jsonLines(text, String(verdict.judged)) as JudgedLine[];
    const dupTarget = new Map<string, string>();
    for (const j of judgedRows) if (j.duplicate_of) dupTarget.set(j.id, j.duplicate_of);
    const rootTarget = (id: string) => {
      let cur = id;
      const seen = new Set<string>([cur]);
      while (dupTarget.has(cur)) {
        const next = dupTarget.get(cur)!;
        if (seen.has(next)) break;
        seen.add(next);
        cur = next;
      }
      return cur;
    };
    for (const j of judgedRows) {
      if (j.duplicate_of) {
        const srcRank = ranks.get(j.id) ?? 0;
        if (!ghostIds.has(j.id) && srcRank >= 4 && !(srcRank <= (unblocking.get(j.id) ?? -1))) {
          const dst = rootTarget(j.duplicate_of);
          if (ghostIds.has(dst)) {
            unblocking.delete(dst);
            ranks.set(dst, Math.max(ranks.get(dst) ?? 0, srcRank));
            if (loci.get(j.id)) loci.set(dst, loci.get(j.id)!);
          }
        }
        ranks.delete(j.id);
        continue;
      }
      const jRank = rank(j.severity) ?? 0;
      if (ghostIds.has(j.id) && !!j.reason?.trim() && jRank >= 4) unblocking.delete(j.id);
      const dismissed = !!j.reason?.trim() && (candidates.has(j.id) || summaryCandidate(raws.get(j.id) ?? '') || statedLowering(readers.get(j.id) ?? '', raws.get(j.id) ?? '', jRank));
      ranks.set(j.id, dismissed ? jRank : Math.max(ranks.get(j.id) ?? 0, jRank));
      if (!loci.has(j.id)) loci.set(j.id, lineLocus(j.reason ?? ''));
    }
  }
  return [...ranks].filter(([id, r]) => r >= 4 && !(r <= (unblocking.get(id) ?? -1))).map(([id]) => ({ id, locus: loci.get(id) ?? null }));
}

/**
 * Whether a recorded output was a review: its unchanged reply names its render's tree, and it has findings or carries the reader's
 * clean marker, so a ledger written before collect recorded the field is judged by the same rule; with no readable file, collect's own
 * review field.
 */
function reviewed(o: LedgerEvent, render?: LedgerEvent): boolean {
  if (o.tree_ok === false || typeof o.incomplete_input === 'string' || unavailableOutput(o)) return false;
  const text = unchangedOutput(o);
  if (!treeHolds(render, text)) return false;
  if (text !== undefined && !checkRequiredInput(text).ok) return false;
  if (Array.isArray(o.ids) && o.ids.length) return true;
  if (text !== undefined) return hasCleanMarker(String(o.reader), text) && !detectReturnedRefusal(text);
  return o.review === true && o.blocked_kind !== 'returned_refusal';
}

/** Every id collect recorded, in order. */
const idsOf = (e: LedgerEvent) => (Array.isArray(e.ids) ? (e.ids as string[]) : []);
/** Ids a fetch violation quarantined (lib/review-sweep.ts): they left merged.jsonl and no consumer of the ledger counts them. */
export const quarantinedIds = (events: LedgerEvent[]) => new Set(events.filter(e => e.event === 'quarantined').flatMap(idsOf));
/** Ids collect recorded, less the quarantined ones. */
const collectedIds = (events: LedgerEvent[]) => {
  const gone = quarantinedIds(events);
  return events.filter(e => e.event === 'output').flatMap(idsOf).filter(id => !gone.has(id));
};

export interface VerifyRow { kind: 'BRIEF' | 'OUTPUT' | 'JUDGE' | 'FETCH' | 'VERDICT' | 'SLICE' | 'OUTSIDE'; reader: string; status: string; detail: string }

type Episode = { at: number; next: number; reader: string; label: string };
const sliceSuffix = (reader: string) => { const k = reader.indexOf('#'); return k >= 0 ? reader.slice(k) : ''; };
export function renderTreeSha(e: LedgerEvent | undefined): string | undefined {
  if (typeof e?.tree !== 'string') return undefined;
  const m = /^([0-9a-f]{40,64})(?:\s|$)/i.exec(e.tree.trim());
  return m ? m[1]!.toLowerCase() : undefined;
}
function compatibleTrees(a: LedgerEvent | undefined, b: LedgerEvent | undefined): boolean {
  const ta = renderTreeSha(a), tb = renderTreeSha(b);
  return !ta || !tb || ta === tb;
}

/** Unique recorded render tree strings from verified BRIEF MATCH episodes (preserving episode @N labels). */
export function matchedEpisodeTrees(events: readonly LedgerEvent[], rows: readonly VerifyRow[]): string[] {
  const renders = events.flatMap((e, i) => (e.event === 'rendered' ? [i] : []));
  const byLabel = new Map<string, LedgerEvent>();
  const counts = new Map<string, number>();
  for (const at of renders) {
    const r = events[at]!;
    const reader = String(r.reader);
    const nth = (counts.get(reader) ?? 0) + 1;
    counts.set(reader, nth);
    byLabel.set(nth > 1 ? `${reader}@${nth}` : reader, r);
  }
  const trees = new Set<string>();
  for (const row of rows) {
    if (row.kind !== 'BRIEF' || row.status !== 'MATCH') continue;
    const tree = byLabel.get(row.reader)?.tree;
    if (typeof tree === 'string' && renderTreeSha(byLabel.get(row.reader))) trees.add(tree.trim());
  }
  return [...trees];
}

/** Whether any verified BRIEF MATCH episode in events/rows was rendered for the exact target tree SHA (never stripping @N episode suffixes). */
export function hasMatchedEpisodeAtTree(events: readonly LedgerEvent[], rows: readonly VerifyRow[], treeSha: string): boolean {
  const want = treeSha.toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(want)) return false;
  return matchedEpisodeTrees(events, rows).some(t => /^([0-9a-f]{40,64})(?:\s|$)/i.exec(t)?.[1]?.toLowerCase() === want);
}

/** Completed clean episodes and episodes superseded by a later clean retry reader (explicit retry_of chain, or a later clean outside-voice on the same slice). */
function analyzeCleanEpisodes(events: LedgerEvent[], episodes: Episode[]): { cleanAt: Set<number>; retriedClean: Set<number> } {
  const cleanAt = new Set<number>();
  const retryOf = new Map<string, string>();
  for (const q of episodes) {
    const qr = events[q.at]!;
    if (typeof qr.retry_of === 'string' && qr.retry_of.trim()) retryOf.set(q.reader, qr.retry_of.trim());
    const inside = events.map((e, i) => ({ e, i })).filter(({ e, i }) => i > q.at && i < q.next && e.reader === q.reader);
    if (inside.some(({ e }) => e.event === 'quarantined')) continue;
    const lastMatch = [...inside.filter(({ e }) => e.event === 'sent')].reverse().find(({ e }) => e.sha256 === qr.sha256);
    if (lastMatch && inside.some(({ e, i }) => e.event === 'output' && i > lastMatch.i && reviewed(e, qr))) cleanAt.add(q.at);
  }
  const chainsTo = (candidate: string, target: string): boolean => {
    const seen = new Set<string>();
    for (let cur: string | undefined = candidate; cur && !seen.has(cur); cur = retryOf.get(cur)) {
      seen.add(cur);
      if (retryOf.get(cur) === target) return true;
    }
    return false;
  };
  const retriedClean = new Set<number>();
  for (const p of episodes) {
    const role = roleOf(p.reader), suffix = sliceSuffix(p.reader);
    const hasRetry = episodes.some(q => q.at > p.at && q.reader !== p.reader && cleanAt.has(q.at)
      && compatibleTrees(events[p.at], events[q.at])
      && (chainsTo(q.reader, p.reader) || (role === 'outside-voice' && roleOf(q.reader) === 'outside-voice' && sliceSuffix(q.reader) === suffix)));
    if (hasRetry) retriedClean.add(p.at);
  }
  return { cleanAt, retriedClean };
}

function outputRefusal(reader: string, o: LedgerEvent, text: string | undefined, explicitIncomplete: boolean, render?: LedgerEvent): { code: 'cyber_policy_refused' | 'review_refused'; reason: string } | null {
  if (explicitIncomplete) return null;
  if (text !== undefined) {
    if (parseReply(reader, text, o.fixable_raises !== false, render?.verdict === 1).findings.length > 0) return null;
    return detectReturnedRefusal(text);
  }
  if (typeof o.incomplete_input === 'string') return null;
  if (o.blocked_kind === 'returned_refusal' && typeof o.refusal_reason === 'string') {
    return { code: o.refusal_code === 'cyber_policy_refused' ? 'cyber_policy_refused' : 'review_refused', reason: o.refusal_reason };
  }
  return null;
}

/** Replay every check from a finished run's ledger: briefs dispatched as rendered, outputs merged as returned, judgment without loss. */
export function verify(ledger: string): { rows: VerifyRow[]; clean: boolean; briefs: number; voided: number; unavailable: number; cancelled: number; blocked: ReviewBlockedRecord[]; verdicts: { asked: number; agree: number } } {
  const events = readLedger(ledger);
  const rows: VerifyRow[] = [];
  const verdicts: VerifyRow[] = [];
  const blocked: ReviewBlockedRecord[] = [];
  const short = (s: unknown) => (typeof s === 'string' ? s.slice(0, 12) : '-');
  // Each render opens one dispatch of its reader (a pass); its sends and outputs run until that reader's next render.
  const renders = events.flatMap((e, i) => (e.event === 'rendered' ? [i] : []));
  const episodes: Episode[] = renders.map((at, n) => {
    const reader = String(events[at]!.reader);
    const next = renders.slice(n + 1).find(j => events[j]!.reader === reader) ?? events.length;
    const nth = renders.slice(0, n + 1).filter(j => events[j]!.reader === reader).length;
    return { at, next, reader, label: nth > 1 ? `${reader}@${nth}` : reader };
  });
  const { cleanAt, retriedClean } = analyzeCleanEpisodes(events, episodes);
  let voided = 0, cancelled = 0;
  const differs: string[] = [];
  for (const p of episodes) {
    const r = events[p.at]!;
    const inside = events.map((e, i) => ({ e, i })).filter(({ e, i }) => i > p.at && i < p.next && e.reader === p.reader);
    const sent = inside.filter(({ e }) => e.event === 'sent');
    // A later render into the same path overwrote this one's file by design; only the newest render of a path can check it.
    const overwritten = renders.some(j => j > p.at && events[j]!.file === r.file);
    let fileNow = '';
    try { fileNow = !overwritten && typeof r.file === 'string' && fs.existsSync(r.file) ? promptHash(fs.readFileSync(r.file, 'utf8')) : ''; } catch { /* unreadable */ }
    // A mismatched send is void when the reader was re-sent byte-exact before anything was collected from it.
    let mismatched = 0, epVoided = 0;
    for (const s of sent.filter(({ e }) => e.sha256 !== r.sha256)) {
      const after = inside.find(({ e, i }) => i > s.i && (e.event === 'output' || (e.event === 'sent' && e.sha256 === r.sha256)));
      if (after?.e.event === 'sent') epVoided++; else mismatched++;
    }
    voided += epVoided;
    const lastMatch = [...sent].reverse().find(({ e }) => e.sha256 === r.sha256);
    const outputs = lastMatch ? inside.filter(({ e, i }) => e.event === 'output' && i > lastMatch.i) : [];
    const collected = outputs.some(({ e }) => reviewed(e, r));
    const unavailable = !collected && outputs.some(({ e }) => unavailableOutput(e));
    const refusalRetried = !collected && !unavailable && retriedClean.has(p.at) && outputs.some(({ e }) => {
      const txt = unchangedOutput(e);
      const ic = txt !== undefined ? checkRequiredInput(txt) : { ok: true };
      return !!outputRefusal(p.reader, e, txt, !ic.ok && !!ic.explicit, r);
    });
    const firstBlocked = inside.find(({ e }) => e.event === 'blocked' && e.kind === 'pre_dispatch_incompatible' && typeof e.reason === 'string' && e.reason.trim().length > 0 && e.brief_sha === r.sha256);
    const blockedValid = firstBlocked !== undefined && !inside.some(({ e, i }) => i < firstBlocked.i && (e.event === 'sent' || e.event === 'output' || e.event === 'quarantined' || e.event === 'cancelled'));
    const lateAfterBlocked = blockedValid && inside.some(({ e, i }) => i > firstBlocked!.i && (e.event === 'sent' || e.event === 'output'));
    const firstCancel = inside.find(({ e }) => e.event === 'cancelled' && typeof e.reason === 'string' && e.reason.trim().length > 0 && e.rendered === r.sha256);
    const cancelValid = !blockedValid && firstCancel !== undefined && !inside.some(({ e, i }) => i < firstCancel.i && (e.event === 'output' || e.event === 'quarantined' || e.event === 'blocked'));
    const lateAfterCancel = cancelValid && inside.some(({ e, i }) => i > firstCancel!.i && (e.event === 'sent' || e.event === 'output'));
    const blockedSupersededClean = blockedValid && !lateAfterBlocked
      && episodes.some(q => q.at > p.at && q.reader === p.reader && cleanAt.has(q.at) && compatibleTrees(r, events[q.at]));
    const status = mismatched ? 'MISMATCH'
      : blockedValid ? (blockedSupersededClean ? 'SUPERSEDED' : 'BLOCKED')
      : cancelValid ? (lateAfterCancel ? 'CANCELLED' : (p.next < events.length ? 'SUPERSEDED' : 'CANCELLED'))
      : collected ? 'MATCH'
      : refusalRetried ? 'SUPERSEDED'
      : unavailable ? 'UNAVAILABLE'
      : !sent.length ? 'NOT_SENT'
      : 'NOT_COLLECTED';
    const payload = r.payload as { file?: unknown; sha256?: unknown } | undefined;
    let payloadNow: string | null = null;
    if (!overwritten && payload && typeof payload.file === 'string') { try { payloadNow = createHash('sha256').update(fs.readFileSync(payload.file)).digest('hex'); } catch { payloadNow = ''; } }
    const tampered = (fileNow && fileNow !== r.sha256 ? ' file_changed_since_render' : '') + (payloadNow !== null && payloadNow !== payload!.sha256 ? ' payload_changed_since_render' : '');
    // A fetch violation quarantined this dispatch; it counts only once a later render of the same reader replaced it.
    const quarantine = inside.some(({ e }) => e.event === 'quarantined') ? (p.next < events.length ? 'SUPERSEDED' : 'QUARANTINED') : null;
    const finalStatus = quarantine ?? (tampered ? 'MISMATCH' : status);
    const cancelDetail = cancelValid && !quarantine && !tampered && !mismatched
      ? `${finalStatus === 'SUPERSEDED' ? ' cancelled' : ''} reason=${JSON.stringify(String(firstCancel!.e.reason).trim())}${lateAfterCancel ? ' late_after_cancel' : ''}`
      : '';
    if (cancelDetail) cancelled++;
    let blockedDetail = '';
    if (blockedValid && !quarantine && !tampered && !mismatched) {
      const b = firstBlocked!.e;
      const rec: ReviewBlockedRecord = {
        kind: 'pre_dispatch_incompatible',
        reader: p.reader,
        role: roleOf(p.reader),
        pass: typeof b.pass === 'string' && b.pass.trim() ? b.pass.trim() : (typeof r.pass === 'string' && r.pass.trim() ? r.pass.trim() : 'none'),
        brief_sha: String(r.sha256),
        reason: String(b.reason).trim(),
        review_complete: false,
        next_action: typeof b.next_action === 'string' && b.next_action.trim() ? b.next_action.trim() : DEFAULT_BLOCKED_NEXT_ACTION.pre_dispatch_incompatible,
        ...(renderTreeSha(r) ? { tree: renderTreeSha(r) } : {}),
      };
      if (finalStatus !== 'SUPERSEDED') blocked.push(rec);
      blockedDetail = `${finalStatus === 'SUPERSEDED' ? ' blocked' : ''} kind=${rec.kind} review_complete=false next_action=${rec.next_action} reason=${JSON.stringify(rec.reason)}${lateAfterBlocked ? ' late_after_blocked' : ''}`;
    }
    rows.push({ kind: 'BRIEF', reader: p.label, status: finalStatus, detail: `rendered=${short(r.sha256)} sent=${sent.map(({ e }) => short(e.sha256)).join(',') || '-'}${epVoided ? ` voided=${epVoided}` : ''}${!cancelValid && !blockedValid && outputs.length && !collected && !unavailable ? ' not_reviewed' : ''}${cancelDetail}${blockedDetail}${tampered}${quarantine ? ' quarantined' : ''}` });
  }
  for (const [i, o] of events.entries()) {
    if (o.event !== 'output') continue;
    const reader = String(o.reader);
    const p = episodes.find(q => q.reader === reader && q.at < i && i < q.next);
    if (p && events.slice(i + 1, p.next).some(e => e.event === 'quarantined' && e.reader === reader)) {
      rows.push({ kind: 'OUTPUT', reader: p.label, status: p.next < events.length ? 'SUPERSEDED' : 'QUARANTINED', detail: `sha=${short(o.sha256)} findings=${idsOf(o).length} quarantined` });
      continue;
    }
    let status = 'MATCH';
    const notes: string[] = [];
    const epBefore = p ? events.slice(p.at + 1, i).filter(e => e.reader === reader) : [];
    const lastSent = epBefore.filter(e => e.event === 'sent').at(-1);
    const blockedIdx = p ? epBefore.findIndex(e => e.event === 'blocked' && e.kind === 'pre_dispatch_incompatible' && typeof e.reason === 'string' && e.reason.trim().length > 0 && e.brief_sha === events[p.at]!.sha256) : -1;
    const blockedBefore = blockedIdx >= 0 && !epBefore.slice(0, blockedIdx).some(e => e.event === 'sent' || e.event === 'output' || e.event === 'quarantined' || e.event === 'cancelled');
    const cancelIdx = p ? epBefore.findIndex(e => e.event === 'cancelled' && typeof e.reason === 'string' && e.reason.trim().length > 0 && e.rendered === events[p.at]!.sha256) : -1;
    const cancelledBefore = !blockedBefore && cancelIdx >= 0 && !epBefore.slice(0, cancelIdx).some(e => e.event === 'output' || e.event === 'quarantined');
    if (!p) { status = 'MISMATCH'; notes.push('brief_not_rendered'); }
    else if (blockedBefore) { status = 'MISMATCH'; notes.push('output_after_blocked'); }
    else if (cancelledBefore) { status = 'MISMATCH'; notes.push('output_after_cancel'); }
    else if (!lastSent || lastSent.sha256 !== events[p.at]!.sha256) { status = 'MISMATCH'; notes.push('brief_not_sent_verbatim'); }
    let text: string | undefined;
    try { text = typeof o.file === 'string' ? fs.readFileSync(o.file, 'utf8') : undefined; } catch { /* missing or unreadable */ }
    const render = p ? events[p.at]! : undefined;
    if (text !== undefined && promptHash(text) !== o.sha256) { status = 'MISMATCH'; notes.push('output_file_changed'); }
    const ids = Array.isArray(o.ids) ? (o.ids as string[]) : [];
    let lines: MergedLine[] = [];
    try { lines = typeof o.merged === 'string' ? readJsonl<MergedLine>(o.merged).filter(l => ids.includes(l.id)) : []; } catch { notes.push('merged_unreadable'); status = 'MISMATCH'; }
    if (lines.length !== ids.length) { status = 'MISMATCH'; notes.push(`merged_lines=${lines.length}/${ids.length}`); }
    if (lines.some(l => l.output_sha256 !== o.sha256)) { status = 'MISMATCH'; notes.push('merged_line_from_other_output'); }
    // Each merged row must be the finding collect parses at that id's index from the unchanged output, its reader, label and raw text byte for byte.
    if (text === undefined) {
      status = 'MISMATCH';
      notes.push(typeof o.file === 'string' ? 'output_file_missing' : 'output_file_unrecorded');
      differs.push(...ids);
    } else if (promptHash(text) === o.sha256) {
      const asked = render?.verdict === 1;
      const raises = o.fixable_raises !== false;
      const reply = parseReply(reader, text, raises, asked);
      const parsed = reply.findings;
      const off = ids.filter((id, k) => { const m = lines.find(l => l.id === id); return !m || m.reader !== reader || parsed[k]?.label !== m.label || parsed[k]?.raw !== m.raw
        || !!(parsed[k]!.summary || summaryCandidate(m.raw)) !== (m.summary_candidate === true); });
      if (reply.verdict) verdicts.push({ kind: 'VERDICT', reader: p?.label ?? reader, status: reply.verdict.state === 'valid' ? (reply.verdict.agrees ? 'AGREES' : 'DISAGREES') : reply.verdict.state.toUpperCase(),
        detail: `declared=${reply.verdict.declared ?? reply.verdict.state} parsed=${reply.verdict.parsed}${reply.verdict.why ? ` why=${JSON.stringify(reply.verdict.why)}` : ''}` });
      if (unavailableOutput(o) && parsed.length) { status = 'MISMATCH'; notes.push('unavailable_output_has_findings'); }
      else if (!unavailableOutput(o)) {
        const legacySplit = (off.length || parsed.length !== ids.length)
          ? matchLegacyFieldBulletSplit(reader, text, raises, asked, ids, lines, parsed)
          : null;
        if (!legacySplit) {
          if (off.length) { status = 'MISMATCH'; notes.push(`merged_line_differs=${JSON.stringify(off)}`); differs.push(...off); }
          const inputCheck = checkRequiredInput(text);
          // A reply collect refused for its tree or missing required input records no ids whatever it holds; the refusal is re-derived from the reply.
          if (parsed.length !== ids.length && !(o.tree_ok === false && !ids.length && !treeHolds(render, text)) && !(!inputCheck.ok && !ids.length)) { status = 'MISMATCH'; notes.push(`merged_count_differs=${parsed.length}/${ids.length}`); }
        }
      }
    }
    if (status === 'MATCH' && !reviewed(o, render)) {
      // A non-review the same dispatch later replaced with a review (the brief re-sent verbatim, then answered) is void, counted like a voided send.
      const later = p ? events.slice(i + 1, p.next) : [];
      const review = later.findIndex(e => e.event === 'output' && e.reader === reader && reviewed(e, render));
      const replaced = review > 0 && later.slice(0, review).some(e => e.event === 'sent' && e.reader === reader && e.sha256 === events[p!.at]!.sha256);
      const inputCheck = text !== undefined ? checkRequiredInput(text) : { ok: true };
      const explicitIncomplete = !inputCheck.ok && !!inputCheck.explicit;
      const refusal = outputRefusal(reader, o, text, explicitIncomplete, render);
      const treeMissingOrOk = treeHolds(render, text) || (text !== undefined && checkReviewedTree(text, typeof render?.tree === 'string' ? render.tree : null).reported === 'none');
      if (unavailableOutput(o)) { status = 'UNAVAILABLE'; notes.push(`reason=${JSON.stringify(o.unavailable)}`); }
      else if (replaced) { status = 'VOIDED'; voided++; notes.push('replaced_by_a_review'); }
      else if (refusal && p && retriedClean.has(p.at)) { status = 'VOIDED'; voided++; notes.push('replaced_by_retry'); }
      else if (explicitIncomplete) { status = 'NOT_REVIEWED'; notes.push(`missing_required_input=${JSON.stringify(inputCheck.reason)}`); }
      else if (refusal && treeMissingOrOk && o.tree_ok !== false) {
        const nextAction = typeof o.next_action === 'string' && o.next_action.trim() ? o.next_action.trim() : DEFAULT_BLOCKED_NEXT_ACTION.returned_refusal;
        const rec: ReviewBlockedRecord = {
          kind: 'returned_refusal',
          reader,
          role: roleOf(reader),
          pass: typeof render?.pass === 'string' && render.pass.trim() ? render.pass.trim() : 'none',
          brief_sha: typeof render?.sha256 === 'string' ? render.sha256 : 'none',
          reason: refusal.reason,
          review_complete: false,
          next_action: nextAction,
          ...(renderTreeSha(render) ? { tree: renderTreeSha(render) } : {}),
          code: refusal.code,
        };
        blocked.push(rec);
        status = 'NOT_REVIEWED';
        notes.push('no_finding_no_clean_marker', `kind=${rec.kind}`, 'review_complete=false', `next_action=${rec.next_action}`, `reason=${JSON.stringify(rec.reason)}`);
      }
      else if (o.tree_ok === false || !treeHolds(render, text)) { status = 'NOT_REVIEWED'; notes.push(`wrong_tree reported=${JSON.stringify(o.reported_tree)} expected=${JSON.stringify(o.tree)}`); }
      else if (typeof o.incomplete_input === 'string' || !inputCheck.ok) { status = 'NOT_REVIEWED'; notes.push(`missing_required_input=${JSON.stringify(!inputCheck.ok ? inputCheck.reason : o.incomplete_input)}`); }
      else { status = 'NOT_REVIEWED'; notes.push('no_finding_no_clean_marker'); }
    }
    rows.push({ kind: 'OUTPUT', reader: p?.label ?? reader, status, detail: `sha=${short(o.sha256)} findings=${ids.length}${notes.length ? ' ' + notes.join(' ') : ''}` });
  }
  const lastJudge = events.map(e => e.event).lastIndexOf('judge');
  if (lastJudge >= 0) {
    const v = events[lastJudge]!;
    const notes: string[] = [];
    const late = events.slice(lastJudge + 1).filter(e => e.event === 'output').map(e => String(e.reader));
    if (late.length) notes.push(`output_after_judge=${late.join(',')}`);
    const judgedIds = new Set(Array.isArray(v.merged_ids) ? (v.merged_ids as string[]) : []);
    const missing = collectedIds(events.slice(0, lastJudge)).filter(id => !judgedIds.has(id));
    if (missing.length) notes.push(`merged_ids_missing=${missing.join(',')}`);
    // The judged set must come from the merged file collect wrote, holding only rows collect recorded.
    const outputs = events.slice(0, lastJudge).filter(e => e.event === 'output' && Array.isArray(e.ids) && e.ids.length);
    if (outputs.some(e => typeof e.merged !== 'string' || canonicalPath(e.merged) !== canonicalPath(String(v.merged)))) notes.push('judge_merged_not_collected');
    let rerun: Judgment | null = null;
    try {
      const judgedText = fs.readFileSync(String(v.judged), 'utf8');
      if (promptHash(judgedText) !== v.judged_sha256) notes.push('judged_changed_since_judge');
      const merged = readJsonl<MergedLine>(String(v.merged));
      const collected = new Set(collectedIds(events.slice(0, lastJudge)));
      const extra = merged.filter(m => !collected.has(m.id)).map(m => m.id);
      if (extra.length) notes.push(`merged_rows_not_collected=${JSON.stringify(extra)}`);
      rerun = judge(merged, readJsonl<JudgedLine>(String(v.judged)));
    } catch { notes.push('judged_or_merged_unreadable'); }
    if (rerun && !rerun.ok) notes.push(`rerun_rejects dropped=${JSON.stringify(rerun.dropped)} downgraded=${JSON.stringify(rerun.downgraded)}`);
    const forged = differs.filter(id => judgedIds.has(id));
    if (forged.length) notes.push(`merged_line_differs=${JSON.stringify(forged)}`);
    const status = !v.ok ? 'REJECTED' : notes.length ? 'MISMATCH' : 'OK';
    rows.push({ kind: 'JUDGE', reader: '-', status, detail: `dropped=${JSON.stringify(v.dropped)} downgraded=${JSON.stringify(v.downgraded)} added=${v.added} promoted=${v.promoted} folded=${v.folded}${v.dismissed ? ` dismissed=${v.dismissed}` : ''}${notes.length ? ' ' + notes.join(' ') : ''}` });
  } else if (events.some(e => e.event === 'output')) rows.push({ kind: 'JUDGE', reader: '-', status: 'MISSING', detail: 'outputs were collected but no judged set was checked' });
  // Each stage sweep's verdict; a violation stays open until a later attempt of the same stage swept clean or partial.
  const sweeps = events.filter(e => e.event === 'fetch-sweep');
  for (const s of sweeps) {
    const resolved = s.verdict === 'violation' && sweeps.some(t => t.pass === s.pass && t.stage === s.stage && Number(t.attempt) > Number(s.attempt) && t.verdict !== 'violation');
    const found = Array.isArray(s.found) ? (s.found as Array<{ path: string }>) : [];
    rows.push({ kind: 'FETCH', reader: `${String(s.pass)}/${String(s.stage)}#${String(s.attempt)}`, status: s.verdict === 'violation' ? (resolved ? 'RESOLVED' : 'VIOLATION') : String(s.verdict).toUpperCase(), detail: `found=${found.length}${found.length ? ` paths=${JSON.stringify(found.map(x => x.path))}` : ''}${s.partial ? ` partial=${JSON.stringify(s.partial)}` : ''}` });
  }
  for (const o of events.filter(e => e.event === 'output' && sameFamilyOutput(e))) {
    const p = provenance(o)!;
    rows.push({ kind: 'OUTSIDE', reader: String(o.reader), status: 'SAME_FAMILY', detail: `model=${p.model} family=${p.family} native_family=${p.native_family} (a same-family read is never outside coverage)` });
  }
  const clean = episodes.length > 0 && blocked.length === 0 && rows.every(r => ['MATCH', 'OK', 'VOIDED', 'UNAVAILABLE', 'SUPERSEDED', 'CLEAN', 'PARTIAL', 'RESOLVED'].includes(r.status));
  rows.push(...verdicts);
  return { rows, clean, briefs: episodes.length, voided, unavailable: rows.filter(r => r.kind === 'BRIEF' && r.status === 'UNAVAILABLE').length, cancelled, blocked,
    verdicts: { asked: verdicts.length, agree: verdicts.filter(r => r.status === 'AGREES').length } };
}

/** All active blocked review records (pre_dispatch_incompatible or unreplaced returned_refusal) from a ledger, newest per reader in order. */
export function activeBlockedFromLedger(ledger: string): ReviewBlockedRecord[] {
  const byReader = new Map<string, ReviewBlockedRecord>();
  for (const rec of verify(ledger).blocked) {
    byReader.delete(rec.reader);
    byReader.set(rec.reader, rec);
  }
  return [...byReader.values()];
}

/** Latest active blocked review record (pre_dispatch_incompatible or unreplaced returned_refusal) from a ledger. */
export function latestBlockedFromLedger(ledger: string): ReviewBlockedRecord | null {
  return activeBlockedFromLedger(ledger).at(-1) ?? null;
}
