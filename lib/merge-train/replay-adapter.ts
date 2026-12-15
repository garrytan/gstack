/**
 * Unified replay corpus adapter supporting BOTH:
 * - Format A: Historical replay corpus (merged_window_prs[])
 * - Format B: Landing adapter corpus (landings[] + optional NDJSON timeline)
 *
 * Extracts corpus metadata dynamically (program_id, sole_protected_writer,
 * repository, ruleset_id, ci-reuse miss attribution, PR-side vs end-to-end
 * runner minutes, retries, and touched files) with neutral defaults.
 */
import * as fs from 'node:fs';
import { computeSha256Hex, deterministicGitSha, deterministicSha256Hex } from './crypto';
import { DEFAULT_RULESET_ID } from './types';

export type CorpusFormat = 'historical_window' | 'landing_adapter';

export interface NormalizedReplayPr {
  readonly prNumber: number;
  readonly title: string;
  readonly prKind: 'ordinary' | 'release' | 'revert';
  readonly headSha: string;
  readonly mergeCommitSha: string;
  readonly landedTreeSha: string;
  readonly mergeBaseSha: string;
  readonly createdAtUtc: string;
  readonly mergedAtUtc: string;
  readonly eligibleAtUtc: string;
  readonly retryCount: number;
  readonly wastedObservedRunnerMin: number;
  readonly hadReleaseInterposition: boolean;
  readonly serialOnlyReason: string | null;
  readonly isSerialOnly: boolean;
  readonly prSideRunnerMin: number;
  readonly postMergePushRunnerMin: number;
  readonly ciReuseHitOnMasterPush: boolean | null;
  readonly requiredChecksAllGreen: boolean;
  readonly touchedFiles: readonly string[];
  readonly wasReverted: boolean;
  readonly revertsPr: number | null;
  readonly rawLabels: readonly string[];
}

export interface NormalizedTimelineEvent {
  readonly tsUtc: string;
  readonly event: string;
  readonly pr: number | null;
  readonly writerId: string | null;
  readonly note: string | null;
}

export interface LoadedReplayCorpus {
  readonly format: CorpusFormat;
  readonly corpusId: string;
  readonly programId: string;
  readonly repository: string;
  readonly targetBranch: string;
  readonly rulesetId: number;
  readonly soleProtectedWriter: string;
  readonly corpusSha256: string;
  readonly timelineSha256: string | null;
  readonly prs: readonly NormalizedReplayPr[];
  readonly timeline: readonly NormalizedTimelineEvent[];
  readonly ciReuseSummary: {
    readonly totalObserved: number;
    readonly missedCount: number;
    readonly missedPostMergeRunnerMin: number;
  };
}

function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asIso(v: unknown, fallback: string): string {
  if (typeof v !== 'string' || v.length < 10) return fallback;
  const parsed = Date.parse(v);
  if (Number.isNaN(parsed)) return fallback;
  return new Date(parsed).toISOString().replace(/\.000Z$/, 'Z');
}

function asNum(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function asSha40(v: unknown, seed: string): string {
  if (typeof v === 'string' && /^[0-9a-f]{40}$/i.test(v.trim())) return v.trim().toLowerCase();
  return deterministicGitSha(seed);
}

function inferProgramId(raw: Record<string, unknown>, explicit?: string): string {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  if (typeof raw.program_id === 'string' && raw.program_id.trim()) return raw.program_id.trim();
  if (typeof raw.program === 'string' && raw.program.trim()) return raw.program.trim();
  const cid = typeof raw.corpus_id === 'string' ? raw.corpus_id : '';
  const m = cid.match(/^([a-z]+-\d+)/i);
  if (m) return m[1].toUpperCase();
  return 'merge-train-shadow';
}

function inferWriterId(
  raw: Record<string, unknown>,
  rawList: readonly Record<string, unknown>[],
  timeline: readonly NormalizedTimelineEvent[],
  explicit?: string,
): string {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  if (typeof raw.sole_protected_writer === 'string' && raw.sole_protected_writer.trim()) {
    return raw.sole_protected_writer.trim();
  }
  for (const item of rawList) {
    if (typeof item.writer_lane === 'string' && item.writer_lane.trim()) return item.writer_lane.trim();
  }
  for (const t of timeline) {
    if (t.writerId) return t.writerId;
  }
  return 'primary-writer';
}

function parseTimelineNdjson(timelinePath?: string): {
  readonly events: readonly NormalizedTimelineEvent[];
  readonly sha256: string | null;
} {
  if (!timelinePath) return { events: [], sha256: null };
  const rawBytes = fs.readFileSync(timelinePath, 'utf8');
  const sha256 = computeSha256Hex(rawBytes);
  const events: NormalizedTimelineEvent[] = [];
  for (const line of rawBytes.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsedLine = JSON.parse(trimmed) as unknown;
    if (!parsedLine || typeof parsedLine !== 'object' || Array.isArray(parsedLine)) {
      throw new Error('timeline NDJSON line must be a JSON object');
    }
    const obj = parsedLine as Record<string, unknown>;
    const prRaw = obj.pr ?? obj.pr_number;
    const writerRaw = obj.writer_id ?? obj.writer_lane ?? obj.lane_id;
    events.push({
      tsUtc: asIso(obj.ts_utc ?? obj.ts ?? obj.timestamp_utc ?? obj.at, '2026-01-01T00:00:00Z'),
      event: String(obj.event_type ?? obj.event ?? obj.kind ?? obj.type ?? 'note'),
      pr: typeof prRaw === 'number' ? prRaw : null,
      writerId: typeof writerRaw === 'string' && writerRaw.trim() ? writerRaw.trim() : null,
      note: typeof obj.note === 'string' ? obj.note : typeof obj.reason === 'string' ? obj.reason : null,
    });
  }
  return { events, sha256 };
}

function classifyPrKind(raw: Record<string, unknown>, title: string): 'ordinary' | 'release' | 'revert' {
  const kindStr = String(raw.pr_kind ?? raw.kind ?? raw.category ?? '').toLowerCase();
  if (kindStr === 'release' || raw.is_release === true || /^release[:\s/]/i.test(title) || /\bv\d+\.\d+\.\d+\b/.test(title)) {
    return 'release';
  }
  if (kindStr === 'revert' || raw.is_revert === true || typeof raw.reverts_pr === 'number' || /^revert\b/i.test(title)) {
    return 'revert';
  }
  return 'ordinary';
}

function extractTouchedFiles(raw: Record<string, unknown>, prNumber: number, prKind: 'ordinary' | 'release' | 'revert'): readonly string[] {
  const filesObj = asRec(raw.files);
  const filesRaw = raw.changed_file_paths ?? raw.touched_files ?? filesObj.paths ?? raw.files ?? raw.changed_files;
  if (Array.isArray(filesRaw) && filesRaw.length > 0) {
    const mapped = filesRaw
      .map((f) => (typeof f === 'string' ? f : String(asRec(f).path ?? '')))
      .filter(Boolean);
    if (mapped.length > 0) return mapped;
  }
  return prKind === 'release' ? ['VERSION', 'CHANGELOG.md'] : [`src/feature-${prNumber}.ts`];
}

function normalizeEntry(raw: Record<string, unknown>, idx: number, prevMergeSha: string): NormalizedReplayPr {
  const prNumber = Math.max(1, Math.floor(asNum(raw.number ?? raw.pr ?? raw.pr_number, idx + 1)));
  const title = String(raw.title ?? `PR #${prNumber}`);
  const prKind = classifyPrKind(raw, title);

  const gitObj = asRec(raw.git);
  const tsObj = asRec(raw.timestamps);
  const checksObj = asRec(raw.checks);
  const wfObj = asRec(raw.workflow_runs_summary);
  const derivedObj = asRec(raw.derived_serial_metrics);
  const ciRunsObj = asRec(raw.ci_runs);
  const computeObj = asRec(raw.compute_runner_minutes);
  const eligObj = asRec(raw.speculative_eligibility);

  const createdAtUtc = asIso(raw.created_at ?? tsObj.pr_created_utc ?? raw.createdAt, '2026-01-01T00:00:00Z');
  const mergedAtUtc = asIso(raw.merged_at ?? tsObj.merged_utc ?? raw.mergedAt ?? raw.merged_at_utc, createdAtUtc);
  const eligibleAtUtc = asIso(
    derivedObj.final_head_eligible_at ??
      derivedObj.first_eligible_at ??
      tsObj.queue_eligible_utc ??
      raw.eligible_at_utc ??
      createdAtUtc,
    createdAtUtc,
  );

  const headSha = asSha40(raw.head_sha ?? gitObj.pr_head_sha ?? raw.headRefOid, `head:${prNumber}:${idx}`);
  const mergeCommitSha = asSha40(
    raw.merge_commit_sha ?? gitObj.landed_sha ?? raw.mergeCommitOid,
    `merge:${prNumber}:${idx}`,
  );
  const landedTreeSha = asSha40(
    raw.landed_tree_sha ?? gitObj.landed_tree_sha,
    `tree:${prNumber}:${idx}`,
  );
  const mergeBaseSha = asSha40(
    raw.landed_parent_sha ?? gitObj.base_master_sha ?? raw.base_sha_pr_object ?? raw.base_sha,
    prevMergeSha,
  );

  const retriesArr = Array.isArray(ciRunsObj.retries) ? ciRunsObj.retries : [];
  const retryCount = Math.max(
    0,
    Math.floor(
      asNum(
        wfObj.retried_runs_count ??
          raw.retry_count ??
          (retriesArr.length > 0 ? retriesArr.length : 0),
        0,
      ),
    ),
  );

  const failClosedReasons = Array.isArray(eligObj.fail_closed_serial_reasons)
    ? eligObj.fail_closed_serial_reasons.map(String).filter(Boolean)
    : [];
  const serialReason =
    typeof raw.serial_only_reason === 'string' && raw.serial_only_reason.trim()
      ? raw.serial_only_reason.trim()
      : failClosedReasons.length > 0
        ? failClosedReasons.join(',')
        : eligObj.eligible_for_speculative_train === false || raw.serial_only === true
          ? 'corpus_marked_serial_only'
          : null;

  const prSideRunnerMin = asNum(
    computeObj.pr_ci_min ??
      checksObj.ci_job_runner_minutes_observed ??
      wfObj.ci_runner_minutes_total ??
      raw.pr_side_runner_min ??
      (prKind === 'release' ? 120 : 340),
    340,
  );
  const postMergePushRunnerMin = asNum(
    computeObj.master_push_min ?? raw.post_merge_push_runner_min ?? 0,
    0,
  );
  const wastedObservedRunnerMin = asNum(
    computeObj.retry_delta_min ??
      checksObj.ci_job_runner_minutes_wasted_observed ??
      wfObj.ci_runner_minutes_wasted ??
      0,
    0,
  );

  const ciReuseHit =
    typeof ciRunsObj.ci_reuse_hit_on_master_push === 'boolean'
      ? ciRunsObj.ci_reuse_hit_on_master_push
      : typeof raw.ci_reuse_hit_on_master_push === 'boolean'
        ? raw.ci_reuse_hit_on_master_push
        : null;

  const labelsRaw = raw.labels;
  const rawLabels = Array.isArray(labelsRaw)
    ? labelsRaw.map((l) => (typeof l === 'string' ? l : String(asRec(l).name ?? ''))).filter(Boolean)
    : [];

  return {
    prNumber,
    title,
    prKind,
    headSha,
    mergeCommitSha,
    landedTreeSha,
    mergeBaseSha,
    createdAtUtc,
    mergedAtUtc,
    eligibleAtUtc,
    retryCount,
    wastedObservedRunnerMin: Number(Math.max(0, wastedObservedRunnerMin).toFixed(2)),
    hadReleaseInterposition: Boolean(raw.had_release_interposition ?? raw.release_interposed ?? false),
    serialOnlyReason: serialReason,
    isSerialOnly: serialReason !== null,
    prSideRunnerMin: Number(Math.max(0, prSideRunnerMin).toFixed(2)),
    postMergePushRunnerMin: Number(Math.max(0, postMergePushRunnerMin).toFixed(2)),
    ciReuseHitOnMasterPush: ciReuseHit,
    requiredChecksAllGreen:
      checksObj.ruleset_24519255_all_green !== false && raw.required_checks_all_green !== false,
    touchedFiles: extractTouchedFiles(raw, prNumber, prKind),
    wasReverted: raw.reverted === true,
    revertsPr: typeof raw.reverts_pr === 'number' ? raw.reverts_pr : null,
    rawLabels,
  };
}

/** Loads and normalizes Format A (historical_window) or Format B (landing_adapter) corpora. */
export function loadReplayCorpus(params: {
  readonly corpusPath: string;
  readonly timelinePath?: string;
  readonly programIdOverride?: string;
  readonly writerIdOverride?: string;
}): LoadedReplayCorpus {
  const rawText = fs.readFileSync(params.corpusPath, 'utf8');
  const corpusSha256 = computeSha256Hex(rawText);
  const rawParsed = JSON.parse(rawText) as unknown;
  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    throw new Error('corpus JSON root must be an object');
  }
  const parsed = rawParsed as Record<string, unknown>;
  const { events: timeline, sha256: timelineSha256 } = parseTimelineNdjson(params.timelinePath);

  const isHistorical = Array.isArray(parsed.merged_window_prs);
  const isAdapter = Array.isArray(parsed.landings);
  if (!isHistorical && !isAdapter) {
    throw new Error('corpus JSON must contain either merged_window_prs[] or landings[]');
  }
  const format: CorpusFormat = isHistorical ? 'historical_window' : 'landing_adapter';
  const rawListUnknown = (isHistorical ? parsed.merged_window_prs : parsed.landings) as unknown[];
  const rawList: Record<string, unknown>[] = [];
  for (const item of rawListUnknown) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('corpus PR entry must be a JSON object');
    }
    rawList.push(item as Record<string, unknown>);
  }

  const getMergedTs = (entry: Record<string, unknown>): string =>
    String(
      entry.merged_at ??
        entry.merged_at_utc ??
        asRec(entry.timestamps).merged_utc ??
        entry.merged_utc ??
        entry.mergedAt ??
        '',
    );
  const sortedRaw = [...rawList].sort((a, b) => {
    const sa = getMergedTs(a);
    const sb = getMergedTs(b);
    const ta = Date.parse(sa);
    const tb = Date.parse(sb);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return sa.localeCompare(sb) || asNum(a.pr ?? a.number ?? a.pr_number, 0) - asNum(b.pr ?? b.number ?? b.pr_number, 0);
  });

  const repoObj = asRec(parsed.repository);
  const repository =
    typeof parsed.repository === 'string'
      ? parsed.repository
      : String(repoObj.full_name ?? parsed.repo ?? 'garrytan/gbrain');
  const targetBranch = String(
    repoObj.target_branch ?? repoObj.default_branch ?? parsed.target_branch ?? 'master',
  );
  const rulesetObj = asRec(repoObj.ruleset_24519255);
  const rulesetId = asNum(repoObj.ruleset_id ?? rulesetObj.id ?? parsed.ruleset_id, DEFAULT_RULESET_ID);

  let prevMergeSha = asSha40(
    asRec(repoObj.master_head_at_extraction).sha ?? parsed.initial_base_sha,
    `init-base:${corpusSha256}`,
  );
  const prs: NormalizedReplayPr[] = [];
  for (let i = 0; i < sortedRaw.length; i++) {
    const item = normalizeEntry(sortedRaw[i], i, prevMergeSha);
    prs.push(item);
    prevMergeSha = item.mergeCommitSha;
  }

  let totalObserved = 0;
  let missedCount = 0;
  let missedPostMergeRunnerMin = 0;
  for (const p of prs) {
    if (p.ciReuseHitOnMasterPush !== null) {
      totalObserved += 1;
      if (!p.ciReuseHitOnMasterPush) {
        missedCount += 1;
        missedPostMergeRunnerMin += p.postMergePushRunnerMin;
      }
    }
  }

  return {
    format,
    corpusId: String(parsed.corpus_id ?? deterministicSha256Hex(corpusSha256).slice(0, 16)),
    programId: inferProgramId(parsed, params.programIdOverride),
    repository,
    targetBranch,
    rulesetId,
    soleProtectedWriter: inferWriterId(parsed, sortedRaw, timeline, params.writerIdOverride),
    corpusSha256,
    timelineSha256,
    prs,
    timeline,
    ciReuseSummary: {
      totalObserved,
      missedCount,
      missedPostMergeRunnerMin: Number(missedPostMergeRunnerMin.toFixed(2)),
    },
  };
}
