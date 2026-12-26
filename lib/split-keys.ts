/**
 * split-keys — keys a check can't recognize in the lines one commit adds, because the text that marks them is on a line that
 * commit didn't add: an AWS secret whose name is a commit earlier or later, a private key put under a BEGIN line that was
 * already there. So the whole file is read, at every commit that changes it. Only a value on a line one of the commits added
 * counts; an old key on a line nobody touched is never named, nor a copy of one that stood marked in the file before the push.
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
/** Lines without key text (the `Proc-Type:` lines of a PEM file, a blank one) that may stand between a BEGIN line and its key. */
const PEM_GAP = 5;
/** What every such value has, for a quick first look; `holds` decides. */
const LIKELY = /[A-Za-z0-9+/=]{32}|Bearer|[^\x00-\x7f]/;
/** Whether a line holds a value for a rule. Not a commit id: what a workflow pins an AWS action to, right above its `aws-secret-access-key:`. */
const holds = (rule: typeof PEM, line: string) => rule === PEM ? PEM_BODY.test(line) : [...line.matchAll(everywhere(rule.regex))].some(m => !COMMIT_ID.test(m[1]!));
const COMMIT_ID = /^[0-9a-f]{40}$/i;
/** How many characters of a file one the scanner reads can take (`&quot;`). */
const ENTITY = 8;
/** The control characters scannableReadings makes a space in a file with a NUL. */
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]+/g;
const lineKey = (line: string) => line.replace(CONTROL, ' ');
/** A larger file is read only by the lines each commit adds. */
const MAX_BLOB_BYTES = 64 * 1024 * 1024;

type Readings = (text: string) => string[];

/** `added`: the lines of every commit pushed (commitAdditions); `commits`: the ones whose files are read. */
export function splitKeys(commits: readonly string[], added: readonly CommitAddition[], readings: Readings, run: DiffRun): CommitAddition[] {
  const origins = new Map<string, Array<{ from: CommitAddition; line: number; text: string }>>();
  const rules = new Set<typeof PEM>();
  for (const from of added) for (const reading of readings(from.text)) reading.split('\n').forEach((text, i) => {
    if (!LIKELY.test(text)) return;
    const held = [PEM, ...NEAR].filter(rule => holds(rule, matchable(text)));
    if (!held.length) return;
    for (const rule of held) rules.add(rule);
    const key = lineKey(text);
    if (!origins.has(key)) origins.set(key, []);
    if (origins.get(key)!.at(-1)?.from !== from) origins.get(key)!.push({ from, line: from.lines[i]!, text });
  });
  if (!commits.length || !origins.size) return [];
  const files = new Set([...origins.values()].flatMap(o => o.map(({ from }) => from.file)));
  const { before, made } = changedBlobs(commits, files, run);

  const old = new Set<string>();
  for (const blob of blobs(before, run)) for (const text of readings(blob)) for (const { rule, values } of marked(text, rules, origins)) for (const value of values) old.add(`${rule.id}\n${value}`);

  const out = new Map<string, CommitAddition>();
  for (const blob of blobs(made, run)) for (const text of readings(blob)) for (const { rule, mark, values } of marked(text, rules, origins)) {
    const own = new Map<CommitAddition, Array<{ text: string; line: number }>>();
    for (const value of values) if (!old.has(`${rule.id}\n${value}`)) for (const { from, ...at } of origins.get(value)!) {
      if (!own.has(from)) own.set(from, []);
      own.get(from)!.push(at);
    }
    for (const [from, lines] of own) {
      const text = [mark, ...new Set(lines.map(l => l.text)), ...(rule === PEM ? [] : [mark])];
      out.set([from.commit, from.file, rule.id, ...text].join('\n'), { ...from, only: rule.id, text: text.join('\n'), lines: text.map(() => lines[0]!.line) });
    }
  }
  return [...out.values()];
}

/** The values of `origins` that stand beside their marking text in a file, as keys of `origins`. Text around several marks is scanned once. */
function* marked(text: string, rules: ReadonlySet<typeof PEM>, origins: ReadonlyMap<string, unknown>): Generator<{ rule: typeof PEM; mark: string; values: Set<string> }> {
  const plain = matchable(text);
  const lines = text.split('\n');
  const wanted = lines.map(line => origins.has(lineKey(line)));
  if (!wanted.includes(true)) return;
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
        const values = new Set(pemBody(lines, here + 1).filter(line => origins.has(line)));
        if (values.size) yield { rule, mark, values };
        continue;
      }
      const first = here - newlines(plain.slice(Math.max(0, index - window), index));
      const last = here + newlines(plain.slice(index, index + mark.length + window));
      const span = spans.at(-1);
      if (span && first <= span.last) span.last = Math.max(span.last, last);
      else spans.push({ mark, first, last });
    }
    const named = new Set<string>();
    for (const { mark, first, last } of spans) {
      if (!wanted.slice(first, last + 1).includes(true)) continue;
      const around = lines.slice(first, last + 1);
      for (const f of scan(around.join('\n'), { processEnv: {}, maxBytes: MAX_BLOB_BYTES }).findings) {
        const value = lineKey(around[f.line - 1]!);
        if (f.id !== rule.id || named.has(value) || !origins.has(value) || !holds(rule, matchable(around[f.line - 1]!))) continue;
        named.add(value);
        yield { rule, mark, values: new Set([value]) };
      }
    }
  }
}

const newlines = (text: string) => text.split('\n').length - 1;

/** The text as the scanner reads it (normalizeWithMap), without the map or HTML entities: every line keeps its number. */
const matchable = (text: string) => /[^\x00-\x7f]/.test(text) ? text.replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '').normalize('NFKC') : text;

/** The lines of key text from `start` on, up to the END line, the next BEGIN line or a longer stretch without any. */
function pemBody(lines: readonly string[], start: number): string[] {
  const body: string[] = [];
  for (let i = start, gap = 0; i < lines.length && gap <= PEM_GAP; i++) {
    const line = matchable(lines[i]!);
    if (PEM_END.test(line) || PEM.regex.test(line)) break;
    if (PEM_BODY.test(line)) { body.push(lineKey(lines[i]!)); gap = 0; } else gap++;
  }
  return body;
}

/**
 * `made`: every version `commits` made of `files`, under any name they gave them, each once. Of a merge, the files that differ
 * from every parent: the others are a parent's own. `before`: those files in the commits the push starts from.
 */
function changedBlobs(commits: readonly string[], files: ReadonlySet<string>, run: DiffRun): { made: string[]; before: string[] } {
  const changes: Array<{ file: string; id: string }> = [];
  const wanted = new Set(files);
  const input = commits.join('\n') + '\n';
  const raw = gitBytes(['diff-tree', '--stdin', '-r', '--root', '-c', '--raw', '-z', '-M', '--no-abbrev'], { ...run, input }).toString('utf8').split('\0');
  for (let i = 0; i < raw.length; i++) {
    const parents = /^:*/.exec(raw[i]!)![0].length;
    if (!parents) continue;
    const fields = raw[i]!.slice(parents).split(' ');
    const status = fields.at(-1)!;
    const from = parents === 1 && status.startsWith('R') ? raw[++i] : undefined;
    const file = raw[++i]!;
    if (!/^(?:100|120)/.test(fields[parents]!)) continue;
    changes.push({ file, id: fields[2 * parents + 1]! });
    if (from !== undefined) wanted.add(from);
    if (from !== undefined || (parents > 1 && /[AR]/.test(status))) wanted.add(file);
  }
  const made = new Set(changes.filter(c => wanted.has(c.file)).map(c => c.id));

  const pushed = new Set(commits);
  const parents = gitBytes(['rev-list', '--no-walk', '--parents', '--stdin'], { ...run, input }).toString('latin1').split('\n').flatMap(line => line.split(' ').slice(1));
  const starts = [...new Set(parents)].filter(id => !pushed.has(id));
  const names = [...wanted].filter(file => !file.includes('\n'));
  const asked = starts.flatMap(start => names.map(file => `${start}:${file}\n`)).join('');
  const found = asked ? gitBytes(['cat-file', '--batch-check=%(objecttype) %(objectname)'], { ...run, input: asked }).toString('utf8').matchAll(/^blob ([0-9a-f]+)$/gm) : [];
  return { made: [...made], before: [...new Set([...found].map(m => m[1]!))] };
}

/** The text of each blob, but one over MAX_BLOB_BYTES. */
function* blobs(ids: readonly string[], run: DiffRun): Generator<string> {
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

function* readBatch(ids: readonly string[], run: DiffRun): Generator<string> {
  if (!ids.length) return;
  const all = gitBytes(['cat-file', '--batch=%(objectsize)'], { ...run, input: ids.join('\n') + '\n' });
  for (let at = 0; at < all.length; ) {
    const start = all.indexOf(10, at) + 1;
    const end = start + Number(all.toString('latin1', at, start - 1));
    if (!start || !(end < all.length)) throw new Error('git cat-file did not give every file of the commits being pushed');
    yield all.toString('utf8', start, end);
    at = end + 1;
  }
}
