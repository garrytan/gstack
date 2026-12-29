/**
 * The list of serious findings, second looks and holds a pull request carries. Each entry is one comment on the pull
 * request that starts with a marker, so every machine reads the same list and two machines can't overwrite each other.
 * A finding gets its ID when it's reported; everything later names that ID. Asked by lib/land-check.ts, written by
 * bin/gstack-land-check.
 */
import { securityAnswer } from './outside-review-result';
import { createHash } from 'node:crypto';
import type { Gh } from './ship-queue';

export interface Finding { id: string; undo: boolean; file?: string; line?: number; text?: string; /** Stands for the findings a reply counts and doesn't list. */ uncounted?: true }
export interface Look {
  k: 'look'; by: string; attack?: true; commit: string; /** Only the change since this commit was read. */ since?: string; /** Where the change left its base when it was read. */ base?: string;
  finished: boolean; /** How many serious findings the reply says it has. */ counted?: number;
  findings: Finding[]; closed: Array<{ id: string; why?: string }>; kept: string[];
}
export interface Close {
  k: 'close'; id: string; by: string; how: 'fixed' | 'answered'; commit: string; reason?: string;
  test?: { file: string; name: string; failed: string }; confirmed?: string; accepted?: { by: string; words?: string };
  /** A reader said so in a finished reply. */ reader?: true;
}
export type Entry = (Look | Close | { k: 'found'; by: string; commit: string; findings: Finding[] }
  | { k: 'hold'; id: string; by: string; reason?: string } | { k: 'lift'; id: string; by: string; reason?: string });

export class CannotCheck extends Error {}

const OPEN = '<!-- gstack-land-check:1 ';
const ANY_VERSION = '<!-- gstack-land-check:';
export const TRUST_FILE = '.gstack/land-check.json';
const SHA = /^[0-9a-f]{40,64}$/;

export const shortHash = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 10);

const NOBODY = /^(?:<.*>|(?:the |an? )?(?:outside voice|red team|attack(?:er| reader)?|(?:second |other )?(?:look|reader|model|person|review(?:er)?)|focused review|reviewed(?: by)?|author|agent|ai|llm|bot|someone|somebody|me|myself|self|unknown|nobody|none|tbd|yes|done|owner)|n\/?a|\W*)$/i;
/** Whether a name says who it was: "red team" and "<who>" don't. */
export const namesSomeone = (who: string | undefined): who is string => !!who && !NOBODY.test(who.trim());

/** `src/a.ts:41` or `src/a.ts:41-50`; "-" or nothing is a finding about no file. */
export function parsePlace(text: string): Pick<Finding, 'file' | 'line'> {
  const place = text.trim().replace(/^`+|`+$/g, '').replace(/^\.\//, '');
  if (!place || /^(?:-|none|n\/a)$/i.test(place)) return {};
  const m = /^(.+?):(\d+)(?:[-:]\d+)*$/.exec(place);
  return m ? { file: m[1]!, line: Number(m[2]) } : { file: place };
}

/**
 * Read a reader's saved reply (ANSWER_FORMAT, which every brief carries). A reply is finished only when its END line
 * is there and counts the serious findings it lists, so one that was cut off, or describes findings only in
 * sentences, isn't a second look.
 */
export function parseReply(reply: string, by: string, commit: string, o: { attack?: boolean; since?: string } = {}): Look {
  const look: Look = { k: 'look', by, ...(o.attack ? { attack: true as const } : {}), commit, ...(o.since ? { since: o.since } : {}), finished: false, findings: [], closed: [], kept: [] };
  let odd = 0, ends = 0;
  for (const raw of reply.split(/\r?\n/)) {
    const line = raw.replace(/^[\s>*•-]+/, '').replace(/^[`*_]+|[`*_]+$/g, '').trim();
    const [head = '', ...rest] = line.split('|').map(s => s.trim());
    const word = head.replace(/[*_`:]+/g, '').toUpperCase();
    if (word === 'SERIOUS' && rest.length >= 3) {
      const undo = /^undoable$/i.test(rest[0]!);
      const text = rest.slice(2).join(' | ');
      look.findings.push({ id: `F-${shortHash(by, commit, reply, String(look.findings.length))}`, undo, ...parsePlace(rest[1]!), text });
    } else if ((word === 'CLOSED' || word === 'STILL OPEN') && /^F-[0-9a-f]{10}$/.test(rest[0]?.replace(/`/g, '') ?? '')) {
      const id = rest[0]!.replace(/`/g, '');
      if (word === 'CLOSED') look.closed.push({ id, ...(rest[1] ? { why: rest.slice(1).join(' | ') } : {}) }); else look.kept.push(id);
    } else if (word === 'END') {
      ends++;
      const n = /^serious:?\s*(\d+)$/i.exec(rest[0] ?? '');
      if (n) look.counted = Number(n[1]);
    } else if (/^(?:SERIOUS|CLOSED|STILL OPEN)\b/.test(head)) odd++;
  }
  look.closed = look.closed.filter(c => !look.kept.includes(c.id));
  const listed = look.findings.length;
  look.finished = ends === 1 && odd === 0 && look.counted === listed && (!o.attack || securityAnswer(reply) === 'answered');
  if ((look.counted ?? 0) > listed) look.findings.push({ id: `F-${shortHash(by, commit, reply, 'uncounted')}`, undo: false, uncounted: true, text: `the reply counts ${look.counted} serious finding(s) and lists ${listed}` });
  return look;
}

export const ANSWER_FORMAT = `Answer with one line for each serious finding, in exactly this form, and nothing else on the line:

SERIOUS | permanent | path/to/file.ts:41 | what goes wrong, for whom, and how
SERIOUS | undoable | path/to/file.ts:41 | what goes wrong, for whom, and how

"permanent" is harm that can't be undone: data lost or corrupted; a secret or private data reaching someone without access; money, messages, a release or published numbers that can't be taken back; people or hardware hurt; outside code we would trust. "undoable" is a real defect that breaks production or a test, and reverting the change puts it right. Write "-" when a finding is about no file. Two problems on one line of code are two findings.

For each finding listed below as open, one line that says whether this commit settles it, and why:

CLOSED | F-0123456789 | why
STILL OPEN | F-0123456789 | why

Anything smaller goes in ordinary sentences. A remark about how the code, a comment or the description is worded is never serious, unless the words give away a secret or something private.

The very last line counts your SERIOUS lines. Without it the answer doesn't count:

END | serious: <number>`;

/** What the reader who looks for attacks is asked on top: a model that may not look for them often answers the rest and counts 0. */
export const SECURITY_LINE = `Before that last line, say in one line whether you looked for attacks: \`SECURITY_QUESTION: answered\`, or \`SECURITY_QUESTION: not answered\` if you left that out, even in part. Without \`answered\` another model family is asked just that.`;

/** The comment that carries an entry: the marker with the data, then the same thing in words. */
export function renderEntry(e: Entry, words: string): string {
  const data = JSON.stringify(e).replace(/[<>]/g, c => (c === '<' ? '\\u003c' : '\\u003e')).replace(/--/g, '-\\u002d');
  return `${OPEN}${data} -->\n${words}\n`;
}

const isFinding = (f: any): boolean => !!f && /^F-[0-9a-f]{10}$/.test(f.id) && typeof f.undo === 'boolean' && (f.file === undefined || typeof f.file === 'string') && (f.line === undefined || Number.isInteger(f.line));
function valid(e: any): e is Entry {
  if (!e || typeof e.by !== 'string' || !e.by) return false;
  if (e.k === 'look') return SHA.test(e.commit) && (e.since === undefined || SHA.test(e.since)) && (e.base === undefined || SHA.test(e.base)) && typeof e.finished === 'boolean' && Array.isArray(e.findings) && e.findings.every(isFinding) && Array.isArray(e.closed) && e.closed.every((c: any) => typeof c?.id === 'string') && Array.isArray(e.kept);
  if (e.k === 'found') return SHA.test(e.commit) && Array.isArray(e.findings) && e.findings.every(isFinding);
  if (e.k === 'close') return !e.reader && typeof e.id === 'string' && SHA.test(e.commit) && (e.how === 'fixed' || e.how === 'answered');
  return (e.k === 'hold' || e.k === 'lift') && typeof e.id === 'string';
}

/**
 * The accounts a repository trusts besides those that can push: `{"trusted_accounts": ["some-app[bot]"]}` in
 * .gstack/land-check.json on the base branch, so a pull request can't add one for itself.
 */
export function trustedAccounts(gh: Gh, base: string): string[] {
  const r = gh(['api', `repos/{owner}/{repo}/contents/${TRUST_FILE}?ref=${encodeURIComponent(base)}`]);
  if (!r.ok && /\b404\b|not found/i.test(`${r.err} ${r.out}`)) return [];
  let names: unknown;
  try { names = r.ok ? JSON.parse(Buffer.from(String(JSON.parse(r.out).content), 'base64').toString('utf8')).trusted_accounts : undefined; } catch {}
  if (!Array.isArray(names) || names.some(n => typeof n !== 'string' || !n.trim())) throw new CannotCheck(`cannot read trusted_accounts in ${TRUST_FILE} on ${base}${r.ok ? '; it is a list of account names' : ` (${(r.err || r.out).trim().slice(0, 160)})`}`);
  return names.map(n => n.trim().toLowerCase());
}

/** Whether what this account says about a pull request counts: it can push here, or the repository trusts it. gh writes an app as `app/<name>`. */
export function mayDecide(gh: Gh, who: string, base: string): boolean {
  const login = who.replace(/^app\/(.+)$/, '$1[bot]');
  const r = gh(['api', `repos/{owner}/{repo}/collaborators/${encodeURIComponent(login)}/permission`]);
  let level = '';
  try { level = r.ok ? String(JSON.parse(r.out).permission ?? '') : ''; } catch {}
  if (!level && !/\b404\b|not a user/i.test(`${r.err ?? ''} ${r.out}`)) throw new CannotCheck(`cannot read whether ${login} can push here (${(r.err || r.out).trim().slice(0, 160)})`);
  return level === 'admin' || level === 'write' || level === 'maintain' || trustedAccounts(gh, base).includes(login.toLowerCase());
}

const NAMES: Record<string, string> = { look: 'second look', found: 'finding', close: 'closing', hold: 'hold', lift: 'lifting of a hold' };

const GONE = 'a deleted account';

/** GitHub's REST list shows a new comment some seconds late, and a finding posted right before a merge would be missed; this one has it at once. */
const COMMENTS = 'query($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){comments(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{fullDatabaseId body author{__typename login}}}}}}';

/**
 * Every entry on the pull request, oldest first. Only comments from accounts that can push, or that the repository
 * trusts, count: on a public repository anyone can comment, and a stranger's marker must not close a finding.
 * `skipped` gets one line for each account whose entries don't count. A marker this version can't read throws,
 * because "I couldn't check" is a no.
 */
export function readEntries(gh: Gh, pr: string, base: string, skipped: string[] = []): Entry[] {
  const marked: Array<{ id: number; body: string; login: string }> = [];
  for (let after = '', read = 0; ;) {
    const r = gh(['api', 'graphql', '-f', `query=${COMMENTS}`, '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `pr=${pr}`, ...(after ? ['-f', `after=${after}`] : [])]);
    let page: any;
    try { page = r.ok ? JSON.parse(r.out).data.repository.pullRequest.comments : null; } catch { page = null; }
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new CannotCheck(`cannot read the comments of #${pr} (${(r.err || r.out).trim().slice(0, 160) || 'no answer'})`);
    for (const c of page.nodes) {
      if (typeof c?.body !== 'string' || !/^\d+$/.test(String(c.fullDatabaseId))) throw new CannotCheck(`GitHub left out a comment on #${pr}; ask again`);
      if (c.body.startsWith(ANY_VERSION)) marked.push({ id: Number(c.fullDatabaseId), body: c.body, login: c.author?.login ? `${c.author.login}${c.author.__typename === 'Bot' ? '[bot]' : ''}` : GONE });
    }
    read += page.nodes.length;
    if (page.pageInfo.hasNextPage) {
      const next = page.pageInfo.endCursor;
      if (typeof next !== 'string' || !next || next === after) throw new CannotCheck(`GitHub doesn't say where the comments of #${pr} go on; ask again`);
      after = next;
      continue;
    }
    if (read !== page.totalCount) throw new CannotCheck(`read ${read} of the ${page.totalCount} comments on #${pr}; they changed while they were read`);
    break;
  }
  const trusted = new Map<string, boolean>();
  const canPush = (login: string): boolean => {
    if (!trusted.has(login)) trusted.set(login, login !== GONE && mayDecide(gh, login, base));
    return trusted.get(login)!;
  };
  const parse = (body: string): unknown => { try { return body.startsWith(OPEN) ? JSON.parse(body.slice(OPEN.length, body.indexOf(' -->'))) : null; } catch { return null; } };
  const strangers = new Map<string, Set<string>>();
  for (const c of marked) if (!canPush(c.login)) {
    const e: any = parse(c.body);
    const kinds = strangers.get(c.login) ?? new Set();
    strangers.set(c.login, kinds.add((e?.k === 'look' && e.findings?.length ? NAMES.found : Object.hasOwn(NAMES, String(e?.k)) ? NAMES[e.k] : undefined) ?? 'entry'));
  }
  for (const [login, kinds] of strangers) skipped.push(`${login} wrote on this list (${[...kinds].join(', ')}), and it doesn't count: ${login} can't push here. If it's right, add it yourself with gstack-land-check, or name ${login} under trusted_accounts in ${TRUST_FILE} on ${base}`);
  return marked.filter(c => canPush(c.login)).sort((a, b) => a.id - b.id).map(c => {
    const e = parse(c.body);
    if (!valid(e)) throw new CannotCheck(`cannot read comment ${c.id} on #${pr}: it was changed by hand, or a newer gstack wrote it (/gstack-upgrade)`);
    return e;
  });
}

export interface Listed { finding: Finding; commit: string; by: string; /** Every closing since a reader last said it's still open. */ closings: Close[] }

/**
 * Every finding on the list with what was said about it since. A later look that doesn't mention one changes nothing.
 * The stand-in for unlisted findings goes once the same reader answers in full on that commit.
 */
export function listFindings(entries: readonly Entry[]): Listed[] {
  const all = new Map<string, Listed>();
  for (const e of entries) {
    if (e.k === 'look' && e.finished) for (const [id, l] of all) if (l.finding.uncounted && l.by === e.by && l.commit === e.commit) all.delete(id);
    if (e.k === 'look' || e.k === 'found') for (const f of e.findings) if (!all.has(f.id)) all.set(f.id, { finding: f, commit: e.commit, by: e.by, closings: [] });
    if (e.k === 'close') all.get(e.id)?.closings.push(e);
    if (e.k === 'look') {
      for (const id of e.kept) { const l = all.get(id); if (l) l.closings = []; }
      if (e.finished) for (const c of e.closed) all.get(c.id)?.closings.push({ k: 'close', id: c.id, by: e.by, how: 'fixed', commit: e.commit, reason: c.why, reader: true });
    }
  }
  return [...all.values()];
}
