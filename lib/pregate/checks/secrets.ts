/**
 * pregate check `secrets` (tier 1, preflight, never downgradable): the
 * branch's added lines (merge-base → working tree, untracked files included)
 * go through bin/gstack-redact, and so do the lines each commit origin doesn't
 * have yet adds (scanCommits), so a key a later commit deleted fails too. Exit 0 is clean; 2 (MEDIUM) and 3 (HIGH)
 * fail unless the policy's `allowlist` names each finding (lib/pregate/allowlist.ts;
 * never env.value); a scanner that does not finish or exits outside its
 * contract is PREGATE_ENVIRONMENT (kind tool), never a pass, and so is a
 * merge-base diff git did not finish. Files git calls binary are read too
 * (scannableReadings). A reading over gstack-redact's 16 MiB limit is
 * scanned in overlapping line-aligned parts (scanParts); a single line over
 * it fails. Runs regardless of lint tools.
 */
import { createHash } from 'node:crypto';
import { blobBytes, commitAdditions, commitsBeyond, takeOutOfCommits, treeAdditions, type CommitAddition } from '../../commit-additions';
import { diffHeaderPath } from '../../diff-header';
import { destinationRefsUnprompted, heldCommits, pushRemote, pushUrls, type DestinationRefs } from '../../commit-message-scan';
import { gitDiffInParts, mergeParts } from '../../diff-parts';
import { unpublishedCommits } from '../../published-commits';
import { splitKeys } from '../../split-keys';
import { spawnSync } from '../../spawn-sync';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { base64Forms, credentialEnvValues, exitCodeFor, normalizeWithMap, scan as scanText } from '../../redact-engine';
import { runScriptSync } from '../../script-invocation';
import { allowlistDigest, applyAllowlist, describeAllowlisted, describeMissed, describePinCounts, describeStale, describeUntested, displayPath, type AllowlistFinding } from '../allowlist';
import { hashPinnable, pinnedPaths, UNREVIEWED_POLICY } from '../pins';
import { describeSyntheticCanaryAllowlisted, filterSyntheticTestCanaries } from '../synthetic-canary';
import { baseInputs, sha256 } from '../context';
import { environmentResult, launchCause } from '../environment';
import { checkScratch } from '../run-scratch';
import type { CheckDef, CheckResult, PregateContext } from '../types';

const BIN_DIR = path.resolve(path.dirname(Bun.fileURLToPath(import.meta.url)), '..', '..', '..', 'bin');

export { diffHeaderPath, displayPath };

/** A name git writes quoted or tab-ended in a `+++ ` header (a space, a non-ASCII byte, a quote, a backslash or a control character): main read it as no file. */
export const gitMangledPath = (file: string): boolean => /[^\x21-\x7e]|["\\]/.test(file);

/** The diff's added-line text per file, hunk-aware: a `+++` inside a hunk is content, not a header. */
export function parseAddedLines(diff: string): Map<string, string[]> {
  const files = new Map<string, string[]>();
  let file = '';
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --')) { file = ''; inHunk = false; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) { if (line.startsWith('+++ ')) file = diffHeaderPath(line); continue; }
    if (!line.startsWith('+')) continue;
    const lines = files.get(file);
    if (lines) lines.push(line.slice(1)); else files.set(file, [line.slice(1)]);
  }
  return files;
}

/** Each file's added line numbers in the working-tree file, from the hunk headers' `+start`. */
export function parseAddedLineNumbers(diff: string): Map<string, number[]> {
  const files = new Map<string, number[]>();
  let file = '';
  let next = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --')) { file = ''; next = 0; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (!next) { if (line.startsWith('+++ ')) file = diffHeaderPath(line); continue; }
    if (line.startsWith('+')) { if (!files.has(file)) files.set(file, []); files.get(file)!.push(next++); }
    else if (line.startsWith(' ')) next++;
  }
  return files;
}

/** Each file's whole postimage from a diff with full context: one hunk starting at line 1, its context and added lines; a file with any other shape is left out. */
export function parsePostimages(diff: string): Map<string, string[]> {
  const files = new Map<string, string[]>();
  let file = '';
  let lines: string[] | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --')) { file = ''; lines = null; continue; }
    if (line.startsWith('@@')) {
      const first: boolean = lines === null && file !== '' && /^@@ -\d+(?:,\d+)? \+1(?:,\d+)? @@/.test(line);
      files.delete(file);
      lines = first ? [] : null;
      if (lines) files.set(file, lines); else file = '';
      continue;
    }
    if (lines === null) { if (line.startsWith('+++ ')) file = diffHeaderPath(line); continue; }
    if (line.startsWith('+') || line.startsWith(' ')) lines.push(line.slice(1));
  }
  return files;
}

/**
 * Texts the scanner can read from a file git calls binary, which the diff
 * passes through with --text (GST-2195). Text with no NUL is its own only
 * reading. Otherwise the file is read three ways. The plain reading turns each run of NUL,
 * other control bytes or bytes that are not UTF-8 (an image chunk, an
 * executable's padding) into one space. The little- and big-endian UTF-16
 * readings first drop the NULs inside every run of character-then-NUL or
 * NUL-then-character pairs, which UTF-16 text puts beside each character of
 * its ASCII range however much of the file is Cyrillic or CJK, and set the run
 * apart with a space on each side, so the bytes of a CJK character beside it
 * cannot join a token. The first text is main's combined reading, each line
 * holding its distinct readings side by side, so a keyword in one reading and
 * its value in another still meet. Each distinct reading is then also a whole
 * text of its own, scanned separately, so a token is found in whichever one keeps it whole (a
 * plain token that a NUL-flanked byte beside it would glue or cut in a UTF-16
 * reading, or a UTF-16 token whose neighbour pairs up with it in the other
 * byte order), and a keyword and its value on the next line stay neighbours
 * (GST-2261). Line breaks stay, so every reading keeps the file's line
 * numbers. Callers keep only credential findings from such a file: privacy
 * patterns read its bytes as noise (a run of digits in a compressed icon reads
 * as a phone number).
 */
export function scannableReadings(text: string): string[] {
  if (!text.includes('\0')) return [text];
  const noise = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]+/g;
  const lines = text.split('\n');
  const utf16 = (pairs: RegExp) => lines.map(line => line.replace(pairs, run => ` ${run.replaceAll('\0', '')} `).replace(noise, ' '));
  const readings = [utf16(/(?:[^\0-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]\0){2,}/g), utf16(/(?:\0[^\0-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]){2,}/g), lines.map(line => line.replace(noise, ' '))];
  const combined = lines.map((_, i) => [...new Set(readings.map(reading => reading[i]))].join(' ')).join('\n');
  return [...new Set([combined, ...readings.map(reading => reading.join('\n'))])];
}

/** Files whose source-syntax exemption needs the whole file: a line added inside an existing `'''`/`"""` block is a literal (#3630). */
export const LEXICAL_CONTEXT_SOURCE = /\.(?:dart|pyi?)$/i;

/**
 * The scratch names a part is scanned under. The scanner reads the file type
 * from the name. A basename too long for the filesystem once decoded (invalid
 * UTF-8 bytes become three-byte U+FFFD) is scanned as `added` plus its
 * extension, so a long name never stops the check. A name git quotes or
 * tab-ends is also scanned as `added.txt`, the way main read it, so the
 * decoded name never reports less than main did (GST-3528).
 */
function scratchNames(part: { file: string; keep?: number[] }): string[] {
  const base = path.basename(part.file);
  const ext = path.extname(base);
  const fit = Buffer.byteLength(base) <= 200 ? base : `added${Buffer.byteLength(ext) <= 32 ? ext : ''}`;
  const name = (!part.keep && LEXICAL_CONTEXT_SOURCE.test(part.file) ? '' : fit) || 'added.txt';
  return gitMangledPath(part.file) && name !== 'added.txt' ? [name, 'added.txt'] : [name];
}
const WHOLE_FILE_MAX_BYTES = 4 * 1024 * 1024;
/** An untracked file read whole: past it the file is reported not scanned (and fails), never skipped. */
export const UNTRACKED_MAX_BYTES = 64 * 1024 * 1024;
/** Postimage text the full-context diff may hold in all: past it every file is scanned on its added lines, as when that diff overran its 256 MiB buffer. */
const FULL_CONTEXT_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Added lines from the merge-base to the working tree, plus every line of
 * untracked files, grouped by file so gstack-redact can use each file's type
 * (#3211). A tracked Dart or Python file is passed whole with `keep`, its
 * added line numbers, so the scanner sees the strings an added line sits in
 * and only findings on those lines count (#3630). The whole text is the
 * postimage git diffed (a full-context diff), never the working copy, which
 * assume-unchanged can hide from git (GST-738); an untracked file keeps every
 * line. One too large, or whose full diff does not parse as one hunk holding
 * its added lines, is scanned under a neutral name, without that exemption. External diff and textconv
 * drivers are off: either can empty or rewrite the diff, and an empty diff
 * reads as clean. --text keeps a file git calls binary (a NUL byte, UTF-16, a
 * `-diff` attribute the branch itself can add) from printing "Binary files
 * differ" in place of its added lines; each such file is marked `binary`,
 * carries every reading scannableReadings gives and is held to its credential findings. A diff git did not finish (an exit, a kill, a
 * timeout) throws: its partial output is never scanned as complete. git writes each diff to a private file read back in
 * whole-file parts (lib/diff-parts.ts), so no output buffer caps a PR's size (GST-4003, harness-evals#616's 255.7 MB).
 */
export function addedLines(ctx: PregateContext): Array<{ file: string; texts: string[]; keep?: number[]; binary?: boolean; unscanned?: string }> {
  const files = new Map<string, string[]>();
  const numbers = new Map<string, number[]>();
  const run = { cwd: ctx.repoRoot, timeout: 60_000, env: ctx.env };
  const diff = gitDiffInParts(['diff', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '--diff-filter=ACMR', ctx.mergeBase, '--'], run, part => { mergeParts(files, parseAddedLines(part)); mergeParts(numbers, parseAddedLineNumbers(part)); });
  if (!diff.ok) throw new Error(`git diff ${ctx.mergeBase.slice(0, 12)} did not finish (${diff.why})`);
  const whole = new Map<string, { text: string; keep: number[] }>();
  const sources = [...numbers.keys()].filter(file => LEXICAL_CONTEXT_SOURCE.test(file));
  if (sources.length) {
    let held = 0;
    const full = gitDiffInParts(['-c', 'diff.suppressBlankEmpty=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--unified=100000000', '--diff-filter=ACMR', ctx.mergeBase, '--', ...sources.map(file => `:(literal)${file}`)], run, part => {
      if (held > FULL_CONTEXT_MAX_BYTES) return;
      for (const [file, post] of parsePostimages(part)) {
        const size = post.reduce((n, line) => n + line.length + 1, 0) - 1;
        held += size;
        const keep = numbers.get(file) ?? [];
        const added = files.get(file) ?? [];
        if (size <= WHOLE_FILE_MAX_BYTES && keep.length === added.length && keep.every((n, k) => post[n - 1] === added[k])) whole.set(file, { text: post.join('\n'), keep });
      }
    });
    if (!full.ok || held > FULL_CONTEXT_MAX_BYTES) whole.clear();
  }
  const unscanned = new Map<string, string>();
  for (const t of ctx.touched) {
    if (!t.uncommitted || t.status === 'D') continue;
    const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', t.path], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 15_000 }).status === 0;
    if (tracked) continue;
    try {
      const st = fs.statSync(path.join(ctx.repoRoot, t.path));
      if (!st.isFile()) continue;
      if (st.size > UNTRACKED_MAX_BYTES) { unscanned.set(t.path, `untracked, ${st.size} bytes: over the ${UNTRACKED_MAX_BYTES} the check reads from an untracked file; commit it so the diff scan reads it`); continue; }
      const lines = fs.readFileSync(path.join(ctx.repoRoot, t.path), 'utf8').split('\n');
      if (LEXICAL_CONTEXT_SOURCE.test(t.path) && !files.has(t.path) && st.size <= WHOLE_FILE_MAX_BYTES) whole.set(t.path, { text: lines.join('\n'), keep: lines.map((_, n) => n + 1) });
      files.set(t.path, [...(files.get(t.path) ?? []), ...lines]);
    } catch { /* unreadable: skipped */ }
  }
  return [...files]
    .map(([file, lines]) => whole.get(file) ? { file, ...whole.get(file)! } : { file, text: lines.join('\n') })
    .map(({ text, ...p }) => ({ ...p, texts: scannableReadings(text), ...(text.includes('\0') ? { binary: true } : {}) }))
    .filter(p => p.texts.some(text => text.trim()))
    .concat([...unscanned].map(([file, why]) => ({ file, texts: [], unscanned: why })));
}
/** gstack-redact refuses a file over 16 MiB, whatever --max-bytes says, and asks for the input in parts (bin/gstack-redact). */
const SCAN_MAX_BYTES = 16 * 1024 * 1024;
/** Lines a part repeats from the end of the part before it, so a block of lines (a PEM key) that crosses a cut is read whole in one part. */
const SCAN_OVERLAP_LINES = 256;
/** Characters, as the scanner reads them, a part always repeats from the text before it: well over the widest context a rule reads around a match (400, PARCEL_CONTEXT_CHARS), so a key and the word that marks it (`aws_secret_access_key` within 100) are never cut apart. The check raises it to the longest credential environment value, which env.value matches whole. */
const SCAN_OVERLAP_CHARS = 64 * 1024;

/**
 * GST-3665: a reading over gstack-redact's limit is scanned in line-aligned
 * parts of at most `maxBytes`. Each part after the first repeats the end of
 * the part before it: whole lines holding at least `overlapChars`
 * characters as the scanner reads them (normalizeWithMap drops zero-width
 * characters, so raw length can overstate the context), then up to `overlapLines` lines while the repeat stays under a quarter of
 * the limit, so every part reads new lines. `first` is the 0-based index of
 * a part's first line in the reading. A line that cannot be scanned whole, or
 * cannot share a part with that much of the text before it, comes back as
 * `{ line, why }` (1-based) and the reading is never scanned as a pass.
 */
export function scanParts(text: string, maxBytes = SCAN_MAX_BYTES, overlapLines = SCAN_OVERLAP_LINES, overlapChars = SCAN_OVERLAP_CHARS): Array<{ first: number; text: string }> | { line: number; why: string } {
  if (Buffer.byteLength(text) <= maxBytes) return [{ first: 0, text }];
  const lines = text.split('\n');
  const size = lines.map(line => Buffer.byteLength(line) + 1);
  const long = size.findIndex(n => n - 1 > maxBytes);
  if (long >= 0) return { line: long + 1, why: `${size[long]! - 1} bytes, over the limit` };
  const parts: Array<{ first: number; text: string }> = [];
  for (let first = 0, next = 0, overlap = 0; next < lines.length; ) {
    let bytes = overlap;
    let end = next;
    while (end < lines.length && bytes + size[end]! - 1 <= maxBytes) bytes += size[end++]!;
    parts.push({ first, text: lines.slice(first, end).join('\n') });
    if (end === lines.length) break;
    next = first = end;
    overlap = 0;
    let chars = 0;
    while (first > 0 && overlap + size[first - 1]! + size[next]! - 1 <= maxBytes && (chars < overlapChars || (next - first < overlapLines && overlap + size[first - 1]! <= maxBytes / 4))) {
      overlap += size[--first]!;
      chars += normalizeWithMap(lines[first]!).normalized.length + 1;
    }
    if (first > 0 && chars < overlapChars) return { line: next + 1, why: `${size[next]! - 1} bytes, too long to share the limit with the ${overlapChars} characters before it that a secret's context can span` };
  }
  return parts;
}

type Finding = { id?: string; description?: string; severity?: string; category?: string; line?: number; col?: number; file: string; fileLine?: boolean; binary?: boolean };
type Scanned = Finding & AllowlistFinding;

/**
 * Readings of one binary file that keep a line unchanged, and the lines a part repeats from the part before it, report a token again: list each finding once.
 * The key holds a small id for the line's text, never the text itself, so thousands of findings on one long line build short keys.
 */
export function uniqueFindings<T extends Pick<Scanned, 'file' | 'id' | 'line' | 'col' | 'lineText'>>(findings: T[], keys = new Set<string>()): T[] {
  const textIds = new Map<string | undefined, number>();
  return findings.filter(f => {
    if (!textIds.has(f.lineText)) textIds.set(f.lineText, textIds.size);
    const key = JSON.stringify([f.file, f.id, f.line, f.col, textIds.get(f.lineText)]);
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
}

const REDACT_MAX_BYTES = 64 * 1024 * 1024;
type RedactRun = { status: number | null; stdout: string; stderr?: string | null; error?: Error };
function scanFile(file: string, text: string, opts: { repoRoot: string; timeoutMs: number; env?: PregateContext['env'] }): RedactRun {
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
  return runScriptSync(path.join(BIN_DIR, 'gstack-redact'), ['--from-file', file, '--json', '--max-bytes', String(REDACT_MAX_BYTES)], { cwd: opts.repoRoot, encoding: 'utf8', timeout: Math.min(opts.timeoutMs, 300_000), maxBuffer: 64 * 1024 * 1024, env: opts.env });
}
/** gstack-redact's own scan without its process: a branch of 100 commits has hundreds of small texts to read. */
function scanHere(text: string, name: string, env?: PregateContext['env']): RedactRun {
  const result = scanText(text, { repoVisibility: 'unknown', sourcePath: name, maxBytes: REDACT_MAX_BYTES, ...(env ? { processEnv: env } : {}) });
  return { status: exitCodeFor(result), stdout: JSON.stringify(result) };
}

/** Each part's readings through gstack-redact (`inProcess`: its engine called directly), written under `tmp`: the findings (each file's credential findings only for a binary file, and only on `keep` lines when set), the exit-code verdicts, and the lines too long to scan; or why the scan did not finish, which never passes. */
export function scanReadings(parts: ReturnType<typeof addedLines>, tmp: string, opts: { repoRoot: string; timeoutMs: number; env?: PregateContext['env']; inProcess?: boolean }): { findings: Scanned[]; high: boolean; medium: boolean; parsedAll: boolean; unsplit: Set<string> } | { failed: { evidence: string; detail: string } } {
  const findings: Scanned[] = [];
  let high = false;
  let medium = false;
  let parsedAll = true;
  const unsplit = new Set<string>();
  const overlapChars = Math.max(SCAN_OVERLAP_CHARS, ...credentialEnvValues(opts.env ?? process.env).flatMap(({ value }) => { const normalized = normalizeWithMap(value).normalized; return [normalized, ...base64Forms(normalized), ...base64Forms(value)].map((form) => form.length); }));
  for (const [i, part] of parts.entries()) for (const [j, reading] of part.texts.entries()) {
    const pieces = scanParts(reading, SCAN_MAX_BYTES, SCAN_OVERLAP_LINES, overlapChars);
    if (!Array.isArray(pieces)) { unsplit.add(`${part.file ? `${displayPath(part.file)}, ` : ''}${part.keep ? 'line' : 'added line'} ${pieces.line} (${pieces.why})`); continue; }
    for (const [k, name] of scratchNames(part).entries()) for (const [m, { first, text }] of pieces.entries()) {
      const r = opts.inProcess ? scanHere(text, name, opts.env) : scanFile(path.join(tmp, `${i}.${j}.${k}.${m}`, name), text, opts);
      if (r.error || r.status === null) return { failed: { evidence: `gstack-redact did not finish on ${part.file ? displayPath(part.file) : 'added lines'} (${r.error?.message ?? 'killed'})`, detail: `gstack-redact did not finish on ${part.file ? displayPath(part.file) : 'added lines'}; an incomplete scan never passes` } };
      if (r.status !== 0 && r.status !== 2 && r.status !== 3) return { failed: { evidence: `gstack-redact exited ${r.status} on ${part.file ? displayPath(part.file) : 'added lines'}: ${(r.stderr ?? '').trim().split('\n').pop() ?? ''}`, detail: `gstack-redact exited ${r.status}; an incomplete scan never passes` } };
      high ||= r.status === 3;
      medium ||= r.status === 2;
      const lines = text.split('\n');
      try { for (const f of (JSON.parse(r.stdout).findings ?? []).map((f: Omit<Finding, 'file'>) => ({ ...f, lineText: f.line ? lines[f.line - 1] : undefined, ...(f.line !== undefined ? { line: f.line + first } : {}) })).filter((f: Omit<Finding, 'file'>) => (!part.binary || f.category === 'secret') && (!part.keep || f.id?.startsWith('engine.') || (f.line !== undefined && part.keep.includes(f.line)))).map((f: Omit<Finding, 'file'>) => ({ ...f, id: f.id ?? 'finding', category: f.category ?? '?', severity: f.severity ?? '?', file: part.file, fileLine: !!part.keep, ...(part.binary ? { binary: true } : {}) }))) findings.push(f); } catch {
        if (r.status !== 3) return { failed: { evidence: `gstack-redact exited ${r.status} with no JSON report on ${part.file ? displayPath(part.file) : 'added lines'}`, detail: `gstack-redact printed no JSON report; an incomplete scan never passes` } };
        parsedAll = false;
      }
    }
  }
  return { findings, high, medium, parsedAll, unsplit };
}

type CommitFinding = Scanned & { commit: string };
type CommitScan = { found: CommitFinding[]; allowed: string[]; unsplit: string[] };
const isCredential = (f: Scanned) => f.severity === 'HIGH' || (f.severity === 'MEDIUM' && f.category === 'secret');
const sameLine = (f: Scanned) => JSON.stringify([f.file, f.id, f.lineText]);
type Scope = Pick<PregateContext, 'repoRoot' | 'timeoutMs' | 'env' | 'headBootstrap'> & { config: Pick<PregateContext['config'], 'allowlist'> };
const gitRun = (ctx: Scope) => ({ cwd: ctx.repoRoot, timeout: Math.max(60_000, Math.min(ctx.timeoutMs, 300_000)), env: ctx.env });

/** The remote a push of the checked-out branch goes to; origin when its setting can't be used, which `gstack-ship-release push` refuses first. */
function destination(ctx: Scope): string {
  const branch = spawnSync('git', ['branch', '--show-current'], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 15_000, env: ctx.env });
  const to = pushRemote(ctx.repoRoot, String(branch.stdout ?? '').trim());
  return 'error' in to ? 'origin' : to.name;
}

/** The commits of `head` that a push to `remote` would publish, newest first; null when one of the repositories it pushes to can't be asked, or there is none. */
function unpublished(ctx: Scope, head: string, remote: string, ask: DestinationRefs = destinationRefsUnprompted): string[] | null {
  const urls = pushUrls(ctx.repoRoot, remote);
  const added = urls.map(url => unpublishedCommits(head, { url, remote }, gitRun(ctx), ask)?.commits);
  if (!added.length || added.includes(undefined)) return null;
  if (added.length === 1) return added[0]!;
  const any = new Set(added.flat());
  return commitsBeyond(head, [], gitRun(ctx)).filter(c => any.has(c));
}

/** What each commit adds, and the keys that only the whole file at a commit shows. */
function pushedAdditions(commits: readonly string[], ctx: Scope): CommitAddition[] {
  const added = commitAdditions(commits, gitRun(ctx));
  return [...added, ...splitKeys(commits, commits, added, scannableReadings, gitRun(ctx))];
}

function headCommit(ctx: Scope): string {
  const r = spawnSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 15_000, env: ctx.env });
  if (r.status !== 0) throw new Error(`git could not name the commit at HEAD (${String(r.stderr ?? '').trim() || r.error?.message || 'killed'})`);
  return r.stdout.trim();
}

/** The input that marks a run where the remote it pushes to couldn't be asked, so its tracking refs were believed; `gstack-ship-release push` refuses it. */
export const ORIGIN_NOT_ASKED = { origin: 'not asked' };

/**
 * Credentials in the lines each commit adds. The net diff can't show one that a later commit deleted, and pushing publishes both
 * commits. The policy's allowlist and pins apply as they do to the net diff, a pin against the file's bytes at that commit;
 * a line the net scan already lists as allowed isn't listed twice, but is judged again here, because a finding can name only the first line of a key (a PEM header).
 * `net` holds that scan's parts and findings, reused where a commit adds the same text. A Dart or Python file is read whole before a finding in it
 * counts (#3630). `null` when a scan did not finish.
 */
function scanCommits(ctx: Scope, additions: readonly CommitAddition[], tmp: string, listed: ReadonlySet<string>, net: { parts: ReturnType<typeof addedLines>; findings: Scanned[] }): CommitScan | null {
  const out: CommitScan = { found: [], allowed: [], unsplit: [] };
  const opts = { repoRoot: ctx.repoRoot, timeoutMs: ctx.timeoutMs, env: ctx.env, inProcess: true };
  for (const { commit, file, text, lines, blob, only } of additions) {
    const binary = text.includes('\0');
    const texts = scannableReadings(text);
    const same = !only && net.parts.some(p => p.file === file && !p.keep && p.texts.length === texts.length && p.texts.every((t, i) => t === texts[i]));
    let scan = same ? { findings: net.findings.filter(f => f.file === file), unsplit: new Set<string>() } : scanReadings([{ file, texts, ...(binary ? { binary } : {}) }], tmp, opts);
    if ('failed' in scan) return null;
    const where = `commit ${commit.slice(0, 12)}`;
    for (const line of scan.unsplit) out.unsplit.push(`${where}, ${line}`);
    if (only) scan = { ...scan, findings: scan.findings.filter(f => f.id === only || f.id.startsWith('engine.')) };
    if (!scan.findings.some(isCredential)) continue;
    const bytes = blobBytes(blob, gitRun(ctx));
    if (!only && LEXICAL_CONTEXT_SOURCE.test(file) && !binary && bytes.length <= WHOLE_FILE_MAX_BYTES) scan = scanReadings([{ file, texts: [bytes.toString('utf8')], keep: lines }], tmp, opts);
    if ('failed' in scan) return null;
    const found = uniqueFindings(scan.findings).filter(isCredential)
      .map(f => ({ ...f, commit, fileLine: true, ...(f.line && !f.fileLine ? { line: lines[f.line - 1] } : {}) }));
    const pins = ctx.headBootstrap ? { digests: new Map<string, string>(), inert: new Map([[file, UNREVIEWED_POLICY]]) } : { digests: new Map([[file, createHash('sha256').update(bytes).digest('hex')]]), inert: new Map<string, string>() };
    const applied = applyAllowlist(found, ctx.config.allowlist, pins);
    const synthetic = filterSyntheticTestCanaries(applied.kept, ctx.repoRoot);
    out.found.push(...synthetic.kept);
    out.allowed.push(...[...applied.allowlisted.filter(a => !listed.has(sameLine(a.finding))).map(describeAllowlisted), ...synthetic.allowlisted.filter(f => !listed.has(sameLine(f))).map(describeSyntheticCanaryAllowlisted), ...describeStale(applied.stale), ...applied.missed.map(describeMissed)].map(line => `${where}: ${line}`));
  }
  return out;
}

const place = (f: CommitFinding) => `${f.severity} ${f.id} (commit ${f.commit.slice(0, 12)}, ${displayPath(f.file)}, line ${f.line ?? '?'})`;

/**
 * The credentials a push of `head` would publish when origin has no base branch, and how to take them out. No reviewed policy
 * exists there, so nothing the branch says allows one. Each commit is read, and the files as a whole, because a rule can need two
 * lines that two commits added.
 */
export function firstPushFindings(repoRoot: string, head: string, branch: string, timeoutMs: number, remote: string): { found: string[]; fix: string } | { error: string } {
  const scope: Scope = { repoRoot, timeoutMs, env: process.env, headBootstrap: true, config: { allowlist: [] } };
  const answers = new Map<string, ReturnType<DestinationRefs>>();
  const commits = unpublished(scope, head, remote, (cwd, url) => { if (!answers.has(url)) answers.set(url, destinationRefsUnprompted(cwd, url)); return answers.get(url)!; });
  if (!commits) return { error: `${remote} couldn't be asked which commits it has` };
  const had = new Set([...answers.values()].map(refs => refs?.find(r => r.ref === `refs/heads/${branch}`)?.sha));
  const since = had.size === 1 ? heldCommits(repoRoot, [...had].filter(sha => sha !== undefined))[0] : undefined;
  const none = { parts: [], findings: [] };
  const each = scanCommits(scope, pushedAdditions(commits, scope), '', new Set(), none);
  const whole = scanCommits(scope, treeAdditions(head, since, gitRun(scope)), '', new Set(), none);
  if (!each || !whole) return { error: 'the scan of the commits being pushed did not finish' };
  const long = [...each.unsplit, ...whole.unsplit];
  if (long.length) return { error: `a line is too long to scan (${long[0]})` };
  const seen = new Set(each.found.map(sameLine));
  const found = [...each.found, ...whole.found.filter(f => !seen.has(sameLine(f)))];
  const holding = commitsBeyond(head, [], gitRun(scope)).filter(c => found.some(f => f.commit === c));
  return { found: found.map(place), fix: holding.length ? takeOutOfCommits(head, holding, gitRun(scope), remote) : '' };
}

function run(ctx: PregateContext): CheckResult {
  let parts: ReturnType<typeof addedLines>;
  let commits: string[];
  let asked = true;
  let additions: CommitAddition[];
  let tip: string;
  const remote = destination(ctx);
  try {
    tip = headCommit(ctx);
    parts = addedLines(ctx);
    const toRemote = unpublished(ctx, tip, remote);
    asked = !!toRemote;
    commits = toRemote ?? commitsBeyond(tip, [ctx.baseSha, `--remotes=${remote}/*`], gitRun(ctx));
    additions = pushedAdditions(commits, ctx);
  } catch (err) {
    return environmentResult({ id: 'secrets', stage: 'preflight', status: 'incomplete', inputs: baseInputs(ctx) }, launchCause('tool', (err as Error).message), 'git diff of the added lines did not finish; an incomplete scan never passes');
  }
  const inputs = baseInputs(ctx, { added_lines: sha256(JSON.stringify(parts)), commits_to: tip, push_remote: remote, ...(commits.length ? { commits: sha256(commits.join('\n')) } : {}), ...(asked ? {} : ORIGIN_NOT_ASKED), ...(ctx.config.allowlist.length ? { allowlist: allowlistDigest(ctx.config.allowlist) } : {}) });
  if (!parts.length && !additions.length) return { id: 'secrets', stage: 'preflight', status: 'pass', detail: 'no added lines', inputs };
  // A run killed mid-scan under the same --run id must not keep its added-line copies: clear them before writing new ones.
  fs.rmSync(path.join(ctx.scratch, 'secrets'), { recursive: true, force: true });
  const tmp = checkScratch(ctx.scratch, 'secrets');
  const base: CheckResult = { id: 'secrets', stage: 'preflight', status: 'incomplete', inputs };
  try {
    const scan = scanReadings(parts, tmp, { repoRoot: ctx.repoRoot, timeoutMs: ctx.timeoutMs, env: ctx.env });
    if ('failed' in scan) return environmentResult(base, launchCause('tool', scan.failed.evidence), scan.failed.detail);
    const { findings, parsedAll, unsplit } = scan;
    let { high, medium } = scan;
    // The allowlist applies only to findings the scanner reported in full; an unparsed report keeps its exit-code verdict.
    const unique = uniqueFindings(findings);
    const pinned = parsedAll ? pinnedPaths(ctx.config.allowlist, unique) : [];
    const pins = hashPinnable(ctx.repoRoot, pinned, !ctx.headBootstrap);
    if (pinned.length) inputs.pins = sha256(JSON.stringify(pinned.map(p => [p, pins.digests.get(p) ?? `inert: ${pins.inert.get(p)}`])));
    const applied = parsedAll && ctx.config.allowlist.length ? applyAllowlist(unique, ctx.config.allowlist, pins) : { kept: unique, allowlisted: [], untested: [], missed: [], stale: [] };
    const synthetic = parsedAll ? filterSyntheticTestCanaries(applied.kept, ctx.repoRoot) : { kept: applied.kept, allowlisted: [] };
    const kept = synthetic.kept;
    if (parsedAll) { high = kept.some(f => f.severity === 'HIGH'); medium = kept.some(f => f.severity === 'MEDIUM'); }
    const history = scanCommits(ctx, additions, tmp, new Set([...applied.allowlisted.map(a => a.finding), ...synthetic.allowlisted].map(sameLine)), { parts, findings: unique });
    if (!history) return environmentResult(base, launchCause('tool', 'the scan of the commits did not finish'), 'the scan of the commits being pushed did not finish; an incomplete scan never passes');
    const now = new Set(kept.map(sameLine));
    const removed = history.found.filter(f => !now.has(sameLine(f)));
    const holding = commits.filter(c => history.found.some(f => f.commit === c));
    const render = (f: Scanned | CommitFinding) => `${f.severity} ${f.id} [${f.category}]: ${f.description ?? ''}${f.line ? ` (${'commit' in f ? `commit ${f.commit.slice(0, 12)}, ` : ''}${f.file ? `${displayPath(f.file)}, ` : ''}${f.fileLine ? 'line' : 'added line'} ${f.line})` : ''}`;
    const allowLines = [...describePinCounts(applied.allowlisted), ...applied.allowlisted.map(describeAllowlisted), ...synthetic.allowlisted.map(describeSyntheticCanaryAllowlisted), ...describeStale(applied.stale), ...applied.untested.map(describeUntested), ...applied.missed.map(describeMissed), ...history.allowed];
    const totalAllowlisted = applied.allowlisted.length + synthetic.allowlisted.length;
    const allowlistedIds = [...new Set([...applied.allowlisted.map(a => a.finding.id), ...synthetic.allowlisted.map(f => f.id)])];
    const allowNote = totalAllowlisted ? `; ${totalAllowlisted} allowlisted (${allowlistedIds.join(', ')})` : '';
    // HIGH and any MEDIUM credential fail; a MEDIUM hygiene/internal/pii/legal
    // hit in code (a `.local` property reads as a hostname) is listed as warn:
    // there is no user to answer gstack-redact's per-finding question here.
    const blocking = kept.filter(isCredential);
    const advisory = kept.filter(f => f.severity === 'MEDIUM' && f.category !== 'secret');
    const binary = parts.filter(p => p.binary).length;
    const scanned = `${parts.length} file${parts.length === 1 ? '' : 's'}${binary ? ` (${binary} binary)` : ''}`;
    const lineCount = parts.reduce((n, p) => n + (p.keep?.length ?? (p.texts[0] ?? '').split('\n').length), 0);
    const repin = applied.stale.length ? `a pinned file's pin did not apply (the allowlist[…] pin lines): if its new bytes are intended, run gstack-pregate pin ${displayPath(applied.stale[0]!.finding.file)} --source "<upstream repository@commit and the command that built it>" --reason "<why its findings are benign>", land that entry on ${ctx.base} in its own PR first (it reads its policy from ${ctx.base}), then rerun; for an inert pin, fix the reason its line names first (docs/pregate.md#allowlist-pins). Otherwise ` : '';
    const fail = (lines: string[], detail: string): CheckResult => ({ ...base, status: 'fail', cause: 'diff', lines: [...lines, ...allowLines], code: 'PREGATE_SECRETS', detail: `${detail}${allowNote}`, fix: `${repin}${holding.length ? takeOutOfCommits(tip, holding, gitRun(ctx), remote) : `${repin ? 'r' : 'R'}otate and remove the credential from the added lines (history included).`} Secrets cannot be downgraded (a benign finding is allowlisted by id, path and pattern in the policy, never env.value)` });
    const notScanned = parts.filter(p => p.unscanned).map(p => `file not scanned: ${displayPath(p.file)} (${p.unscanned})`);
    for (const line of history.unsplit) unsplit.add(line);
    if (unsplit.size) return { ...base, status: 'fail', cause: 'diff', lines: [...[...unsplit].map(l => `line not scanned within 16 MiB: ${l}`), ...[...blocking, ...removed, ...advisory].map(render), ...allowLines], code: 'PREGATE_SECRETS', detail: `${unsplit.size} added line(s) cannot be scanned within gstack-redact's 16 MiB limit; a line is never cut for scanning, so it never passes${allowNote}`, fix: 'break the long lines into shorter ones (one record per line) or keep the file out of the branch; the secrets scan reads each line whole, beside 64K characters of the text before it, in parts of at most 16 MiB' };
    if (notScanned.length) return { ...base, status: 'fail', cause: 'diff', lines: [...notScanned, ...[...blocking, ...removed, ...advisory].map(render), ...allowLines], code: 'PREGATE_SECRETS', detail: `${notScanned.length} untracked file(s) too large to read; a file the check did not scan never passes${allowNote}`, fix: 'commit the file so the diff scan reads it in parts, or move it out of the working tree' };
    if (removed.length) return fail([...blocking, ...removed, ...advisory].map(render), `${blocking.length ? `${blocking.length} credential finding(s) in added lines and ` : ''}${removed.length} in single commits being pushed (${[...new Set([...blocking, ...removed].map(f => f.id))].join(', ')})`);
    if (!high && !medium) return { ...base, status: 'pass', ...(allowLines.length ? { lines: allowLines } : {}), detail: `${lineCount} added lines clean in ${scanned}${kept.length ? ` (${kept.length} WARN)` : ''}${allowNote}` };
    if (blocking.length) return fail([...blocking, ...advisory].map(render), `${blocking.length} credential finding(s) in added lines (${blocking.map(f => f.id).join(', ')})`);
    if (high) return fail(kept.map(render), 'HIGH finding(s) in added lines');
    return { ...base, status: 'warn', cause: 'diff', lines: [...advisory.map(render), ...allowLines], code: 'PREGATE_SECRETS', detail: `${advisory.length} MEDIUM non-credential finding(s) in added lines (${[...new Set(advisory.map(f => f.id))].join(', ')})${allowNote}`, fix: 'read each listed line; gstack-post asks about the same findings when the PR body quotes them; a benign one is allowlisted by id or category, path and pattern in the policy' };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export const secretsCheck: CheckDef = { id: 'secrets', stage: 'preflight', tier: 1, downgradable: false, needsRepoCommands: false, run };
