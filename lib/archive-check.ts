/**
 * gstack-archive-check logic (GST-2188; R86, R91). A Captain runs it right
 * before archiving a crew thread. Capy's thread and issue state lives behind
 * Capy tools a bin cannot call, so the Captain does those reads
 * (tools.thread.get, tools.issue.read) in one execute program and hands them
 * over raw; this module parses them, failing closed on anything it cannot
 * fully read, and re-reads every PR the thread holds from GitHub.
 *
 * R91: a thread that holds an open PR is never archived, successor or not.
 * An open issue still assigned to the thread refuses too until it is
 * re-assigned to a live thread or closed. So does a step the owner approved
 * that is neither closed nor owned by a live thread (GST-7204): Capy keeps no
 * list of approved steps, so the Captain lists them, and what the reads can
 * prove (who is live, what the issue says) is read, not taken from the list.
 * Every run prints a handoff stub (PR, branch, head, CI at that head, open
 * issues, open steps) for a successor brief.
 * A PR that closed without merging prints a NOTE, never a refusal: if the
 * close was a shelve, it links a write-up (docs/shelved-attempt.md).
 *
 * landedIssues serves the land step: the tracker codes in a merged PR's
 * trailing title group (R76), which the Captain then closes with
 * tools.issue.update in the same program (crew/docs/captain.md).
 */
import { splitTitle, type PlainTitlePolicy } from './plain-title';
import { ciAtHead, type Gh } from './ship-queue';

export type ArchiveCode = 'ARCHIVE_READS_STALE' | 'ARCHIVE_READS_UNPARSED' | 'ARCHIVE_THREAD_MISMATCH' | 'ARCHIVE_PR_NOT_MERGED' | 'ARCHIVE_GH_READ_FAILED' | 'ARCHIVE_PR_STATE_UNKNOWN' | 'ARCHIVE_POLICY_UNREADABLE';
export interface ArchiveFailure { code: ArchiveCode; message: string }
export interface IssueRow { code: string; state: string; title: string }
export interface IssueList { open: string[]; closed: string[]; issues: IssueRow[] }
interface ThreadPr { repo: string; number: number; state: string; relation: string }
interface ThreadRead { code: string; status: string; prs: ThreadPr[] }
interface StepRow { step: string; closed: string; owner: string; starts: string; problem: string }
interface LivePr { repo: string; number: number; state: string; head: string; branch: string; title: string; ci: string }

export const MAX_READ_AGE_MS = 15 * 60_000;
const MAX_CLOCK_SKEW_MS = 2 * 60_000;
const NOT_WORK = new Set(['Backlog', 'Needs you']);
const ISSUE_CODE = /^[A-Z][A-Z0-9]{1,9}-\d+$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const PR_STATES = new Set(['OPEN', 'CLOSED', 'MERGED']);
const AGE = /^\d+[mhd]$/;
const SUB_ISSUES = /^\d+\/\d+ sub-issues closed$/;
const THREAD_CODE = /^[A-Z][A-Z0-9]*-\d+$/;
const LIVE = new Set(['working', 'waiting', 'idle']);
const CLOSED_AS = new Set(['delivered', 'handed back', 'dropped']);
const STEP_KEYS = new Set(['step', 'going_live', 'closed', 'evidence', 'thread', 'accepted', 'issue', 'told', 'starts']);
const stateUnknown = (ref: string, state: unknown): ArchiveFailure => ({ code: 'ARCHIVE_PR_STATE_UNKNOWN', message: ref + ': gh pr view returned state ' + JSON.stringify(state) + ', not OPEN, CLOSED or MERGED' });

export interface CheckOptions {
  thread: string;
  now: number;
  ghFor: (repo: string) => Gh;
  ci?: (repo: string, sha: string) => string;
}
export interface CheckResult {
  verdict: 'clean' | 'refused' | 'unreadable';
  lines: string[];
  stub: string;
  failure?: ArchiveFailure;
  json: Record<string, unknown>;
}

const unparsed = (part: string, why: string): ArchiveFailure => ({ code: 'ARCHIVE_READS_UNPARSED', message: part + ': ' + why });
const isFailure = (v: unknown): v is ArchiveFailure => typeof v === 'object' && v !== null && 'code' in v && 'message' in v && !('issues' in v);

/** tools.issue.read list text: the States header is required; each row is "- CODE · state · [markers ·] @assignee|unassigned · title · [n/m sub-issues closed ·] age". */
export function parseIssueList(text: unknown): IssueList | ArchiveFailure {
  if (typeof text !== 'string' || !text.trim()) return unparsed('issues', 'empty or not the text of tools.issue.read');
  const lines = text.split('\n');
  const header = lines.find(l => l.startsWith('States:'));
  if (!header) return unparsed('issues', 'no "States:" header line, so this is not a whole tools.issue.read list');
  const [openPart, closedPart = ''] = header.slice('States:'.length).split(/\s+·\s+closed:/);
  const names = (s: string) => s.split(',').map(x => x.replace(/\(default\)/, '').trim()).filter(Boolean);
  const open = names(openPart!);
  const closed = names(closedPart);
  const issues: IssueRow[] = [];
  let none = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === 'No issues match.') { none = true; continue; }
    if (!line || line === header.trim() || line.startsWith('Labels:')) continue;
    const parts = line.startsWith('- ') ? line.slice(2).split(/\s+·\s+/) : [];
    const [code, state] = parts;
    if (!code || !ISSUE_CODE.test(code) || !state) return unparsed('issues', 'unrecognized line ' + JSON.stringify(line.slice(0, 80)));
    if (!open.includes(state) && !closed.includes(state)) return unparsed('issues', code + ' has state ' + JSON.stringify(state) + ', which the States header does not name');
    const at = parts.findIndex((p, i) => i >= 2 && (p.startsWith('@') || p === 'unassigned'));
    const end = parts.length - 1 - (SUB_ISSUES.test(parts.at(-2) ?? '') ? 1 : 0);
    if (at < 0 || !AGE.test(parts.at(-1)!) || end <= at + 1) return unparsed('issues', code + ' row is cut short (no assignee, title or age): ' + JSON.stringify(line.slice(0, 80)));
    issues.push({ code, state, title: parts.slice(at + 1, end).join(' · ') });
  }
  if (!issues.length && !none) return unparsed('issues', 'no issue rows and no "No issues match." line, so the list may be cut off');
  return { open, closed, issues };
}

function parseThread(v: unknown): ThreadRead | ArchiveFailure {
  const t = v as Record<string, unknown> | null;
  if (!t || typeof t !== 'object' || typeof t.code !== 'string' || typeof t.status !== 'string') return unparsed('thread', 'not a tools.thread.get result (code and status missing)');
  if (!Array.isArray(t.pull_requests)) return unparsed('thread', 'no pull_requests array');
  if (typeof t.pull_requests_total !== 'number' || t.pull_requests_total !== t.pull_requests.length) return unparsed('thread', 'pull_requests_total ' + String(t.pull_requests_total) + ' differs from the ' + t.pull_requests.length + ' listed, so the list is truncated');
  const prs: ThreadPr[] = [];
  for (const p of t.pull_requests as Array<Record<string, unknown>>) {
    if (typeof p?.repo !== 'string' || !REPO.test(p.repo) || !Number.isInteger(p.number) || typeof p.state !== 'string') return unparsed('thread', 'a pull_requests row lacks repo, number or state');
    prs.push({ repo: p.repo, number: p.number as number, state: p.state, relation: typeof p.relation === 'string' ? p.relation : '' });
  }
  return { code: t.code, status: t.status, prs };
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const said = (v: unknown): string => typeof v === 'string' ? squash(v) : '';

/** tools.issue.read({ issue }) text: the States header, "CODE title", the Status line and the Threads section, whose owner row reads "- CODE (owner, woken by updates) · state · title". */
function parseIssue(text: string): { code: string; open: boolean; due: boolean; owner: string; ownerStatus: string } | string {
  const lines = text.split('\n');
  const header = lines[0]?.startsWith('States:') ? lines[0] : '';
  const code = /^([A-Z][A-Z0-9]{1,9}-\d+) \S/.exec(lines[1] ?? '')?.[1];
  const status = /^Status: ([^,]+), .*\bDue: ([^,]+)/.exec(lines[2] ?? '');
  if (!header || !code || !status) return 'its issue is not the whole text of tools.issue.read({ issue })';
  const open = header.slice('States:'.length).split(/\s+·\s+closed:/)[0]!.split(',').map(x => x.replace(/\(default\)/, '').trim());
  const timeline = lines.indexOf('Timeline, newest first:');
  const at = lines.lastIndexOf('Threads:', timeline < 0 ? lines.length : timeline);
  const owner = at < 0 ? null : /^- ([A-Z][A-Z0-9]*-\d+) \(owner\b[^)]*\) · (\w+)/.exec(lines[at + 1] ?? '');
  return { code, open: open.includes(status[1]!.trim()), due: status[2]!.trim() !== 'none', owner: owner?.[1] ?? '', ownerStatus: owner?.[2] ?? '' };
}

/** Each step the owner approved for this thread: closed, or owned by another live thread that knows about it. */
function parseSteps(v: unknown, self: string): StepRow[] | ArchiveFailure {
  if (!Array.isArray(v)) return unparsed('steps', 'missing; list every step the owner approved for this thread, going live included, or [] when they approved none (crew/docs/captain.md#no-orphaned-work)');
  const rows: StepRow[] = [];
  const issuesUsed = new Set<string>();
  for (const [i, raw] of (v as unknown[]).entries()) {
    const s = raw as Record<string, unknown> | null;
    const step = said(s?.step);
    if (!s || !step) return unparsed('steps', 'entry ' + (i + 1) + ' has no "step" text');
    const extra = Object.keys(s).find(k => !STEP_KEYS.has(k));
    if (extra) return unparsed('steps', JSON.stringify(step) + ' has an unknown key ' + JSON.stringify(extra));
    if (s.going_live !== undefined && typeof s.going_live !== 'boolean') return unparsed('steps', JSON.stringify(step) + ': going_live is true or false');
    if ([s.closed, s.thread, s.issue].filter(x => x !== undefined).length > 1) return unparsed('steps', JSON.stringify(step) + ' takes one of closed, thread or issue');
    const row: StepRow = { step, closed: '', owner: '', starts: said(s.starts), problem: '' };
    rows.push(row);
    if (s.closed !== undefined) {
      if (!CLOSED_AS.has(s.closed as string)) return unparsed('steps', JSON.stringify(step) + ' is closed as ' + JSON.stringify(s.closed) + ', not "delivered", "handed back" or "dropped"');
      row.closed = s.closed as string;
      if (!said(s.evidence)) row.problem = 'is called ' + row.closed + ' with no evidence (the proof, what the owner was told blocks it, or their words dropping it)';
    } else if (s.thread !== undefined) {
      const t = s.thread as Record<string, unknown> | null;
      if (typeof t?.code !== 'string' || !THREAD_CODE.test(t.code) || typeof t.status !== 'string') return unparsed('steps', JSON.stringify(step) + ': thread is not a tools.thread.get result');
      row.owner = t.code;
      if (t.code === self) row.problem = 'is owned by the thread being archived';
      else if (t.archived === true || !LIVE.has(t.status)) row.problem = 'is owned by ' + t.code + ', which is ' + (t.archived === true ? 'archived' : t.status);
      else if (!said(s.accepted)) row.problem = 'names ' + t.code + ' but not where it accepted the step';
      else if (!row.starts) row.problem = 'has no date and nothing that starts it';
    } else if (s.issue !== undefined) {
      const issue = typeof s.issue === 'string' ? parseIssue(s.issue) : 'its issue is not text';
      if (typeof issue === 'string') return unparsed('steps', JSON.stringify(step) + ': ' + issue);
      row.owner = issue.code + (issue.owner ? ' (' + issue.owner + ')' : '');
      if (issuesUsed.has(issue.code)) row.problem = 'shares ' + issue.code + ' with another step; each step needs an issue of its own';
      else if (!issue.open) row.problem = 'is on ' + issue.code + ', which is closed';
      else if (!issue.owner) row.problem = 'is on ' + issue.code + ', which no thread owns';
      else if (issue.owner === self) row.problem = 'is on ' + issue.code + ', owned by the thread being archived';
      else if (!LIVE.has(issue.ownerStatus)) row.problem = 'is on ' + issue.code + ', whose owner ' + issue.owner + ' is ' + issue.ownerStatus;
      else if (!said(s.told)) row.problem = 'is on ' + issue.code + ', but nothing says when ' + issue.owner + ' was told';
      else if (row.starts ? !squash(s.issue as string).includes(row.starts) : !issue.due) row.problem = 'is on ' + issue.code + ', which ' + (row.starts ? 'does not say ' + JSON.stringify(row.starts) : 'has no due date and nothing that starts it');
      issuesUsed.add(issue.code);
    } else row.problem = 'has no owner';
  }
  return rows;
}

function readPr(gh: Gh, repo: string, n: number): Omit<LivePr, 'ci'> | ArchiveFailure {
  const ghFail = (why: string): ArchiveFailure => ({ code: 'ARCHIVE_GH_READ_FAILED', message: repo + '#' + n + ': ' + why });
  const r = gh(['pr', 'view', String(n), '--repo', repo, '--json', 'number,url,state,headRefOid,headRefName,title']);
  if (!r.ok) return ghFail((r.err ?? r.out).trim().slice(0, 160) || 'gh pr view failed');
  let j: Record<string, unknown>;
  try { j = JSON.parse(r.out); } catch { return ghFail('gh pr view printed no JSON'); }
  const url = typeof j.url === 'string' ? j.url.toLowerCase() : '';
  if (j.number !== n || !url.endsWith(('github.com/' + repo + '/pull/' + n).toLowerCase())) return ghFail('gh answered for ' + (url || 'another PR') + ', not this PR');
  if (typeof j.state !== 'string' || !PR_STATES.has(j.state)) return stateUnknown(repo + '#' + n, j.state);
  return { repo, number: n, state: j.state, head: typeof j.headRefOid === 'string' ? j.headRefOid : '', branch: typeof j.headRefName === 'string' ? j.headRefName : '', title: typeof j.title === 'string' ? j.title : '' };
}

function renderStub(thread: string, readAt: string, prs: LivePr[], issues: IssueRow[], steps: StepRow[]): string {
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
  return [
    '<!-- handoff-stub -->',
    '### Handoff from ' + thread + ' (Capy read ' + readAt + ')',
    '',
    prs.length ? '| PR | Title | Branch | Head | CI at head |\n|---|---|---|---|---|\n' + prs.map(p => '| ' + p.repo + '#' + p.number + ' | ' + cell(p.title) + ' | ' + cell(p.branch) + ' | ' + p.head + ' | ' + cell(p.ci) + ' |').join('\n') : 'Open PRs: none',
    '',
    issues.length ? 'Open issues:\n' + issues.map(i => '- ' + i.code + ' · ' + i.state + (i.title ? ' · ' + i.title : '')).join('\n') : 'Open issues: none',
    ...(steps.length ? ['', 'Approved steps still open:\n' + steps.map(s => '- ' + s.step + ' · ' + (s.problem || s.owner + (s.starts ? ' · ' + s.starts : ''))).join('\n')] : []),
    '<!-- /handoff-stub -->',
    '',
  ].join('\n');
}

/** The pre-archive check: clean only when the thread holds no open PR (read live), no open working issue and no approved step without an owner. */
export function checkThread(raw: unknown, o: CheckOptions): CheckResult {
  const r = raw as Record<string, unknown> | null;
  const fail = (failure: ArchiveFailure): CheckResult => ({ verdict: 'unreadable', lines: ['ARCHIVE_CHECK: unreadable thread=' + o.thread + ' (' + failure.code + ')'], stub: '', failure, json: { verdict: 'unreadable', thread: o.thread, prs: [], issues: [], steps: [], notes: [], failure } });
  if (!r || typeof r !== 'object') return fail(unparsed('reads', 'not a JSON object'));
  const readAt = typeof r.read_at === 'string' ? Date.parse(r.read_at) : NaN;
  if (Number.isNaN(readAt)) return fail(unparsed('read_at', 'missing or not an ISO time'));
  const age = o.now - readAt;
  if (age > MAX_READ_AGE_MS || age < -MAX_CLOCK_SKEW_MS) return fail({ code: 'ARCHIVE_READS_STALE', message: 'read_at ' + String(r.read_at) + ' is ' + Math.round(age / 60_000) + ' min from now; reads must be under ' + MAX_READ_AGE_MS / 60_000 + ' min old' });
  const thread = parseThread(r.thread);
  if (isFailure(thread)) return fail(thread);
  if (thread.code !== o.thread) return fail({ code: 'ARCHIVE_THREAD_MISMATCH', message: 'the reads are for ' + thread.code + ', not ' + o.thread });
  const list = parseIssueList(r.issues);
  if (isFailure(list)) return fail(list);
  const steps = parseSteps(r.steps, o.thread);
  if (isFailure(steps)) return fail(steps);

  const live: LivePr[] = [];
  const unmerged: string[] = [];
  const merged: string[] = [];
  for (const p of thread.prs) {
    const pr = readPr(o.ghFor(p.repo), p.repo, p.number);
    if (isFailure(pr)) return fail(pr);
    if (pr.state === 'CLOSED') unmerged.push(p.repo + '#' + p.number);
    if (pr.state === 'MERGED') merged.push(p.repo + '#' + p.number);
    if (pr.state !== 'OPEN') continue;
    let ci: string;
    try {
      ci = (o.ci ?? ((repo, sha) => {
        const line = ciAtHead({ repoRoot: process.cwd(), base: 'main', gh: o.ghFor(repo) }, sha).line;
        const failed = /^unknown at \S+ \((.*)\)$/.exec(line);
        if (failed) throw new Error(failed[1]);
        return line;
      }))(p.repo, pr.head);
    } catch (e: any) { ci = 'unknown (CI read failed: ' + String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 160) + ')'; }
    live.push({ ...pr, ci });
  }
  const openIssues = list.issues.filter(i => list.open.includes(i.state));
  const work = openIssues.filter(i => !NOT_WORK.has(i.state));
  if (steps.length && merged.length && !(r.steps as Array<Record<string, unknown>>).some(s => s.going_live === true)) steps.push({ step: 'going live', closed: '', owner: '', starts: '', problem: 'is not listed, and ' + merged.join(', ') + ' merged; mark the step that puts it in use with going_live: true' });
  const loose = steps.filter(s => s.problem);
  const lines = [
    ...live.map(p => 'ORPHAN: pr ' + p.repo + '#' + p.number + ' open head=' + p.head.slice(0, 12) + ' ci=' + p.ci + ' (R91: never archive a thread that holds an open PR; it stays until the PR merges or closes)'),
    ...work.map(i => 'ORPHAN: issue ' + i.code + ' ' + i.state + ' (re-assign it to a live thread or close it)'),
    ...loose.map(s => 'ORPHAN: step ' + JSON.stringify(s.step) + ' ' + s.problem),
    ...(steps.length ? [] : ['NOTE: steps none (the reads say the owner approved no step for this thread)']),
    ...openIssues.filter(i => NOT_WORK.has(i.state)).map(i => 'NOTE: issue ' + i.code + ' ' + i.state + ' (not live work; re-assign or close it when the work is dropped)'),
    ...unmerged.map(ref => 'NOTE: pr ' + ref + ' closed without merging (if it was shelved, cut or null, its close links a write-up: docs/shelved-attempt.md)'),
  ];
  const verdict = live.length || work.length || loose.length ? 'refused' : 'clean';
  lines.push('ARCHIVE_CHECK: ' + verdict + ' thread=' + o.thread + ' prs=' + live.length + ' issues=' + work.length + ' steps=' + loose.length);
  return {
    verdict, lines,
    stub: renderStub(o.thread, String(r.read_at), live, openIssues, steps.filter(s => !s.closed || s.problem)),
    json: { verdict, thread: o.thread, prs: live, issues: openIssues.map(i => ({ code: i.code, state: i.state, orphan: !NOT_WORK.has(i.state) })), steps, notes: lines.filter(l => l.startsWith('NOTE: ')) },
  };
}

export interface LandedResult { exit: 0 | 1 | 3; lines: string[]; codes: string[]; failure?: ArchiveFailure; json: Record<string, unknown> }

/** The tracker codes a merged PR names in its title's trailing group: what the land step closes. */
export function landedIssues(o: { pr: number; repo?: string; gh: Gh; policy: PlainTitlePolicy | null; policyError?: string }): LandedResult {
  const ref = (o.repo ?? '') + '#' + o.pr;
  const fail = (exit: 1 | 3, failure: ArchiveFailure): LandedResult => ({ exit, lines: ['ISSUE_CLOSE: refused pr=' + ref + ' (' + failure.code + ')'], codes: [], failure, json: { pr: o.pr, repo: o.repo ?? null, codes: [], failure } });
  if (!o.policy?.codes.length) return fail(3, { code: 'ARCHIVE_POLICY_UNREADABLE', message: o.policyError ?? (o.policy ? '.gstack/plain-titles.json lists no tracker codes' : '.gstack/plain-titles.json is missing') + ', so no ref can be proven a tracker code' });
  const r = o.gh(['pr', 'view', String(o.pr), ...(o.repo ? ['--repo', o.repo] : []), '--json', 'number,url,state,title,mergeCommit']);
  if (!r.ok) return fail(3, { code: 'ARCHIVE_GH_READ_FAILED', message: ref + ': ' + ((r.err ?? r.out).trim().slice(0, 160) || 'gh pr view failed') });
  let j: Record<string, unknown>;
  try { j = JSON.parse(r.out); } catch { return fail(3, { code: 'ARCHIVE_GH_READ_FAILED', message: ref + ': gh pr view printed no JSON' }); }
  const repo = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\//.exec(typeof j.url === 'string' ? j.url : '')?.[1] ?? o.repo ?? '';
  if (j.number !== o.pr || (o.repo && repo.toLowerCase() !== o.repo.toLowerCase())) return fail(3, { code: 'ARCHIVE_GH_READ_FAILED', message: ref + ': gh answered for another PR' });
  if (typeof j.state !== 'string' || !PR_STATES.has(j.state)) return fail(3, stateUnknown(repo + '#' + o.pr, j.state));
  if (j.state !== 'MERGED') return fail(1, { code: 'ARCHIVE_PR_NOT_MERGED', message: repo + '#' + o.pr + ' is ' + String(j.state) });
  const merge = String((j.mergeCommit as { oid?: unknown } | null)?.oid ?? '').slice(0, 12);
  const refs = splitTitle(typeof j.title === 'string' ? j.title : '').refs?.split(/[\s,]+/) ?? [];
  const patterns = o.policy.codes.map(c => new RegExp(c, 'i'));
  const codes = [...new Set(refs.map(x => x.toUpperCase()).filter(x => ISSUE_CODE.test(x) && patterns.some(p => p.test(x))))];
  const lines = codes.length ? codes.map(c => 'ISSUE_CLOSE: ' + c + ' pr=' + repo + '#' + o.pr + ' merge=' + merge) : ['ISSUE_CLOSE: none (the title names no tracker code)'];
  return { exit: 0, lines, codes, json: { pr: o.pr, repo, merge, codes } };
}
