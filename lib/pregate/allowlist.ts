/**
 * pregate/allowlist — the policy's `allowlist` applied to the secrets check's
 * findings (Lane D, GSTA-112; harness-evals #81/#83, GSTA-102, GSTA-106). A
 * pattern entry names a gstack-redact finding id or a non-secret category, and
 * scopes it by path globs and/or regular expressions matched at the finding's
 * position in the added line (anchored there, so a dummy token's shape never
 * covers a real key that happens to share its line). A pin entry (GST-4446)
 * names finding ids and exact files with the SHA-256 of their bytes: it covers
 * a finding only in a file the check hashed to that digest (lib/pregate/pins.ts),
 * so one changed byte brings every finding back. `env.value`, the real value
 * of a credential-named environment variable, is never consulted against the
 * list: validation refuses an entry naming it, and this matcher keeps such a
 * finding whatever the entries say (#3449).
 */
import { matchesAny } from '../ship-policy';
import { sha256 } from './context';
import { ALLOWLISTABLE_CATEGORIES, entryPatterns, isPinEntry, nonAllowlistable, type AllowlistEntry } from './config';

export interface AllowlistFinding {
  id: string; category: string; severity: string; file: string; line?: number; col?: number;
  /** The added line the finding sits on (for `pattern`); absent when the scanner gave no position. */
  lineText?: string;
  /** `line` numbers the whole file (a Dart or Python file scanned whole, #3630), not the added lines. */
  fileLine?: boolean;
}
export interface Allowlisted<F extends AllowlistFinding = AllowlistFinding> { finding: F; index: number; entry: AllowlistEntry }
/** A kept finding in a file a pin entry names for it, whose pin did not apply: `why` is the digest mismatch or the reason the pin was inert. */
export interface StalePin<F extends AllowlistFinding = AllowlistFinding> extends Allowlisted<F> { why: string }
/** What the check learned about pinned files: each verified file's SHA-256, and why each other pinned file could not be trusted. */
export interface PinState { digests: ReadonlyMap<string, string>; inert: ReadonlyMap<string, string> }

/** Characters of the added line a pattern is tested on, from the finding's column: a match that reaches the cut never covers. */
export const PATTERN_WINDOW = 4096;

/** Whether `id` names this finding: the id itself, or its category when the category may be named whole. */
function namesId(id: string, f: AllowlistFinding): boolean {
  if (id === f.id) return true;
  return (ALLOWLISTABLE_CATEGORIES as readonly string[]).includes(id) && id === f.category;
}
const names = (e: AllowlistEntry, f: AllowlistFinding) => isPinEntry(e) ? e.findings.some(id => namesId(id, f)) : namesId(e.finding, f);

/** Whether a finding has the position a `pattern` needs: the added line and a 1-based column. */
const positioned = (f: AllowlistFinding) => f.lineText !== undefined && !!f.col;

const compile = (source: string): RegExp | null => { try { return new RegExp(source); } catch { return null; } };

/** A pattern that can assert on text past its own match (a lookahead, or an end anchor): the window cannot stand in for the line. */
const readsAhead = (source: string) => /\(\?[=!]|(?<!\\)\$/.test(source);

/**
 * Any pattern, anchored at the finding's column and ending at a token boundary (so a short pattern never covers the
 * head of a longer value), on at most PATTERN_WINDOW characters. When the line runs past the window, a match that
 * ends at the cut is refused (the boundary there is the cut, not the text), and a pattern that reads ahead of its
 * match is tested on the whole rest of the line, as before the window. So the window never covers what the whole line
 * would not; a finding with no position never matches a pattern.
 */
function patternHits(anchored: { re: RegExp | null; ahead: boolean }[], f: AllowlistFinding): boolean {
  if (!anchored.length) return true;
  if (!positioned(f)) return false;
  const whole = f.lineText!.slice(f.col! - 1);
  const rest = whole.slice(0, PATTERN_WINDOW + 1);
  const cut = whole.length > PATTERN_WINDOW;
  return anchored.some(({ re, ahead }) => {
    if (!re) return false;
    if (cut && ahead) return re.test(whole);
    const m = re.exec(rest);
    return !!m && (!cut || m[0].length < PATTERN_WINDOW);
  });
}

/** Whether any pattern matches somewhere near the finding (for the `missed` row), on the same bounded text. */
function nearLine(loose: (RegExp | null)[], f: AllowlistFinding): boolean {
  const start = Math.max(0, (f.col ?? 1) - 1 - PATTERN_WINDOW);
  const text = f.lineText!.slice(start, (f.col ?? 1) - 1 + PATTERN_WINDOW + 1);
  return loose.some(re => !!re && re.test(text));
}

/** Whether the pin entry names this exact file and the check hashed it to the pinned digest. */
function pinHits(e: AllowlistEntry, f: AllowlistFinding, pins: PinState | undefined): boolean {
  if (!isPinEntry(e) || !Object.hasOwn(e.files, f.file)) return false;
  const got = pins?.digests.get(f.file);
  return got !== undefined && got === e.files[f.file];
}

/**
 * Split findings into the ones an entry covers (with the entry) and the ones kept; env.value and engine.* are always
 * kept. `untested` lists kept findings that a pattern entry named by id and path but could not test because the
 * scanner gave no position, so the table says why the entry was inert; `missed` lists kept findings that a pattern
 * entry named by id and path whose pattern matches the finding's line but not at its position (#3630: the entry was
 * written from the name, not the value); `stale` lists kept findings in a file a pin entry names for them whose
 * pin did not apply (the bytes changed, or the check could not trust them).
 */
export function applyAllowlist<F extends AllowlistFinding>(findings: readonly F[], entries: readonly AllowlistEntry[], pins?: PinState): { kept: F[]; allowlisted: Allowlisted<F>[]; untested: Allowlisted<F>[]; missed: Allowlisted<F>[]; stale: StalePin<F>[] } {
  const kept: F[] = [];
  const allowlisted: Allowlisted<F>[] = [];
  const untested: Allowlisted<F>[] = [];
  const missed: Allowlisted<F>[] = [];
  const stale: StalePin<F>[] = [];
  const anchored = entries.map(e => entryPatterns(e).map(p => ({ re: compile(`^(?:${p})(?![\\w-])`), ahead: readsAhead(p) })));
  const loose = entries.map(e => entryPatterns(e).map(compile));
  for (const f of findings) {
    const scoped = (e: AllowlistEntry) => names(e, f) && (isPinEntry(e) ? Object.hasOwn(e.files, f.file) : !e.paths || matchesAny(e.paths, f.file));
    const index = nonAllowlistable(f.id) ? -1 : entries.findIndex((e, i) => scoped(e) && (isPinEntry(e) ? pinHits(e, f, pins) : patternHits(anchored[i]!, f)));
    if (index >= 0) { allowlisted.push({ finding: f, index, entry: entries[index]! }); continue; }
    kept.push(f);
    if (nonAllowlistable(f.id)) continue;
    const pin = entries.findIndex(e => isPinEntry(e) && scoped(e));
    if (pin >= 0) {
      const e = entries[pin] as Extract<AllowlistEntry, { files: Record<string, string> }>;
      const got = pins?.digests.get(f.file);
      const why = got !== undefined ? `sha256 ${got.slice(0, 12)}… on disk, ${e.files[f.file]!.slice(0, 12)}… pinned` : pins?.inert.get(f.file) ?? 'the check did not hash it';
      stale.push({ finding: f, index: pin, entry: e, why });
      continue;
    }
    const named = entries.findIndex((e, i) => anchored[i]!.length > 0 && scoped(e) && (!positioned(f) || nearLine(loose[i]!, f)));
    if (named >= 0) (positioned(f) ? missed : untested).push({ finding: f, index: named, entry: entries[named]! });
  }
  return { kept, allowlisted, untested, missed, stale };
}

/**
 * GST-3528: a file name as reports print it. A name holding a control, C1 or
 * bidi-override character is JSON-quoted with those characters escaped, so it
 * can't rewrite the terminal line that names it.
 */
export function displayPath(file: string): string {
  const unsafe = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
  return unsafe.test(file) ? JSON.stringify(file).replace(unsafe, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) : file;
}

/** sha256 of the entries, for the check's `inputs.allowlist`. */
export const allowlistDigest = (entries: readonly AllowlistEntry[]) => sha256(JSON.stringify(entries));

/** How a report names an entry: its finding id, or a pin's ids. */
const label = (e: AllowlistEntry) => isPinEntry(e) ? `pin ${e.findings.join(',')}` : e.finding;

/** One table line per finding a pattern entry named but could not test: the finding is kept. */
export function describeUntested(a: Allowlisted): string {
  return `allowlist[${a.index}] ${label(a.entry)} not tested on ${a.finding.id} (${displayPath(a.finding.file)}): the scanner gave no position for its pattern; the finding is kept`;
}

/** One table line per finding a pattern entry named but did not match: the pattern is tested from where the flagged value starts, never the name before it. */
export function describeMissed(a: Allowlisted): string {
  return `allowlist[${a.index}] ${label(a.entry)} pattern did not match ${a.finding.id} (${displayPath(a.finding.file)}${a.finding.line ? `, ${a.finding.fileLine ? 'line' : 'added line'} ${a.finding.line}` : ''}, col ${a.finding.col}): a pattern is matched from where the flagged value starts, not from the name; the finding is kept`;
}

/** One table line per allowlisted finding: what, where, and which entry (with its reason) covered it. */
export function describeAllowlisted(a: Allowlisted): string {
  const where = a.finding.line ? ` (${displayPath(a.finding.file)}, ${a.finding.fileLine ? 'line' : 'added line'} ${a.finding.line})` : ` (${displayPath(a.finding.file)})`;
  return `allowlisted ${a.finding.id}${where} by allowlist[${a.index}] ${label(a.entry)}: ${a.entry.reason}`;
}

/** One line per pinned file whose pin did not apply, with the count of its findings now kept. */
export function describeStale(stale: readonly StalePin[]): string[] {
  const byFile = new Map<string, { a: StalePin; ids: Map<string, number> }>();
  for (const a of stale) {
    const row = byFile.get(a.finding.file) ?? { a, ids: new Map<string, number>() };
    row.ids.set(a.finding.id, (row.ids.get(a.finding.id) ?? 0) + 1);
    byFile.set(a.finding.file, row);
  }
  return [...byFile.values()].map(({ a, ids }) => `allowlist[${a.index}] pin for ${displayPath(a.finding.file)} did not apply (${a.why}); its findings are kept: ${[...ids].map(([id, n]) => `${id} ${n}`).join(', ')}`);
}

/** One summary line per pin entry that covered findings: files and per-id counts, with its source, so the record shows what the pin vouched for. */
export function describePinCounts(allowlisted: readonly Allowlisted[]): string[] {
  const byEntry = new Map<number, { e: AllowlistEntry; files: Set<string>; ids: Map<string, number> }>();
  for (const a of allowlisted) {
    if (!isPinEntry(a.entry)) continue;
    const row = byEntry.get(a.index) ?? { e: a.entry, files: new Set<string>(), ids: new Map<string, number>() };
    row.files.add(a.finding.file);
    row.ids.set(a.finding.id, (row.ids.get(a.finding.id) ?? 0) + 1);
    byEntry.set(a.index, row);
  }
  return [...byEntry].map(([i, { e, files, ids }]) => `allowlist[${i}] pin covered ${[...ids].map(([id, n]) => `${id} ${n}`).join(', ')} in ${files.size} file${files.size === 1 ? '' : 's'} (source: ${isPinEntry(e) ? e.source : ''})`);
}
