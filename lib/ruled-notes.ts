/**
 * Owner-ruled notes (GST-1537, docs/ship-policy.md#ruled-notes): the owner's ruling that a review finding ships as a
 * disclosed note instead of a fix. A ruling is one approved gstack-approvals row (`gstack-approvals rule`), with scope
 * `ruled_note <finding fingerprint> <head>` and ask `ruled_note <finding fingerprint> at <head>: <reason>`, where head is the
 * full sha of the stop head the owner ruled at; the row's `by` is the ruler and its `recorded_at` the time. A review-log field
 * never makes one, so the lane that logged a finding cannot close it.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey, locate, readRecord, renderMode, repoVisibility, type ApprovalRow, type Env, type StoreLocation } from './approval-record';
import { isAuthoritativeForChannel } from './lab-provenance';
import { resolveStateRoot } from './state-root';
import { isSecurityFinding, REDACTED_FINDING, REDACTED_REASON } from './security-findings';
import { classifyFindingState, findingBlocks, findingId, isReopenedFinding } from './review-finding-state';
import { resolveRowFindingsIfDerived } from './row-findings';
import { rowFindingMatchesOpenId } from './review-ledger-id';
import { openRun, readRunRecord } from './ship-run-record';
import { spawnSync } from './spawn-sync';
import { sanitizeSlug } from './bin-context';

export interface RuledNote { finding: string; head: string; by: string; reason: string; at: string; approval: string; relayed?: string; not_security?: true; /** A test's note about a security finding, whatever name it goes by. */ security?: true; proof?: { file: string; logged: number; run: string } }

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
/**
 * The rulings as this repository's public text carries them: gstack-approvals rulings, finish's RULED_NOTE lines and the receipt's
 * ruled_notes all read them here, so all three agree. On a public or unknown-visibility repository a relayed ruling says it was
 * relayed from PRIVATE_REF, an id in its ruler or reason reads PRIVATE_REF too, and the approval record's row keeps them (CAPY-1 qm#3938).
 */
export const repoRuledNotes = (notes: RuledNote[], cwd: string, env: Env = process.env, target?: string): RuledNote[] =>
  !notes.some(n => n.relayed || INTERNAL_ID.test(`${n.by} ${n.reason}`)) || renderMode(repoVisibility(cwd, env, target), false) === 'full' ? notes
    : notes.map(n => ({ ...n, by: redactInternalIds(n.by), reason: redactInternalIds(n.reason), ...(n.relayed ? { relayed: PRIVATE_REF } : {}) }));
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

/** Who a ruling a test made names, where a person's names the person. */
export const BY_TEST = 'a test';
/** The source of a ruling a test made (lib/fix-proof.ts): the test's file, how many lines the review log had when it ran, an id its rows share, and whether the finding is about security. */
export const proofSource = (file: string, logged: number, run: string, secure = false) => `test:${encodeURIComponent(file)}@${logged} run:${run}${secure ? ' security' : ''}`;
const proofOf = (source: readonly string[]): RuledNote['proof'] => {
  const m = /^test:([^:@]*)@(\d+) run:(\w+)/.exec(source.join(' '));
  try { return m ? { file: decodeURIComponent(m[1]!), logged: Number(m[2]), run: m[3]! } : undefined; } catch { return undefined; }
};
/** How runners join a suite's name and a test's. */
export const NESTED = / [>›] /;
/**
 * `text` with the test a runner prints as `name` declared as `mark` instead. Nothing when no code declares it, or when the name stands anywhere
 * else in the code: that can be the test's input, and a renamed input tests something else.
 */
export function markTest(text: string, name: string, mark: string): string | undefined {
  const spelled = name.split(NESTED).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), own = spelled.pop()!;
  const code = text.split('\n').map(l => /^\s*(?:\/\/|#|\*)/.test(l) ? ' '.repeat(l.length) : l).join('\n');
  if (!spelled.every(suite => new RegExp(`["'\`]${suite}["'\`]|\\b(?:class|mod|func|describe|context) ${suite}\\b`).test(code))) return undefined;
  const declared = [...code.matchAll(new RegExp(`(\\b(?:it|test|specify|example|scenario|Run)(?:\\.\\w+)*(?:\\(.*\\))?(?:\\s*\\(\\s*| +)(["'\`]))${own}\\2|(\\b(?:def|func|fun|fn|function|void)\\s+)${own}\\b`, 'g'))];
  const at = declared[0], start = at && at.index + (at[1] ?? at[3])!.length, length = name.split(NESTED).at(-1)!.length;
  const uses = [...code.matchAll(new RegExp(at?.[3] ? `\\b${own}\\b` : `(["'\`])${own}\\1`, 'g'))];
  return start === undefined || declared.length > 1 || uses.length > 1 ? undefined : text.slice(0, start) + mark + text.slice(start + length);
}
/**
 * Whether a ruling still speaks for `head`. A person's does. A test's does while its file is unchanged, since CI runs that test there. Nobody
 * can tell from its text whether a changed one still runs, so its author proves the fix again.
 */
export function rulingHolds(cwd: string, n: Pick<RuledNote, 'head' | 'proof'>, head: string): boolean {
  if (!n.proof || n.head === head) return true;
  const [then, now] = [n.head, head].map(at => { const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${at}:${n.proof!.file}`], { cwd, encoding: 'utf8', timeout: 30_000 }); return r.status === 0 ? String(r.stdout).trim() : ''; });
  return !!then && then === now;
}

/** The approved ruling rows, one per finding and head (the newest wins). */
export function ruledNotes(rows: readonly ApprovalRow[]): RuledNote[] {
  const byFinding = new Map<string, RuledNote>();
  for (const r of rows) {
    const scope = SCOPE.exec(r.scope), ask = ASK.exec(r.ask);
    if (r.outcome !== 'approved' || !scope || !ask || ask[1] !== scope[1] || ask[2] !== scope[2] || isGstackActor(r.by)) continue;
    // Only a person lets an edit go unread; a test never does.
    if (scope[1]!.startsWith('edit:') && r.by === BY_TEST) continue;
    const finding = scope[1]!, head = scope[2]!, key = `${finding} ${head}`;
    byFinding.delete(key);
    const source = r.source.split(' ');
    const relayed = source.find(t => t.startsWith('relayed:'))?.slice('relayed:'.length);
    const notSecurity = source.includes('not-security') && isRedTeamOnlyFinding(finding);
    const proof = proofOf(source);
    byFinding.set(key, { finding, head, by: r.by, reason: ask[3]!, at: r.recorded_at, approval: r.id, ...(proof ? { proof } : {}), ...(proof && source.includes('security') ? { security: true as const } : {}), ...(relayed && OWNER_REF.test(relayed) ? { relayed } : {}), ...(notSecurity ? { not_security: true as const } : {}) });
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
  return 'code' in loc ? [] : rulingsAt(loc, env, cwd);
}

/** The lines of the review log a record's branch writes to. */
export function reviewLogLines(loc: StoreLocation, env: Env = process.env): string[] {
  try { return fs.readFileSync(path.join(resolveStateRoot(env), 'projects', loc.slug, `${sanitizeSlug(loc.branch.replace(/\//g, '-')) || 'unknown'}-reviews.jsonl`), 'utf8').split('\n').filter(l => l.trim()); } catch { return []; }
}

interface LoggedReview { line: number; at: number; failed: boolean; findings: Array<Record<string, any>> }
/** The reviews a record's branch logged, with the findings a row keeps in a file of its own. */
function branchRows(loc: StoreLocation, env: Env, cwd: string, lines = reviewLogLines(loc, env)): LoggedReview[] {
  const stateRoot = resolveStateRoot(env), branchId = createHash('sha256').update(loc.branch).digest('hex');
  return lines.flatMap((l, line) => {
    let row: Record<string, any>;
    try { row = JSON.parse(l); } catch { return []; }
    // Two branches can share a log file, so a row of the other one is not this branch's.
    const branch = row?.review_binding?.branch_id ?? row?.logged_branch_id;
    if (!row || typeof row !== 'object' || !isAuthoritativeForChannel(row, env) || (typeof branch === 'string' && branch.toLowerCase() !== branchId)) return [];
    const read = resolveRowFindingsIfDerived(row, { stateRoot, cwd }), begun = row.review_binding?.started_at, listed: unknown[] = Array.isArray(read.row.findings) ? read.row.findings : [];
    return [{ line, at: Math.max(Date.parse(row.timestamp), begun === undefined ? -Infinity : Date.parse(begun)), failed: read.failed && typeof row.findings !== 'number', findings: listed.filter(f => f && typeof f === 'object') as Array<Record<string, any>> }];
  });
}

/** What says two findings are the same one: their fingerprint, or their place in the code and category. One with no place (`?::`) is like no other. */
const sameAs = (f: Record<string, any>) => [f.fingerprint, findingId({ ...f, fingerprint: undefined, id: undefined, ledger_id: undefined })].filter((n): n is string => typeof n === 'string' && !!n.trim() && !n.trim().startsWith('?:')).map(n => n.trim());
/** Every name a check may know a finding by. */
const namesOf = (f: Record<string, any>) => [...sameAs(f), ...idsOf(f)];
const idsOf = (f: Record<string, any>) => [f.id, f.ledger_id].filter((id): id is string => typeof id === 'string' && !!id.trim()).map(id => id.trim());
const reopens = (f: Record<string, any>) => { const s = classifyFindingState(f, { mode: 'disposition' }); return s.isReopened || s.isReg; };
/** Whether a row says a serious finding is open. A row that reopens one, or gives no severity, says so too. */
const saysOpen = (f: Record<string, any>) => (findingBlocks(f) || reopens(f) || (f.severity === undefined && f.blocking !== false)) && classifyFindingState(f, { mode: 'disposition' }).isOpen;
/**
 * What a proof of `asked` (one name, or several of one finding after commas) closes: every open finding with its fingerprint or place, and the
 * `prints` other checks know those by. Each has to be asked for (`missing` holds the others), since one test then covers them all. `apart` holds
 * the findings that names of different ones, or an ID two of them have, stand for: each needs its own proof. It is empty when a check could take
 * the proof for another finding's too. `logged` is how many lines of the review log this answer read.
 */
export function provenAs(loc: StoreLocation, asked: string, env: Env = process.env, cwd = process.cwd()): { prints: string[]; closes: string[]; missing: string[]; logged: number; secure: boolean; apart?: string[] } {
  const lines = reviewLogLines(loc, env), none = { prints: [], closes: [], missing: [], logged: lines.length, secure: false };
  const all = branchRows(loc, env, cwd, lines).flatMap(r => r.findings), has = (names: string[], n: string) => fingerprintAliases(n).some(a => names.includes(a));
  const idOf = (f: Record<string, any>) => String(f.ledger_id ?? f.id ?? findingId(f)), closed = (f: Record<string, any>) => classifyFindingState(f, { mode: 'disposition' }).isClosed;
  const named = all.some(f => has(namesOf(f), asked)) ? [asked] : asked.split(',');
  const found = named.map(n => { const same = all.filter(f => has(sameAs(f), n)); return same.length ? same : all.filter(f => namesOf(f).includes(n)); }), group = new Set(found[0]!.slice(0, 1));
  // A row that only has an ID, or reopens a finding, can stand for one of these without repeating its place.
  const joins = (f: Record<string, any>, g: Record<string, any>) => sameAs(g).some(n => has(sameAs(f), n)) || (saysOpen(g) && (!sameAs(g).length || reopens(g)) && idsOf(g).some(id => idsOf(f).includes(id)));
  for (const f of group) for (const g of all) if (joins(f, g)) group.add(g);
  if (found.flat().some(f => !group.has(f)) || (named.length > 1 && found.some(l => !l.length))) return { ...none, apart: [...new Set([...found.flat().map(f => sameAs(f)[0] ?? findingId(f)), ...named.filter((n, i) => n && !found[i]!.length)])] };
  const open = [...group].filter(f => saysOpen(f) && !all.slice(all.indexOf(f) + 1).some(g => idOf(g) === idOf(f) && group.has(g) && closed(g)));
  const closes = [...new Set(open.map(idOf))], one = closes.length === 1 && open.some(f => named.some(n => has(namesOf(f), n)));
  const prints = [...(open.length ? open : group)].flatMap(f => [findingId(f), ...sameAs(f).slice(0, 1)]).filter(Boolean);
  if (all.some(f => !group.has(f) && prints.some(p => has(namesOf(f), p)))) return { ...none, apart: [] };
  const secure = [...group].some(f => isSecurityFinding(f) || sameAs(f).some(isSecurityFinding));
  return { ...none, secure, prints: [...new Set(prints.length ? prints : named)], closes, missing: one ? [] : closes.filter(id => !named.includes(id)) };
}

/** A finding's file and category, whatever line it is on by now. */
const placeKey = (id: string) => id.replace(/:[1-9]\d*:([^:\s]+)$/, ':$1');
/**
 * A record's rulings. One a test made ends when a later review raises the finding again, also on another line of that file: that reader saw
 * what the test doesn't. A later review whose findings can't be read ends it too. A row's place in the log shows it is later when its time doesn't.
 */
export function rulingsAt(loc: StoreLocation, env: Env = process.env, cwd = process.cwd()): RuledNote[] {
  const notes = ruledNotes(readRecord(loc).rows.filter(r => isAuthoritativeForChannel(r, env)));
  if (!notes.some(n => n.proof)) return notes;
  const rows = branchRows(loc, env, cwd);
  const raised = (n: RuledNote) => {
    const place = fingerprintAliases(n.finding).map(placeKey), of = (f: Record<string, any>) => namesOf(f).map(placeKey);
    const keys = [...place, ...rows.filter(r => r.line < n.proof!.logged).flatMap(r => r.findings).filter(f => of(f).some(k => place.includes(k))).flatMap(idsOf)];
    return rows.some(r => (r.line >= n.proof!.logged || r.at > Date.parse(n.at)) && (r.failed || r.findings.some(f => saysOpen(f) && of(f).some(k => keys.includes(k)))));
  };
  // One proof can stand under several names, and ends under all of them at once.
  const run = (n: RuledNote) => JSON.stringify([n.head, n.proof]), ended = new Set(notes.filter(n => n.proof && raised(n)).map(run));
  return notes.filter(n => !n.proof || !ended.has(run(n)));
}

/**
 * The ruling as public text may carry it: a security-class finding's fingerprint and reason stay in the approval record (GST-3076).
 * A red-team finding the owner ruled not security class (gstack-evals #380: a statistics fix) shows its location and reason,
 * written without the `:red-team` fingerprint tail the public-text guards refuse.
 */
export const publicRuledNote = (n: RuledNote): RuledNote => n.security ? { ...n, finding: REDACTED_FINDING, reason: REDACTED_REASON } : !isSecurityFinding(n.finding) ? n
  : n.not_security && isRedTeamOnlyFinding(n.finding) ? { ...n, finding: n.finding.replace(RED_TEAM, ' (red-team, ruled not security class)') }
  : { ...n, finding: REDACTED_FINDING, reason: REDACTED_REASON };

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

/**
 * Where a `path:line:category` finding at `from` sits at `to`: its moved fingerprint; 'changed' only when git shows a commit in between
 * rewrote that line or deleted (or renamed away) its file; null when nothing can be shown (not an ancestor, a security-class finding, a
 * binary file, a git error), so a caller that needs proof of a change fails closed.
 */
export function traceFinding(cwd: string, finding: string, from: string, to: string): string | 'changed' | null {
  const m = /^(.+):([1-9]\d*):([^:\s]+)$/.exec(finding);
  if (!m || isSecurityFinding(finding)) return null;
  const [, file, at, category] = m as unknown as [string, string, string, string];
  const git = (args: string[]) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }); return r.status === 0 ? String(r.stdout ?? '') : null; };
  if (git(['merge-base', '--is-ancestor', from, to]) === null) return null;
  if (git(['--literal-pathspecs', 'cat-file', '-e', `${to}:${file}`]) === null) {
    const gone = git(['--literal-pathspecs', 'ls-tree', '-r', '--full-tree', '--name-only', to, '--', file]) === '';
    return gone && git(['--literal-pathspecs', 'cat-file', '-e', `${from}:${file}`]) !== null ? 'changed' : null;
  }
  const diff = git(['--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', from, to, '--', file]);
  if (diff === null || /^Binary files /m.test(diff)) return null;
  const line = Number(at);
  let delta = 0;
  for (const h of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm)) {
    const start = Number(h[1]), removed = h[2] === undefined ? 1 : Number(h[2]), added = h[3] === undefined ? 1 : Number(h[3]);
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
