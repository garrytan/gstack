/**
 * review-finding-closure: which blocking findings earlier reviews of this branch left open still have no recorded disposition at the
 * commit being shipped (docs/review-policy.md#what-closes-a-finding).
 *
 * Reads the branch's whole review log, and the own files of a pass that was never logged, and keeps each finding under its own id. A new /ship run, a clean review that does not answer it, a
 * lower severity, a note, a reworded category, a changed line, a fix trailer or its author's own fixed row never closes one. What does: a
 * regression test recorded on both sides of the fix (lib/finding-proof.ts) that still holds at the commit being shipped; an owner ruling or
 * gate disposition of that finding; a reviewer's answer that confirms its fix and says why no test can show it, while the finding's files are unchanged since or
 * the PR no longer ships code; or, below critical, a deferral of a file the PR does not touch. An answer without that reason counts
 * only when gstack saved it before 2026-12-23T03:00Z, when the rule began. An earlier review whose open findings cannot be read any more is held as one finding of its own, so a lost file never reads as a clean review.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Env } from './approval-record';
import { hasClosureEvidence, makeLazyOutsideDiff, readLedgerEvents } from './branch-review-starts';
import { isFiledAsNote, statedCategory } from './finding-category';
import { FINDING_PROOF, provesFinding, type FindingProof, type ProofClaim } from './finding-proof';
import { keptPassFiles } from './kept-pass-files';
import { isAuthoritativeForChannel } from './lab-provenance';
import { inLetters } from './owner-hold-lift';
import { givesReason, READER_ANSWER, UNACCEPTED_ANSWER, unacceptedFindings } from './reader-answer';
import { FUTURE_CLOCK_SKEW_MS } from './review-convergence-types';
import { carriesEarlierId, ledgerBlockers, namedFingerprints, rank, type MergedLine } from './review-ledger';
import { classifyFindingState, findingBlocks, findingId, hasGateTag, hydrateRowFindings, isOpenFinding, isRank4Severity, mapSeverity } from './review-finding-state';
import { rowGateDisposed } from './review-scope';
import { checkStageTreeCarry, type CarryReads } from './review-stage-carry';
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

/** `disposition: "closed"` does not say how the finding was settled (fixed, ruled, or not this PR's), so it answers nothing. */
const unsaidClose = (f: Row): boolean => text(f.disposition).toLowerCase() === 'closed' && !hasGateTag(f);

/** A critical or blocking HIGH its author logged as fixed: only a reader's own answer confirms it. */
const awaitsConfirmation = (f: Row): boolean => findingBlocks(f) && !hasGateTag(f) && text(f.status).toLowerCase() !== 'verified_closed'
  && !['medium', 'low', 'advisory'].includes(mapSeverity(f.severity, f.severity_tier) ?? '')
  && [f.action, f.disposition, f.status].some(v => ['fixed', 'auto-fixed'].includes(text(v).toLowerCase()));

/** A note below critical that blocks only because its row names no category; a later row for the same id may supply one. */
const onlyLacksCategory = (f: Row): boolean => isFiledAsNote(f) && statedCategory(f) === '' && !isRank4Severity(f.severity) && !isRank4Severity(f.severity_tier)
  && !findingBlocks({ ...f, category: 'unspecified' });

/** `raised`: the code the finding was raised on. `test`: the recorded test that showed it closed at an earlier commit, to run again at this one. `several`: how many findings one review reported under this id, each of which needs its own failing case. `lapsed`: the left-over ruling that no longer covers it. `also`: the other ids it goes by at the commit asked about; `reader_id`: the id its reviewer gave it. */
export interface UnprovenFinding { finding: string; severity: string; summary: string; commit: string; gate?: true; raised?: { commit: string; tree: string; paths: string[] }; test?: { file: string; claim: ProofClaim }; several?: number; lapsed?: string; also?: string[]; reader_id?: string }
/** What a row that only counts its blockers left unlisted. The same review logged again with that many listed stands in for it; a review started after it was logged is another review, and does not. */
interface Unlisted { skill: string; commit: string; count: number; at: string }
interface OpenFinding extends Omit<UnprovenFinding, 'gate' | 'raised' | 'test' | 'several' | 'lapsed' | 'also'> { several: number; gate: boolean; byAuthor: boolean; claimed: boolean; loggedAs?: string; unnamed: boolean; committed: boolean; tree: string; paths: string[]; closures: Array<{ key: string; row: Row; said: Row }>; proofs: Row[]; unlisted?: Unlisted; reader?: string }

export interface FindingClosureInput {
  reviewLogs: readonly RowSource[]; stateRoot: string; branch: string; head: string; tree: string; base: string; baseRef: string;
  isRuled: (finding: string, gate: boolean) => boolean;
  unlogged?: readonly Row[];
  /** Findings a new log row calls verified_closed: each is held here as if its author had just fixed it, unless the log already holds it. */
  claimed?: readonly Row[];
  /** Called with each finding a recorded test closed. */
  onTested?: (finding: string, summary: string, proof: FindingProof) => void;
}

/** `named`: what the pass's own log rows list, when it was logged; only a blocker no row names is still held by its files alone. `known`: the open ids its round recorded, when its log row is gone or cannot be read. `claimsCritical`: such a row still counts an open critical. `earlier`: the findings named before this pass began. */
export interface UnloggedPass { pass_id?: string; out?: string; ledger?: string; merged?: string; head: string; tree: string; started_at: string; named?: readonly Row[]; earlier?: ReadonlySet<string>; known?: readonly string[]; claimsCritical?: boolean }

/** The pass with files that can be read: its own, else the copy saved when its replies were collected. */
function readableFiles(p: UnloggedPass, env: Env): UnloggedPass {
  try {
    if (ledgerBlockers(p.ledger ?? '').length || fs.existsSync(p.merged ?? '')) return p;
  } catch { /* fall back to the saved copy */ }
  return { ...p, ...keptPassFiles(p.ledger, env) };
}

const passName = (p: UnloggedPass): string => p.pass_id || path.basename(p.out ?? '') || p.head.slice(0, 12);

/** The id the review ledger gave the finding; a row built from the judged findings file carries it as `id`. */
const readerId = (f: Row): string => text(f.ledger_id) || (/#\d+$/.test(text(f.id)) ? text(f.id) : '');

/** On a blocker its author logged below the severity its review confirmed: the id that row gave it, or '' when the row is for another line. Only a reader's answer or the owner's ruling closes one. */
const LOWERED = Symbol('lowered');
const lowered = (f: Row): string | undefined => (f as { [LOWERED]?: string })[LOWERED];

/**
 * The blockers a pass's rows leave open: those no row finding names, by the reader's id or, for a row that carries none, by exact file and
 * line, and those whose row no longer blocks, each with the id that row gave it. Each row finding names one blocker.
 */
function unnamedBlockers(named: readonly Row[], blockers: ReadonlyMap<string, string | null>, earlier: ReadonlySet<string>, dirs: readonly string[]): Map<string, string | undefined> {
  const left = new Set(named), out = new Map<string, string | undefined>(), clean = (p: string) => p.replace(/^\.\//, '');
  const placeOf = (f: Row): string => { const at = LOCATED.exec(findingKey(f)); return at ? `${clean(at[1]!)}:${at[2]}` : `${clean(text(f.path) || text(f.file))}:${f.line}`; };
  const take = (id: string, locus: string, match: (f: Row) => boolean): boolean => {
    const found = [...left].filter(match), here = found.filter(f => placeOf(f) === locus), from = here.length ? here : found;
    const f = from.find(findingBlocks) ?? from[0];
    if (!f) return false;
    left.delete(f);
    if (!findingBlocks(f)) out.set(id, here.length || !locus ? findingKey(f) : '');
    return true;
  };
  const byId = [...blockers].filter(([id, at]) => !take(id, clean(at ?? ''), f => {
    const l = readerId(f);
    return (l === id || dirs.some(d => l === `${d}/${id}`)) && !carriesEarlierId(findingKey(f), l, at, earlier);
  }));
  for (const [id, at] of byId) {
    const locus = clean(at ?? '');
    if (!locus || !take(id, locus, f => (!readerId(f) || earlier.has(findingKey(f))) && placeOf(f) === locus)) out.set(id, undefined);
  }
  return out;
}

const ownRows = (rows: readonly Row[], p: { head: string; tree: string }): Row[] =>
  rows.filter(r => REVIEW_SKILLS.has(r.skill) && (text(r.commit_full).toLowerCase() === p.head || [r.tree, r.review_binding?.start_wtree].some(t => text(t).toLowerCase() === p.tree)));

/** Whether a row of this pass that lists no findings still says it left a critical one open. */
export const claimsOpenCritical = (rows: readonly Row[], p: { head: string; tree: string }): boolean =>
  ownRows(rows, p).some(r => !findingsOf(r).length && text(r.status).toLowerCase() !== 'clean' && [r.critical, r.critical_gaps, r.blocking_count].some(n => Number(n) > 0));

/** The findings that rows logged before `at` name. */
export const namedBefore = (rows: readonly Row[], at: string): Set<string> => namedFingerprints(rows.filter(r => rowStart(r) < Date.parse(at)));

/** What the log rows of the pass that read `p`'s tree list: 'no-row' when the log has none, undefined when one cannot be read in full. */
export function loggedFindingsOf(rows: readonly Row[], p: { head: string; tree: string }): Row[] | 'no-row' | undefined {
  const own = ownRows(rows, p);
  if (!own.length) return 'no-row';
  return own.every(r => Array.isArray(r.findings) && (r.status_source !== 'derived' || r.findings.length || r.findings_from)) ? own.flatMap(findingsOf) : undefined;
}

/**
 * The blocking findings that only a pass's own files hold, because the pass was never logged or its row leaves them out: one row per pass,
 * raised at the commit it read. A reader's id (`red-team#1`) repeats in every pass, so a finding is named by its path, line and category, or by its pass and id.
 * A finding whose reader the ledger never recorded, as when the run died between the two writes, is judged by its own label.
 * `unreadable` names each pass whose files are missing or damaged, whose findings are therefore unknown.
 */
export function unloggedPassFindings(passes: readonly UnloggedPass[], env: Env = process.env): { rows: Row[]; unreadable: string[] } {
  const rows: Row[] = [], unreadable: string[] = [];
  for (const found of passes) {
    const p = readableFiles(found, env), pass = passName(p);
    let blockers: Map<string, string | null> | undefined, merged = '';
    try {
      blockers = new Map(ledgerBlockers(p.ledger ?? '').map(b => [b.id, b.locus]));
    } catch { unreadable.push(pass); }
    try { merged = fs.readFileSync(p.merged ?? '', 'utf8'); } catch { if (blockers?.size) unreadable.push(pass); }
    const recorded = new Set(readLedgerEvents(p.ledger ?? '').flatMap(e => (e.event === 'output' && Array.isArray(e.ids) ? e.ids : [])));
    const lines = merged.split('\n').filter(l => l.trim()).flatMap(l => {
      let m: MergedLine | null = null;
      try { m = JSON.parse(l); } catch { /* reported below */ }
      if (typeof m?.id === 'string' && typeof m.raw === 'string') return [m];
      unreadable.push(pass);
      return [];
    });
    const parsed = new Map(lines.map(l => {
      let f: Row = {};
      try { f = JSON.parse(l.raw); } catch { /* a prose finding */ }
      return [l.id, { f: f && typeof f === 'object' ? f : {}, text: l.raw, label: l.label }] as const;
    }));
    const dir = path.basename(path.dirname(found.ledger ?? '')), unnamed = p.named && unnamedBlockers(p.named, blockers ?? new Map(), p.earlier ?? new Set(), [dir, pass]);
    const ids = new Set(unnamed ? unnamed.keys() : [...(blockers?.keys() ?? []), ...[...parsed].filter(([id, x]) => ((!blockers || !recorded.has(id)) && (rank(x.label) ?? 0) >= 4) || findingBlocks(x.f)).map(([id]) => id)]);
    const known = (p.known ?? []).filter(id => id && id !== '?::');
    if (p.claimsCritical && !ids.size && !known.length) known.push(`${pass}@${shortCommit(p.head)}/unlisted-critical`);
    if (!ids.size && !known.length) continue;
    rows.push({
      skill: 'review', via: 'ship', commit_full: p.head, tree: p.tree, timestamp: p.started_at,
      findings: [...known.map(id => ({ fingerprint: id, severity: 'CRITICAL', blocking: true, action: 'open' })), ...[...ids].map(id => {
        const { f = {}, text: raw = '', label = 'CRITICAL' } = parsed.get(id) ?? {};
        const own = text(f.path) && Number.isInteger(f.line) && text(f.category) ? `${text(f.path).replace(/^\.\//, '')}:${f.line}:${text(f.category)}` : '';
        const locus = blockers?.get(id), as = unnamed?.get(id);
        return {
          ...f, status: undefined, disposition: undefined, fingerprint: own || (locus ? `${locus}:${pass}/${id}` : `${pass}/${id}`),
          severity: blockers?.has(id) ? 'CRITICAL' : text(f.severity) || label, blocking: true, action: 'open',
          summary: text(f.summary) || raw.slice(0, 400), ...(as === undefined ? {} : { [LOWERED]: as }),
        };
      })],
    });
  }
  return { rows, unreadable: [...new Set(unreadable)].filter(x => !passes.some(p => p.named && passName(p) === x)) };
}

/** Every open blocker the stop and plan lines name, and each unlogged pass whose findings nobody can read. */
export function openBlockerList(summary: { unresolved_blockers: readonly string[]; open_by_id?: readonly string[]; unreadable_passes?: readonly string[] }): string[] {
  return [
    ...new Set([...summary.unresolved_blockers, ...(summary.open_by_id ?? [])]),
    ...(summary.unreadable_passes ?? []).map(p => `unknown (the files of unlogged pass ${p} are missing or unreadable)`),
  ];
}

/** Each line of a review log that is not a JSON object: it counts as no review, and nobody can tell what it recorded. */
export function unreadableLogLines(file: string): string[] {
  let log = '';
  try { log = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return log.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    try { const r = JSON.parse(line); if (r && typeof r === 'object' && !Array.isArray(r)) return []; } catch { /* reported */ }
    return [`EARLIER_UNREADABLE: line ${i + 1} of ${file} is not a JSON object, so it counts as no review and what it recorded is unknown; restore it if you can`];
  });
}

/** An attempt that a retry of the same commit replaced: what it found is printed, never carried into the retry's briefs or the open list. */
export function replacedAttemptLines(records: ReadonlyArray<UnloggedPass & { superseded_attempts?: ReadonlyArray<{ pass_id?: string; out?: string; ledger?: string }> }>): string[] {
  return records.flatMap(r => (r.superseded_attempts ?? []).filter(a => a.ledger && a.ledger !== r.ledger).flatMap(a => {
    const { rows, unreadable } = unloggedPassFindings([{ head: r.head, tree: r.tree, started_at: r.started_at, ...a, merged: path.join(path.dirname(a.ledger!), 'merged.jsonl') }]);
    const ids = rows.flatMap(x => x.findings.map((f: Row) => f.fingerprint));
    const found = ids.length ? `blocking finding(s) ${ids.join(', ')}` : unreadable.length ? 'files that are missing or unreadable' : '';
    return found ? [`EARLIER_ATTEMPT_NOT_CARRIED: pass=${a.pass_id ?? 'unknown'} at ${r.head.slice(0, 12)} was replaced by a retry and left ${found}; no reviewer was handed them, so check them by hand`] : [];
  }));
}

/** A commit as part of a finding's id. Seven characters, because ten or more digits in a row read as a phone number, and a ruling that names one is refused. */
const shortCommit = (commit: string): string => commit.slice(0, 7);

const rowStart = (r: Row): number => Date.parse(text(r.review_binding?.started_at) || text(r.timestamp) || text(r.ts)) || 0;

const lost = (finding: string, severity: string, summary: string) => [{ fingerprint: finding.replace(/\s/g, '-'), severity, summary, blocking: true, action: 'open' }];

/** A row's saved findings. Bytes that match the row's digest are read under today's rules whatever its counts say; unreadable ones stay open when the row counted any, or always when `uncounted`. */
function savedFindings(r: Row, stateRoot: string, cwd: string, uncounted: boolean): Row {
  const { status_source, findings_file, findings_sha256, session_kind } = r;
  const h = hydrateRowFindings(findings_sha256 ? { status_source, findings_file, findings_sha256, session_kind } : r, { stateRoot, cwd, verifySha256: true });
  if (h.ok) return { ...r, findings: h.findings, findings_from: findings_file };
  const critical = Number(r.critical_gaps) > 0, count = Math.max(Number(r.findings_open) || 0, Number(r.critical_gaps) || 0);
  if (!count && !uncounted) return r;
  const id = inLetters(createHash('sha256').update(JSON.stringify([findings_file, findings_sha256, r.timestamp, r.commit_full])).digest('hex').slice(0, 12));
  return { ...r, findings: lost(`unreadable-review:${id}`, critical ? 'CRITICAL' : 'HIGH', `a review left ${count || 'an unknown number of'} finding${count === 1 ? '' : 's'} open and its saved findings cannot be read (${path.basename(text(findings_file)) || 'no file'}: ${h.reason})`) };
}

/** Rows gstack writes itself from a saved reply or a test run. */
const ANSWERS = new Set([READER_ANSWER, UNACCEPTED_ANSWER, FINDING_PROOF]);
const STANDALONE_REVIEWS = new Set(['review', 'codex-review', 'adversarial-review', 'edge-case-audit']);

/** The full commit a standalone row read; /codex logs a short one. */
function commitOf(cwd: string, r: Row): string {
  const named = text(r.commit_full) || text(r.commit);
  if (SHA.test(named) || !/^[0-9a-f]{4,64}$/i.test(named)) return named.toLowerCase();
  return String(spawnSync('git', ['rev-parse', '--verify', '--quiet', `${named}^{commit}`], { cwd, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').trim().toLowerCase() || named.toLowerCase();
}

const UNLISTED = Symbol('unlisted');
/** On the row that stands for findings a log row calls verified_closed, whose own code nobody recorded. */
const CLAIMED = Symbol('claimed');
const unlistedIn = (f: Row): Unlisted | undefined => (f as { [UNLISTED]?: Unlisted })[UNLISTED];

/**
 * What a row /review or /codex logged outside /gstack-ship left open: the findings it lists, and one more when its counts or its gate say
 * it left a blocker it does not list open. /codex logs only a count and a gate. A finding with no file and line is named after its own
 * attempt, so a ruling on one attempt never settles the next.
 */
function standaloneFindings(r: Row, line: string): Row[] {
  const attempt = `${text(r.skill)}@${shortCommit(text(r.commit_full))}-${inLetters(createHash('sha256').update(line.trim()).digest('hex').slice(0, 8))}`;
  const listed = findingsOf(r).map((f, i) => { const key = findingKey(f); return LOCATED.test(key) && !key.startsWith('?:') ? f : { ...f, fingerprint: `${attempt}/${i + 1}` }; });
  const serious = listed.filter(f => holdsOpen(f, undefined) || unsaidClose(f)).length;
  const count = typeof r.findings === 'number' ? r.findings : undefined, left = (count ?? 0) - (Number(r.findings_fixed) || 0);
  const critical = Math.max(0, ...[r.critical, r.critical_gaps, r.blocking_count].map(n => Number(n) || 0)) - serious;
  const failed = /^fail(?:ed)?$/i.test(text(r.gate) || text(r.status)), saidFixed = failed && critical <= 0 && count !== undefined && left <= 0;
  if (critical <= 0 && (serious || !failed || listed.some(awaitsConfirmation))) return listed;
  const missing = left > 0 ? left : critical > 0 ? critical : 1;
  return [...listed, {
    fingerprint: attempt, severity: 'CRITICAL', blocking: true, action: 'open', [UNLISTED]: { skill: text(r.skill), commit: text(r.commit_full).toLowerCase(), count: missing, at: text(r.timestamp) || text(r.ts) } satisfies Unlisted,
    summary: saidFixed ? `a ${text(r.skill)} review failed here on serious finding(s) its row only says were fixed; log that review again (gstack-review-log without a new --start) with each one listed, then close each with a test`
      : `a ${text(r.skill)} review logged ${left > 0 ? left : critical > 0 ? critical : 'an unknown number of'} unfixed blocking finding(s) here without listing them; read the code it read, or its saved output, and log that review again (gstack-review-log without a new --start) with each one listed`,
  }];
}

/** `carried`: the log of a branch this one was recorded as continuing. */
type RowSource = { file: string; branchId: string; carried?: boolean };
export const readBranchShipRows = (cwd: string, env: Env, stateRoot: string, source: RowSource): Row[] => readRows(cwd, env, stateRoot, source, r => r.via === 'ship' || ANSWERS.has(r.skill));

function readRows(cwd: string, env: Env, stateRoot: string, source: RowSource, keep: (r: Row) => boolean): Row[] {
  let log = '';
  try { log = fs.readFileSync(source.file, 'utf8'); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? [] : [{ findings: lost(`unreadable-review-log:${path.basename(source.file)}`, 'CRITICAL', `the branch's review log cannot be read (${code})`) }];
  }
  return log.split('\n').flatMap(line => {
    let r: Row;
    try { r = JSON.parse(line); } catch { return []; }
    if (!r || typeof r !== 'object' || Array.isArray(r) || !keep(r) || !isAuthoritativeForChannel(r, env)) return [];
    const branch = (text(r.review_binding?.branch_id) || text(r.logged_branch_id)).toLowerCase(), standalone = r.via !== 'ship' && !ANSWERS.has(r.skill);
    if (branch && branch !== source.branchId && !(standalone && source.carried)) return [];
    if (r.skill === UNACCEPTED_ANSWER) return [{ ...r, findings: unacceptedFindings(r) }];
    const read = r.status_source === 'derived' && !findingsOf(r).length ? savedFindings(r, stateRoot, cwd, standalone) : r;
    if (!standalone) return [read];
    const own: Row = { ...read, commit_full: commitOf(cwd, r) };
    return [{ ...own, findings: standaloneFindings(own, line) }];
  });
}

/** The rows of every log this branch's history spans, oldest first: a recorded rename keeps the earlier branch's log. */
function readShipRows(cwd: string, env: Env, o: FindingClosureInput): Row[] {
  const rows = o.reviewLogs.flatMap(s => readRows(cwd, env, o.stateRoot, s, r => r.via === 'ship' || ANSWERS.has(r.skill) || STANDALONE_REVIEWS.has(text(r.skill))));
  return o.reviewLogs.length > 1 ? rows.sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0)) : rows;
}

/** A completed review of one committed tree, converged or not (it may have raised something else): what it says about a finding is about exactly that commit. */
function readsOneCommit(r: Row): boolean {
  const tree = text(r.tree).toLowerCase(), b = r.review_binding;
  return REVIEW_SKILLS.has(r.skill) && r.completed === true && (b?.state === 'verified' || b?.state === 'incomplete') && SHA.test(tree) && SHA.test(text(r.commit_full))
    && [b.start_wtree, b.end_wtree, r.wtree || tree].every(t => text(t).toLowerCase() === tree)
    && r.dirty !== true && Date.parse(text(r.timestamp) || text(r.ts)) <= Date.now() + FUTURE_CLOCK_SKEW_MS;
}

/** The review read exactly its commit, so the finding is about committed code; on uncommitted work the row's commit is only the one beneath it. */
const readsItsCommit = (r: Row): boolean => (text(r.wtree) ? text(r.wtree).toLowerCase() === text(r.tree).toLowerCase() : r.dirty !== true)
  && [r.review_binding?.start_wtree, r.review_binding?.end_wtree].every(t => !SHA.test(text(t)) || !SHA.test(text(r.tree)) || text(t).toLowerCase() === text(r.tree).toLowerCase());

const pathsOf = (f: Row, key: string): string[] => [...new Set([text(f.path), text(f.file), text(f.cause?.path), LOCATED.exec(key)?.[1] ?? ''].map(p => p.replace(/^\.\//, '')).filter(p => p && p !== '?'))];

/** The tree the review that wrote this row read; its commit may be the one its fixes made. */
const treeRead = (r: Row): string => [r.review_binding?.start_wtree, r.review_binding?.range_start_wtree, r.wtree, r.tree].map(t => text(t).toLowerCase()).find(t => SHA.test(t)) ?? '';

/** Every blocking finding a review left open, with the later reviews that answered it and the tests recorded for it, less those a gate or outside-the-diff disposition closed. Only a /gstack-ship review closes one: it has a dispatch record, and /review and /codex do not. */
function collectOpen(rows: readonly Row[], outsideDiff: OutsideDiff): OpenFinding[] {
  const open = new Map<string, OpenFinding>(), byLedger = new Map<string, string>();
  for (const r of rows) {
    if (r.skill === FINDING_PROOF) { for (const x of open.values()) if (r.finding === x.finding || r.finding === x.loggedAs) x.proofs.push(r); continue; }
    if (r.skill === UNACCEPTED_ANSWER) for (const x of open.values()) if (x.reader && x.reader === text(r.role)) open.delete(x.finding);
    const listed = findingsOf(r).filter(f => holdsOpen(f, undefined) && !unlistedIn(f)).length, began = text(r.review_binding?.started_at);
    for (const x of open.values()) if (listed && x.unlisted && (!began || Date.parse(began) <= Date.parse(x.unlisted.at)) && x.unlisted.skill === r.skill && x.unlisted.commit === text(r.commit_full).toLowerCase() && listed >= x.unlisted.count) open.delete(x.finding);
    const sharing = new Map<string, Set<string>>();
    for (const f of findingsOf(r)) {
      const key = findingKey(f);
      if (!key) continue;
      const commit = text(r.commit_full).toLowerCase(), held = open.get(key);
      if (r.skill === READER_ANSWER) { for (const x of open.values()) x.closures.push({ key: byLedger.get(text(f.ledger_id)) ?? key, row: r, said: f }); continue; }
      if (unsaidClose(f) && (held || !findingBlocks(f))) continue;
      if (text(f.ledger_id)) byLedger.set(text(f.ledger_id), key);
      const raised = holdsOpen(f, outsideDiff) || unsaidClose(f), byAuthor = !raised && awaitsConfirmation(f);
      // Two findings can carry one id, so the reviewer who answers it is shown what each of them said.
      const said = text(f.summary) || text(f.title), before = held && !held.claimed && !held.closures.length ? held.summary : '', summary = !before || said.includes(before) ? said : before.includes(said) ? before : `${before} Also reported there: ${said}`;
      if (held?.byAuthor && byAuthor) held.summary = summary || held.summary;
      if (raised || ((!held || held.claimed) && byAuthor)) {
        const severity = held && isRank4Severity(held.severity) ? held.severity : text(f.severity) || 'unclassified';
        const here = (sharing.get(key) ?? new Set<string>()).add(said);
        sharing.set(key, here);
        open.set(key, { finding: key, several: Math.max(here.size, held?.several ?? 1), severity, summary, commit, gate: hasGateTag(f) || !!held?.gate, byAuthor: byAuthor || lowered(f) !== undefined, claimed: CLAIMED in r, ...(lowered(f) ? { loggedAs: lowered(f) } : {}), ...(text(f.ledger_id).includes('/') ? { reader_id: text(f.ledger_id) } : {}), unnamed: onlyLacksCategory(f) && held?.unnamed !== false, committed: readsItsCommit(r), tree: treeRead(r), paths: pathsOf(f, key), closures: [], proofs: [], unlisted: unlistedIn(f), ...(f.unreadable === true ? { reader: text(r.role) } : {}) });
        continue;
      }
      if (r.via !== 'ship') continue;
      if (held?.unnamed && isFiledAsNote(f) && statedCategory(f) !== '' && !findingBlocks(f)) { open.delete(key); continue; }
      const state = classifyFindingState(f, { mode: 'disposition', outsideDiff });
      if (held && ((held.gate && hasGateTag(f) && (state.isClosed || rowGateDisposed(r, f))) || (state.isVerifiedOutsideDeferred && !isRank4Severity(held.severity)))) open.delete(key);
      else if (text(f.status).toLowerCase() === 'verified_closed' && state.isClosed && r.closing_rule === undefined && hasClosureEvidence(f, commit) && readsOneCommit(r)) {
        for (const x of open.values()) x.closures.push({ key, row: r, said: f });
      }
    }
  }
  return [...open.values()];
}

/** A row's own word that a finding is fixed or verified closed, taken as its author's claim. */
const asClaim = (f: Row): Row => ({ ...f, status: undefined, disposition: undefined, action: 'fixed' });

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

/** The lines of `file` at `to` that `line` at `from` became: the one it shifted to, or every line its rewrite put there. */
function linesAfter(cwd: string, file: string, line: number, from: string, to: string): [number, number] {
  const diff = String(spawnSync('git', ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', from, to, '--', file], { cwd, encoding: 'utf8', timeout: 30_000 }).stdout ?? '');
  let delta = 0;
  for (const h of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const [start, removed, put, added] = [Number(h[1]), Number(h[2] ?? 1), Number(h[3]), Number(h[4] ?? 1)];
    if (removed && line >= start && line < start + removed) return [put, put + Math.max(added, 1) - 1];
    if (removed ? start + removed <= line : start < line) delta += added - removed;
  }
  return [line + delta, line + delta];
}

/** The id the log already gives the finding a new row names by the line its fix moved it to: same reader id, file and category, on a line git shows that finding's line became. */
export function loggedAs(cwd: string, f: Row, rows: readonly Row[], head: string): string {
  const key = findingKey(f), id = readerId(f), at = LOCATED.exec(key);
  if (!id || !at) return key;
  for (const r of [...rows].reverse()) {
    const g = findingsOf(r).find(x => readerId(x) === id && sameSpot(findingKey(x), key));
    if (!g || !SHA.test(text(r.commit_full))) continue;
    const [first, last] = linesAfter(cwd, at[1]!, Number(LOCATED.exec(findingKey(g))![2]), text(r.commit_full), head);
    return Number(at[2]) >= first && Number(at[2]) <= last ? findingKey(g) : key;
  }
  return key;
}

/** The blocking findings a row calls verified_closed when no earlier row holds them: the claim is all there is of such a finding, so it counts as open. */
function closedOnFirstSight(cwd: string, rows: readonly Row[]): Row[] {
  const seen = new Set<string>();
  return rows.flatMap((r, i) => {
    if ([READER_ANSWER, UNACCEPTED_ANSWER, FINDING_PROOF].includes(r.skill)) return [];
    const listed = findingsOf(r), first = listed.filter(f => text(f.status).toLowerCase() === 'verified_closed' && awaitsConfirmation(asClaim(f)) && !seen.has(findingKey(f)) && !seen.has(loggedAs(cwd, f, rows.slice(0, i), text(r.commit_full).toLowerCase())));
    for (const f of listed) if (holdsOpen(f, undefined) || unsaidClose(f) || awaitsConfirmation(f)) seen.add(findingKey(f));
    return first.length ? [{ ...r, [CLAIMED]: true, findings: first.map(asClaim) }] : [];
  });
}

/** `answered`: the ids of findings a reviewer's answer closed or a recorded test closed, as raised and as their untouched line reads now. */
/** `tested`: the ids of `answered` that a recorded test closed. */
export interface FindingClosure { open: UnprovenFinding[]; answered: Set<string>; tested: Set<string> }

export function findingClosureAt(cwd: string, env: Env, o: FindingClosureInput): FindingClosure {
  const claimed = (o.claimed ?? []).map(asClaim);
  const rows = readShipRows(cwd, env, o);
  for (const u of o.unlogged ?? []) {
    const later = rows.findIndex(r => rowStart(r) > rowStart(u));
    rows.splice(later < 0 ? rows.length : later, 0, u);
  }
  const open = collectOpen([{ commit_full: o.head, tree: o.tree, [CLAIMED]: true, findings: claimed }, ...closedOnFirstSight(cwd, rows), ...rows], makeLazyOutsideDiff(cwd, o.base, env, o.head));
  const known = new Map<string, boolean>();
  const once = (key: string, read: () => boolean): boolean => { const had = known.get(key); if (had !== undefined) return had; const v = read(); known.set(key, v); return v; };
  const ok = (args: string[]) => once(args.join('\0'), () => spawnSync('git', args, { cwd, timeout: 30_000 }).status === 0);
  const reads: CarryReads = { git: new Map() };
  const carries = (tree: string) => once(`carry\0${tree}`, () => checkStageTreeCarry({ workdir: cwd, branch: o.branch, base: o.base, head: o.head, env, recordedTree: tree, expectedTree: o.tree, workdirClean: true }, reads).ok);
  const trees = new Map<string, string>();
  const treeOf = (commit: string): string => { const had = trees.get(commit) ?? String(spawnSync('git', ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`], { cwd, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').trim().toLowerCase(); trees.set(commit, had); return had; };
  /** A row whose tree is not its commit's tree is damaged, so its answers prove nothing. */
  const namesItsTree = (r: Row) => treeOf(text(r.commit_full)) === text(r.tree).toLowerCase();
  const isAncestor = (a: string, b: string) => SHA.test(a) && ok(['merge-base', '--is-ancestor', a, b]);
  /** The answer still holds at the commit being shipped: the finding's files are as that review read them, or everything since is what a review carries across. */
  const stillHolds = (x: OpenFinding, r: Row): boolean => {
    const at = text(r.commit_full).toLowerCase();
    const located = x.paths.length > 0 && x.paths.every(p => ok(['cat-file', '-e', `${x.commit}:${p}`]) || ok(['cat-file', '-e', `${at}:${p}`]));
    return (located && isAncestor(at, o.head) && ok(['diff', '--quiet', '--no-ext-diff', '--no-textconv', at, o.head, '--', ...x.paths.map(p => `:(top,literal)${p}`)]))
      || carries(text(r.tree).toLowerCase());
  };
  const at = (x: OpenFinding, commit: string) => (x.committed ? movedTo(cwd, x.finding, x.commit, commit) : x.finding);
  const answers = (x: OpenFinding, c: { key: string; row: Row }) => c.key === x.finding || c.key === x.loggedAs || (sameSpot(c.key, x.finding) && c.key === at(x, text(c.row.commit_full).toLowerCase()));
  const treeAt = new Map<string, string>();
  /** The code a finding was raised on: the tree its review read, and the newest commit of this branch that holds it. */
  const raisedOn = (x: OpenFinding): { commit: string; tree: string } => {
    if (!treeAt.size) for (const l of String(spawnSync('git', ['log', '-1000', '--format=%H %T', o.head], { cwd, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').split('\n')) { const [c, t] = l.split(' '); if (c && t && !treeAt.has(t)) treeAt.set(t, c); }
    const own = SHA.test(x.commit) ? treeOf(x.commit) : '';
    const tree = x.tree || own;
    return { commit: tree === own ? x.commit : treeAt.get(tree) ?? x.commit, tree };
  };
  const proofFor = (x: OpenFinding, claim: ProofClaim): Row | undefined => {
    if (x.gate || !x.proofs.length) return;
    const raised = raisedOn(x);
    return x.proofs.filter(p => (p.claim ?? 'fixed') === claim && p.test?.cases?.length >= x.several && provesFinding(p, raised) && namesItsTree({ commit_full: p.after.commit, tree: p.after.tree })).at(-1);
  };
  /** A test counts for the exact code it passed on; any later code runs it again. */
  const heldTree = (p: Row | undefined): boolean => !!p && text(p.after.tree).toLowerCase() === o.tree;
  /** A saved answer closes a finding only when it confirms a change to the code it was raised on and says why no test can show it; one gstack saved before it asked still counts. */
  const closes = (x: OpenFinding, c: OpenFinding['closures'][number]): boolean => givesReason(c.row, c.said) && (c.said.untestable === undefined || x.claimed || text(c.row.tree).toLowerCase() !== raisedOn(x).tree);
  let docsOnly: boolean | undefined;
  const shipsNoCode = () => (docsOnly ??= needsNoReader(cwd, o.base, o.head, undefined, undefined, undefined, env));
  const settled = new Set<string>(), byTest = new Set<string>();
  const left = open.filter(x => {
    if (x.committed && isAncestor(x.commit, o.baseRef)) return false;
    if (x.claimed && open.some(y => !y.claimed && answers(y, { key: x.finding, row: { commit_full: x.commit } }))) return false;
    const settle = (test = false) => { for (const id of [x.finding, at(x, o.head), ...(x.loggedAs ? [x.loggedAs] : [])]) { settled.add(id); if (test) byTest.add(id); } return false; };
    const tested = (claim: ProofClaim): boolean => { const p = proofFor(x, claim); if (!heldTree(p)) return false; o.onTested?.(x.finding, x.summary, p as FindingProof); return true; };
    if (tested('fixed') || tested('not-a-bug')) return settle(true);
    const answered = x.gate ? [] : x.closures.filter(c => closes(x, c) && (!x.byAuthor || c.row.skill === READER_ANSWER) && answers(x, c) && namesItsTree(c.row));
    if (answered.some(c => stillHolds(x, c.row)) || (answered.length && shipsNoCode())) return settle();
    return ![x.finding, at(x, o.head), ...(x.loggedAs ? [x.loggedAs] : [])].some(id => o.isRuled(id, x.gate));
  });
  for (const x of left) { settled.delete(x.finding); byTest.delete(x.finding); }
  return { open: left.map(x => {
    const stale = proofFor(x, 'fixed') ?? proofFor(x, 'not-a-bug'), also = [...new Set([at(x, o.head), ...(x.loggedAs ? [x.loggedAs] : [])])].filter(id => id !== x.finding);
    return {
      finding: x.finding, severity: x.severity, summary: x.summary, commit: x.commit, ...(also.length ? { also } : {}), ...(x.reader_id ? { reader_id: x.reader_id } : {}), ...(x.several > 1 ? { several: x.several } : {}), ...(x.gate ? { gate: true as const } : { raised: { ...raisedOn(x), paths: x.paths } }),
      ...(stale && !heldTree(stale) ? { test: { file: String(stale.test.file), claim: (stale.claim ?? 'fixed') as ProofClaim } } : {}),
    };
  }), answered: settled, tested: byTest };
}
