/**
 * review-finding-closure: which blocking findings earlier reviews of this branch left open still have no recorded disposition at the
 * commit being shipped (docs/review-policy.md#what-closes-a-finding).
 *
 * Reads the branch's whole review log and keeps each finding under its own id. A new /ship run, a clean review that does not answer it, a
 * lower severity, a note, a reworded category, a changed line, a fix trailer or its author's own fixed row never closes one. What does: a later
 * reviewer that answers that id (lib/reader-answer.ts), or for a finding a review raised as open a completed row that records it verified_closed
 * with evidence, while the finding's files are unchanged since or the PR no longer ships code; an owner ruling or gate disposition of that finding; or, below critical, a deferral of a file the PR does not touch. An earlier
 * review whose open findings cannot be read any more is held as one finding of its own, so a lost file never reads as a clean review.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Env } from './approval-record';
import { makeLazyOutsideDiff } from './branch-review-starts';
import { isFiledAsNote, statedCategory } from './finding-category';
import { isAuthoritativeForChannel } from './lab-provenance';
import { READER_ANSWER } from './reader-answer';
import { classifyFindingState, findingBlocks, findingId, hasGateTag, hydrateRowFindings, isOpenFinding, isRank4Severity, mapSeverity } from './review-finding-state';
import { rowGateDisposed } from './review-scope';
import { checkStageTreeCarry } from './review-stage-carry';
import { traceFinding } from './ruled-notes';
import { needsNoReader } from './ship-receipt-depth';
import { spawnSync } from './spawn-sync';

type Row = Record<string, any>;
type OutsideDiff = ((path: string) => boolean) | undefined;

const LOCATED = /^(.+):([1-9]\d*):([^:\s]+)$/;
const SHA = /^[0-9a-f]{40,64}$/i;
const REVIEW_SKILLS = new Set(['review', 'review-fix-check', 'adversarial-review', 'codex-review', 'edge-case-audit']);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const findingsOf = (r: Row): Row[] => (Array.isArray(r.findings) ? r.findings.filter((f: unknown) => f && typeof f === 'object' && !Array.isArray(f)) : []);

/** The finding's identity across runs: its fingerprint, or its path, line and category. A ledger id repeats between runs, so it is only the last resort. */
export function findingKey(f: Row): string {
  const fp = text(f.fingerprint);
  if (fp && fp !== '?::') return fp;
  const { fingerprint: _f, ledger_id: _l, id: _i, ...located } = f;
  const at = findingId(located);
  return at && !at.startsWith('?:') ? at : findingId(f);
}

const holdsOpen = (f: Row, outsideDiff: OutsideDiff): boolean =>
  findingBlocks(f) && classifyFindingState(f, { mode: 'disposition', outsideDiff }).isOpen && isOpenFinding(f);

/** A critical or blocking HIGH its author logged as fixed: only a reader's own answer confirms it. */
const awaitsConfirmation = (f: Row): boolean => findingBlocks(f) && !hasGateTag(f) && text(f.status).toLowerCase() !== 'verified_closed'
  && !['medium', 'low', 'advisory'].includes(mapSeverity(f.severity, f.severity_tier) ?? '')
  && [f.action, f.disposition, f.status].some(v => ['fixed', 'auto-fixed'].includes(text(v).toLowerCase()));

/** A note below critical that blocks only because its row names no category; a later row for the same id may supply one. */
const onlyLacksCategory = (f: Row): boolean => isFiledAsNote(f) && statedCategory(f) === '' && !isRank4Severity(f.severity) && !isRank4Severity(f.severity_tier)
  && !findingBlocks({ ...f, category: 'unspecified' });

function hasClosureEvidence(f: Row, commit: string): boolean {
  const ev = f.evidence;
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false;
  const at = text(ev.revision_sha).toLowerCase();
  return (!at || at === commit) && ['reproducer_ref', 'reference', 'verification_receipt'].some(k => text(ev[k]) !== '');
}

export interface UnprovenFinding { finding: string; severity: string; summary: string; commit: string; gate?: true }
interface OpenFinding extends Omit<UnprovenFinding, 'gate'> { gate: boolean; byAuthor: boolean; unnamed: boolean; committed: boolean; paths: string[]; closures: Array<{ key: string; row: Row }> }

export interface FindingClosureInput {
  reviewLogs: ReadonlyArray<{ file: string; branchId: string }>; stateRoot: string; branch: string; head: string; tree: string; base: string; baseRef: string;
  isRuled: (finding: string, gate: boolean) => boolean;
  /** Findings a new log row calls verified_closed: each is held here as if its author had just fixed it, unless the log already holds it. */
  claimed?: readonly Row[];
}

const lost = (finding: string, severity: string, summary: string) => [{ fingerprint: finding.replace(/\s/g, '-'), severity, summary, blocking: true, action: 'open' }];

/** A row's saved findings. Bytes that match the row's digest are read under today's rules whatever its counts say; unreadable ones stay open when the row counted any. */
function savedFindings(r: Row, stateRoot: string, cwd: string): Row {
  const { status_source, findings_file, findings_sha256, session_kind } = r;
  const h = hydrateRowFindings(findings_sha256 ? { status_source, findings_file, findings_sha256, session_kind } : r, { stateRoot, cwd, verifySha256: true });
  if (h.ok) return { ...r, findings: h.findings, findings_from: findings_file };
  const critical = Number(r.critical_gaps) > 0, count = Math.max(Number(r.findings_open) || 0, Number(r.critical_gaps) || 0);
  if (!count) return r;
  const id = createHash('sha256').update(JSON.stringify([findings_file, findings_sha256, r.timestamp, r.commit_full])).digest('hex').slice(0, 12);
  return { ...r, findings: lost(`unreadable-review:${id}`, critical ? 'CRITICAL' : 'HIGH', `a review left ${count} finding${count === 1 ? '' : 's'} open and its saved findings cannot be read (${path.basename(text(findings_file)) || 'no file'}: ${h.reason})`) };
}

function readBranchShipRows(cwd: string, env: Env, stateRoot: string, source: { file: string; branchId: string }): Row[] {
  let log = '';
  try { log = fs.readFileSync(source.file, 'utf8'); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? [] : [{ findings: lost(`unreadable-review-log:${path.basename(source.file)}`, 'CRITICAL', `the branch's review log cannot be read (${code})`) }];
  }
  return log.split('\n').flatMap(line => {
    let r: Row;
    try { r = JSON.parse(line); } catch { return []; }
    if (!r || typeof r !== 'object' || Array.isArray(r) || (r.via !== 'ship' && r.skill !== READER_ANSWER) || !isAuthoritativeForChannel(r, env)) return [];
    const branch = (text(r.review_binding?.branch_id) || text(r.logged_branch_id)).toLowerCase();
    if (branch && branch !== source.branchId) return [];
    return [r.status_source === 'derived' && !findingsOf(r).length ? savedFindings(r, stateRoot, cwd) : r];
  });
}

/** The rows of every log this branch's history spans, oldest first: a recorded rename keeps the earlier branch's log. */
function readShipRows(cwd: string, env: Env, o: FindingClosureInput): Row[] {
  const rows = o.reviewLogs.flatMap(s => readBranchShipRows(cwd, env, o.stateRoot, s));
  return o.reviewLogs.length > 1 ? rows.sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0)) : rows;
}

/** A completed review of one committed tree, converged or not (it may have raised something else): what it says about a finding is about exactly that commit. */
function readsOneCommit(r: Row): boolean {
  const tree = text(r.tree).toLowerCase(), b = r.review_binding;
  return REVIEW_SKILLS.has(r.skill) && r.completed === true && (b?.state === 'verified' || b?.state === 'incomplete') && SHA.test(tree) && SHA.test(text(r.commit_full))
    && text(b.start_wtree).toLowerCase() === tree && text(b.end_wtree).toLowerCase() === tree;
}

/** The review read exactly its commit, so the finding is about committed code; on uncommitted work the row's commit is only the one beneath it. */
const readsItsCommit = (r: Row): boolean => (text(r.wtree) ? text(r.wtree).toLowerCase() === text(r.tree).toLowerCase() : r.dirty !== true);

const pathsOf = (f: Row, key: string): string[] => [...new Set([text(f.path), text(f.file), text(f.cause?.path), LOCATED.exec(key)?.[1] ?? ''].map(p => p.replace(/^\.\//, '')).filter(p => p && p !== '?'))];

/** Every blocking finding a review left open, with the later reviews that answered it, less those a gate or outside-the-diff disposition closed. */
function collectOpen(rows: readonly Row[], outsideDiff: OutsideDiff): OpenFinding[] {
  const open = new Map<string, OpenFinding>(), byLedger = new Map<string, string>();
  for (const r of rows) {
    for (const f of findingsOf(r)) {
      const key = findingKey(f);
      if (!key) continue;
      const commit = text(r.commit_full).toLowerCase(), held = open.get(key);
      if (r.skill === READER_ANSWER) { for (const x of open.values()) x.closures.push({ key: byLedger.get(text(f.ledger_id)) ?? key, row: r }); continue; }
      if (text(f.ledger_id)) byLedger.set(text(f.ledger_id), key);
      const raised = holdsOpen(f, outsideDiff), byAuthor = !raised && awaitsConfirmation(f);
      // Two findings can carry one id, so the reviewer who answers it is shown what each of them said.
      const said = text(f.summary) || text(f.title), before = held && !held.closures.length ? held.summary : '', summary = !before || said.includes(before) ? said : before.includes(said) ? before : `${before} Also reported there: ${said}`;
      if (held?.byAuthor && byAuthor) held.summary = summary || held.summary;
      if (raised || (!held && byAuthor)) {
        const severity = held && isRank4Severity(held.severity) ? held.severity : text(f.severity) || 'unclassified';
        open.set(key, { finding: key, severity, summary, commit, gate: hasGateTag(f) || !!held?.gate, byAuthor, unnamed: onlyLacksCategory(f) && held?.unnamed !== false, committed: readsItsCommit(r), paths: pathsOf(f, key), closures: [] });
        continue;
      }
      if (held?.unnamed && isFiledAsNote(f) && statedCategory(f) !== '' && !findingBlocks(f)) { open.delete(key); continue; }
      const state = classifyFindingState(f, { mode: 'disposition', outsideDiff });
      if (held && ((held.gate && hasGateTag(f) && (state.isClosed || rowGateDisposed(r, f))) || (state.isVerifiedOutsideDeferred && !isRank4Severity(held.severity)))) open.delete(key);
      else if (text(f.status).toLowerCase() === 'verified_closed' && state.isClosed && hasClosureEvidence(f, commit) && readsOneCommit(r)) {
        for (const x of open.values()) x.closures.push({ key, row: r });
      }
    }
  }
  return [...open.values()];
}

/** `finding` raised at `from`, as the fingerprint of the same untouched line at `to`; itself when it did not move or has no line. */
function movedTo(cwd: string, finding: string, from: string, to: string): string {
  const m = LOCATED.exec(finding);
  if (!m || !SHA.test(from) || !SHA.test(to) || from === to) return finding;
  const at = LOCATED.exec(traceFinding(cwd, `${m[1]}:${m[2]}:check`, from, to) ?? '');
  return at ? `${at[1]}:${at[2]}:${m[3]}` : finding;
}

/** Same path and category: the only ids a moved line of `a` can have. */
function sameSpot(a: string, b: string): boolean {
  const x = LOCATED.exec(a), y = LOCATED.exec(b);
  return !!x && !!y && x[1] === y[1] && x[3] === y[3];
}

export function blockingFindingsWithoutProof(cwd: string, env: Env, o: FindingClosureInput): UnprovenFinding[] {
  const claimed = (o.claimed ?? []).map(f => ({ ...f, status: undefined, disposition: undefined, action: 'fixed' }));
  const open = collectOpen([{ commit_full: o.head, tree: o.tree, findings: claimed }, ...readShipRows(cwd, env, o)], makeLazyOutsideDiff(cwd, o.base, env, o.head));
  const known = new Map<string, boolean>();
  const once = (key: string, read: () => boolean): boolean => { const had = known.get(key); if (had !== undefined) return had; const v = read(); known.set(key, v); return v; };
  const ok = (args: string[]) => once(args.join('\0'), () => spawnSync('git', args, { cwd, timeout: 30_000 }).status === 0);
  const carries = (tree: string) => once(`carry\0${tree}`, () => checkStageTreeCarry({ workdir: cwd, branch: o.branch, base: o.base, head: o.head, env, recordedTree: tree, expectedTree: o.tree, workdirClean: true }).ok);
  const isAncestor = (a: string, b: string) => SHA.test(a) && ok(['merge-base', '--is-ancestor', a, b]);
  /** The answer still holds at the commit being shipped: the finding's files are as that review read them, or everything since is what a review carries across. */
  const stillHolds = (x: OpenFinding, r: Row): boolean => {
    const at = text(r.commit_full).toLowerCase();
    const located = x.paths.length > 0 && x.paths.every(p => ok(['cat-file', '-e', `${x.commit}:${p}`]) || ok(['cat-file', '-e', `${at}:${p}`]));
    return (located && isAncestor(at, o.head) && ok(['diff', '--quiet', '--no-ext-diff', '--no-textconv', at, o.head, '--', ...x.paths.map(p => `:(top,literal)${p}`)]))
      || carries(text(r.tree).toLowerCase());
  };
  const at = (x: OpenFinding, commit: string) => (x.committed ? movedTo(cwd, x.finding, x.commit, commit) : x.finding);
  const answers = (x: OpenFinding, c: { key: string; row: Row }) => c.key === x.finding || (sameSpot(c.key, x.finding) && c.key === at(x, text(c.row.commit_full).toLowerCase()));
  let docsOnly: boolean | undefined;
  const shipsNoCode = () => (docsOnly ??= needsNoReader(cwd, o.base, o.head, undefined, undefined, undefined, env));
  return open.filter(x => {
    if (x.committed && isAncestor(x.commit, o.baseRef)) return false;
    const answered = x.gate ? [] : x.closures.filter(c => (!x.byAuthor || c.row.skill === READER_ANSWER) && answers(x, c));
    if (answered.some(c => stillHolds(x, c.row)) || (answered.length && shipsNoCode())) return false;
    return !o.isRuled(x.finding, x.gate) && !o.isRuled(at(x, o.head), x.gate);
  }).map(({ finding, severity, summary, commit, gate }) => ({ finding, severity, summary, commit, ...(gate ? { gate: true as const } : {}) }));
}
