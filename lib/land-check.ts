/**
 * What gstack asks before a merge, for one pull request at one exact commit: did the required tests pass, is a serious
 * finding, a hold or a rejected approval open, and did a change that can't be undone get its second look. Behind
 * bin/gstack-land-check; `gstack-ship-queue ready`, `verify` and `land` ask it too. Anything that can't be read is a
 * no. The list of findings, looks and holds is on the pull request (lib/pr-findings.ts).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { missingApprovals } from './approval-citations';
import { git, type QueueFailure } from '../crew/lib/ship-queue-gate';
import { oldHolds, type OldHold } from './old-holds';
import { CannotCheck, listFindings, mayDecide, namesSomeone, readEntries, type Close, type Entry, type Listed, type Look } from './pr-findings';
import { scan } from './redact-engine';
import { formatRejectedShipHoldsReason, readActiveRejectedShipHolds } from './rejected-approvals';
import { ALL_SKIPPED_FIX } from './ci-verdict';
import { ciAtHead, loadBasePolicy, type QueueContext } from './ship-queue';
import { spawnSync } from './spawn-sync';

export interface Answer { ok: boolean; lines: string[]; reason?: string; fix?: string; unread?: true }
export interface LandCheck extends Answer { pr: string; commit: string }

const TESTS = /(?:^|\/)(?:tests?|__tests__|e2e|fixtures)\/|[._](?:test|spec)\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|sh|bats|php|exs?|dart|c|cc|cpp|cs)$|(?:^|\/)test_[^/]+\.py$/i;
const PROSE = /^(?:docs|changelog\.d)\/.*\.(?:md|mdx|txt|rst)$|(?:^|\/)(?:README|CHANGELOG|LICENSE)(?:\.(?:md|mdx|txt|rst))?$/i;
/** Tests and documents can't lose anything, so a change to them alone needs no new look. */
const harmless = (file: string) => TESTS.test(file) || PROSE.test(file);
/** SQL that deletes stored data. The author's own line in the description covers every other kind of harm. */
const DELETES = /\b(?:delete\s+from|drop\s+(?:table|column|database|schema)|truncate\s+(?:table\s+)?["'`\w])/i;
/** Its first words, to read only the files that may hold one: the statement itself can run over several lines. */
const DELETES_PICKAXE = '[Dd][Ee][Ll][Ee][Tt][Ee]|[Dd][Rr][Oo][Pp]|[Tt][Rr][Uu][Nn][Cc][Aa][Tt][Ee]';

/** A name without the ways to write it: `@sam`, `Sam` and `` `sam` `` are one person. */
const person = (s: string | undefined) => (s ?? '').toLowerCase().replace(/^[\s@`'"*_]+|[\s`'"*_]+$/g, '');

/** Reads commits from this checkout, fetching what a checkout with only the newest commit doesn't hold. */
export class Commits {
  private bases = new Map<string, string>();
  private present = new Set<string>();
  /** What git said about commits, which never change: many rounds of review ask the same again and again. */
  private known = new Map<string, unknown>();
  constructor(private readonly ctx: QueueContext) {}
  private once<T>(key: readonly string[], get: () => T): T {
    const at = JSON.stringify(key);
    if (!this.known.has(at)) this.known.set(at, get());
    return this.known.get(at) as T;
  }
  /** Asks git once; `args` name every commit by its full hash. */
  run(args: string[], what: string): string {
    return this.once(args, () => {
      const r = git(this.ctx.repoRoot, args);
      if (!r.ok) throw new CannotCheck(`cannot read ${what} (${r.err.split('\n')[0] || 'git failed'})`);
      return r.out;
    });
  }
  private shallow = () => git(this.ctx.repoRoot, ['rev-parse', '--is-shallow-repository']).out !== 'false';
  need(sha: string): string {
    if (this.present.has(sha)) return sha;
    const has = () => git(this.ctx.repoRoot, ['cat-file', '-e', `${sha}^{commit}`]).ok;
    if (!has()) git(this.ctx.repoRoot, ['fetch', '-q', '--no-tags', ...(this.shallow() ? ['--depth=1'] : []), this.ctx.remote ?? 'origin', sha]);
    if (!has()) throw new CannotCheck(`cannot fetch commit ${sha.slice(0, 12)}`);
    this.present.add(sha);
    return sha;
  }
  /** Gives a checkout with only one commit its `origin/<base>`, where the base's own rules are read. */
  baseBranch(): string {
    const { repoRoot, base, remote } = this.ctx;
    if (!git(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`]).ok) git(repoRoot, ['fetch', '-q', '--no-tags', ...(this.shallow() ? ['--depth=1'] : []), remote ?? 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]);
    return base;
  }
  /** Where the change at `sha` left the base, as GitHub sees it: this checkout's `origin` can be behind, or a fork. */
  base(sha: string): string {
    let base = this.bases.get(sha);
    if (base) return base;
    const r = this.ctx.gh(['api', `repos/{owner}/{repo}/compare/${encodeURIComponent(this.ctx.base)}...${sha}?per_page=1`]);
    try { base = r.ok ? String(JSON.parse(r.out).merge_base_commit?.sha ?? '') : ''; } catch { base = ''; }
    if (!/^[0-9a-f]{40,64}$/.test(base)) throw new CannotCheck(`cannot read what ${sha.slice(0, 12)} changes against ${this.ctx.base} (${(r.err || 'no answer').trim().slice(0, 160)})`);
    this.bases.set(sha, this.need(base));
    return base;
  }
  diff(from: string, to: string, ...rest: string[]): string {
    return this.run(['--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--text', ...rest.slice(0, 1), this.need(from), this.need(to), ...rest.slice(1)], `the difference between ${from.slice(0, 12)} and ${to.slice(0, 12)}`);
  }
  fileAt(sha: string, file: string): string | null {
    const r = git(this.ctx.repoRoot, ['show', `${this.need(sha)}:${file}`]);
    return r.ok ? r.out : null;
  }
  /** The files that differ and match one of these git glob pathspecs; a folder's name covers everything in it. */
  matching(from: string, to: string, globs: readonly string[]): string[] {
    if (!globs.length) return [];
    return this.run(['diff', '--no-ext-diff', '--no-renames', '-z', '--name-only', this.need(from), this.need(to), '--', ...globs.map(g => `:(top,glob)${g}`)], 'which files the policy leaves out').split('\0').filter(Boolean);
  }
  /** The files that differ, by their real names: without -z git quotes some. */
  names = (from: string, to: string, ...rest: string[]): string[] => this.diff(from, to, '-z', '--name-only', ...rest).split('\0').filter(Boolean);
  /** The lines a file adds and removes against the base. */
  own = (sha: string, file: string): string => this.diff(this.base(sha), sha, '-U0', '--', file).split('\n').filter(l => /^[-+]/.test(l)).join('\n');
  /** A file's mode and content at a commit; '' when it isn't there. */
  private at = (sha: string, file: string): string => this.run(['--literal-pathspecs', 'ls-tree', '--full-tree', this.need(sha), '--', file], file).split('\t')[0]!;
  /** Whether a file at `to` is anything but the change at `from` put on the base of `to`. */
  differs(from: string, to: string, file: string, read = this.base(from), base = this.base(to)): boolean {
    return this.once(['differs', from, to, file, read, base], () => this.compare(from, to, file, read, base));
  }
  private compare(from: string, to: string, file: string, read: string, base: string): boolean {
    const [mine, was, now, got] = [from, read, base, to].map(c => this.at(c, file)) as [string, string, string, string];
    if (was === now || mine === now) return got !== mine;
    if (mine === was) return got !== now;
    const mode = (e: string) => e.split(' ')[0]!;
    if (!mine || !was || !now || !got || mode(got) !== (mode(mine) === mode(was) ? mode(now) : mode(mine))) return true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-land-check-'));
    try {
      const content = (e: string) => spawnSync('git', ['cat-file', 'blob', e.split(' ')[2]!], { cwd: this.ctx.repoRoot, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
      const [a, o, b, want] = [mine, was, now, got].map(content);
      if ([a, o, b, want].some(r => r!.status !== 0)) return true;
      const files = [a, o, b].map((r, i) => { const f = path.join(dir, String(i)); fs.writeFileSync(f, r!.stdout, { mode: 0o600 }); return f; });
      return ![['--diff-algorithm=histogram'], []].some(how => { const r = spawnSync('git', ['merge-file', '-p', ...how, ...files], { cwd: dir, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 }); return r.status === 0 && Buffer.compare(r.stdout as Buffer, want!.stdout as Buffer) === 0; });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  /** Files where the pull request's own change differs between two commits; tests and documents only when asked. `read` is where the change left its base when `from` was read: a pull request moved to another base carries more than its reader saw. */
  changedSince(from: string, to: string, everything = false, read?: string): string[] {
    const files = from === to ? [] : this.names(from, to), base = this.base(to);
    if (read && read !== base) { const mine = new Set(this.names(base, to)); files.push(...this.names(read, base).filter(f => mine.has(f))); }
    return [...new Set(files)].filter(f => (everything || !harmless(f)) && this.differs(from, to, f, read, base));
  }
}

/** A stretch of lines as the gaps around it: lines a..b are [a-1, b], and the place where lines were deleted is [p, p]. */
type Span = [number, number];
interface Hunk { was: Span; now: Span }
/** Whether a later change (`edit`) reaches settled code (`kept`). Lines put next to it don't; lines put back where the fix deleted some do. */
function reaches(edit: Span, kept: Span): boolean {
  if (kept[0] === kept[1]) return edit[0] <= kept[0] && kept[0] <= edit[1];
  if (edit[0] === edit[1]) return kept[0] < edit[0] && edit[0] < kept[1];
  return Math.max(edit[0], kept[0]) < Math.min(edit[1], kept[1]);
}
function hunks(c: Commits, from: string, to: string, file: string): Hunk[] {
  const span = (start: string, count: string | undefined): Span => { const s = Number(start), n = count === undefined ? 1 : Number(count); return n ? [s - 1, s - 1 + n] : [s, s]; };
  return [...c.diff(from, to, '-U0', '--', file).matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(m => ({ was: span(m[1]!, m[2]), now: span(m[3]!, m[4]) }));
}

interface Settled { file: string; /** null: the whole file. */ span: Span | null }
/** The code a closing speaks for, at the commit it names: the finding's own line, and for a fix what the fix changed. */
function settledCode(c: Commits, l: Listed, close: Close): { changed: boolean; code: Settled[] } {
  const { file, line } = l.finding;
  const edits = file ? hunks(c, l.commit, close.commit, file) : [];
  const mine = file && edits.length ? c.differs(l.commit, close.commit, file) : false;
  const code: Settled[] = [];
  if (file && line) {
    const at: Span = [line - 1, line];
    const own = edits.filter(h => reaches(h.was, at));
    const moved = edits.filter(h => h.was[1] <= at[0]).reduce((n, h) => n + (h.now[1] - h.now[0]) - (h.was[1] - h.was[0]), 0);
    code.push(...(own.length ? own.map(h => ({ file, span: h.now })) : [{ file, span: [at[0] + moved, at[1] + moved] as Span }]));
  }
  if (close.how === 'answered') return { changed: mine, code: code.length || !file ? code : [{ file, span: null }] };
  if (mine) code.push(...edits.map(h => ({ file: file!, span: h.now })));
  // Harm that can't be undone keeps every file the fix touched: taking back a check in a helper opens it again too.
  const elsewhere = l.commit === close.commit || (mine && l.finding.undo) ? [] : c.changedSince(l.commit, close.commit).filter(f => !mine || f !== file);
  return { changed: mine || elsewhere.length > 0, code: [...code, ...elsewhere.flatMap(f => hunks(c, l.commit, close.commit, f).map(h => ({ file: f, span: h.now })))] };
}

/** Why a closing doesn't close its finding at `pin`, or null when it does. */
export function closingProblem(c: Commits, l: Listed, close: Close, pin: string, author: string): string | null {
  const same = (a: string, b: string) => person(a) === person(b);
  const second = (close.reader && namesSomeone(close.by) && !same(close.by, author)) || (namesSomeone(close.confirmed) && !same(close.confirmed, close.by) && !same(close.confirmed, author)) || (!!close.accepted && namesSomeone(close.accepted.by));
  if (close.how === 'answered' && !close.reason && !second) return 'the answer gives no reason';
  const { changed, code } = settledCode(c, l, close);
  if (close.how === 'fixed' && !changed && !second) return `it's marked fixed at ${close.commit.slice(0, 12)}, but the code is the same as when it was reported`;
  if (!l.finding.undo && !second) {
    if (!close.test) return `its harm can't be undone and ${close.by} closed it alone: it needs a test that failed before the fix and passes after it, someone else's confirmation, or the owner accepting it`;
    const { file, name, failed } = close.test;
    if (close.how !== 'fixed' || !changed) return 'a test speaks for a fix: name the commit that changed the code with --fixed';
    if (!c.changedSince(failed, close.commit).length) return `the test it names is said to have failed at ${failed.slice(0, 12)}, where the code is the same as at the fix`;
    if (!TESTS.test(file)) return `${file} doesn't look like a test file`;
    const now = c.fileAt(pin, file);
    if (!name || !now?.includes(name)) return `the test it names (${file}: ${name}) isn't in the code at ${pin.slice(0, 12)}`;
    if (now.split('\n').every(line => !line.includes(name) || /\b(?:skip\w*|todo|xit|xtest|xdescribe|ignore)\b/i.test(line.replace(name, '')))) return `the test it names (${file}: ${name}) is skipped`;
    if (c.fileAt(l.commit, file)?.includes(name)) return `the test it names (${file}: ${name}) was already there when the finding was reported, so it needs a new one; if this one did fail with the bug, have someone else confirm the fix`;
  }
  for (const { file, span } of code) {
    if (hunks(c, close.commit, pin, file).some(h => span === null || reaches(h.was, span))) return `${file} changed again where it was closed at ${close.commit.slice(0, 12)}`;
  }
  return null;
}

/** What the description says about undoing the change. A placeholder, or a claim without how, says nothing. */
export function undoStatement(body: string): { harm?: string; undo?: string; looks: Array<{ by: string; commit: string }> } {
  const out: { harm?: string; undo?: string; looks: Array<{ by: string; commit: string }> } = { looks: [] };
  const said = (s: string | undefined) => { const t = (s ?? '').replace(/[*_`]+/g, '').trim(); return t && !/^<.*>\W*$|^\W*$/.test(t) ? t : undefined; };
  for (const raw of body.replace(/<!--[\s\S]*?-->/g, '').replace(/^```[\s\S]*?^```/gm, '').split(/\r?\n/)) {
    const line = raw.replace(/^[\s>#*_•-]+/, '').replace(/\*\*|__/g, '');
    const harm = said(/^(?:(?:this|it|the|that)(?: change| pull request)? )?can(?:'|’|no| no)?t be undone\s*:(.*)$/i.exec(line)?.[1]);
    if (harm && !/^(?:none|nothing|no)\b\W*$/i.test(harm)) out.harm ??= harm;
    out.undo ??= said(/^(?:not reviewed:\s*)?(?:(?:this|it|the|that)(?: change| pull request)? )?can be undone\s*(?:by\b|:)(.*)$/i.exec(line)?.[1]) ?? said(/^how to undo(?: it)?\s*:(.*)$/i.exec(line)?.[1]);
    const look = /^second look\s*:\s*(.+?)[\s,(]+(?:at|on|read)\s+`?([0-9a-f]{7,64})\b/i.exec(line);
    if (look && namesSomeone(look[1])) out.looks.push({ by: look[1]!.trim(), commit: look[2]!.toLowerCase() });
  }
  return out;
}

export interface PullRequest { state: string; headRefOid: string; headRefName: string; baseRefName?: string; isCrossRepository?: boolean; url?: string; body: string; author?: { login?: string }; latestReviews?: Array<{ state?: string; authorAssociation?: string; author?: { login?: string } }> }

/** Holds and rejected approvals: the ones on the pull request, the owner's stops an older gstack recorded, and requested changes. */
function openHolds(ctx: QueueContext, pr: string, info: PullRequest, entries: readonly Entry[]): string[] {
  const lifted = new Set(entries.flatMap(e => (e.k === 'lift' ? [e.id] : [])));
  const out = entries.flatMap(e => (e.k === 'hold' && !lifted.has(e.id) ? [`hold ${e.id}, set by ${e.by}${e.reason ? `: ${e.reason}` : ''}`] : []));
  for (const r of info.latestReviews ?? []) if (r.state === 'CHANGES_REQUESTED' && /^(?:OWNER|MEMBER|COLLABORATOR)$/.test(r.authorAssociation ?? '')) out.push(`${r.author?.login ?? 'a reviewer'} requested changes on GitHub`);
  const rejected = readActiveRejectedShipHolds(ctx.repoRoot, process.env, info.headRefName, { requireBranch: true });
  if (rejected.length) out.push(formatRejectedShipHoldsReason(rejected, info.headRefName));
  let older: OldHold[];
  try { older = oldHolds(ctx.repoRoot, info.headRefName, info.body); } catch (e) { throw new CannotCheck((e as Error).message); }
  for (const s of older) if (!lifted.has(s.id) && !out.some(o => o.includes(s.id))) out.push(`hold ${s.id}, set ${s.at ?? 'earlier'}: ${s.reason ?? 'no reason recorded'}`);
  return out;
}

/** Whether finished looks cover the change at `pin`: one that read all of it, plus one for each later change to the code. */
function covering(c: Commits, looks: readonly Look[], pin: string): Look[] {
  // Each commit once: following every chain of looks doubles the work with each round of two readers.
  const at = new Map<string, Look[]>();
  for (const next = [pin]; next.length;) {
    const sha = next.pop()!;
    if (at.has(sha)) continue;
    const here = looks.filter(l => c.changedSince(l.commit, sha, false, l.base).length === 0);
    at.set(sha, here);
    next.push(...here.flatMap(l => l.since ?? []));
  }
  const read = new Set<string>();
  const whole = (l: Look) => !l.since || read.has(l.since);
  for (let before = -1; before !== read.size;) {
    before = read.size;
    for (const [sha, here] of at) if (here.some(whole)) read.add(sha);
  }
  return at.get(pin)!.filter(whole);
}

function secondLook(ctx: QueueContext, c: Commits, pr: string, info: PullRequest, entries: readonly Entry[], pin: string): Answer {
  const said = undoStatement(info.body);
  const deleting = said.harm ? [] : c.names(c.base(pin), pin, `-G${DELETES_PICKAXE}`)
    .filter(f => !harmless(f) && !/\.(?:md|mdx|txt|rst)$/i.test(f) && DELETES.test(c.own(pin, f).split('\n').filter(l => l.startsWith('+')).map(l => l.slice(1)).join('\n')));
  const looks = entries.filter((e): e is Look => e.k === 'look');
  const asked = !!said.harm || deleting.length > 0 || looks.length > 0;
  // An author who can't push here can ask for a look with the description, and never stand in for one.
  const claims = asked && (!!said.undo || said.looks.length > 0), word = !claims || (!info.isCrossRepository && !!info.author?.login && mayDecide(ctx.gh, info.author.login, ctx.base));
  if (!word) { said.undo = undefined; said.looks = []; }
  if (!said.harm && (said.undo || !asked)) {
    return { ok: true, lines: [said.undo ? `second look: not needed, can be undone by ${said.undo}` : 'second look: not asked for; the description doesn\'t say whether this can be undone'] };
  }
  const why = said.harm ? `can't be undone: ${said.harm}` : deleting.length ? `it deletes stored data (${deleting.slice(0, 3).join(', ')}) and ${word ? 'the description doesn\'t say how to undo that' : 'its author can\'t push here, so the description can\'t settle that'}` : 'a reader was asked for one';
  const author = person(info.author?.login);
  const finished = looks.filter(l => l.finished && namesSomeone(l.by) && person(l.by) !== author);
  const named = said.looks.filter(s => person(s.by) !== author);
  if (named.length && !covering(c, finished, pin).length) {
    const r = ctx.gh(['api', '--paginate', `repos/{owner}/{repo}/issues/${pr}/events?per_page=100`, '--jq', '.[]|select(.event=="base_ref_changed")|.event']);
    if (!r.ok) throw new CannotCheck(`cannot read whether #${pr} was moved to another base (${(r.err || 'no answer').trim().slice(0, 160)})`);
    if (r.out.trim()) return { ok: false, lines: [`second look: no, the pull request was moved to another base, and the look named in the description doesn't say what it covered (${why})`], reason: 'the pull request was moved to another base, so a look named only in the description doesn\'t count', fix: 'put the reader\'s reply on the pull request with gstack-land-check record' };
  }
  for (const s of named) {
    let commit = pin.startsWith(s.commit) ? pin : s.commit;
    if (commit.length < 40) { const r = ctx.gh(['api', `repos/{owner}/{repo}/commits/${commit}`]); try { commit = r.ok ? String(JSON.parse(r.out).sha) : ''; } catch { commit = ''; } }
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new CannotCheck(`cannot find commit ${s.commit}, which the description says ${s.by} read`);
    finished.push({ k: 'look', by: s.by, commit, finished: true, findings: [], closed: [], kept: [] });
  }
  const have = covering(c, finished, pin);
  if (have.length) return { ok: true, lines: [`second look: ${have.map(l => `${l.by}${l.attack ? ' (looking for attacks)' : ''} read ${l.since ? `the change since ${l.since.slice(0, 12)} at ` : ''}${l.commit.slice(0, 12)}`).join('; ')}`] };
  const last = finished.at(-1), cut = looks.filter(l => !l.finished).at(-1);
  const since = last ? c.changedSince(last.commit, pin, false, last.base) : [];
  const reason = last && since.length ? `${last.by} read ${last.commit.slice(0, 12)}, and this isn't the change they read (${since.slice(0, 3).join(', ')}${since.length > 3 ? `, ${since.length - 3} more` : ''})`
    : last ? `${last.by} read only the change since ${last.since?.slice(0, 12)}, and nobody finished reading what came before it`
    : cut ? `${cut.by} didn't finish reading ${cut.commit.slice(0, 12)}` : 'nobody is named who read it, with the commit they read';
  return { ok: false, lines: [`second look: no, ${reason} (${why})`], reason: `no second look at ${pin.slice(0, 12)}: ${reason} (${why})`, fix: 'start the readers in review/second-look.md, or say in the description "Can be undone by <how>" when it can' };
}

/** What each finding on the list still needs at `pin`. */
export function openFindings(c: Commits, entries: readonly Entry[], pin: string, author: string): Array<{ listed: Listed; why: string }> {
  return listFindings(entries).flatMap(l => {
    let why = 'nobody closed it';
    for (const close of [...l.closings].reverse()) { const p = closingProblem(c, l, close, pin, author); if (!p) return []; if (close === l.closings.at(-1)) why = p; }
    return [{ listed: l, why }];
  });
}
export const placeOf = (l: Listed) => (l.finding.file ? `${l.finding.file}${l.finding.line ? `:${l.finding.line}` : ''}` : 'no file');

export function readPullRequest(ctx: QueueContext, pr: string): PullRequest {
  const r = ctx.gh(['pr', 'view', pr, '--json', 'state,headRefOid,headRefName,baseRefName,isCrossRepository,url,body,author,latestReviews']);
  let info: PullRequest | null = null;
  try { info = r.ok ? JSON.parse(r.out) : null; } catch {}
  if (!info?.headRefOid || typeof info.body !== 'string' || !info.headRefName) throw new CannotCheck(`cannot read #${pr} (${(r.err || r.out).trim().slice(0, 160) || 'no answer'})`);
  return info;
}

const cannot = (e: unknown): Answer => {
  if (!(e instanceof Error)) throw e;
  return { ok: false, lines: [`couldn't check: ${e.message}`], reason: `couldn't check: ${e.message}`, fix: 'fix what it could not read, then ask again; it never counts as a yes', unread: true };
};

/** Questions 2 and 3, which `ready`, `verify`, `land` and the merge train ask again right before they act. */
export function openQuestions(ctx: QueueContext, pr: string, pin: string, read?: PullRequest): Answer {
  try {
    const info = read ?? readPullRequest(ctx, pr);
    if (info.baseRefName) ctx = { ...ctx, base: info.baseRefName };
    const c = new Commits(ctx), skipped: string[] = [], entries = readEntries(ctx.gh, pr, ctx.base, skipped);
    const leaked = scan(info.body, { maxBytes: 4 * 1024 * 1024 });
    const keys = leaked.findings.filter(f => f.severity === 'HIGH');
    const holds = openHolds(ctx, pr, info, entries);
    const open = openFindings(c, entries, pin, info.author?.login ?? '');
    const look = secondLook(ctx, c, pr, info, entries, pin);
    const approvals = missingApprovals({ repoRoot: ctx.repoRoot, base: c.baseBranch(), head: pin, diffBase: () => c.base(c.need(pin)), text: info.body, gh: ctx.gh });
    if (typeof approvals === 'string') throw new CannotCheck(`cannot read which changes ${ctx.base} wants approved (${approvals})`);
    const lines = [
      ...holds.map(h => `held: ${h}`),
      ...keys.map(f => `description: line ${f.line} looks like a key or password (${f.description})`),
      ...(open.length ? open.map(({ listed: l, why }) => `open: ${l.finding.id} ${placeOf(l)}, ${l.finding.undo ? 'can be undone' : 'can\'t be undone'}, reported by ${l.by}: ${why}`) : ['open findings: none']),
      ...approvals.map(a => `approval: missing for ${a}`),
      ...look.lines,
      ...skipped.map(s => `warning: ${s}`),
      ...(!entries.length && /^```gstack-(?:ship-receipt|receipt-runs)/m.test(info.body) ? ['note: an older gstack reviewed this pull request, and findings it left open aren\'t in this list; add any that still are: gstack-land-check add'] : []),
    ];
    if (holds.length) return { ok: false, lines, reason: `held: ${holds.join('; ')}`, fix: `whoever set the hold lifts it: gstack-land-check lift --pr ${pr} --id <hold> --by <who>` };
    if (keys.length) return { ok: false, lines, reason: `the description of #${pr} holds what looks like a key or password (line ${keys[0]!.line})`, fix: 'take it out of the description, and replace the key: it was public or shared from the moment it was posted' };
    if (open.length) return { ok: false, lines, reason: `${open.length} serious finding(s) open: ${open.map(o => o.listed.finding.id).join(', ')}`, fix: `fix each, then gstack-land-check close --pr ${pr} --id <id> --by <who> --fixed <commit> (review/second-look.md says what else a finding needs when its harm can't be undone)` };
    if (approvals.length) return { ok: false, lines, reason: `this change needs an approval the base asks for: ${approvals.map(a => a.split(':')[0]).join('; ')}`, fix: 'the owner approves it, and the description says so: Approved by <owner> <YYYY-MM-DD> via <link to the comment or review> for <class>@<digest>' };
    return { ...look, lines };
  } catch (e) { return cannot(e); }
}

/** openQuestions as a refusal for a queue step that is about to merge, or null. */
export function landRefusal(ctx: QueueContext, pr: string, pin: string): QueueFailure | null {
  const a = openQuestions(ctx, pr, pin);
  return a.ok ? null : { code: a.unread ? 'QUEUE_PROOF_MISSING' : 'QUEUE_NOT_READY', message: a.reason ?? 'the pull request is not ready to land', ...(a.fix ? { fix: a.fix } : {}) };
}

/** All three questions for one pull request at one exact commit. */
export function landCheck(ctx: QueueContext, pr: string, commit: string, o: { testsChecked?: boolean } = {}): LandCheck {
  const at = { pr, commit };
  try {
    const info = readPullRequest(ctx, pr);
    if (info.state !== 'OPEN') return { ...at, ok: false, lines: [], reason: `#${pr} is ${info.state.toLowerCase()}` };
    if (info.headRefOid !== commit) return { ...at, ok: false, lines: [], reason: `#${pr} is at ${info.headRefOid.slice(0, 12)} now, not at ${commit.slice(0, 12)}` };
    const tests = o.testsChecked ? { ok: true, lines: ['tests: not asked here, the caller checks CI itself'] } as Answer : testsPassed({ ...ctx, base: info.baseRefName ?? ctx.base }, commit);
    const rest = openQuestions(ctx, pr, commit, info);
    const no = tests.ok ? rest : tests;
    return { ...at, ok: tests.ok && rest.ok, lines: [...tests.lines, ...rest.lines], ...(no.reason ? { reason: [tests.reason, rest.reason].filter(Boolean).join('; ') } : {}), ...(no.fix ? { fix: no.fix } : {}) };
  } catch (e) { return { ...at, ...cannot(e) }; }
}

function testsPassed(ctx: QueueContext, commit: string): Answer {
  const ci = ciAtHead(ctx, commit);
  const r = ctx.gh(['api', `repos/{owner}/{repo}/git/ref/heads/${ctx.base.split('/').map(encodeURIComponent).join('/')}`]);
  let tip = '';
  try { tip = r.ok ? String(JSON.parse(r.out).object?.sha ?? '') : ''; } catch {}
  if (!/^[0-9a-f]{40,64}$/.test(tip)) throw new CannotCheck(`cannot read where ${ctx.base} is (${(r.err || 'no answer').trim().slice(0, 160)})`);
  const loaded = loadBasePolicy(ctx, new Commits(ctx).need(tip));
  if ('message' in loaded) throw new CannotCheck(`cannot read which checks ${ctx.base} requires (${loaded.message})`);
  const passed = new Set([...ci.checks.filter(k => k.conclusion === 'success').map(k => k.name), ...ci.contexts.filter(k => k.state === 'success').map(k => k.name)]);
  const missing = (loaded.policy.changelog_fragments?.required_checks ?? []).filter(n => !passed.has(n));
  const problem = ci.none ? `no test ran on ${commit.slice(0, 12)} where GitHub shows it` : ci.skipped ? `no test passed on ${commit.slice(0, 12)}, every one was skipped` : !ci.green ? `the checks are ${ci.line}` : missing.length ? `required check(s) ${missing.join(', ')} did not pass at ${commit.slice(0, 12)}` : null;
  return problem ? { ok: false, lines: [`tests: no, ${problem}`], reason: problem, fix: ci.none ? 'if it was pushed just now, wait a minute and try again; otherwise run the project\'s tests on this commit in CI' : ci.skipped ? ALL_SKIPPED_FIX : 'wait for the checks, or fix the red one and push' } : { ok: true, lines: [`tests: ${ci.line}`] };
}
