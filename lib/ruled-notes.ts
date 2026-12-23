/**
 * Owner-ruled notes (GST-1537, docs/ship-policy.md#ruled-notes): the owner's ruling that a review finding ships as a
 * disclosed note instead of a fix. A ruling is one approved gstack-approvals row (`gstack-approvals rule`), with scope
 * `ruled_note <finding fingerprint> <head>` and ask `ruled_note <finding fingerprint> at <head>: <reason>`, where head is the
 * full sha of the stop head the owner ruled at; the row's `by` is the ruler and its `recorded_at` the time. A review-log field
 * never makes one, so the lane that logged a finding cannot close it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey, locate, readRecord, renderMode, repoVisibility, type ApprovalRow, type Env } from './approval-record';
import { branchRoundsPath } from './branch-rounds-path';
import { isTestFile } from './pregate/import-graph';
import { loadPolicyFromBase, loadPolicyFromHead, resolveBaseBranch } from './ship-policy';
import { isAuthoritativeForChannel, stampToolProvenance } from './lab-provenance';
import { resolveStateRoot } from './state-root';
import { isSecurityFinding, REDACTED_FINDING, REDACTED_REASON, REDACTED_WORDS } from './security-findings';
import { rowFindingMatchesOpenId } from './review-ledger-id';
import { openRun, readRunRecord } from './ship-run-record';
import { spawnSync } from './spawn-sync';

export interface RuledNote { finding: string; head: string; by: string; reason: string; at: string; approval: string; relayed?: string; not_security?: true; covers?: RulingCovers; runs?: readonly RuledTestRun[] }

const SCOPE = /^ruled_note (\S+) ([0-9a-f]{40})$/;
const ASK = /^ruled_note (\S+) at ([0-9a-f]{40}): (\S(?:.*\S)?)$/;
/** A ruler gstack names for itself (the no-stop default's `gstack no-stop default (K1)`) is no owner. */
const GSTACK_ACTOR = /^gstack\b/i;
/**
 * A crew named after gstack, in its brand capitals with a capitalised word after it (`GStack Minder (GSTA-36)`), is a person's
 * crew: GSTACK_ACTOR's prefix match refused it as --by on every owner record. gstack writes each name of its own in lower case
 * (GSTACK_ACTOR_NAMES, bin/gstack-no-stop), so this exemption on top of the catch admits none of them.
 */
const GSTACK_NAMED_CREW = /^GStack [A-Z]/;
/** The names gstack itself writes as `by`, matched whole: `gstack-evals Captain` or `GStack Minder` is a person's crew, not gstack. */
export const GSTACK_ACTOR_NAMES: readonly string[] = ['gstack', 'gstack no-stop default (K1)'];
export const isGstackActorName = (by: string) => GSTACK_ACTOR_NAMES.some(n => n.toLowerCase() === by.trim().toLowerCase());
export const isGstackActor = (by: string) => GSTACK_ACTOR.test(by.trim()) && !(GSTACK_NAMED_CREW.test(by.trim()) && !isGstackActorName(by));
/** Why `by` may not accept a finding's risk here, or undefined. Only a maintainer the base branch's ship policy lists may, in their own words; a policy that lists none leaves it to whoever the record names. */
export function acceptedBy(cwd: string, by: string, words: string): string | undefined {
  const base = loadPolicyFromBase(cwd, resolveBaseBranch(cwd)), { maintainers } = ('unavailable' in base ? loadPolicyFromHead(cwd) : base).policy;
  if (!maintainers.length) return;
  if (!maintainers.some(m => new RegExp(`(?<![\\w-])${m}(?![\\w-])`, 'i').test(by))) return `only ${maintainers.join(' or ')} accepts a finding's risk in this repository, so --by names that login (\`Name (login)\` works); close it with a test instead: gstack-review-log --fixed <finding id> --test <file>`;
  if (!words.trim()) return 'a finding ships unfixed only on its owner\'s own words, so rule needs --words <their exact words>';
}
export interface LeftOver { main: string; here: string; reader: string; owner: string; due: string }
const LEFT_OVER = /^left over, no worse\. Main: ([0-9a-f]{40})\. Here: ([0-9a-f]{40})\. Read by: (\S.*?)\. Owner: (\S.*?), (\d{4}-\d\d-\d\d)\. Proof: \S.*? says no new feature here exposes more people to it and nothing private is leaking now\.(?: |$)/;
/** What a left-over ruling's reason says (lib/left-over-ruling.ts writes it), or undefined for any other reason. */
export function leftOver(reason: string): LeftOver | undefined {
  const m = LEFT_OVER.exec(reason);
  return m ? { main: m[1]!, here: m[2]!, reader: m[3]!, owner: m[4]!, due: m[5]! } : undefined;
}
/** Whether a ruling still counts at `head`: a left-over one counts for the exact commit it compared, through its due day. One that says `left over` any other way never counts. */
export function stillRules(n: Pick<RuledNote, 'reason' | 'head'>, head: string, today = new Date().toISOString().slice(0, 10)): boolean {
  if (!/^\s*left over\b/i.test(n.reason)) return true;
  const l = leftOver(n.reason);
  return !!l && l.here === n.head && n.head === head.toLowerCase() && l.main !== l.here && l.due >= today;
}
/** What a ruling is about, kept on its approval row under every id it is recorded for: the finding's files, and the test its reason names. */
export interface RulingCovers { files: string[]; test?: string }
/** One run of a ruling's test at a later commit. `ruled_head` is where the test file was read, so a later edit to it cannot make it pass. */
export interface RuledTestRun { schema: 1; at: string; test: string; ruled_head: string; commit: string; tree: string; result: 'pass' | 'fail' | 'cannot-run'; why: string }
export const UNDOABLE = 'can be undone, read in full: ';
/** The test a ruling's reason names after `Test:`: its file, or the text as written when that names no test file. */
export function namedTest(reason: string): string | undefined {
  const said = /(?:^|[\s.;])Test: (.+?)(?=\. (?:Failed on|Passed on|Proof)\b|$)/.exec(reason)?.[1]?.trim();
  return said && (said.split(/::|[\s,;"'`]+/).map(w => w.replace(/^\.\//, '').replace(/[.:)]+$/, '')).find(w => isTestFile(w) || /^(?:.*\/)?tests\/[^/]+\.rs$/.test(w)) ?? said);
}
const ruledTestRuns = (cwd: string, env: Env): string => path.join(path.dirname(branchRoundsPath(cwd, env).reviewLog), 'ruled-test-runs.jsonl');
export function recordRuledTestRun(cwd: string, env: Env, run: RuledTestRun): void {
  const file = ruledTestRuns(cwd, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ...run, ...stampToolProvenance(env) })}\n`, { mode: 0o600 });
}
function withRuns(notes: RuledNote[], cwd: string, env: Env): RuledNote[] {
  if (!notes.some(n => n.covers?.test)) return notes;
  let text = '';
  try { text = fs.readFileSync(ruledTestRuns(cwd, env), 'utf8'); } catch { return notes; }
  const runs = text.split('\n').flatMap(l => { try { const r = JSON.parse(l); return r?.schema === 1 && isAuthoritativeForChannel(r, env) ? [r as RuledTestRun] : []; } catch { return []; } });
  return notes.map(n => (n.covers?.test ? { ...n, runs: runs.filter(r => r.ruled_head === n.head && r.test === n.covers!.test) } : n));
}
const asked = new Map<string, string | null>();
/** What git says about two fixed commits, which cannot change while this process runs; null when it fails. */
function gitOnce(cwd: string, args: string[]): string | null {
  const key = JSON.stringify([cwd, ...args]), fixed = args.filter(a => /^[0-9a-f]{40}(?:\^|$)/.test(a)).length > 0;
  if (fixed && asked.has(key)) return asked.get(key)!;
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 }), out = r.status === 0 ? String(r.stdout ?? '').trim() : null;
  if (fixed && (r.status === 0 || r.status === 1)) asked.set(key, out);
  return out;
}
/** The last run of a ruling's test on the code `head` holds. */
export function ruledTestRun(cwd: string, n: Pick<RuledNote, 'runs'>, head: string): RuledTestRun | undefined {
  if (!n.runs?.length) return;
  const tree = gitOnce(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]);
  return n.runs.filter(r => tree && r.tree === tree).at(-1);
}
/**
 * Why a ruling no longer counts at `head`, or undefined while it does (docs/review-policy.md#ruling-at-a-later-commit). It always counts
 * for the commit it names. Later, one that names a test counts while that test passes there, and any other while the finding's files are
 * unchanged. A left-over one covers its own commit alone, one that the harm can be undone stays true, and an edit ruling has its own check.
 */
export function rulingLapse(cwd: string, n: RuledNote, head: string): string | undefined {
  if (!stillRules(n, head)) return lapsedLeftOver([n], head, n.finding) ?? `${n.finding} was left over at another commit`;
  if (n.head === head.toLowerCase() || n.finding.startsWith('edit:') || n.reason.startsWith(UNDOABLE) || leftOver(n.reason)) return;
  const at = n.head.slice(0, 12), here = head.slice(0, 12), { files = [], test } = n.covers ?? {};
  if (test) {
    const run = ruledTestRun(cwd, n, head);
    if (run?.result === 'pass') return;
    return `the ruling on ${n.finding} at ${at} rests on ${test}, ${!run ? `which has not run at ${here}; gstack-ship-queue ready runs it there` : run.result === 'fail' ? `which fails at ${here}, so the fix is no longer there: ${run.why}` : `which cannot run at ${here}: ${run.why}`}`;
  }
  if (!files.length) return `the ruling on ${n.finding} names no file, so it covers only ${at}`;
  return gitOnce(cwd, ['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', n.head, head, '--', ...files]) !== null ? undefined : `the ruling on ${n.finding} covered ${files.join(', ')} as of ${at}, and that changed by ${here}`;
}
export const rulingHolds = (cwd: string, n: RuledNote, head: string): boolean => rulingLapse(cwd, n, head) === undefined;
/** Why the newest ruling on any of `ids` no longer counts at `head`, when none of them still does. */
export function lapsedRuling(cwd: string, notes: readonly RuledNote[], head: string, ids: readonly string[]): string | undefined {
  const lapses = notes.filter(n => ids.includes(n.finding)).map(n => rulingLapse(cwd, n, head));
  return lapses.includes(undefined) ? undefined : lapses.at(-1);
}
/** The newest left-over ruling among `notes` that names `finding`, when it no longer counts at `head`: whose fix it is, and why it lapsed. */
export function lapsedLeftOver(notes: readonly Pick<RuledNote, 'finding' | 'reason' | 'head'>[], head: string, finding?: string, today = new Date().toISOString().slice(0, 10)): string | undefined {
  const n = notes.filter(x => (finding === undefined ? !stillRules(x, head, today) : x.finding === finding) && /^\s*left over\b/i.test(x.reason)).at(-1), l = n && leftOver(n.reason);
  if (!n || stillRules(n, head, today)) return;
  return !l ? `${n.finding} is called left over without a comparison gstack ran` : `${n.finding} was left over for ${l.owner} to fix by ${l.due}, ${l.due < today ? 'and that day has passed' : `which covered only ${n.head.slice(0, 12)}`}`;
}
/** The line that lists a problem a commit ships with: still open, with who fixes it and when. */
export const leftOverLines = (notes: readonly Pick<RuledNote, 'finding' | 'reason' | 'head'>[], head: string): string[] => notes.flatMap(n => {
  const l = stillRules(n, head) ? leftOver(n.reason) : undefined;
  return l ? [`LEFT_OVER: ${n.finding} is still open, and no worse than on ${l.main.slice(0, 12)}; owner=${JSON.stringify(l.owner)} due=${l.due}`] : [];
});
export const RULED_NOTE_SCOPE = /^\s*ruled_note\b/;

export const ruledNoteRow = (finding: string, head: string, reason: string) => ({ scope: `ruled_note ${finding} ${head}`, ask: `ruled_note ${finding} at ${head}: ${reason}` });
/** Where a lane relays the owner's ruling from: `<thread code>:<message id or timestamp>`, a message a reader can look up. */
export const OWNER_REF = /^[A-Z][A-Z0-9]*-[1-9]\d*:[A-Za-z0-9][\w.:+-]*$/;
/**
 * A Capy thread or message id as public text must never carry it (GST-1955, CAPY-1 qm#3938): a `jam_` thread id, an `icm_` or `iev_`
 * message id, or a relay ref in OWNER_REF's shape, `<thread code>:<message id or timestamp>`. A thread code alone (`GStack Minder (GSTA-36)`) names a ruler.
 * Two exemptions sit on top of those catches (GST-4105), each a lookaround that leaves the matched text as it was: an id right after a
 * `/` is a file name (`test/jam_fix.ts`) unless it is a full 26-character Capy id, and a ref's message part must be a Capy id, an
 * ISO date or time (`2026-11-19`, `2026-11-28T09:28Z`) or epoch seconds (`1732790000`), so `SHA-256:abc`, `UTF-8:x`, `PR-12:fix` and `A-1:b` are text. A relayed ruling's ref reads
 * PRIVATE_REF on a public repository whatever its shape (repoRuledNotes).
 */
export const INTERNAL_ID = /\b(?:(?<!\/)|(?=(?:jam|icm|iev)_[A-Za-z0-9]{26}(?![A-Za-z0-9])))(?:jam|icm|iev)_[A-Za-z0-9]+|\b[A-Z][A-Z0-9]*-[1-9]\d*:(?=(?:jam|icm|iev)_[A-Za-z0-9]|\d{4}-\d\d-\d\d|\d{9,}(?!\w))[A-Za-z0-9][\w.:+-]*/;
/**
 * A Ruled note line whose relay (ruledNoteText's ` (relayed from <ref>)` between the ruler and ` at <time>: `) names anything but
 * PRIVATE_REF: on a public repository its ref is internal whatever its shape. The reason after the time is never read here.
 */
export const RELAYED_REF = /^Ruled note: \S+ at [0-9a-f]{12} ruled by .*? \(relayed from (?!a private message\) at )[^()]*\) at \d{4}-\d\d-\d\dT/;
/** What public text says in place of an INTERNAL_ID: the relay a Ruled note names, and any id in an abandon entry's who and why. */
export const PRIVATE_REF = 'a private message';
export const redactInternalIds = (text: string) => text.replace(new RegExp(INTERNAL_ID.source, 'g'), PRIVATE_REF);
/** Whether public text for the repository at cwd (and an explicit --repo target) may keep its internal ids: gh is asked only when text holds one, and only a repository gh reports private keeps them. */
export const keepsInternalIds = (text: string, cwd: string, env: Env = process.env, target?: string) => !INTERNAL_ID.test(text) || renderMode(repoVisibility(cwd, env, target), false) === 'full';
/** A ruling as it is shown: the files and test runs it was checked against stay in the private record. */
const shown = ({ covers: _c, runs: _r, ...n }: RuledNote): RuledNote => n;
/**
 * The rulings as this repository's public text carries them: gstack-approvals rulings, finish's RULED_NOTE lines and the receipt's
 * ruled_notes all read them here, so all three agree. On a public or unknown-visibility repository a relayed ruling says it was
 * relayed from PRIVATE_REF, an id in its ruler or reason reads PRIVATE_REF too, and the approval record's row keeps them (CAPY-1 qm#3938).
 */
export const repoRuledNotes = (notes: RuledNote[], cwd: string, env: Env = process.env, target?: string): RuledNote[] =>
  !notes.some(n => n.relayed || INTERNAL_ID.test(`${n.by} ${n.reason}`)) || renderMode(repoVisibility(cwd, env, target), false) === 'full' ? notes.map(shown)
    : notes.map(shown).map(n => ({ ...n, by: redactInternalIds(n.by), reason: redactInternalIds(n.reason), ...(n.relayed ? { relayed: PRIVATE_REF } : {}) }));
/** OWNER_REF in words, for the refusals and help that name it; a refusal never echoes the rejected ref, which may hold anything (#4718). */
export const OWNER_REF_SHAPE = '<thread code>:<message id or timestamp>, where the thread code is an uppercase letter, then uppercase letters or digits, a dash and a number from 1, and the message part starts with a letter or digit (GSTA-36:2026-11-19T12:29:59Z)';
const RED_TEAM = /:(?:red-team|cross-cutting)$/i;
/** True only when a finding's security status comes solely from a trailing :red-team / :cross-cutting tag, never an inner security/auth/secret/cross-cutting segment. */
export const isRedTeamOnlyFinding = (finding: string): boolean =>
  isSecurityFinding(finding) && RED_TEAM.test(finding) && !isSecurityFinding(finding.replace(RED_TEAM, ''));

/** Legacy and neutral category suffix aliases for a finding fingerprint (`:red-team` <-> `:cross-cutting`). */
export function fingerprintAliases(fp: string): string[] {
  if (/:red-team$/i.test(fp)) return [fp, fp.replace(/:red-team$/i, ':cross-cutting')];
  if (/:cross-cutting$/i.test(fp)) return [fp, fp.replace(/:cross-cutting$/i, ':red-team')];
  return [fp];
}
/** A ruling row's source: `relayed:<owner ref>` for a relayed ruling and `not-security` for a red-team finding the owner ruled not security class. */
export const ruledNoteSource = (o: { ownerRef?: string; notSecurity?: boolean }) => [o.ownerRef ? `relayed:${o.ownerRef}` : '', o.notSecurity ? 'not-security' : ''].filter(Boolean).join(' ') || undefined;

const coveredFiles = (finding: string): string[] => { const m = /^(.+):[1-9]\d*:[^:\s]+$/.exec(finding); return m ? [m[1]!] : []; };

/** The approved ruling rows, one per finding and head (the newest wins). */
export function ruledNotes(rows: readonly ApprovalRow[]): RuledNote[] {
  const byFinding = new Map<string, RuledNote>();
  for (const r of rows) {
    const scope = SCOPE.exec(r.scope), ask = ASK.exec(r.ask);
    if (r.outcome !== 'approved' || !scope || !ask || ask[1] !== scope[1] || ask[2] !== scope[2] || isGstackActor(r.by)) continue;
    const finding = scope[1]!, head = scope[2]!, key = `${finding} ${head}`;
    byFinding.delete(key);
    const source = r.source.split(' ');
    const relayed = source.find(t => t.startsWith('relayed:'))?.slice('relayed:'.length);
    const notSecurity = source.includes('not-security') && isRedTeamOnlyFinding(finding);
    byFinding.set(key, { finding, head, by: r.by, reason: ask[3]!, at: r.recorded_at, approval: r.id, ...(relayed && OWNER_REF.test(relayed) ? { relayed } : {}), ...(notSecurity ? { not_security: true as const } : {}), covers: Array.isArray(r.covers?.files) ? r.covers : { files: coveredFiles(finding), ...(namedTest(ask[3]!) ? { test: namedTest(ask[3]!) } : {}) } });
  }
  return [...byFinding.values()];
}

/** Cheap read-only check before locate() so reading ruled notes on a repo with no approvals never creates state-root slug caches or .repo-identity files. */
function hasPossibleApprovalsStore(cwd: string, env: Env, explicitBranch?: string): boolean {
  if (env.GSTACK_APPROVALS_DIR && fs.existsSync(env.GSTACK_APPROVALS_DIR)) return true;
  if (env.GSTACK_CAPY === '1' && env.GSTACK_APPROVALS_MIRROR !== '0') return true;
  const projectsDir = path.join(resolveStateRoot(env), 'projects');
  if (!fs.existsSync(projectsDir)) return false;
  let b = explicitBranch?.trim();
  if (!b) {
    const r = spawnSync('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd, encoding: 'utf8', timeout: 10_000 });
    b = r.status === 0 ? (r.stdout ?? '').trim() : '';
  }
  if (!b) return false;
  const target = `${branchKey(b)}.jsonl`;
  try {
    for (const ent of fs.readdirSync(projectsDir)) {
      if (fs.existsSync(path.join(projectsDir, ent, 'approvals', target))) return true;
    }
  } catch { return true; }
  return false;
}

/** The rulings in the checked-out (or named) branch's approval record (and its mirror). */
export function readRuledNotes(cwd: string, env: Env = process.env, branch?: string): RuledNote[] {
  if (!hasPossibleApprovalsStore(cwd, env, branch)) return [];
  const loc = locate({ cwd, env, ...(branch ? { branch } : {}) });
  return 'code' in loc ? [] : withRuns(ruledNotes(readRecord(loc).rows.filter(r => isAuthoritativeForChannel(r, env))), cwd, env);
}

/**
 * The ruling as public text may carry it: a security-class finding's fingerprint and reason stay in the approval record (GST-3076).
 * A red-team finding the owner ruled not security class (gstack-evals #380: a statistics fix) shows its location and reason,
 * written without the `:red-team` fingerprint tail the public-text guards refuse.
 */
export const publicRuledNote = (n: RuledNote): RuledNote => !isSecurityFinding(n.finding) ? n
  : n.not_security && isRedTeamOnlyFinding(n.finding) ? { ...n, finding: n.finding.replace(RED_TEAM, ' (red-team, ruled not security class)') }
  : { ...n, finding: REDACTED_FINDING, reason: leftOver(n.reason) ? n.reason.replace(/ Proof: .*? passes on both \(\d+ cases?\)\./, ` Proof: ${REDACTED_WORDS}.`).replace(/(leaking now\.).*$/, `$1 ${REDACTED_REASON}`) : REDACTED_REASON };

/**
 * A PR body line as the receipt checks read it: trimmed, with one leading `- ` or `* ` list bullet dropped, so a body that lists its
 * `Ruled note: …` lines as bullets carries them. The rest must still equal the rendered line word for word.
 */
export const bodyLineText = (line: string) => line.trim().replace(/^[-*][ \t]+/, '');
/** Whether `body` carries `line` as one whole line, bare or as a `- ` / `* ` list item (bodyLineText). */
export const bodyListsLine = (body: string, line: string) => body.split(/\r?\n/).some(b => bodyLineText(b) === line);

/** The one-line form finish prints after `RULED_NOTE: ` and the PR body carries after `Ruled note: `, from publicRuledNote. */
export const ruledNoteText = (note: RuledNote) => { const n = publicRuledNote(note); return `${n.finding} at ${n.head.slice(0, 12)} ruled by ${n.by}${n.relayed ? ` (relayed from ${n.relayed})` : ''} at ${n.at}: ${n.reason} (approval ${n.approval})`; };

/**
 * The /ship run this checkout's run record holds open (open, stopped, legacy or unreadable), with the line a refusal prints: its state,
 * beat_age and abandon command; none once the run finished or was abandoned (lib/ship-run-record.ts).
 */
export const openShipRun = (cwd: string) => openRun(readRunRecord(cwd));

/** Finish's and the plan's line for a ruled path: `RULED_EDIT: <path> (ruled at <head12> by <who>, approval <id>)`. */
export const ruledEditLine = (p: string, n: RuledNote) => `RULED_EDIT: ${p} (ruled at ${n.head.slice(0, 12)} by ${n.by}, approval ${n.approval})`;

/**
 * Which of `paths` an owner's `edit:<path>` ruling clears at `now` (a commit or tree; docs/ship-policy.md#ruled-edits): the ruling
 * names HEAD or an ancestor of it, both trees hold the path as one file under exactly this spelling with the same mode and bytes,
 * or neither holds it and a first-parent commit up to the ruled head deleted a file (or submodule) git held under exactly this spelling (a
 * deletion, and each side of a rename, which git's --no-renames diff splits into a deletion and an addition), and no first-parent
 * commit after the ruled head touches it. finish routes the cleared paths as RULED_EDIT and gstack-review-plan
 * leaves them out of the fix range (GST-3814), so both read a ruling the same way; `refused` names each ruled path that did not
 * clear, with why.
 */
export function ruledEdits(cwd: string, paths: readonly string[], now: string, edits: readonly RuledNote[]): { ruled: Map<string, RuledNote>; refused: string[] } {
  const git = (dir: string, args: string[]) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }); return { status: r.status, stdout: String(r.stdout ?? '') }; };
  const ancestor = (a: string, d: string) => git(cwd, ['merge-base', '--is-ancestor', a, d]).status === 0;
  const top = edits.length ? git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim() : '';
  const targetHead = edits.length && /^[0-9a-f]{40,64}$/i.test(now) && git(cwd, ['cat-file', '-t', now]).stdout.trim() === 'commit' ? now : 'HEAD';
  const entry = (tree: string, p: string) => { const ls = git(cwd, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', tree, '--', p]); const rows = ls.stdout.split('\0').filter(Boolean);
    return ls.status !== 0 || rows.length > 1 || rows.some(e => e.slice(e.indexOf('\t') + 1) !== p) ? null : rows[0] ?? ''; };
  const untouched = (head: string, p: string) => { const log = git(top, ['--literal-pathspecs', 'log', '--first-parent', '--format=%H', `${head}..${targetHead}`, '--', p]); return log.status === 0 && !log.stdout.trim(); };
  const deleted = (head: string, p: string) => { const log = git(top, ['--literal-pathspecs', 'log', '--no-show-signature', '--first-parent', '--no-renames', '--diff-filter=D', '-1', '--format=%H', head, '--', p]); const c = log.stdout.trim();
    return log.status === 0 && /^[0-9a-f]{40,64}$/.test(c) && entry(c, p) === '' && /^\d{6} (?:blob|commit) /.test(entry(`${c}^1`, p) ?? ''); };
  const refusal = (n: RuledNote, p: string) => {
    const h = n.head.slice(0, 12);
    if (!ancestor(n.head, targetHead)) return `ruled at ${h}, which is not HEAD or an ancestor of it`;
    const [at, cur] = [entry(n.head, p), entry(now, p)];
    if (at === null || cur === null) return `git ls-tree could not read it at ${at === null ? h : 'the tree finish routes'}`;
    if (!at && !cur && !(top && deleted(n.head, p))) return `no file at ${h} or in the tree finish routes, and no commit up to ${h} deleted a file git held under this spelling: a ruling covers a file git holds or deleted under exactly this spelling`;
    if (!at && cur) return `no file at ${h}, but the tree finish routes holds one: a ruling on a deletion never covers re-creating the file`;
    if (at && !cur) return `no file in the tree finish routes: a ruling on an edit never covers deleting the file; rule the deletion at the head that deleted it`;
    if (p.includes('\uFFFD')) return 'its spelling holds a replacement character (U+FFFD), so the file git changed may have another name';
    if (at !== cur) return `its mode or bytes differ from the ruled head ${n.head.slice(0, 12)}`;
    return top && untouched(n.head, p) ? '' : `a commit after ${n.head.slice(0, 12)} touches it, or git could not list them`;
  };
  const ruled = new Map<string, RuledNote>(), refused: string[] = [];
  for (const p of paths) {
    const why = edits.filter(n => n.finding === `edit:${p}`).map(n => [n, refusal(n, p)] as const);
    const ok = why.filter(([, w]) => !w).at(-1);
    if (ok) ruled.set(p, ok[0]); else if (why.length) refused.push(`${p} (${why.at(-1)![1]}; docs/ship-policy.md#ruled-edits)`);
  }
  return { ruled, refused };
}

/**
 * A ruled finding after its line moved (GST-4111, GSKI-1 #5): `finding`, a `path:line:category` fingerprint ruled at `from`, as the
 * fingerprint of the same line at `to`, where a later review raised it again. It maps only when `from` is `to` or an ancestor of it
 * and the diff between them on that one path leaves the ruled line itself untouched, so the line moved only because lines above it were
 * added or removed; the result keeps the identity (path, line, category) an unshifted ruling already matches. A finding with no
 * path:line, a security-class finding, a changed, deleted or renamed line, a binary file or a git failure gives null, so a different
 * finding in the same file, or the same finding on an edited line, still needs its own ruling.
 */
export function shiftedFinding(cwd: string, finding: string, from: string, to: string): string | null {
  const t = traceFinding(cwd, finding, from, to);
  return t === 'changed' ? null : t;
}

/** What became of a file between two commits: its changed hunks, 'deleted', or 'absent' at both. Two full commit ids never read differently, so one command asks git once. */
type FileMove = ReadonlyArray<{ start: number; removed: number; added: number }> | 'deleted' | 'absent';
const FILE_MOVES = new Map<string, FileMove>();

/** Null, and nothing kept, when `from` is not an ancestor of `to`, the file is binary or git fails. */
function fileMove(cwd: string, file: string, from: string, to: string): FileMove | null {
  const key = [cwd, from, to, file].join('\0'), had = FILE_MOVES.get(key);
  if (had) return had;
  const keep = (m: FileMove): FileMove => { if ([from, to].every(c => /^[0-9a-f]{40,64}$/.test(c))) FILE_MOVES.set(key, m); return m; };
  const git = (args: string[]) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }); return r.status === 0 ? String(r.stdout ?? '') : null; };
  if (git(['merge-base', '--is-ancestor', from, to]) === null) return null;
  if (git(['--literal-pathspecs', 'cat-file', '-e', `${to}:${file}`]) === null) {
    const listed = (rev: string) => git(['--literal-pathspecs', 'ls-tree', '-r', '--full-tree', '--name-only', rev, '--', file]);
    if (listed(to) !== '') return null;
    if (git(['--literal-pathspecs', 'cat-file', '-e', `${from}:${file}`]) !== null) return keep('deleted');
    return listed(from) === '' ? keep('absent') : null;
  }
  const diff = git(['--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', from, to, '--', file]);
  if (diff === null || /^Binary files /m.test(diff)) return null;
  return keep([...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm)].map(h => ({ start: Number(h[1]), removed: h[2] === undefined ? 1 : Number(h[2]), added: h[3] === undefined ? 1 : Number(h[3]) })));
}

/**
 * Where a `path:line:category` finding at `from` sits at `to`: its moved fingerprint; 'changed' only when git shows a commit in between
 * rewrote that line or deleted (or renamed away) its file; null when nothing can be shown (not an ancestor, a security-class finding, a
 * binary file, a git error), so a caller that needs proof of a change fails closed.
 */
export function traceFinding(cwd: string, finding: string, from: string, to: string): string | 'changed' | null {
  const m = /^(.+):([1-9]\d*):([^:\s]+)$/.exec(finding);
  if (!m || isSecurityFinding(finding)) return null;
  const [, file, at, category] = m as unknown as [string, string, string, string];
  const moved = fileMove(cwd, file, from, to), line = Number(at);
  if (!moved || moved === 'absent') return null;
  if (moved === 'deleted') return 'changed';
  let delta = 0;
  for (const { start, removed, added } of moved) {
    if (removed > 0 && line >= start && line < start + removed) return 'changed';
    if (removed > 0 ? start + removed <= line : start < line) delta += added - removed;
  }
  return `${file}:${line + delta}:${category}`;
}

/**
 * The open blockers a ruling covers after its line moved (shiftedFinding): each open blocker's fingerprint, at the commit of the newest
 * review-log row that holds it open, against every ruling on the same path and category whose head `onHead` accepts. One alias per
 * match, `{ finding: <the open fingerprint>, head: <the ruling's head> }`, for unruledOpenBlockers, with the line write prints.
 */
export function shiftedRulings(cwd: string, open: readonly unknown[], rows: readonly Record<string, any>[], notes: readonly RuledNote[], onHead: (head: string) => boolean): Array<{ finding: string; head: string; line: string }> {
  const out: Array<{ finding: string; head: string; line: string }> = [];
  for (const o of open) {
    const id = typeof o === 'string' ? o : (o as any)?.id, fp = typeof o === 'string' ? o : (o as any)?.fingerprint;
    const m = typeof id === 'string' && typeof fp === 'string' ? /^(.+):[1-9]\d*:([^:\s]+)$/.exec(fp) : null;
    if (!m) continue;
    const raisedAt = rows.filter(r => isAuthoritativeForChannel(r) && typeof r?.commit_full === 'string' && /^[0-9a-f]{40}$/.test(r.commit_full) && Array.isArray(r.findings)
      && r.findings.some((f: any) => f && f.action === 'open' && f.fingerprint === fp && rowFindingMatchesOpenId(r, f, id, fp))).at(-1)?.commit_full as string | undefined;
    const note = raisedAt && notes.find(n => n.finding !== fp && n.finding.startsWith(`${m[1]}:`) && n.finding.endsWith(`:${m[2]}`) && onHead(n.head) && shiftedFinding(cwd, n.finding, n.head, raisedAt) === fp);
    if (note) out.push({ finding: fp, head: note.head, line: `RULED_SHIFT: ${id} is ${note.finding} ruled at ${note.head.slice(0, 12)} (approval ${note.approval}); only lines above it changed by ${raisedAt!.slice(0, 12)}, so the ruling covers it` });
  }
  return out;
}
