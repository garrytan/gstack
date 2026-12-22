/**
 * recorded-review: whether this branch's own records show that reviewers ran on what is being shipped. Kept out of
 * lib/review-eligibility.ts so the install-tree-safe review readers never pull the branch ledger or the depth planner.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchRoundsPath, lostReviewRulings, readBranchRoundLedger, readBranchRoundSummary } from './branch-review-rounds';
import { isAuthoritativeForChannel, isLabSession, stampToolProvenance } from './lab-provenance';
import { ambiguous, checkReviewSummary, git, mismatch, missing, parseBaseArgs, readReviewRows, resolveDefaultBase, resolveValidatedBase } from './review-eligibility';
import { lostReviewHint, lostReviewId, reviewIsGone } from './lost-review';
import { ledgerBlockers, readLedger } from './review-ledger';
import { rowTime } from './review-scope';
import { evaluateTaskContinuity } from './review-task-continuity';
import { checkStageTreeCarry } from './review-stage-carry';
import { isWorkdirClean } from './review-stages-validate';
import { needsNoReader, platformReceiptDepth, receiptReviewAtHead, REVIEWERS_NOT_REQUIRED, writeBase } from './ship-receipt-depth';
import { patchId } from './ship-receipt-patch';
import { BIN_DIR } from './script-invocation';
import { readRunRecord } from './ship-run-record';
import type { RiskClass } from './review-risk';
import { spawnSync } from './spawn-sync';

function hasLedgersInDir(dir: string): boolean {
  try {
    return (fs.readdirSync(dir, { recursive: true }) as string[]).some(p => path.basename(p) === 'review-ledger.jsonl');
  } catch {
    return false;
  }
}

/** `apart`: ledgers of Step 11 readers that answered after this run started, saved in another run directory, as when a second session resumed it. `lost`: passes whose ledger no longer shows what they found. `ruling`: how the owner ships without the first of those when nothing of it is left. `logBranch`: whose review log holds its rows, when it is not this branch's. */
interface RecordedRun { logBranch?: string; dir: string; since: string; tree: string; mergeBase?: string; apart: string[]; lost: string[]; ruling?: string }

/** What the pass directory `out` shows: its ledger's events, and its manifest's readers when it has one. */
function passFiles(out: string): { events: ReturnType<typeof readLedger>; readers?: { reader: string; state?: string; prompt_file?: string; output?: string }[] } {
  const [ledger, manifest] = ['review-ledger.jsonl', 'pass-manifest.json'].map(f => path.join(out, f)) as [string, string];
  return {
    events: fs.existsSync(ledger) ? readLedger(ledger) : [],
    ...(fs.existsSync(manifest) ? { readers: JSON.parse(fs.readFileSync(manifest, 'utf8')).readers } : {}),
  };
}

/** Whether a reviewer of the pass in `out` returned something. A pass whose files are gone counts: what it found can no longer be ruled out. */
function reviewersReturned(out: string): boolean {
  try {
    const { events, readers } = passFiles(out);
    return events.some(e => e.event === 'output') || (readers ? readers.some(r => r.state === 'collected') : !events.length);
  } catch { return true; }
}

/** Whether a reviewer answered in a pass on this branch's record that read `start`, so a later pass may begin there. */
export function reviewedUpTo(root: string, start: string, env = process.env): boolean {
  const loc = branchRoundsPath(root, env);
  return readBranchRoundLedger(loc.file, loc.branch, loc.slug).rounds.some(r => r.source === 'dispatch' && typeof r.out === 'string' && reviewersReturned(r.out)
    && spawnSync('git', ['merge-base', '--is-ancestor', start, r.head], { cwd: root, timeout: 30_000 }).status === 0);
}

/** Whether the reply saved in `file` is still there and says something. */
function savedReply(root: string, file?: string): boolean {
  try { return !!file && !!fs.readFileSync(path.resolve(root, file), 'utf8').trim(); } catch { return false; }
}

/**
 * Whether the pass in `out` lost its ledger, its manifest, or a reply the manifest says was collected: what it found, or which readers it
 * still owed, is unknown. A reader added with `pass --extras` (`prompt_file`) never writes a ledger event; its saved reply is its record.
 */
function ledgerLost(root: string, out: string): boolean {
  try {
    const { events, readers } = passFiles(out);
    if (!readers) return !events.length || events.some(e => e.event === 'rendered' && !!e.pass);
    return readers.some(r => (r.prompt_file ? r.state === 'collected' && !savedReply(root, r.output) : events.length ? r.state === 'collected' && !events.some(e => e.event === 'output' && e.reader === r.reader) : r.state !== 'planned'));
  } catch { return true; }
}

/** Whether the plan had no reviewer to send in any pass of the run in `dir`, only readers the caller added, so there is nothing to find there. */
function plannedNoReader(dir: string): boolean {
  try {
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).map(p => path.join(dir, p));
    const plans = files.filter(p => path.basename(p) === 'pass-manifest.json');
    return plans.length > 0 && !files.some(p => path.basename(p) === 'review-ledger.jsonl')
      && plans.every(p => { const readers = JSON.parse(fs.readFileSync(p, 'utf8')).readers; return Array.isArray(readers) && readers.every(r => r.prompt_file); });
  } catch { return false; }
}

/** Whether a targeted reader of the run in `dir` returned a review of `tree`: what a `--review-targeted` record claims. */
export function targetedReadRecorded(dir: string, tree: string): boolean {
  try {
    return (fs.readdirSync(dir, { recursive: true }) as string[]).filter(p => path.basename(p) === 'review-ledger.jsonl').some(p =>
      readLedger(path.join(dir, p)).some(e => e.event === 'output' && /^targeted(?:[/#]|$)/.test(String(e.reader)) && e.review === true && e.tree_ok !== false && String(e.tree).split(' ')[0] === tree));
  } catch { return false; }
}

/**
 * The newest review run gstack-review-dispatch recorded for this branch, found without the caller naming it. A run started and
 * dropped before any reviewer answered says nothing about the code, so it never makes an earlier finished review run again, and one
 * whose commit the base already holds read an earlier change that used this branch name, unless HEAD is still that commit. One whose
 * files are gone is left out once the owner rules that HEAD ships without it.
 */
function recordedReviewRun(root: string, base: string, env = process.env, branch?: string): RecordedRun | undefined {
  const loc = branchRoundsPath(root, env, branch);
  const ledger = readBranchRoundLedger(loc.file, loc.branch, loc.slug);
  const { ref } = writeBase(root, base);
  const landed = new Map<string, boolean>();
  const now = git(root, ['rev-parse', 'HEAD']);
  const onBase = (head = '') => landed.get(head) ?? landed.set(head, /^[0-9a-f]{40,64}$/.test(head) && head !== now && spawnSync('git', ['merge-base', '--is-ancestor', head, ref], { cwd: root, timeout: 30_000 }).status === 0).get(head)!;
  const at = (r: { out?: unknown; ledger?: string; started_at: string; head?: string; tree: string; wtree?: string; merge_base?: string }, review: boolean) =>
    (typeof r.out === 'string' && isAuthoritativeForChannel(r, env) && !((r.wtree ?? r.tree) === r.tree && onBase(r.head)) ? [{ out: r.out, ledger: r.ledger, dir: path.dirname(r.out), at: r.started_at, started_at: r.started_at, tree: r.tree, mergeBase: r.merge_base, review }] : []);
  let rulings: ReadonlySet<string> | undefined;
  const lostId = (r: Parameters<typeof reviewIsGone>[0]) => (reviewIsGone(r) ? lostReviewId(r, now) : undefined);
  const all = [
    ...ledger.rounds.filter(r => r.source === 'dispatch').flatMap(r => at(r, !r.voices_only)),
    ...(ledger.voice_slots ?? []).flatMap(r => at(r, false)),
  ].filter(r => { const id = lostId(r); return !(id && (rulings ??= lostReviewRulings(root, env, loc.branch)).has(id)) && !plannedNoReader(r.dir); }).sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  const reviews = all.filter(r => r.review);
  const latest = reviews.findLast(r => all.some(p => p.dir === r.dir && reviewersReturned(p.out))) ?? reviews.at(-1) ?? all.at(-1);
  if (!latest) return;
  const inRun = all.filter(r => r.dir === latest.dir);
  const apart = all.filter(r => !r.review && r.dir !== latest.dir && Date.parse(r.at) >= Date.parse(inRun[0]!.at) && reviewersReturned(r.out));
  const outs = (rs: typeof all) => [...new Set(rs.map(r => r.out))];
  const lost = [...inRun, ...apart].filter(r => ledgerLost(root, r.out)), gone = lost.map(lostId).find(Boolean);
  return { dir: latest.dir, since: inRun[0]!.at, tree: latest.tree, mergeBase: inRun[0]!.mergeBase,
    apart: outs(apart).map(out => path.join(out, 'review-ledger.jsonl')), lost: outs(lost),
    ...(gone ? { ruling: lostReviewHint(gone, now, loc.branch) } : {}) };
}

/** The run whose review covers this branch: its own newest, or, with none, that of the branch gstack-review-continuity proves it was renamed from unchanged. */
function coveringRun(root: string, base: string): RecordedRun | undefined {
  const own = recordedReviewRun(root, base);
  if (own) return own;
  const before = evaluateTaskContinuity(root, process.env, { base });
  if (before?.decision.review_action !== 'reuse_verified_review' || !before.predecessor_branch) return;
  const run = recordedReviewRun(root, base, process.env, before.predecessor_branch);
  return run && { ...run, logBranch: path.basename(branchRoundsPath(root, process.env, before.predecessor_branch).reviewLog, '-reviews.jsonl') };
}

/** The ledgers of the recorded run that covers this branch, for a caller that names what was read; undefined when this machine has no record of one. */
export function recordedRunLedgers(root: string, base: string): string[] | undefined {
  try {
    const run = coveringRun(root, base);
    return run && [...(fs.readdirSync(run.dir, { recursive: true }) as string[]).filter(p => path.basename(p) === 'review-ledger.jsonl').sort().map(p => path.join(run.dir, p)), ...run.apart];
  } catch { return []; }
}

/** Whether `head` ships on `base` exactly the patch the recorded run read at `tree`, as after a base merge carried its receipt. */
export function sameReviewedPatch(root: string, base: string, tree: string, head: string): boolean {
  const from = coveringRun(root, base)?.mergeBase;
  const read = from && patchId(root, from, tree, []);
  return typeof read === 'string' && !!read && read === patchId(root, git(root, ['merge-base', writeBase(root, base).ref, head]), head, []);
}

/** When the run in `dir` started, or the newest recorded one; undefined when the ledger holds none or cannot be read. */
function recordedSince(root: string, base: string, dir?: string): string | undefined {
  try {
    const recorded = coveringRun(root, base);
    return recorded && (!dir || sameDir(dir, recorded.dir)) ? recorded.since : undefined;
  } catch { return undefined; }
}

/** Whether `run` is the recorded run itself: then the branch's record also knows a rename, a docs-only cut or a platform review that came after it. */
function sameRecordedRun(root: string, base: string, run: string): boolean {
  try { const recorded = coveringRun(root, base); return !!recorded && sameDir(run, recorded.dir); } catch { return false; }
}

const real = (dir: string) => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };
const sameDir = (a: string, b: string) => real(a) === real(b);

/** When the run began, or when its review row was logged if that came first: a reply recorded after the row still answers the same tree. */
function reviewLogged(root: string, run: RecordedRun): string {
  const rows = readReviewRows(root, undefined, run.logBranch).filter(r => r.via === 'ship' && r.skill === 'review');
  if (rows.some(r => rowTime(r) >= Date.parse(run.since))) return run.since;
  const earlier = rows.filter(r => r.wtree === run.tree).sort((x, y) => rowTime(x) - rowTime(y)).at(-1);
  return earlier ? new Date(rowTime(earlier)).toISOString() : run.since;
}

/** Whether the tree a log row read is `head`'s, or `head` differs only by what a finished review carries across (stamps, plain docs, a base merge). */
function rowCoversHead(root: string, base: string, head: string, row: Record<string, any>): boolean {
  const tree = (rev: unknown) => (/^[0-9a-f]{40,64}$/.test(String(rev)) ? git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{tree}`]) : '');
  const expectedTree = tree(head);
  const read = [tree(row.commit_full), row.wtree].filter(t => typeof t === 'string' && t);
  return !!expectedTree && read.some(recordedTree => recordedTree === expectedTree
    || checkStageTreeCarry({ workdir: root, base, head, recordedTree, expectedTree, workdirClean: isWorkdirClean(root) }).ok);
}

/**
 * Whether HEAD ships code on `base` that the run never read: commits below where it started that this base lacks, as when a stacked
 * branch is retargeted. Code this base already holds, as after the parent was squash-merged, was read, and so was a commit
 * that ships the reviewed patch, plus the stamps, plain docs and base merges a finished review carries across.
 */
function readFromLaterBase(root: string, base: string, run: RecordedRun): boolean {
  const { ref } = writeBase(root, base);
  const now = git(root, ['merge-base', ref, 'HEAD']);
  if (!run.mergeBase || !now || now === run.mergeBase || git(root, ['rev-list', '--count', run.mergeBase, `^${now}`]) === '0') return false;
  const changed = (from: string) => {
    const r = spawnSync('git', ['diff', '--name-only', '--no-renames', '-z', from, run.mergeBase!], { cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : undefined;
  };
  const [below, differs] = [changed(git(root, ['merge-base', now, run.mergeBase])), changed(now)];
  if (below && differs && !below.some(p => differs.includes(p))) return false;
  const read = patchId(root, run.mergeBase, run.tree, []);
  if (typeof read !== 'string') return true;
  const expectedTree = git(root, ['rev-parse', 'HEAD^{tree}']);
  for (const line of git(root, ['log', '--first-parent', '--format=%H %T', `${now}..HEAD`]).split('\n')) {
    const [commit, recordedTree] = line.split(' ') as [string, string];
    if (recordedTree !== expectedTree && !checkStageTreeCarry({ workdir: root, base, head: 'HEAD', recordedTree, expectedTree, workdirClean: isWorkdirClean(root) }).ok) return true;
    if (read === patchId(root, git(root, ['merge-base', ref, commit]), commit, [])) return false;
  }
  return true;
}

/** Whether the recorded run read other code and its last pass left no blocker, so a later platform review or a docs-only cut answers for HEAD instead. */
function pastRunOutlived(root: string, run: RecordedRun): boolean {
  if (git(root, ['rev-parse', 'HEAD^{tree}']) === run.tree) return false;
  const branch = readBranchRoundSummary(root);
  if (!branch || branch.unresolved_blockers.length || branch.unlocated_blocking) return false;
  try {
    const ledgers = (fs.readdirSync(run.dir, { recursive: true }) as string[]).filter(p => path.basename(p) === 'review-ledger.jsonl');
    const passOf = (p: string) => Number(/^p(\d+)(?:-voices)?$/.exec(path.basename(path.dirname(p)))?.[1] ?? Infinity);
    const last = Math.max(...ledgers.map(passOf));
    return [...ledgers.filter(p => passOf(p) === last).map(p => path.join(run.dir, p)), ...run.apart].every(f => !ledgerBlockers(f).length);
  } catch { return false; }
}

/**
 * Why this branch's own records do not clear shipping; undefined when they do. A reviewer run counts only through the ledgers
 * gstack-review-dispatch wrote, read back at HEAD's tree: a review-log row or a count someone passes in is a claim, not a run.
 * With no recorded run, only the two cases where the review plan runs no reader clear: a docs diff, printed as not required and
 * never as passed, and a platform review that GitHub shows at HEAD. `checkedRun` names a run directory whose ledgers the caller already read; `carries` says whether a review of that tree still
 * covers HEAD by the caller's own evidence (a targeted read, a scoped review); `declared` are risk classes the caller raised the review with; `onSummary` gets the summary.
 */
export function recordedReviewProblem(root: string, base: string, o: { since?: string; platform?: boolean; args?: readonly string[]; declared?: readonly RiskClass[]; checkedRun?: string; carries?: (tree: string, run: string) => boolean; onSummary?: (summary: Record<string, any>) => void } = {}): string | undefined {
  let recorded: RecordedRun | undefined;
  try { recorded = coveringRun(root, base); } catch (e) { return `${ambiguous}: the branch's recorded review runs are unreadable (${(e as Error).message})`; }
  const args = ['--base', base, ...(o.args ?? [])];
  const head = git(root, ['rev-parse', 'HEAD']);
  const newestRow = () => readReviewRows(root).filter(r => r.via === 'ship' && r.skill === 'review').sort((x, y) => rowTime(x) - rowTime(y)).at(-1);
  const waysOut = 'restore those files, move the change to a new branch, or run /gstack-ship once with --depth-floor full, which plans reviewers for it';
  const notRequired = () => needsNoReader(root, base, head, undefined, undefined, o.declared);
  const platformRead = (row?: Record<string, any>) => row?.depth === 'platform' && rowCoversHead(root, base, head, row)
    && platformReceiptDepth(root, base, receiptReviewAtHead(root, base, BIN_DIR, head).depth, head, undefined, undefined, String(row.commit_full)).ok;
  if (recorded && readFromLaterBase(root, base, recorded)) return `${mismatch}: the recorded review started at ${recorded.mergeBase!.slice(0, 12)}, but on ${base} this branch also ships the commits before it, which no reviewer read; run the review step against ${base}`;
  if (recorded && !recorded.lost.length && !recorded.apart.length && o.checkedRun && sameDir(o.checkedRun, recorded.dir)) return;
  if (recorded) {
    const ruling = recorded.ruling ? `; ${recorded.ruling}` : '';
    let summary: Record<string, any> = {};
    const since = reviewLogged(root, recorded);
    const check = (...extra: string[]) => checkReviewSummary(root, ['--since', since, '--run', recorded.dir, ...recorded.apart.flatMap(f => ['--ledger', f]), ...(recorded.logBranch ? ['--log-branch', recorded.logBranch] : []), ...args, ...extra], undefined, s => { summary = s; });
    const problem = check();
    if (problem && !((o.carries?.(recorded.tree, recorded.dir) || finishedReviewedTree(root) === recorded.tree) && !check('--reviewed-tree', recorded.tree))) {
      if (recorded.lost.length) return notRequired() ? `${problem}\n${missing}: this docs-only change needs no reviewer, but files of an earlier review on this branch are gone (${recorded.lost.join(', ')}), so what it found is unknown; ${waysOut}${ruling}` : `${problem}${ruling}`;
      if (!pastRunOutlived(root, recorded)) return problem;
      if (o.platform || platformRead(newestRow())) return;
      if (!notRequired()) return problem;
      process.stderr.write(REVIEWERS_NOT_REQUIRED + '\n');
      return;
    }
    if (recorded.lost.length) return `${missing}: the reviewer ledger, pass-manifest.json or a saved reply in ${recorded.lost.join(', ')} is gone or cut short, so what the review found or still owed is unknown; restore it, or run the review step again in a new run directory${notRequired() ? `; for this docs-only change, ${waysOut}` : ''}${ruling}`;
    if (summary.review_complete !== true) return `${missing}: ${recorded.dir} holds no completed reviewer run; run the reviewers with gstack-review-dispatch, then log the pass`;
    o.onSummary?.(summary);
    return;
  }
  const latest = newestRow();
  const docsOnly = notRequired();
  if (!latest && !docsOnly) return `${missing}: no review is recorded for this branch; run the review step, then retry`;
  if (latest) {
    const since = o.since && rowTime(latest) >= Date.parse(o.since) ? o.since : new Date(rowTime(latest)).toISOString();
    const problem = checkReviewSummary(root, ['--since', since, '--no-ledger', ...args], undefined, o.onSummary);
    if (problem || o.platform) return problem;
  }
  if (docsOnly) {
    process.stderr.write(REVIEWERS_NOT_REQUIRED + '\n');
    return;
  }
  if (platformRead(latest)) return;
  return `${missing}: the review log has a review, but no reviewer run is recorded for it. Record replies you already have with gstack-review-dispatch (pass, then sent and collect for each); run a reviewer only when there is no reply for this code`;
}

interface FinishReviewContext {
  run?: string;
  since: string;
  base?: string;
  reviewed_tree?: string;
  head: string;
  head_tree: string;
}

function finishContextFile(root: string, env = process.env): string | null {
  const rel = git(root, ['rev-parse', '--git-path', isLabSession(env) ? 'gstack/review-finish.lab.json' : 'gstack/review-finish.json']);
  return rel ? path.resolve(root, rel) : null;
}

function readFinishReviewContext(root: string, env = process.env, head?: string, headTree?: string): FinishReviewContext | undefined {
  const names = isLabSession(env) ? ['gstack/review-finish.lab.json', 'gstack/review-finish.json'] : ['gstack/review-finish.json'];
  let fallback: FinishReviewContext | undefined;
  for (const name of names) {
    const rel = git(root, ['rev-parse', '--git-path', name]);
    const file = rel ? path.resolve(root, rel) : null;
    if (!file || !fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isAuthoritativeForChannel(raw, env) || typeof raw?.since !== 'string' || typeof raw?.head !== 'string' || typeof raw?.head_tree !== 'string') continue;
      if (head && headTree && raw.head === head && raw.head_tree === headTree) return raw;
      fallback ??= raw;
    } catch { /* ignore unreadable context */ }
  }
  return fallback;
}

/** The reviewed tree `finish` last carried to HEAD, or undefined when it did not finish this HEAD or the checkout changed since. */
function finishedReviewedTree(root: string): string | undefined {
  const [head, headTree] = [git(root, ['rev-parse', 'HEAD']), git(root, ['rev-parse', '--verify', 'HEAD^{tree}'])];
  const saved = readFinishReviewContext(root, process.env, head, headTree);
  return saved && saved.head === head && saved.head_tree === headTree && isWorkdirClean(root) ? saved.reviewed_tree : undefined;
}

export function saveFinishReviewContext(root: string, argv: readonly string[]): void {
  const flag = (key: string) => argv.includes(key) ? argv[argv.lastIndexOf(key) + 1] : undefined;
  const record = readRunRecord(root);
  const active = record.kind === 'record' && record.record.state === 'open' ? record.record : undefined;
  const phase = process.env.GSTACK_SHIP_PHASE_LOG;
  const phaseRun = phase ? path.resolve(path.dirname(phase), '../..') : undefined;
  const run = [flag('--review-run'), phaseRun].find(dir => dir && hasLedgersInDir(dir));
  const parsedBase = parseBaseArgs(argv, root);
  const baseArg = parsedBase.invalid === undefined ? parsedBase.base : undefined;
  const since = flag('--review-since') ?? active?.started_at ?? recordedSince(root, baseArg ?? resolveDefaultBase(root), run);
  if (!since && !run) return;
  const file = finishContextFile(root);
  const head = git(root, ['rev-parse', 'HEAD']);
  const headTree = git(root, ['rev-parse', '--verify', 'HEAD^{tree}']);
  if (!file || !since || !head || !headTree) return;
  const reviewedTree = flag('--reviewed-tree');
  const ctx: FinishReviewContext = {
    ...(run ? { run: path.basename(path.resolve(run)) } : active ? { run: active.run } : {}),
    since,
    ...(baseArg ? { base: baseArg } : {}),
    ...(reviewedTree && /^[0-9a-f]{40,64}$/.test(reviewedTree) ? { reviewed_tree: reviewedTree } : {}),
    head,
    head_tree: headTree,
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ ...ctx, ...stampToolProvenance(process.env) }) + '\n', { mode: 0o600 });
  } catch { /* non-fatal if git dir is read-only */ }
}

export function releaseReviewProblem(root: string, argv: readonly string[], allowReviewedTree = false): string | undefined {
  const flag = (key: string) => argv.includes(key) ? argv[argv.lastIndexOf(key) + 1] : undefined;
  if (!allowReviewedTree && argv.includes('--reviewed-tree')) return `${ambiguous}: --reviewed-tree is only valid on finish`;
  const parsedBase = parseBaseArgs(argv, root);
  if (parsedBase.invalid !== undefined) return `${ambiguous}: invalid --base ${JSON.stringify(parsedBase.invalid)}`;
  const record = readRunRecord(root);
  const active = record.kind === 'record' && record.record.state === 'open' ? record.record : undefined;
  const phase = process.env.GSTACK_SHIP_PHASE_LOG;
  const phaseRun = phase ? path.resolve(path.dirname(phase), '../..') : undefined;
  const run = [flag('--review-run'), phaseRun].find(dir => dir && hasLedgersInDir(dir));
  const head = git(root, ['rev-parse', 'HEAD']);
  const headTree = git(root, ['rev-parse', '--verify', 'HEAD^{tree}']);
  const saved = readFinishReviewContext(root, process.env, head, headTree);
  const runName = run ? path.basename(path.resolve(run)) : undefined;
  const savedMatchesRun = !!saved && (!runName || !saved.run || saved.run === runName);
  const savedMatchesHead = savedMatchesRun && !!head && saved.head === head && saved.head_tree === headTree && isWorkdirClean(root);
  const savedBase = savedMatchesHead ? resolveValidatedBase(root, saved?.base) : undefined;
  const base = parsedBase.base ?? savedBase ?? resolveDefaultBase(root);
  const since = flag('--review-since') ?? active?.started_at ?? (savedMatchesRun ? saved.since : undefined) ?? recordedSince(root, base, run);
  const reviewedTree = allowReviewedTree ? flag('--reviewed-tree') : (savedMatchesHead ? saved.reviewed_tree : undefined);
  const opts = [
    ...(argv.includes('--legacy-unique-proof') ? ['--legacy-unique-proof'] : []),
    ...(reviewedTree ? ['--reviewed-tree', reviewedTree] : []),
  ];
  if (run && (!since || (active && runName && runName !== active.run))) return ambiguous;
  let complete = false;
  const named = run ? checkReviewSummary(root, ['--base', base, '--since', since!, '--run', run, ...opts], undefined, s => { complete = s.review_complete === true; }) : undefined;
  const problem = named && !sameRecordedRun(root, base, run!) ? named : recordedReviewProblem(root, base, { since, args: opts, ...(run && complete ? { checkedRun: run } : {}) });
  return problem && (named ?? problem);
}
