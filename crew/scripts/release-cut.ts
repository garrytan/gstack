#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * release-cut: tag the newest green commit on main as v<VERSION>, publish a
 * GitHub Release whose notes list that span's CHANGELOG changes (release-notes.ts), and
 * fast-forward refs/heads/stable to it (crew/docs/release-cut.md). Run by
 * .github/workflows/weekly-release.yml ("Stable release") every day at 14:00
 * UTC with --daily (the daily check, crew/scripts/release-cadence.ts: an important
 * change after 24 h, a forced cut at 7 days, the regular cut on Monday and
 * Thursday) and by hand (--ref <sha on main> for a hotfix). Dry runs print the
 * plan and change nothing.
 *
 *   bun crew/scripts/release-cut.ts --repo owner/name [--ref <sha>] [--security <reason> | --regression <reason>] [--benchmark-waiver <why the HOLD is accepted>] [--daily [--fragments-dir <dir>]] [--dry-run]
 *     [--summary <file>] [--required-check <name>] [--backstop-check <name>] [--notes-ref <ref>]
 *
 * The checkout needs origin's full history (fetch-depth 0). Green, for a
 * commit on main's first-parent history, means: its required check run
 * succeeded (--required-check, default free-tests: the status main requires),
 * it was gated (see below), every check run on it has completed and none
 * failed, and the trains notes ref (--notes-ref, default
 * refs/notes/gstack-trains) holds no active freeze. The newest such commit in
 * the window (7 days, 200 first-parent commits) is the candidate; a commit
 * with a check run still going is skipped, not waited for. Check runs this
 * workflow produced itself (CUT_WORKFLOW: the jobs of a workflow run whose path
 * is that file; a job's id is its check run's id) are set aside, running or
 * finished: a cut lands its own job on main's head, the commit it may cut.
 * Check runs from NEVER_GATING_WORKFLOWS (workflows whose own header says they
 * never block: the nightly Windows free suite, the weekly mutation report,
 * the marathon evals and the eval sweep) are set aside
 * the same way.
 * Matching by job, not check suite, keeps check runs other workflows create
 * through the API, which GitHub files under any github-actions suite on the
 * commit. When the workflow runs cannot be read, nothing is set aside.
 *
 * Gated means one of three kinds of evidence. Either the backstop check run
 * (--backstop-check, default main-backstop) succeeded: evals-main-backstop.yml
 * publishes it, success only when a green train record covers the tree or the
 * backstop gated it green, neutral when main moved past the push before it was
 * gated. Or a train record in the notes ref (kind train, state green, merging
 * or merged) lists the commit's sha or its tree in merged[]: those entries are
 * the main commits `gstack-ship-queue verify --train` confirmed, so a neutral
 * or absent backstop run on such a commit is not held against it, and the
 * CANDIDATE line says "gated by train <nonce>". Or a GREEN release record
 * (kind release, crew/lib/release-gate.ts) names the commit: "gated by release gate
 * run <id>". A red backstop run stays red either way. A commit with none of
 * these is not green. A RED release record keeps only its own commit out.
 *
 * stable moves only forward: a candidate behind the current stable is refused
 * (REFUSED non-fast-forward), as is a tag v<VERSION> that already names another
 * commit. A cut that stopped half-way (tag and stable pushed, release not
 * created) is finished by the next run; a completed cut reports NOTHING_NEW
 * and exits 0.
 *
 * The floor: stable moves at most once per FLOOR_HOURS (72). The last move is
 * the annotated v<VERSION> tag pointing at stable, or its GitHub Release's
 * publish time when that is later; a cut inside the floor is REFUSED_FLOOR
 * with NEXT_ALLOWED. A stable without that tag was moved by something else: the
 * floor, the exceptions, the daily check and the notes then count from the
 * newest published release behind it, so whatever reached stable unreleased is
 * part of the next release; with no such release it is FLOOR_UNKNOWN. A
 * scheduled run (GITHUB_EVENT_NAME=schedule) gets SCHEDULED_GRACE_HOURS (3) of
 * slack for cron start jitter; nothing else does. Finishing a half-done cut is
 * not a new move. Two exceptions pass the floor, each with --ref and one per
 * cut: a security cut (--security <reason>, where the reason names a GHSA, CVE
 * or #<n> that verifySecurity ties to the commits being released) and a
 * regression cut (--regression <reason>, where the reason names a
 * regression-labelled #<n> a released commit references and the earlier stable
 * release v<X> it worked in; see verifyRegression). Only a security cut passes
 * FLOOR_UNKNOWN. The reason and its evidence go into the tag message and the
 * notes, and a retry recovers them from the tag.
 *
 * Right before it pushes stable, a cut publishes the STABLE_CHECK check run on
 * the commit it releases, for a branch rule that lets only this job move stable
 * (crew/docs/release-cut.md#who-can-move-stable).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from '../../lib/spawn-sync';
import { FLOOR_HOURS, IMPORTANT_FLOOR_HOURS, SCHEDULED_GRACE_HOURS, decideDaily, importantChanges, type DailyDecision, type ImportantChange, type Trigger } from './release-cadence';
import { KIND_LABEL, NOTES_CAP, changeSources, changelogEntries, compareVersions, releaseKind, releaseName, releaseNotes, resolveRepoName } from './release-notes';
import { bucketClass } from '../../lib/ci-gate';
import { headCheckRows, type AsideRuns } from '../../lib/ci-head-checks';
import { BENCHMARK, benchmarkGate, benchmarkStatus, readRecords, waiverFromTag, type BenchmarkStatus, type Records } from '../lib/release-benchmark';

export { FLOOR_HOURS, SCHEDULED_GRACE_HOURS };
export { NOTES_CAP, changelogEntries, compareVersions, releaseKind, releaseName, releaseNotes };

export type Gh = (args: string[]) => { status: number | null; stdout: string; stderr: string };
export type Git = (args: string[]) => { ok: boolean; out: string };

export const REQUIRED_CHECK = 'free-tests';
export const BACKSTOP_CHECK = 'main-backstop';
export const NOTES_REF = 'refs/notes/gstack-trains';
export const CUT_WORKFLOW = '.github/workflows/weekly-release.yml';
/** The release gate reads the runs it starts and publishes the verdict as main-backstop: a run on another commit, or on a case Stable fails too, says nothing about this one. */
const GATE_WORKFLOW = '.github/workflows/evals.yml';
/**
 * Workflows documented as never gating, each in its own header: their check runs are set aside like the cut's own, matched the same way.
 * crew/test/release-cut.test.ts checks every entry exists, never runs on pull requests or pushes, and says so in its header.
 */
export const NEVER_GATING_WORKFLOWS: readonly string[] = [
  '.github/workflows/windows-free-tests.yml', // nightly Windows suite; minimal support never blocks (docs/support-tiers.md)
  '.github/workflows/mutation-report.yml', // weekly report-only mutation trial; not a required check
  '.github/workflows/evals-marathon.yml', // non-blocking marathon lane; a red run reports through its own issue
  '.github/workflows/eval-sweep.yml', // weekly diagnostic sweep: no verdict, no pass-rate history
];
/**
 * Retired non-blocking workflows whose files were deleted, kept here so historical check runs on recent commits
 * in the 7-day scan window or hotfix pins stay set aside. crew/test/release-cut.test.ts checks none exist on disk.
 */
export const RETIRED_NEVER_GATING_WORKFLOWS: readonly string[] = [
  '.github/workflows/trunk-flaky-tests.yml', // retired detection-only Trunk JUnit uploader; historical runs never gated a release
];
/** The check run a cut publishes on the commit it is about to push to stable. No workflow job may have this name: its own check run would pass for it (test/weekly-release-workflow.test.ts). */
export const STABLE_CHECK = 'stable-release';
const NOTES_LOCAL = 'refs/notes/gstack-trains-release';
const RED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
export const WINDOW_DAYS = 7;
export const WINDOW_COMMITS = 200;
const HOUR = 3_600_000;

export const runGh: Gh = (args) => {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.error ? String(r.error) : r.stderr ?? '' };
};
export const gitIn = (cwd: string): Git => (args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? { ok: true, out: (r.stdout ?? '').replace(/\n$/, '') } : { ok: false, out: (r.stderr || String(r.error ?? '')).trim() };
};

function parseJson<T>(r: { status: number | null; stdout: string }): T | null {
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout) as T; } catch { return null; }
}

/** Green names what gated the commit: the backstop check's name, or `train <nonce>`. Pending means a check run on it is still going. */
export type Verdict = { green: true; via: string } | { green: false; why: string; pending: boolean };
interface CheckRun { id?: number; name: string; status: string; conclusion: string | null; check_suite?: { id?: number } }

/** Main commits a green, merging or merged train record lists in merged[], by sha and by tree, each naming the train; `release` and `red` map a commit the release gate passed or failed to its run, `attempts` a passed one to the attempt of that run it read, and `existing` a passed one to the cases that also fail on the stable commit it was compared with, and to failed ones since removed (crew/lib/release-gate.ts). */
export interface TrainEvidence { bySha: Map<string, string>; byTree: Map<string, string>; release?: Map<string, string>; attempts?: Map<string, number>; red?: Map<string, string>; existing?: Map<string, KnownProblems> }
export interface KnownProblems { stable: string | null; failing: string[]; removed: string[] }
export interface GateOptions { requiredCheck?: string; backstopCheck?: string; evidence?: TrainEvidence; stable?: string | null; treeOf?: (sha: string) => string | null }

/**
 * Why a commit is not releasable, or green and through which evidence. Red and running checks also come from CI at the commit as the
 * merge queue reads it (lib/ci-head-checks.ts), so a failed check whose rerun attempt created no jobs, or a workflow run that failed
 * before any job, is red here too (GST-2252).
 */
export function gateVerdict(gh: Gh, repo: string, sha: string, o: GateOptions = {}): Verdict {
  const required = o.requiredCheck ?? REQUIRED_CHECK;
  const backstop = o.backstopCheck ?? BACKSTOP_CHECK;
  const redGate = o.evidence?.red?.get(sha);
  if (redGate) return { green: false, why: `release gate run ${redGate} is red`, pending: false };
  const known = o.evidence?.existing?.get(sha);
  if (known?.failing.length && o.stable !== undefined && o.stable !== sha && o.stable !== known.stable) {
    return { green: false, why: `its failing cases (${known.failing.join(', ')}) were compared with ${known.stable?.slice(0, 12) ?? 'no stable'}, and stable has moved since; the gate of the next commit compares them again`, pending: false };
  }
  const paged = parseJson<unknown>(gh(['api', '--paginate', '--slurp', `repos/${repo}/commits/${sha}/check-runs?per_page=100`]));
  if (!paged) return { green: false, why: 'cannot read its check runs', pending: false };
  const pages = (Array.isArray(paged) ? paged : [paged]) as Array<{ check_runs?: CheckRun[] }>;
  let runs = pages.flatMap(p => p.check_runs ?? []);
  const setAside = (): AsideRuns => {
    const wf = parseJson<unknown>(gh(['api', '--paginate', '--slurp', `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`]));
    const wfRuns = (Array.isArray(wf) ? wf : wf ? [wf] : []) as Array<{ workflow_runs?: Array<{ id?: number; path?: string; display_title?: string; run_attempt?: number }> }>;
    const asideWorkflows = new Set([CUT_WORKFLOW, ...NEVER_GATING_WORKFLOWS, ...RETIRED_NEVER_GATING_WORKFLOWS]);
    // The release gate's own runs sit on whatever commit main was at. A run that tested another commit says nothing about this one. For this commit the record decides, up to the attempt it read: a run or rerun started later counts.
    const decided = Number(o.evidence?.release?.get(sha));
    const gateRun = (w: { id?: number; path?: string; display_title?: string; run_attempt?: number }) => {
      const tested = w.path === GATE_WORKFLOW ? /\[eval-bg gate\.backstop-([0-9a-f]{12})-/.exec(w.display_title ?? '')?.[1] : undefined;
      if (tested !== sha.slice(0, 12)) return tested !== undefined;
      return w.id! <= decided && (w.run_attempt ?? 1) <= (w.id === decided ? o.evidence?.attempts?.get(sha) ?? 1 : 1);
    };
    const checkRunIds = new Set<number>();
    const workflowRunIds = new Set<number>();
    for (const w of wfRuns.flatMap(p => p.workflow_runs ?? []).filter(w => (asideWorkflows.has(w.path ?? '') || gateRun(w)) && typeof w.id === 'number')) {
      workflowRunIds.add(w.id!);
      const jobs = parseJson<unknown>(gh(['api', '--paginate', '--slurp', `repos/${repo}/actions/runs/${w.id}/jobs?filter=all&per_page=100`]));
      for (const p of (Array.isArray(jobs) ? jobs : jobs ? [jobs] : []) as Array<{ jobs?: Array<{ id?: number }> }>) for (const j of p.jobs ?? []) if (typeof j.id === 'number') checkRunIds.add(j.id);
    }
    return { checkRunIds, workflowRunIds };
  };
  let aside = runs.some(c => c.status !== 'completed' || RED.has(c.conclusion ?? '')) ? setAside() : undefined;
  if (aside) runs = runs.filter(c => !(typeof c.id === 'number' && aside!.checkRunIds.has(c.id)));
  let via = backstop;
  for (const name of [required, backstop]) {
    const named = runs.filter(c => c.name === name);
    if (named.some(c => c.status !== 'completed')) return { green: false, why: `${name} is still running`, pending: true };
    if (named.some(c => c.conclusion === 'success')) continue;
    const train = name === backstop && name !== required && o.evidence ? o.evidence.bySha.get(sha) ?? o.evidence.byTree.get(o.treeOf?.(sha) ?? '') : undefined;
    if (train) { via = `train ${train}`; continue; }
    const gate = name === backstop && name !== required ? o.evidence?.release?.get(sha) : undefined;
    if (gate) { via = `release gate run ${gate}`; continue; }
    if (named.length === 0) return { green: false, why: `no ${name} check run`, pending: false };
    return { green: false, why: `${name} concluded ${named.map(c => c.conclusion).join(',')}`, pending: false };
  }
  let head = headCheckRows(gh, repo, sha, aside);
  if (!aside && 'rows' in head && (head.rows.some(r => bucketClass(r.bucket) !== 'pass') || !head.rows.some(r => r.name === required && r.bucket === 'pass'))) head = headCheckRows(gh, repo, sha, aside = setAside());
  if ('error' in head) return { green: false, why: 'cannot read its check runs', pending: false };
  const red = [...runs.filter(c => c.status === 'completed' && RED.has(c.conclusion ?? '')).map(c => c.name), ...head.rows.filter(r => bucketClass(r.bucket) === 'fail').map(r => r.name)];
  if (red.length > 0) return { green: false, why: `red check runs: ${[...new Set(red)].join(', ')}`, pending: false };
  const running = [...runs.filter(c => c.status !== 'completed').map(c => c.name), ...head.rows.filter(r => r.bucket === 'pending').map(r => r.name)];
  if (running.length > 0) return { green: false, why: `check runs still going: ${[...new Set(running)].join(', ')}`, pending: true };
  for (const name of via === backstop ? [required, backstop] : [required]) {
    if (head.rows.some(r => r.name === name && r.bucket === 'pass')) continue;
    const every = parseJson<Array<{ check_runs?: CheckRun[] }>>(gh(['api', '--paginate', '--slurp', `repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100`]));
    if (!Array.isArray(every)) return { green: false, why: `cannot read the earlier runs of ${name}`, pending: false };
    const lastRan = new Map<number | undefined, CheckRun>();
    for (const c of every.flatMap(p => p.check_runs ?? []).filter(c => c.name === name && !['skipped', 'neutral'].includes(c.conclusion ?? '') && !aside?.checkRunIds.has(Number(c.id))).sort((a, b) => Number(a.id) - Number(b.id))) lastRan.set(c.check_suite?.id, c);
    if (![...lastRan.values()].length || [...lastRan.values()].some(c => c.conclusion !== 'success')) return { green: false, why: `${name} did not pass before its latest run was skipped`, pending: false };
  }
  return { green: true, via };
}

export type TrainNotes =
  | { ok: true; error: null; freeze: string | null; evidence: TrainEvidence }
  | { ok: false; error: string; freeze: null; evidence: TrainEvidence };
interface NoteRecord {
  kind?: string; state?: string; nonce?: string; merged?: Array<{ sha?: string; tree?: string }>; cleared_at?: string | null; reason?: string; train?: string;
  sha?: string; verdict?: string; run?: { id?: number; attempt?: number } | null; existing_red?: string[]; removed_red?: string[]; stable_check?: { sha?: string } | null; main?: { sha?: string } | null;
}
type NoteRecordsResult = { ok: true; records: NoteRecord[] } | { ok: false; error: string };

function readNoteRecords(git: Git, localRef: string, label: string): NoteRecordsResult {
  const listed = git(['notes', `--ref=${localRef}`, 'list']);
  if (!listed.ok) return { ok: false, error: `cannot list ${label}: ${listed.out.replace(/\s+/g, ' ').trim().slice(0, 160) || 'git notes list failed'}` };
  if (!listed.out.trim()) return { ok: true, records: [] };
  const records: NoteRecord[] = [];
  for (const line of listed.out.split('\n')) {
    const blob = line.trim().split(/\s+/)[0];
    if (!blob) continue;
    const cat = git(['cat-file', 'blob', blob]);
    if (!cat.ok) return { ok: false, error: `cannot read note ${blob.slice(0, 12)} in ${label}: ${cat.out.replace(/\s+/g, ' ').trim().slice(0, 160) || 'git cat-file failed'}` };
    let parsed: unknown;
    try { parsed = JSON.parse(cat.out); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    records.push(parsed as NoteRecord);
  }
  return { ok: true, records };
}

/**
 * One read of the trains notes ref (fetched from origin): the active freeze
 * record (kind freeze, cleared_at null) and the train evidence (lib/
 * ship-queue-train-record.ts TrainRecord: kind train, state green, merging or
 * merged, merged[].sha and .tree). A fetch failure other than a missing ref,
 * or a failed git notes list or cat-file read after fetching, is an error; a
 * missing or empty ref holds nothing. Release-gate records (kind release,
 * crew/lib/release-gate.ts) are evidence for or against their own commit. A backstop
 * freeze clears for the cut once a GREEN release record sits on a commit that
 * contains its main: under release_gate the backstop stands down and never
 * clears it itself.
 */
export function readTrainNotes(git: Git, notesRef = NOTES_REF): TrainNotes {
  const empty = (): TrainEvidence => ({ bySha: new Map(), byTree: new Map() });
  const f = git(['fetch', '--no-tags', '-q', 'origin', `+${notesRef}:${NOTES_LOCAL}`]);
  if (!f.ok) {
    if (!/couldn't find remote ref|no such ref/i.test(f.out)) return { ok: false, error: `cannot fetch ${notesRef}: ${f.out.slice(0, 160) || 'git fetch failed'}`, freeze: null, evidence: empty() };
    return { ok: true, error: null, freeze: null, evidence: empty() };
  }
  const read = readNoteRecords(git, NOTES_LOCAL, notesRef);
  if (!read.ok) return { ok: false, error: read.error, freeze: null, evidence: empty() };
  if (read.records.length === 0) return { ok: true, error: null, freeze: null, evidence: empty() };
  const evidence: TrainEvidence = { bySha: new Map(), byTree: new Map(), release: new Map(), attempts: new Map(), red: new Map(), existing: new Map() };
  let freeze: string | null = null;
  let backstopMain: string | null = null;
  for (const r of read.records) {
    if (r.kind === 'freeze' && !r.cleared_at) {
      freeze = `queue frozen since train ${r.train ?? '?'}: ${r.reason ?? 'red backstop'}`;
      backstopMain = r.train === 'backstop' && typeof r.main?.sha === 'string' && /^[0-9a-f]{40}$/.test(r.main.sha) ? r.main.sha : null;
    }
    if (r.kind === 'release' && typeof r.sha === 'string' && /^[0-9a-f]{40}$/.test(r.sha)) {
      if (r.verdict === 'GREEN' || r.verdict === 'RED') evidence[r.verdict === 'GREEN' ? 'release' : 'red']!.set(r.sha, String(r.run?.id ?? '?'));
      if (r.verdict === 'GREEN') evidence.attempts!.set(r.sha, r.run?.attempt ?? 1);
      if (r.verdict === 'GREEN' && (r.existing_red?.length || r.removed_red?.length)) evidence.existing!.set(r.sha, { stable: r.stable_check?.sha ?? null, failing: r.existing_red ?? [], removed: r.removed_red ?? [] });
    }
    if (r.kind !== 'train' || typeof r.nonce !== 'string' || !r.nonce || !['green', 'merging', 'merged'].includes(r.state ?? '')) continue;
    for (const m of Array.isArray(r.merged) ? r.merged : []) {
      if (!m || typeof m !== 'object') continue;
      if (typeof m.sha === 'string' && m.sha) evidence.bySha.set(m.sha, r.nonce);
      if (typeof m.tree === 'string' && m.tree) evidence.byTree.set(m.tree, r.nonce);
    }
  }
  const main = backstopMain;
  if (main && [...evidence.release!.keys()].some(sha => git(['merge-base', '--is-ancestor', main, sha]).ok)) freeze = null;
  return { ok: true, error: null, freeze, evidence };
}

/** A verified floor exception (a security or a regression cut): the sanitized reason and what tied it to the released commits. */
export interface Exception { kind: 'security' | 'regression'; reason: string; evidence: string }

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** A dated release: its tag, when it moved stable, and whether its GitHub Release exists. `behind` is that release's commit when stable itself carries no release tag. */
export type Moved = { at: number; tag: string; published: boolean; behind?: string } | { at: null; why: string; unreadable?: boolean; behind?: string };

/** The release cut on `commit`: its annotated v<VERSION> tag, or that tag's release publish time when later. */
function releaseOn(git: Git, gh: Gh, repo: string, commit: string): Moved & { draft?: boolean } {
  const version = git(['show', commit + ':VERSION']);
  const tag = 'v' + (version.ok ? version.out.trim() : '<VERSION>');
  const listed = version.ok ? git(['for-each-ref', '--points-at=' + commit, '--format=%(objecttype)%09%(creatordate:unix)', 'refs/tags/' + tag]) : null;
  const [type, created] = listed?.ok && listed.out ? listed.out.split('\t') : [];
  if (type !== 'tag') return { at: null, why: 'no annotated ' + tag + ' tag points at stable ' + commit.slice(0, 12) + ', so its last move cannot be dated' };
  const at = Number(created) * 1000;
  const view = gh(['release', 'view', tag, '--repo', repo, '--json', 'publishedAt']);
  if (view.status !== 0) {
    if (/not found|HTTP 404/i.test(view.stderr)) return { tag, at, published: false };
    return { at: null, unreadable: true, why: 'cannot read the release for ' + tag + ' (' + (view.stderr.trim().slice(0, 120) || 'gh exit ' + view.status) + '), so its last move cannot be dated' };
  }
  const publishedAt = parseJson<{ publishedAt?: string | null }>(view)?.publishedAt;
  const published = Date.parse(publishedAt ?? '');
  return { tag, at: Number.isFinite(published) ? Math.max(at, published) : at, published: true, ...(publishedAt === null ? { draft: true } : {}) };
}

/**
 * When stable last moved: the annotated v<VERSION> tag a cut made on it (VERSION
 * read at stable), or that tag's release publish time when later. Any other tag
 * on that commit is ignored, so a hand-made extra tag cannot date the move or
 * pin later runs to stable. published is false when the release does not exist
 * yet (a half-done cut, whose tag may predate the stable push); a release that
 * cannot be read leaves the move undated. A stable no cut tagged is dated by the
 * newest published release behind it, named in `behind`; when GitHub cannot say
 * whether the newest tagged one was published, `behind` still names it and the
 * move stays undated.
 */
export function stableMovedAt(git: Git, gh: Gh, repo: string, stable: string): Moved {
  const own = releaseOn(git, gh, repo, stable);
  if (own.at !== null || own.unreadable) return own;
  const tags = git(['for-each-ref', '--merged=' + stable, '--format=%(*objectname)', 'refs/tags/v[0-9]*']);
  const line = git(['rev-list', '--first-parent', stable]);
  if (!tags.ok || !line.ok) return own;
  const tagged = new Set(tags.out.split('\n').filter(Boolean));
  for (const commit of line.out.split('\n')) {
    if (commit === stable || !tagged.has(commit)) continue;
    const release = releaseOn(git, gh, repo, commit);
    if (release.at === null ? release.unreadable : release.published && !release.draft) return { ...release, behind: commit };
  }
  return own;
}

/** The commit the last release shipped: stable, or the release behind a stable no cut tagged. */
const lastReleased = (stable: string | null, moved: Moved | null) => moved?.behind ?? stable;

/** The floor verdict for moving stable from prevStable to sha. A refusal carries the message and the NEXT_ALLOWED text. */
export interface Floor { verdict: 'first' | 'finishing' | 'clear' | 'security' | 'regression' | 'refused' | 'unknown'; line: string; message?: string; next?: string }

/** A regression cut passes only a dated floor; an undatable or unpublished stable stays security-only. */
export function floorStatus(o: { git: Git; gh: Gh; repo: string; prevStable: string | null; sha: string; exception: Exception['kind'] | null; scheduled: boolean; now: number; floorHours?: number; moved?: Moved | null }): Floor {
  const floor = o.floorHours ?? FLOOR_HOURS;
  if (!o.prevStable) return { verdict: 'first', line: 'FLOOR: none (no stable yet; this cut creates it)' };
  const moved = { ...(o.moved ?? stableMovedAt(o.git, o.gh, o.repo, o.prevStable)) };
  if (o.prevStable === o.sha && !moved.behind) return { verdict: 'finishing', line: 'FLOOR: not applied (finishing the cut that already moved stable)' };
  if (moved.at === null) {
    if (o.exception === 'security') return { verdict: 'security', line: 'FLOOR: bypassed by the security exception (' + moved.why + ')' };
    return { verdict: 'unknown', line: 'FLOOR: unknown', message: moved.why + '; only a --security cut can move it until one does', next: 'none until an annotated v<VERSION> tag dates the release stable points at' };
  }
  if (!moved.published && o.exception !== 'security') {
    return { verdict: 'unknown', line: 'FLOOR: unknown', message: 'stable moved to ' + moved.tag + ' but its release is not published, so the tag cannot date the move; finish that cut first (a run without --ref finishes it)', next: 'once the release for ' + moved.tag + ' is published' };
  }
  // A tag dated in the future holds the floor from now, not from that date.
  moved.at = Math.min(moved.at, o.now);
  const need = floor - (o.scheduled ? SCHEDULED_GRACE_HOURS : 0);
  const since = (moved.behind ? 'stable ' + o.prevStable.slice(0, 12) + ' has no release tag; the last release behind it, ' + moved.tag + ', went out at ' : 'stable moved to ' + moved.tag + ' at ') + iso(moved.at) + ', ' + ((o.now - moved.at) / HOUR).toFixed(1) + ' h ago';
  const next = iso(moved.at + floor * HOUR) + ' for a hand-run cut; ' + iso(moved.at + (floor - SCHEDULED_GRACE_HOURS) * HOUR) + ' for a scheduled run';
  if (o.exception) return { verdict: o.exception, line: 'FLOOR: bypassed by the ' + o.exception + ' exception (' + since + ')' };
  const kind = o.scheduled ? 'a scheduled run needs ' + need + ' h (' + floor + ' h less ' + SCHEDULED_GRACE_HOURS + ' h cron grace)' : 'a hand-run cut needs ' + need + ' h';
  if (o.now - moved.at >= need * HOUR) return { verdict: 'clear', line: 'FLOOR: clear (' + since + '; ' + kind + ')' };
  return { verdict: 'refused', line: 'FLOOR: refused', message: since + '; ' + kind + '; a security fix passes with --security "<GHSA-…|CVE-…|#n>: why" --ref <fix sha>, a regression fix with --regression "#n: worked in v<X>: why" --ref <fix sha>', next };
}

/** One line, no control characters or backticks, at most 300 characters: the reason is public in the notes and tag. */
export function sanitizeReason(reason: string): string {
  return reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * Ties a security reason to the commits in (from, to]. The reason must name a
 * GHSA, CVE or #<n>; it is verified when (a) a commit message in the span names
 * that GHSA/CVE, (b) issue or PR #<n> carries the security label and a commit
 * in the span references #<n>, or (c) the GitHub Advisory Database entry for
 * that GHSA/CVE lists a package whose line changes in the span's package.json
 * or bun.lock. What the fix fixes, and how bad it was, stays attested.
 */
export function verifySecurity(o: { reason: string; git: Git; gh: Gh; repo: string; from: string | null; to: string }): { ok: true; evidence: string } | { ok: false; why: string } {
  const advisories = [...new Set([...o.reason.matchAll(/\bGHSA(?:-[2-9cfghjmpqrvwx]{4}){3}\b/gi)].map(m => 'GHSA' + m[0].slice(4).toLowerCase())
    .concat([...o.reason.matchAll(/\bCVE-\d{4}-\d{4,}\b/gi)].map(m => m[0].toUpperCase())))];
  const issues = issueNumbers(o.reason);
  if (advisories.length === 0 && issues.length === 0) return { ok: false, why: 'the reason names no GHSA-…, CVE-… or #<n> to verify' };
  const commits = spanCommits(o.git, o.from, o.to);
  // Package names whose own entry changed: a package.json dependency line or a bun.lock package key, never a name listed inside another package's entry.
  const changed = new Set((o.from ? o.git(['diff', '--unified=0', o.from, o.to, '--', 'package.json', 'bun.lock']).out.split('\n') : [])
    .flatMap(l => { const m = /^[+-](?![+-])\s*"([^"]+)":\s*(?:"[^"]*"|\[\s*"([^"]+)@)/.exec(l); return m && (!m[2] || m[2] === m[1]) ? [m[1]!] : []; }));
  const why: string[] = [];
  for (const id of advisories) {
    const named = commits.find(c => c.body.toUpperCase().includes(id.toUpperCase()));
    if (named) return { ok: true, evidence: 'commit ' + named.sha + ' names ' + id };
    const read = parseJson<unknown>(o.gh(['api', id.startsWith('GHSA') ? 'advisories/' + id : 'advisories?cve_id=' + id]));
    const entries = (Array.isArray(read) ? read : read ? [read] : []) as Array<{ vulnerabilities?: Array<{ package?: { name?: string; ecosystem?: string } }> }>;
    const packages = [...new Set(entries.flatMap(e => e.vulnerabilities ?? []).filter(v => v.package?.ecosystem?.toLowerCase() === 'npm').map(v => v.package?.name).filter((n): n is string => Boolean(n)))];
    const bumped = packages.find(p => changed.has(p));
    if (bumped) return { ok: true, evidence: 'advisory ' + id + ' lists ' + bumped + ', which changes in package.json/bun.lock' };
    why.push(id + ': no commit names it' + (read ? ' and none of its ' + packages.length + ' npm advisory packages changes in package.json/bun.lock' : ' and the advisory database has no entry for it'));
  }
  const labelled = labelledReference(o.gh, o.repo, commits, issues, 'security');
  if (labelled.ok) return labelled;
  return { ok: false, why: 'nothing in ' + spanName(o.from, o.to) + ' ties the reason to the release: ' + [...why, ...labelled.why].join('; ') };
}

/**
 * Ties a regression reason to the commits in (from, to]. A regression is a fix
 * for behavior that worked in an earlier stable release. The reason names
 * exactly one release v<X> and at least one #<n>; it is verified when v<X> is
 * an annotated release tag strictly behind the current stable with a published
 * GitHub Release (so team installs ran it and have since moved past it; a tag a
 * half-done cut left behind does not count), and issue or PR #<n> carries the
 * regression label (a maintainer's declaration: labelling needs triage rights)
 * and a commit in the span references #<n>. That the behavior really worked in
 * v<X> stays attested, in public, by the label and the reason.
 */
export function verifyRegression(o: { reason: string; git: Git; gh: Gh; repo: string; from: string | null; to: string; stable: string | null }): { ok: true; evidence: string } | { ok: false; why: string } {
  const releases = [...new Set([...o.reason.matchAll(/(?<![\w.])v(\d+(?:\.\d+)+)(?!\w|\.\d)/g)].map(m => 'v' + m[1]!))];
  const issues = issueNumbers(o.reason);
  if (releases.length !== 1 || issues.length === 0) return { ok: false, why: 'the reason must name exactly one earlier stable release v<X> the behavior worked in and the regression-labelled #<n> it fixes (named ' + releases.length + ' release' + (releases.length === 1 ? '' : 's') + ' and ' + issues.length + ' #<n>)' };
  if (!o.stable) return { ok: false, why: 'there is no stable release yet, so nothing earlier can have worked' };
  const tag = releases[0]!;
  const type = o.git(['for-each-ref', '--format=%(objecttype)', 'refs/tags/' + tag]);
  const worked = o.git(['rev-parse', '--verify', '-q', 'refs/tags/' + tag + '^{commit}']);
  if (!type.ok || type.out !== 'tag' || !worked.ok) return { ok: false, why: tag + ' is not an annotated release tag here, so it cannot be the earlier stable release the behavior worked in' };
  if (worked.out === o.stable || !o.git(['merge-base', '--is-ancestor', worked.out, o.stable]).ok) return { ok: false, why: tag + ' is not an earlier stable release: it must sit strictly behind the current stable ' + o.stable.slice(0, 12) + ', since a fix for something the current stable still does right needs no exception' };
  const release = o.gh(['release', 'view', tag, '--repo', o.repo, '--json', 'isDraft']);
  const published = release.status === 0 ? parseJson<{ isDraft?: boolean }>(release) : null;
  if (!published || published.isDraft === true) return { ok: false, why: tag + ' has no published release, so team installs never ran it as stable' };
  const labelled = labelledReference(o.gh, o.repo, spanCommits(o.git, o.from, o.to), issues, 'regression');
  if (!labelled.ok) return { ok: false, why: 'nothing in ' + spanName(o.from, o.to) + ' ties the reason to the release: ' + labelled.why.join('; ') };
  return { ok: true, evidence: labelled.evidence + '; ' + tag + ' (' + worked.out.slice(0, 12) + ') is an earlier stable release' };
}

const issueNumbers = (reason: string) => [...new Set([...reason.matchAll(/(?<![\w&])#(\d+)\b/g)].map(m => m[1]!))];
const spanName = (from: string | null, to: string) => (from ? from.slice(0, 12) + '..' : 'up to ') + to.slice(0, 12);

function spanCommits(git: Git, from: string | null, to: string): Array<{ sha: string; body: string }> {
  const log = git(['log', '--format=%H%x1f%B%x1e', ...(from ? [from + '..' + to] : ['--max-count=' + WINDOW_COMMITS, to])]);
  return (log.ok ? log.out.split('\x1e') : []).map(c => c.trim().split('\x1f')).filter(c => c[0]).map(c => ({ sha: c[0]!.slice(0, 12), body: c[1] ?? '' }));
}

/** The first #<n> carrying the label that a span commit references; each miss says why. */
function labelledReference(gh: Gh, repo: string, commits: Array<{ sha: string; body: string }>, issues: string[], label: string): { ok: true; evidence: string } | { ok: false; why: string[] } {
  const why: string[] = [];
  for (const n of issues) {
    const ref = commits.find(c => new RegExp('(?<![\\w&])#' + n + '\\b').test(c.body));
    const issue = parseJson<{ labels?: Array<{ name?: string }> }>(gh(['api', 'repos/' + repo + '/issues/' + n]));
    const labelled = Boolean(issue?.labels?.some(l => l.name?.toLowerCase() === label));
    if (ref && labelled) return { ok: true, evidence: '#' + n + ' carries the ' + label + ' label and commit ' + ref.sha + ' references it' };
    why.push('#' + n + ': ' + [!issue ? 'cannot read it' : !labelled ? 'no ' + label + ' label' : '', !ref ? 'no commit in the span references it' : ''].filter(Boolean).join(', '));
  }
  return { ok: false, why };
}

/** The exception reason and evidence an earlier run wrote into this release's annotated tag, so a retry publishes the same notes. */
export function exceptionFromTag(git: Git, tag: string): Exception | null {
  const body = git(['for-each-ref', '--format=%(contents)', 'refs/tags/' + tag]);
  const reason = body.ok ? /^(Security|Regression): (.+)$/m.exec(body.out) : null;
  if (!reason) return null;
  return { kind: reason[1] === 'Security' ? 'security' : 'regression', reason: reason[2]!.trim(), evidence: /^Verified: (.+)$/m.exec(body.out)?.[1]!.trim() ?? 'recorded in tag ' + tag };
}

export interface Plan {
  sha: string; version: string; tag: string; date: string; hotfix: boolean; via: string;
  prevStable: string | null; prevVersion: string | null; prevTag: string | null;
  tagExists: 'no' | 'same' | 'other'; stableAt: boolean; notes: string; skipped: string[];
  exception: Exception | null; floor: Floor; ridingAlong: number;
  name?: string;
  incidentRecord?: string;
  /** The last release, when stable itself carries no release tag: what the floor, the exceptions and the notes count from. */
  behind?: { tag: string; sha: string };
}
export type RefusalCode = 'NOTHING_NEW' | 'NO_GREEN_COMMIT' | 'NO_RELEASE_PR' | 'NOTES_MISSING' | 'REFUSED' | 'REFUSED_FLOOR' | 'FLOOR_UNKNOWN' | 'REFUSED_SECURITY' | 'REFUSED_REGRESSION';
/** `sha` names the candidate on NO_RELEASE_PR and NOTES_MISSING, which come after the candidate was picked but before a plan exists. */
export type PlanResult = { ok: true; plan: Plan } | { ok: false; code: RefusalCode; message: string; skipped?: string[]; next?: string; plan?: Plan; sha?: string };

export interface PlanOptions {
  repo: string; ref?: string; git: Git; gh: Gh; now?: () => number; windowDays?: number; windowCommits?: number;
  requiredCheck?: string; backstopCheck?: string; notesRef?: string;
  /** A scheduled run (GITHUB_EVENT_NAME=schedule): the floor allows SCHEDULED_GRACE_HOURS of cron jitter. */
  scheduled?: boolean;
  /** --security <reason>: bypass the floor for a verified security fix; needs ref. */
  security?: string;
  /** --regression <reason>: bypass a dated floor for a verified regression fix; needs ref. */
  regression?: string;
  /** The floor in hours (default FLOOR_HOURS); the daily check plans at IMPORTANT_FLOOR_HOURS and applies each trigger's own floor (crew/scripts/release-cadence.ts). */
  floorHours?: number;
  /** Changelog fragments directory to check for unstamped fragments (default ship-policy changelog_fragments.dir or changelog.d). */
  fragmentsDir?: string;
}

const DEFAULT_FRAGMENTS_DIR = 'changelog.d';

function normalizeFragmentsDir(dir: string): { ok: true; prefix: string } | { ok: false; error: string } {
  const raw = dir.trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || raw.includes(':') || raw.includes('\0')) {
    return { ok: false, error: 'invalid changelog_fragments.dir (' + dir + ')' };
  }
  const prefix = path.posix.normalize(raw).replace(/^\/+|\/+$/g, '');
  if (!prefix || prefix === '.' || prefix === '..' || prefix.startsWith('../')) {
    return { ok: false, error: 'invalid changelog_fragments.dir (' + dir + ')' };
  }
  return { ok: true, prefix };
}

/** List unstamped markdown fragments under `dir/` at `sha` (excluding README.md). Fails closed on git ls-tree errors. */
export function unstampedFragments(git: Git, sha: string, dir = DEFAULT_FRAGMENTS_DIR): { ok: true; files: string[] } | { ok: false; error: string } {
  const norm = normalizeFragmentsDir(dir);
  if (!norm.ok) return norm;
  const prefix = norm.prefix;
  const listed = git(['ls-tree', '-r', '-z', '--full-tree', sha, '--', prefix]);
  if (!listed.ok) return { ok: false, error: 'cannot list ' + prefix + ' at ' + sha.slice(0, 12) + ': ' + (listed.out.replace(/\s+/g, ' ').trim().slice(0, 160) || 'git ls-tree failed') };
  if (!listed.out) return { ok: true, files: [] };
  const files: string[] = [];
  for (const entry of listed.out.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const file = entry.slice(tab + 1);
    if (!file.startsWith(prefix + '/')) continue;
    const rel = file.slice(prefix.length + 1);
    if (rel === 'README.md' || !rel.endsWith('.md')) continue;
    files.push(file);
  }
  files.sort();
  return { ok: true, files };
}

function resolveFragmentsDir(git: Git, explicit?: string): { ok: true; dir: string | null } | { ok: false; error: string } {
  if (explicit !== undefined) {
    const norm = normalizeFragmentsDir(explicit);
    return norm.ok ? { ok: true, dir: norm.prefix } : norm;
  }
  const listed = git(['ls-tree', '--full-tree', 'refs/remotes/origin/main', '--', '.gstack/ship-policy.json']);
  if (!listed.ok) return { ok: false, error: 'cannot inspect origin/main:.gstack/ship-policy.json: ' + listed.out };
  if (!listed.out.trim()) return { ok: true, dir: DEFAULT_FRAGMENTS_DIR };
  const shown = git(['show', 'refs/remotes/origin/main:.gstack/ship-policy.json']);
  if (!shown.ok) return { ok: false, error: 'cannot read origin/main:.gstack/ship-policy.json: ' + shown.out };
  try {
    const raw = JSON.parse(shown.out) as { changelog_fragments?: unknown } | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'origin/main:.gstack/ship-policy.json must be a JSON object' };
    }
    if (!('changelog_fragments' in raw) || raw.changelog_fragments === null || raw.changelog_fragments === undefined) {
      return { ok: true, dir: null };
    }
    if (typeof raw.changelog_fragments !== 'object' || Array.isArray(raw.changelog_fragments) || typeof (raw.changelog_fragments as { dir?: unknown }).dir !== 'string') {
      return { ok: false, error: 'origin/main:.gstack/ship-policy.json has invalid changelog_fragments.dir' };
    }
    const norm = normalizeFragmentsDir((raw.changelog_fragments as { dir: string }).dir);
    return norm.ok ? { ok: true, dir: norm.prefix } : norm;
  } catch (e: any) {
    return { ok: false, error: 'origin/main:.gstack/ship-policy.json is not valid JSON: ' + e.message };
  }
}

const refusalFor = (kind: Exception['kind']): RefusalCode => (kind === 'security' ? 'REFUSED_SECURITY' : 'REFUSED_REGRESSION');

export function planRelease(o: PlanOptions): PlanResult {
  const { git, gh, repo } = o;
  const windowDays = o.windowDays ?? WINDOW_DAYS;
  const skipped: string[] = [];
  if (o.security !== undefined && o.regression !== undefined) return { ok: false, code: 'REFUSED_REGRESSION', message: '--security and --regression together: a cut carries one exception, so its notes make one claim' };
  const asked: Exception['kind'] | null = o.security !== undefined ? 'security' : o.regression !== undefined ? 'regression' : null;
  if (asked && !o.ref) return { ok: false, code: refusalFor(asked), message: '--' + asked + ' needs --ref <the fix commit>: a ' + asked + ' cut releases up to the fix, never whatever is newest' };
  const mainHead = git(['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']);
  if (!mainHead.ok) return { ok: false, code: 'REFUSED', message: 'origin/main is not fetched: ' + mainHead.out };
  const fragDir = resolveFragmentsDir(git, o.fragmentsDir);
  if (!fragDir.ok) return { ok: false, code: 'REFUSED', message: fragDir.error };
  const stable = git(['rev-parse', '--verify', '-q', 'refs/remotes/origin/stable^{commit}']);
  const prevStable = stable.ok ? stable.out : null;
  const moved = prevStable ? stableMovedAt(git, gh, repo, prevStable) : null;
  const released = lastReleased(prevStable, moved);
  const untagged = released !== prevStable;
  const trains = readTrainNotes(git, o.notesRef);
  if (!trains.ok) return { ok: false, code: 'REFUSED', message: trains.error };
  if (trains.freeze) return { ok: false, code: 'REFUSED', message: trains.freeze };
  const gate: GateOptions = {
    requiredCheck: o.requiredCheck, backstopCheck: o.backstopCheck, evidence: trains.evidence, stable: prevStable,
    treeOf: (sha) => { const t = git(['rev-parse', sha + '^{tree}']); return t.ok ? t.out : null; },
  };

  let candidates: string[];
  if (o.ref) {
    const r = git(['rev-parse', '--verify', o.ref + '^{commit}']);
    if (!r.ok) return { ok: false, code: 'REFUSED', message: '--ref ' + o.ref + ' is not a commit here: ' + r.out };
    const fp = git(['rev-list', '--first-parent', 'refs/remotes/origin/main']);
    if (!fp.out.split('\n').includes(r.out)) return { ok: false, code: 'REFUSED', message: '--ref ' + r.out.slice(0, 12) + " is not on main's first-parent history; a release is always a merge commit of main" };
    candidates = [r.out];
  } else {
    // A cut that moved stable but never published its release is finished before stable moves again,
    // even after the 7-day commit scan window has passed with no new commits on main.
    if (prevStable && moved && moved.at !== null && !moved.published) {
      candidates = [prevStable];
    } else {
      const since = new Date((o.now?.() ?? Date.now()) - windowDays * 86_400_000).toISOString();
      const list = git(['rev-list', '--first-parent', '--max-count=' + (o.windowCommits ?? WINDOW_COMMITS), '--since=' + since, 'refs/remotes/origin/main']);
      candidates = list.ok && list.out ? list.out.split('\n') : [];
      if (candidates.length === 0) {
        if (prevStable && moved && moved.at === null && moved.unreadable) {
          return { ok: false, code: 'FLOOR_UNKNOWN', message: moved.why + '; cannot verify whether stable has an unpublished release', next: 'once the release for stable can be read' };
        }
        return { ok: false, code: 'NOTHING_NEW', message: 'no commit on origin/main in the last ' + windowDays + ' days' };
      }
    }
  }

  const refuseUnstamped = (c: string, files: string[]): PlanResult => {
    const dirLabel = fragDir.dir ?? DEFAULT_FRAGMENTS_DIR;
    const v = git(['show', c + ':VERSION']).out.trim();
    if (!o.ref && /^\d+(\.\d+)+$/.test(v)) {
      const existingTag = git(['rev-parse', '--verify', '-q', 'refs/tags/v' + v + '^{commit}']);
      if (existingTag.ok && existingTag.out !== c && git(['merge-base', '--is-ancestor', existingTag.out, c]).ok) {
        return {
          ok: false, code: 'NO_RELEASE_PR', sha: c, skipped,
          message: 'tag v' + v + ' already names ' + existingTag.out.slice(0, 12) + ', an earlier commit, not ' + c.slice(0, 12) + ': VERSION has not moved since that release and ' + c.slice(0, 12) + ' carries unstamped ' + dirLabel + ' fragment(s) (' + files.join(', ') + '), so no release PR landed; the Captain runs gstack-release-stamp open and lands it, then the cut runs',
        };
      }
      const parentV = git(['show', c + '^1:VERSION']);
      if (parentV.ok && parentV.out.trim() === v) {
        return {
          ok: false, code: 'NO_RELEASE_PR', sha: c, skipped,
          message: 'candidate ' + c.slice(0, 12) + ' carries unstamped ' + dirLabel + ' fragment(s) (' + files.join(', ') + ') with VERSION still at ' + v + ': no release PR folded them yet; the Captain runs gstack-release-stamp open and lands it, then the cut runs',
        };
      }
    }
    return {
      ok: false, code: 'REFUSED', skipped,
      message: (o.ref ? '--ref ' : 'candidate ') + c.slice(0, 12) + ' carries unstamped ' + dirLabel + ' fragment(s): ' + files.join(', ') + '; stamp a release PR before cutting',
    };
  };

  // stable itself stays a candidate so a cut that stopped half-way (tag and
  // stable pushed, release missing) is finished; nothing older is looked at.
  // Candidates newer than stable that carry unstamped changelog fragments are
  // rejected fail-closed so unlisted commits never ride into a release, as is
  // a stable no cut tagged: it is unreleased like them.
  let sha: string | null = null;
  let via = '';
  let unstampedGreen: { sha: string; files: string[] } | null = null;
  for (const c of candidates) {
    if (!o.ref && prevStable && c !== prevStable && git(['merge-base', '--is-ancestor', c, prevStable]).ok) {
      skipped.push(c.slice(0, 12) + ': stale candidate behind stable ' + prevStable.slice(0, 12));
      break;
    }
    const v = gateVerdict(gh, repo, c, gate);
    if (!v.green) {
      skipped.push(c.slice(0, 12) + ': ' + v.why);
      if (prevStable && c === prevStable) { skipped.push(c.slice(0, 12) + ': already stable; nothing newer is green'); break; }
      continue;
    }
    if (fragDir.dir && (!released || c !== released)) {
      const frags = unstampedFragments(git, c, fragDir.dir);
      if (!frags.ok) return { ok: false, code: 'REFUSED', message: frags.error, skipped };
      if (frags.files.length > 0) {
        skipped.push(c.slice(0, 12) + ': unstamped ' + fragDir.dir + ' fragment(s): ' + frags.files.join(', '));
        if (o.ref) return refuseUnstamped(c, frags.files);
        unstampedGreen ??= { sha: c, files: frags.files };
        continue;
      }
    }
    sha = c; via = v.via; break;
  }
  if (!sha) {
    if (unstampedGreen) return refuseUnstamped(unstampedGreen.sha, unstampedGreen.files);
    if (o.ref) return { ok: false, code: 'REFUSED', message: '--ref ' + candidates[0]!.slice(0, 12) + ' is not green: ' + (skipped[0] ?? '').split(': ').slice(1).join(': '), skipped };
    return { ok: false, code: 'NO_GREEN_COMMIT', message: 'no green commit among ' + candidates.length + ' on origin/main; see the skipped list', skipped };
  }
  if (prevStable && sha !== prevStable && !git(['merge-base', '--is-ancestor', prevStable, sha]).ok) {
    return { ok: false, code: 'REFUSED', message: 'non-fast-forward: stable ' + prevStable.slice(0, 12) + ' is not an ancestor of ' + sha.slice(0, 12) + '; stable only moves forward along main' };
  }

  const version = git(['show', sha + ':VERSION']).out.trim();
  if (!/^\d+(\.\d+)+$/.test(version)) return { ok: false, code: 'REFUSED', message: 'VERSION at ' + sha.slice(0, 12) + " is not a version: '" + version + "'" };
  const tag = 'v' + version;
  const existing = git(['rev-parse', '--verify', '-q', 'refs/tags/' + tag + '^{commit}']);
  const tagExists: Plan['tagExists'] = !existing.ok ? 'no' : existing.out === sha ? 'same' : 'other';
  const annotation = tagExists === 'same' ? git(['for-each-ref', '--format=%(contents)', 'refs/tags/' + tag]) : null;
  const incidentRecord = annotation?.ok ? /^Incident-20261213: .*$/m.exec(annotation.out)?.[0] : undefined;
  if (incidentRecord && prevStable !== sha) return { ok: false, code: 'REFUSED', message: 'INCIDENT_PARTIAL: tag without matching stable; do not retry; crew/docs/release-cut.md#incident-partial' };
  // The tag on an earlier commit of the same line means VERSION has not moved since that release: no
  // release PR landed (docs/ship-policy.md#release-stamp). Anywhere else, a version was stamped twice.
  if (tagExists === 'other' && git(['merge-base', '--is-ancestor', existing.out, sha]).ok) return { ok: false, code: 'NO_RELEASE_PR', sha, message: 'tag ' + tag + ' already names ' + existing.out.slice(0, 12) + ', an earlier commit, not ' + sha.slice(0, 12) + ': VERSION has not moved since that release, so no release PR landed; the Captain runs gstack-release-stamp open and lands it, then the cut runs' };
  if (tagExists === 'other') return { ok: false, code: 'REFUSED', message: 'tag ' + tag + ' already names ' + existing.out.slice(0, 12) + ', not ' + sha.slice(0, 12) + '; a version is stamped once per merge, so this needs a look' };
  // A cut pushes its tag and stable together, so a tag with stable elsewhere means stable was moved back from it.
  if (tagExists === 'same' && prevStable !== sha) return { ok: false, code: 'REFUSED', sha, message: tag + ' was withdrawn: its tag is on ' + sha.slice(0, 12) + ' and stable is not, so it is never released again; land the fix under a new version (crew/docs/release-cut.md#rolling-stable-back)' };
  if (prevStable === sha && tagExists === 'same' && gh(['release', 'view', tag, '--repo', repo, '--json', 'tagName']).status === 0) {
    if (unstampedGreen) return refuseUnstamped(unstampedGreen.sha, unstampedGreen.files);
    return { ok: false, code: 'NOTHING_NEW', message: 'origin/main ' + sha.slice(0, 12) + ' is already released as ' + tag + '; nothing newer is green' };
  }

  // The release this one follows: stable, or when stable already sits here
  // (a cut that stopped half-way), the newest release tag behind it. A stable
  // no cut tagged was never released: the release before it counts.
  let before = released;
  if (prevStable === sha && !untagged) {
    const prior = git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', '--first-parent', sha + '^']);
    const resolved = prior.ok && prior.out ? git(['rev-parse', '--verify', '-q', prior.out + '^{commit}']) : null;
    before = resolved?.ok ? resolved.out : null;
  }
  let prevVersion: string | null = null, prevTag: string | null = null;
  if (before) {
    const shown = git(['show', before + ':VERSION']);
    prevVersion = shown.ok ? shown.out.trim() || null : null;
    if (prevVersion && git(['rev-parse', '--verify', '-q', 'refs/tags/v' + prevVersion + '^{commit}']).ok) prevTag = 'v' + prevVersion;
    if (prevStable && (sha !== prevStable || untagged) && prevVersion && /^\d+(\.\d+)+$/.test(prevVersion) && compareVersions(version, prevVersion) <= 0) {
      return { ok: false, code: 'REFUSED', message: 'stale version ' + version + ' at ' + sha.slice(0, 12) + ' does not advance past stable ' + prevVersion, skipped };
    }
  } else {
    const date = git(['show', '-s', '--format=%cI', sha]).out;
    const before = new Date(new Date(date).getTime() - windowDays * 86_400_000).toISOString();
    const older = git(['rev-list', '--first-parent', '-1', '--before=' + before, sha]);
    if (older.ok && older.out) prevVersion = git(['show', older.out + ':VERSION']).out.trim() || null;
  }
  // Finishing an exception cut keeps the reason and evidence its tag recorded.
  let exception: Exception | null = tagExists === 'same' ? exceptionFromTag(git, tag) : null;
  if (!exception && asked) {
    const reason = sanitizeReason((asked === 'security' ? o.security : o.regression)!);
    const verified = asked === 'security' ? verifySecurity({ reason, git, gh, repo, from: before, to: sha }) : verifyRegression({ reason, git, gh, repo, from: before, to: sha, stable: prevStable });
    if (!verified.ok) return { ok: false, code: refusalFor(asked), message: verified.why };
    exception = { kind: asked, reason, evidence: verified.evidence };
  }
  const name = releaseName(repo, git);
  const changelog = git(['show', sha + ':CHANGELOG.md']);
  const date = git(['show', '-s', '--format=%cs', sha]).out;
  const hotfix = Boolean(o.ref || incidentRecord);
  const written = releaseNotes({ repo, name, version, date, prevVersion, prevTag, entries: changelog.ok ? changelogEntries(changelog.out) : [], hotfix, first: !before, exception, known: trains.evidence.existing?.get(sha), sources: changeSources(git, before, sha) });
  if (!written.ok) return { ok: false, code: 'NOTES_MISSING', sha, message: written.why };
  if (incidentRecord && !incidentRecord.endsWith(' notes=' + createHash('sha256').update(written.body).digest('hex'))) return { ok: false, code: 'REFUSED', message: 'INCIDENT_PARTIAL: release notes differ from the annotated tag; crew/docs/release-cut.md#incident-partial' };
  const notes = written.body + (incidentRecord ? '\n\n' + incidentRecord + '\n' : '');
  const floor = floorStatus({ git, gh, repo, prevStable, sha, exception: exception?.kind ?? null, scheduled: Boolean(o.scheduled), now: o.now?.() ?? Date.now(), floorHours: o.floorHours, moved });
  const ridingAlong = written.versions - 1;
  const plan: Plan = { sha, version, tag, date, hotfix, via, prevStable, prevVersion, prevTag, tagExists, stableAt: prevStable === sha, notes, skipped, exception, floor, ridingAlong, name, ...(incidentRecord ? { incidentRecord } : {}), ...(untagged ? { behind: { tag: 'v' + prevVersion, sha: released! } } : {}) };
  if (floor.verdict === 'refused' || floor.verdict === 'unknown') return { ok: false, code: floor.verdict === 'refused' ? 'REFUSED_FLOOR' : 'FLOOR_UNKNOWN', message: floor.message!, next: floor.next, plan };
  return { ok: true, plan };
}

export interface CutResult { ok: boolean; lines: string[] }

const pushArgs = (p: Plan) => ['--force-with-lease=refs/tags/' + p.tag + ':', '--force-with-lease=refs/heads/stable:' + (p.prevStable ?? ''), 'origin', 'refs/tags/' + p.tag, p.sha + ':refs/heads/stable'];

const PUSH_WAITS_MS = [5_000, 15_000, 30_000];
/** GitHub refusing a push it would accept a moment later: a check run it has not indexed yet, or its own workflow-file lookup timing out. */
const RETRY_PUSH = /required status checks? .*expected|due to timeout/i;

/** How a cut shows GitHub that it may push stable: `backstop` names the gate's check run. */
export interface StableChecks { backstop: string; runUrl?: string; sleep?: (ms: number) => void }

function publishCheck(gh: Gh, repo: string, sha: string, name: string, title: string, runUrl?: string): { id: number } | { why: string } {
  const r = gh(['api', '-X', 'POST', '-f', 'name=' + name, '-f', 'head_sha=' + sha, '-f', 'status=completed', '-f', 'conclusion=success', '-f', 'output[title]=' + title, '-f', 'output[summary]=' + title + ' (crew/docs/release-cut.md#who-can-move-stable)', ...(runUrl ? ['-f', 'details_url=' + runUrl] : []), 'repos/' + repo + '/check-runs']);
  const id = parseJson<{ id?: number }>(r)?.id;
  return typeof id === 'number' ? { id } : { why: r.stderr.replace(/\s+/g, ' ').trim().slice(0, 160) || 'gh exit ' + r.status };
}

/**
 * Push stable with the check runs a branch rule may require: STABLE_CHECK, and the gate's own when only a note records
 * that the commit passed it. A check that cannot be published never stops the push: the rule decides. STABLE_CHECK is
 * good for this push only: once it is over, renaming the check run, neutral, takes the pass off the commit, so neither a
 * failed cut nor a release rolled back later can reach stable through it. Neutral reads green to gateVerdict.
 */
function pushStable(p: Plan, git: Git, gh: Gh, repo: string, checks?: StableChecks): { ok: boolean; out: string; lines: string[] } {
  const args = ['push', '--atomic', ...pushArgs(p)];
  if (!checks) return { ...git(args), lines: [] };
  const lines: string[] = [];
  const publish = (name: string, title: string) => {
    const made = publishCheck(gh, repo, p.sha, name, title, checks.runUrl);
    lines.push('CHECK: ' + name + ('id' in made ? ' published on ' + p.sha.slice(0, 12) : ' not published (' + made.why + '); a rule on stable that requires it refuses the push'));
    return 'id' in made ? made.id : null;
  };
  if (p.via !== checks.backstop) publish(checks.backstop, 'Gated by ' + p.via);
  const id = publish(STABLE_CHECK, 'Released as ' + p.tag);
  let push = git(args);
  for (const ms of PUSH_WAITS_MS) {
    if (push.ok || !RETRY_PUSH.test(push.out)) break;
    lines.push('STABLE: GitHub refused the push (' + (RETRY_PUSH.exec(push.out)![0]) + '); trying again in ' + ms / 1000 + ' s');
    (checks.sleep ?? Bun.sleepSync)(ms);
    push = git(args);
  }
  if (id !== null) {
    const outcome = push.ok ? 'released' : 'not released';
    const back = gh(['api', '-X', 'PATCH', '-f', 'name=' + STABLE_CHECK + ' (' + outcome + ')', '-f', 'conclusion=neutral', '-f', 'output[title]=' + p.tag + ' ' + outcome, '-f', 'output[summary]=This run\'s push to stable is over (crew/docs/release-cut.md#who-can-move-stable)', 'repos/' + repo + '/check-runs/' + id]);
    if (back.status !== 0) lines.push('CHECK: ' + STABLE_CHECK + ' could not be taken off ' + p.sha.slice(0, 12) + ' after the push (' + (back.stderr.replace(/\s+/g, ' ').trim().slice(0, 160) || 'gh exit ' + back.status) + '); a rule on stable would still let this commit through');
  }
  return { ...push, lines };
}

/** Push the tag and stable together, then create the release for a plan; each step is skipped when already done. */
export function cutRelease(p: Plan, o: { repo: string; git: Git; gh: Gh; notesDir?: string; waiver?: string | null; checks?: StableChecks }): CutResult {
  const { git, gh } = o;
  const name = resolveRepoName(o.repo, git) ?? p.name ?? 'gstack';
  const lines: string[] = [];
  const existing = git(['rev-parse', '--verify', '-q', 'refs/tags/' + p.tag + '^{commit}']);
  if (p.incidentRecord && (!p.stableAt || !existing.ok)) return { ok: false, lines: ['INCIDENT_PARTIAL: unexpected tag state; crew/docs/release-cut.md#incident-partial'] };
  if (existing.ok && existing.out !== p.sha) return { ok: false, lines: ['TAG: ' + p.tag + ' already names ' + existing.out.slice(0, 12) + ', not ' + p.sha.slice(0, 12)] };
  if (existing.ok && !p.stableAt && git(['rev-parse', '--verify', '-q', 'refs/remotes/origin/stable^{commit}']).out !== p.sha) return { ok: false, lines: ['TAG: ' + p.tag + ' already exists and stable is not on it, so it is not released'] };
  if (!p.stableAt && p.prevStable && !git(['merge-base', '--is-ancestor', p.prevStable, p.sha]).ok) return { ok: false, lines: ['STABLE: refused: ' + p.sha.slice(0, 12) + ' does not descend from stable ' + p.prevStable.slice(0, 12)] };
  if (!existing.ok) {
    const message = name + ' ' + p.tag + ' (' + releaseKind(p.hotfix, p.exception) + ' release)' + (p.exception ? '\n\n' + KIND_LABEL[p.exception.kind] + ': ' + p.exception.reason + '\nVerified: ' + p.exception.evidence : '') + (o.waiver ? '\n\nBenchmark-waiver: ' + o.waiver : '') + '\n\nCut: ' + randomUUID();
    const t = git(['tag', '-a', p.tag, p.sha, '-m', message]);
    if (!t.ok) return { ok: false, lines: ['TAG: failed: ' + t.out] };
    // Both or neither, so a tag without stable always means a withdrawn release. The leases pin what the plan read: no such tag on origin, and stable where the floor and the ancestry check saw it. Git skips a lease on a tag origin already holds byte for byte, so the Cut line makes every tag unique.
    const push = p.stableAt ? { ...git(['push', 'origin', 'refs/tags/' + p.tag]), lines: [] } : pushStable(p, git, gh, o.repo, o.checks);
    lines.push(...push.lines);
    if (!push.ok) {
      git(['tag', '-d', p.tag]);
      return { ok: false, lines: [...lines, (p.stableAt ? 'TAG: push failed: ' : 'STABLE: push failed (stable moved or the tag appeared since this plan read them, or the push was rejected); the tag and stable move together or not at all: ') + push.out] };
    }
    lines.push('TAG: ' + p.tag + ' -> ' + p.sha.slice(0, 12) + ' pushed');
  } else {
    lines.push('TAG: ' + p.tag + ' already names ' + p.sha.slice(0, 12));
  }
  lines.push(p.stableAt ? 'STABLE: already at ' + p.sha.slice(0, 12) : 'STABLE: ' + (p.prevStable ? p.prevStable.slice(0, 12) : 'none') + ' -> ' + p.sha.slice(0, 12));
  const view = gh(['release', 'view', p.tag, '--repo', o.repo, '--json', 'tagName']);
  if (p.incidentRecord && !canFinishIncident(p, git, gh, o.repo, view)) {
    return { ok: false, lines: ['INCIDENT_PARTIAL: cannot confirm publication-only state; crew/docs/release-cut.md#incident-partial'] };
  }
  if (view.status === 0) {
    lines.push('RELEASE: ' + p.tag + ' already published');
  } else {
    // stable may have been rolled back since the plan read it, and a published release can't be taken back.
    const now = git(['ls-remote', 'origin', 'refs/heads/stable']);
    if (!now.ok || !now.out.split('\n').includes(p.sha + '\trefs/heads/stable')) return { ok: false, lines: [...lines, 'RELEASE: ' + p.tag + ' not published: ' + (now.ok ? 'stable is no longer on it' : 'cannot read stable again: ' + now.out)] };
    const dir = o.notesDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-release-'));
    const file = path.join(dir, p.tag + '.md');
    fs.writeFileSync(file, p.notes);
    const created = gh(['release', 'create', p.tag, '--repo', o.repo, '--verify-tag', '--title', name + ' ' + p.tag, '--notes-file', file]);
    if (created.status !== 0) return { ok: false, lines: [...lines, 'RELEASE: create failed: ' + created.stderr.trim().slice(0, 300)] };
    lines.push(('RELEASE: ' + p.tag + ' published ' + created.stdout.trim()).trim());
  }
  return { ok: true, lines };
}

function canFinishIncident(p: Plan, git: Git, gh: Gh, repo: string, view: ReturnType<Gh>): boolean {
  if (view.status !== 1 || !/release not found|HTTP 404/i.test(view.stderr)) return false;
  const ref = 'refs/tags/' + p.tag;
  const local = git(['rev-parse', '--verify', ref + '^{tag}']);
  const remote = git(['ls-remote', 'origin', 'refs/heads/stable', ref, ref + '^{}']);
  if (!local.ok || !remote.ok) return false;
  const refs = new Set(remote.out.split('\n'));
  if (!refs.has(`${p.sha}\trefs/heads/stable`) || !refs.has(`${local.out}\t${ref}`) || !refs.has(`${p.sha}\t${ref}^{}`)) return false;
  const release = gh(['api', `repos/${repo}/releases/tags/${p.tag}`]);
  return release.status === 1 && /\bHTTP 404\b/.test(release.stderr);
}

export function describePlan(p: Plan, dryRun: boolean, repo?: string): string[] {
  const name = (repo ? resolveRepoName(repo) : null) ?? p.name ?? 'gstack';
  const lines = [
    'CANDIDATE: ' + p.sha + ' (' + p.date + ')' + (p.hotfix ? ' [hotfix: --ref]' : '') + ' gated by ' + p.via,
    'VERSION: ' + p.version + ' -> tag ' + p.tag + (p.tagExists === 'same' ? ' (exists at this commit)' : ''),
    'STABLE: ' + (p.stableAt ? 'already at ' + p.sha.slice(0, 12) + (p.behind ? ' (no release tag; last release ' + p.behind.tag + ')' : ' (finishing an earlier cut)') : (p.prevStable ? p.prevStable.slice(0, 12) + (p.behind ? ' (no release tag; last release ' + p.behind.tag + ')' : ' (v' + (p.prevVersion ?? '?') + ')') : 'none yet') + ' -> ' + p.sha.slice(0, 12)),
    'NOTES: ' + p.notes.split('\n').filter(l => l.startsWith('- ')).length + ' change lines, ' + p.notes.length + ' chars',
    p.floor.line,
  ];
  if (p.exception) lines.push(p.exception.kind.toUpperCase() + ': `' + p.exception.reason + '` (verified: ' + p.exception.evidence + ')', 'RIDING_ALONG: ' + p.ridingAlong + ' other version' + (p.ridingAlong === 1 ? '' : 's') + ' ship with the fix');
  for (const s of p.skipped) lines.push('SKIPPED: ' + s);
  if (dryRun) {
    lines.push('DRY_RUN: nothing pushed, nothing created. The cut would run:',
      '  git tag -a ' + p.tag + ' ' + p.sha,
      '  git push --atomic ' + pushArgs(p).join(' '),
      '  gh release create ' + p.tag + ' --verify-tag --title "' + name + ' ' + p.tag + '" --notes-file <notes>');
  }
  return lines;
}

/**
 * The daily check (--daily, crew/scripts/release-cadence.ts): plan at the 24-hour important floor, then let
 * decideDaily pick the trigger, if any; NO_RELEASE_PR becomes a blocked decision only when a trigger
 * is due, and NOTES_MISSING stops only a cut decision (no version to cut today needs no notes). decision is null when the plan's refusal stands on its own (a freeze, nothing green,
 * FLOOR_UNKNOWN, a non-fast-forward, a version stamped on an unrelated commit); lines then say which
 * important changes are still waiting on the gate. A plan that cleared while the daily check itself
 * cannot date stable is held as FLOOR_UNKNOWN, so a null decision never reaches a cut.
 */
export function planDaily(o: PlanOptions & { fragmentsDir?: string }): { planned: PlanResult; decision: DailyDecision | null; lines: string[]; important: ImportantChange[] } {
  const { git, gh, repo } = o;
  const planned = planRelease({ ...o, floorHours: IMPORTANT_FLOOR_HOURS });
  const stable = git(['rev-parse', '--verify', '-q', 'refs/remotes/origin/stable^{commit}']);
  const prev = stable.ok ? stable.out : null;
  const main = git(['rev-parse', '--verify', '-q', 'refs/remotes/origin/main^{commit}']);
  const moved = prev ? stableMovedAt(git, gh, repo, prev) : null;
  const released = lastReleased(prev, moved);
  const noReleasePr = !planned.ok && planned.code === 'NO_RELEASE_PR';
  const sha = planned.ok ? planned.plan.sha
    : planned.code === 'REFUSED_FLOOR' ? planned.plan?.sha
    : noReleasePr || (!planned.ok && planned.code === 'NOTES_MISSING') ? planned.sha
    : planned.code === 'NOTHING_NEW' ? released ?? undefined
    : undefined;
  const fragResolved = resolveFragmentsDir(git, o.fragmentsDir);
  const effectiveFragDir = fragResolved.ok && fragResolved.dir ? fragResolved.dir : o.fragmentsDir;
  if (!sha || !main.ok || (moved && moved.at === null)) {
    const waiting = main.ok ? importantChanges(git, released, main.out, effectiveFragDir) : [];
    const why = moved && moved.at === null ? moved.why : 'origin/main does not resolve';
    const held: PlanResult = planned.ok ? { ok: false, code: 'FLOOR_UNKNOWN', message: why + '; the daily check cannot pick a trigger, so nothing is cut', next: 'none until the next daily run can date stable', plan: planned.plan } : planned;
    return { planned: held, decision: null, lines: waiting.length ? ['IMPORTANT_UNGATED: ' + waiting.map(c => c.kind + ' in ' + (c.pr ? '#' + c.pr : c.commit.slice(0, 12))).join(', ') + ' is on main but no cut can run (below)'] : [], important: [] };
  }
  if (planned.ok && planned.plan.floor.verdict === 'finishing') return { planned, decision: { action: 'cut', trigger: null, lines: ['DAILY: cut (finishing the cut that already moved stable)'] }, lines: [], important: [] };
  const important = importantChanges(git, released, sha, effectiveFragDir);
  const decision = decideDaily({
    now: o.now?.() ?? Date.now(), scheduled: Boolean(o.scheduled), candidate: sha, stableMovedAt: moved?.at ?? null, gatedChanges: sha !== released, mainAhead: main.out !== released, ...(moved?.at != null && moved.behind ? { lastRelease: moved.tag } : {}),
    important, ungated: importantChanges(git, sha, main.out, effectiveFragDir), releasePr: !noReleasePr,
  });
  return { planned, decision, lines: [], important };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.main) {
  if (process.argv.slice(2).some(a => /^--(?:incident|publish-20261213)/.test(a))) {
    console.error('The one-time workflow recovery cut has ended. No release was attempted.');
    process.exit(1);
  }
  const repo = arg('--repo');
  const dryRun = process.argv.includes('--dry-run');
  const summary = arg('--summary');
  const security = arg('--security');
  const regression = arg('--regression');
  const waiverArg = arg('--benchmark-waiver');
  const empty = (flag: string, value: string | undefined) => process.argv.includes(flag) && (!value || value.startsWith('--'));
  if (!repo || empty('--security', security) || empty('--regression', regression) || empty('--benchmark-waiver', waiverArg)) {
    console.error('usage: release-cut.ts --repo owner/name [--ref <sha>] [--security <reason naming GHSA-…|CVE-…|#n> | --regression <reason naming #n and the v<X> it worked in>] [--benchmark-waiver <why the HOLD is accepted>] [--daily [--fragments-dir <dir>]] [--dry-run] [--summary <file>] [--required-check <name>] [--backstop-check <name>] [--notes-ref <ref>]');
    process.exit(2);
  }
  const scheduled = process.env.GITHUB_EVENT_NAME === 'schedule';
  const daily = process.argv.includes('--daily');
  if (daily && (arg('--ref') || security !== undefined || regression !== undefined || waiverArg !== undefined)) {
    console.error('release-cut.ts: --daily picks its own candidate and trigger; run --ref, --security, --regression or --benchmark-waiver without it');
    process.exit(2);
  }
  const git = gitIn(process.cwd());
  const emit = (lines: string[]) => {
    for (const l of lines) console.log(l);
    if (summary) fs.appendFileSync(summary, lines.map(l => '- ' + l).join('\n') + '\n');
  };
  const annotate = (level: 'notice' | 'warning' | 'error', code: string, text: string) => {
    if (process.env.GITHUB_ACTIONS === 'true') console.log('::' + level + ' title=release-cut ' + code + '::' + text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A'));
  };
  const options = { repo, ref: arg('--ref'), git, gh: runGh, requiredCheck: arg('--required-check'), backstopCheck: arg('--backstop-check'), notesRef: arg('--notes-ref'), fragmentsDir: arg('--fragments-dir'), scheduled, security, regression };
  let planned: PlanResult;
  let trigger: Trigger | 'hand' | null = 'hand';
  let important: ImportantChange[] = [];
  if (daily) {
    const day = planDaily(options);
    planned = day.planned;
    trigger = day.decision?.trigger ?? null;
    important = day.important;
    emit([...(day.decision?.lines ?? []), ...day.lines]);
    // A day with no trigger or a trigger still under its floor is the policy working: exit 0 with a
    // notice. A due cut that cannot run (NO_RELEASE_PR, STABLE_STALE) goes red so someone acts; a dry
    // run has answered and exits 0. Every refusal the decision did not absorb keeps its own exit.
    const d = day.decision;
    if (d && d.action !== 'cut') {
      const red = d.action === 'blocked';
      annotate(red ? (dryRun ? 'warning' : 'error') : 'notice', red ? d.lines[0]!.split(':')[0]! : 'daily', d.lines[0]!);
      process.exit(red && !dryRun ? 1 : 0);
    }
  } else {
    planned = planRelease(options);
  }
  if (!planned.ok) {
    emit([planned.code + ': ' + planned.message, ...(planned.next ? ['NEXT_ALLOWED: ' + planned.next] : []), ...(planned.skipped ?? []).map(s => 'SKIPPED: ' + s), ...(planned.plan ? describePlan(planned.plan, false, repo) : [])]);
    // A dry run that is refused has done its job, so it warns; a crash or bad arguments still fail it. A floor
    // hold on the schedule is the policy working, not a fault. Every other refusal goes red so someone looks.
    const hold = dryRun || (planned.code === 'REFUSED_FLOOR' && scheduled);
    if (planned.code !== 'NOTHING_NEW' && (dryRun || planned.code !== 'NO_GREEN_COMMIT')) annotate(dryRun ? 'warning' : hold ? 'notice' : 'error', planned.code, planned.code + ': ' + planned.message + (planned.next ? ' NEXT_ALLOWED: ' + planned.next : ''));
    process.exit(planned.code === 'NOTHING_NEW' || hold ? 0 : 1);
  }
  // The weekly benchmark (crew/lib/release-benchmark.ts): every cut plan prints its BENCHMARK: line; with
  // BENCHMARK.hold on, a standing HOLD waits, goes red or refuses the cut as benchmarkGate says.
  const p = planned.plan;
  const waiver = waiverArg !== undefined ? sanitizeReason(waiverArg) : p.tagExists === 'same' ? waiverFromTag(git, p.tag) : null;
  const benchOf = (read: Records) => benchmarkStatus({ read, git, candidate: p.sha, stable: p.behind?.sha ?? p.prevStable, now: Date.now() });
  let bench: BenchmarkStatus;
  try { bench = benchOf(readRecords(runGh)); } catch (e) { bench = benchOf({ ok: false, why: 'the records could not be judged: ' + String(e).replace(/\s+/g, ' ').slice(0, 200) }); }
  const handFrag = trigger === 'hand' ? resolveFragmentsDir(git, options.fragmentsDir) : null;
  const handFragDir = handFrag?.ok && handFrag.dir ? handFrag.dir : options.fragmentsDir;
  const gate = benchmarkGate(bench, { trigger: p.floor.verdict === 'finishing' ? null : trigger, important: trigger === 'hand' ? importantChanges(git, p.behind?.sha ?? p.prevStable, p.sha, handFragDir) : important, exception: p.exception?.kind ?? null, waiver });
  const described = describePlan(p, dryRun && gate.action === 'pass', repo), at = described.findIndex(l => l.startsWith('DRY_RUN:'));
  described.splice(at < 0 ? described.length : at, 0, bench.line, ...(gate.line ? [gate.line] : []));
  emit(described);
  if (gate.level && gate.line) annotate(gate.action === 'refuse' && dryRun ? 'warning' : gate.level, gate.code ?? 'BENCHMARK', gate.line);
  if (gate.action !== 'pass') process.exit(gate.action === 'refuse' && !dryRun ? 1 : 0);
  if (summary) fs.appendFileSync(summary, '\n<details><summary>Release notes</summary>\n\n' + planned.plan.notes + '\n</details>\n');
  else console.log('--- notes ---\n' + planned.plan.notes);
  if (dryRun) process.exit(0);
  const run = process.env.GITHUB_RUN_ID;
  const checks: StableChecks = { backstop: options.backstopCheck ?? BACKSTOP_CHECK, runUrl: run && process.env.GITHUB_SERVER_URL + '/' + repo + '/actions/runs/' + run };
  const cut = cutRelease(planned.plan, { repo, git, gh: runGh, checks, waiver: BENCHMARK.hold && bench.state === 'hold' ? waiver : null });
  emit(cut.lines);
  process.exit(cut.ok ? 0 : 1);
}
