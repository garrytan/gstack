/**
 * pr-body-shape — the shape every PR body takes (R76 as amended 2026-11-15, docs/writing-prs.md): at most three
 * visible lines before anything folded (what changed for a user, why, and anything the reader has to do), every
 * other section folded into a `<details>` block, and the Agent notes section (lib/agent-notes.ts), which holds the
 * /ship receipt, last. /ship and people write `## ` sections; gstack-post folds them on publish (foldSections), so
 * nobody writes HTML by hand. checkBodyShape is the check gstack-post, gstack-plain-title and the Plain title CI check
 * share; a finding refuses only in a repository with `.gstack/plain-titles.json`, and warns everywhere else. A section another
 * check reads stays open (KeepUnfolded): a heading the policy lists in `unfolded_headings`, or, in a repository without a
 * policy, a heading whose first line below is KEEP_UNFOLDED_MARKER.
 */
import { AGENT_NOTES_MARKER } from './agent-notes';
import { isValidBodyFooterLine } from './pr-receipt-footer';
import { maskProse } from './prose-lint';

export const VISIBLE_LINES = 3;
export const VISIBLE_CHARS = 600;
export const KEEP_UNFOLDED_MARKER = '<!-- gstack-post: keep-unfolded -->';
/** foldSections ends every section it keeps open with this line, so a fold nested in the section is told apart from the folds of the sections after it. */
export const KEEP_UNFOLDED_END = '<!-- gstack-post: end-unfolded -->';
/** Which top-level `## ` sections stay open: headings listed by text (any case, trimmed), and with `markers` any heading whose first non-blank line below is KEEP_UNFOLDED_MARKER. */
export interface KeepUnfolded { headings?: readonly string[]; markers?: boolean }
/** A policy's listed headings alone; without a policy, the marker too, so it never gets a section past a policy's check. */
export const keepFor = (policy: { unfolded_headings?: readonly string[] } | null): KeepUnfolded => policy ? { headings: policy.unfolded_headings ?? [] } : { markers: true };
export interface BodyFinding { code: 'PLAIN_BODY_REFUSED'; kind: 'visible-lines' | 'unfolded' | 'term' | 'receipt-placement'; match: string; hint: string }

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const closesFence = (fence: string, line: string) => new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`).test(line);
const FOLD_OPEN = /^<details>\s*<summary>([^<]*)<\/summary>\s*$/i;
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const tagDelta = (line: string) => { const prose = line.replace(/`[^`]*`/g, ''); return (prose.match(/<details\b/gi)?.length ?? 0) - (prose.match(/<\/details>/gi)?.length ?? 0); };

/** One line of a body with what the shape rules need to know about it. */
interface Line { text: string; depth: number; fenced: boolean; notes: boolean; opensFence?: boolean }

/** Every line of the body, marking those inside a code fence, inside a `<details>` block (depth before the line) and from the Agent notes marker on. */
function classify(body: string): Line[] {
  const out: Line[] = [];
  let fence: string | null = null, depth = 0, notes = false;
  for (const text of body.replace(/\r\n?/g, '\n').split('\n')) {
    if (!notes && fence === null && depth === 0 && text.trim() === AGENT_NOTES_MARKER) notes = true;
    const line: Line = { text, depth, fenced: fence !== null, notes };
    out.push(line);
    if (fence !== null) { if (closesFence(fence, text)) fence = null; continue; }
    const open = FENCE_OPEN.exec(text);
    if (open) { fence = open[1]!; line.fenced = true; line.opensFence = true; continue; }
    depth = Math.max(0, depth + tagDelta(text));
  }
  return out;
}

const INLINE_CODE = /(`+)(?!`).*?(?<!`)\1(?!`)/y;
/**
 * HTML comments render as nothing, so they never count as text; the Agent notes marker, itself a comment, is kept. One scan
 * tracks comments and code fences together: a `<!--` or `-->` inside a code fence or an inline code span renders as written, so
 * it neither opens nor closes a comment (GSTA-881: a quoted `<!--` above the marker swallowed it, and the Agent notes section
 * read as body text), and a fence or code span inside an open comment is comment text, so the comment ends at its first `-->`.
 * As in CommonMark, a `<!--` that starts a line opens a comment block that runs to its `-->` or the end; one inside a line
 * opens a comment only when a `-->` closes it before the paragraph ends, and otherwise is literal text.
 */
function stripComments(body: string): string {
  const lines = body.split('\n');
  const closesInParagraph = (from: number, at: number) => {
    if (lines[from]!.indexOf('-->', at) >= 0) return true;
    for (let j = from + 1; j < lines.length && lines[j]!.trim(); j++) if (lines[j]!.includes('-->')) return true;
    return false;
  };
  let fence: string | null = null, comment = false;
  return lines.map((line, n) => {
    let i = 0, out = '';
    if (comment) {
      const close = line.indexOf('-->');
      if (close < 0) return '';
      comment = false;
      i = close + 3;
    } else if (fence !== null) {
      if (closesFence(fence, line)) fence = null;
      return line;
    } else {
      const open = FENCE_OPEN.exec(line);
      if (open) { fence = open[1]!; return line; }
    }
    while (i < line.length) {
      INLINE_CODE.lastIndex = i;
      const code = line[i] === '`' ? INLINE_CODE.exec(line) : null;
      if (code) { out += code[0]; i += code[0].length; continue; }
      if (line.startsWith(AGENT_NOTES_MARKER, i)) { out += AGENT_NOTES_MARKER; i += AGENT_NOTES_MARKER.length; continue; }
      if (!line.startsWith('<!--', i)) { const run = line[i] === '`' ? /`+/y : /[^`<]+|</y; run.lastIndex = i; const m = run.exec(line)![0]; out += m; i += m.length; continue; }
      const close = line.indexOf('-->', i + 4);
      if (close >= 0) { i = close + 3; continue; }
      if (/^ {0,3}$/.test(line.slice(0, i)) || closesInParagraph(n, i + 4)) { comment = true; break; }
      out += '<!--';
      i += 4;
    }
    return out;
  }).join('\n');
}
const HEADING = /^ {0,3}## (.+)$/;
const topHeading = (l: Line) => !l.notes && !l.fenced && l.depth === 0 ? HEADING.exec(l.text)?.[1]?.trim() ?? null : null;

/**
 * The indexes of every line in a kept section: its heading through its KEEP_UNFOLDED_END line, or else up to the next top-level
 * heading or the Agent notes marker, the same bounds foldSections uses, so a fold nested in the section stays part of it. Headings
 * come from `lines` (the check's comment-stripped lines, so a heading inside an HTML comment keeps nothing open) and the marker
 * lines from `raw`, the same lines unstripped.
 */
function keptLines(lines: Line[], keep: KeepUnfolded, raw: Line[] = lines): Set<number> {
  const listed = new Set((keep.headings ?? []).map(h => h.trim().toLowerCase()));
  const kept = new Set<number>();
  let inKept = false;
  lines.forEach((l, i) => {
    const title = topHeading(l);
    if (title !== null) {
      const next = raw.slice(i + 1).find(m => m.text.trim());
      inKept = listed.has(title.toLowerCase()) || (!!keep.markers && !!next && !next.fenced && next.text.trim() === KEEP_UNFOLDED_MARKER);
    } else if (l.notes) inKept = false;
    if (inKept) kept.add(i);
    if (isEnd(raw[i]!, l)) inKept = false;
  });
  return kept;
}
/** A KEEP_UNFOLDED_END line: its text from the raw line, its place (top level, outside fences and Agent notes) from the comment-blanked one. */
const isEnd = (raw: Line, bare: Line) => !bare.notes && !bare.fenced && bare.depth === 0 && raw.text.trim() === KEEP_UNFOLDED_END;

/** Every line of a kept section foldSections wrote (a top-level heading through its KEEP_UNFOLDED_END line), which unfoldSections leaves as it is. */
function endedSections(lines: Line[], raw: Line[]): Set<number> {
  const out = new Set<number>();
  lines.forEach((l, i) => {
    if (topHeading(l) === null) return;
    const end = lines.findIndex((m, j) => j > i && (m.notes || topHeading(m) !== null || isEnd(raw[j]!, m)));
    if (end > i && isEnd(raw[end]!, lines[end]!)) for (let j = i; j <= end; j++) out.add(j);
  });
  return out;
}

/** A body's lines twice, index for index: as written, and with HTML comments blanked, so a heading or fold inside a comment is never a section boundary. */
const views = (body: string) => { const text = body.replace(/\r\n?/g, '\n'); return { raw: classify(text), bare: classify(stripComments(text)) }; };

/** The index of the body's first line that starts a section (a top-level fold or `## ` heading) outside HTML comments; -1 when it has none. */
export const sectionStart = (body: string): number => views(body).bare.findIndex(l => topHeading(l) !== null || (!l.fenced && l.depth === 0 && /^<details\b/i.test(l.text.trim())));

/** For each line of the body split at newlines, whether it is a section heading foldSections would fold: top level, outside code fences, folds, HTML comments and Agent notes. */
export const headingLines = (body: string): boolean[] => views(body.replace(/\r(?!\n)/g, ' ')).bare.map(l => topHeading(l) !== null);

const blankRun = (lines: string[]) => { while (lines.length && !lines[0]!.trim()) lines.shift(); while (lines.length && !lines.at(-1)!.trim()) lines.pop(); return lines; };

/**
 * Every top-level `## ` section above the Agent notes marker becomes a fold titled by its heading; the opening above
 * the first heading, existing folds, fenced code, a section kept open (`headings`, or the keep-open marker; it ends with a
 * KEEP_UNFOLDED_END line), the Agent notes section and anything after it are kept byte for byte. Folding a folded body changes nothing.
 */
export function foldSections(body: string, headings: readonly string[] = []): string {
  const { raw: lines, bare } = views(body);
  const kept = keptLines(bare, { headings, markers: true }, lines);
  const out: string[] = [];
  let section: { title: string; body: string[] } | null = null;
  let open = false, afterEnd = false;
  const flush = () => {
    if (open) { while (out.length && !out.at(-1)!.trim()) out.pop(); out.push(KEEP_UNFOLDED_END, ''); open = false; }
    if (!section) return;
    out.push(`<details><summary>${escape(section.title)}</summary>`, '', ...blankRun(section.body), '', '</details>', '');
    section = null;
  };
  for (const [i, l] of lines.entries()) {
    const b = bare[i]!, title = topHeading(b);
    if (afterEnd && !l.text.trim()) continue;
    afterEnd = false;
    if (title !== null) { flush(); if (kept.has(i)) { out.push(l.text); open = true; } else section = { title, body: [] }; continue; }
    if ((open || section) && isEnd(l, b)) { flush(); afterEnd = true; continue; }
    if (b.notes && (section || open)) flush();
    if (section) section.body.push(l.text);
    else out.push(l.text);
  }
  flush();
  return out.join('\n').replace(/\n{3,}(?=<details>)/g, '\n\n').replace(/\n+$/, body.endsWith('\n') ? '\n' : '');
}

/** The inverse of foldSections for top-level folds above the Agent notes marker, so a body merges by section title (lib/gstack-post.ts). */
export function unfoldSections(body: string): string {
  const { raw: lines, bare } = views(body);
  const kept = endedSections(bare, lines);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!, b = bare[i]!;
    const open = !b.notes && !b.fenced && b.depth === 0 && !kept.has(i) ? FOLD_OPEN.exec(l.text.trim()) : null;
    const end = open ? lines.findIndex((m, j) => j > i && !bare[j]!.fenced && bare[j]!.depth === 1 && m.text.trim() === '</details>') : -1;
    if (!open || end < 0) { out.push(l.text); continue; }
    out.push(`## ${unescape(open[1]!.trim())}`, '', ...blankRun(lines.slice(i + 1, end).map(m => m.text)), '');
    i = end;
    while (i + 1 < lines.length && !lines[i + 1]!.text.trim() && bare[i + 2] && !bare[i + 2]!.notes) i++;
  }
  return out.join('\n');
}

/** The visible opening: the lines above the first fold and the Agent notes marker, HTML comments, sections kept open and blank lines dropped; `prose` also drops code blocks, which a commit message never carries. */
export function visibleOpening(body: string, prose = false, keep: KeepUnfolded = {}): string[] {
  const { raw, bare: lines } = views(body);
  const kept = keptLines(lines, keep, raw);
  const first = lines.findIndex(l => l.notes || (!l.fenced && l.depth === 0 && /^<details\b/i.test(l.text.trim())));
  return lines.slice(0, first < 0 ? undefined : first).filter((l, i) => !kept.has(i) && !(prose && l.fenced)).map(l => l.text).filter(t => t.trim());
}

/** A whole-word, case-insensitive matcher for a listed word; a space in it matches any run of spaces. */
const wordRe = (term: string) => {
  const t = term.trim();
  const edge = (c: string) => (/[A-Za-z0-9_]/.test(c) ? '\\b' : '');
  return new RegExp(`${edge(t[0]!)}${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}${edge(t.slice(-1))}`, 'gi');
};

/**
 * The shape findings for a body as it will be posted (fold it first): more than VISIBLE_LINES lines or VISIBLE_CHARS
 * characters before the first fold, text outside a fold between the first fold and the Agent notes marker, a listed
 * word anywhere above the marker (code, quotes and URLs skipped), and a receipt outside the Agent notes section or text
 * after it other than a Capy badge.
 */
export function checkBodyShape(body: string, terms: readonly string[] = [], keep: KeepUnfolded = {}): BodyFinding[] {
  const out: BodyFinding[] = [];
  const add = (kind: BodyFinding['kind'], match: string, hint: string) => out.push({ code: 'PLAIN_BODY_REFUSED', kind, match, hint });
  const opening = visibleOpening(body, false, keep);
  const chars = [...opening.join('\n')].length;
  if (opening.length > VISIBLE_LINES || chars > VISIBLE_CHARS) {
    add('visible-lines', `${opening.length} lines, ${chars} characters before the first fold`, `keep at most ${VISIBLE_LINES} lines and ${VISIBLE_CHARS} characters above the first fold (what changed for a user, why, what the reader has to do); move the rest into a ## section, which gstack-post folds`);
  }
  const { raw, bare: lines } = views(body);
  const kept = keptLines(lines, keep, raw);
  const firstFold = lines.findIndex(l => !l.notes && !l.fenced && l.depth === 0 && /^<details\b/i.test(l.text.trim()));
  const loose = lines.filter((l, i) => !kept.has(i) && !l.notes && l.depth === 0 && l.text.trim() && (topHeading(l) !== null || (firstFold >= 0 && i >= firstFold && !/^<\/?details\b/i.test(l.text.trim()))));
  if (loose.length) add('unfolded', loose[0]!.text.trim().slice(0, 80), topHeading(loose[0]!) !== null ? 'fold this section, or, if a check of the repository needs it open, list its heading in unfolded_headings in .gstack/plain-titles.json' : 'everything below the opening sits in a fold: put it under a ## heading, which gstack-post folds');
  const notesAt = lines.findIndex(l => l.notes);
  if (lines.some((l, i) => (notesAt < 0 || i < notesAt) && l.opensFence && /^ {0,3}`{3,}gstack-ship-receipt\s*$/.test(l.text))) add('receipt-placement', 'gstack-ship-receipt', 'the /ship receipt belongs in the closing Agent notes section; let gstack-ship-receipt write place it');
  if (notesAt >= 0) {
    const close = lines.findIndex((l, i) => i > notesAt && !l.fenced && l.text.trim() === '</details>' && l.depth === 1);
    const notesHasReceipt = close > notesAt && lines.slice(notesAt, close).some(l => l.opensFence && /^ {0,3}`{3,}gstack-ship-receipt\s*$/.test(l.text));
    let footerExempted = false;
    const after = close < 0 ? '' : lines.slice(close + 1)
      .filter((_, idx) => {
        if (!notesHasReceipt || footerExempted) return true;
        if (isValidBodyFooterLine(raw[close + 1 + idx]?.text ?? '')) { footerExempted = true; return false; }
        return true;
      })
      .map(l => l.text).join('\n')
      .replace(/<a href="https:\/\/capy\.ai\/[\s\S]*?<\/a>/g, '').trim();
    if (after) add('receipt-placement', after.split('\n')[0]!.slice(0, 80), 'the Agent notes section ends the body; move this text above it');
  }
  if (terms.length) {
    const readable = lines.slice(0, notesAt < 0 ? undefined : notesAt).map(l => l.fenced ? '' : l.text).join('\n');
    const masked = maskProse(readable.replace(/<summary>([^<]*)<\/summary>/gi, ' $1 ')).masked.replace(/<[^>]+>/g, ' ').replace(/[^\s()[\]<>"'`]*\/[^\s()[\]<>"'`]*|[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,5}\b/g, m => ' '.repeat(m.length));
    const seen = new Set<string>();
    for (const term of terms) for (const m of masked.matchAll(wordRe(term))) {
      if (seen.has(m[0].toLowerCase())) continue;
      seen.add(m[0].toLowerCase());
      add('term', m[0], 'say what it does for someone using the project, in everyday words (the Agent notes section may keep it)');
    }
  }
  return out;
}

/** One `PLAIN_BODY:` line per finding, in gstack-plain-title's format. */
export function bodyFindingLine(f: BodyFinding, warnOnly: boolean): string {
  const clean = f.match.replace(/[\u0000-\u001f\u007f"]/g, ' ').slice(0, 80);
  return `PLAIN_BODY: ${f.code} ${f.kind} "${clean}" — ${f.hint}${warnOnly ? ' (warning only)' : ''}`;
}
