/**
 * Complexity Killer evidence collectors — thin read-only adapter composing
 * existing gstack analyzers (lib/ci-audit, lib/agent-prose-bill,
 * lib/retro-friction, lib/state-root, lib/spawn-sync) without duplicating
 * workflow parsing, GitHub REST caching, or token-tier math.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildProseBill, type ProseBillReport } from '../agent-prose-bill';
import { HistoryDiskCache } from '../ci-audit/cache';
import { runStaticCheckSuite } from '../ci-audit/checks/static-suite';
import { OFFLINE_GIT_FLAGS, offlineGitEnv, resolveThresholds } from '../ci-audit/config';
import {
  collectRepoRuntimeData,
  inferLocalGitHubOriginRepo,
  type CollectedRepoRuntime,
} from '../ci-audit/github';
import { compareAscii, discoverWorktreeSources, type DiscoveredSources } from '../ci-audit/sources';
import { validateRepoSlug } from '../ci-audit/speed-collect';
import { CiAuditError, type Finding as CiAuditFinding, type RepoVisibility } from '../ci-audit/types';
import {
  FetchGitHubTransport,
  GitHubActionsHistoryClient,
  resolveGitHubToken,
  type HistoryTransport,
} from '../github-actions-history';
import { remoteSlug } from '../remote-identity';
import type { ComplexityKillerResultCode } from '../result-codes-complexity-killer';
import { frictionBySkill, type SkillFriction } from '../retro-friction';
import { readRegularFileBounded } from '../safe-report-root';
import { spawnSync } from '../spawn-sync';
import { resolveStateRoot } from '../state-root';

export const COMPLEXITY_KILLER_SCHEMA_VERSION = 1 as const;
const MAX_LOCAL_FILE_BYTES = 512 * 1024;
const MAX_REVIEW_LOG_BYTES = 4 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;

export type Provenance = 'measured' | 'structural_zero_harm' | 'estimated' | 'unknown';
export type SavingsKind = 'deletion_only' | 'cache_effect' | 'mixed' | 'none';
export type FenceDisposition = 'KEEP' | 'NARROW' | 'REMOVE' | 'UNKNOWN';
export interface FenceAxes {
  worst_credible_harm: string;
  observed_frequency: string;
  downstream_detection: string;
  reversibility: string;
  recurring_cost_of_prevention: string;
}
export type HarmTier = 'tier1_irreversible' | 'tier2_reversible' | 'unknown';
export type CandidateBucket = 'safe_to_simplify' | 'needs_evidence' | 'protected';
export type CatchSignal =
  | 'confirmed_fix'
  | 'suspected_catch_unverified'
  | 'flake_same_sha'
  | 'structural_zero_harm'
  | 'unknown';
export type FailureClass =
  | 'secret_pii_leak'
  | 'supply_chain'
  | 'gate_integrity'
  | 'prod_reliability'
  | 'data_durability'
  | 'output_integrity'
  | 'review_integrity'
  | 'flow_efficiency'
  | 'unproven_or_unknown';
export type Disposition =
  | 'remove'
  | 'narrow'
  | 'merge'
  | 'move_off_critical_path'
  | 'make_advisory'
  | 'delegate_test_audit'
  | 'keep_protected'
  | 'keep_unknown';

export interface ComplexityKillerOptions {
  root: string;
  live: boolean;
  offline: boolean;
  repo?: string;
  days: number;
  gitDays: number;
  maxListCalls: number;
  maxJobCalls: number;
  deadlineSeconds: number;
  top: number;
  format: 'text' | 'markdown' | 'json';
  out?: string;
  publicSafe: boolean;
  allowPartial: boolean;
  noCache: boolean;
  today: string;
  verbose: boolean;
}

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  cwd: () => string;
  env?: Record<string, string | undefined>;
  transport?: HistoryTransport;
  nowMs?: () => number;
}

export class ComplexityKillerError extends Error {
  constructor(
    readonly code: ComplexityKillerResultCode,
    readonly exitCode: 2 | 3 | 4 | 70,
    message: string,
    readonly causeCode?: string,
    readonly fixOverride?: string,
  ) {
    super(message);
    this.name = 'ComplexityKillerError';
  }
}

export interface DataSourceStatus {
  name: 'workflows' | 'prose' | 'git' | 'review_logs' | 'github_ci';
  status: 'ok' | 'partial' | 'unavailable' | 'skipped';
  reason?: string;
  unlockHint?: string;
}

export interface HookEntry {
  relPath: string;
  bytes: number;
  content: string;
}

export interface GitHistoryEvidence {
  insideWorkTree: boolean;
  shallow: boolean;
  auditedSha: string | null;
  revertsCount: number | null;
  churnByPath: Record<string, number>;
  recentCommitsByPath: Record<string, string[]>;
  commitSubjectsBySha: Record<string, string>;
  provenance: Provenance;
  reason?: string;
}

export interface ReviewLogEvidence {
  available: boolean;
  stateRoot: string | null;
  slug: string | null;
  reviewPassCount: number;
  multiRoundBranchCount: number;
  zeroFindingSpecialistPasses: number;
  stoppedPasses: number;
  friction: SkillFriction[];
  reason?: string;
}

export interface LiveWorkflowCatchStats {
  workflowPath: string;
  totalRuns: number;
  failedRuns: number;
  sameShaFlakes: number;
  suspectedCatches: number;
  avoidableWasteMinutes: number;
  totalMinutes: number;
  estimatedUsd: number;
  isPaidOnRepo: boolean;
  isStandardFreeOnPublic: boolean;
  topSlowJobName: string | null;
  topSlowJobMinutes: number;
}

export interface LiveCiEvidence {
  mode: 'offline' | 'live' | 'degraded';
  repo: string | null;
  visibility: RepoVisibility;
  coverage: 'exact' | 'lower_bound' | 'offline';
  truncated: boolean;
  truncationFlags: string[];
  runtime: CollectedRepoRuntime | null;
  workflowStats: Record<string, LiveWorkflowCatchStats>;
  reason?: string;
  cacheWarning?: string;
}

export interface CollectedEvidence {
  repoRoot: string;
  today: string;
  mode: 'offline' | 'live' | 'degraded';
  sources: DataSourceStatus[];
  worktree: DiscoveredSources;
  staticFindings: CiAuditFinding[];
  prose: ProseBillReport | null;
  proseReason?: string;
  hooks: HookEntry[];
  git: GitHistoryEvidence;
  reviews: ReviewLogEvidence;
  liveCi: LiveCiEvidence;
}

export interface CandidateCost {
  provenance: Provenance;
  savings_kind?: SavingsKind;
  estimated_usd: number | null;
  billing_basis: string;
  machine_minutes: number | null;
  human_delay_minutes: number | null;
  always_on_tokens: number | null;
  churn_commits: number | null;
  summary: string;
}

export interface CandidateHarm {
  tier: HarmTier;
  failure_class: FailureClass;
  catch_signal: CatchSignal;
  backstops: string[];
  summary: string;
}

export interface CandidateAction {
  disposition: Disposition;
  target: string;
  recipe: string;
  lock_reason?: string;
}

export interface CandidateReversal {
  focused_check: string;
  check_provenance: 'verified_command' | 'suggested_check';
  pre_commit_rollback: string;
  post_commit_rollback: string;
  branch_protection_note?: string;
}

export interface Candidate {
  id: string;
  title: string;
  surface: 'ci_workflow' | 'agent_prose' | 'git_hook' | 'review_process';
  bucket: CandidateBucket;
  fence_disposition?: FenceDisposition;
  original_failure_context?: string;
  fence_axes?: FenceAxes;
  evidence_kind: 'measured' | 'structural_zero_harm' | 'estimated' | 'unknown';
  cost: CandidateCost;
  harm: CandidateHarm;
  action: CandidateAction;
  reversal: CandidateReversal;
}

export interface ComplexityKillerReport {
  schema_version: 1;
  generated_at: string;
  repo_root: string;
  audited_sha: string | null;
  mode: 'offline' | 'live' | 'degraded';
  coverage: 'exact' | 'partial' | 'offline';
  data_sources: DataSourceStatus[];
  ranking_policy: {
    unit_separation: 'strict_lexicographic_no_mixed_sums';
    keys: string[];
  };
  headline: Candidate | null;
  buckets: {
    safe_to_simplify: Candidate[];
    needs_evidence: Candidate[];
    protected: Candidate[];
  };
  fence_totals: Record<FenceDisposition, number>;
  totals: {
    safe_to_simplify: number;
    needs_evidence: number;
    protected: number;
    total_candidates: number;
  };
  warnings: string[];
}

const MERGE_OR_REBASE_RE = /^(?:Merge\s+(?:pull request|branch|remote-tracking)|Rebase\b)/i;

export function translateCiAuditError(err: CiAuditError): ComplexityKillerError {
  const map: Record<string, { code: ComplexityKillerResultCode; exit: 2 | 3 | 4 | 70 }> = {
    CI_AUDIT_GH_MISSING: { code: 'COMPLEXITY_KILLER_GH_MISSING', exit: 3 },
    CI_AUDIT_GH_UNAUTHENTICATED: { code: 'COMPLEXITY_KILLER_GH_UNAUTHENTICATED', exit: 3 },
    CI_AUDIT_REPO_NOT_FOUND: { code: 'COMPLEXITY_KILLER_REPO_NOT_FOUND', exit: 3 },
    CI_AUDIT_RATE_LIMIT_LOW: { code: 'COMPLEXITY_KILLER_RATE_LIMIT', exit: 3 },
    CI_AUDIT_GH_API_ERROR: { code: 'COMPLEXITY_KILLER_GH_API_ERROR', exit: 3 },
    CI_AUDIT_TRUNCATED: { code: 'COMPLEXITY_KILLER_PARTIAL', exit: 4 },
    CI_AUDIT_UNSAFE_OUTPUT_PATH: { code: 'COMPLEXITY_KILLER_UNSAFE_OUTPUT_PATH', exit: 2 },
    CI_AUDIT_USAGE: { code: 'COMPLEXITY_KILLER_USAGE', exit: 2 },
  };
  const hit = map[err.code] ?? { code: 'COMPLEXITY_KILLER_GH_API_ERROR' as const, exit: 3 as const };
  return new ComplexityKillerError(hit.code, hit.exit, err.message, err.code);
}

function runGit(repoRoot: string, args: string[], trim = true): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync('git', [...OFFLINE_GIT_FLAGS, '-c', 'core.quotePath=false', '-c', 'diff.relative=false', '-C', repoRoot, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...offlineGitEnv(), GIT_NO_LAZY_FETCH: '1' },
  });
  const rawOut = String(res.stdout ?? '');
  return {
    ok: res.status === 0 && !res.error,
    stdout: trim ? rawOut.trim() : rawOut.replace(/\r?\n$/, ''),
    stderr: String(res.stderr ?? '').trim(),
  };
}

function collectGitHistory(repoRoot: string, gitDays: number, today: string): GitHistoryEvidence {
  const empty = (reason: string, insideWorkTree = false, shallow = false, auditedSha: string | null = null): GitHistoryEvidence => ({
    insideWorkTree, shallow, auditedSha, revertsCount: null,
    churnByPath: {}, recentCommitsByPath: {}, commitSubjectsBySha: {},
    provenance: 'unknown', reason,
  });
  const inside = runGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout !== 'true') return empty('not_a_git_repo');
  const head = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const auditedSha = head.ok && /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/i.test(head.stdout) ? head.stdout : null;
  const shallowRes = runGit(repoRoot, ['rev-parse', '--is-shallow-repository']);
  if (shallowRes.ok && shallowRes.stdout === 'true') return empty('shallow_clone', true, true, auditedSha);

  const prefixRes = runGit(repoRoot, ['rev-parse', '--show-prefix'], false);
  if (!prefixRes.ok) return empty('git_prefix_unavailable', true, false, auditedSha);
  const rawPrefix = prefixRes.stdout.replace(/\\/g, '/');
  const prefix = rawPrefix ? (rawPrefix.endsWith('/') ? rawPrefix : rawPrefix + '/') : '';

  const untilMs = Date.parse(today + 'T23:59:59Z');
  const sinceIso = new Date((Number.isNaN(untilMs) ? Date.now() : untilMs) - gitDays * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const log = runGit(repoRoot, [
    'log', '--since=' + sinceIso, '--until=' + today + 'T23:59:59Z',
    '--max-count=300', '--name-only', '--format=__COMMIT__%H%x09%s',
    ...(prefix ? ['--', '.'] : []),
  ], false);
  if (!log.ok) return empty('git_log_unavailable', true, false, auditedSha);

  let revertsCount = 0;
  const churnByPath: Record<string, number> = Object.create(null);
  const recentCommitsByPath: Record<string, string[]> = Object.create(null);
  const commitSubjectsBySha: Record<string, string> = Object.create(null);
  let currentSubject = '';
  for (const rawLine of log.stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;
    if (line.startsWith('__COMMIT__')) {
      const payload = line.slice('__COMMIT__'.length);
      const tab = payload.indexOf('\t');
      const sha = tab >= 0 ? payload.slice(0, tab) : payload;
      currentSubject = tab >= 0 ? payload.slice(tab + 1).trim() : '';
      if (sha) commitSubjectsBySha[sha] = currentSubject;
      if (/^Revert\s+"/i.test(currentSubject)) revertsCount++;
      continue;
    }
    const posix = line.replace(/\\/g, '/');
    if (prefix && !posix.startsWith(prefix)) continue;
    const relPath = prefix ? posix.slice(prefix.length) : posix;
    if (!relPath) continue;
    churnByPath[relPath] = (churnByPath[relPath] ?? 0) + 1;
    if (!recentCommitsByPath[relPath]) recentCommitsByPath[relPath] = [];
    if (recentCommitsByPath[relPath].length < 5 && currentSubject) {
      recentCommitsByPath[relPath].push(currentSubject);
    }
  }
  return {
    insideWorkTree: true, shallow: false, auditedSha, revertsCount,
    churnByPath, recentCommitsByPath, commitSubjectsBySha, provenance: 'measured',
  };
}

function collectHooks(repoRoot: string): HookEntry[] {
  const dirs = ['.husky', '.githooks'];
  const entries: HookEntry[] = [];
  for (const dir of dirs) {
    const absDir = path.join(repoRoot, dir);
    let names: string[];
    try {
      const lst = fs.lstatSync(absDir);
      if (!lst.isDirectory() || lst.isSymbolicLink()) continue;
      names = fs.readdirSync(absDir).sort(compareAscii);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith('_') || name === '.' || name === '..') continue;
      const full = path.join(absDir, name);
      try {
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const read = readRegularFileBounded(full, MAX_LOCAL_FILE_BYTES);
        if (read.oversize) continue;
        const content = read.data.toString('utf8');
        if (content.includes('\u0000')) continue;
        entries.push({ relPath: dir + '/' + name, bytes: read.data.length, content });
      } catch {
        continue;
      }
    }
  }
  return entries;
}

function sanitizeSafeSlug(raw: string): string | null {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..' || /^\.+$/.test(cleaned)) return null;
  return cleaned;
}

/** Pure in-memory slug derivation (matches gstack-slug / lib/remote-identity without reading untrusted marker text). */
export function deriveReadOnlySlug(repoRoot: string, env?: Record<string, string | undefined>): string {
  const e = env ?? process.env;
  const override = sanitizeSafeSlug(e.GSTACK_PROJECT_SLUG ?? '');
  if (override) return override;
  // Match bin/gstack-slug: regular .gstack-project marker selects folder basename without trusting file contents.
  let hasProjectMarker = false;
  try {
    const st = fs.lstatSync(path.join(repoRoot, '.gstack-project'));
    hasProjectMarker = st.isFile() && !st.isSymbolicLink();
  } catch { /* absent */ }
  if (!hasProjectMarker) {
    const res = spawnSync('git', [...OFFLINE_GIT_FLAGS, '-C', repoRoot, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env: offlineGitEnv(),
    });
    if (res.status === 0 && res.stdout.trim()) {
      const slug = sanitizeSafeSlug(remoteSlug(res.stdout.trim()));
      if (slug) return slug;
    }
  }
  return sanitizeSafeSlug(path.basename(repoRoot) || 'repo') ?? 'repo';
}

function collectLocalReviewLogs(
  repoRoot: string,
  days: number,
  today: string,
  env?: Record<string, string | undefined>,
): ReviewLogEvidence {
  const empty = (reason: string, stateRoot: string | null = null, slug: string | null = null): ReviewLogEvidence => ({
    available: false, stateRoot, slug, reviewPassCount: 0, multiRoundBranchCount: 0,
    zeroFindingSpecialistPasses: 0, stoppedPasses: 0, friction: [], reason,
  });
  let stateRoot: string;
  try {
    stateRoot = resolveStateRoot(env ?? process.env);
  } catch {
    return empty('state_root_unavailable');
  }
  const slug = deriveReadOnlySlug(repoRoot, env);
  const projDir = path.join(stateRoot, 'projects', slug);
  let files: string[];
  try {
    const st = fs.lstatSync(projDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return empty('no_local_review_logs', stateRoot, slug);
    files = fs.readdirSync(projDir).sort(compareAscii);
  } catch {
    return empty('no_local_review_logs', stateRoot, slug);
  }

  const untilMs = Date.parse(today + 'T23:59:59Z');
  const safeUntil = Number.isNaN(untilMs) ? Date.now() : untilMs;
  const sinceMs = safeUntil - days * 86_400_000;

  let reviewPassCount = 0;
  let multiRoundBranchCount = 0;
  let zeroFindingSpecialistPasses = 0;
  let stoppedPasses = 0;
  for (const name of files.filter((f) => f.endsWith('-reviews.jsonl'))) {
    const full = path.join(projDir, name);
    try {
      if (fs.lstatSync(full).isSymbolicLink()) continue;
      const read = readRegularFileBounded(full, MAX_REVIEW_LOG_BYTES);
      if (read.oversize) continue;
      let maxPass = 0;
      for (const line of read.data.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const rec = parsed as Record<string, unknown>;
        const tsRaw = rec.timestamp;
        if (typeof tsRaw === 'string' || typeof tsRaw === 'number') {
          const tsMs = typeof tsRaw === 'number' ? tsRaw : Date.parse(tsRaw);
          if (!Number.isNaN(tsMs) && (tsMs < sinceMs || tsMs > safeUntil)) continue;
        }
        reviewPassCount++;
        const passNum = typeof rec.pass === 'number' ? rec.pass : 0;
        if (passNum > maxPass) maxPass = passNum;
        if (rec.status === 'stopped' || rec.status === 'blocked') stoppedPasses++;
        if (rec.status === 'clean' && rec.issues_found === 0 && typeof rec.skill === 'string') {
          zeroFindingSpecialistPasses++;
        }
      }
      if (maxPass > 1) multiRoundBranchCount++;
    } catch {
      continue;
    }
  }

  const readLines = (fileName: string): string[] => {
    const full = path.join(projDir, fileName);
    try {
      if (fs.lstatSync(full).isSymbolicLink()) return [];
      const r = readRegularFileBounded(full, MAX_REVIEW_LOG_BYTES);
      return r.oversize ? [] : r.data.toString('utf8').split('\n');
    } catch {
      return [];
    }
  };
  const friction = frictionBySkill({
    timelineLines: readLines('timeline.jsonl'),
    questionLines: readLines('question-log.jsonl'),
    sinceMs,
    untilMs: safeUntil,
  });

  if (reviewPassCount === 0 && friction.length === 0) return empty('no_local_review_logs', stateRoot, slug);
  return {
    available: true, stateRoot, slug, reviewPassCount, multiRoundBranchCount,
    zeroFindingSpecialistPasses, stoppedPasses, friction,
  };
}

function summarizeLiveWorkflowStats(
  runtime: CollectedRepoRuntime,
  commitSubjectsBySha: Record<string, string>,
): Record<string, LiveWorkflowCatchStats> {
  const byWf: Record<string, LiveWorkflowCatchStats> = Object.create(null);
  for (const s of runtime.workflowSummaries) {
    if (s.sampledRuns <= 0) continue;
    byWf[s.workflowPath] = {
      workflowPath: s.workflowPath, totalRuns: s.totalRuns, failedRuns: 0,
      sameShaFlakes: 0, suspectedCatches: 0, avoidableWasteMinutes: s.avoidableWasteMinutes,
      totalMinutes: s.totalMinutes, estimatedUsd: s.estimatedUsd, isPaidOnRepo: false,
      isStandardFreeOnPublic: false, topSlowJobName: null, topSlowJobMinutes: 0,
    };
  }

  const observedJobs = new Map<string, number>();
  const sawNonFree = new Map<string, boolean>();
  const jobDurations = new Map<string, { wf: string; job: string; minutes: number }>();
  const branchGroups = new Map<string, Array<{ sha: string; attempt: number; conclusion: string | null; ts: number }>>();

  for (const m of runtime.jobMetrics) {
    const entry = byWf[m.workflowPath] ?? (byWf[m.workflowPath] = {
      workflowPath: m.workflowPath, totalRuns: 0, failedRuns: 0, sameShaFlakes: 0,
      suspectedCatches: 0, avoidableWasteMinutes: 0, totalMinutes: 0, estimatedUsd: 0,
      isPaidOnRepo: false, isStandardFreeOnPublic: false,
      topSlowJobName: null, topSlowJobMinutes: 0,
    });
    observedJobs.set(m.workflowPath, (observedJobs.get(m.workflowPath) ?? 0) + 1);
    if (m.isPaidOnRepo) entry.isPaidOnRepo = true;
    if (!m.isStandardFreeOnPublic) sawNonFree.set(m.workflowPath, true);
    if (m.conclusion === 'failure' || m.conclusion === 'timed_out') entry.failedRuns++;

    const durKey = m.workflowPath + '::' + m.jobName;
    const prev = jobDurations.get(durKey);
    // Use unweighted single-job duration m.minutes (sampling weight applies only to population totals).
    if (!prev || m.minutes > prev.minutes) {
      jobDurations.set(durKey, { wf: m.workflowPath, job: m.jobName, minutes: m.minutes });
    }
    if (m.conclusion === 'failure' || m.conclusion === 'success') {
      const key = m.workflowPath + '::' + m.jobName + '::' + m.headBranch;
      const list = branchGroups.get(key) ?? [];
      list.push({ sha: m.headSha, attempt: m.runAttempt, conclusion: m.conclusion, ts: m.startedAtMs ?? 0 });
      branchGroups.set(key, list);
    }
  }

  for (const wfPath of Object.keys(byWf)) {
    const entry = byWf[wfPath]!;
    entry.isStandardFreeOnPublic = runtime.visibility === 'public'
      && (observedJobs.get(wfPath) ?? 0) > 0
      && !entry.isPaidOnRepo
      && !sawNonFree.get(wfPath);
  }

  for (const [, { wf, job, minutes }] of jobDurations) {
    const entry = byWf[wf];
    if (entry && minutes > entry.topSlowJobMinutes) {
      entry.topSlowJobMinutes = Math.round(minutes * 10) / 10;
      entry.topSlowJobName = job;
    }
  }

  for (const [key, events] of branchGroups) {
    const wfPath = key.split('::')[0]!;
    const entry = byWf[wfPath];
    if (!entry) continue;
    events.sort((a, b) => a.ts - b.ts || a.attempt - b.attempt);
    let openFailSha: string | null = null;
    for (const ev of events) {
      if (ev.conclusion === 'failure') {
        openFailSha = ev.sha;
      } else if (ev.conclusion === 'success' && openFailSha !== null) {
        if (ev.sha === openFailSha) {
          entry.sameShaFlakes++;
        } else {
          const subj = commitSubjectsBySha[ev.sha] ?? '';
          if (!MERGE_OR_REBASE_RE.test(subj)) entry.suspectedCatches++;
        }
        openFailSha = null;
      }
    }
  }
  return byWf;
}

async function collectLiveCi(
  repoRoot: string,
  opts: ComplexityKillerOptions,
  io: CliIo,
  commitSubjectsBySha: Record<string, string>,
  forceRemote: boolean,
  normalizedRepo: string | null,
): Promise<LiveCiEvidence> {
  const wantsLive = !opts.offline && (opts.live || Boolean(opts.repo));
  if (!wantsLive) {
    return {
      mode: 'offline', repo: opts.repo ?? inferLocalGitHubOriginRepo(repoRoot),
      visibility: 'unknown', coverage: 'offline', truncated: false, truncationFlags: [],
      runtime: null, workflowStats: {}, reason: opts.offline ? 'offline_flag' : 'offline_default',
    };
  }

  const rawRepoSlug = normalizedRepo ?? inferLocalGitHubOriginRepo(repoRoot);
  if (!rawRepoSlug) {
    throw new ComplexityKillerError(
      'COMPLEXITY_KILLER_USAGE', 2,
      'Could not infer a GitHub owner/repo from git origin for --live.',
      undefined,
      'pass --repo owner/name with --live, or omit --live to run offline',
    );
  }
  let repoSlug: string;
  try {
    repoSlug = validateRepoSlug(rawRepoSlug);
  } catch (err) {
    if (err instanceof CiAuditError) throw translateCiAuditError(err);
    throw err;
  }

  const nowMs = io.nowMs ?? (() => Date.now());
  const deadlineMs = nowMs() + opts.deadlineSeconds * 1000;
  const endMs = Date.parse(opts.today + 'T23:59:59Z');
  const safeEnd = Number.isNaN(endMs) ? nowMs() : endMs;
  const startIso = new Date(safeEnd - opts.days * 86_400_000).toISOString();
  const endIso = new Date(safeEnd).toISOString();

  let cache: HistoryDiskCache | null = null;
  let cacheWarning: string | undefined;
  if (!opts.noCache) {
    try {
      const sr = resolveStateRoot(io.env ?? process.env);
      cache = new HistoryDiskCache({ repoRoot, stateRoot: sr });
    } catch (err) {
      cacheWarning = 'History cache unavailable (' + ((err as Error).message || 'state_root_error') + '); running uncached.';
    }
  }

  try {
    const transport: HistoryTransport = io.transport
      ?? new FetchGitHubTransport({ token: resolveGitHubToken(), deadlineMs, nowMs });
    const client = new GitHubActionsHistoryClient(transport);
    const runtime = await collectRepoRuntimeData({
      repo: repoSlug, repoRoot, startIso, endIso, client, cache,
      maxListCalls: opts.maxListCalls, maxJobCalls: opts.maxJobCalls,
      deadlineMs, forceRemote, nowMs,
    });
    const subjects = runtime.localCheckout ? commitSubjectsBySha : {};
    return {
      mode: runtime.truncated ? 'degraded' : 'live',
      repo: repoSlug, visibility: runtime.visibility, coverage: runtime.coverage,
      truncated: runtime.truncated, truncationFlags: runtime.truncationFlags, runtime,
      workflowStats: summarizeLiveWorkflowStats(runtime, subjects),
      reason: runtime.truncated ? 'truncated:' + (runtime.truncationFlags.join(',') || 'cap') : undefined,
      cacheWarning,
    };
  } catch (err) {
    if (err instanceof CiAuditError) throw translateCiAuditError(err);
    throw err;
  }
}

export async function collectEvidence(
  opts: ComplexityKillerOptions,
  io: CliIo,
): Promise<CollectedEvidence> {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(opts.root));
    if (!fs.statSync(realRoot).isDirectory()) throw new Error('Not a directory');
  } catch {
    throw new ComplexityKillerError(
      'COMPLEXITY_KILLER_NOT_A_REPO', 2,
      'Target --root does not exist or is not a readable directory: ' + opts.root,
    );
  }

  const normalizedRepo = !opts.offline && opts.repo ? validateRepoSlug(opts.repo) : null;
  const localOrigin = inferLocalGitHubOriginRepo(realRoot);
  const preRemote = Boolean(normalizedRepo && (!localOrigin || localOrigin.toLowerCase() !== normalizedRepo.toLowerCase()));
  const emptyGit: GitHistoryEvidence = {
    insideWorkTree: false, shallow: false, auditedSha: null, revertsCount: null,
    churnByPath: {}, recentCommitsByPath: {}, commitSubjectsBySha: {},
    provenance: 'unknown', reason: 'remote_repo_target',
  };
  const localGit = preRemote ? emptyGit : collectGitHistory(realRoot, opts.gitDays, opts.today);
  const liveCi = await collectLiveCi(realRoot, opts, io, localGit.commitSubjectsBySha, preRemote, normalizedRepo);
  const isRemote = Boolean(preRemote || (liveCi.runtime && !liveCi.runtime.localCheckout));
  const git = isRemote ? emptyGit : localGit;
  const worktree = isRemote && liveCi.runtime ? liveCi.runtime.sources : discoverWorktreeSources(realRoot);

  const staticSuite = runStaticCheckSuite(
    {
      repoRoot: realRoot, workflows: worktree.workflows, scriptFiles: isRemote ? [] : worktree.scriptFiles,
      repoVisibility: liveCi.visibility, thresholds: resolveThresholds(null), todayIsoDate: opts.today,
    },
    { includeLocalScripts: !isRemote },
  );

  let prose: ProseBillReport | null = null;
  let proseReason: string | undefined = isRemote ? 'remote_repo_target' : undefined;
  if (!isRemote) {
    try {
      prose = buildProseBill({ repo: realRoot, checkInvariants: false });
    } catch (err) {
      proseReason = (err as Error).message || 'prose_bill_failed';
    }
  }

  const hooks = isRemote ? [] : collectHooks(realRoot);
  const reviews: ReviewLogEvidence = isRemote
    ? {
        available: false, stateRoot: null, slug: null, reviewPassCount: 0,
        multiRoundBranchCount: 0, zeroFindingSpecialistPasses: 0, stoppedPasses: 0,
        friction: [], reason: 'remote_repo_target',
      }
    : collectLocalReviewLogs(realRoot, opts.days, opts.today, io.env);

  const sources: DataSourceStatus[] = [
    {
      name: 'workflows',
      status: worktree.workflowsFailed.length > 0 ? 'partial' : 'ok',
      reason: worktree.workflowsDiscovered === 0
        ? 'no_workflows_found'
        : worktree.workflowsFailed.length > 0
          ? worktree.workflowsFailed.length + '_workflows_unparsed'
          : undefined,
    },
    { name: 'prose', status: isRemote ? 'skipped' : prose ? (prose.truncated ? 'partial' : 'ok') : 'unavailable', reason: prose?.truncated ? 'walk_truncated' : proseReason },
    { name: 'git', status: isRemote ? 'skipped' : git.provenance === 'measured' ? 'ok' : 'unavailable', reason: git.reason, unlockHint: git.shallow ? 'git fetch --unshallow' : undefined },
    { name: 'review_logs', status: isRemote ? 'skipped' : reviews.available ? 'ok' : 'unavailable', reason: reviews.reason },
    {
      name: 'github_ci',
      status: liveCi.mode === 'live' ? 'ok' : liveCi.mode === 'degraded' ? 'partial' : 'skipped',
      reason: liveCi.reason,
      unlockHint: liveCi.mode === 'offline' ? 'gstack-complexity-killer --live (requires gh auth login or GH_TOKEN)' : undefined,
    },
  ];

  return {
    repoRoot: realRoot, today: opts.today, mode: liveCi.mode, sources,
    worktree, staticFindings: staticSuite.findings, prose, proseReason, hooks, git, reviews, liveCi,
  };
}
