/**
 * split-keys — keys a check can't recognize in the lines one commit adds, because the text that marks them is on a line that
 * commit didn't add: an AWS secret whose name is a commit earlier or later, a private key put under a BEGIN line that was
 * already there. So the whole file is read, at every commit that changes it. Only a value on a line one of the commits added
 * counts; an old key on a line nobody touched is never named.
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
const PEM_BODY = /^[^A-Za-z0-9+/]*(?=\S*[A-Z])(?=\S*[a-z])(?=\S*\d)[A-Za-z0-9+/]{32,}={0,2}(?:\\[rn])*[^A-Za-z0-9]*$/;
/** Lines without key text (the `Proc-Type:` lines of a PEM file, a blank one) that may stand between a BEGIN line and its key. */
const PEM_GAP = 5;
/** What every such value has, for a quick first look; `holds` decides. */
const LIKELY = /[A-Za-z0-9+/=]{32}|Bearer|[^\x00-\x7f]/;
/** Whether a line holds a value for a rule. Not a commit id: what a workflow pins an AWS action to, right above its `aws-secret-access-key:`. */
const holds = (rule: typeof PEM, line: string) => rule === PEM ? PEM_BODY.test(line) : [...line.matchAll(everywhere(rule.regex))].some(m => !COMMIT_ID.test(m[1]!));
const COMMIT_ID = /^[0-9a-f]{40}$/i;
/** A larger file is read only by the lines each commit adds. */
const MAX_BLOB_BYTES = 64 * 1024 * 1024;

type Readings = (text: string) => string[];

/** `added`: the lines of every commit pushed (commitAdditions); `commits`: the ones whose files are read. */
export function splitKeys(commits: readonly string[], added: readonly CommitAddition[], readings: Readings, run: DiffRun): CommitAddition[] {
  const origins = new Map<string, Array<{ from: CommitAddition; line: number }>>();
  const rules = new Set<typeof PEM>();
  for (const from of added) for (const reading of readings(from.text)) reading.split('\n').forEach((text, i) => {
    if (!LIKELY.test(text)) return;
    const held = [PEM, ...NEAR].filter(rule => holds(rule, matchable(text)));
    if (!held.length) return;
    for (const rule of held) rules.add(rule);
    if (!origins.has(text)) origins.set(text, []);
    origins.get(text)!.push({ from, line: from.lines[i]! });
  });
  if (!commits.length || !origins.size) return [];
  const files = new Set([...origins.values()].flatMap(o => o.map(({ from }) => from.file)));

  const out = new Map<string, CommitAddition>();
  const read = new Set<string>();
  const add = (only: string, values: string[], entry: (lines: string[]) => string[]) => {
    const key = [only, ...entry(values)].join('\n');
    if (read.has(key)) return;
    read.add(key);
    const own = new Map<CommitAddition, Array<{ text: string; line: number }>>();
    for (const text of values) for (const { from, line } of origins.get(text) ?? []) own.set(from, [...(own.get(from) ?? []), { text, line }]);
    for (const [from, lines] of own) {
      const text = entry([...new Set(lines.map(l => l.text))]);
      out.set([from.commit, from.file, only, ...text].join('\n'), { ...from, only, text: text.join('\n'), lines: text.map(() => lines[0]!.line) });
    }
  };

  for (const blob of changedBlobs(commits, files, run)) for (const text of readings(blob)) {
    const plain = matchable(text);
    let lines: string[] | undefined;
    for (const rule of rules) {
      // Twice as far as the rule looks, for HTML entities; the scan below measures it exactly.
      const window = 2 * (rule.nearWindow ?? 0);
      let at = 0;
      let line = 0;
      const lineOf = (offset: number) => { for (let n = plain.indexOf('\n', at); n >= 0 && n < offset; n = plain.indexOf('\n', at)) { at = n + 1; line++; } return line; };
      for (const mark of plain.matchAll(everywhere(rule.nearRegex ?? rule.regex))) {
        lines ??= text.split('\n');
        const here = lineOf(mark.index);
        if (rule === PEM) {
          const body = pemBody(lines, here + 1).filter(l => origins.has(l));
          if (body.length) add(rule.id, body, own => [mark[0], ...own]);
          continue;
        }
        const first = here - newlines(plain.slice(Math.max(0, mark.index - window), mark.index));
        const last = here + newlines(plain.slice(mark.index, mark.index + mark[0].length + window));
        const around = lines.slice(first, last + 1);
        if (!around.some(l => origins.has(l))) continue;
        for (const f of scan(around.join('\n'), { processEnv: {}, maxBytes: MAX_BLOB_BYTES }).findings) {
          const value = around[f.line - 1]!;
          if (f.id === rule.id && holds(rule, matchable(value)) && origins.has(value)) add(rule.id, [value], own => [mark[0], ...own, mark[0]]);
        }
      }
    }
  }
  return [...out.values()];
}

const newlines = (text: string) => text.split('\n').length - 1;

/** The text as the scanner reads it (normalizeWithMap), without the map or HTML entities: every line keeps its number. */
const matchable = (text: string) => /[^\x00-\x7f]/.test(text) ? text.replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '').normalize('NFKC') : text;

/** The lines of key text from `start` on, up to the END line, the next BEGIN line or a longer stretch without any. */
function pemBody(lines: readonly string[], start: number): string[] {
  const body: string[] = [];
  for (let i = start, gap = 0; i < lines.length && gap <= PEM_GAP && !PEM_END.test(lines[i]!) && !PEM.regex.test(lines[i]!); i++) {
    if (PEM_BODY.test(lines[i]!)) { body.push(lines[i]!); gap = 0; } else gap++;
  }
  return body;
}

/**
 * Every version `commits` made of `files`, under any name they gave them, each once. Of a merge, the files that differ from every
 * parent: the others are a parent's own.
 */
function* changedBlobs(commits: readonly string[], files: ReadonlySet<string>, run: DiffRun): Generator<string> {
  const made: Array<{ file: string; id: string }> = [];
  const wanted = new Set(files);
  const raw = gitBytes(['diff-tree', '--stdin', '-r', '--root', '-c', '--raw', '-z', '-M', '--no-abbrev'], { ...run, input: commits.join('\n') + '\n' }).toString('utf8').split('\0');
  for (let i = 0; i < raw.length; i++) {
    const parents = /^:*/.exec(raw[i]!)![0].length;
    if (!parents) continue;
    const fields = raw[i]!.slice(parents).split(' ');
    const status = fields.at(-1)!;
    const renamed = parents === 1 && status.startsWith('R');
    if (renamed) i++;
    const file = raw[++i]!;
    if (!/^(?:100|120)/.test(fields[parents]!)) continue;
    made.push({ file, id: fields[2 * parents + 1]! });
    if (renamed || (parents > 1 && status.includes('A'))) wanted.add(file);
  }
  const ids = new Set(made.filter(m => wanted.has(m.file)).map(m => m.id));
  const batch: string[] = [];
  let bytes = 0;
  const sizes = ids.size ? gitBytes(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { ...run, input: [...ids].join('\n') + '\n' }).toString('latin1').trim().split('\n') : [];
  for (const entry of sizes) {
    const [id, size] = [entry.split(' ')[0]!, Number(entry.split(' ')[1])];
    if (!Number.isInteger(size)) throw new Error(`git could not read a file of the commits being pushed (${entry})`);
    if (size > MAX_BLOB_BYTES) continue;
    if (bytes + size > MAX_BLOB_BYTES) { yield* blobs(batch.splice(0), run); bytes = 0; }
    batch.push(id);
    bytes += size;
  }
  yield* blobs(batch, run);
}

function* blobs(ids: readonly string[], run: DiffRun): Generator<string> {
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
