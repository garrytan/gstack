/**
 * unlogged-findings: the serious findings a review's own files hold and the branch's review log does not.
 *
 * The author writes the review log, so a finding can be left out of it or logged as a small note. This reads each review's folder again: what
 * `collect` took from the replies, and any saved reply it never took. Each such finding stays open until it is logged as serious, which hands it
 * to the log's own rules, or its owner rules on it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isReadableShipRow, resolveRowFindingsIfDerived } from './branch-review-starts';
import { isAuthoritativeForChannel } from './lab-provenance';
import { canonicalRemote } from './remote-identity';
import { checkReviewedTree, promptHash } from './review-brief-check';
import { reviewFindingsDirForToken, USED_STARTS } from './review-evidence';
import { findingBlocks, findingId } from './review-finding-state';
import { ledgerBlockers, type LedgerEvent, lineLocus, parseReply, rank, readLedger, saysNoFindings, stated, unchangedOutput, unreadReplies } from './review-ledger';
import { parseVerdict } from './review-verdict';
import { spawnSync } from './spawn-sync';

type Row = Record<string, any>;
export interface ReviewFolder { out?: string; ledger?: string; head: string; tree: string; /** The code it read when files were uncommitted. */ wtree?: string; started_at?: string; /** Nobody can tell whether it is this project's. */ unknown?: boolean; /** Why its files could not be read. */ unread?: string; superseded_attempts?: ReadonlyArray<{ out?: string; ledger?: string; started_at?: string }> }
export interface UnloggedFinding { id: string; reported: string; /** The fingerprint a serious log row needs to hand the finding to the log. */ log_as: string }
interface LoggedFinding { f: Row; head: string; trees: string[]; at: number }
interface Reported { id: string; locus: string | null; reported: string; /** Nobody can tell whether its reader read this project. */ unknown?: boolean }

const asObject = (raw: string): Row => { try { const f = JSON.parse(raw); return f && typeof f === 'object' && !Array.isArray(f) ? f : {}; } catch { return {}; } };
/** `CRITICAL findings: none open`, which reports nothing. */
const NONE_FOUND = /(?:CRITICAL|P0)\W+(?:(?:findings?|issues?|problems?)\W+)?(?:none|0)(?:\s+(?:open|left|found|remain(?:ing)?))?\W*$/i;
/** The reviews whose open findings the landing checks read from the log. */
export const LOGGED_REVIEWS = ['review', 'codex-review', 'adversarial-review', 'edge-case-audit'];
const bare = (at: string) => at.replace(/^\.\//, '');
/** A read that gives `none` when the path isn't there, and fails when it is there and can't be read. */
const ifThere = <T>(read: () => T, none: T): T => { try { return read(); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes(String((e as NodeJS.ErrnoException).code))) return none; throw e; } };
const isFile = (file: string) => ifThere(() => fs.statSync(file).isFile(), false);

/** Every finding the branch's review logs name, with the code its row was written for. The last log is its own, whose name another branch can share (`fix/a` and `fix-a`); the others it took over from an earlier branch. */
function loggedFindings(logs: readonly string[], cwd: string, stateRoot: string, env: Record<string, string | undefined>, branchId: string): LoggedFinding[] {
  return [...new Set(logs)].flatMap(file => {
    let log = '';
    try { log = fs.readFileSync(file, 'utf8'); } catch { return []; }
    return log.split('\n').flatMap(line => {
      const raw = asObject(line);
      const branch = raw.review_binding?.branch_id ?? raw.logged_branch_id;
      if (!LOGGED_REVIEWS.includes(raw.skill) || (raw.via === 'ship' && !isReadableShipRow(raw)) || !isAuthoritativeForChannel(raw, env) || (file === logs.at(-1) && typeof branch === 'string' && branch.toLowerCase() !== branchId)) return [];
      const { row } = resolveRowFindingsIfDerived(raw, { stateRoot, cwd });
      const trees = [row.tree, row.review_binding?.start_wtree ?? row.review_binding?.range_start_wtree].map(t => String(t ?? '').toLowerCase());
      return (Array.isArray(row.findings) ? row.findings : []).filter(f => f && typeof f === 'object').map(f => ({ f, head: String(row.commit_full ?? '').toLowerCase(), trees, at: Math.max(...[row.timestamp, row.review_binding?.started_at].map(t => Date.parse(t) || 0)) }));
    });
  });
}

interface SavedReply { reader: string; text: string; /** Its reader answered again since. */ answered: boolean; top: string; /** Its file is gone or changed, and `text` says so. */ gone?: true }

/** Replies a fetch violation quarantined, the refused ones `collect` kept a copy of included. A rerun that says the same still counts. */
function quarantinedReplies(events: readonly LedgerEvent[]): Set<string> {
  const shas = (es: readonly LedgerEvent[]) => es.flatMap(e => (e.event === 'output' ? [String(e.sha256)] : []));
  const gone = new Set(events.flatMap((q, i) => {
    if (q.event !== 'quarantined') return [];
    const before = events.slice(0, i).filter(e => e.reader === q.reader);
    return before.slice(before.findLastIndex(e => e.event === 'rendered') + 1);
  }));
  const kept = new Set(shas(events.filter(e => !gone.has(e))));
  return new Set(shas([...gone]).filter(sha => !kept.has(sha)));
}

/** The replies saved in a review's folder that `collect` never took findings from, leaving out one that says it read other code. A file nothing names as a reply has to say what it read, and an added reader's reply that is gone or changed since it was recorded is one nobody can read. */
function uncollectedReplies(dir: string, tree: string, ledger: string): SavedReply[] {
  const events = readLedger(ledger), voided = quarantinedReplies(events), all = events.filter(e => e.event === 'output' && !voided.has(String(e.sha256))), outputs = all.filter(e => e.review !== false), taken = new Set(outputs.map(e => e.sha256));
  const manifest = path.join(dir, 'pass-manifest.json'), readers: Row[] = isFile(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')).readers ?? [] : [];
  const named = new Map(readers.flatMap(r => (typeof r.output === 'string' ? [[path.resolve(r.output), { reader: String(r.reader), tree: String(r.tree ?? '').split(' ')[0] || tree }] as const] : [])));
  const found = [...all.flatMap(e => (typeof e.file === 'string' ? [path.resolve(e.file)] : [])), ...['', 'out', 'outputs'].flatMap(sub => ifThere(() => fs.readdirSync(path.join(dir, sub)), []).filter(n => /\.(?:md|txt)$/.test(n)).map(n => path.resolve(dir, sub, n)))];
  const savedAt = (file: string) => ifThere(() => fs.statSync(file).mtimeMs, 0);
  /** In the order they were collected or saved, so a reply keeps its id however this machine lists a folder. */
  const texts = new Map([...new Set([...named.keys(), ...found])].filter(isFile).map(file => ({ file, text: fs.readFileSync(file, 'utf8'), taken: all.findIndex(e => path.resolve(String(e.file)) === file) + 1 || all.length + 1, saved: savedAt(file) }))
    .sort((a, b) => a.taken - b.taken || a.saved - b.saved || (a.file < b.file ? -1 : 1)).map(f => [f.file, f.text]));
  const gone = readers.filter(r => r.prompt_file && r.state === 'collected' && !r.quarantined && !r.superseded_by && typeof r.output === 'string' && (!texts.has(path.resolve(r.output)) || (r.output_sha256 && promptHash(texts.get(path.resolve(r.output))!) !== r.output_sha256)));
  const seen = new Set<string>(), replies = new Set<string>();
  return [...gone.map(r => ({ reader: String(r.reader), text: `the saved reply ${r.output} is gone, or changed after it was recorded`, answered: false, top: '', gone: true as const })), ...[...texts].flatMap(([file, text]) => {
    const sha = promptHash(text), [read = '', ...top] = checkReviewedTree(text, null).reported.split(' '), asked = named.get(file);
    const isReply = !!asked || path.basename(path.dirname(file)) === 'out' || all.some(e => e.sha256 === sha);
    if (taken.has(sha) || voided.has(sha) || seen.has(sha) || (read !== (asked?.tree ?? tree) && !(read === 'none' && isReply))) return [];
    seen.add(sha);
    const reader = asked?.reader ?? String(all.find(e => e.sha256 === sha)?.reader ?? path.basename(file).replace(/\.\w+$/, '')), mine = outputs.filter(e => e.reader === reader);
    const again = mine.length > 0 || replies.has(reader), answered = mine.some(e => e.review === true && unchangedOutput(e) !== undefined && savedAt(String(e.file)) >= savedAt(file));
    replies.add(reader);
    return [{ reader: again ? `${reader}~${sha.slice(0, 8)}` : reader, text, answered, top: top.join(' ') }];
  })];
}

/**
 * What a reply says blocks. With a count, every finding it lists or only counts; an added reader's zero also covers a critical it only mentions.
 * With none, each one it labels critical, whatever else it says, NO FINDINGS in one part of it included. A count above zero that nobody can read, or that its findings don't reach, is an
 * open finding too, until the reader has answered again.
 */
function blockersIn({ reader, text, answered, gone }: SavedReply): Reported[] {
  if (gone) return [{ id: `${reader}/unread`, locus: null, reported: text }];
  const whole = parseVerdict(text).state === 'valid' || saysNoFindings(text) ? text : text.replace(/^[ \t]*NO FINDINGS\.?[ \t]*\r?$/gm, '');
  const { findings, verdict } = parseReply(reader, whole, true, true), count = verdict?.state === 'valid' ? verdict.declared! : undefined, added = reader.startsWith('audit/');
  const found = findings.map((f, i) => ({ f, id: `${reader}#${i + 1}`, says: stated(f.raw)?.blocks, locus: lineLocus(f.raw), reported: f.raw }))
    .filter(({ f, says }) => says === 'yes' || findingBlocks(asObject(f.raw)) || ((!added || (count !== 0 && !f.summary)) && says !== 'no' && (rank(f.label) ?? 0) >= 4 && (count || lineLocus(f.raw) || !NONE_FOUND.test(f.raw))));
  const unread = count === undefined ? (verdict?.state === 'malformed' && !saysNoFindings(text)) || /REVIEW_VERDICT\W+(?:blocking\W*)?0*[1-9]/i.test(text) : found.length < count;
  return unread && !answered ? [...found, { id: `${reader}/unread`, locus: null, reported: text }] : found;
}

/** `path:line`, under either name a finding gives its file. */
const placeOf = (f: Row): string | null => { const file = f.path ?? f.file; return file && f.line ? `${bare(String(file))}:${f.line}` : null; };
const sameText = (a: unknown, b: unknown) => { const text = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim(); return !!text(a) && text(a) === text(b); };
/** Where a review says how many serious findings it has. */
const SERIOUS_COUNTS = ['critical', 'critical_gaps', 'blocking', 'blocking_count', 'blocking_found', 'unrecorded'];
/** A serious finding a review saved: its place in the code if it names one, its text, and the finding itself when it was JSON. */
interface Saved { locus: string | null; text: string; f?: Row }
/**
 * The serious findings in something saved beside a review: a reply, JSON lines, or JSON holding findings or a reply at any depth, whatever
 * the file is called. A whole review counts for the findings it lists, and for one more when it says there are more. JSON cut off in the middle counts as serious when it starts a line or says so.
 */
function seriousIn(saved: unknown): Saved[] {
  if (Array.isArray(saved)) return saved.flatMap(seriousIn);
  if (saved && typeof saved === 'object' && !('severity' in saved)) {
    const row = saved as Row, counts = SERIOUS_COUNTS.filter(k => ['number', 'boolean'].includes(typeof row[k])).map(k => Number(row[k]));
    if (counts.length && row.blocking !== true || 'findings' in row || typeof row.skill === 'string') {
      const listed = seriousIn(Object.values(row)), counted = Math.max(/^fail(?:ed)?$/i.test(String(row.gate ?? '').trim()) ? 1 : 0, ...counts);
      return listed.length < counted ? [...listed, { locus: null, text: JSON.stringify(row) }] : listed;
    }
  }
  if (saved && typeof saved === 'object') return findingBlocks(saved) ? [{ locus: placeOf(saved) ?? lineLocus(JSON.stringify(saved)), text: String((saved as Row).summary ?? ''), f: saved }] : seriousIn(Object.values(saved).filter(v => !('severity' in saved) || typeof v === 'object'));
  if (typeof saved !== 'string') return [];
  const parsed = (text: string): unknown => { try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : undefined; } catch { return undefined; } };
  const whole = parsed(saved);
  if (whole) return seriousIn(whole);
  const prose = saved.split('\n').filter(line => !parsed(line)).join('\n'), lines = saved.split('\n').filter(line => /^\s*(?:\{\s*"|\[\s*\{)|"severity"\s*:\s*"(?:critical|p0)"|"blocking"\s*:\s*true/i.test(line));
  const listed: Saved[] = lines.flatMap(line => { const row = parsed(line); return row ? seriousIn(row) : [{ locus: null, text: line }]; }), said = blockersIn({ reader: 'saved', text: prose, answered: false, top: '' }), verdict = parseVerdict(saved);
  // The reply's own count covers its JSON lines too, so a finding it only counts is no other one when they hold it.
  const isCounted = (b: Reported) => b.id === 'saved/unread' || b.reported.includes('REVIEW_VERDICT declared blocking='), real = said.filter(b => !isCounted(b)).length + listed.length;
  const all = said.filter(b => !isCounted(b) || !(verdict.state === 'valid' && real >= verdict.blocking && (!b.locus || listed.some(l => l.locus === b.locus))));
  return [...all.map(b => ({ locus: b.locus, text: b.reported })), ...listed];
}

/**
 * Whether a review of this change saved a serious finding that its own log rows do not list as serious, in the folder it got when it began.
 * Every start counts, used or not, and so does every review `rows` holds, so it makes no difference whether a row was written, where, or
 * whether readers were sent out. `isMine` takes a start's token and the branch it names, and `rows` are the serious findings of the logged
 * reviews, by their start. One of them answers one saved finding: the one with its fingerprint or id, or, when one of the two has none, one at its place or with its text.
 * A row logged again adds no answer. A folder nobody can read counts as holding one.
 */
export function hasUnlistedSerious(stateRoot: string, slug: string, isMine: (token: string, branch: string) => boolean, rows: ReadonlyMap<string, ReadonlyArray<readonly Row[]>>, env: Record<string, string | undefined>): boolean {
  const starts = path.join(stateRoot, 'projects', slug, '.review-starts'), idOf = (f?: Row) => String(f?.fingerprint ?? f?.ledger_id ?? f?.id ?? '').trim();
  const fileOf = (f?: Row) => bare(String(f?.path ?? f?.file ?? '')), keyOf = (f: Row) => idOf(f) || `${placeOf(f) ?? fileOf(f)}\n${f.summary ?? ''}`;
  try {
    const files = [starts, path.join(path.dirname(starts), USED_STARTS)].flatMap(dir => ifThere(() => fs.readdirSync(dir), []).filter(n => n.endsWith('.json')).map(n => path.join(dir, n)));
    const begun = files.map(file => ({ token: path.basename(file).replace(/(?:\.aborting)?\.json$/, ''), start: asObject(ifThere(() => fs.readFileSync(file, 'utf8'), '')) }));
    const own = begun.filter(({ token, start }) => isAuthoritativeForChannel(start, env) && (!start.branch || isMine(token, String(start.branch)))).map(b => b.token);
    return [...new Set([...own, ...[...rows.keys()].filter(token => !begun.some(b => b.token === token) && isMine(token, ''))])].some(token => {
      const folder = reviewFindingsDirForToken(stateRoot, token);
      if (path.basename(folder) !== token) return false;
      const inside = ifThere(() => fs.readdirSync(folder, { recursive: true }) as string[], []).map(f => path.join(folder, f)).filter(isFile);
      const saved = [...new Map(inside.flatMap(file => seriousIn(fs.readFileSync(file, 'utf8'))).map(s => [`${idOf(s.f)}\n${s.locus}\n${fileOf(s.f)}\n${s.text.replace(/\s+/g, ' ').trim()}`, s])).values()];
      const left = [...new Map((rows.get(token) ?? []).flatMap(row => row.map((f, i) => [`${keyOf(f)}\n${row.slice(0, i).filter(o => keyOf(o) === keyOf(f)).length}`, f] as const))).values()];
      const take = (fits: (l: Row) => boolean) => { const at = left.findIndex(fits); return at >= 0 && left.splice(at, 1).length > 0; };
      // One id can carry the name of its pass and the other not: `p1/red-team#1` and `red-team#1`.
      const isSame = (f: Row, l: Row) => idOf(l) === idOf(f) || (!f.fingerprint && [l.ledger_id, l.id].some(id => typeof id === 'string' && (id === idOf(f) || id.endsWith(`/${idOf(f)}`) || idOf(f).endsWith(`/${id}`))));
      const agree = (s: Saved, l: Row) => !fileOf(s.f) || !fileOf(l) || fileOf(s.f) === fileOf(l);
      const isAt = (s: Saved, l: Row) => (s.locus ? placeOf(l) === bare(s.locus) || `${bare(String(l.fingerprint ?? ''))}:`.startsWith(`${bare(s.locus)}:`) : sameText(s.text, l.summary) && agree(s, l));
      return saved.filter(s => !idOf(s.f) || !take(l => isSame(s.f!, l) && (s.f!.fingerprint || agree(s, l)))).some(s => (idOf(s.f) && s.f!.fingerprint) || !take(l => !(idOf(s.f) && (l.ledger_id || l.id)) && isAt(s, l)));
    });
  } catch { return true; }
}

/** Findings `collect` took. One whose reader was sent other code than this review's, in a checkout that isn't this project's, is passed on without its text. */
function collectedBlockers(ledger: string, tree: string, cwd: string): Reported[] {
  const foreign = new Set(readLedger(ledger).filter(e => e.event === 'output' && typeof e.tree === 'string').flatMap(e => {
    const [read, ...top] = String(e.tree).split(' ');
    return read === tree || projectOf(top.join(' ')) === projectOf(cwd) ? [] : [String(e.reader), ...(Array.isArray(e.ids) ? e.ids.map(String) : [])];
  }));
  const merged = new Map(readLedger(ledger).filter(e => e.event === 'output' && isFile(String(e.merged))).flatMap(e => fs.readFileSync(String(e.merged), 'utf8').split('\n').map(asObject)).map(m => [m.id, String(m.raw ?? '')]));
  const blockers = ledgerBlockers(ledger), judge = readLedger(ledger).findLast(e => e.event === 'judge');
  const folded = new Map(judge?.ok === true ? fs.readFileSync(String(judge.judged), 'utf8').split('\n').map(asObject).filter(j => j.duplicate_of).map(j => [j.id, j.duplicate_of]) : []);
  const blocking = [...merged].filter(([id, raw]) => findingBlocks(asObject(raw)) && !blockers.some(b => b.id === id)), counted = new Set([...blockers, ...blocking.map(([id]) => ({ id }))].map(b => b.id));
  const flagged = blocking.filter(([id]) => !counted.has(folded.get(id)));
  return [...blockers.map(b => ({ id: b.id, locus: b.locus, reported: merged.get(b.id) ?? '' })), ...flagged.map(([id, raw]) => ({ id: String(id), locus: lineLocus(raw), reported: raw })), ...unreadReplies(readLedger(ledger)).map(r => ({ id: `${r.reader}/unread`, locus: null, reported: r.text }))]
    .map(b => ({ ...b, unknown: foreign.has(b.id) || foreign.has(b.id.replace(/\/unread$/, '')) }));
}

/** Which project a checkout belongs to, however it was cloned: its remote and the port that names, or its own history when it has none. '' when the checkout is gone. */
const projectOf = (dir: string): string => {
  const git = (...args: string[]) => (dir && fs.existsSync(dir) ? spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 15_000 }).stdout ?? '' : '').trim(), own = git('rev-parse', '--git-common-dir'), url = git('remote', 'get-url', 'origin'), { canonical, hosted } = canonicalRemote(url);
  return url ? `${hosted ? canonical : path.resolve(dir, canonical)} ${/^\w+:\/\/[^/]*:(\d+)(?=\/|$)/.exec(url)?.[1] ?? ''}` : own && fs.realpathSync(path.resolve(dir, own));
};

/**
 * The reviews that ran only added readers (`pass --audit-only`) beside this branch's own, of code this repository holds: no round records them. When
 * its checkout is gone or names another remote, it may be another project's, so its findings stay open but none of its text is passed on.
 * A folder of another user that can't be opened isn't one of ours.
 */
const auditFolders = (dirs: readonly string[], cwd: string): ReviewFolder[] => [...new Set(dirs.map(d => path.dirname(d)))].filter(run => fs.existsSync(run)).flatMap(run => fs.readdirSync(run).map(n => path.join(run, n))).flatMap((out): ReviewFolder[] => {
  const file = path.join(out, 'pass-manifest.json');
  let text = '';
  try { text = ifThere(() => fs.readFileSync(file, 'utf8'), '{}'); JSON.parse(text); } catch (e) { return fs.lstatSync(out).uid === (process.getuid?.() ?? 0) ? [{ out, tree: '', head: '', unread: (e as Error).message }] : []; }
  const m: Row = asObject(text), first = m.next === 'audit' ? m.readers?.[0] : undefined;
  const [tree = '', ...top] = String(first?.tree ?? '').split(' ');
  if (!tree || spawnSync('git', ['cat-file', '-e', `${tree}^{tree}`], { cwd, timeout: 15_000 }).status !== 0) return [];
  return [{ out, tree, head: '', started_at: first.state_at, unknown: projectOf(top.join(' ')) !== projectOf(cwd) }];
});

/**
 * The serious findings that no log row lists as serious, each under an id its owner can rule on. A review whose folder is gone holds none.
 * Reader ids repeat: every run's first is `p1/red-team#1`. So a row's id means the newest review of that name begun before the row was logged, of the code the row records if there is one.
 * A row with no reader id names the only finding at its place, in a review of the same code begun before the row was logged. The last row that names
 * a finding counts, since a later row of the same review replaces an earlier one; one with no reader id can then only mark it down.
 */
export function unloggedFindings(folders: readonly ReviewFolder[], logs: readonly string[], cwd: string, stateRoot: string, env: Record<string, string | undefined>, branchId: string): UnloggedFinding[] {
  const dirOf = (p: ReviewFolder) => { const dir = p.out || (p.ledger ? path.dirname(p.ledger) : ''); return dir ? [path.resolve(dir)] : []; };
  const all = folders.flatMap(p => [...(p.superseded_attempts ?? []).map(a => ({ ...p, ...a })), p]);
  const byDir = new Map([...auditFolders(all.flatMap(dirOf), cwd), ...all].flatMap(p => dirOf(p).map(dir => [dir, p] as const)));
  const reviews = [...byDir].map(([dir, p]) => {
    const pass = path.basename(dir), last = (d: string, n: number) => d.split(path.sep).slice(-n).join('/');
    let parts = 2;
    while ([...byDir.keys()].some(d => d !== dir && last(d, parts) === last(dir, parts))) parts++;
    const name = last(dir, parts);
    let found: Reported[];
    try {
      if (p.unread) throw new Error(p.unread);
      const ledger = p.ledger || String(asObject(ifThere(() => fs.readFileSync(path.join(dir, 'pass-manifest.json'), 'utf8'), '')).ledger || path.join(dir, 'review-ledger.jsonl'));
      const saved = uncollectedReplies(dir, p.tree, ledger).flatMap(r => {
        const says = blockersIn(r), unknown = says.length > 0 && !!r.top && projectOf(r.top) !== projectOf(cwd);
        return says.map(b => ({ ...b, unknown }));
      });
      const taken = isFile(ledger) ? collectedBlockers(ledger, p.tree, cwd) : [], readerOf = (b: Reported) => b.id.replace(/(?:~\w{8})?(?:#[\d.v]+|\/unread)$/, '');
      found = [...taken, ...saved.filter(b => !taken.some(t => readerOf(t) === readerOf(b) && t.reported.trim() === b.reported.trim()))];
    } catch (e) { found = [{ id: 'unreadable', locus: null, reported: `gstack could not read this review's saved files: ${(e as Error).message}` }]; }
    return { pass, name, dir, unknown: p.unknown, found, head: p.head, tree: p.tree, wtree: p.wtree, began: Date.parse(p.started_at ?? '') || 0 };
  }).sort((a, b) => a.began - b.began);
  const rows = reviews.some(r => r.found.length) ? loggedFindings(logs, cwd, stateRoot, env, branchId) : [];
  const idOf = ({ f }: LoggedFinding) => String(f.ledger_id || f.id || ''), hasReader = (r: LoggedFinding) => /#|\/unread$/.test(idOf(r)), serious = (r: LoggedFinding) => findingBlocks(r.f);
  const isOf = (v: typeof reviews[number], r: LoggedFinding) => (!!v.head && r.head === v.head) || r.trees.includes(v.tree);
  const idAt = (v: typeof reviews[number], b: Reported) => `${b.locus && !v.unknown && !b.unknown ? `${bare(b.locus)}:` : ''}${v.name}/${b.id}`, ids = new Set(reviews.flatMap(v => v.found.map(b => idAt(v, b))));
  const names = (r: LoggedFinding, v: typeof reviews[number], id: string) => {
    const same = idOf(r) === `${v.pass}/${id}` ? reviews.filter(o => o.pass === v.pass) : idOf(r) === id ? reviews.filter(o => isOf(o, r) && o.found.some(b => b.id === id)) : [];
    const begun = same.filter(o => o.began <= r.at);
    return (begun.findLast(o => [o.wtree, o.tree].includes(r.trees[1])) ?? begun.findLast(o => isOf(o, r)) ?? begun.at(-1)) === v;
  };
  const open = reviews.flatMap(v => v.found.flatMap(b => {
    const at = bare(b.locus ?? ''), id = idAt(v, b);
    const named = rows.findLast(r => (ids.has(r.f.fingerprint) ? r.f.fingerprint === id : names(r, v, b.id)));
    const unnamed = rows.filter(r => !hasReader(r) && !ids.has(r.f.fingerprint) && r.at >= v.began && (r.trees[1] ? [v.wtree, v.tree].includes(r.trees[1]) : isOf(v, r)));
    const later = named && unnamed.findLast(r => rows.indexOf(r) > rows.indexOf(named) && findingId(r.f) === findingId(named.f));
    const alone = at && new Set(reviews.flatMap(o => (o === v || o.tree === v.tree || unnamed.some(r => isOf(o, r)) ? o.found.filter(f => bare(f.locus ?? '') === at).map(f => idAt(o, f)) : []))).size === 1;
    const last = later && !serious(later) ? later : named ?? (alone ? unnamed.findLast(r => (r.f.path || r.f.file ? `${bare(String(r.f.path ?? r.f.file))}:${r.f.line}` === at : bare(String(r.f.fingerprint ?? '')).startsWith(`${at}:`)) && !rows.some(o => hasReader(o) && findingId(o.f) === findingId(r.f))) : undefined);
    if (last && serious(last)) return [];
    return [{ id: (last && findingId(last.f)) || id, log_as: id, reported: v.unknown || b.unknown ? `gstack cannot tell whether this review read this project; its replies are in ${v.dir}` : b.reported }];
  }));
  return open.map(f => (open.some(o => o !== f && o.id === f.id) ? { ...f, id: f.log_as } : f));
}
