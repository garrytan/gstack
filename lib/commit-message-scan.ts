/**
 * Secret scan of the commit messages a push publishes. A diff scan never reads them, and a pushed message is as public as
 * the code. A credential refuses the push; other private data warns. Findings name the rule, commit and line, never the value.
 */
import * as os from 'node:os';
import { normalizeWithMap, scan, type Finding } from './redact-engine';
import { spawnSync } from './spawn-sync';

export interface MessageFinding { id: string; commit: string; line: number }
export interface MessageScan { secrets: MessageFinding[]; other: MessageFinding[]; fix: string }

/** A rule hit that must never become public: any HIGH rule, and the MEDIUM credential rules (Google keys, JWTs, named secrets). */
export const isCredential = (f: Finding): boolean => f.tier === 'HIGH' || f.category === 'secret';

/** `Co-authored-by: Name <address>` and its kin publish an address on purpose. */
const PERSON_TRAILER = /^[A-Za-z][A-Za-z-]*-by: /;
/** Trailers tools write whose name ends in "session" or whose path does, so env.kv reads the rest as that name's secret. */
const TOOL_TRAILER = /^(?:Claude-Session: https:\/\/claude\.ai\/code\/session_\w+|Copilot-Session: [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|Review-Finding: [\w./@-]+:\d+:[a-z-]+(?: reader=[\w-]+)?)\s*$/;
/**
 * What can follow a value on its line and still be a secret: a long run assigned or quoted with a digit in it, or any digit joined on
 * with `+`. The counts keep a very long line from stalling the push.
 */
const LATER_VALUE = /(?:[=|?"'`]|:(?!\/\/))>?\s*(?=\S{8})[^\s\d]{0,400}\d|["'`\w$]\s*\+\s*["'`\w$]\D{0,400}\d/;

/** `NAME=` right against its value: nobody writes a sentence that way. */
const ASSIGNED = /=["'`]?$/;
const SPACED = /\s=["'`]?$/;
const isAssigned = (before: string): boolean => ASSIGNED.test(before) && !SPACED.test(before);
/** A name right before a `=`, wherever it stands on its line, and whether it starts a word of its own or could be part of a value. */
const NAMED = /(?<![\w.-])(?<=(^|[\s&;,?|#])?["'`]?)([\w.-]+)["'`]?:{0,2}=/g;
/** Enough of a value to judge it by. */
const VALUE_MAX = 400;
/** A name for a password or secret with its value after a colon or a spaced `=`. */
const PASSWORD_NAME = /(?:password|passwd|secret)["'`]?\s*[:=]\s*["'`]?$/i;

/**
 * Whether a finding stops the push. A named value without a digit stops it when it is assigned (`DB_PASSWORD=<letters>`), or when
 * it is all that follows a password's or secret's name on a line that isn't a `password: <word>` subject. Otherwise it only warns:
 * `auth: centralize logic` and a letters-only password look the same. The engine reports one finding for
 * `auth: rotated secret=<value>`, so a value further along with a digit in it stops the push too.
 */
function refuses(f: Finding, raw: string): boolean {
  if (f.id !== 'env.kv') return isCredential(f);
  // In the text the engine matched: a zero-width space or a `&quot;` from a pasted page changes nothing.
  const { normalized: line, map } = normalizeWithMap(raw);
  const start = map.findIndex(offset => offset >= f.col - 1);
  let at = start;
  // One character that stands for `==` or `::=` belongs to the name, although the engine can only point at its start.
  if (map[start + 1] === map[start]) while (map[at] === map[start] && /[:=]/.test(line[at]!)) at++;
  const before = line.slice(0, at);
  const from = line.slice(at);
  const quote = /["'`]$/.exec(before)?.[0];
  const end = quote ? from.indexOf(quote) + 1 : 0;
  const value = from.slice(0, end) + /^\S*/.exec(from.slice(end))![0];
  if (!value || /\d/.test(value) || LATER_VALUE.test(from)) return true;
  if (isAssigned(before)) return true;
  const title = f.line === 1 && !/=\s*["'`]?$/.test(before);
  return !title && PASSWORD_NAME.test(before) && !from.slice(value.length).trim();
}

/**
 * The lines on which a secret's name is assigned a value anywhere, as in `Rotate DB_PASSWORD=<value>`: the engine looks for a name
 * where a line starts, so each one is scanned as a line of its own, up to the next name and past it. Null when that is too much to scan.
 */
function assignedLines(message: string): Set<number> | null {
  const alone: Array<{ line: number; text: string }> = [];
  message.split('\n').forEach((raw, i) => {
    const { normalized: text, map } = normalizeWithMap(raw);
    const names = [...text.matchAll(NAMED)];
    let end: number | undefined;
    for (const n of names.reverse()) {
      const start = n.index + n[0].length;
      const from = map[start]!;
      const value = raw.slice(from, map[Math.min(start + VALUE_MAX, text.length)]);
      for (const v of end === undefined || end >= from + value.length ? [value] : [value, value.slice(0, end - from)]) alone.push({ line: i + 1, text: `${n[2]}=${v}` });
      if (n[1] !== undefined) end = map[n.index]!;
    }
  });
  const result = scan(alone.map(a => a.text).join('\n'), { maxBytes: 16 * 1024 * 1024 });
  if (result.oversize) return null;
  return new Set(result.findings.flatMap(f => {
    const { line, text } = alone[f.line - 1] ?? { line: 0, text: '' };
    return f.id === 'env.kv' && isAssigned(normalizeWithMap(text.slice(0, f.col - 1)).normalized) ? [line] : [];
  }));
}

/** Git without replace refs or grafts: a push sends the real history whatever those say. */
function git(cwd: string, args: string[], input?: string, opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): Buffer | null {
  const r = spawnSync('git', ['--no-replace-objects', ...args], { cwd, input, maxBuffer: 1024 * 1024 * 1024, timeout: opts.timeout ?? 300_000, env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: '0', GIT_GRAFT_FILE: os.devNull, GIT_NO_LAZY_FETCH: '1' } });
  return r.status === 0 ? (r.stdout as unknown as Buffer) : null;
}
const lines = (out: Buffer | null) => (out?.toString('utf8') ?? '').split('\n').filter(Boolean);

/** Where `git push <remote>` sends: its push URLs, which can name another repository than the one it fetches. */
export const pushUrls = (cwd: string, remote: string): string[] => lines(git(cwd, ['remote', 'get-url', '--push', '--all', '--', remote]));

/**
 * The remote a push of `branch` goes to, as git picks it: branch.<branch>.pushRemote, then remote.pushDefault, then origin, so a
 * fork contributor publishes to the fork. Only a configured remote name without a leading `-` passes: git would read a name starting
 * with `-` as an option, and `.` or a bare URL would skip the remote's own settings.
 */
export function pushRemote(cwd: string, branch: string): { name: string } | { error: string } {
  let name = 'origin';
  for (const key of [...(branch ? [`branch.${branch}.pushRemote`] : []), 'remote.pushDefault']) {
    const read = spawnSync('git', ['config', '--get', key], { cwd, encoding: 'utf8', timeout: 30_000 });
    if (read.status === 0) { name = read.stdout.trim(); break; }
    if (read.status !== 1) return { error: `git config --get ${key} failed` };
  }
  if (name !== 'origin' && (name.startsWith('-') || !pushUrls(cwd, name).length)) return { error: "the branch's push remote is not a configured remote name" };
  return { name };
}

export type DestinationRefs = (cwd: string, url: string) => Array<{ sha: string; ref: string }> | null;
/** The branches and tags `url` reports; null when it can't be read, or a `url.*.insteadOf` rule would swap it for another repository when asked. */
export const destinationRefs: DestinationRefs = (cwd, url) => askRefs(cwd, url);
/** The same, for a check that must not stop to ask a question: SSH gets no answer to a passphrase or an unknown host, so the read fails. */
export const destinationRefsUnprompted: DestinationRefs = (cwd, url) => askRefs(cwd, url, { timeout: 60_000, env: { SSH_ASKPASS: 'false', SSH_ASKPASS_REQUIRE: 'force' } });
const askRefs = (cwd: string, url: string, opts?: Parameters<typeof git>[3]): ReturnType<DestinationRefs> => {
  const out = lines(git(cwd, ['ls-remote', '--get-url', '--', url]))[0] === url ? git(cwd, ['ls-remote', '--heads', '--tags', '--', url], undefined, opts) : null;
  return out && lines(out).map(l => { const [sha, ref] = l.split('\t'); return { sha: sha!, ref: ref ?? '' }; });
};

/** Which of `shas` are commits this clone holds. */
export const heldCommits = (cwd: string, shas: readonly string[]): string[] =>
  shas.length ? lines(git(cwd, ['cat-file', '--batch-check'], shas.join('\n') + '\n')).filter(l => l.split(' ')[1] === 'commit').map(l => l.split(' ')[0]!) : [];

/**
 * The commits the push adds to `url`, newest first. Only what the destination itself reports counts as already there:
 * tracking refs can be stale, or describe the repository `origin` used to be. A destination that can't be read excludes nothing,
 * nor does one that a `url.*.insteadOf` rule would swap for another repository when asked.
 */
function newCommits(cwd: string, localSha: string, url: string | null, remoteSha: string | null, ask: DestinationRefs): string[] | null {
  const tips = new Set((url && ask(cwd, url) || []).map(r => r.sha));
  if (remoteSha && !/^0+$/.test(remoteSha)) tips.add(remoteSha);
  const here = heldCommits(cwd, [...tips]).map(sha => `^${sha}`);
  const out = git(cwd, ['rev-list', '--stdin'], [localSha, ...here].join('\n') + '\n');
  return out && lines(out);
}

/** Every raw commit object, so text after a NUL byte is read too; null when git did not return each one whole. */
function rawCommits(cwd: string, commits: string[]): Array<{ commit: string; root: boolean; message: string }> | null {
  const out = git(cwd, ['cat-file', '--batch'], commits.join('\n') + '\n');
  if (!out) return null;
  const read = [];
  for (let at = 0; at < out.length;) {
    const end = out.indexOf(10, at);
    const [commit, type, size] = out.toString('latin1', at, end).split(' ');
    if (end < 0 || type !== 'commit' || end + 1 + Number(size) > out.length) return null;
    const raw = out.toString('utf8', end + 1, end + 1 + Number(size));
    const body = raw.indexOf('\n\n');
    read.push({ commit: commit!, root: !/^parent /m.test(body < 0 ? raw : raw.slice(0, body)), message: body < 0 ? '' : raw.slice(body + 2) });
    at = end + 2 + Number(size);
  }
  return read.length === commits.length ? read : null;
}

/**
 * Scans the messages of the commits a push of `localSha` adds to any of `urls`. `remoteSha` is a tip the destination is known
 * to hold; `ask` lets a caller that already asked `urls` pass the answer on. An unreadable or oversized message is an error, never a pass.
 */
export function scanPushedMessages(cwd: string, push: { localSha: string; urls: string[]; remoteSha?: string | null; ask?: DestinationRefs }): MessageScan | { error: string } {
  const commits = new Set<string>();
  for (const url of push.urls.length ? push.urls : [null]) {
    const added = newCommits(cwd, push.localSha, url, push.remoteSha ?? null, push.ask ?? destinationRefs);
    if (!added) return { error: 'git could not list the commits being pushed' };
    for (const c of added) commits.add(c);
  }
  const found: MessageScan = { secrets: [], other: [], fix: '' };
  if (!commits.size) return found;
  const read = rawCommits(cwd, [...commits]);
  if (!read) return { error: 'git could not read every commit being pushed' };
  let oldestIsRoot = false;
  for (const { commit, root, message } of read) {
    const result = scan(message);
    const assigned = result.oversize ? null : assignedLines(message);
    if (!assigned) return { error: `the message of commit ${commit.slice(0, 12)} is too large to scan` };
    const text = message.split('\n');
    for (const f of result.findings) {
      const line = text[f.line - 1] ?? '';
      if (f.tier === 'LOW' || (f.id === 'pii.email' && PERSON_TRAILER.test(line)) || (f.id === 'env.kv' && (assigned.has(f.line) || TOOL_TRAILER.test(line)))) continue;
      (refuses(f, line) ? found.secrets : found.other).push({ id: f.id, commit, line: f.line });
    }
    for (const line of assigned) if (!TOOL_TRAILER.test(text[line - 1] ?? '')) found.secrets.push({ id: 'env.kv', commit, line });
    if (found.secrets.at(-1)?.commit === commit) oldestIsRoot = root;
  }
  if (found.secrets.length) found.fix = howToFix(cwd, push.localSha, found.secrets, oldestIsRoot);
  return found;
}

/** What to do about refused messages; a commit a tracking ref holds may be public already, so a fetch comes before any rewrite. */
function howToFix(cwd: string, localSha: string, secrets: MessageFinding[], root: boolean): string {
  const oldest = secrets.at(-1)!.commit;
  const reword = oldest === localSha ? 'reword it with git commit --amend'
    : `reword it with git rebase -i --rebase-merges ${root ? '--root' : `${oldest.slice(0, 12)}^`}, marking each named commit "reword"`;
  const local = new Set(lines(git(cwd, ['rev-list', localSha, '--not', '--remotes'])));
  return secrets.every(f => local.has(f.commit)) ? reword : `run git fetch and try again, since the remote may already have it; if it is still named, ${reword}`;
}

/** `<commit> line <n> (<rule>)` for the first five findings. */
export function describeMessages(list: MessageFinding[]): string {
  const shown = list.slice(0, 5).map(f => `${f.commit.slice(0, 12)} line ${f.line} (${f.id})`).join(', ');
  return list.length > 5 ? `${shown} and ${list.length - 5} more` : shown;
}
