/**
 * changelog-fragments — unversioned CHANGELOG fragments (docs/ship-policy.md#changelog-fragments).
 * Under the policy key `changelog_fragments: { dir }` a PR adds `<dir>/<slug>.md` instead of an
 * `[Unreleased]` section and leaves its release-version fields at its merge base's values; the
 * merge step folds every fragment into the CHANGELOG under the version it allocates and deletes the
 * fragment files. Fragments are read as Git blobs, never through the filesystem: only regular files
 * (mode 100644) directly under `dir` count, so a symlink, gitlink or nested path cannot pull bytes
 * from outside the repository into a stamp.
 */
import { spawnSync } from './spawn-sync';
import { headingVersion, parseChangelog } from './changelog-check';
import { readHistoryFile } from './history-read';
import type { Bump } from './version-source';

export const FRAGMENT_README = 'README.md';
export const MAX_FRAGMENT_BYTES = 64 * 1024;
const BUMP_RANK: Record<Bump, number> = { micro: 0, patch: 1, minor: 2, major: 3 };

/** Why a change must reach stable within a day (crew/docs/release-cut.md#the-daily-check): the fragment's `important:` field. */
export const IMPORTANCE = ['security', 'regression', 'data-loss', 'blocker'] as const;
export type Importance = (typeof IMPORTANCE)[number];

export interface Fragment { path: string; body: string; bump: Bump | null; important?: Importance }
export interface FragmentError { code: 'CHANGELOG_FRAGMENT_INVALID'; path: string; message: string }
export interface FragmentSet { fragments: Fragment[]; errors: FragmentError[] }

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? '' };
}

/** The fragment file name /ship writes for a branch: one flat path segment. */
export function fragmentSlug(branch: string): string {
  const slug = branch.replace(/[\\/]+/g, '-').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 100);
  return slug || 'change';
}

/** One fragment's text: optional `---` front matter holding only `bump:` and `important:`, then a non-empty body with no release heading. */
export function parseFragment(rel: string, text: string): Fragment | FragmentError {
  const bad = (message: string): FragmentError => ({ code: 'CHANGELOG_FRAGMENT_INVALID', path: rel, message });
  const normalized = text.replace(/\r\n/g, '\n');
  let body = normalized;
  let bump: Bump | null = null;
  let important: Importance | null = null;
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  if (fm) {
    body = normalized.slice(fm[0].length);
    for (const line of fm[1]!.split('\n').filter(l => l.trim())) {
      const kv = /^\s*(bump|important)\s*:\s*['"]?([a-z-]+)['"]?\s*$/.exec(line);
      if (kv?.[1] === 'bump' && /^(micro|patch|minor|major)$/.test(kv[2]!)) { bump = kv[2] as Bump; continue; }
      if (kv?.[1] === 'important' && (IMPORTANCE as readonly string[]).includes(kv[2]!)) { important = kv[2] as Importance; continue; }
      return bad(`front matter may hold only "bump: micro|patch|minor|major" and "important: ${IMPORTANCE.join('|')}", found ${JSON.stringify(line.trim().slice(0, 60))}`);
    }
  }
  const lines = body.split('\n');
  while (lines.length && !lines[0]!.trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  if (!lines.length) return bad('the fragment has no entry text');
  const heading = lines.find(l => /^##\s/.test(l) && headingVersion(l));
  if (heading) return bad(`a fragment carries no release heading (the merge step writes it), found ${JSON.stringify(heading.trim())}`);
  const block: BlockState = { fence: null, inHtmlComment: false, detailsDepth: 0 };
  for (const line of lines) {
    const trimmed = line.trimEnd();
    if (!advanceBlockState(trimmed, block)) scanHtmlBlockLine(trimmed, block);
  }
  if (block.fence !== null) return bad(`unclosed code fence (${block.fence}) at end of fragment`);
  if (block.inHtmlComment) return bad('unclosed HTML comment (<!--) at end of fragment');
  if (block.detailsDepth > 0) return bad('unclosed <details> block at end of fragment');
  return { path: rel, body: lines.join('\n'), bump, ...(important ? { important } : {}) };
}

/**
 * The fragments in `dir` of a tree-ish (a commit or tree id), or of the index when `treeish` is
 * null. `exclude` names a tree-ish whose fragments are not this change's own (the base branch, or a
 * stacked pin's parent): a path present there with the same blob is skipped, a path present there
 * with other bytes is an error. With `changelog`, a fragment whose lines appear whole and in order in a released
 * section of that file at `exclude` is an error too: a landed PR's fragment carried back in by stacked history.
 * `onReleased: 'skip'` drops such a fragment instead: a merge-step stamp commit never folds it.
 */
export function readFragments(cwd: string, treeish: string | null, dir: string, exclude?: string | null, changelog?: string | null, onReleased: 'error' | 'skip' = 'error'): FragmentSet {
  const prefix = dir.replace(/\/+$/, '') + '/';
  const list = (t: string | null) => {
    const r = t === null ? git(cwd, ['ls-files', '-s', '-z', '--', prefix]) : git(cwd, ['ls-tree', '-r', '-z', '--full-tree', t, '--', prefix]);
    const out: Array<{ mode: string; sha: string; path: string }> = [];
    for (const rec of r.out.split('\0').filter(Boolean)) {
      const tab = rec.indexOf('\t');
      const meta = rec.slice(0, tab).split(/\s+/);
      out.push(t === null ? { mode: meta[0]!, sha: meta[1]!, path: rec.slice(tab + 1) } : { mode: meta[0]!, sha: meta[2]!, path: rec.slice(tab + 1) });
    }
    return out;
  };
  const excluded = new Map((exclude ? list(exclude) : []).map(e => [e.path, e.sha]));
  const shown = exclude && changelog ? readHistoryFile(cwd, exclude, changelog) : null;
  const released = shown !== null ? parseChangelog(shown.replace(/\r\n/g, '\n')).sections.filter(s => !s.unreleased).map(s => s.lines) : [];
  const isReleased = (body: string) => {
    const at = (lines: string[], want: string[]) => lines.some((_, i) => want.every((w, k) => lines[i + k] === w));
    const parts = subsections(body.split('\n')).map(p => ({ name: p.name, run: trimBlank(p.run, true) })).filter(p => p.run.length);
    if (!parts.length) return released.some(lines => at(lines, body.split('\n')));
    return released.some(lines => { const own = subsections(lines); return parts.every(({ name, run }) => (name ? own.filter(p => p.name === name).some(p => at(p.run, run)) : at(lines, run))); });
  };
  const fragments: Fragment[] = [];
  const errors: FragmentError[] = [];
  for (const e of list(treeish).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const rest = e.path.slice(prefix.length);
    if (rest === FRAGMENT_README) continue;
    const err = (message: string) => errors.push({ code: 'CHANGELOG_FRAGMENT_INVALID', path: e.path, message });
    if (rest.includes('/')) { err(`fragments live directly in ${prefix} (one flat file each), not in a subdirectory`); continue; }
    if (e.mode !== '100644') { err(`must be a regular file (mode 100644), found mode ${e.mode}${e.mode === '120000' ? ' (symlink)' : e.mode === '160000' ? ' (gitlink)' : ''}`); continue; }
    if (!rest.endsWith('.md')) { err('a fragment is a .md file'); continue; }
    const prior = excluded.get(e.path);
    if (prior === e.sha) continue;
    if (prior !== undefined) { err('a fragment of this name already exists on the base with other text; fragments are never edited after they land'); continue; }
    const size = git(cwd, ['cat-file', '-s', e.sha]);
    if (!size.ok || Number(size.out.trim()) > MAX_FRAGMENT_BYTES) { err(`larger than ${MAX_FRAGMENT_BYTES} bytes or unreadable`); continue; }
    const blob = git(cwd, ['cat-file', 'blob', e.sha]);
    if (!blob.ok) { err('blob unreadable'); continue; }
    const parsed = parseFragment(e.path, blob.out);
    if ('code' in parsed) errors.push(parsed);
    else if (isReleased(parsed.body)) { if (onReleased === 'error') err(`its text is already released in ${changelog} on the base (a landed PR's fragment carried in by stacked history); delete it from this branch`); }
    else fragments.push(parsed);
  }
  return { fragments, errors };
}

/** The highest of the policy bump and every fragment's declared bump. */
export function effectiveBump(level: Bump, fragments: readonly Fragment[]): Bump {
  return fragments.reduce<Bump>((acc, f) => (f.bump && BUMP_RANK[f.bump] > BUMP_RANK[acc] ? f.bump : acc), level);
}

/** Lines with blank lines dropped from the end, and from the start too when `start` is set. */
function trimBlank(lines: string[], start: boolean): string[] {
  const out = [...lines];
  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  while (start && out.length && !out[0]!.trim()) out.shift();
  return out;
}

/** CommonMark opening code fence marker (backtick fences forbid backticks in the info string). */
export function matchFenceOpen(line: string): string | null {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  if (marker[0] === '`' && m[2]!.includes('`')) return null;
  return marker;
}

/** True when line closes an open CommonMark code fence of matching char and length >= opening length. */
export function isFenceClose(line: string, openFence: string): boolean {
  const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
  return !!close && close[0] === openFence[0] && close.length >= openFence.length;
}

/**
 * CommonMark §6.1 backtick code-span matcher: given `text[i] === '`'`, return the index right
 * after the matching closing backtick run of identical length, or null when unpaired (literal text).
 */
function findCodeSpanEnd(text: string, i: number): number | null {
  let j = i;
  while (j < text.length && text[j] === '`') j++;
  const run = j - i;
  if (run === 0) return null;
  for (let p = j; p < text.length; ) {
    if (text[p] === '`') {
      let q = p;
      while (q < text.length && text[q] === '`') q++;
      if (q - p === run) return q;
      p = q;
    } else {
      p++;
    }
  }
  return null;
}

interface BlockState {
  fence: string | null;
  inHtmlComment: boolean;
  detailsDepth: number;
}

/**
 * Scan one line left-to-right for HTML comments and `<details>` / `</details>` tags.
 * Checks comments before inline code spans, requires paired CommonMark backtick runs so unpaired
 * backticks stay literal, and returns the start offset of any HTML comment or `<details>` block
 * that remains open at EOL (or -1 when balanced).
 */
function scanHtmlBlockLine(line: string, state: BlockState): number {
  let unclosedAt = -1;
  for (let i = 0; i < line.length; ) {
    if (state.inHtmlComment) {
      const end = line.indexOf('-->', i);
      if (end === -1) return unclosedAt;
      state.inHtmlComment = false;
      if (state.detailsDepth === 0) unclosedAt = -1;
      i = end + 3;
      continue;
    }
    if (line.startsWith('<!--', i)) {
      const end = line.indexOf('-->', i + 2);
      if (end === -1) {
        if (unclosedAt === -1 && state.detailsDepth === 0) unclosedAt = i;
        state.inHtmlComment = true;
        return unclosedAt;
      }
      i = end + 3;
      continue;
    }
    if (state.detailsDepth === 0 && line[i] === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === '`') {
      const closeEnd = findCodeSpanEnd(line, i);
      if (closeEnd !== null) {
        i = closeEnd;
        continue;
      }
      while (i < line.length && line[i] === '`') i++;
      continue;
    }
    if (line[i] === '<') {
      const rest = line.slice(i);
      if (/^<details(?:[ \t>]|$)/i.test(rest)) {
        if (unclosedAt === -1 && state.detailsDepth === 0) unclosedAt = i;
        state.detailsDepth++;
        i += 8;
        continue;
      }
      const closeMatch = /^<\/details\s*>/i.exec(rest);
      if (closeMatch) {
        state.detailsDepth = Math.max(0, state.detailsDepth - 1);
        if (state.detailsDepth === 0) unclosedAt = -1;
        i += closeMatch[0].length;
        continue;
      }
    }
    i++;
  }
  return state.inHtmlComment || state.detailsDepth > 0 ? unclosedAt : -1;
}

/**
 * Advance fenced-code, multiline HTML comment, and `<details>` block state for one line.
 * Returns true when the line belongs to an excluded block (already inside one or opening one).
 */
function advanceBlockState(line: string, state: BlockState): boolean {
  if (state.fence !== null) {
    if (isFenceClose(line, state.fence)) state.fence = null;
    return true;
  }
  if (state.inHtmlComment) {
    scanHtmlBlockLine(line, state);
    return true;
  }
  const openFence = matchFenceOpen(line);
  if (openFence) {
    state.fence = openFence;
    return true;
  }
  if (state.detailsDepth > 0 || /^[ \t]*(?:<!--|<details(?:[ \t>]|$))/i.test(line)) {
    scanHtmlBlockLine(line, state);
    return true;
  }
  return false;
}

/** A fragment body cut at its `### ` subsection headings, never inside fenced code, multiline HTML comments, or `<details>` blocks. */
function subsections(lines: readonly string[]): Array<{ name: string; run: string[] }> {
  const parts: Array<{ name: string; run: string[] }> = [{ name: '', run: [] }];
  const block: BlockState = { fence: null, inHtmlComment: false, detailsDepth: 0 };
  for (const line of lines) {
    const trimmed = line.trimEnd();
    const excluded = advanceBlockState(trimmed, block);
    if (!excluded && /^###\s+\S/.test(trimmed)) {
      const unclosedAt = scanHtmlBlockLine(trimmed, block);
      const headingText = (unclosedAt === -1 ? trimmed : trimmed.slice(0, unclosedAt)).trim();
      parts.push({ name: headingText, run: [] });
      if (unclosedAt !== -1) parts[parts.length - 1]!.run.push(trimmed.slice(unclosedAt));
      continue;
    }
    if (!excluded) scanHtmlBlockLine(trimmed, block);
    parts[parts.length - 1]!.run.push(line);
  }
  return parts;
}

/**
 * Put the fragment bodies, in path order, into the CHANGELOG's `[Unreleased]` section (created at the
 * top when absent), so the existing re-heading moves fragments and a legacy entry together under one
 * version. Same-named `### ` subsections merge into one (#4785: two fragments each brought
 * "### For contributors"): the fragments' unheaded entries come first, then each subsection once in the
 * order it first appears, its entries in fold order, then any legacy `[Unreleased]` text as it stood
 * (crew/scripts/release-notes.ts reads the fragments' changes first). Every other line is copied as
 * written. Returns the text unchanged when there are no fragments.
 */
export function foldIntoUnreleased(text: string, fragments: readonly Fragment[]): string {
  if (!fragments.length) return text;
  const parsed = parseChangelog(text);
  const unreleased = parsed.sections.find(s => s.unreleased);
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const own = trimBlank(unreleased ? lines.slice(unreleased.start + 1, unreleased.end) : [], true);
  const groups = new Map<string, string[][]>([['', []]]);
  for (const f of fragments) for (const { name, run } of subsections(f.body.split('\n'))) {
    if (!groups.has(name)) groups.set(name, []);
    const runs = groups.get(name)!;
    const kept = trimBlank(run, !name || runs.length > 0);
    if (kept.some(l => l.trim())) runs.push(kept);
  }
  const section: string[] = [];
  for (const [name, runs] of groups) {
    if (!name && !runs.length) continue;
    if (section.length) section.push('');
    if (name) section.push(name);
    runs.forEach((r, i) => section.push(...(i ? ['', ...r] : r)));
  }
  if (own.length) section.push('', ...own);
  if (unreleased) return [...lines.slice(0, unreleased.start), lines[unreleased.start]!, '', ...section, '', ...lines.slice(unreleased.end)].join('\n');
  const at = parsed.sections[0]?.start ?? lines.length;
  const head = lines.slice(0, at);
  while (head.length && !head[head.length - 1]!.trim()) head.pop();
  return [...head, ...(head.length ? [''] : []), '## [Unreleased]', '', ...section, '', ...lines.slice(at)].join('\n');
}

export interface MalformedBullet { bullet: string; reason: string }
export interface ChangelogChangeEntry { text: string; heading: string }

/**
 * Shared parser for changelog sections and fragment bodies: handles CommonMark code fences,
 * ATX headings (#..######), thematic breaks (---/___/***), tables/HTML/blockquotes, unordered
 * (-/*) and ordered (1./10)) list items, and drops colon-ended intro paragraphs that immediately
 * precede a list item or non-prose block under the same heading.
 */
const BLOCK_HTML_LINE = /^[ \t]{0,3}<\/?(?:details|summary|div|p|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|pre|blockquote|hr|br|h[1-6])(?:[ \t>\/]|$)/i;
const THEMATIC_BREAK_LINE = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

export function extractChangelogEntries(lines: readonly string[]): ChangelogChangeEntry[] {
  type Token =
    | { kind: 'bullet'; text: string; heading: string }
    | { kind: 'prose'; text: string; heading: string }
    | { kind: 'block'; heading: string }
    | { kind: 'heading'; heading: string };
  const tokens: Token[] = [];
  let heading = '';
  let open: Extract<Token, { kind: 'bullet' | 'prose' }> | null = null;
  let blank = false;
  const block: BlockState = { fence: null, inHtmlComment: false, detailsDepth: 0 };
  for (const raw of lines) {
    const rawLine = raw.trimEnd();
    const wasInBlock = block.fence !== null || block.inHtmlComment || block.detailsDepth > 0;
    if (advanceBlockState(rawLine, block)) {
      if (!wasInBlock) {
        open = null;
        tokens.push({ kind: 'block', heading });
      }
      continue;
    }
    const unclosedAt = scanHtmlBlockLine(rawLine, block);
    const l = unclosedAt === -1 ? rawLine : rawLine.slice(0, unclosedAt).trimEnd();
    const closeInlineBlock = () => {
      if (unclosedAt !== -1) {
        open = null;
        tokens.push({ kind: 'block', heading });
      }
    };
    const headingMatch = /^[ \t]{0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(l);
    if (headingMatch) {
      if (headingMatch[1]!.length >= 2 && headingMatch[2]?.trim()) heading = headingMatch[2].trim();
      open = null;
      tokens.push({ kind: 'heading', heading });
      closeInlineBlock();
      continue;
    }
    if (!l.trim()) {
      if (unclosedAt !== -1) closeInlineBlock();
      else blank = true;
      continue;
    }
    if (THEMATIC_BREAK_LINE.test(l)) {
      open = null;
      blank = false;
      tokens.push({ kind: 'block', heading });
      continue;
    }
    const wasBlank = blank;
    blank = false;
    const unordered = /^[-*](?:[ \t]+(.*))?$/.exec(l);
    if (unordered) {
      open = { kind: 'bullet', text: (unordered[1] ?? '').trim(), heading };
      tokens.push(open);
      closeInlineBlock();
      continue;
    }
    const ordered = /^\d+[.)](?:[ \t]+(.*))?$/.exec(l);
    if (ordered) {
      open = { kind: 'bullet', text: (ordered[1] ?? '').trim(), heading };
      tokens.push(open);
      closeInlineBlock();
      continue;
    }
    if (/^\s*\|/.test(l) || /^[ \t]{0,3}>/.test(l) || BLOCK_HTML_LINE.test(l)) {
      open = null;
      tokens.push({ kind: 'block', heading });
      continue;
    }
    if (open && (/^\s/.test(l) || !wasBlank)) {
      open.text = open.text ? `${open.text} ${l.trim()}` : l.trim();
      closeInlineBlock();
      continue;
    }
    open = { kind: 'prose', text: l.trim(), heading };
    tokens.push(open);
    closeInlineBlock();
  }
  const out: ChangelogChangeEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== 'bullet' && t.kind !== 'prose') continue;
    const next = tokens[i + 1];
    const endsColon = /:$/.test(stripOuterBold(t.text).trim());
    if (t.kind === 'prose' && endsColon && next && next.heading === t.heading && (next.kind === 'bullet' || next.kind === 'block')) {
      continue;
    }
    if (t.kind === 'bullet' && endsColon && next && next.heading === t.heading && next.kind === 'block') {
      const trimmed = t.text.trim();
      const bold = leadingBoldSpan(trimmed);
      const isBareBoldLabel =
        bold !== null &&
        ((trimmed === `**${bold}**` && /:$/.test(bold.trim())) || trimmed.replace(/:+$/, '').trim() === `**${bold}**`);
      if (!isBareBoldLabel) {
        const normalized = trimmed.replace(/:+$/, '').replace(/:+\s*(\*\*)$/, '$1').replace(/:+$/, '').trim();
        out.push({ text: normalized, heading: t.heading });
        continue;
      }
    }
    out.push({ text: t.text, heading: t.heading });
  }
  return out;
}

/** Advance past a CommonMark backslash escape or code-span delimiter run, updating openTicks. */
function stepCodeSpan(text: string, i: number, openTicks: number): { next: number; openTicks: number } | null {
  if (openTicks === 0 && text[i] === '\\' && i + 1 < text.length) {
    return { next: i + 2, openTicks: 0 };
  }
  if (text[i] === '`') {
    let run = 0;
    while (i + run < text.length && text[i + run] === '`') run++;
    const updated = openTicks === 0 ? run : run === openTicks ? 0 : openTicks;
    return { next: i + run, openTicks: updated };
  }
  return null;
}

/** Return the inner text of a leading balanced `**...**` span (skipping inline code spans), or null. */
function leadingBoldSpan(text: string): string | null {
  if (!text.startsWith('**')) return null;
  let openTicks = 0;
  for (let i = 2; i < text.length; ) {
    const step = stepCodeSpan(text, i, openTicks);
    if (step) {
      i = step.next;
      openTicks = step.openTicks;
      continue;
    }
    if (openTicks === 0 && text[i] === '*' && text[i + 1] === '*') {
      return i > 2 ? text.slice(2, i) : null;
    }
    i++;
  }
  return null;
}

/** Remove only balanced Markdown bold (`**...**`) pairs outside inline code spans; leave unpaired `**` intact. */
function stripOuterBold(text: string): string {
  const positions: number[] = [];
  let openTicks = 0;
  for (let i = 0; i < text.length; ) {
    const step = stepCodeSpan(text, i, openTicks);
    if (step) {
      i = step.next;
      openTicks = step.openTicks;
      continue;
    }
    if (openTicks === 0 && text[i] === '*' && text[i + 1] === '*') {
      positions.push(i);
      i += 2;
      continue;
    }
    i++;
  }
  const pairedCount = positions.length - (positions.length % 2);
  if (pairedCount === 0) return text;
  const drop = new Set(positions.slice(0, pairedCount));
  let out = '';
  for (let i = 0; i < text.length; ) {
    if (drop.has(i)) { i += 2; continue; }
    out += text[i]!;
    i++;
  }
  return out;
}

/** True when `**` appears outside inline code spans. */
function hasOuterDoubleAsterisk(text: string): boolean {
  let openTicks = 0;
  for (let i = 0; i < text.length; ) {
    const step = stepCodeSpan(text, i, openTicks);
    if (step) {
      i = step.next;
      openTicks = step.openTicks;
      continue;
    }
    if (openTicks === 0 && text[i] === '*' && text[i + 1] === '*') return true;
    i++;
  }
  return false;
}

/** True when text leaves an inline Markdown code span unclosed (respecting backslash escapes and matching tick runs). */
function hasUnclosedCodeSpan(text: string): boolean {
  let i = 0;
  let openTicks = 0;
  while (i < text.length) {
    const step = stepCodeSpan(text, i, openTicks);
    if (step) {
      i = step.next;
      openTicks = step.openTicks;
      continue;
    }
    i++;
  }
  return openTicks !== 0;
}

const ISSUE_CODE_TOKEN = '(?!CVE-|GHSA-)[A-Z][A-Z0-9]*-\\d+';
const ISSUE_CODE_GROUP = `\\(${ISSUE_CODE_TOKEN}(?:(?:,\\s*|\\s+and\\s+)${ISSUE_CODE_TOKEN})*\\)`;
const ISSUE_CODE_PATTERNS = [
  new RegExp(`(?<!\\s)\\s*(?<!\\*)\\*\\*\\*${ISSUE_CODE_GROUP}\\*\\*\\*(?!\\*)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!_)___${ISSUE_CODE_GROUP}___(?!_)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!\\*)\\*\\*_${ISSUE_CODE_GROUP}_\\*\\*(?!\\*)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!_)_\\*\\*${ISSUE_CODE_GROUP}\\*\\*_(?!_)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!\\*)\\*__${ISSUE_CODE_GROUP}__\\*(?!\\*)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!_)__\\*${ISSUE_CODE_GROUP}\\*__(?!_)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!\\*)\\*\\*${ISSUE_CODE_GROUP}\\*\\*(?!\\*)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!\\*)\\*${ISSUE_CODE_GROUP}\\*(?!\\*)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!_)__${ISSUE_CODE_GROUP}__(?!_)`, 'g'),
  new RegExp(`(?<!\\s)\\s*(?<!_)_${ISSUE_CODE_GROUP}_(?!_)`, 'g'),
  new RegExp(`(?<!\\s)\\s*${ISSUE_CODE_GROUP}`, 'g'),
];

function stripIssueCodesFromProse(segment: string): string {
  let out = segment;
  for (const re of ISSUE_CODE_PATTERNS) out = out.replace(re, '');
  return out;
}

/** Strip internal issue-tracker parentheticals outside inline code spans while keeping CVE- and GHSA- advisories. */
export function stripInternalIssueCodes(text: string): string {
  let out = '';
  let proseStart = 0;
  for (let i = 0; i < text.length; ) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      const closeEnd = findCodeSpanEnd(text, i);
      if (closeEnd !== null) {
        if (i > proseStart) out += stripIssueCodesFromProse(text.slice(proseStart, i));
        out += text.slice(i, closeEnd);
        i = closeEnd;
        proseStart = i;
        continue;
      }
      while (i < text.length && text[i] === '`') i++;
      continue;
    }
    i++;
  }
  if (proseStart < text.length) out += stripIssueCodesFromProse(text.slice(proseStart));
  return out;
}

/** First sentence of prose, ignoring sentence punctuation inside inline code spans and open bold spans. */
export function firstReleaseSentence(text: string): string {
  let openTicks = 0;
  let inBold = false;
  for (let i = 0; i < text.length; ) {
    const step = stepCodeSpan(text, i, openTicks);
    if (step) {
      i = step.next;
      openTicks = step.openTicks;
      continue;
    }
    if (openTicks === 0 && text[i] === '*' && text[i + 1] === '*') {
      inBold = !inBold;
      i += 2;
      continue;
    }
    const c = text[i]!;
    if (openTicks === 0 && '.!?'.includes(c)) {
      const rest = text.slice(i + 1);
      const closesBold = inBold && rest.startsWith('**');
      if (!inBold || closesBold) {
        const after = closesBold ? rest.slice(2) : rest;
        if (/^["')*]*$/.test(after) || /^["')*]*\s+["'(\[*`]*[A-Z0-9/@`]/.test(after)) {
          return text.slice(0, i + 1) + (closesBold ? '**' : '') + (/^["')*]+/.exec(after)?.[0] ?? '');
        }
      }
    }
    i++;
  }
  return text;
}

function endsWithProseSentencePunct(text: string): boolean {
  let prose = '';
  for (let i = 0; i < text.length; ) {
    if (text[i] === '\\' && i + 1 < text.length) {
      prose += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      const closeEnd = findCodeSpanEnd(text, i);
      if (closeEnd !== null) {
        prose += 'X';
        i = closeEnd;
        continue;
      }
      while (i < text.length && text[i] === '`') {
        prose += '`';
        i++;
      }
      continue;
    }
    prose += text[i]!;
    i++;
  }
  return /[.!?]["')]*$/.test(prose.trim());
}

function normalizeProseSpacing(text: string): string {
  let out = '';
  let proseStart = 0;
  const cleanProse = (s: string) => s.replace(/\s+/g, ' ').replace(/\s+([.,;:!?])/g, '$1');
  for (let i = 0; i < text.length; ) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      const closeEnd = findCodeSpanEnd(text, i);
      if (closeEnd !== null) {
        if (i > proseStart) out += cleanProse(text.slice(proseStart, i));
        out += text.slice(i, closeEnd);
        i = closeEnd;
        proseStart = i;
        continue;
      }
      while (i < text.length && text[i] === '`') i++;
      continue;
    }
    i++;
  }
  if (proseStart < text.length) out += cleanProse(text.slice(proseStart));
  return out;
}

/**
 * Extract one plain release-note lead from a changelog entry: strips any leading ordered-list
 * numeral, uses a leading bold span only when that bold span is itself a complete sentence
 * (ends in . ! or ? outside inline code spans), otherwise takes the first sentence of the full entry
 * so bold labels like `**Title:** body.` keep their description, and strips balanced outer `**` and
 * internal issue codes while preserving inline code-span contents verbatim.
 */
export function releaseNoteLead(text: string): string {
  const collapsed = text.replace(/^\s+|\s+$/g, '').replace(/^\d+[.)]\s+/, '');
  if (!collapsed) return '';
  const bold = leadingBoldSpan(collapsed);
  const lead = bold && endsWithProseSentencePunct(bold) ? bold : firstReleaseSentence(collapsed);
  return normalizeProseSpacing(stripInternalIssueCodes(stripOuterBold(lead)))
    .trim()
    .replace(/[,;]+$/, '');
}

/**
 * Deterministic guard rejecting empty or half-formed release note bullets (bare dashes,
 * punctuation/numeral-only bullets, colon-ending intro stubs, dangling dashes, or unbalanced markdown).
 * Returns null when the bullet is well-formed, or a concise reason string when invalid.
 */
export function validateReleaseNoteBullet(bullet: string): string | null {
  const raw = bullet.trim();
  if (!/^-(?: |$)/.test(raw)) return 'release note bullet must start with "- "';
  const withoutDash = raw.slice(1).trim();
  const body = withoutDash.replace(/\s*\((?:#\d+|\[#\d+\]\([^)]+\))\)\s*$/, '').trim();
  if (!body) return 'empty release note bullet';
  if (!/\p{L}/u.test(body)) return 'release note bullet has no descriptive text';
  if (body.length < 3) return 'release note bullet is too short';
  if (body.startsWith(':')) return 'half-formed release note bullet starts with ":"';
  if (/:$/.test(body)) return 'half-formed release note bullet ends with ":"';
  if (/(?:^|\s)[—–-]$/.test(body)) return 'half-formed release note bullet ends with a dangling dash';
  if (hasOuterDoubleAsterisk(body)) return 'half-formed release note bullet contains stray "**" markdown';
  if (hasUnclosedCodeSpan(body)) return 'half-formed release note bullet has an unclosed backtick';
  return null;
}

/** Validate every generated release note bullet, returning all failures in order. */
export function validateReleaseNoteBullets(bullets: readonly string[]): MalformedBullet[] {
  const bad: MalformedBullet[] = [];
  for (const bullet of bullets) {
    const reason = validateReleaseNoteBullet(bullet);
    if (reason) bad.push({ bullet, reason });
  }
  return bad;
}
