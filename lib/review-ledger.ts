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
import { findingBlocks, hasGateTag, hasInvalidSeverity, isAuthorizedNonBlockingNote, isCatastrophicOrOneWayFinding, isCriticalFinding, isEnforcedGateFinding, isGateFinding, isProtectedBlocker, isRank4Severity, isReopenedFinding, MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES } from './review-finding-state';
import { parsePassQualifiedLedgerId } from './review-ledger-id';
import { isSecurityFinding, isSecurityRaiser } from './security-findings';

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
  const k = label.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return Object.hasOwn(RANKS, k) ? RANKS[k]! : null;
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
 * one with no Blocks: no, no Severity field or only a FIXABLE field stays CRITICAL. fixableRaises false (a code or docs review with no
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
const bulletKeyOf = (t: string): string | null => {
  const m = KEY_BULLET.exec(t);
  if (!m) return null;
  const key = (m[1] ?? m[2]!).trim().toLowerCase().replace(/\s+/g, ' ');
  return rank(key) === null ? key : null;
};

type GroupMode = 'none' | 'bullets' | 'attrs';
const STANDALONE_ATTR = /^(?:\*\*([A-Za-z][A-Za-z ]{0,24})(?::\*\*|\*\*:)|([A-Za-z][A-Za-z ]{0,24}):)(?:\s+(.*))?$/;
const STANDALONE_CLASS_KEYS = new Set(['classification', 'category', 'class']);
const STANDALONE_CLASS_VALUE = /^(?:\*\*|`)?(?:FIXABLE|INVESTIGATE|SUGGESTION|NIT|NOTE)(?:\*\*|`)?(?:\s*\([^()\r\n]{1,40}\))?\.?$/i;
const STANDALONE_FIELD_BUCKET = new Map<string, string>([
  ['location', 'location'], ['file', 'location'],
  ['description', 'description'], ['problem', 'description'],
  ['impact', 'impact'],
  ['evidence', 'evidence'],
  ['fix', 'fix'], ['recommendation', 'fix'],
]);
const TRAILING_FIELD_BUCKETS = new Set(['fix', 'evidence', 'impact']);
const PATH_LOCUS_ALL = new RegExp(PATH_LOCUS.source, 'g');
const MD_LINK_LOCUS = /\[[^\]\r\n]{1,200}\]\(([^)\s\r\n]{1,300})\)/g;
const NON_REPO_TARGET = /^(?:\/|[a-z][a-z0-9+.-]*:)|(?:^|\/)\.\.(?:\/|$)/i;

const linePathLoci = (t: string): string[] => {
  const norm = t.replace(MD_LINK_LOCUS, (full, target: string) => {
    const tLocus = PATH_LOCUS.exec(target)?.[0]?.replace(/^\.\//, '');
    if (!tLocus) return full;
    const lLoci = [...full.slice(1, full.indexOf('](')).matchAll(PATH_LOCUS_ALL)].map(m => m[0].replace(/^\.\//, ''));
    if (!lLoci.every(l => l === tLocus || tLocus.endsWith(`/${l}`))) return full;
    if (!NON_REPO_TARGET.test(target)) return ` ${tLocus} `;
    return lLoci.length > 0 ? ` ${lLoci.reduce((a, b) => (b.length > a.length ? b : a))} ` : full;
  });
  return [...new Set([...norm.matchAll(PATH_LOCUS_ALL)].map(m => m[0].replace(/^\.\//, '')))];
};

type StandaloneAttr =
  | { kind: 'class'; t: string }
  | { kind: 'field'; bucket: string; locus: string | null; wrappable: boolean; t: string };

const classifyStandaloneAttr = (raw: string, inFence: number): StandaloneAttr | null => {
  if (inFence) return null;
  const t = raw.trim();
  if (!t || raw !== raw.trimStart() || LIST_ITEM.test(t) || HEADING.test(t) || /^Recommendation:/i.test(t)) return null;
  const m = STANDALONE_ATTR.exec(t);
  if (!m) return null;
  const key = (m[1] ?? m[2]!).trim().toLowerCase().replace(/\s+/g, ' ');
  const value = (m[3] ?? '').trim();
  if (!value || rank(key) !== null) return null;
  if (STANDALONE_CLASS_KEYS.has(key)) {
    if (!STANDALONE_CLASS_VALUE.test(value) || BLOCKS_YES.test(t) || LOCUS.test(t) || PATH_LOCUS.test(t)
      || !!t.match(SEVERITY_FIELD) || !!t.match(BLOCKS_FIELD)
      || ![...t.matchAll(ALL_LABELS)].every(lm => rank(lm[1]) === 0)) return null;
    return { kind: 'class', t };
  }
  const bucket = STANDALONE_FIELD_BUCKET.get(key);
  if (!bucket || LEAD_LABEL.test(t) || BLOCKS_YES.test(t) || !!t.match(SEVERITY_FIELD) || !!t.match(BLOCKS_FIELD)) return null;
  const loci = linePathLoci(t);
  if (loci.length > 1) return null;
  return { kind: 'field', bucket, locus: loci[0] ?? null, wrappable: bucket !== 'location', t };
};

const isLabelledBlocksMeta = (t: string): boolean => {
  const m = META.exec(t);
  return !!m && m[1]!.toLowerCase() === 'blocks' && !BLOCKS_YES.test(t) && !t.match(SEVERITY_FIELD) && ANY_LABEL.test(t);
};

const classifyStandaloneMeta = (raw: string, inFence: number): { fields: Set<'severity' | 'blocks'>; locus: string | null; t: string } | null => {
  if (inFence) return null;
  const t = raw.trim();
  if (!t || raw !== raw.trimStart() || LIST_ITEM.test(t)) return null;
  const m = META.exec(t);
  if (!m) return null;
  const loci = linePathLoci(t);
  if (loci.length > 1) return null;
  const primary = m[1]!.toLowerCase() as 'severity' | 'blocks';
  if (isLabelledBlocksMeta(t)) return null;
  const fields = new Set<'severity' | 'blocks'>([primary]);
  if (primary === 'severity' && (BLOCKS_YES.test(t) || !!t.match(BLOCKS_FIELD))) fields.add('blocks');
  if (primary === 'blocks' && !!t.match(SEVERITY_FIELD)) fields.add('severity');
  return { fields, locus: loci[0] ?? null, t };
};

const isWrappedAttrContinuation = (prevTrimmed: string, raw: string, inFence: number): boolean => {
  if (inFence) return false;
  const t = raw.trim();
  if (!t || raw !== raw.trimStart()) return false;
  if (/[.!?…:]["'”’)\]*_`]*$/.test(prevTrimmed)) return false;
  if (!(/^[a-z]/.test(t) || /^`[^`]/.test(t))) return false;
  if (t.includes(':')) return false;
  return !ANY_LABEL.test(t) && !BLOCKS_YES.test(t) && !META.test(t) && !LOCUS.test(t) && linePathLoci(t).length === 0;
};

const shouldDeferStandaloneBlock = (
  rawLines: readonly string[],
  inFence: Uint8Array,
  j: number,
  hasBoldPostClassField: boolean,
  keys: ReadonlySet<string>,
  metaFields: ReadonlySet<'severity' | 'blocks'>,
  locus: string | null,
): boolean => {
  if (j >= rawLines.length) return false;
  const nextRaw = rawLines[j]!;
  const nextT = nextRaw.trim();
  if (!inFence[j] && nextRaw === nextRaw.trimStart() && !LIST_ITEM.test(nextT) && isLabelledBlocksMeta(nextT)) return true;
  if (hasBoldPostClassField) return false;
  for (let k = j; k < rawLines.length; k++) {
    if (inFence[k]) return false;
    const kr = rawLines[k]!;
    const kt = kr.trim();
    if (!kt) return false;
    if (HEADING.test(kt) || NUMBERED_HEAD.test(kt) || LABEL_HEADING.test(kt)
      || /^NO FINDINGS\.?$/.test(kt) || /^Recommendation:/i.test(kt) || kt.startsWith('{')) return false;
    const kIndented = kr !== kr.trimStart();
    const kList = !kIndented && LIST_ITEM.test(kt);
    const kLoci = linePathLoci(kt);
    if (kLoci.length > 1 || (locus !== null && kLoci.some(l => l !== locus))) return false;
    const km = kList && LOCUS.test(kt) ? null : META.exec(kt);
    if (km) {
      const kf = km[1]!.toLowerCase() as 'severity' | 'blocks';
      return !metaFields.has(kf);
    }
    if (ANY_LABEL.test(kt) || BLOCKS_YES.test(kt) || !!kt.match(BLOCKS_FIELD) || !!kt.match(SEVERITY_FIELD)) return false;
    const ka = classifyStandaloneAttr(kr, 0);
    if (ka?.kind === 'field' && keys.has(ka.bucket)) return false;
    const kDetail = kList && /^[-*+]\s+\S/.test(kt) && !LOCUS.test(kt) && metaFields.size === 0;
    if (kDetail) continue;
    if (kList || (!kIndented && kt.startsWith('**')) || (metaFields.size > 0 && LOCUS.test(kt))) return false;
  }
  return false;
};

const isJsonFindingOrStateMatrix = (t: string): boolean => {
  if (!t.startsWith('{')) return false;
  try {
    const o = JSON.parse(t) as Record<string, unknown>;
    return typeof o.severity === 'string' || isStateMatrixRecord(o);
  } catch { return false; }
};

/**
 * Pure block-level pre-pass for standalone unbulleted Classification attribute blocks.
 * Runs in `attrs` mode only; folds a contiguous standalone block into one self-contained line
 * (`closed: true`) iff all 5 invariants hold: clean start/end boundaries, uniform wrapped prose
 * preserved verbatim in `.raw`, single-finding key/locus ownership, exact single Classification
 * header with <=1 distinct repo-relative locus, and fail-closed pass-through on any ambiguity.
 */
function groupStandaloneClassificationBlocks(rawLines: readonly string[]): Array<{ line: string; closed: boolean; lastLine: string }> {
  const inFence = new Uint8Array(rawLines.length);
  let openFence: { idx: number; ch: string; len: number } | null = null;
  for (let i = 0; i < rawLines.length; i++) {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(rawLines[i]!);
    if (!m) continue;
    const ch = m[1]![0]!;
    const len = m[1]!.length;
    if (!openFence) {
      if (!(ch === '`' && m[2]!.includes('`'))) openFence = { idx: i, ch, len };
    } else if (ch === openFence.ch && len >= openFence.len && m[2]!.trim() === '') {
      for (let k = openFence.idx; k <= i; k++) inFence[k] = 1;
      openFence = null;
    }
  }

  const out: Array<{ line: string; closed: boolean; lastLine: string }> = [];
  let cleanStart = true;
  let prevWasLeadList = false;
  let prevBlocksUnbolded = false;
  let inOrphanPreAttr = false;
  let openHeading = false;
  let openItem: 'none' | 'item' | 'nested' | 'post-gap' = 'none';
  let trailingOwner: { keys: Set<string>; locus: string | null } | null = null;
  let prevFindingLocus: string | null = null;

  for (let i = 0; i < rawLines.length;) {
    const raw = rawLines[i]!;
    const t = raw.trim();
    const fenced = inFence[i]!;

    if (trailingOwner !== null) {
      const ta = classifyStandaloneAttr(raw, fenced);
      if (ta?.kind === 'field' && TRAILING_FIELD_BUCKETS.has(ta.bucket)
        && !ANY_LABEL.test(ta.t)
        && !trailingOwner.keys.has(ta.bucket)
        && (ta.locus === null || trailingOwner.locus === null || trailingOwner.locus === ta.locus)) {
        out.push({ line: raw, closed: false, lastLine: '' });
        trailingOwner.keys.add(ta.bucket);
        if (ta.locus !== null && trailingOwner.locus === null) trailingOwner.locus = ta.locus;
        cleanStart = true;
        prevWasLeadList = false;
        i++;
        continue;
      }
      trailingOwner = null;
    }

    const blockedByOpen = openHeading
      || (openItem === 'post-gap' && !t.startsWith('**'))
      || (prevWasLeadList && !t.startsWith('**'))
      || (prevBlocksUnbolded && !t.startsWith('**') && !PATH_LOCUS.test(t) && !ANY_LABEL.test(t));
    const startAttr = cleanStart && !blockedByOpen ? classifyStandaloneAttr(raw, fenced) : null;
    if (startAttr !== null && (startAttr.kind === 'class' || !ANY_LABEL.test(startAttr.t))) {
      const blockLines: string[] = [];
      const keys = new Set<string>();
      const metaFields = new Set<'severity' | 'blocks'>();
      let locus: string | null = null;
      let hasClass = false;
      let blockHasLabel = false;
      let hasBoldPostClassField = false;
      let inMeta = false;
      let wrapOk = false;
      let prevTrimmed = '';
      let j = i;

      while (j < rawLines.length) {
        const curRaw = rawLines[j]!;
        const curFenced = inFence[j]!;
        const a = classifyStandaloneAttr(curRaw, curFenced);
        if (a?.kind === 'class') {
          if (hasClass || inMeta) break;
          hasClass = true;
          if (ANY_LABEL.test(a.t)) blockHasLabel = true;
          wrapOk = false;
          prevTrimmed = a.t;
          blockLines.push(a.t);
          j++;
          continue;
        }
        if (a?.kind === 'field') {
          if (inMeta || (!hasClass && ANY_LABEL.test(a.t)) || keys.has(a.bucket) || (a.locus !== null && locus !== null && locus !== a.locus)) break;
          keys.add(a.bucket);
          if (a.locus !== null && locus === null) locus = a.locus;
          if (hasClass && a.t.startsWith('**')) hasBoldPostClassField = true;
          if (ANY_LABEL.test(a.t)) blockHasLabel = true;
          wrapOk = a.wrappable;
          prevTrimmed = a.t;
          blockLines.push(a.t);
          j++;
          continue;
        }
        if (wrapOk && isWrappedAttrContinuation(prevTrimmed, curRaw, curFenced)) {
          const wt = curRaw.trim();
          prevTrimmed = wt;
          blockLines.push(wt);
          j++;
          continue;
        }
        if (hasClass) {
          const meta = classifyStandaloneMeta(curRaw, curFenced);
          const bareBlocksBeforeLabel = !blockHasLabel && metaFields.size === 0 && !!meta
            && !meta.fields.has('severity') && !BLOCKS_YES.test(meta.t) && !ANY_LABEL.test(meta.t);
          if (meta && !bareBlocksBeforeLabel && ![...meta.fields].some(f => metaFields.has(f))
            && (meta.locus === null || locus === null || locus === meta.locus)) {
            inMeta = true;
            wrapOk = false;
            for (const f of meta.fields) metaFields.add(f);
            if (meta.locus !== null && locus === null) locus = meta.locus;
            prevTrimmed = meta.t;
            blockLines.push(meta.t);
            j++;
            continue;
          }
        }
        break;
      }

      if (hasClass && blockLines.length >= 2 && (blockHasLabel || metaFields.size > 0) && !shouldDeferStandaloneBlock(rawLines, inFence, j, hasBoldPostClassField, keys, metaFields, locus)) {
        out.push({ line: blockLines.join(' | '), closed: true, lastLine: blockLines[blockLines.length - 1]! });
        cleanStart = true;
        prevWasLeadList = false;
        prevBlocksUnbolded = false;
        inOrphanPreAttr = false;
        openHeading = false;
        openItem = 'none';
        trailingOwner = inMeta ? { keys: new Set(keys), locus } : null;
        prevFindingLocus = null;
        i = j;
        continue;
      }

      for (let k = i; k < j; k++) out.push({ line: rawLines[k]!, closed: false, lastLine: '' });
      cleanStart = false;
      prevWasLeadList = false;
      prevBlocksUnbolded = false;
      inOrphanPreAttr = !hasClass;
      openHeading = false;
      openItem = 'none';
      trailingOwner = null;
      prevFindingLocus = null;
      i = j;
      continue;
    }

    out.push({ line: raw, closed: false, lastLine: '' });
    const indented = raw !== raw.trimStart();
    if (fenced) {
      cleanStart = false;
      prevWasLeadList = false;
      prevBlocksUnbolded = false;
      inOrphanPreAttr = false;
      openHeading = false;
      openItem = 'none';
      prevFindingLocus = null;
    } else if (!t) {
      cleanStart = true;
      prevWasLeadList = false;
      prevBlocksUnbolded = false;
      inOrphanPreAttr = false;
      openItem = openItem === 'nested' ? 'post-gap' : 'none';
      prevFindingLocus = null;
    } else if (cleanStart && isReviewedTreeLine(t)) {
      cleanStart = true;
      prevWasLeadList = false;
      prevBlocksUnbolded = false;
      inOrphanPreAttr = false;
      prevFindingLocus = null;
    } else if (!indented && (/^#{1,6}\s/.test(t) || NUMBERED_HEAD.test(t))) {
      openHeading = NUMBERED_HEAD.test(t) && (ANY_LABEL.test(t) || BLOCKS_YES.test(t));
      openItem = 'none';
      cleanStart = !openHeading;
      prevWasLeadList = false;
      prevBlocksUnbolded = false;
      inOrphanPreAttr = false;
      prevFindingLocus = null;
    } else if (/^NO FINDINGS\.?$/.test(t) || /^Recommendation:/i.test(t) || isJsonFindingOrStateMatrix(t)) {
      cleanStart = true;
      prevWasLeadList = false;
      prevBlocksUnbolded = false;
      inOrphanPreAttr = false;
      openHeading = false;
      openItem = 'none';
      prevFindingLocus = null;
    } else if (META.test(t) && !(!indented && LIST_ITEM.test(t) && LOCUS.test(t))) {
      openHeading = false;
      openItem = 'none';
      const standaloneMeta = !inOrphanPreAttr ? classifyStandaloneMeta(raw, fenced) : null;
      if (standaloneMeta !== null) {
        cleanStart = true;
        prevWasLeadList = false;
        prevBlocksUnbolded = standaloneMeta.fields.size < 2 || /^\**\s*Blocks\b/i.test(standaloneMeta.t);
        trailingOwner = { keys: new Set(), locus: prevFindingLocus ?? linePathLoci(t)[0] ?? null };
      } else {
        cleanStart = false;
        prevWasLeadList = false;
        prevBlocksUnbolded = false;
      }
    } else if (indented && openItem !== 'none' && LIST_ITEM.test(t) && !ANY_LABEL.test(t) && !BLOCKS_YES.test(t)) {
      if (openItem === 'item') openItem = 'nested';
      cleanStart = false;
      prevWasLeadList = false;
      prevBlocksUnbolded = false;
    } else if (!indented && LIST_ITEM.test(t) && LEAD_LABEL.test(t) && (cleanStart || prevWasLeadList)) {
      openHeading = false;
      const isUnfieldedNumbered = /^\d+[.)]\s/.test(t) && !t.match(SEVERITY_FIELD) && !t.match(BLOCKS_FIELD);
      openItem = isUnfieldedNumbered ? 'item' : 'none';
      cleanStart = true;
      prevWasLeadList = true;
      prevBlocksUnbolded = false;
      inOrphanPreAttr = false;
      prevFindingLocus = linePathLoci(t)[0] ?? null;
    } else {
      const hasLineLabel = ANY_LABEL.test(t) || BLOCKS_YES.test(t);
      if (openHeading && (LABEL_HEADING.test(t) || (!indented && SOUND_HEADING.test(t)) || t.startsWith('{')
        || (hasLineLabel && ((!indented && (LIST_ITEM.test(t) || HEADING.test(t))) || LOCUS.test(t) || LEAD_LABEL.test(t))))) {
        openHeading = false;
      }
      if (!indented && /^\d+[.)]\s/.test(t) && hasLineLabel && !t.match(SEVERITY_FIELD) && !t.match(BLOCKS_FIELD)) {
        openItem = 'item';
      } else if (openItem === 'post-gap' || (openItem !== 'none' && !indented)) {
        openItem = 'none';
      }
      const loci = linePathLoci(t);
      if (!indented && (LIST_ITEM.test(t) || t.startsWith('**'))) prevFindingLocus = loci[0] ?? null;
      else if (prevFindingLocus === null && loci.length === 1) prevFindingLocus = loci[0]!;
      cleanStart = false;
      prevWasLeadList = false;
      prevBlocksUnbolded = false;
    }
    i++;
  }

  return out;
}

function parseLabelled(reader: string, output: string, fixableRaises: boolean, groupMode: GroupMode = 'attrs'): Array<{ label: string; raw: string; shaped: boolean; fielded: boolean; anchored: boolean }> {
  const groupFieldBullets = groupMode !== 'none';
  type Finding = { label: string; raw: string; fields: Set<string>; list: boolean; lead?: string; fixable?: boolean; heading?: boolean; item?: boolean; nested?: boolean; closed?: boolean; section?: boolean; context?: string; bulletKeys?: Set<string> };
  const out: Finding[] = [];
  let section: string | null = null;
  let sound = false;
  let current: Finding | null = null;
  let head = '';
  let gap = false;
  let prev = '';
  let treeSeen = false;
  let prevBulletKeys: string[] | null = null;
  const role = roleOf(reader);
  const named = (l: string) => (role === 'adversarial-native' && l.toUpperCase() === 'FIXABLE' ? 'CRITICAL' : l);
  const strongestOf = (labels: Array<string | undefined>) => labels.reduce<string | undefined>((a, b) => (a === undefined ? b : b === undefined ? a : stronger(a, b)), undefined);
  const strongest = (t: string) => strongestOf([...t.matchAll(ALL_LABELS)].map(m => named(m[1]!)));
  const namesOnly = (t: string) => { const at = nameUses(t); const ms = [...t.matchAll(ALL_LABELS)]; return ms.length > 0 && ms.every(m => at.has(m.index!)); };
  const severityFieldRe = groupFieldBullets ? SEVERITY_FIELD : LEGACY_SEVERITY_FIELD;
  const fieldOf = (t: string) => { const ls = [...t.matchAll(severityFieldRe)].flatMap(m => (m[1] ?? m[2]!).match(FIELD_LABELS)!); return ls.length === 1 && (fixableRaises || role !== 'adversarial-native' || rank(ls[0]!)) ? ls[0] : undefined; };
  const critical = (t: string) => BLOCKS_YES.test(t) || (fixableRaises && role === 'adversarial-native' && /(?<![A-Za-z0-9])FIXABLE(?![A-Za-z0-9])/.test(t));
  const leadOf = (t: string) => { const l = LEAD_LABEL.exec(t)?.[1]; return l === undefined || !fixableRaises ? l : named(l); };
  const labelOf = (t: string, continued: boolean, closed = false) => {
    if (!closed && role === 'adversarial-native' && quietSummary(t)) return 'FIXABLE';
    const led = /^(?:(?:[-*+]|\d+[.)])\s+)?\*\*([^*]+?)(?::\*\*|\*\*:)\s+(.+)$/.exec(t);
    const summary = continued ? undefined : closingSummary(led && !ANY_LABEL.test(led[1]!) ? led[2]! : t);
    if (summary) return strongestOf([...summary.labels.map(named), summary.prose ? 'INFORMATIONAL' : undefined]);
    const field = fieldOf(t);
    if (field === undefined) return namesOnly(t) && !critical(t) ? 'INFORMATIONAL' : strongest(t);
    return critical(t) ? 'CRITICAL' : strongestOf([leadOf(t), field])!;
  };
  const push = (label: string, raw: string, fields: string[] = [], lead?: string): Finding => { const f = { label, raw, fields: new Set(fields), list: LIST_ITEM.test(raw), lead }; out.push(f); return f; };
  const rawLines = output.replace(/\r\n/g, '\n').split('\n');
  const inputLines = groupMode === 'attrs' ? groupStandaloneClassificationBlocks(rawLines) : rawLines.map(line => ({ line, closed: false, lastLine: '' }));
  for (const { line, closed, lastLine } of inputLines) {
    const t = line.trim();
    if (!t) { gap = true; prev = ''; prevBulletKeys = null; continue; }
    if (!treeSeen && isReviewedTreeLine(t)) { treeSeen = true; continue; }
    const afterGap = gap;
    const continued = !closed && !!prev && !HEADING.test(prev) && (EXCEPTION.test(prev) || !/[.!?…}]["'”’)\]*_`]*$/.test(prev));
    const before = prev;
    prev = closed ? lastLine : t;
    gap = false;
    if (closed) { current = null; head = ''; prevBulletKeys = null; sound = false; }
    if (/^NO FINDINGS\.?$/.test(t) || /^Recommendation:/i.test(t)) { current = null; prevBulletKeys = null; continue; }
    const indented = line !== line.trimStart();
    const label = labelOf(t, continued, closed);
    const blocks = BLOCKS_YES.test(t);
    const listItem = !indented && LIST_ITEM.test(t);
    const locus = LOCUS.test(t);
    const meta = listItem && locus ? null : META.exec(t);
    if (meta) {
      const field = meta[1]!.toLowerCase();
      prevBulletKeys = null;
      if (current && !current.fields.has(field)) {
        current.fields.add(field);
        if (field === 'severity' && (blocks || t.match(BLOCKS_FIELD))) current.fields.add('blocks');
        if (blocks) current.label = 'CRITICAL';
        else if (field === 'severity' && fieldOf(t) !== undefined && !critical(current.raw)) current.label = strongestOf([current.lead, label])!;
        else if (label) current.label = stronger(current.label, label);
        current.raw += ` | ${t}`;
      } else if (blocks || label) current = push(blocks ? 'CRITICAL' : label!, head ? `${head} | ${t}` : t, [field]);
      else current = null;
      continue;
    }
    const heading = LABEL_HEADING.exec(t);
    if (heading) { section = fixableRaises ? named(heading[1]!) : heading[1]!; sound = false; current = null; head = ''; prevBulletKeys = null; continue; }
    if (!indented && HEADING.test(t) && (sound = SOUND_HEADING.test(t))) { section = null; current = null; head = ''; prevBulletKeys = null; continue; }
    if (sound && !indented && !/^[-*+]\s/.test(t)) sound = false;
    if (sound && !(LEAD_LABEL.test(t) || SEVERITY_TAG.test(t) || !!t.match(STATED_SEVERITY) || BLOCKS_YES.test(t) || t.startsWith('{'))) { current = null; head = t; continue; }
    const field = fieldOf(t);
    if (!afterGap && current?.heading && !current.fields.size && (field !== undefined || t.match(BLOCKS_FIELD)) && !ANY_LABEL.test(t.replace(severityFieldRe, ' '))
      && !LIST_ITEM.test(t) && !LOCUS.test(t) && !HEADING.test(t) && !NUMBERED_HEAD.test(t) && !t.startsWith('{')
      && ![...current.raw.split(' | ')[0]!.matchAll(ALL_LABELS)].some(m => rank(m[1]) === 4)) {
      current.raw += ` | ${t}`;
      current.label = blocks ? 'CRITICAL' : stronger(current.label, label ?? current.label);
      if (field !== undefined) current.fields.add('severity');
      if (t.match(BLOCKS_FIELD)) current.fields.add('blocks');
      continue;
    }
    if (current?.heading && !current.fields.size && !label && !blocks && !/^#{1,6}\s/.test(t) && !NUMBERED_HEAD.test(t) && !t.startsWith('{')) { current.raw += ` | ${t}`; continue; }
    if (!indented && HEADING.test(t)) { section = null; current = null; }
    if (t.startsWith('{')) {
      try {
        const o = JSON.parse(t) as Record<string, unknown>;
        if (typeof o.severity === 'string') { current = push(o.severity, t, [], o.severity); continue; }
        if ((role === 'specialist' || role === 'specialist-batched' || role === 'adversarial-native') && isStateMatrixRecord(o)) { current = null; continue; }
      } catch { /* prose that starts with a brace */ }
    }
    const detail = listItem && /^[-*+]\s/.test(t) && !locus && !label && !section && !!current && !current.list && !current.fields.size;
    if (detail && !blocks) { current!.raw += ` | ${t}`; continue; }
    const bKey = groupFieldBullets && /^[-*+]\s/.test(t) ? bulletKeyOf(t) : null;
    const knownFieldBullet = bKey !== null && FIELD_BULLET_KEYS.has(bKey) && !LEAD_LABEL.test(t) && field === undefined && !t.match(BLOCKS_FIELD);
    const fieldBullet = groupFieldBullets && !afterGap && /^[-*+]\s/.test(t) && !blocks && !section
      && !!current?.bulletKeys && !current.fields.size
      && (bKey !== null ? !current.bulletKeys.has(bKey) && (knownFieldBullet || (!label && !locus)) : !label && !locus);
    if (fieldBullet) {
      if (bKey !== null) current!.bulletKeys!.add(bKey);
      current!.raw += ` | ${t}`;
      if (label) current!.label = stronger(current!.label, label);
      continue;
    }
    if (afterGap && current?.heading && !current.fields.size && !LIST_ITEM.test(t) && !HEADING.test(t) && !NUMBERED_HEAD.test(t) && !LEAD_LABEL.test(t) && !LOCUS.test(t)) {
      current.raw += ` | ${t}`;
      if (blocks) current.label = 'CRITICAL';
      else if (label) current.label = stronger(current.label, label);
      continue;
    }
    if (current?.item && !current.fields.size && !HEADING.test(t) && !NUMBERED_HEAD.test(t) && !t.startsWith('{')) {
      if (indented && LIST_ITEM.test(t) && !label && !blocks) { current.nested = true; continue; }
      if (current.nested && (indented || (afterGap && !t.startsWith('**'))) && !(afterGap && current.closed) && !LIST_ITEM.test(t) && !LEAD_LABEL.test(t)
        && !LOCUS.test(t) && !quietSummary(t)) {
        const pinned = [...current.raw.split(' | ')[0]!.matchAll(ALL_LABELS)].some(m => rank(m[1]) === 4);
        current.raw += ` | ${t}`;
        if (afterGap) current.closed = true;
        if (blocks) current.label = 'CRITICAL';
        else if (field !== undefined && !critical(current.raw) && !pinned) current.label = strongestOf([current.lead, label])!;
        else if (label) current.label = stronger(current.label, label);
        if (field !== undefined) current.fields.add('severity');
        if (t.match(BLOCKS_FIELD)) current.fields.add('blocks');
        continue;
      }
    }
    const fresh = (listItem && !detail) || (!indented && !detail && (t.startsWith('**') || afterGap)) || (!!current?.fields.size && locus);
    if (fresh) { current = null; head = t; }
    const inherited = section && listItem ? section : undefined;
    const found = label && inherited ? stronger(inherited, label) : label ?? inherited;
    if (found) {
      current = push(blocks ? 'CRITICAL' : found, t, [], strongestOf([leadOf(t), inherited, fieldOf(t)]));
      current.fixable = inherited?.toUpperCase() === 'FIXABLE';
      current.section = !!inherited;
      if (continued) current.context = before;
      current.heading = !indented && NUMBERED_HEAD.test(t);
      current.item = role === 'adversarial-native' && !indented && /^\d+[.)]\s/.test(t) && field === undefined && !t.match(BLOCKS_FIELD);
      const hasCritWord = [...t.matchAll(ALL_LABELS)].some(m => rank(m[1]) === 4);
      if (bKey && CLASSIFICATION_BULLET_KEYS.has(bKey) && !blocks && !locus && !hasCritWord && field === undefined && !t.match(BLOCKS_FIELD)) {
        current.bulletKeys = new Set([bKey, ...(!afterGap && prevBulletKeys ? prevBulletKeys : [])]);
      }
      prevBulletKeys = null;
      if (closed) { current = null; head = ''; }
      else if (!indented) head = t;
      continue;
    }
    if (blocks && !t.startsWith('{')) {
      prevBulletKeys = null;
      if (current) { current.label = 'CRITICAL'; current.raw += ` | ${t}`; continue; }
      current = push('CRITICAL', head && head !== t ? `${head} | ${t}` : t);
      if (closed) { current = null; head = ''; }
      continue;
    }
    if (closed) { current = null; head = ''; continue; }
    if (!current && bKey !== null && !afterGap) {
      (prevBulletKeys ??= []).push(bKey);
    } else if (!current && bKey !== null) {
      prevBulletKeys = [bKey];
    } else if (!current) {
      prevBulletKeys = null;
    }
    if (!fresh && !current && (!LIST_ITEM.test(head) || locus)) head = t;
  }
  const unblocked = (f: Finding) => fixableRaises || role !== 'adversarial-native' || !(f.fixable || f.label.toUpperCase() === 'FIXABLE' || /(?<![A-Za-z0-9])FIXABLE(?![A-Za-z0-9])/.test(f.raw)) || statesNoBlocks(f.raw);
  const relaxed = fixableRaises && role === 'adversarial-native' ? parseLabelled(reader, output, false, groupMode) : undefined;
  const statesSeverity = (raw: string) => { const ls = [...raw.matchAll(severityFieldRe)].flatMap(m => (m[1] ?? m[2]!).match(FIELD_LABELS)!); return ls.length === 1 && !!rank(ls[0]); };
  const shaped = (f: Finding, tag = true, loci = true) => f.section || f.heading || [...f.raw.split(' | '), f.context ?? ''].some(t => t.startsWith('{') || LEAD_LABEL.test(t) || META.test(t) || !!t.match(STATED_SEVERITY) || BLOCKS_YES.test(t)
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
function parseReplyWithMode(reader: string, output: string, fixableRaises = true, asked = false, groupMode: GroupMode = 'attrs'): { findings: ReplyFinding[]; verdict?: VerdictCheck } {
  const verdict = asked ? parseVerdict(output) : undefined;
  const text = asked ? withoutVerdictLines(output) : output;
  const clean = text.split('\n').some(l => /^NO FINDINGS\.?$/.test(l.trim()));
  const rows = parseLabelled(reader, text, fixableRaises, groupMode).filter(r => r.shaped || !clean).map(r => clean ? { ...r, anchored: r.fielded } : r);
  if (verdict?.state !== 'valid') {
    const findings = rows.map(({ label, raw }) => ({ label, raw }));
    return { findings, ...(verdict ? { verdict: { state: verdict.state, parsed: findings.filter(blockingRow).length, ...(verdict.state === 'malformed' ? { why: verdict.why } : {}) } } : {}) };
  }
  const n = verdict.blocking;
  const parsed = rows.filter(blockingRow).length;
  const kindOnly = (f: { raw: string; shaped: boolean }) => n === 0 && !f.shaped && /^[-*+]\s/.test(f.raw) && !f.raw.includes(' | ') && !ANY_LABEL.test(f.raw.replace(FINDING_KIND, ' '));
  const findings: ReplyFinding[] = rows.map(f => ({ label: f.label, raw: f.raw, ...((n < parsed && blockingRow(f) && !f.anchored && !BLOCKS_YES.test(f.raw)) || kindOnly(f) ? { summary: true as const } : {}) }));
  if (n > parsed) {
    const loci = new Set(rows.filter(blockingRow).map(f => (groupMode === 'attrs' ? lineLocus(f.raw) : legacyLineLocus(f.raw))));
    const unmatched = verdict.at.map(a => a.replace(/^\.\//, '')).filter(a => !loci.has(a)).slice(0, n - parsed);
    const rest = n - parsed - unmatched.length;
    const note = `REVIEW_VERDICT declared blocking=${n}, but collect parsed ${parsed} blocking finding${parsed === 1 ? '' : 's'} in this reply`;
    for (const a of unmatched) findings.push({ label: 'CRITICAL', raw: `${a}: ${note}; this declared blocker names this location`, synthetic: true });
    if (rest > 0) findings.push({ label: 'CRITICAL', raw: `${note}; ${rest} declared blocker${rest === 1 ? '' : 's'} with no location named`, synthetic: true });
  }
  return { findings, verdict: { state: 'valid', parsed, declared: n, agrees: n === parsed } };
}

export function parseReply(reader: string, output: string, fixableRaises = true, asked = false): { findings: ReplyFinding[]; verdict?: VerdictCheck } {
  return parseReplyWithMode(reader, output, fixableRaises, asked, 'attrs');
}

const advanceParts = (mParts: readonly string[], startPos: number, parts: readonly string[]): number => {
  let pos = startPos;
  for (const tp of parts) {
    const found = mParts.indexOf(tp, pos);
    if (found < 0) return -1;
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
function matchPriorParseMode(
  reader: string,
  text: string,
  raises: boolean,
  asked: boolean,
  ids: readonly string[],
  lines: readonly MergedLine[],
  current: readonly ReplyFinding[],
  priorMode: Exclude<GroupMode, 'attrs'>,
): LegacySplitReconciliation | null {
  const legacy = parseReplyWithMode(reader, text, raises, asked, priorMode).findings;
  if (legacy.length !== ids.length) return null;
  for (let k = 0; k < ids.length; k++) {
    const m = lines.find(l => l.id === ids[k]);
    const l = legacy[k]!;
    if (!m || m.reader !== reader || l.label !== m.label || l.raw !== m.raw
      || !!(l.summary || summaryCandidate(m.raw)) !== (m.summary_candidate === true)) {
      return null;
    }
  }
  const ghosts = new Map<string, { label: string; raw: string; legacyRank: number }>();
  let li = 0, ci = 0, mergedAny = false;
  while (li < legacy.length && ci < current.length) {
    const l = legacy[li]!;
    const c = current[ci]!;
    if (l.raw === c.raw) {
      if (l.summary && !c.summary && blockingRow(c)) return null;
      if (l.label !== c.label) {
        if (!blockingRow(l) && blockingRow(c)) return null;
        if (blockingRow(l) && !blockingRow(c)) return null;
        mergedAny = true;
      }
      li++; ci++;
      continue;
    }
    if (l.synthetic && c.synthetic && l.label === c.label && blockingRow(l) && blockingRow(c)) {
      mergedAny = true;
      li++; ci++;
      continue;
    }
    const mParts = c.raw.split(' | ');
    const hParts = l.raw.split(' | ');
    const pos0 = advanceParts(mParts, 0, hParts);
    if (mParts.length <= hParts.length || pos0 < 0) return null;
    let pos = pos0;
    let end = li + 1;
    while (end < legacy.length) {
      const nextParts = legacy[end]!.raw.split(' | ');
      const nextPos = advanceParts(mParts, pos, nextParts);
      if (nextPos < 0) break;
      pos = nextPos;
      end++;
    }
    mergedAny = true;
    if (blockingRow(c)) {
      const legacyBlockers = legacy.slice(li, end).filter(blockingRow);
      if (!legacyBlockers.length || (!c.summary && legacyBlockers.every(r => r.summary))) return null;
      const cLocus = lineLocus(c.raw);
      const legacyLoci = legacyBlockers.map(r => lineLocus(r.raw)).filter((x): x is string => x !== null);
      if (cLocus && legacyLoci.length > 0 && !legacyLoci.includes(cLocus)) return null;
    } else {
      for (let k = li; k < end; k++) {
        const row = legacy[k]!;
        if (blockingRow(row)) {
          const hasCritWord = [...row.raw.matchAll(FIELD_LABELS)].some(m => rank(m[0]) === 4);
          if (k > li || BLOCKS_YES.test(row.raw) || hasCritWord) return null;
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
  return matchPriorParseMode(reader, text, raises, asked, ids, lines, current, 'bullets')
    ?? matchPriorParseMode(reader, text, raises, asked, ids, lines, current, 'none');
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
const unavailableOutput = (o: LedgerEvent) => typeof o.unavailable === 'string' && o.unavailable.trim().length > 0 && mayBeUnavailable(String(o.reader));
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
    const rawRank = rank(m.label);
    const from = rawRank ?? 4;
    const to = rank(target.severity);
    if (to === null) continue;
    const mAttrs = parseRawFindingAttrs(m.raw);
    const mergedUnratedBlocker = rawRank === 0 && findingBlocks({ ...(mAttrs ?? {}), id: m.id, severity: m.label });
    if (to < from) (!j.duplicate_of && j.reason?.trim() && (m.summary_candidate === true || summaryCandidate(m.raw) || statedLowering(m.reader, m.raw, to)) ? res.dismissed : res.downgraded).push(m.id);
    else if (j.duplicate_of) { res.folded.push(m.id); if (mergedUnratedBlocker && to < 4 && !j.reason?.trim()) res.unexplained.push(m.id); }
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
function legacyLineLocus(raw: string): string | null {
  try {
    const o = JSON.parse(raw);
    if (o && typeof o.path === 'string' && Number.isInteger(o.line)) return `${o.path.replace(/^\.\//, '')}:${o.line}`;
  } catch { /* a prose finding */ }
  return PATH_LOCUS.exec(raw)?.[0]?.replace(/^\.\//, '') ?? null;
}
const MERGED_CARRY_KEYS = [
  'category', 'kind', 'specialist', 'fingerprint', 'path', 'file', 'line', 'raised_by', 'cause',
  'gate', 'gate_id', 'reopened', 'is_regression', 'catastrophic', 'one_way', 'reversibility',
  'consequence', 'harm', 'severity_tier', 'stated', 'blocking',
] as const;

const RAW_REOPENED_RE = /(?:"(?:reopened|is_regression)"\s*:\s*true|(?:^|[\s|,(*_`[-])(?:reopened|is_regression)[*_`]*\s*[:=][*_`]*\s*[*_`"']*true\b|"(?:action|status|disposition)"\s*:\s*"(?:reopened|new_regression|regression)"|(?:^|[\s|,(*_`[-])(?:action|status|disposition)[*_`]*\s*[:=][*_`]*\s*[*_`"']*(?:reopened|new_regression|regression)\b|\breopened[*_`]*\s*[:=]|\bnew_regression\b)/i;
const RAW_GATE_RE = /(?:"(?:category|kind)"\s*:\s*"(?:gate|gate-integrity|prereg-with-results)"|(?:^|[\s|,(*_`[-])(?:category|kind)[*_`]*\s*[:=][*_`]*\s*[*_`"']*(?:gate|gate-integrity|prereg-with-results)\b|"(?:gate|gate_id)"\s*:\s*(?!false\b|null\b|""|0\b)(?:true|"[^"\s][^"]*"|[1-9]\d*)|(?:^|[\s|,(*_`[-])(?:gate|gate_id)[*_`]*\s*[:=][*_`]*\s*[*_`"']*(?!false\b|null\b|none\b|0\b)[A-Za-z0-9_.-]+|\b(?:gate-integrity|prereg-with-results)\b)/i;

function parseRawJsonWithTail(raw: unknown): { obj: Record<string, unknown> | null; tail: string; trimmed: string } {
  if (typeof raw !== 'string') return { obj: null, tail: '', trimmed: '' };
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return { obj: null, tail: '', trimmed };
  try {
    const o = JSON.parse(trimmed);
    if (o && typeof o === 'object' && !Array.isArray(o)) return { obj: o as Record<string, unknown>, tail: '', trimmed };
  } catch {
    for (let sep = trimmed.lastIndexOf(' | '); sep > 0; sep = trimmed.lastIndexOf(' | ', sep - 1)) {
      try {
        const o = JSON.parse(trimmed.slice(0, sep));
        if (o && typeof o === 'object' && !Array.isArray(o)) return { obj: o as Record<string, unknown>, tail: trimmed.slice(sep + 3), trimmed };
      } catch { /* keep searching */ }
    }
  }
  return { obj: null, tail: '', trimmed };
}

/** Extract semantic finding attributes from a merged.jsonl JSON raw line (including ` | ` continuation-suffixed JSON; ignores prose lines). */
export function parseRawFindingAttrs(raw: unknown): Record<string, unknown> | null {
  const { obj: o } = parseRawJsonWithTail(raw);
  if (!o) return null;
  const out: Record<string, unknown> = {};
  for (const k of MERGED_CARRY_KEYS) if (Object.hasOwn(o, k) && o[k] !== undefined) out[k] = o[k];
  if (isReopenedFinding(o)) out.reopened = true;
  return Object.keys(out).length ? out : null;
}

const badLabelValue = (label: unknown): string | undefined =>
  typeof label === 'string' && rank(label) !== null ? undefined : (typeof label === 'string' && label.trim() ? label : '__missing_label__');

export function findingBareIds(f: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof f.id === 'string' && f.id.trim()) out.push(f.id.trim());
  if (typeof f.ledger_id === 'string' && f.ledger_id.trim()) {
    const raw = f.ledger_id.trim();
    const parsed = parsePassQualifiedLedgerId(raw)?.bareId;
    if (parsed && !out.includes(parsed)) out.push(parsed);
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

/** Monotonically hydrate a judged row with SHA-verified merged.jsonl attributes so judged.jsonl can only strengthen, never erase, protection or redirect locus. */
export function hydrateJudgedMonotonic<T extends Record<string, unknown>>(
  j: T,
  attrs?: Record<string, unknown> | null,
  opts?: { stripBlocking?: boolean },
): T & Record<string, unknown> {
  if (!attrs) return j;
  const out: Record<string, unknown> = { ...attrs, ...j };
  if (opts?.stripBlocking && !Object.hasOwn(j, 'blocking')) delete out.blocking;
  if (attrs.one_way === true) out.one_way = true;
  if (attrs.catastrophic === true) out.catastrophic = true;
  if (attrs.reopened === true) out.reopened = true;
  if (attrs.is_regression === true) out.is_regression = true;
  if (isEnforcedGateFinding(attrs)) out.gate = attrs.gate;
  if (hasGateTag(attrs) && typeof attrs.gate_id === 'string' && attrs.gate_id.trim()) out.gate_id = attrs.gate_id;
  const mergedId: Record<string, unknown> = { ...attrs, ...(j.id !== undefined ? { id: j.id } : {}), ...(j.ledger_id !== undefined ? { ledger_id: j.ledger_id } : {}) };
  if (isCatastrophicOrOneWayFinding(mergedId)) {
    for (const k of ['reversibility', 'consequence', 'harm'] as const) if (attrs[k] !== undefined) out[k] = attrs[k];
  }
  const attrsProtectedCat = isCatastrophicOrOneWayFinding({ ...mergedId, severity: 'CRITICAL' });
  if (isGateFinding(attrs) || isSecurityFinding(mergedId) || attrsProtectedCat || isSecurityRaiser(attrs.raised_by)) {
    for (const k of ['category', 'kind', 'specialist', 'fingerprint', 'raised_by'] as const) if (attrs[k] !== undefined) out[k] = attrs[k];
  }
  if (attrsProtectedCat) {
    if (attrs.category === undefined) delete out.category;
    if (attrs.fingerprint === undefined) delete out.fingerprint;
  }
  if (attrs.fingerprint !== undefined) out.fingerprint = attrs.fingerprint;
  if (attrs.cause !== undefined) out.cause = attrs.cause;
  const malformedSecTier = attrs.severity_tier !== undefined
    && isCatastrophicOrOneWayFinding({ ...mergedId, severity: 'HIGH' })
    && !isCatastrophicOrOneWayFinding({ ...mergedId, severity: 'HIGH', severity_tier: 'high' });
  if (isRank4Severity(attrs.severity_tier) || hasInvalidSeverity({ severity_tier: attrs.severity_tier }) || malformedSecTier) out.severity_tier = attrs.severity_tier;
  if (attrs.blocking === true && !opts?.stripBlocking) out.blocking = true;
  const fpHasPath = typeof attrs.fingerprint === 'string' && /^[^:?][^:]*:/.test(attrs.fingerprint.trim());
  for (const k of ['path', 'file', 'line'] as const) if (attrs[k] !== undefined) out[k] = attrs[k];
  if (attrs.path !== undefined && attrs.file === undefined) delete out.file;
  if (attrs.file !== undefined && attrs.path === undefined) delete out.path;
  if (attrs.path === undefined && attrs.file === undefined && fpHasPath) { delete out.path; delete out.file; delete out.line; }
  return out as T & Record<string, unknown>;
}

function readSafeMergedJsonl(candidate: string, allowedDirReal: string | null): MergedLine[] | null {
  try {
    const resolvedInput = !path.isAbsolute(candidate) && allowedDirReal ? path.resolve(allowedDirReal, candidate) : candidate;
    const st = fs.lstatSync(resolvedInput);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES) return null;
    const rp = fs.realpathSync(resolvedInput);
    if (allowedDirReal) {
      const rel = path.relative(allowedDirReal, rp);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    }
    const out: MergedLine[] = [];
    for (const rawLine of fs.readFileSync(rp, 'utf8').split('\n')) {
      if (!rawLine.trim()) continue;
      const parsed = JSON.parse(rawLine);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      out.push(parsed as MergedLine);
    }
    return out;
  } catch { return null; }
}

/** Collect verified parsed raw-JSON finding attributes keyed by merged id for a ledger's non-quarantined outputs; fails closed (ok=false) on containment, size, missing id, or parse errors. */
export function mergedFindingAttrsFromEvents(
  events: readonly LedgerEvent[],
  allowedDir?: string,
): { ok: boolean; attrs: Map<string, Record<string, unknown>> } {
  const attrs = new Map<string, Record<string, unknown>>();
  const gone = quarantinedIds(events as LedgerEvent[]);
  let dirReal: string | null = null;
  if (allowedDir !== undefined) {
    try { dirReal = fs.realpathSync(allowedDir); } catch { return { ok: false, attrs }; }
  }
  const cache = new Map<string, MergedLine[]>();
  for (const o of events) {
    if (o.event !== 'output' || typeof o.merged !== 'string' || !o.merged.trim()) continue;
    const ids = idsOf(o).filter(id => !gone.has(id));
    if (!ids.length) continue;
    const resolvedInput = !path.isAbsolute(o.merged) && dirReal ? path.resolve(dirReal, o.merged) : o.merged;
    let lines = cache.get(resolvedInput);
    if (!lines) {
      const loaded = readSafeMergedJsonl(o.merged, dirReal);
      if (!loaded) return { ok: false, attrs };
      lines = loaded;
      cache.set(resolvedInput, lines);
    }
    for (const id of ids) {
      const line = lines.find(l => l.id === id);
      if (!line) return { ok: false, attrs };
      const a = parseRawFindingAttrs(line.raw);
      const badLabel = badLabelValue(line.label);
      if (a || badLabel !== undefined) attrs.set(id, { ...(a ?? {}), ...(badLabel !== undefined ? { severity_tier: badLabel } : {}) });
    }
  }
  return { ok: true, attrs };
}

export function scanMergedRowGateReopened(row: Record<string, unknown>): { reopened: boolean; gate: boolean; unparsedGate: boolean } {
  let reopened = isReopenedFinding(row), gate = isGateFinding(row), unparsedGate = false;
  const { obj, tail, trimmed } = parseRawJsonWithTail(row.raw);
  if (obj) {
    if (isReopenedFinding(obj)) reopened = true;
    if (isGateFinding(obj)) gate = true;
    if (tail) {
      if (RAW_REOPENED_RE.test(tail)) reopened = true;
      if (RAW_GATE_RE.test(tail)) { gate = true; unparsedGate = true; }
    }
  } else if (trimmed) {
    if (RAW_REOPENED_RE.test(trimmed)) reopened = true;
    if (RAW_GATE_RE.test(trimmed)) { gate = true; unparsedGate = true; }
  }
  return { reopened, gate, unparsedGate };
}

export interface ColocatedMergedInspection {
  ok: boolean;
  reason?: string;
  attrs: Map<string, Record<string, unknown>>;
  hasReopened: boolean;
  hasGate: boolean;
  hasReopenedOrGate: boolean;
  hasUnrepresentedGate: boolean;
  rows: Array<Record<string, unknown>>;
}

function resolveContainedRegularFile(candidate: string, allowedDirReal: string): string | null {
  try {
    const abs = path.isAbsolute(candidate) ? candidate : path.resolve(allowedDirReal, candidate);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES) return null;
    const rp = fs.realpathSync(abs);
    const rel = path.relative(allowedDirReal, rp);
    return rel.startsWith('..') || path.isAbsolute(rel) ? null : rp;
  } catch { return null; }
}

/**
 * Inspect colocated review-ledger.jsonl / merged.jsonl beside any derived findings file and
 * monotonically hydrate derived rows. Fails closed on containment/size/parse errors, rejected
 * or mismatched judge verdicts, missing collected merged ids, or dropped merged blockers.
 */
export function inspectColocatedMerged(
  findingsFileReal: string,
  rows?: readonly Record<string, unknown>[],
  opts?: { runDirReal?: string; rawBuf?: Buffer },
): ColocatedMergedInspection {
  const emptyRows = rows ? rows.map(r => ({ ...r })) : [];
  const fail = (reason: string): ColocatedMergedInspection => ({
    ok: false, reason, attrs: new Map(), hasReopened: true, hasGate: true, hasReopenedOrGate: true, hasUnrepresentedGate: true, rows: emptyRows,
  });
  const base = path.basename(findingsFileReal);
  if (base === 'merged.jsonl' || base === 'review-ledger.jsonl') {
    return { ok: true, attrs: new Map(), hasReopened: false, hasGate: false, hasReopenedOrGate: false, hasUnrepresentedGate: false, rows: emptyRows };
  }
  const dir = path.dirname(findingsFileReal);
  let dirReal: string;
  try { dirReal = fs.realpathSync(dir); } catch { return fail('colocated_dir_unreadable'); }
  const allowedRoot = opts?.runDirReal ?? dirReal;
  const ledgerPath = path.join(dirReal, 'review-ledger.jsonl');
  const colocatedMergedPath = path.join(dirReal, 'merged.jsonl');
  const hasLedger = fs.existsSync(ledgerPath);
  const hasMerged = fs.existsSync(colocatedMergedPath);
  if (!hasLedger && !hasMerged) {
    return { ok: true, attrs: new Map(), hasReopened: false, hasGate: false, hasReopenedOrGate: false, hasUnrepresentedGate: false, rows: emptyRows };
  }
  const attrs = new Map<string, Record<string, unknown>>();
  const requiredIds = new Set<string>();
  const gateIds = new Set<string>();
  let hasReopened = false, hasGate = false, hasUnparsedGate = false, hasUnkeyedRequired = false;
  const processLine = (line: MergedLine): void => {
    const id = typeof line.id === 'string' && line.id.trim() ? line.id.trim() : '';
    const a = parseRawFindingAttrs(line.raw);
    const badLabel = badLabelValue(line.label);
    const mergedAttr: Record<string, unknown> | null = a || badLabel !== undefined ? { ...(a ?? {}), ...(badLabel !== undefined ? { severity_tier: badLabel } : {}) } : null;
    if (id && mergedAttr) attrs.set(id, mergedAttr);
    const gr = scanMergedRowGateReopened(line as unknown as Record<string, unknown>);
    if (gr.reopened) hasReopened = true;
    if (gr.gate) {
      hasGate = true;
      if (gr.unparsedGate || !id) hasUnparsedGate = true;
      else gateIds.add(id);
    }
    const noBlk = typeof line.raw === 'string' && statesNoBlocks(line.raw);
    const mergedObj: Record<string, unknown> = {
      ...(mergedAttr ?? {}),
      ...(id ? { id } : {}),
      severity: line.label,
      ...(noBlk && mergedAttr?.stated === undefined ? { stated: { blocks: 'no' } } : {}),
    };
    const r = rank(line.label);
    const mustKeep = findingBlocks(mergedObj) || isProtectedBlocker(mergedObj) || gr.gate || gr.reopened || badLabel !== undefined || (r !== null && r >= 4 && !noBlk);
    if (mustKeep) {
      if (id) requiredIds.add(id);
      else hasUnkeyedRequired = true;
    }
  };
  if (hasLedger) {
    const ledgerReal = resolveContainedRegularFile(ledgerPath, allowedRoot);
    if (!ledgerReal) return fail('colocated_ledger_unsafe');
    let events: LedgerEvent[];
    try { events = readLedger(ledgerReal); } catch { return fail('colocated_ledger_unreadable'); }
    const verdict = [...events].reverse().find(e => e.event === 'judge');
    if (verdict) {
      if (verdict.ok !== true) return fail('colocated_judge_rejected');
      if (typeof verdict.judged === 'string' && typeof verdict.judged_sha256 === 'string') {
        const judgedReal = resolveContainedRegularFile(verdict.judged, dirReal);
        if (judgedReal === findingsFileReal) {
          try {
            const text = opts?.rawBuf ? opts.rawBuf.toString('utf8') : fs.readFileSync(findingsFileReal, 'utf8');
            if (promptHash(text) !== verdict.judged_sha256) return fail('colocated_judge_sha_mismatch');
          } catch { return fail('colocated_judged_unreadable'); }
        }
      }
    }
    const qIds = quarantinedIds(events);
    const activeByFile = new Map<string, Set<string>>();
    const cl = classifyLedgerEvents(events);
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      if (e.event !== 'output' || typeof e.merged !== 'string' || !e.merged.trim()) continue;
      const co = cl.outputs.get(i);
      if (co && (co.quarantined || co.kind === 'superseded_quarantined' || co.kind === 'superseded_refusal' || co.kind === 'superseded_unavailable' || co.kind === 'voided_replaced')) continue;
      const activeIds = idsOf(e).filter(id => !qIds.has(id));
      const candidate = path.isAbsolute(e.merged) ? e.merged : path.resolve(dirReal, e.merged);
      if (!activeIds.length && !fs.existsSync(candidate)) continue;
      const set = activeByFile.get(candidate) ?? new Set<string>();
      for (const id of activeIds) set.add(id);
      activeByFile.set(candidate, set);
    }
    if (hasMerged && !activeByFile.has(colocatedMergedPath)) activeByFile.set(colocatedMergedPath, new Set<string>());
    for (const [mf, expectedIds] of activeByFile) {
      const lines = readSafeMergedJsonl(mf, dirReal);
      if (!lines) return fail('colocated_merged_unreadable');
      if (expectedIds.size > 0) {
        for (const id of expectedIds) {
          const line = lines.find(l => l.id === id);
          if (!line) return fail('colocated_merged_id_missing');
          processLine(line);
        }
      } else {
        for (const line of lines) {
          if (typeof line.id === 'string' && qIds.has(line.id)) continue;
          processLine(line);
        }
      }
    }
  } else {
    const mergedReal = resolveContainedRegularFile(colocatedMergedPath, allowedRoot);
    if (!mergedReal) return fail('colocated_merged_unsafe');
    const lines = readSafeMergedJsonl(mergedReal, dirReal);
    if (!lines) return fail('colocated_merged_unreadable');
    for (const line of lines) processLine(line);
  }
  const hydrated = emptyRows.map(f => {
    const ids = findingBareIds(f);
    for (const bid of ids) {
      const a = attrs.get(bid);
      if (a) return hydrateJudgedMonotonic(f, a);
    }
    return f;
  });
  if (rows !== undefined) {
    if (hasUnkeyedRequired) return fail('colocated_merged_unkeyed_blocker');
    const presentIds = new Set<string>();
    for (const f of hydrated) for (const bid of findingBareIds(f)) presentIds.add(bid);
    for (const reqId of requiredIds) if (!presentIds.has(reqId)) return fail('colocated_merged_blocker_dropped');
  }
  const hasUnrepresentedGate = hasUnparsedGate || (rows !== undefined && [...gateIds].some(gid => {
    const matches = hydrated.filter(f => findingBareIds(f).includes(gid));
    return matches.length === 0 || matches.some(m => !isGateFinding(m));
  }));
  return { ok: true, attrs, hasReopened, hasGate, hasReopenedOrGate: hasReopened || hasGate, hasUnrepresentedGate, rows: hydrated };
}

export function hydrateColocatedDerivedRows(
  findingsFileReal: string,
  rows: readonly Record<string, unknown>[],
  rawBuf?: Buffer,
  runDirReal?: string,
): { ok: true; rows: Array<Record<string, unknown>> } | { ok: false; reason: string } {
  const res = inspectColocatedMerged(findingsFileReal, rows, { rawBuf, runDirReal });
  return res.ok ? { ok: true, rows: res.rows } : { ok: false, reason: res.reason ?? 'colocated_merged_unreadable' };
}

function lineLocus(raw: string): string | null {
  try {
    const o = JSON.parse(raw);
    if (o && typeof o.path === 'string' && Number.isInteger(o.line)) return `${o.path.replace(/^\.\//, '')}:${o.line}`;
  } catch { /* a prose finding */ }
  return linePathLoci(raw)[0] ?? null;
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
  const rawAttrs = new Map<string, Record<string, unknown>>();
  const readers = new Map<string, string>();
  const loci = new Map<string, string | null>();
  const candidates = new Set<string>();
  const forcedBlockers = new Set<string>();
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
      const current = parseReplyWithMode(reader, text, raises, asked, 'attrs').findings;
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
        ghostIds.add(id);
        ranks.set(id, rank(ghost.label) ?? 0);
        unblocking.set(id, ghost.legacyRank);
        raws.set(id, ghost.raw);
        if (line.summary_candidate === true) candidates.add(id);
        readers.set(id, reader);
        loci.set(id, lineLocus(ghost.raw));
        continue;
      }
      const r = rank(line.label) ?? 0;
      const noBlk = statesNoBlocks(line.raw);
      ranks.set(id, r);
      if (noBlk) unblocking.set(id, r);
      raws.set(id, line.raw);
      const attrs = parseRawFindingAttrs(line.raw);
      const badLabel = badLabelValue(line.label);
      const mergedAttr: Record<string, unknown> | null = attrs || badLabel !== undefined ? { ...(attrs ?? {}), ...(badLabel !== undefined ? { severity_tier: badLabel } : {}) } : null;
      if (mergedAttr) rawAttrs.set(id, mergedAttr);
      const mergedObj: Record<string, unknown> = { ...(mergedAttr ?? {}), id, severity: line.label, ...(noBlk && mergedAttr?.stated === undefined ? { stated: { blocks: 'no' } } : {}) };
      if (findingBlocks(mergedObj)) forcedBlockers.add(id);
      if (line.summary_candidate === true) candidates.add(id);
      readers.set(id, reader);
      loci.set(id, lineLocus(line.raw));
    }
  }
  const verdict = [...events].reverse().find(e => e.event === 'judge');
  if (verdict?.ok === true) {
    const text = read(verdict.judged, 'judged set');
    if (promptHash(text) !== verdict.judged_sha256) fail(`judged set ${String(verdict.judged)} changed since judge`);
    const promotedByFold = new Set<string>();
    const judgedRows = jsonLines(text, String(verdict.judged)) as Array<JudgedLine & Record<string, unknown>>;
    const judgedById = new Map(judgedRows.map(j => [j.id, j]));
    const judgedLocus = (j: Record<string, unknown>): string | null => {
      for (const k of ['path', 'file'] as const) {
        if (typeof j[k] === 'string' && j[k].trim()) {
          const p = j[k].trim().replace(/^\.\//, '');
          const ln = Number.isInteger(j.line) ? `:${j.line}` : ':1';
          return `${p}${ln}`;
        }
      }
      if (typeof j.fingerprint === 'string' && j.fingerprint.includes(':')) {
        const m = /^([^:]+):(\d+)(?::|$)/.exec(j.fingerprint.trim());
        if (m && m[1] !== '?') return `${m[1]!.replace(/^\.\//, '')}:${m[2]}`;
      }
      return lineLocus(typeof j.reason === 'string' ? j.reason : '');
    };
    const hydrateJudged = (j: JudgedLine & Record<string, unknown>, stripBlocking = false): Record<string, unknown> =>
      hydrateJudgedMonotonic(j, rawAttrs.get(j.id), { stripBlocking });
    const judgedRowBlocks = (j: Record<string, unknown>, mergedNo: boolean): boolean => {
      if (rank(j.severity) === null) return true;
      const obj = mergedNo && j.stated === undefined ? { ...j, stated: { blocks: 'no' } } : j;
      return findingBlocks(obj) || (!isAuthorizedNonBlockingNote(obj) && isCriticalFinding(obj) && !mergedNo);
    };
    for (const j of judgedRows) forcedBlockers.delete(j.id);
    for (const j of judgedRows) {
      const jr = rank(j.severity);
      if (j.duplicate_of) {
        const jHyd = hydrateJudged(j);
        const srcRank = ranks.get(j.id) ?? 0;
        const srcUnblk = unblocking.get(j.id);
        const srcMergedNo = !ghostIds.has(j.id) && srcUnblk !== undefined && jr !== null && jr <= srcUnblk;
        const srcBlocks = forcedBlockers.has(j.id) || (srcRank >= 4 && !(srcRank <= (srcUnblk ?? -1))) || judgedRowBlocks(jHyd, srcMergedNo);
        const target = typeof j.duplicate_of === 'string' ? judgedById.get(j.duplicate_of) : undefined;
        const validTarget = Boolean(target && j.duplicate_of !== j.id && !target.duplicate_of);
        if (srcBlocks) {
          if (validTarget) {
            unblocking.delete(j.duplicate_of);
            promotedByFold.add(j.duplicate_of);
            forcedBlockers.add(j.duplicate_of);
            ranks.set(j.duplicate_of, Math.max(ranks.get(j.duplicate_of) ?? 0, Math.max(srcRank, 4)));
            const foldedLocus = loci.get(j.id) ?? judgedLocus(jHyd);
            if (!loci.get(j.duplicate_of) && foldedLocus) loci.set(j.duplicate_of, foldedLocus);
          } else {
            unblocking.delete(j.id);
            forcedBlockers.add(j.id);
            ranks.set(j.id, Math.max(srcRank, 4));
            if (!loci.get(j.id)) loci.set(j.id, judgedLocus(jHyd));
            continue;
          }
        }
        ranks.delete(j.id);
        forcedBlockers.delete(j.id);
        continue;
      }
      const jrNum = jr ?? 0;
      const dismissed = !promotedByFold.has(j.id) && !!j.reason?.trim()
        && (candidates.has(j.id) || summaryCandidate(raws.get(j.id) ?? '') || statedLowering(readers.get(j.id) ?? '', raws.get(j.id) ?? '', jrNum));
      const jHyd = hydrateJudged(j, dismissed);
      if (ghostIds.has(j.id) && jrNum >= 4 && (candidates.has(j.id) || !!j.reason?.trim())) {
        unblocking.delete(j.id);
        if (!loci.get(j.id)) {
          const rLocus = judgedLocus(jHyd);
          if (rLocus) loci.set(j.id, rLocus);
        }
      }
      const unblk = unblocking.get(j.id);
      const mergedNo = !promotedByFold.has(j.id) && unblk !== undefined && jr !== null && jr <= unblk;
      if (judgedRowBlocks(jHyd, mergedNo)) {
        forcedBlockers.add(j.id);
        if (!loci.get(j.id)) {
          const jLoc = judgedLocus(jHyd);
          if (jLoc) loci.set(j.id, jLoc);
        }
      }
      ranks.set(j.id, dismissed ? jrNum : Math.max(ranks.get(j.id) ?? 0, jrNum));
      if (!loci.has(j.id)) loci.set(j.id, judgedLocus(jHyd));
    }
  }
  return [...ranks].filter(([id, r]) => forcedBlockers.has(id) || (r >= 4 && !(r <= (unblocking.get(id) ?? -1)))).map(([id]) => ({ id, locus: loci.get(id) ?? null }));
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

export type ClassifiedOutputKind =
  | 'reviewed'
  | 'voided_replaced'
  | 'superseded_unavailable'
  | 'superseded_refusal'
  | 'superseded_quarantined'
  | 'unavailable'
  | 'refusal'
  | 'quarantined'
  | 'not_reviewed'
  | 'invalid';

export interface ClassifiedEpisode {
  at: number;
  next: number;
  reader: string;
  label: string;
  clean: boolean;
  quarantined: boolean;
  retriedClean: boolean;
  refusalRetried: boolean;
  collected: boolean;
  unavailable: boolean;
  mismatched: number;
  voided: number;
  blockedValid: boolean;
  lateAfterBlocked: boolean;
  cancelValid: boolean;
  lateAfterCancel: boolean;
  firstBlocked?: LedgerEvent;
  firstCancel?: LedgerEvent;
  sent: Array<{ e: LedgerEvent; i: number }>;
  outputs: Array<{ e: LedgerEvent; i: number }>;
  retryOf?: string;
}

export interface ClassifiedOutput {
  index: number;
  reader: string;
  episodeAt: number;
  kind: ClassifiedOutputKind;
  replacedSameEpisode: boolean;
  cyberPolicy: boolean;
  quarantined: boolean;
  renderAtIso?: string;
  refusal?: { code: 'cyber_policy_refused' | 'review_refused'; reason: string };
}

export interface ClassifiedLedger {
  episodes: ClassifiedEpisode[];
  outputs: Map<number, ClassifiedOutput>;
}

const sliceSuffix = (reader: string) => { const k = reader.indexOf('#'); return k >= 0 ? reader.slice(k) : ''; };
const hasUnavailableFlag = (o: LedgerEvent) => o.unavailable !== undefined && o.unavailable !== null && o.unavailable !== false;
const hasEmptyIds = (o: LedgerEvent) => o.ids === undefined || (Array.isArray(o.ids) && o.ids.length === 0);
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

function isEventReviewed(o: LedgerEvent, render?: LedgerEvent): boolean {
  if (o.event !== 'output' || typeof o.reader !== 'string') return false;
  if (o.review !== true || o.tree_ok === false || hasUnavailableFlag(o) || sameFamilyOutput(o)) return false;
  if (o.incomplete_input !== undefined || o.blocked_kind !== undefined) return false;
  if (o.ids !== undefined && !Array.isArray(o.ids)) return false;
  if (render && 'tree' in render) {
    const rt = renderTreeSha(render), ot = renderTreeSha(o);
    if (!rt || !ot || ot !== rt || o.reported_tree !== o.tree) return false;
    if (typeof render.tree === 'string' && typeof o.tree === 'string' && o.tree.trim() !== render.tree.trim()) return false;
  } else if (o.tree !== undefined || o.reported_tree !== undefined) {
    if (!renderTreeSha(o) || o.reported_tree !== o.tree) return false;
  }
  return true;
}

function eventRefusal(o: LedgerEvent): { code: 'cyber_policy_refused' | 'review_refused'; reason: string } | null {
  if (o.incomplete_input !== undefined || o.blocked_kind !== 'returned_refusal') return null;
  const code = o.refusal_code === 'cyber_policy_refused' ? 'cyber_policy_refused' : 'review_refused';
  const reason = typeof o.refusal_reason === 'string' && o.refusal_reason.trim() ? o.refusal_reason.trim() : code;
  return { code, reason };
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

export function normalizeRetryParent(parentReader: string, targetSuffix: string): string | null {
  const stripped = parentReader.replace(/#[2-9]\d*$/, '');
  if (!mayBeUnavailable(stripped)) return null;
  const suffix = sliceSuffix(stripped);
  if (targetSuffix) {
    if (suffix) return suffix === targetSuffix ? stripped : null;
    return `${stripped}${targetSuffix}`;
  }
  return suffix === '' ? stripped : null;
}

function chainsToEpisode(
  episodes: readonly ClassifiedEpisode[],
  events: readonly LedgerEvent[],
  candidate: ClassifiedEpisode,
  target: ClassifiedEpisode,
): boolean {
  const suffix = sliceSuffix(target.reader);
  const seen = new Set<number>([candidate.at]);
  let cur: ClassifiedEpisode | undefined = candidate;
  while (cur?.retryOf) {
    const parentReader = normalizeRetryParent(cur.retryOf, suffix);
    if (!parentReader) return false;
    if (parentReader === target.reader) return true;
    let parentEp: ClassifiedEpisode | undefined;
    for (let k = episodes.length - 1; k >= 0; k--) {
      const ep = episodes[k]!;
      if (ep.at < cur.at && ep.reader === parentReader) { parentEp = ep; break; }
    }
    if (!parentEp || parentEp.at <= target.at || seen.has(parentEp.at)) return false;
    if (!compatibleTrees(events[target.at], events[parentEp.at])) return false;
    seen.add(parentEp.at);
    cur = parentEp;
  }
  return false;
}

function episodeOutputsClean(
  inside: ReadonlyArray<{ e: LedgerEvent; i: number }>,
  r: LedgerEvent,
  hasRenderSha: boolean,
  hooks: ClassifyHooks,
): boolean {
  return inside.filter(({ e }) => e.event === 'output').every(({ e, i: oi }) => {
    const before = inside.filter(({ i }) => i < oi);
    if (before.some(({ e: be }) => be.event === 'blocked' || be.event === 'cancelled' || be.event === 'quarantined')) return false;
    const last = before.filter(({ e: be }) => be.event === 'sent').at(-1);
    if (!hasRenderSha || !last || last.e.sha256 !== r.sha256) return false;
    if (sameFamilyOutput(e)) return false;
    if (hooks.isReviewed(e, r)) return true;
    const after = inside.filter(({ i }) => i > oi);
    const nextReviewPos = after.findIndex(({ e: ae }) => ae.event === 'output' && hooks.isReviewed(ae, r));
    if (nextReviewPos < 0) return false;
    if (hasUnavailableFlag(e)) {
      return unavailableOutput(e) && e.review === false && hasEmptyIds(e) && e.blocked_kind === undefined && !/cyber_policy/i.test(String(e.unavailable));
    }
    return e.review === false && hasEmptyIds(e) && after.slice(0, nextReviewPos).some(({ e: ae }) => ae.event === 'sent' && ae.sha256 === r.sha256);
  });
}

interface ClassifyHooks {
  isReviewed: (o: LedgerEvent, render?: LedgerEvent) => boolean;
  refusalOf: (reader: string, o: LedgerEvent, render?: LedgerEvent) => { code: 'cyber_policy_refused' | 'review_refused'; reason: string } | null;
}

const PURE_CLASSIFY_HOOKS: ClassifyHooks = {
  isReviewed: isEventReviewed,
  refusalOf: (_reader, o) => eventRefusal(o),
};

function classifyLedgerEventsWithHooks(events: readonly LedgerEvent[], hooks: ClassifyHooks): ClassifiedLedger {
  const renders = events.flatMap((e, i) => (e.event === 'rendered' ? [i] : []));
  const episodes: ClassifiedEpisode[] = renders.map((at, n) => {
    const r = events[at]!;
    const reader = String(r.reader);
    const next = renders.slice(n + 1).find(j => events[j]!.reader === reader) ?? events.length;
    const nth = renders.slice(0, n + 1).filter(j => events[j]!.reader === reader).length;
    const label = nth > 1 ? `${reader}@${nth}` : reader;
    const hasRenderSha = typeof r.sha256 === 'string' && r.sha256.length > 0;
    const inside = events.map((e, i) => ({ e, i })).filter(({ e, i }) => i > at && i < next && e.reader === reader);
    const sent = inside.filter(({ e }) => e.event === 'sent');
    let mismatched = 0, epVoided = 0;
    for (const s of sent.filter(({ e }) => !hasRenderSha || e.sha256 !== r.sha256)) {
      const after = inside.find(({ e, i }) => i > s.i && (e.event === 'output' || (e.event === 'sent' && hasRenderSha && e.sha256 === r.sha256)));
      if (after?.e.event === 'sent') epVoided++; else mismatched++;
    }
    const lastMatch = hasRenderSha ? [...sent].reverse().find(({ e }) => e.sha256 === r.sha256) : undefined;
    const outputs = lastMatch ? inside.filter(({ e, i }) => e.event === 'output' && i > lastMatch.i) : [];
    const collected = outputs.some(({ e }) => hooks.isReviewed(e, r));
    const unavailable = !collected && outputs.some(({ e }) => unavailableOutput(e));
    const firstBlocked = inside.find(({ e }) => e.event === 'blocked' && e.kind === 'pre_dispatch_incompatible' && typeof e.reason === 'string' && e.reason.trim().length > 0 && hasRenderSha && e.brief_sha === r.sha256);
    const blockedValid = firstBlocked !== undefined && !inside.some(({ e, i }) => i < firstBlocked.i && (e.event === 'sent' || e.event === 'output' || e.event === 'quarantined' || e.event === 'cancelled'));
    const lateAfterBlocked = blockedValid && inside.some(({ e, i }) => i > firstBlocked!.i && (e.event === 'sent' || e.event === 'output'));
    const firstCancel = inside.find(({ e }) => e.event === 'cancelled' && typeof e.reason === 'string' && e.reason.trim().length > 0 && hasRenderSha && e.rendered === r.sha256);
    const cancelValid = !blockedValid && firstCancel !== undefined && !inside.some(({ e, i }) => i < firstCancel.i && (e.event === 'output' || e.event === 'quarantined' || e.event === 'blocked'));
    const lateAfterCancel = cancelValid && inside.some(({ e, i }) => i > firstCancel!.i && (e.event === 'sent' || e.event === 'output'));
    const quarantined = inside.some(({ e }) => e.event === 'quarantined');
    const clean = hasRenderSha && !quarantined && mismatched === 0 && !blockedValid && !cancelValid && collected && episodeOutputsClean(inside, r, hasRenderSha, hooks);
    const retryOf = typeof r.retry_of === 'string' && r.retry_of.trim() ? r.retry_of.trim() : undefined;
    return {
      at, next, reader, label, clean, quarantined, retriedClean: false, refusalRetried: false,
      collected, unavailable, mismatched, voided: epVoided,
      blockedValid, lateAfterBlocked, cancelValid, lateAfterCancel,
      ...(firstBlocked ? { firstBlocked: firstBlocked.e } : {}),
      ...(firstCancel ? { firstCancel: firstCancel.e } : {}),
      sent, outputs, ...(retryOf ? { retryOf } : {}),
    };
  });

  for (const p of episodes) {
    if (!mayBeUnavailable(p.reader)) continue;
    const suffix = sliceSuffix(p.reader);
    p.retriedClean = episodes.some(q =>
      q.at > p.at && q.reader !== p.reader && q.clean
      && mayBeUnavailable(q.reader) && sliceSuffix(q.reader) === suffix
      && compatibleTrees(events[p.at], events[q.at])
      && (q.retryOf ? chainsToEpisode(episodes, events, q, p) : true),
    );
    if (!p.collected && !p.unavailable && p.retriedClean) {
      p.refusalRetried = p.outputs.some(({ e }) =>
        !sameFamilyOutput(e) && e.review === false && hasEmptyIds(e) && !hasUnavailableFlag(e)
        && hooks.refusalOf(p.reader, e, events[p.at])?.code === 'cyber_policy_refused',
      );
    }
  }

  const outputs = new Map<number, ClassifiedOutput>();
  for (let i = 0; i < events.length; i++) {
    const o = events[i]!;
    if (o.event !== 'output') continue;
    const reader = typeof o.reader === 'string' ? o.reader : '';
    const p = reader ? episodes.find(q => q.reader === reader && q.at < i && i < q.next) : undefined;
    const render = p ? events[p.at]! : undefined;
    const renderAtIso = typeof render?.at === 'string' ? render.at : undefined;
    const base = { index: i, reader, episodeAt: p?.at ?? -1, replacedSameEpisode: false, cyberPolicy: false, quarantined: false, ...(renderAtIso ? { renderAtIso } : {}) };
    if (!p || !render) { outputs.set(i, { ...base, kind: 'invalid' }); continue; }

    const hasRenderSha = typeof render.sha256 === 'string' && render.sha256.length > 0;
    const epBefore = events.slice(p.at + 1, i).filter(e => e.reader === reader);
    const lastSent = epBefore.filter(e => e.event === 'sent').at(-1);
    const disqualifiedBefore = epBefore.some(e => e.event === 'blocked' || e.event === 'cancelled' || e.event === 'quarantined');
    const sendOk = !disqualifiedBefore && hasRenderSha && !!lastSent && lastSent.sha256 === render.sha256 && p.mismatched === 0;
    const quarantinedAfter = events.slice(i + 1, p.next).some(e => e.event === 'quarantined' && e.reader === reader);
    const hasUnavail = hasUnavailableFlag(o);
    const validUnavail = unavailableOutput(o) && o.review === false && hasEmptyIds(o) && o.blocked_kind === undefined;

    if (quarantinedAfter) {
      const malformed = sameFamilyOutput(o) || (o.ids !== undefined && !Array.isArray(o.ids)) || (hasUnavail && !validUnavail);
      if (!sendOk || malformed) { outputs.set(i, { ...base, kind: 'invalid', quarantined: true }); continue; }
      const laterCleanSame = episodes.some(q =>
        q.at >= p.next && q.reader === p.reader && compatibleTrees(render, events[q.at])
        && (q.clean || q.refusalRetried || (q.unavailable && q.retriedClean)),
      );
      outputs.set(i, { ...base, kind: laterCleanSame ? 'superseded_quarantined' : 'quarantined', quarantined: true });
      continue;
    }

    if (!sendOk) { outputs.set(i, { ...base, kind: 'invalid' }); continue; }
    if (hooks.isReviewed(o, render)) { outputs.set(i, { ...base, kind: 'reviewed' }); continue; }

    const later = events.slice(i + 1, p.next);
    const reviewIdx = later.findIndex(e => e.event === 'output' && e.reader === reader && hooks.isReviewed(e, render));
    const replacedSameEpisode = reviewIdx > 0 && later.slice(0, reviewIdx).some(e => e.event === 'sent' && e.reader === reader && e.sha256 === render.sha256);
    const refusal = hooks.refusalOf(reader, o, render);
    const validRefusal = !!refusal && !sameFamilyOutput(o) && o.review === false && hasEmptyIds(o) && !hasUnavail;

    if (hasUnavail) {
      if (!validUnavail || refusal) { outputs.set(i, { ...base, kind: 'invalid' }); continue; }
      const cyberPolicy = /cyber_policy/i.test(String(o.unavailable));
      const sameEpClean = !cyberPolicy && p.clean && later.some(e => e.event === 'output' && e.reader === reader && hooks.isReviewed(e, render));
      const laterSameClean = !cyberPolicy && episodes.some(q => q.at > p.at && q.reader === p.reader && q.clean && compatibleTrees(render, events[q.at]));
      const superseded = p.retriedClean || sameEpClean || laterSameClean;
      outputs.set(i, { ...base, kind: superseded ? 'superseded_unavailable' : 'unavailable', replacedSameEpisode, cyberPolicy });
      continue;
    }

    if (replacedSameEpisode && p.clean && o.review === false && hasEmptyIds(o)) {
      outputs.set(i, { ...base, kind: 'voided_replaced', replacedSameEpisode: true, ...(refusal ? { refusal, cyberPolicy: refusal.code === 'cyber_policy_refused' } : {}) });
      continue;
    }

    if (validRefusal && refusal) {
      const cyberPolicy = refusal.code === 'cyber_policy_refused';
      const superseded = cyberPolicy && mayBeUnavailable(reader) && p.retriedClean;
      outputs.set(i, { ...base, kind: superseded ? 'superseded_refusal' : 'refusal', replacedSameEpisode, cyberPolicy, refusal });
      continue;
    }

    const validNotReviewed = o.review === false && hasEmptyIds(o) && !hasUnavail && !validRefusal && !sameFamilyOutput(o)
      && o.blocked_kind === undefined && o.tree_ok !== false
      && ('tree' in render
        ? (!!renderTreeSha(render) && renderTreeSha(o) === renderTreeSha(render) && o.reported_tree === o.tree)
        : (o.tree === undefined && o.reported_tree === undefined) || (!!renderTreeSha(o) && o.reported_tree === o.tree));
    if (validNotReviewed) {
      outputs.set(i, { ...base, kind: 'not_reviewed', replacedSameEpisode });
      continue;
    }

    outputs.set(i, { ...base, kind: 'invalid', replacedSameEpisode, ...(refusal ? { refusal, cyberPolicy: refusal.code === 'cyber_policy_refused' } : {}) });
  }
  return { episodes, outputs };
}

/** Pure event-array episode and supersession classifier (zero disk reads) sharing verify()'s exact state machine. */
export function classifyLedgerEvents(events: readonly LedgerEvent[]): ClassifiedLedger {
  return classifyLedgerEventsWithHooks(events, PURE_CLASSIFY_HOOKS);
}

/** Replay every check from a finished run's ledger: briefs dispatched as rendered, outputs merged as returned, judgment without loss. */
export function verify(ledger: string): { rows: VerifyRow[]; clean: boolean; briefs: number; voided: number; unavailable: number; cancelled: number; blocked: ReviewBlockedRecord[]; verdicts: { asked: number; agree: number } } {
  const events = readLedger(ledger);
  const rows: VerifyRow[] = [];
  const verdicts: VerifyRow[] = [];
  const blocked: ReviewBlockedRecord[] = [];
  const short = (s: unknown) => (typeof s === 'string' ? s.slice(0, 12) : '-');
  const renders = events.flatMap((e, i) => (e.event === 'rendered' ? [i] : []));
  const classified = classifyLedgerEventsWithHooks(events, {
    isReviewed: (o, render) => !sameFamilyOutput(o) && reviewed(o, render),
    refusalOf: (reader, o, render) => {
      const txt = unchangedOutput(o);
      const ic = txt !== undefined ? checkRequiredInput(txt) : { ok: true };
      return outputRefusal(reader, o, txt, !ic.ok && !!ic.explicit, render);
    },
  });
  const { episodes } = classified;
  let voided = 0, cancelled = 0;
  const differs: string[] = [];
  for (const p of episodes) {
    const r = events[p.at]!;
    // A later render into the same path overwrote this one's file by design; only the newest render of a path can check it.
    const overwritten = renders.some(j => j > p.at && events[j]!.file === r.file);
    let fileNow = '';
    try { fileNow = !overwritten && typeof r.file === 'string' && fs.existsSync(r.file) ? promptHash(fs.readFileSync(r.file, 'utf8')) : ''; } catch { /* unreadable */ }
    voided += p.voided;
    const blockedSupersededClean = p.blockedValid && !p.lateAfterBlocked
      && episodes.some(q => q.at > p.at && q.reader === p.reader && q.clean && compatibleTrees(r, events[q.at]));
    const status = p.mismatched ? 'MISMATCH'
      : p.blockedValid ? (blockedSupersededClean ? 'SUPERSEDED' : 'BLOCKED')
      : p.cancelValid ? (p.lateAfterCancel ? 'CANCELLED' : (p.next < events.length ? 'SUPERSEDED' : 'CANCELLED'))
      : p.collected ? 'MATCH'
      : p.refusalRetried ? 'SUPERSEDED'
      : p.unavailable ? 'UNAVAILABLE'
      : !p.sent.length ? 'NOT_SENT'
      : 'NOT_COLLECTED';
    const payload = r.payload as { file?: unknown; sha256?: unknown } | undefined;
    let payloadNow: string | null = null;
    if (!overwritten && payload && typeof payload.file === 'string') { try { payloadNow = createHash('sha256').update(fs.readFileSync(payload.file)).digest('hex'); } catch { payloadNow = ''; } }
    const tampered = (fileNow && fileNow !== r.sha256 ? ' file_changed_since_render' : '') + (payloadNow !== null && payloadNow !== payload!.sha256 ? ' payload_changed_since_render' : '');
    // A fetch violation quarantined this dispatch; it counts only once a later render of the same reader replaced it.
    const quarantine = p.quarantined ? (p.next < events.length ? 'SUPERSEDED' : 'QUARANTINED') : null;
    const finalStatus = quarantine ?? (tampered ? 'MISMATCH' : status);
    const cancelDetail = p.cancelValid && !quarantine && !tampered && !p.mismatched
      ? `${finalStatus === 'SUPERSEDED' ? ' cancelled' : ''} reason=${JSON.stringify(String(p.firstCancel!.reason).trim())}${p.lateAfterCancel ? ' late_after_cancel' : ''}`
      : '';
    if (cancelDetail) cancelled++;
    let blockedDetail = '';
    if (p.blockedValid && !quarantine && !tampered && !p.mismatched) {
      const b = p.firstBlocked!;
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
      blockedDetail = `${finalStatus === 'SUPERSEDED' ? ' blocked' : ''} kind=${rec.kind} review_complete=false next_action=${rec.next_action} reason=${JSON.stringify(rec.reason)}${p.lateAfterBlocked ? ' late_after_blocked' : ''}`;
    }
    rows.push({ kind: 'BRIEF', reader: p.label, status: finalStatus, detail: `rendered=${short(r.sha256)} sent=${p.sent.map(({ e }) => short(e.sha256)).join(',') || '-'}${p.voided ? ` voided=${p.voided}` : ''}${!p.cancelValid && !p.blockedValid && p.outputs.length && !p.collected && !p.unavailable ? ' not_reviewed' : ''}${cancelDetail}${blockedDetail}${tampered}${quarantine ? ' quarantined' : ''}` });
  }
  for (const [i, o] of events.entries()) {
    if (o.event !== 'output') continue;
    const reader = String(o.reader);
    const p = episodes.find(q => q.reader === reader && q.at < i && i < q.next);
    const co = classified.outputs.get(i);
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
      const inputCheck = text !== undefined ? checkRequiredInput(text) : { ok: true };
      const explicitIncomplete = !inputCheck.ok && !!inputCheck.explicit;
      const refusal = outputRefusal(reader, o, text, explicitIncomplete, render);
      const treeMissingOrOk = treeHolds(render, text) || (text !== undefined && checkReviewedTree(text, typeof render?.tree === 'string' ? render.tree : null).reported === 'none');
      if (unavailableOutput(o)) { status = 'UNAVAILABLE'; notes.push(`reason=${JSON.stringify(o.unavailable)}`); }
      else if (co?.replacedSameEpisode) { status = 'VOIDED'; voided++; notes.push('replaced_by_a_review'); }
      else if (refusal?.code === 'cyber_policy_refused' && p && p.retriedClean) { status = 'VOIDED'; voided++; notes.push('replaced_by_retry'); }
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
