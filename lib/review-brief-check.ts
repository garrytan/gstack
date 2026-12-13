/**
 * review-brief-check — pure reply-integrity helpers (prompt hashing, REVIEWED_TREE
 * verification, required-input completeness checks) kept separate from lib/review-brief.ts
 * so installed lib/ consumers (review-ledger, state-matrix, gstack-ship-receipt) never
 * pull ../scripts/resolvers/* into bin/+lib/ installs.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The hash every brief and every dispatched prompt is compared by: sha256 of the text without trailing whitespace. */
export function promptHash(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n').replace(/\s+$/, '')).digest('hex');
}

const realDir = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/**
 * One REVIEWED_TREE line as "<tree> <toplevel>", or null. A list marker, heading mark or `printed:` label (GST-776, also after the echoed `cd … && echo …` command on the same line) may lead it, and a whole-line `**…**` or
 * backtick wrapper, a bold label and backticks around the sha or the whole path are removed; the path's own characters are kept.
 */
function parseTreeLine(line: string): string | null {
  const label = /^(?:\*\*[Pp]rinted:\*\*|[Pp]rinted:)\s+/;
  let t = line.trim().replace(/^(?:[-*>]\s+|\d+[.)]\s+|#+\s+)/, '');
  const echoed = /\s(?:\*\*[Pp]rinted:\*\*|[Pp]rinted:)\s+(?=\S)/.exec(t);
  if (echoed && t.startsWith('cd ')) t = t.slice(echoed.index + 1);
  t = t.replace(label, '');
  for (const w of ['**', '`']) if (t.length > 2 * w.length && t.startsWith(w) && t.endsWith(w)) t = t.slice(w.length, -w.length).trim();
  t = t.replace(label, '');
  const m = /^(?:\*\*REVIEWED_TREE:\*\*|REVIEWED_TREE:)\s+`?([0-9a-f]{40,64})`?\s+(.+)$/.exec(t);
  if (!m) return null;
  const p = m[2]!.length > 2 && m[2]!.startsWith('`') && m[2]!.endsWith('`') ? m[2]!.slice(1, -1) : m[2]!;
  return `${m[1]} ${realDir(p)}`;
}

export const isReviewedTreeLine = (line: string) => parseTreeLine(line) !== null;
/** The checkout a reply says it reviewed: its first REVIEWED_TREE line (a later one may be quoted inside a finding); null with none. */
const reportedTree = (output: string): string | null => output.replace(/\r\n/g, '\n').split('\n').map(parseTreeLine).find(t => t !== null) ?? null;

/** moved: the reply reviewed the named checkout, but at another tree than the one its brief was rendered on. */
export type TreeCheck = { ok: boolean; moved: boolean; expected: string; reported: string };
/** Whether a reply's REVIEWED_TREE line is the fingerprint recorded when its brief was rendered (GST-482). */
export function checkReviewedTree(output: string, expected: string | null): TreeCheck {
  const reported = reportedTree(output);
  const ok = expected !== null && reported === expected;
  const top = (t: string) => t.slice(t.indexOf(' ') + 1);
  return { ok, moved: !ok && !!reported && expected !== null && top(reported) === top(expected),
    expected: expected ?? 'none (the checkout was unreadable at render)', reported: reported ?? 'none' };
}

export type RequiredInputCheck = { ok: boolean; reason?: string; explicit?: boolean };

const INCOMPLETE_MARKER_RE = /^(?:[-*+>]\s+)?(?:\*{2})?(?:MISSING_REQUIRED_INPUT|INCOMPLETE_REVIEW)(?:\*{2}\s*:\s*|\s*:\s*(?:\*{2}\s*)?)(.*)$/;
const NOT_REVIEWED_VERDICT_RE = /^(?:[-*+>]\s+)?(?:\*{2})?VERDICT(?:\*{2})?\s*:\s*NOT_REVIEWED\b.*$/;
const CODE_LOCUS_RE = /(?:[\w.-]+\/)+[\w.-]+:\d+|[\w.-]+\.\w+:\d+/;
const FINDING_LEAD_RE = /^(?:[-*+]\s+|\d+[.)]\s+)?(?:\*{1,2})?(?:\[(?:P[0-3]|CRITICAL|HIGH|MEDIUM|LOW|FIXABLE|INVESTIGATE)\]|(?:P[0-3]|CRITICAL|HIGH|MEDIUM|LOW|FIXABLE|INVESTIGATE)(?:\*{1,2})?\s*[:\-\u2014\u2013])/i;
const FINDING_CONT_RE = /^(?:[-*+]\s+)?(?:\*{1,2})?(?:impact|failure\s+mode|fix|remediation|root\s+cause|cause|evidence|repro|reproduction|effect|risk|trigger|scenario)(?:\*{1,2})?\s*:/i;
const VERIFICATION_LEAD_RE = /^(?:[-*+>\s#*`]*)(?:verified|confirmed|checked|tested|tests?\s+(?:prove|confirm|verify|check|cover)|ensures?|proves?)\s+that\b/i;
const CODE_BEHAVIOR_RE = /\b(?:if\s+(?:a|an|any|the)\b|when\s+(?:a|an|any)\b|whenever\b|whether\b|fails?\s+closed\b|rejects?\b|refuses?\b|throws?\b|guards?\s+against\b|prevents?\b|before\s+this\s+fix\b|in\s+the\s+old\s+code\b|previously\b|(?:a\s+)?reviewers?\s+(?:might|may|could|would)\b)/i;
const FIRST_PERSON_UNREAD_RE = /\bI\s+(?:could\s+not|couldn't|cannot|can't|did\s+not|didn't|was\s+unable\s+to|failed\s+to|skipped|omitted)\b/i;
const NEGATED_SUBJECT_RE = /(?:^|[\s([{"'\u201c,;:-])(?:no(?:\s+(?:part|section|portion|piece|item|file|line|element|entry|entries|one)s?(?:\s+of)?)?|none\s+of|nothing\s+(?:in|from|of)|neither|nor|zero|not\s+(?:a|an|any|one)(?:\s+single)?)\s+$/i;
const MISSING_END = '(?=$|[.,;:!?)\\]\\u2014\\u2013-]|\\s+(?:and|or|so|because|since|from|at|in|under|on|outside|here|altogether|completely|entirely)\\b)';
const CHECKLIST_OR_INPUT = '(?:(?:the|an?|any|this|that|its|our)\\s+)?(?:(?:external|required|specialist|red[- ]team|cross[- ]cutting|targeted|review|batched|included|installed|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\\s+){0,3}(?:checklists?(?:\\s+files?)?|targeted\\s+briefs?|required\\s+(?:review\\s+)?inputs?)';
const DIFF_INPUT = '(?:(?:the|an?|any|this|that|its|our)\\s+)?(?:supplied\\s+)?(?:branch\\s+)?diff(?:\\s+file)?';
const PASSIVE_UNREAD_SUFFIX = `(?:\\s+(?:at|in|from|under)\\s+\\S+)?\\s+(?:(?:was|were|is|are|remained|stays?)\\s+(?:outside\\s+(?:the\\s+)?(?:(?:permitted|allowed|review|workspace|project)\\s+)?(?:checkout|workspace|boundary|repo(?:sitory)?)(?:\\s+and\\s+(?:was|were|could)\\s+not\\s+(?:be\\s+)?(?:read|opened|accessed|loaded))?|not\\s+(?:read|opened|loaded|provided(?!\\s+with\\b)|included|accessible|available|found)|unreadable|missing${MISSING_END}|unavailable|inaccessible|skipped|omitted)|(?:could\\s+not|couldn't|cannot|can't)\\s+be\\s+(?:read|opened|loaded|accessed|found|applied|inspected))\\b`;
const ACTIVE_UNREAD_PREFIX = '\\b(?:(?:could\\s+not|couldn\'t|unable\\s+to|cannot|can\'t|failed\\s+to|did\\s+not|didn\'t)\\s+(?:be\\s+)?(?:read|open|load|access|inspect|apply|follow|find|review|use|have\\s+access\\s+to)|(?:skipped|omitted)(?:\\s+(?:reading|opening|loading|accessing|applying|inspecting|checking|reviewing|following))?|without\\s+(?:reading|accessing|opening|loading|applying|having\\s+access\\s+to))\\s+';
const CHECKLIST_PASSIVE_UNREAD_RE = new RegExp(`\\b${CHECKLIST_OR_INPUT}${PASSIVE_UNREAD_SUFFIX}`, 'gi');
const CHECKLIST_ACTIVE_UNREAD_RE = new RegExp(`${ACTIVE_UNREAD_PREFIX}${CHECKLIST_OR_INPUT}\\b`, 'gi');
const CHECKLIST_SKIPPED_RE = /\b(?:skipped|omitted)\s+(?:the\s+)?(?:(?:external|required|specialist|red[- ]team|cross[- ]cutting|targeted|review|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\s+){0,3}(?:checklists?(?:\s+files?)?|targeted\s+briefs?|required\s+(?:review\s+)?inputs?)\b/gi;
const CHECKLIST_STATUS_UNREAD_RE = /^(?:[-*+>\s#*`]*)(?:(?:note|warning|caveat|coverage|limitation|status)\s*:\s*)?(?:(?:missing|unreadable|unavailable|unread|skipped)\s+(?:external\s+|required\s+|specialist\s+|red[- ]team\s+|cross[- ]cutting\s+)?(?:checklists?(?:\s+files?)?|targeted\s+briefs?|required\s+(?:review\s+)?inputs?)|(?:external\s+|required\s+|specialist\s+|red[- ]team\s+|cross[- ]cutting\s+)?(?:checklists?(?:\s+files?)?|targeted\s+briefs?|required\s+(?:review\s+)?inputs?)\s+(?:missing|unreadable|unavailable|unread|not\s+read|not\s+provided|not\s+found|skipped|omitted))(?:\s*[:—–(.-]|$)/i;
const DIFF_PASSIVE_UNREAD_RE = new RegExp(`\\b${DIFF_INPUT}${PASSIVE_UNREAD_SUFFIX}`, 'gi');
const DIFF_ACTIVE_UNREAD_RE = new RegExp(`${ACTIVE_UNREAD_PREFIX}${DIFF_INPUT}\\b`, 'gi');
const WHOLE_DIFF_RE = /\b(?:supplied|branch|full|whole|pr)\s+diff\b/i;
const DIFF_FAILURE_RE = /\b(?:could\s+not|couldn't|cannot|can't|unable\s+to|failed\s+to|unreadable|unavailable|inaccessible|missing)\b/i;
const EXCLUDED_SUBJECT = '(?:tests?|fixtures?|specs?|excluded(?:\\s+(?:paths?|files?))?|forbid_paths|review_exclude_paths)';
const EXCLUDED_DIFF_RE = new RegExp(`\\b${EXCLUDED_SUBJECT}\\s+(?:files?\\s+)?diffs?\\b|\\bdiff(?:\\s+file)?\\s+(?:of|for|in|under|on)\\s+(?:the\\s+)?${EXCLUDED_SUBJECT}\\b|\\b${EXCLUDED_SUBJECT}\\b[^.;:!?]*?\\b(?:from|in|of)\\s+(?:the\\s+)?diff\\b`, 'i');
const EXTERNAL_COPY_RE = /\b(?:from\s+disk|on\s+disk|on-disk|disk\s+copy|external(?:\s+(?:copy|file|path))?|installed\s+(?:copy|file|path)|install\s+path|from\s+(?:the\s+)?filesystem)\b|~\/|(?:^|\s)\/[\w.-]+\//i;
const EMBEDDED_WORD_RE = /\b(?:embedded|inline|inlined|supplied|provided|included)\b/i;
const EMBEDDED_APPLIED_RE = /\b(?:applied|used|followed|read|checked|reviewed\s+(?:against|with|using))\s+(?:all\s+)?(?:the\s+)?(?:embedded|inline|inlined|supplied|provided|included)\s+(?:(?:required|specialist|red[- ]team|cross[- ]cutting|targeted|review|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\s+){0,2}(checklists?)\b|\b(?:embedded|inline|inlined|supplied|provided|included)\s+(?:(?:required|specialist|red[- ]team|cross[- ]cutting|targeted|review|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\s+){0,2}(checklists?)\s+(?:was|were)\s+(?:applied|used|followed|read|checked)\b/i;
const SPECIALIST_NAME_RE = /\b(red[- ]team|cross[- ]cutting|targeted|testing|security|maintainability|performance|data[- ]migration|api[- ]contract|design|simplification|state[- ]machines)\b/i;

function isExcludedDiffOmission(clause: string): boolean {
  if (WHOLE_DIFF_RE.test(clause) || DIFF_FAILURE_RE.test(clause)) return false;
  return EXCLUDED_DIFF_RE.test(clause);
}

function isDiskChecklistSuperseded(line: string, clause: string): boolean {
  if (!EXTERNAL_COPY_RE.test(clause) || EMBEDDED_WORD_RE.test(clause)) return false;
  const applied = EMBEDDED_APPLIED_RE.exec(line);
  if (!applied) return false;
  const unreadSpec = SPECIALIST_NAME_RE.exec(clause)?.[1]?.toLowerCase().replace(/\s+/g, '-');
  if (!unreadSpec) return true;
  const appliedPlural = (applied[1] ?? applied[2] ?? '').toLowerCase().endsWith('s');
  if (appliedPlural) return true;
  const appliedSpec = SPECIALIST_NAME_RE.exec(applied[0])?.[1]?.toLowerCase().replace(/\s+/g, '-');
  return !appliedSpec || appliedSpec === unreadSpec;
}

function stripQuotedText(line: string): string {
  return line
    .replace(/"[^"\n]*"/g, '""')
    .replace(/\u201c[^\u201d\n]*\u201d/g, '""')
    .replace(/`([^`\n]+)`/g, (_, inner: string) => (inner.trim().split(/\s+/).length <= 2 ? '<ref>' : '""'));
}

function matchesAffirmative(s: string, re: RegExp): boolean {
  for (const m of s.matchAll(re)) {
    if (!NEGATED_SUBJECT_RE.test(s.slice(0, m.index ?? 0))) return true;
  }
  return false;
}

/**
 * Whether a reader's reply fulfilled its required review inputs: rejects explicit incomplete markers
 * (MISSING_REQUIRED_INPUT, INCOMPLETE_REVIEW, VERDICT: NOT_REVIEWED) and prose admissions that a
 * required checklist, targeted brief, or branch diff was outside the permitted checkout, missing,
 * unreadable, skipped, or not read. Normal test/fixture summary mode, policy exclusions, negated
 * coverage attestations, disk-copy notes confirming the embedded checklist was applied, defect prose
 * ("the diff is missing <X>"), finding continuation lines, JSON findings, code blocks, and quoted
 * descriptions of PR code stay accepted.
 */
export function checkRequiredInput(output: string): RequiredInputCheck {
  let inFence = false;
  let inFinding = false;
  for (const rawLine of output.replace(/\r\n/g, '\n').split('\n')) {
    const t = rawLine.trim();
    if (/^`{3,}|^~{3,}/.test(t)) { inFence = !inFence; continue; }
    if (inFence || !t) continue;
    const marker = INCOMPLETE_MARKER_RE.exec(t);
    if (marker) return { ok: false, explicit: true, reason: marker[1]!.replace(/[*`]+$/g, '').trim().slice(0, 200) || 'missing required review input' };
    if (NOT_REVIEWED_VERDICT_RE.test(t)) return { ok: false, explicit: true, reason: 'reader reported VERDICT: NOT_REVIEWED' };
    if (t.startsWith('{')) {
      try { const o = JSON.parse(t); if (o && typeof o === 'object') { inFinding = false; continue; } } catch { /* not JSON */ }
    }
    const indented = rawLine.length > rawLine.trimStart().length;
    const findingLike = CODE_LOCUS_RE.test(t) || FINDING_LEAD_RE.test(t);
    const findingCont = FINDING_CONT_RE.test(t);
    if (findingLike) inFinding = true;
    else if (!indented && !findingCont) inFinding = false;
    if (VERIFICATION_LEAD_RE.test(t)) continue;
    const lineInFinding = findingLike || findingCont || (indented && inFinding);
    const cleanLine = stripQuotedText(t);
    for (const sentence of cleanLine.split(/(?<=[.!?])\s+|\s*;\s+|\s*,\s+(?=(?:but|though|although|however|yet|so)\b)/i)) {
      const s = sentence.trim();
      if (!s || CODE_BEHAVIOR_RE.test(s)) continue;
      if (lineInFinding && !FIRST_PERSON_UNREAD_RE.test(s)) continue;
      if (matchesAffirmative(s, CHECKLIST_PASSIVE_UNREAD_RE) || matchesAffirmative(s, CHECKLIST_ACTIVE_UNREAD_RE) || matchesAffirmative(s, CHECKLIST_SKIPPED_RE) || CHECKLIST_STATUS_UNREAD_RE.test(s)) {
        if (!isDiskChecklistSuperseded(cleanLine, s)) return { ok: false, reason: t.slice(0, 200) };
      }
      if (!isExcludedDiffOmission(s) && (matchesAffirmative(s, DIFF_PASSIVE_UNREAD_RE) || matchesAffirmative(s, DIFF_ACTIVE_UNREAD_RE))) {
        return { ok: false, reason: t.slice(0, 200) };
      }
    }
  }
  return { ok: true };
}
