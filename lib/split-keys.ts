/**
 * split-keys — keys a check can't recognize in the lines one commit adds, because the text that marks them is on a line that
 * commit didn't add: an AWS secret whose name is a commit earlier or later, a private key put under a BEGIN line that was
 * already there. So the whole file is read, at every commit that changes it. Only a value on a line one of the commits added
 * counts; an old key on a line nobody touched is never named, nor a value that stood beside its marking text before the push.
 *
 * What comes back has the shape of the lines a commit adds, for the same scan: the marking text beside the line with the value,
 * under the commit that added the value, held to the one rule it was found by. Shared by pregate's `secrets` check and
 * bin/gstack-redact-prepush.
 */
import { gitBytes, type CommitAddition } from './commit-additions';
import type { DiffRun } from './diff-parts';
import { scan } from './redact-engine';
import { PATTERNS } from './redact-patterns';

const PEM = PATTERNS.find(p => p.id === 'pem.private_key')!;
/** The rules that need a second text near the value. */
const NEAR = PATTERNS.filter(p => p.category === 'secret' && p.nearRegex);
const everywhere = (re: RegExp) => new RegExp(re.source, `${re.flags.replace('g', '')}g`);
const PEM_END = /-----END [A-Z ]*KEY-----/;
/** A line of a private key's body, with what a string literal or a comment puts around it. */
const PEM_BODY = /^[^A-Za-z0-9+/]*(?:(?:\/{2,3}|\/\*|\+(?=[\s"'`]))[^A-Za-z0-9+/]*){0,3}(?=[A-Za-z0-9+/])(?=\S*[A-Z])(?=\S*[a-z])(?=\S*\d)[A-Za-z0-9+/]{32,}(?![A-Za-z0-9+/])={0,2}(?:\\[rn])*[^A-Za-z0-9]*$/;
const KEY_TEXT = /[A-Za-z0-9+/]{32,}/;
/** Lines without key text (the `Proc-Type:` lines of a PEM file, a blank one) that may stand between a BEGIN line and its key. */
const PEM_GAP = 5;
/** What every such value has, for a quick first look; `holds` decides. */
const LIKELY = /[A-Za-z0-9+/=]{32}|Bearer|[^\x00-\x7f]/;
/** Whether a line holds a value for a rule. Not a commit id: what a workflow pins an AWS action to, right above its `aws-secret-access-key:`. */
const holds = (rule: typeof PEM, line: string) => rule === PEM ? PEM_BODY.test(line) : [...line.matchAll(everywhere(rule.regex))].some(m => rule.id !== 'aws.secret_key' || !COMMIT_ID.test(m[1]!));
const COMMIT_ID = /^[0-9a-f]{40}$/i;
/** How many characters of a file one the scanner reads can take (`&quot;`). */
const ENTITY = 8;
/** The control characters scannableReadings makes a space in a file with a NUL. */
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]+/g;
const lineKey = (line: string) => line.replace(CONTROL, ' ');
/** A larger file is read only by the lines each commit adds. */
const MAX_BLOB_BYTES = 64 * 1024 * 1024;

type Readings = (text: string) => string[];
type Version = { commit: string; file: string; id: string };
/** What a commit did to a file one of its parents has as `from`, with the bytes `old`; no `old`: that parent doesn't have it. */
type Change = { from: string; old?: string; id: string };
/** A commit's parents, and what differs from each of them, by file. */
type Commit = { parents: string[]; changes: Array<Map<string, Change>> };
/** A mark in a file and the lines beside it with a value. */
type Marked = { rule: typeof PEM; mark: string; lines: MarkedLine[] };
/** `line`: from 0. `matches`: everything the rule matches in `text`; `key`: the key in it, however it is laid out; `near`: beside the mark, says the scan. */
type MarkedLine = { line: number; text: string; matches: Array<{ at: number; value: string; key: string; near: boolean }> };

/** `commits`: the ones whose files are read; `pushed`: every commit this push publishes; `added`: the lines each of those adds (commitAdditions). */
export function splitKeys(commits: readonly string[], pushed: readonly string[], added: readonly CommitAddition[], readings: Readings, run: DiffRun): CommitAddition[] {
  const values = new Set<string>();
  const files = new Set<string>();
  const rules = new Set<typeof PEM>();
  for (const { file, text } of added) for (const reading of readings(text)) for (const line of reading.split('\n')) {
    if (!LIKELY.test(line)) continue;
    const held = [PEM, ...NEAR].filter(rule => holds(rule, matchable(line)));
    if (!held.length) continue;
    for (const rule of held) rules.add(rule);
    values.add(lineKey(line));
    files.add(file);
  }
  if (!commits.length || !values.size) return [];
  const isAdded = (line: string) => values.has(lineKey(line));
  const history = historyOf(pushed, run);
  const versions = new Map<string, Version[]>();
  for (const v of versionsOf(commits, history, files)) {
    if (!versions.has(v.id)) versions.set(v.id, []);
    versions.get(v.id)!.push(v);
  }

  const adder = lineAdder(history, run);
  const found: Array<{ rule: typeof PEM; mark: string; line: MarkedLine; own: Set<string>; from: Version & { line: number } }> = [];
  const named = new Set<string>();
  for (const [id, text] of blobs([...versions.keys()], run)) for (const reading of readings(text)) for (const { rule, mark, lines } of marked(reading, rules, isAdded)) for (const version of versions.get(id)!) for (const line of lines) {
    const from = adder(version, line.line + 1);
    if (!from) continue;
    const place = [rule.id, from.line, from.commit, from.file].join('\n');
    const own = new Set(line.matches.filter(m => m.near && !named.has(`${place}\n${m.key}`)).map(m => m.key));
    for (const key of own) named.add(`${place}\n${key}`);
    if (own.size) found.push({ rule, mark, line, own, from });
  }
  if (!found.length) return [];

  const before = new Set<string>();
  for (const [, text] of blobs(startsOf(history, files, run), run)) for (const reading of readings(text)) for (const { rule, lines } of marked(reading, rules, line => LIKELY.test(line))) {
    for (const { matches } of lines) for (const m of matches) if (m.near) before.add(`${rule.id}\n${m.key}`);
  }

  const out = new Map<string, CommitAddition>();
  let last: { rule: typeof PEM; mark: string; place: string } | undefined;
  for (const { rule, mark, line: { text, matches }, own, from: { line, ...version } } of found) {
    for (const key of own) if (before.has(`${rule.id}\n${key}`)) own.delete(key);
    if (!own.size) continue;
    const place = [rule.id, version.commit, version.file].join('\n');
    // The lines of one private key stay under one BEGIN line.
    const same = rule === PEM && last?.place === place && last.mark === mark;
    last = { rule, mark, place };
    const block = [...(same ? [] : [mark]), masked(text, matches, own), ...(rule === PEM ? [] : [mark])];
    const entry = out.get(place);
    if (entry) { entry.text += `\n${block.join('\n')}`; entry.lines.push(...block.map(() => line)); }
    else out.set(place, { commit: version.commit, file: version.file, blob: version.id, only: rule.id, text: block.join('\n'), lines: block.map(() => line) });
  }
  return [...out.values()];
}

/** A line of a private key's body. Slashes in front may be a comment's. */
const keyLine = (text: string) => { const { 0: value, index: at } = KEY_TEXT.exec(text)!; return { at, value, key: value.replace(/^\/+/, ''), near: true }; };

/** Where a file holds a value beside its marking text, on the lines `wants` picks. Text around several marks is scanned once, and only near those lines. */
function* marked(text: string, rules: ReadonlySet<typeof PEM>, wants: (line: string) => boolean): Generator<Marked> {
  const lines = text.split('\n');
  const wanted = lines.map(wants);
  if (!wanted.includes(true)) return;
  const plain = matchable(text);
  const lengths = plain.split('\n').map(line => line.length + 1);
  for (const rule of rules) {
    const window = ENTITY * (rule.nearWindow ?? 0);
    const spans: Array<{ mark: string; first: number; last: number }> = [];
    let at = 0;
    let here = 0;
    let read = -1;
    for (const { 0: mark, index } of plain.matchAll(everywhere(rule.nearRegex ?? rule.regex))) {
      here += newlines(plain.slice(at, index));
      at = index;
      if (rule === PEM) {
        if (here === read) continue;
        read = here;
        const body = pemBody(lines, here + 1).filter(line => wanted[line]);
        if (body.length) yield { rule, mark, lines: body.map(line => ({ line, text: lines[line]!, matches: [keyLine(matchable(lines[line]!))] })) };
        continue;
      }
      const first = here - newlines(plain.slice(Math.max(0, index - window), index));
      const last = here + newlines(plain.slice(index, index + mark.length + window));
      const span = spans.at(-1);
      if (span && first <= span.last) span.last = Math.max(span.last, last);
      else spans.push({ mark, first, last });
    }
    for (const { mark, first, last } of spans) {
      if (!wanted.slice(first, last + 1).includes(true)) continue;
      const hits = new Map<number, number[]>();
      for (const part of around(lengths, wanted, first, last, window)) {
        for (const f of scan(lines.slice(part.first, part.last + 1).join('\n'), { processEnv: {}, maxBytes: MAX_BLOB_BYTES, only: rule.id }).findings) {
          const line = part.first + f.line - 1;
          if (f.id !== rule.id || !wanted[line]) continue;
          if (!hits.has(line)) hits.set(line, []);
          hits.get(line)!.push(f.col - 1);
        }
      }
      yield { rule, mark, lines: [...hits].map(([line, columns]) => ({ line, ...matchesOf(rule, lines[line]!, columns) })) };
    }
  }
}

/** The wanted lines from `first` to `last`, each with at least `window` characters on both sides, counted as the scanner reads them; stretches that touch are one. */
function around(lengths: readonly number[], wanted: readonly boolean[], first: number, last: number, window: number): Array<{ first: number; last: number }> {
  const parts: Array<{ first: number; last: number }> = [];
  for (let line = first; line <= last; line++) {
    if (!wanted[line]) continue;
    let [from, to] = [line, line];
    const before = parts.at(-1);
    for (let left = window; from > first && left > 0 && !(before && from <= before.last); ) left -= lengths[--from]!;
    for (let left = window; to < last && left > 0; ) left -= lengths[++to]!;
    if (before && from <= before.last + 1) before.last = Math.max(before.last, to);
    else parts.push({ first: from, last: to });
  }
  return parts;
}

/** The line as the scanner reads it, and what the rule matches in it. `columns`, in order: where the scan found values beside a mark. */
function matchesOf(rule: typeof PEM, line: string, columns: readonly number[]): Omit<MarkedLine, 'line'> {
  const text = matchable(line);
  let [column, start] = [0, 0];
  const starts = columns.map(next => {
    start += text === line ? next - column : matchable(line.slice(column, next)).length;
    column = next;
    return start;
  });
  let n = 0;
  const matches = [...text.matchAll(everywhere(rule.regex))].map(({ 0: value, 1: inner, index }) => {
    while (n < starts.length && starts[n]! < index) n++;
    return { at: index, value, key: inner ?? value, near: starts[n]! < index + value.length && !(rule.id === 'aws.secret_key' && COMMIT_ID.test(inner!)) };
  });
  return { text, matches };
}

/** The line with every match but `own` made spaces: a mark put next to the line must not mark the others. */
function masked(text: string, matches: MarkedLine['matches'], own: ReadonlySet<string>): string {
  let [out, end] = ['', 0];
  for (const { at, value, key } of matches) if (!own.has(key)) { out += text.slice(end, at) + ' '.repeat(value.length); end = at + value.length; }
  return out + text.slice(end);
}

const newlines = (text: string) => text.split('\n').length - 1;

/** The text as the scanner reads it (normalizeWithMap), without the map or HTML entities: every line keeps its number. */
const matchable = (text: string) => /[^\x00-\x7f]/.test(text) ? text.replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '').normalize('NFKC') : text;

/** The lines of key text from `start` on, up to the END line, the next BEGIN line or a longer stretch without any. */
function pemBody(lines: readonly string[], start: number): number[] {
  const body: number[] = [];
  for (let i = start, gap = 0; i < lines.length && gap <= PEM_GAP; i++) {
    const line = matchable(lines[i]!);
    if (PEM_END.test(line) || PEM.regex.test(line)) break;
    if (PEM_BODY.test(line)) { body.push(i); gap = 0; } else gap++;
  }
  return body;
}

/** Each of `commits` with its parents and what it changed. One pass of git for each parent a commit can have. */
function historyOf(commits: readonly string[], run: DiffRun): Map<string, Commit> {
  const history = new Map<string, Commit>();
  if (!commits.length) return history;
  for (const line of gitBytes(['rev-list', '--no-walk=unsorted', '--parents', '--stdin'], { ...run, input: commits.join('\n') + '\n' }).toString('latin1').trim().split('\n')) {
    const [commit, ...parents] = line.split(' ');
    history.set(commit!, { parents, changes: (parents.length ? parents : ['']).map(() => new Map()) });
  }
  for (let n = 0; ; n++) {
    const input = [...history].filter(([, c]) => n < c.changes.length).map(([id, c]) => `${id} ${c.parents[n] ?? ''}`.trim() + '\n').join('');
    if (!input) return history;
    const raw = gitBytes(['diff-tree', '--stdin', '-r', '--root', '--raw', '-z', '-M', '--no-abbrev'], { ...run, input }).toString('utf8').split('\0');
    let changes = new Map<string, Change>();
    for (let i = 0; i < raw.length; i++) {
      if (!raw[i]!.startsWith(':')) { changes = history.get(raw[i]!)?.changes[n] ?? changes; continue; }
      const [was, mode, old, id, status] = raw[i]!.split(' ');
      const from = raw[++i]!;
      const file = status!.startsWith('R') ? raw[++i]! : from;
      if (/^(?:100|120)/.test(mode!)) changes.set(file, { from, ...(/^:(?:100|120)/.test(was!) ? { old } : {}), id: id! });
    }
  }
}

/**
 * Every version `commits` made of `files`, under any name they gave them. Not a file a commit made whole: its added lines are the
 * file. Of a merge, the files that differ from every parent: the others are a parent's own.
 */
function versionsOf(commits: readonly string[], history: ReadonlyMap<string, Commit>, files: ReadonlySet<string>): Version[] {
  const made: Version[] = [];
  const wanted = new Set(files);
  const read = new Set(commits);
  for (const commit of history.keys()) {
    const [first, ...others] = history.get(commit)!.changes;
    for (const [file, change] of first!) {
      const all = [change, ...others.flatMap(o => o.get(file) ?? [])];
      if (all.length <= others.length || all.every(c => !c.old)) continue;
      if (read.has(commit)) made.push({ commit, file, id: change.id });
      if (all.some(c => !c.old || c.from !== file)) wanted.add(file);
    }
  }
  return made.filter(v => wanted.has(v.file));
}

/** The blobs of `files` in the commits the push starts from, under any name a pushed commit gave them. */
function startsOf(history: ReadonlyMap<string, Commit>, files: ReadonlySet<string>, run: DiffRun): string[] {
  const names = new Set(files);
  for (const { changes } of history.values()) for (const [file, { from }] of changes.flatMap(c => [...c])) if (from !== file) names.add(from).add(file);
  const starts = new Set([...history.values()].flatMap(c => c.parents).filter(id => !history.has(id)));
  const ids = [...starts].flatMap(start => gitBytes(['ls-tree', '-r', '-z', '--full-tree', start], run).toString('utf8').split('\0'))
    .flatMap(entry => { const [, type, id, file] = /^\d+ (\w+) (\w+)\t([^]*)$/.exec(entry) ?? []; return type === 'blob' && names.has(file!) ? [id!] : []; });
  return [...new Set(ids)];
}

/**
 * Who added a line (from 1) of a version: the pushed commit, its version of the file and the line there; nothing when any parent
 * the push starts from has the line. `git blame` doesn't fit: a configured `blame.ignoreRevsFile` can't be turned off, and makes a
 * listed commit's lines somebody else's.
 */
function lineAdder(history: ReadonlyMap<string, Commit>, run: DiffRun) {
  type Place = { commit: string; file: string; line: number };
  const hunks = new Map<string, Hunk[]>();
  const known = new Map<string, (Version & { line: number }) | undefined>();
  const keyOf = (p: Place) => `${p.commit} ${p.line} ${p.file}`;
  /** The same line in each parent that has it. */
  const inParents = ({ commit, file, line }: Place): Place[] => history.get(commit)!.parents.flatMap((parent, n) => {
    const change = history.get(commit)!.changes[n]!.get(file);
    if (!change) return [{ commit: parent, file, line }];
    if (!change.old) return [];
    const pair = `${change.old} ${change.id}`;
    if (!hunks.has(pair)) hunks.set(pair, change.old === change.id ? [] : hunksOf(change.old, change.id, run));
    const old = oldLine(hunks.get(pair)!, line);
    return old === undefined ? [] : [{ commit: parent, file: change.from, line: old }];
  });
  return ({ commit, file }: Version, line: number) => {
    const top = { commit, file, line };
    for (const stack: Place[] = [top]; stack.length;) {
      const place = stack.at(-1)!;
      const parents = inParents(place);
      const published = parents.some(p => !history.has(p.commit));
      const open = published ? [] : parents.filter(p => !known.has(keyOf(p)));
      if (open.length) { stack.push(...open); continue; }
      const from = parents.map(p => known.get(keyOf(p)));
      known.set(keyOf(place), published || from.includes(undefined) ? undefined : from[0] ?? { ...place, id: history.get(place.commit)!.changes[0]!.get(place.file)!.id });
      stack.pop();
    }
    return known.get(keyOf(top));
  };
}

/** Lines `at` up to `end` of the new text stand where the old one has lines up to `old`. */
type Hunk = { at: number; end: number; old: number };

function hunksOf(old: string, id: string, run: DiffRun): Hunk[] {
  const diff = gitBytes(['diff', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', '--inter-hunk-context=0', old, id], run).toString('latin1');
  // Not /^/m: a carriage return inside a line starts a line for it.
  return [...diff.matchAll(/\n@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/g)].map(m => {
    const [removed, added] = [Number(m[2] ?? 1), Number(m[4] ?? 1)];
    const at = Number(m[3]) + (added ? 0 : 1);
    return { at, end: at + added, old: Number(m[1]) + (removed || 1) };
  });
}

/** Where a line of the new text stands in the old one; nothing when it isn't there. */
function oldLine(hunks: readonly Hunk[], line: number): number | undefined {
  let [low, high] = [0, hunks.length];
  while (low < high) { const middle = (low + high) >> 1; if (hunks[middle]!.at <= line) low = middle + 1; else high = middle; }
  const last = hunks[low - 1];
  if (!last) return line;
  return line < last.end ? undefined : line - last.end + last.old;
}

/** The text of each blob, but one over MAX_BLOB_BYTES. */
function* blobs(ids: readonly string[], run: DiffRun): Generator<[string, string]> {
  const batch: string[] = [];
  let bytes = 0;
  const sizes = ids.length ? gitBytes(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { ...run, input: ids.join('\n') + '\n' }).toString('latin1').trim().split('\n') : [];
  for (const entry of sizes) {
    const [id, size] = [entry.split(' ')[0]!, Number(entry.split(' ')[1])];
    if (!Number.isInteger(size)) throw new Error(`git could not read a file of the commits being pushed (${entry})`);
    if (size > MAX_BLOB_BYTES) continue;
    if (bytes + size > MAX_BLOB_BYTES) { yield* readBatch(batch.splice(0), run); bytes = 0; }
    batch.push(id);
    bytes += size;
  }
  yield* readBatch(batch, run);
}

function* readBatch(ids: readonly string[], run: DiffRun): Generator<[string, string]> {
  if (!ids.length) return;
  const all = gitBytes(['cat-file', '--batch=%(objectsize)'], { ...run, input: ids.join('\n') + '\n' });
  let at = 0;
  for (const id of ids) {
    const start = all.indexOf(10, at) + 1;
    const end = start + Number(all.toString('latin1', at, start - 1));
    if (!start || !(end < all.length)) throw new Error('git cat-file did not give every file of the commits being pushed');
    yield [id, all.toString('utf8', start, end)];
    at = end + 1;
  }
}
