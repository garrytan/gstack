/**
 * review-finding-closure: which blocking findings earlier reviews of this branch left open still have no recorded disposition at the
 * commit being shipped (docs/review-policy.md#what-closes-a-finding).
 *
 * Reads the branch's whole review log, and the own files of a pass that was never logged, and keeps each finding under its own id.
 * A new /ship run, a clean review that does not answer it, a lower severity, a note, a reworded category, a changed line or a fix trailer never closes one. What does: a later completed review that
 * records that id verified_closed (fixed, or no longer applies) with the evidence it checked, while the finding's files are unchanged
 * since; an owner ruling or gate disposition of that finding; or, below critical, a deferral of a file the PR does not touch.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Env } from './approval-record';
import { hasClosureEvidence, makeLazyOutsideDiff, readLedgerEvents } from './branch-review-starts';
import { keptPassFiles } from './kept-pass-files';
import { isAuthoritativeForChannel } from './lab-provenance';
import { FUTURE_CLOCK_SKEW_MS } from './review-convergence-types';
import { ledgerBlockers, rank, type MergedLine } from './review-ledger';
import { classifyFindingState, findingBlocks, findingId, hasGateTag, hydrateRowFindings, isOpenFinding, isRank4Severity } from './review-finding-state';
import { rowGateDisposed } from './review-scope';
import { checkStageTreeCarry } from './review-stage-carry';
import { traceFinding } from './ruled-notes';
import { spawnSync } from './spawn-sync';

type Row = Record<string, any>;
type OutsideDiff = ((path: string) => boolean) | undefined;

const LOCATED = /^(.+):([1-9]\d*):([^:\s]+)$/;
const SHA = /^[0-9a-f]{40,64}$/i;
const REVIEW_SKILLS = new Set(['review', 'review-fix-check', 'adversarial-review', 'codex-review', 'edge-case-audit']);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const findingsOf = (r: Row): Row[] => (Array.isArray(r.findings) ? r.findings.filter((f: unknown) => f && typeof f === 'object' && !Array.isArray(f)) : []);

/** The finding's identity across runs: its fingerprint, or its path, line and category. A ledger id repeats between runs, so it is only the last resort. */
function findingKey(f: Row): string {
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

export interface UnprovenFinding { finding: string; severity: string; summary: string; commit: string }
interface OpenFinding extends UnprovenFinding { gate: boolean; uncommitted: boolean; paths: string[]; closures: Array<{ key: string; row: Row }> }

export interface FindingClosureInput {
  reviewLog: string; branchId: string; stateRoot: string; head: string; tree: string; base: string; baseRef: string;
  isRuled: (finding: string, gate: boolean) => boolean;
  unlogged?: readonly Row[];
}

/** `named`: what the pass's own log rows list, when it was logged; only a blocker no row names is still held by its files alone. `known`: the open ids its round recorded, when its log row is gone or cannot be read. `claimsCritical`: such a row still counts an open critical. */
export interface UnloggedPass { pass_id?: string; out?: string; ledger?: string; merged?: string; head: string; tree: string; started_at: string; named?: readonly Row[]; known?: readonly string[]; claimsCritical?: boolean }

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

/** The blockers no row finding names, by the reader's id or, for a row that carries none, by exact file and line. Each row finding names one blocker; a blocker with no match stays open. */
function unnamedBlockers(named: readonly Row[], blockers: ReadonlyMap<string, string | null>): string[] {
  const left = new Set(named), clean = (p: string) => p.replace(/^\.\//, '');
  const take = (match: (f: Row) => boolean): boolean => { const f = [...left].find(match); return !!f && left.delete(f); };
  const byId = [...blockers.keys()].filter(id => !take(f => { const l = readerId(f); return l === id || l.endsWith(`/${id}`); }));
  return byId.filter(id => {
    const locus = clean(blockers.get(id) ?? '');
    return !locus || !take(f => { const at = LOCATED.exec(findingKey(f)); return !readerId(f) && (at ? `${clean(at[1]!)}:${at[2]}` : `${clean(text(f.path) || text(f.file))}:${f.line}`) === locus; });
  });
}

const ownRows = (rows: readonly Row[], p: { head: string; tree: string }): Row[] =>
  rows.filter(r => REVIEW_SKILLS.has(r.skill) && (text(r.commit_full).toLowerCase() === p.head || [r.tree, r.review_binding?.start_wtree].some(t => text(t).toLowerCase() === p.tree)));

/** Whether a row of this pass that lists no findings still says it left a critical one open. */
export const claimsOpenCritical = (rows: readonly Row[], p: { head: string; tree: string }): boolean =>
  ownRows(rows, p).some(r => !findingsOf(r).length && text(r.status).toLowerCase() !== 'clean' && [r.critical, r.critical_gaps, r.blocking_count].some(n => Number(n) > 0));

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
    try { blockers = new Map(ledgerBlockers(p.ledger ?? '').map(b => [b.id, b.locus])); } catch { unreadable.push(pass); }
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
    const ids = new Set(p.named ? unnamedBlockers(p.named, blockers ?? new Map()) : [...(blockers?.keys() ?? []), ...[...parsed].filter(([id, x]) => ((!blockers || !recorded.has(id)) && (rank(x.label) ?? 0) >= 4) || findingBlocks(x.f)).map(([id]) => id)]);
    const known = (p.known ?? []).filter(id => id && id !== '?::');
    if (p.claimsCritical && !ids.size && !known.length) known.push(`${pass}@${p.head.slice(0, 12)}/unlisted-critical`);
    if (!ids.size && !known.length) continue;
    rows.push({
      skill: 'review', via: 'ship', commit_full: p.head, tree: p.tree, timestamp: p.started_at,
      findings: [...known.map(id => ({ fingerprint: id, severity: 'CRITICAL', blocking: true, action: 'open' })), ...[...ids].map(id => {
        const { f = {}, text: raw = '', label = 'CRITICAL' } = parsed.get(id) ?? {};
        const own = text(f.path) && Number.isInteger(f.line) && text(f.category) ? `${text(f.path).replace(/^\.\//, '')}:${f.line}:${text(f.category)}` : '';
        const locus = blockers?.get(id);
        return {
          ...f, status: undefined, disposition: undefined, fingerprint: own || (locus ? `${locus}:${pass}/${id}` : `${pass}/${id}`),
          severity: blockers?.has(id) ? 'CRITICAL' : text(f.severity) || label, blocking: true, action: 'open',
          summary: text(f.summary) || raw.slice(0, 400),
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

/** An attempt that a retry of the same commit replaced: what it found is printed, never carried into the retry's briefs or the open list. */
export function replacedAttemptLines(records: ReadonlyArray<UnloggedPass & { superseded_attempts?: ReadonlyArray<{ pass_id?: string; out?: string; ledger?: string }> }>): string[] {
  return records.flatMap(r => (r.superseded_attempts ?? []).filter(a => a.ledger && a.ledger !== r.ledger).flatMap(a => {
    const { rows, unreadable } = unloggedPassFindings([{ head: r.head, tree: r.tree, started_at: r.started_at, ...a, merged: path.join(path.dirname(a.ledger!), 'merged.jsonl') }]);
    const ids = rows.flatMap(x => x.findings.map((f: Row) => f.fingerprint));
    const found = ids.length ? `blocking finding(s) ${ids.join(', ')}` : unreadable.length ? 'files that are missing or unreadable' : '';
    return found ? [`EARLIER_ATTEMPT_NOT_CARRIED: pass=${a.pass_id ?? 'unknown'} at ${r.head.slice(0, 12)} was replaced by a retry and left ${found}; no reviewer was handed them, so check them by hand`] : [];
  }));
}

const rowStart = (r: Row): number => Date.parse(text(r.review_binding?.started_at) || text(r.timestamp) || text(r.ts)) || 0;

const STANDALONE_REVIEWS = new Set(['review', 'codex-review', 'adversarial-review', 'edge-case-audit']);

/** The full commit a standalone row read; /codex logs a short one. */
function commitOf(cwd: string, r: Row): string {
  const named = text(r.commit_full) || text(r.commit);
  if (SHA.test(named) || !/^[0-9a-f]{4,64}$/i.test(named)) return named.toLowerCase();
  return String(spawnSync('git', ['rev-parse', '--verify', '--quiet', `${named}^{commit}`], { cwd, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').trim().toLowerCase() || named.toLowerCase();
}

/**
 * What a row /review or /codex logged outside /gstack-ship left open: the findings it lists, and one more when its counts or its gate say
 * it left a blocker it does not list open. /codex logs only a count and a gate. A finding with no file and line is named after its own
 * attempt, so a ruling on one attempt never settles the next.
 */
function standaloneFindings(r: Row): Row[] {
  const attempt = `${text(r.skill)}@${text(r.commit_full).slice(0, 12) || 'unknown'}-${createHash('sha256').update(JSON.stringify([r.review_binding?.started_at, r.timestamp, r.ts, r.gate, r.findings])).digest('hex').slice(0, 8)}`;
  const listed = findingsOf(r).map((f, i) => { const key = findingKey(f); return LOCATED.test(key) && !key.startsWith('?:') ? f : { ...f, fingerprint: `${attempt}/${i + 1}` }; });
  const serious = listed.filter(f => holdsOpen(f, undefined) || unsaidClose(f)).length;
  const count = typeof r.findings === 'number' ? r.findings : undefined, left = (count ?? 0) - (Number(r.findings_fixed) || 0);
  const critical = Math.max(0, ...[r.critical, r.critical_gaps, r.blocking_count].map(n => Number(n) || 0)) - serious;
  if (critical <= 0 && (serious || !(/^fail(?:ed)?$/i.test(text(r.gate)) && (count === undefined || left > 0)))) return listed;
  return [...listed, {
    fingerprint: attempt, severity: 'CRITICAL', blocking: true, action: 'open',
    summary: `a ${text(r.skill)} review logged ${left > 0 ? left : critical > 0 ? critical : 'an unknown number of'} unfixed blocking finding(s) here without listing them; read the code it read, or its saved output`,
  }];
}

type RowSource = Pick<FindingClosureInput, 'reviewLog' | 'branchId' | 'stateRoot'>;
export const readBranchShipRows = (cwd: string, env: Env, o: RowSource): Row[] => readRows(cwd, env, o, r => r.via === 'ship');

function readRows(cwd: string, env: Env, o: RowSource, keep: (r: Row) => boolean): Row[] {
  let log = '';
  try { log = fs.readFileSync(o.reviewLog, 'utf8'); } catch { return []; }
  return log.split('\n').flatMap(line => {
    let r: Row;
    try { r = JSON.parse(line); } catch { return []; }
    if (!r || typeof r !== 'object' || Array.isArray(r) || !keep(r) || !isAuthoritativeForChannel(r, env)) return [];
    const branch = (text(r.review_binding?.branch_id) || text(r.logged_branch_id)).toLowerCase();
    if (branch && branch !== o.branchId) return [];
    const h = r.status_source === 'derived' && !findingsOf(r).length ? hydrateRowFindings(r, { stateRoot: o.stateRoot, cwd, verifySha256: true }) : undefined;
    const read: Row = h?.ok ? { ...r, findings: h.findings, findings_from: r.findings_file } : r;
    if (r.via === 'ship') return [read];
    const own: Row = { ...read, commit_full: commitOf(cwd, r) };
    return [{ ...own, findings: standaloneFindings(own) }];
  });
}

/** A completed review of one committed tree, converged or not (it may have raised something else): what it says about a finding is about exactly that commit. */
function readsOneCommit(r: Row): boolean {
  const tree = text(r.tree).toLowerCase(), b = r.review_binding;
  return REVIEW_SKILLS.has(r.skill) && r.completed === true && (b?.state === 'verified' || b?.state === 'incomplete') && SHA.test(tree) && SHA.test(text(r.commit_full))
    && [b.start_wtree, b.end_wtree, r.wtree || tree].every(t => text(t).toLowerCase() === tree)
    && r.dirty !== true && Date.parse(text(r.timestamp) || text(r.ts)) <= Date.now() + FUTURE_CLOCK_SKEW_MS;
}

const pathsOf = (f: Row, key: string): string[] => [...new Set([text(f.path), text(f.file), text(f.cause?.path), LOCATED.exec(key)?.[1] ?? ''].map(p => p.replace(/^\.\//, '')).filter(p => p && p !== '?'))];

/** The row read content its commit does not hold, so the commit landing says nothing about what it found. */
const readUncommitted = (r: Row): boolean => r.dirty === true
  || [r.wtree, r.review_binding?.start_wtree, r.review_binding?.end_wtree].some(t => SHA.test(text(t)) && SHA.test(text(r.tree)) && text(t).toLowerCase() !== text(r.tree).toLowerCase());

/** Every blocking finding a review left open, with the later reviews that answered it, less those a gate or outside-the-diff disposition closed. Only a /gstack-ship review closes one: it has a dispatch record, and /review and /codex do not. */
function collectOpen(rows: readonly Row[], outsideDiff: OutsideDiff): OpenFinding[] {
  const open = new Map<string, OpenFinding>();
  for (const r of rows) {
    for (const f of findingsOf(r)) {
      const key = findingKey(f);
      if (!key) continue;
      const commit = text(r.commit_full).toLowerCase();
      if (unsaidClose(f) && (open.has(key) || !findingBlocks(f))) continue;
      if (holdsOpen(f, outsideDiff) || unsaidClose(f)) {
        open.set(key, { finding: key, severity: text(f.severity) || 'unclassified', summary: text(f.summary) || text(f.title), commit, gate: hasGateTag(f), uncommitted: readUncommitted(r), paths: pathsOf(f, key), closures: [] });
        continue;
      }
      if (r.via !== 'ship') continue;
      const state = classifyFindingState(f, { mode: 'disposition', outsideDiff });
      const held = open.get(key);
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
  const rows = readRows(cwd, env, o, r => r.via === 'ship' || STANDALONE_REVIEWS.has(text(r.skill)));
  for (const u of o.unlogged ?? []) {
    const later = rows.findIndex(r => rowStart(r) > rowStart(u));
    rows.splice(later < 0 ? rows.length : later, 0, u);
  }
  const open = collectOpen(rows, makeLazyOutsideDiff(cwd, o.base, env, o.head));
  const known = new Map<string, boolean>();
  const once = (key: string, read: () => boolean): boolean => { const had = known.get(key); if (had !== undefined) return had; const v = read(); known.set(key, v); return v; };
  const ok = (args: string[]) => once(args.join('\0'), () => spawnSync('git', args, { cwd, timeout: 30_000 }).status === 0);
  const carries = (tree: string) => once(`carry\0${tree}`, () => checkStageTreeCarry({ workdir: cwd, base: o.base, head: o.head, env, recordedTree: tree, expectedTree: o.tree, workdirClean: true }).ok);
  /** A row whose tree is not its commit's tree is damaged, so its answers prove nothing. */
  const namesItsTree = (r: Row) => once(`tree\0${text(r.commit_full)}\0${text(r.tree)}`, () => String(spawnSync('git', ['rev-parse', '--verify', '--quiet', `${text(r.commit_full)}^{tree}`], { cwd, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').trim().toLowerCase() === text(r.tree).toLowerCase());
  const isAncestor = (a: string, b: string) => SHA.test(a) && ok(['merge-base', '--is-ancestor', a, b]);
  /** The answer still holds at the commit being shipped: the finding's files are as that review read them, or everything since is what a review carries across. */
  const stillHolds = (x: OpenFinding, r: Row): boolean => {
    const at = text(r.commit_full).toLowerCase();
    const located = x.paths.length > 0 && x.paths.every(p => ok(['cat-file', '-e', `${x.commit}:${p}`]) || ok(['cat-file', '-e', `${at}:${p}`]));
    return (located && isAncestor(at, o.head) && ok(['diff', '--quiet', '--no-ext-diff', '--no-textconv', at, o.head, '--', ...x.paths.map(p => `:(top,literal)${p}`)]))
      || carries(text(r.tree).toLowerCase());
  };
  const answers = (x: OpenFinding, c: { key: string; row: Row }) => c.key === x.finding
    || (sameSpot(c.key, x.finding) && c.key === movedTo(cwd, x.finding, x.commit, text(c.row.commit_full).toLowerCase()));
  return open.filter(x => {
    if ((!x.uncommitted && isAncestor(x.commit, o.baseRef)) || (!x.gate && x.closures.some(c => answers(x, c) && namesItsTree(c.row) && stillHolds(x, c.row)))) return false;
    return !o.isRuled(x.finding, x.gate) && !o.isRuled(movedTo(cwd, x.finding, x.commit, o.head), x.gate);
  }).map(({ finding, severity, summary, commit }) => ({ finding, severity, summary, commit }));
}
