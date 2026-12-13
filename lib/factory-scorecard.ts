/**
 * factory-scorecard — one window of a repository's shipping numbers, read from
 * GitHub through `gh` (bin/gstack-factory-scorecard; /retro Step 7.5;
 * crew/docs/recommended-harness.md#the-factory-scorecard). Every line prints its
 * counting rule next to the number, and a line whose input cannot be read says
 * so ("unavailable: <reason>") instead of printing 0.
 *
 * The window is [now - since-days, now): every input below counts an item only
 * when its timestamp falls inside it (inWindow), so a past window does not
 * count anything that happened after it. Attributes are read as they are now
 * (a run's latest conclusion, an issue's latest closed_at, artifacts that have
 * not expired). A merged-PR, gate-run or release read that runs past MAX_PAGES
 * marks its line unavailable instead of printing a partial count.
 *
 * Inputs, all REST reads (no write, no paid work):
 *   merged PRs           pulls?state=closed&base=<base>, merged_at inside the window;
 *                        crew = --crew logins, else author_association OWNER/MEMBER/COLLABORATOR
 *   lead time            PR created_at -> merged_at (median, p90); ready -> merged when
 *                        a PR comment matches --ready-marker (first such comment)
 *   gate runs            <gate workflow> runs in the window (workflow_dispatch by default),
 *                        kind by head branch (train/<nonce>) and run title (screen #, backstop);
 *                        cost from the run's report-verdict artifact (collector-outcomes.json
 *                        .verdict.costUsd), else the "**$N** rule/judge cost" / "cost=$N" line of
 *                        the PR's verdict comment (used by one run per PR), else unknown
 *   flaky events         flake-records-a<n> artifacts of gate runs (paid, one record per case
 *                        that failed once and passed its one rerun) and flake-ledger-* artifacts
 *                        of <free workflow> runs on <base> (free-suite serial retries); the same
 *                        two sources the daily flaky pass reads; a main push that reused its PR's
 *                        run (no shard artifacts, `reuse` job green; reuseChecker) is left out
 *   issues               search/issues created / closed inside the window
 *   releases             releases published inside the window (drafts excluded)
 *   self-plumbing PRs    only with --plumbing-paths: pulls/<n>/files of each merged PR; the PR
 *                        counts when every changed path (and a rename's old path) matches a glob
 *
 * Reads are injectable (ScorecardSource) so the tests replay recorded gh
 * responses from a fixture file and never touch the network.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { prReviewHistory } from './pr-review-history';
import { globToRegExp } from './ship-policy';
import { extractReceipt, hasUnclosedReceiptBlock, parseReceiptRuns } from './ship-receipt';
import {
  GH_CLIENT, createdFilter, downloadRunArtifacts, filesUnder, historyFetcher, listWorkflowRuns, readFlakeLedgerDir, reuseChecker, unavailableReason,
  type GhClient,
} from '../scripts/lib/ci-history';

export interface ScorecardSource {
  getJson(apiPath: string): unknown;
  /** Downloaded, unzipped artifact directories of one run whose names match, keyed by artifact name; one listing per call, and `match` sees every name in it. */
  artifactDirs(runId: number, match: (name: string) => boolean): Map<string, string>;
}

export interface ScorecardOptions {
  repo: string;
  base: string;
  now: number;
  sinceDays: number;
  /** Crew logins; null means the author_association rule. */
  crew: string[] | null;
  gateWorkflow: string;
  gateEvent: string | null;
  freeWorkflow: string;
  trainPrefix: string;
  readyMarker: RegExp;
  /** Matches a review pass count in the PR body (the ship receipt's "passes": N) or a comment; the first captured number is the count. */
  passMarker: RegExp;
  /** The review-pass cap (passes at or above it are counted as capped). */
  passCap: number;
  /** Newest runs whose artifacts are read; the rest count without cost or flake data. */
  maxArtifactRuns: number;
  /** Globs for the repository's own tooling (--plumbing-paths, parsePlumbingPaths); unset or empty leaves the self-plumbing row "not configured". */
  plumbingPaths?: string[] | null;
}

export const DEFAULTS = {
  base: 'main', sinceDays: 7, gateWorkflow: 'evals.yml', gateEvent: 'workflow_dispatch', freeWorkflow: 'free-tests.yml',
  trainPrefix: 'train/', readyMarker: 'READY #\\d+|SHIP_RECEIPT:|gstack-ship-receipt',
  passMarker: '"passes"\\s*:\\s*(\\d+)|\\bpasses=(\\d+)|\\bREVIEW_PASS(?:ES)?[:= ]\\s*(\\d+)', passCap: 2, maxArtifactRuns: 60,
} as const;

export const CREW_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const PAGE = 100;
const MAX_PAGES = 20;
const pageCap = (what: string) => new Error(`${what} ran past ${MAX_PAGES} pages of ${PAGE}; a partial count is not reported`);
const COST_LINE = /\*\*\$(\d+(?:\.\d+)?)\*\* rule\/judge cost|\bcost=\$(\d+(?:\.\d+)?)/g;

export interface MergedPr {
  number: number; author: string; association: string; crew: boolean; title: string;
  createdAt: string; mergedAt: string; readyAt: string | null; commentCostUsd: number | null; passes: number | null;
}
export type GateKind = 'train' | 'screen' | 'backstop' | 'other';
export type GateOutcome = 'green' | 'red' | 'cancelled';
export type BisectCostStatus = 'none' | 'known' | 'partial' | 'unknown';
export interface BisectCostSummary {
  status: BisectCostStatus;
  costUsd: number | null;
  knownUsd: number;
  expectedPrefixes: number | null;
  observedPrefixes: number;
}
export interface GateRun {
  id: number; kind: GateKind; outcome: GateOutcome; createdAt: string; branch: string; title: string; pr: number | null;
  costUsd: number | null; costSource: 'artifact' | 'comment' | null; flakes: number; flakeRerunUsd: number;
  bisectCostStatus?: 'partial' | 'unknown'; bisectKnownUsd?: number;
}
/** retries is null when the run's artifacts could not be read. */
export interface FreeRetryRun { id: number; conclusion: string | null; retries: number | null }
export interface Scorecard {
  repo: string; base: string; windowStart: string; windowEnd: string;
  prs: MergedPr[]; gates: GateRun[]; freeRuns: FreeRetryRun[]; artifactRunsRead: number; passCap: number;
  /** Reused main pushes left out of freeRuns (reuseChecker), and the note naming runs it could not check. */
  freeRunsSkipped: number; freeRunsNote: string | null;
  /** Gate runs whose artifacts could not be read; they count without cost or flake data. */
  artifactErrors: number;
  issuesOpened: number | null; issuesClosed: number | null; releases: Array<{ tag: string; publishedAt: string }>;
  /** null when --plumbing-paths is unset; prs are the merged PRs counted as self-plumbing. */
  plumbing: { globs: string[]; prs: number[] } | null;
  unavailable: string[];
}
export interface ScorecardRow { id: string; metric: string; value: string; benchmark: string; rule: string }

/** The scorecard's one window, [start, end) as ISO instants; every windowed read filters through inWindow. */
export interface ScoreWindow { start: string; end: string }

export function scoreWindow(o: Pick<ScorecardOptions, 'now' | 'sinceDays'>): ScoreWindow {
  return { start: new Date(o.now - o.sinceDays * 86_400_000).toISOString(), end: new Date(o.now).toISOString() };
}

export function inWindow(at: unknown, w: ScoreWindow): boolean {
  const t = typeof at === 'string' ? Date.parse(at) : NaN;
  return t >= Date.parse(w.start) && t < Date.parse(w.end);
}

/** GitHub search's inclusive, whole-second range for the window: start rounded up, end one second before the next whole second at or after it. */
export function searchRange(w: ScoreWindow): string {
  const second = (ms: number) => new Date(Math.ceil(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `${second(Date.parse(w.start))}..${second(Math.ceil(Date.parse(w.end) / 1000) * 1000 - 1000)}`;
}

// --- Sources ---

export function ghSource(repo: string, cacheDir: string, client: GhClient = GH_CLIENT): ScorecardSource {
  const fetcher = historyFetcher(client);
  return {
    getJson: apiPath => client.getJson(apiPath),
    artifactDirs: (runId, match) => new Map(downloadRunArtifacts({ repo, run: { id: runId }, match, cacheDir, fetcher }).map(dir => [path.basename(dir), dir])),
  };
}

/** Recorded gh responses: { responses: { "<api path>": <json> }, artifacts: { "<run id>": { "<artifact name>": { "<file>": "<text>" } } } }. */
export interface FixtureFile { responses: Record<string, unknown>; artifacts?: Record<string, Record<string, Record<string, string>>> }

export function fixtureSource(fixture: FixtureFile, scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-scorecard-'))): ScorecardSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getJson: apiPath => {
      calls.push(apiPath);
      if (!(apiPath in fixture.responses)) throw new Error(`no recorded response for ${apiPath}`);
      return fixture.responses[apiPath];
    },
    artifactDirs: (runId, match) => {
      const dirs = new Map<string, string>();
      for (const [name, files] of Object.entries(fixture.artifacts?.[String(runId)] ?? {})) {
        if (!match(name)) continue;
        const dir = path.resolve(scratch, String(runId), name);
        for (const [file, text] of Object.entries(files)) {
          const target = path.resolve(dir, file);
          if (!target.startsWith(dir + path.sep)) throw new Error(`fixture artifact file escapes its directory: ${file}`);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, text);
        }
        dirs.set(name, dir);
      }
      return dirs;
    },
  };
}

// --- Reads ---

function pullsPage(source: ScorecardSource, o: ScorecardOptions, page: number): any[] {
  const body = source.getJson(`repos/${o.repo}/pulls?state=closed&base=${encodeURIComponent(o.base)}&sort=updated&direction=desc&per_page=${PAGE}&page=${page}`);
  return Array.isArray(body) ? body : [];
}

/** Every PR merged into base inside the window; pages stop once a page's oldest update predates the window. */
export function readMergedPrs(source: ScorecardSource, o: ScorecardOptions, w: ScoreWindow): MergedPr[] {
  const out: MergedPr[] = [];
  const crewLogins = o.crew ? new Set(o.crew.map(l => l.toLowerCase())) : null;
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw pageCap(`PRs updated since ${w.start}`);
    const pulls = pullsPage(source, o, page);
    for (const pr of pulls) {
      const mergedAt = typeof pr.merged_at === 'string' ? pr.merged_at : null;
      if (!mergedAt || !inWindow(mergedAt, w)) continue;
      const author = String(pr.user?.login ?? '');
      const association = String(pr.author_association ?? 'NONE');
      const comments = readComments(source, o.repo, Number(pr.number), { readyMarker: o.readyMarker, passMarker: o.passMarker, mergedAt });
      const bodyStr = String(pr.body ?? '');
      const held = receiptHistoryHeld(bodyStr);
      const bodyPasses = held ? null : (receiptRounds(bodyStr) ?? passCount(bodyStr, o.passMarker));
      out.push({ number: Number(pr.number), author, association, title: String(pr.title ?? ''),
        crew: crewLogins ? crewLogins.has(author.toLowerCase()) : CREW_ASSOCIATIONS.has(association),
        createdAt: String(pr.created_at), mergedAt, readyAt: comments.readyAt, commentCostUsd: comments.costUsd,
        passes: held ? null : (bodyPasses === null ? comments.passes : Math.max(bodyPasses, comments.passes ?? 0)) });
    }
    const oldest = pulls[pulls.length - 1]?.updated_at;
    if (pulls.length < PAGE || (typeof oldest === 'string' && oldest < w.start)) break;
  }
  return out.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
}

/** --plumbing-paths: comma-separated globs relative to the repository root (blanks and a leading ./ or / dropped, a trailing / means the whole folder); throws when none is left or a glob cannot compile. */
export function parsePlumbingPaths(text: string): string[] {
  const globs = text.split(',').map(s => s.trim().replace(/^\.?\/+/, '').replace(/\/$/, '/**')).filter(Boolean);
  if (globs.length === 0) throw new Error('needs at least one glob, comma-separated');
  for (const g of globs) try { globToRegExp(g); } catch (e: any) { throw new Error(`${g}: ${e.message}`); }
  return globs;
}

/** Neutral release-bookkeeping and documentation paths ignored when a PR also changes non-neutral paths. */
export const NEUTRAL_PLUMBING_PATHS = ['changelog.d/**', 'docs/**'] as const;

/** Canonical plumbing globs for gstack's own tooling (opt-in via --plumbing-paths). */
export const DEFAULT_PLUMBING_PATHS = [
  'bin/gstack-pregate*',
  'bin/gstack-review-*',
  'bin/gstack-ship-*',
  'bin/gstack-restamp',
  'bin/gstack-ci-carry',
  'scripts/**',
  '.github/**',
  'crew/**',
] as const;

/**
 * Merged PRs whose every non-neutral changed path (and a rename's old path) matches a glob.
 * Neutral release-bookkeeping paths (changelog.d/**, docs/**) are ignored when non-neutral paths exist;
 * a PR that lists no files or touches only neutral paths is not counted as self-plumbing.
 */
export function selfPlumbingPrs(source: ScorecardSource, repo: string, prs: MergedPr[], globs: string[]): number[] {
  const patterns = globs.map(globToRegExp);
  const neutral = NEUTRAL_PLUMBING_PATHS.map(globToRegExp);
  return prs.filter(pr => {
    const files: string[] = [];
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) throw pageCap(`changed files of PR #${pr.number}`);
      const body = source.getJson(`repos/${repo}/pulls/${pr.number}/files?per_page=${PAGE}&page=${page}`);
      if (!Array.isArray(body) || body.some(f => typeof f?.filename !== 'string')) throw new Error(`changed files of PR #${pr.number}: unexpected response`);
      const list = body as Array<{ filename: string; previous_filename?: unknown }>;
      for (const f of list) files.push(f.filename, ...(typeof f.previous_filename === 'string' ? [f.previous_filename] : []));
      if (list.length < PAGE) break;
    }
    if (files.length === 0) return false;
    const substantive = files.filter(file => !neutral.some(n => n.test(file)));
    return substantive.length > 0 && substantive.every(file => patterns.some(p => p.test(file)));
  }).map(pr => pr.number);
}

/** Whether a PR body carries receipt/runs history that is held due to uncounted or malformed entries. */
export function receiptHistoryHeld(body: string): boolean {
  const ex = extractReceipt(body), runs = parseReceiptRuns(body);
  if (!ex.found && !runs.found && !runs.unclosed && !hasUnclosedReceiptBlock(body)) return false;
  if (!runs.found && !runs.unclosed && ex.receipt && typeof ex.receipt.head !== 'string' && typeof (ex.receipt as unknown as Record<string, unknown>).passes === 'number') return false;
  return prReviewHistory(body).uncounted > 0;
}

/** Review rounds summed across a PR body's receipt and its runs block, null when uncounted or no receipt records a review run. */
export function receiptRounds(body: string): number | null {
  const runs = parseReceiptRuns(body);
  if (!extractReceipt(body).found && !runs.found && !runs.unclosed && !hasUnclosedReceiptBlock(body)) return null;
  const h = prReviewHistory(body);
  if (h.uncounted > 0) return null;
  return h.runs + h.stubs > 0 ? h.rounds : null;
}

/** The largest pass count the marker captures in a text, null when it never matches. */
export function passCount(text: string, marker: RegExp): number | null {
  let max: number | null = null;
  for (const m of text.matchAll(new RegExp(marker.source, marker.flags.includes('g') ? marker.flags : marker.flags + 'g'))) {
    const digits = m.slice(1).find(g => g !== undefined && /^\d+$/.test(g));
    if (digits === undefined) continue;
    const n = Number(digits);
    if (max === null || n > max) max = n;
  }
  return max;
}

/** The first READY-style comment's time (comments after the merge are ignored), the newest verdict comment's cost and the largest pass count, across every page of a PR's comments. */
export function readComments(source: ScorecardSource, repo: string, pr: number, m: { readyMarker: RegExp; passMarker: RegExp; mergedAt?: string }):
  { readyAt: string | null; costUsd: number | null; passes: number | null } {
  let readyAt: string | null = null;
  let costUsd: number | null = null;
  let passes: number | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = source.getJson(`repos/${repo}/issues/${pr}/comments?per_page=${PAGE}&page=${page}`);
    const comments = Array.isArray(body) ? body : [];
    for (const c of comments) {
      const text = String(c.body ?? '');
      const at = String(c.created_at ?? '');
      if (m.readyMarker.test(text) && (!m.mergedAt || at <= m.mergedAt) && (!readyAt || at < readyAt)) readyAt = at;
      for (const match of text.matchAll(COST_LINE)) costUsd = Number(match[1] ?? match[2]);
      const n = passCount(text, m.passMarker);
      if (n !== null && (passes === null || n > passes)) passes = n;
    }
    if (comments.length < PAGE) break;
  }
  return { readyAt, costUsd, passes };
}

export function classifyGate(run: { branch: string; title: string }, trainPrefix: string): GateKind {
  if (run.branch.startsWith(trainPrefix)) return 'train';
  if (/backstop/i.test(run.title)) return 'backstop';
  if (/screen #\d+/i.test(run.title)) return 'screen';
  return 'other';
}

export function gateOutcome(conclusion: string | null): GateOutcome {
  if (conclusion === 'success') return 'green';
  if (conclusion === 'cancelled' || conclusion === 'skipped') return 'cancelled';
  return 'red';
}

/** Cost from the verdict artifact (collector-outcomes.json .verdict.costUsd), null when absent or unreadable. */
export function verdictCost(dirs: string[]): number | null {
  for (const file of dirs.flatMap(dir => filesUnder(dir, base => base === 'collector-outcomes.json'))) {
    try {
      const cost = JSON.parse(fs.readFileSync(file, 'utf8'))?.verdict?.costUsd;
      if (typeof cost === 'number' && Number.isFinite(cost)) return Math.round(cost * 100) / 100;
    } catch { /* unreadable: no cost from this file */ }
  }
  return null;
}

/** Reconcile surviving bisect-prefix.json artifacts against train-bisect-plan (bisect.json), distinguishing complete, partial, and unknown bisect spend. */
export function bisectCostAccounting(dirs: string[], planDirs: string[] = [], opts: { requirePlan?: boolean } = {}): BisectCostSummary {
  let expectedPrefixShas: Set<string> | null = null;
  let planUnreadable = false;
  if (planDirs.length > 0) {
    const planFiles = planDirs.flatMap(dir => filesUnder(dir, base => base === 'bisect.json'));
    if (planFiles.length === 0) {
      planUnreadable = true;
    } else {
      const shas = new Set<string>();
      for (const file of planFiles) {
        try {
          const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (Array.isArray(plan?.prefixes) && plan.prefixes.length > 0 && plan.prefixes.every((p: unknown) => typeof p === 'string' && p.trim().length > 0)) {
            for (const sha of plan.prefixes as string[]) shas.add(sha.trim().toLowerCase());
          } else {
            planUnreadable = true;
          }
        } catch {
          planUnreadable = true;
        }
      }
      if (shas.size > 0) expectedPrefixShas = shas;
    }
  } else if (opts.requirePlan && dirs.length > 0) {
    planUnreadable = true;
  }
  let total = 0;
  let sawKnown = false;
  let sawUnknown = false;
  let observedFiles = 0;
  const seenPlanned = new Set<string>();
  const coveredPlanned = new Set<string>();
  const seenIdentities = new Set<string>();
  const matchPlannedSha = (recSha: string | null, dirShort: string | null): string | null => {
    if (!expectedPrefixShas) return null;
    if (recSha) {
      if (expectedPrefixShas.has(recSha)) return recSha;
      const byPrefix = [...expectedPrefixShas].filter(sha => sha.startsWith(recSha));
      return byPrefix.length === 1 ? byPrefix[0]! : null;
    }
    if (dirShort) {
      const byDir = [...expectedPrefixShas].filter(sha => sha.startsWith(dirShort));
      return byDir.length === 1 ? byDir[0]! : null;
    }
    return null;
  };
  for (const dir of dirs) {
    const files = filesUnder(dir, base => base === 'bisect-prefix.json');
    if (files.length === 0) { sawUnknown = true; continue; }
    const dirMatch = /-bisect-([0-9a-f]{12})$/i.exec(path.basename(dir));
    const dirShort = dirMatch ? dirMatch[1]!.toLowerCase() : null;
    for (const file of files) {
      observedFiles++;
      try {
        const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
        const recSha = typeof rec?.prefix_sha === 'string' && rec.prefix_sha.trim() ? rec.prefix_sha.trim().toLowerCase() : null;
        if (recSha && dirShort && !recSha.startsWith(dirShort)) { sawUnknown = true; continue; }
        let matchedPlanned: string | null = null;
        if (expectedPrefixShas) {
          matchedPlanned = matchPlannedSha(recSha, dirShort);
          if (!matchedPlanned || seenPlanned.has(matchedPlanned)) { sawUnknown = true; continue; }
          seenPlanned.add(matchedPlanned);
        } else {
          const identity = recSha ?? dirShort;
          if (identity) {
            if (seenIdentities.has(identity)) { sawUnknown = true; continue; }
            seenIdentities.add(identity);
          }
        }
        if (typeof rec?.cost_usd === 'number' && Number.isFinite(rec.cost_usd)) {
          total += rec.cost_usd;
          sawKnown = true;
          if (matchedPlanned) coveredPlanned.add(matchedPlanned);
        } else if (rec && Object.prototype.hasOwnProperty.call(rec, 'cost_usd')) {
          sawUnknown = true;
          if (Array.isArray(rec?.panels)) {
            for (const panel of rec.panels) {
              if (typeof panel?.cost_usd === 'number' && Number.isFinite(panel.cost_usd)) {
                total += panel.cost_usd;
                sawKnown = true;
              }
            }
          }
        } else if (Array.isArray(rec?.panels) && rec.panels.length > 0) {
          let panelUnknown = false;
          for (const panel of rec.panels) {
            if (typeof panel?.cost_usd === 'number' && Number.isFinite(panel.cost_usd)) {
              total += panel.cost_usd;
              sawKnown = true;
            } else {
              sawUnknown = true;
              panelUnknown = true;
            }
          }
          if (!panelUnknown && matchedPlanned) coveredPlanned.add(matchedPlanned);
        } else {
          sawUnknown = true;
        }
      } catch {
        sawUnknown = true;
      }
    }
  }
  if (planUnreadable) sawUnknown = true;
  if (expectedPrefixShas && coveredPlanned.size !== expectedPrefixShas.size) sawUnknown = true;
  const rounded = Math.round(total * 100) / 100;
  const expectedPrefixes = expectedPrefixShas ? expectedPrefixShas.size : null;
  if (expectedPrefixes === null && !planUnreadable && dirs.length === 0 && observedFiles === 0) {
    return { status: 'none', costUsd: null, knownUsd: 0, expectedPrefixes: null, observedPrefixes: 0 };
  }
  if (sawKnown && !sawUnknown) {
    return { status: 'known', costUsd: rounded, knownUsd: rounded, expectedPrefixes, observedPrefixes: observedFiles };
  }
  if (sawKnown) {
    return { status: 'partial', costUsd: null, knownUsd: rounded, expectedPrefixes, observedPrefixes: observedFiles };
  }
  return { status: 'unknown', costUsd: null, knownUsd: 0, expectedPrefixes, observedPrefixes: observedFiles };
}

/** Cost summed across bisect prefix artifacts (bisect-prefix.json .cost_usd, or legacy panel .cost_usd when .cost_usd is omitted); null when absent or any prefix/panel cost is unknown. */
export function bisectCost(dirs: string[], planDirs: string[] = []): number | null {
  return bisectCostAccounting(dirs, planDirs).costUsd;
}

/** gate-flake records (one per case that failed once and passed its rerun) and their known rerun spend. */
export function flakeRecords(dirs: string[]): { flakes: number; rerunUsd: number } {
  let flakes = 0;
  let rerunUsd = 0;
  for (const file of dirs.flatMap(dir => filesUnder(dir, base => base.endsWith('.jsonl')))) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec?.kind !== 'gate-flake') continue;
        flakes++;
        if (typeof rec.rerun_cost_usd === 'number') rerunUsd += rec.rerun_cost_usd;
      } catch { /* torn line */ }
    }
  }
  return { flakes, rerunUsd: Math.round(rerunUsd * 100) / 100 };
}

/** Gate runs in the window with kind, outcome, cost and flake records; artifacts are read for the newest maxArtifactRuns only. */
export function readGateRuns(source: ScorecardSource, o: ScorecardOptions, w: ScoreWindow, prCost: Map<number, number>): { gates: GateRun[]; artifactRunsRead: number; artifactErrors: number } {
  const query = [`status=completed`, `per_page=${PAGE}`, createdFilter(w.start, w.end),
    ...(o.gateEvent ? [`event=${encodeURIComponent(o.gateEvent)}`] : [])].join('&');
  const gates: GateRun[] = [];
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw pageCap('gate runs in the window');
    const body = source.getJson(`repos/${o.repo}/actions/workflows/${o.gateWorkflow}/runs?${query}&page=${page}`) as { workflow_runs?: any[] };
    const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
    for (const run of runs) {
      if (!inWindow(run.created_at, w) || (o.gateEvent && run.event !== o.gateEvent)) continue;
      const title = String(run.display_title ?? run.name ?? '');
      const branch = String(run.head_branch ?? '');
      const pr = Number(/#(\d+)/.exec(title)?.[1] ?? run.pull_requests?.[0]?.number ?? NaN);
      gates.push({ id: Number(run.id), kind: classifyGate({ branch, title }, o.trainPrefix), outcome: gateOutcome(run.conclusion ?? null),
        createdAt: String(run.created_at), branch, title, pr: Number.isFinite(pr) ? pr : null, costUsd: null, costSource: null, flakes: 0, flakeRerunUsd: 0 });
    }
    if (runs.length < PAGE) break;
  }
  gates.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const artifactRunsRead = Math.min(gates.length, o.maxArtifactRuns);
  const commentCostUsed = new Set<number>();
  let artifactErrors = 0;
  gates.forEach((gate, index) => {
    if (index < artifactRunsRead) {
      try {
        const dirs = source.artifactDirs(gate.id, name => /^(report-verdict|flake-records)-a\d+$/.test(name) || /-bisect-[0-9a-f]{12}$/.test(name) || name === 'train-bisect-plan');
        const named = (prefix: string) => [...dirs].filter(([name]) => name.startsWith(prefix)).map(([, dir]) => dir);
        const bisectDirs = [...dirs].filter(([name]) => /-bisect-[0-9a-f]{12}$/.test(name)).map(([, dir]) => dir);
        const bisectPlanDirs = dirs.has('train-bisect-plan') ? [dirs.get('train-bisect-plan')!] : [];
        const vCost = verdictCost(named('report-verdict-'));
        const bisect = bisectCostAccounting(bisectDirs, bisectPlanDirs, { requirePlan: true });
        if (bisect.status === 'partial' || bisect.status === 'unknown') {
          gate.costUsd = null;
          gate.costSource = null;
          gate.bisectCostStatus = bisect.status;
          if (bisect.status === 'partial') gate.bisectKnownUsd = bisect.knownUsd;
        } else if (bisect.status === 'known') {
          gate.costUsd = vCost !== null ? Math.round((vCost + bisect.costUsd!) * 100) / 100 : bisect.costUsd;
          if (gate.costUsd !== null) gate.costSource = 'artifact';
        } else {
          gate.costUsd = vCost;
          if (gate.costUsd !== null) gate.costSource = 'artifact';
        }
        const flakes = flakeRecords(named('flake-records-'));
        gate.flakes = flakes.flakes;
        gate.flakeRerunUsd = flakes.rerunUsd;
      } catch { artifactErrors++; }
    }
    if (gate.costUsd === null && !gate.bisectCostStatus && gate.pr !== null && prCost.has(gate.pr) && !commentCostUsed.has(gate.pr)) {
      gate.costUsd = prCost.get(gate.pr)!; gate.costSource = 'comment'; commentCostUsed.add(gate.pr);
    }
  });
  return { gates, artifactRunsRead, artifactErrors };
}

/**
 * Free-suite runs on base in the window and the flaky-pass entries their
 * flake-ledger-* artifacts hold. A read run that reused its pull request's run
 * (reuseChecker) is left out and counted in freeRunsSkipped; an unreadable run
 * and a run past maxArtifactRuns are kept, as before.
 */
export function readFreeRetries(source: ScorecardSource, o: ScorecardOptions, w: ScoreWindow): Pick<Scorecard, 'freeRuns' | 'freeRunsSkipped' | 'freeRunsNote'> {
  const client: GhClient = { getJson: p => source.getJson(p), downloadZip: () => { throw new Error('not used'); } };
  const runs = listWorkflowRuns(client, o.repo, o.freeWorkflow, { since: w.start, until: w.end, branch: o.base });
  const reuse = reuseChecker(client, o.repo);
  const freeRuns: FreeRetryRun[] = [];
  let freeRunsSkipped = 0;
  runs.forEach((run, index) => {
    if (index >= o.maxArtifactRuns) { freeRuns.push({ id: run.id, conclusion: run.conclusion, retries: 0 }); return; }
    const names: string[] = [];
    let retries: number | null;
    try {
      retries = [...source.artifactDirs(run.id, name => { names.push(name); return name.startsWith('flake-ledger-'); }).values()].flatMap(readFlakeLedgerDir).length;
    } catch { retries = null; }
    if (retries !== null && reuse.reused(run, names)) { freeRunsSkipped++; return; }
    freeRuns.push({ id: run.id, conclusion: run.conclusion, retries });
  });
  return { freeRuns, freeRunsSkipped, freeRunsNote: reuse.note() ?? null };
}

function searchCount(source: ScorecardSource, q: string): number | null {
  const body = source.getJson(`search/issues?q=${encodeURIComponent(q)}&per_page=1`) as { total_count?: number };
  return typeof body?.total_count === 'number' ? body.total_count : null;
}

/** Releases published inside the window, drafts excluded; every page is read, because GitHub orders releases by creation and a draft can be published long after it was created. */
export function readReleases(source: ScorecardSource, repo: string, w: ScoreWindow): Array<{ tag: string; publishedAt: string }> {
  const out: Array<{ tag: string; publishedAt: string }> = [];
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw pageCap(`releases published since ${w.start}`);
    const body = source.getJson(`repos/${repo}/releases?per_page=${PAGE}&page=${page}`);
    const releases = Array.isArray(body) ? body : [];
    out.push(...releases.filter(r => !r.draft && inWindow(r.published_at, w)).map(r => ({ tag: String(r.tag_name ?? ''), publishedAt: String(r.published_at) })));
    if (releases.length < PAGE) break;
  }
  return out;
}

/** Every read, each guarded: one unreadable input marks its lines unavailable and the rest still print. */
export function collectScorecard(source: ScorecardSource, o: ScorecardOptions): Scorecard {
  const w = scoreWindow(o);
  const card: Scorecard = { repo: o.repo, base: o.base, windowStart: w.start, windowEnd: w.end,
    prs: [], gates: [], freeRuns: [], freeRunsSkipped: 0, freeRunsNote: null, artifactRunsRead: 0, passCap: o.passCap, artifactErrors: 0, issuesOpened: null, issuesClosed: null, releases: [], plumbing: null, unavailable: [] };
  const guard = (what: string, fn: () => void) => { try { fn(); } catch (e) { card.unavailable.push(`${what}: ${unavailableReason(e)}`); } };
  guard('merged PRs', () => { card.prs = readMergedPrs(source, o, w); });
  const globs = o.plumbingPaths?.length ? o.plumbingPaths : null;
  if (globs) {
    card.plumbing = { globs, prs: [] };
    guard('self-plumbing PRs', () => { card.plumbing!.prs = selfPlumbingPrs(source, o.repo, card.prs, globs); });
  }
  guard('gate runs', () => {
    const prCost = new Map(card.prs.filter(p => p.commentCostUsd !== null).map(p => [p.number, p.commentCostUsd!] as const));
    Object.assign(card, readGateRuns(source, o, w, prCost));
  });
  guard('free retries', () => { Object.assign(card, readFreeRetries(source, o, w)); });
  guard('issues', () => {
    card.issuesOpened = searchCount(source, `repo:${o.repo} is:issue created:${searchRange(w)}`);
    card.issuesClosed = searchCount(source, `repo:${o.repo} is:issue closed:${searchRange(w)}`);
  });
  guard('releases', () => { card.releases = readReleases(source, o.repo, w); });
  return card;
}

// --- Arithmetic and rendering ---

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

export function hours(from: string, to: string): number { return (Date.parse(to) - Date.parse(from)) / 3_600_000; }

export function fmtHours(h: number | null): string {
  if (h === null) return 'n/a';
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

const pct = (num: number, den: number) => (den === 0 ? 'n/a' : `${Math.round((num / den) * 100)}%`);
const usd = (n: number) => `$${n.toFixed(2)}`;

/** What one of the best software factories would show on each line; the honest comparison lives in crew/docs/recommended-harness.md. */
export const BENCHMARKS: Record<string, string> = {
  merged: 'several merges a day, every day; outside contributions land in the same week',
  lead_time: 'median under 24h, p90 under 3 days (DORA elite: change lead time under a day)',
  ready_to_merge: 'under 2h from READY to merge; every merged PR carries a READY comment',
  review_passes: 'median 1 pass, few at the cap (a pass that finds nothing blocking is the exit; a PR at the cap ships with what is left named in the PR body)',
  gates: 'green on 95%+ of runs, cancelled near 0, cost known for every run',
  cost_per_merge: 'known, stable or falling week over week',
  red_train: 'under 5% of trains red (each red train costs a bisect and a rebuild)',
  flaky: '0 repeat cases; under 1 flaky case per 10 gates; free retries under 1% of runs',
  issues: 'closed >= opened over the window; nothing severe older than a week',
  releases: 'at least one tagged release a week, on schedule',
  plumbing: 'a small share that falls over time: most merges change the product, not the tooling that builds it',
};

export function scorecardRows(card: Scorecard): ScorecardRow[] {
  const crewPrs = card.prs.filter(p => p.crew);
  const lead = card.prs.map(p => hours(p.createdAt, p.mergedAt));
  const ready = card.prs.filter(p => p.readyAt).map(p => hours(p.readyAt!, p.mergedAt));
  const gates = card.gates;
  const by = (outcome: GateOutcome, kind?: GateKind) => gates.filter(g => g.outcome === outcome && (!kind || g.kind === kind)).length;
  const known = gates.filter(g => g.costUsd !== null);
  const knownUsd = known.reduce((s, g) => s + g.costUsd!, 0);
  const partialBisect = gates.filter(g => g.bisectCostStatus === 'partial');
  const unknownBisect = gates.filter(g => g.bisectCostStatus === 'unknown');
  const partialBisectUsd = partialBisect.reduce((s, g) => s + (g.bisectKnownUsd ?? 0), 0);
  const bisectParts = [
    ...(partialBisect.length ? [`${partialBisect.length} partial (${usd(partialBisectUsd)} observed)`] : []),
    ...(unknownBisect.length ? [`${unknownBisect.length} unknown`] : []),
  ];
  const bisectNote = bisectParts.length ? `; bisect cost incomplete: ${bisectParts.join(', ')}` : '';
  const trainRed = new Map<string, boolean>();
  for (const g of gates) if (g.kind === 'train' && g.outcome !== 'cancelled') trainRed.set(g.branch, trainRed.get(g.branch) || g.outcome === 'red');
  const redTrains = [...trainRed.values()].filter(Boolean).length;
  const flakes = gates.reduce((s, g) => s + g.flakes, 0);
  const flakeUsd = gates.reduce((s, g) => s + g.flakeRerunUsd, 0);
  const retries = card.freeRuns.reduce((s, r) => s + (r.retries ?? 0), 0);
  const retryRuns = card.freeRuns.filter(r => (r.retries ?? 0) > 0).length;
  const unreadableFree = card.freeRuns.filter(r => r.retries === null).length;
  const passes = card.prs.filter(p => p.passes !== null).map(p => p.passes!);
  const unavailable = (what: string) => card.unavailable.find(u => u.startsWith(what + ':'));
  const unavailableText = (what: string) => `unavailable (${unavailable(what)!.slice(what.length + 2)})`;
  const row = (id: string, metric: string, what: string | string[], value: () => string, rule: string): ScorecardRow => {
    const failed = (Array.isArray(what) ? what : [what]).find(w => unavailable(w));
    return { id, metric, value: failed ? unavailableText(failed) : value(), benchmark: BENCHMARKS[id]!, rule };
  };
  const plumbing = card.plumbing;
  const plumbingShare = () => (card.prs.length ? `${pct(plumbing!.prs.length, card.prs.length)} (${plumbing!.prs.length} of ${card.prs.length} merged PRs)` : 'n/a (no merges)');
  const paidFlakes = () => `${flakes} paid case(s) passed on their one rerun (rerun spend ${usd(flakeUsd)})${card.artifactErrors ? `; artifacts unreadable on ${card.artifactErrors} run(s)` : ''}`;
  const freeRetries = () => `${retries} free-suite retr${retries === 1 ? 'y' : 'ies'} in ${retryRuns} of ${card.freeRuns.length} runs${unreadableFree ? ` (${unreadableFree} unreadable)` : ''}${card.freeRunsSkipped ? `; ${card.freeRunsSkipped} reused main push(es) left out` : ''}${card.freeRunsNote ? `; ${card.freeRunsNote}` : ''}`;
  return [
    row('merged', 'Merged PRs', 'merged PRs', () => `${card.prs.length} (crew ${crewPrs.length}, outside ${card.prs.length - crewPrs.length})`,
      `merged_at inside the window, base ${card.base}; crew by login list or author_association OWNER/MEMBER/COLLABORATOR`),
    row('lead_time', 'Lead time, created to merged', 'merged PRs', () => `median ${fmtHours(percentile(lead, 0.5))}, p90 ${fmtHours(percentile(lead, 0.9))}`,
      'PR created_at to merged_at over the merged PRs above'),
    row('ready_to_merge', 'Lead time, READY to merged', 'merged PRs', () => `median ${fmtHours(percentile(ready, 0.5))}, p90 ${fmtHours(percentile(ready, 0.9))} (${ready.length} of ${card.prs.length} PRs with a READY comment)`,
      'first PR comment matching the READY marker, at or before merged_at; PRs without one are left out'),
    row('review_passes', 'Review passes per PR', 'merged PRs', () => `median ${percentile(passes, 0.5) ?? 'n/a'}, p90 ${percentile(passes, 0.9) ?? 'n/a'} (${passes.length} of ${card.prs.length} PRs report a pass count; ${passes.filter(n => n >= card.passCap).length} at the cap of ${card.passCap})`,
      'largest count matching the pass marker in the PR body (the ship receipt\'s "passes") or a PR comment; PRs without one are left out'),
    row('gates', 'Gate runs green / red / cancelled', 'gate runs', () => `${by('green')} / ${by('red')} / ${by('cancelled')}; known cost ${usd(knownUsd)} on ${known.length} of ${gates.length} runs${bisectNote}${unavailable('merged PRs') ? ' (comment costs unavailable: merged PRs unreadable)' : ''}`,
      'completed runs of the gate workflow in the window; cost from the verdict artifact, else the PR verdict comment (one run per PR)'),
    row('cost_per_merge', 'Known gate cost per merged PR', ['gate runs', 'merged PRs'], () => (card.prs.length ? `${usd(knownUsd / card.prs.length)} (${gates.length - known.length} runs without a known cost${bisectNote})` : 'n/a (no merges)'),
      'known gate cost divided by merged PRs; unknown-cost runs make this a floor'),
    row('red_train', 'Red-train rate', 'gate runs', () => `${pct(redTrains, trainRed.size)} (${redTrains} red of ${trainRed.size} trains; ${by('red', 'backstop')} red backstop, ${by('red', 'screen')} red screens)`,
      'distinct head branches starting with the train prefix, each counted once; cancelled runs excluded, and a branch with only cancelled runs left out; a train is red when any of its non-cancelled runs did not succeed, even if a later rebuild did'),
    row('flaky', 'Flaky events', [], () => `${unavailable('gate runs') ? unavailableText('gate runs') : paidFlakes()}; ${unavailable('free retries') ? unavailableText('free retries') : freeRetries()}`,
      `flake-records artifacts of the newest ${card.artifactRunsRead} gate runs and flake-ledger artifacts of free runs on the base branch, reused main pushes left out`),
    row('issues', 'Issues opened / closed', 'issues', () => `${card.issuesOpened ?? 'n/a'} / ${card.issuesClosed ?? 'n/a'}`, 'GitHub search: created, closed inside the window'),
    row('releases', 'Releases cut', 'releases', () => `${card.releases.length}${card.releases.length ? ` (${card.releases.map(r => r.tag).join(', ')})` : ''}`, 'releases published inside the window, drafts excluded'),
    plumbing
      ? row('plumbing', 'Self-plumbing PR share', ['merged PRs', 'self-plumbing PRs'], plumbingShare,
        `merged PRs whose every non-neutral changed path (and a rename's old path; ignoring ${NEUTRAL_PLUMBING_PATHS.map(g => `\`${g}\``).join(', ')} when other paths exist) matches one of: ${plumbing.globs.map(g => `\`${g}\``).join(', ')}; a PR with any other path or only neutral paths counts as product`)
      : row('plumbing', 'Self-plumbing PR share', [], () => 'not configured (pass --plumbing-paths)', 'off by default; --plumbing-paths <glob,glob> counts a merged PR whose every non-neutral changed path matches a glob'),
  ];
}

export function renderMarkdown(card: Scorecard, rows: ScorecardRow[]): string {
  const days = Math.round((Date.parse(card.windowEnd) - Date.parse(card.windowStart)) / 86_400_000);
  const esc = (s: string) => s.replace(/\|/g, '\\|');
  return [
    `## Factory scorecard: ${card.repo} (${card.windowStart.slice(0, 10)} to ${card.windowEnd.slice(0, 10)}, ${days} days)`, '',
    '| Metric | This window | One of the best factories would show | Counting rule |', '|---|---|---|---|',
    ...rows.map(r => `| ${r.metric} | ${esc(r.value)} | ${esc(r.benchmark)} | ${esc(r.rule)} |`), '',
    ...(card.unavailable.length ? ['Unavailable inputs: ' + card.unavailable.join('; '), ''] : []),
    `Sources: ${card.prs.length} merged PRs, ${card.gates.length} gate runs (artifacts read for ${card.artifactRunsRead}), ${card.freeRuns.length} free runs on ${card.base}. Read-only; no paid work.`, '',
  ].join('\n');
}

export function renderCsv(card: Scorecard, rows: ScorecardRow[]): string {
  const cell = (s: string) => `"${s.replace(/"/g, '""')}"`;
  return ['repo,window_start,window_end,metric_id,metric,value,benchmark,rule',
    ...rows.map(r => [card.repo, card.windowStart, card.windowEnd, r.id, r.metric, r.value, r.benchmark, r.rule].map(cell).join(','))].join('\n') + '\n';
}
