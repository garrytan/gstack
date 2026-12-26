/**
 * split-keys — keys a check can't recognize in the lines one commit adds, because the text that marks them is on a line that
 * commit didn't add: an AWS secret whose name is a commit earlier or later, a private key put under a BEGIN line that was
 * already there. So the whole file is read, at every commit that changes it. Only a value on a line one of the commits added
 * counts, by `git blame`; an old key on a line nobody touched is never named.
 *
 * What comes back has the shape of the lines a commit adds, for the same scan: the marking text beside the line with the value,
 * under the commit that added the value, held to the one rule it was found by. Shared by pregate's `secrets` check and
 * bin/gstack-redact-prepush.
 */
import { gitBytes, type CommitAddition } from './commit-additions';
import { diffHeaderPath } from './diff-header';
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
/** A mark in a file, and the lines (from 0) with the values beside it. */
type Marked = { rule: typeof PEM; mark: string; at: number[] };

/** `commits`: the ones whose files are read; `pushed`: every commit this push publishes; `added`: the lines each of those adds (commitAdditions). */
export function splitKeys(commits: readonly string[], pushed: ReadonlySet<string>, added: readonly CommitAddition[], readings: Readings, run: DiffRun): CommitAddition[] {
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
  const { versions, starts } = changedFiles(commits, pushed, files, run);

  const out = new Map<string, CommitAddition & { only: string }>();
  const named = new Set<string>();
  for (const [version, blob] of blobs(versions, run)) for (const text of readings(blob)) {
    const lines = text.split('\n');
    const found = [...marked(text, lines, rules, values)];
    const from = addedBy(version, [...new Set(found.flatMap(m => m.at))], starts, run);
    for (const { rule, mark, at } of found) {
      const own = new Map<string, Array<{ line: number; text: string }>>();
      for (const line of at) {
        const { commit, file, line: number } = from.get(line)!;
        const place = [commit, rule.id, file].join('\n');
        if (!pushed.has(commit) || named.has(`${number} ${place}`)) continue;
        named.add(`${number} ${place}`);
        if (!out.has(place)) out.set(place, { commit, file, blob: `${commit}:${file}`, only: rule.id, text: '', lines: [] });
        if (!own.has(place)) own.set(place, []);
        own.get(place)!.push({ line: number, text: lines[line]! });
      }
      for (const [place, mine] of own) {
        const entry = out.get(place)!;
        const block = [mark, ...mine.map(o => o.text), ...(rule === PEM ? [] : [mark])];
        entry.text += `${entry.lines.length ? '\n' : ''}${block.join('\n')}`;
        entry.lines.push(mine[0]!.line, ...mine.map(o => o.line), ...(rule === PEM ? [] : [mine[0]!.line]));
      }
    }
  }
  return [...out.values()];
}

/** The lines of a file that hold one of `values` beside its marking text. Text around several marks is scanned once. */
function* marked(text: string, lines: readonly string[], rules: ReadonlySet<typeof PEM>, values: ReadonlySet<string>): Generator<Marked> {
  const wanted = lines.map(line => values.has(lineKey(line)));
  if (!wanted.includes(true)) return;
  const plain = matchable(text);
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
        if (body.length) yield { rule, mark, at: body };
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
      const hits = new Set<number>();
      for (const f of scan(lines.slice(first, last + 1).join('\n'), { processEnv: {}, maxBytes: MAX_BLOB_BYTES }).findings) if (f.id === rule.id) hits.add(first + f.line - 1);
      for (const line of hits) if (wanted[line] && holds(rule, matchable(lines[line]!))) yield { rule, mark, at: [line] };
    }
  }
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

/**
 * `versions`: each version `commits` made of `files`, under any name they gave them, once. Not a file a commit made whole: its added
 * lines are the file. Of a merge, the files that differ from every parent: the others are a parent's own. A name that isn't UTF-8
 * can't be passed to git from here. `starts`: the commits the push starts from.
 */
function changedFiles(commits: readonly string[], pushed: ReadonlySet<string>, files: ReadonlySet<string>, run: DiffRun): { versions: Version[]; starts: string[] } {
  const input = commits.join('\n') + '\n';
  const wanted = new Set(files);
  const changes: Version[] = [];
  let commit = '';
  const raw = gitBytes(['diff-tree', '--stdin', '-r', '--root', '-c', '--raw', '-z', '-M', '--no-abbrev'], { ...run, input }).toString('utf8').split('\0');
  for (let i = 0; i < raw.length; i++) {
    const parents = /^:*/.exec(raw[i]!)![0].length;
    if (!parents) { commit = raw[i]!; continue; }
    const fields = raw[i]!.slice(parents).split(' ');
    const status = fields.at(-1)!;
    const renamed = parents === 1 && status.startsWith('R');
    if (renamed) i++;
    const file = raw[++i]!;
    if (!fields[parents]!.startsWith('100') || status === 'A' || file.includes('\ufffd')) continue;
    changes.push({ commit, file, id: fields[2 * parents + 1]! });
    if (renamed || (parents > 1 && /[AR]/.test(status))) wanted.add(file);
  }
  const versions = new Map<string, Version>();
  for (const v of changes) if (wanted.has(v.file)) versions.set(`${v.id} ${v.file}`, v);
  const parents = gitBytes(['rev-list', '--no-walk', '--parents', '--stdin'], { ...run, input }).toString('latin1').split('\n').flatMap(line => line.split(' ').slice(1));
  return { versions: [...versions.values()], starts: [...new Set(parents)].filter(id => !pushed.has(id)) };
}

/** Which commit added each of `lines` (from 0) of a file, under which name and at which line. A commit the push starts from stands for all before it. */
function addedBy({ commit, file }: Version, lines: readonly number[], starts: readonly string[], run: DiffRun): Map<number, { commit: string; file: string; line: number }> {
  const out = new Map<number, { commit: string; file: string; line: number }>();
  const names = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 1_000) {
    const ranges = lines.slice(i, i + 1_000).map(line => `-L${line + 1},${line + 1}`);
    let at: { commit: string; line: number; final: number } | undefined;
    for (const line of gitBytes(['-c', 'blame.ignoreRevsFile=', 'blame', '--no-textconv', '--porcelain', ...ranges, commit, ...starts.slice(0, 1_000).map(id => `^${id}`), '--', file], run).toString('utf8').split('\n')) {
      const start = /^([0-9a-f]{40,64}) (\d+) (\d+)/.exec(line);
      if (start) at = { commit: start[1]!, line: Number(start[2]), final: Number(start[3]) };
      else if (line.startsWith('filename ')) names.set(at!.commit, line.slice(9).startsWith('"') ? diffHeaderPath(`+++ "b/${line.slice(10)}`) : line.slice(9));
      else if (line.startsWith('\t')) out.set(at!.final - 1, { commit: at!.commit, file: names.get(at!.commit)!, line: at!.line });
    }
  }
  return out;
}

/** The text of each version, but one over MAX_BLOB_BYTES. */
function* blobs(versions: readonly Version[], run: DiffRun): Generator<[Version, string]> {
  const batch: Version[] = [];
  let bytes = 0;
  const sizes = versions.length ? gitBytes(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { ...run, input: versions.map(v => `${v.id}\n`).join('') }).toString('latin1').trim().split('\n') : [];
  for (const [i, entry] of sizes.entries()) {
    const size = Number(entry.split(' ')[1]);
    if (!Number.isInteger(size)) throw new Error(`git could not read a file of the commits being pushed (${entry})`);
    if (size > MAX_BLOB_BYTES) continue;
    if (bytes + size > MAX_BLOB_BYTES) { yield* readBatch(batch.splice(0), run); bytes = 0; }
    batch.push(versions[i]!);
    bytes += size;
  }
  yield* readBatch(batch, run);
}

function* readBatch(versions: readonly Version[], run: DiffRun): Generator<[Version, string]> {
  if (!versions.length) return;
  const all = gitBytes(['cat-file', '--batch=%(objectsize)'], { ...run, input: versions.map(v => `${v.id}\n`).join('') });
  let at = 0;
  for (const version of versions) {
    const start = all.indexOf(10, at) + 1;
    const end = start + Number(all.toString('latin1', at, start - 1));
    if (!start || !(end < all.length)) throw new Error('git cat-file did not give every file of the commits being pushed');
    yield [version, all.toString('utf8', start, end)];
    at = end + 1;
  }
}
