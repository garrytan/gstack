import * as path from 'node:path';
import {
  FetchGitHubTransport,
  GitHubActionsHistoryClient,
  HistoryDiskCache,
  type HistoryTransport,
} from '../github-actions-history';
import { assertCsvPeriodOverlap, loadBillingCsvFiles, type ParsedBillingCsv } from './billing-csv';
import { applyWaivers, loadWorktreeConfig, resolveThresholds } from './config';
import { collectRepoRuntimeData, computeSweepPeak, inferLocalOriginRepo, type CollectedRepoRuntime } from './github';
import { RATES_AS_OF } from './pricing';
import { mergeWeeklySnapshot, readSnapshotHistoryFile, writeSnapshotHistoryFile } from './snapshot';
import { compareAscii, discoverWorktreeSources } from './sources';
import {
  CI_AUDIT_SCHEMA_VERSION,
  CiAuditError,
  SEVERITY_RANK,
  type AuditReport,
  type CheckId,
  type CheckSummary,
  type CiAuditConfig,
  type CiAuditWeeklySnapshot,
  type FailOnLevel,
  type Finding,
  type RepoRuntimeBreakdown,
  type RuntimeSection,
  type UncoveredRangeSummary,
  type WorkflowParseFailure,
} from './types';
import { SavingsAttributor } from './checks/attribution';
import { runCi00WeeklyDelta } from './checks/ci00-weekly-delta';
import { runCi01BillingRate } from './checks/ci01-billing-rate';
import { runCi01Static, type StaticCheckContext } from './checks/ci01-premium-labels';
import { runCi02RedundantPrRuns } from './checks/ci02-redundant-pr-runs';
import { runCi03aReuseHitRate, runCi03bCacheChurn } from './checks/ci03-runtime-cache';
import { runCi03cStatic } from './checks/ci03c-volatile-cache';
import { runCi04Runtime, runCi05Runtime, runCi06Runtime, runCi07FailedWaste, type OwnerConcurrencyHeadroom } from './checks/ci04-07-runtime-jobs';
import { runCi04Static } from './checks/ci04-soak-paid-runner';
import { runCi06Static } from './checks/ci06-concurrency';
import { runCi08Static } from './checks/ci08-cost-scripts';
import { runCi09aStatic, runCi09cStatic } from './checks/ci09-ephemeral-vms';
import { runCi09bLiveVms, type LiveVmRecord } from './checks/ci09b-live-vms';
import { computeCounts, findingsTriggerFailOn } from './checks/registry';

export interface RunAuditOptions {
  repoRoot: string;
  repos?: string[];
  days?: number;
  since?: string;
  until?: string;
  billingCsvPaths?: string[];
  offline?: boolean;
  vmsJsonPath?: string;
  checkUbicloudVms?: boolean;
  keepFilePath?: string;
  priorSnapshotsPath?: string;
  snapshotOutPath?: string;
  maxListCalls?: number;
  maxJobCalls?: number;
  deadlineSeconds?: number;
  cacheMaxMb?: number;
  noCache?: boolean;
  configPath?: string;
  noConfig?: boolean;
  noWaivers?: boolean;
  failOn?: FailOnLevel;
  allowPartial?: boolean;
  publicSafe?: boolean;
  todayIsoDate?: string;
  forceRemote?: boolean;
  transport?: HistoryTransport;
  ubicloudLister?: () => { ok: boolean; vms?: LiveVmRecord[]; error?: string };
  nowMs?: () => number;
}

export interface RunAuditResult {
  report: AuditReport;
  exitCode: 0 | 1 | 4;
  incompleteCode?: 'CI_AUDIT_TRUNCATED' | 'CI_AUDIT_INCOMPLETE';
  incompleteDetail?: string;
  updatedSnapshots?: CiAuditWeeklySnapshot[];
}

function parseIsoBound(raw: string, endOfDay: boolean): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    return `${raw.trim()}T${endOfDay ? '23:59:59Z' : '00:00:00Z'}`;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new CiAuditError('CI_AUDIT_USAGE', 2, `Invalid date value: "${raw}" (expected YYYY-MM-DD or ISO-8601)`);
  }
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function resolveAuditWindow(
  opts: RunAuditOptions,
  todayIsoDate: string,
  billing: ParsedBillingCsv | null,
): { startIso: string; endIso: string; windowDays: number } {
  const hasExplicitBounds = Boolean(opts.since || opts.until);
  if (billing && hasExplicitBounds) {
    const startIso = opts.since ? parseIsoBound(opts.since, false) : `${billing.periodStart}T00:00:00Z`;
    const endIso = opts.until ? parseIsoBound(opts.until, true) : `${billing.periodEnd}T23:59:59Z`;
    assertCsvPeriodOverlap(startIso, endIso, billing.periodStart, billing.periodEnd);
    const windowDays = Math.max(1, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 86_400_000));
    return { startIso, endIso, windowDays };
  }
  if (billing && !hasExplicitBounds) {
    const startIso = `${billing.periodStart}T00:00:00Z`;
    const endIso = `${billing.periodEnd}T23:59:59Z`;
    const windowDays = Math.max(1, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 86_400_000));
    return { startIso, endIso, windowDays };
  }
  const days = opts.days ?? 7;
  // Default to the last N completed UTC days (ending yesterday 23:59:59Z) so a
  // Monday 11:00 UTC scheduled audit never drops Monday 11:00-23:59 UTC runs.
  const yesterdayIso = new Date(Date.parse(`${todayIsoDate}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const endIso = opts.until ? parseIsoBound(opts.until, true) : `${yesterdayIso}T23:59:59Z`;
  const startIso = opts.since
    ? parseIsoBound(opts.since, false)
    : new Date(Date.parse(endIso) - days * 86_400_000 + 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const windowDays = Math.max(1, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 86_400_000));
  return { startIso, endIso, windowDays };
}

function mergeCheckSummaries(summaries: CheckSummary[]): CheckSummary[] {
  const order: CheckId[] = ['CI-00', 'CI-01', 'CI-02', 'CI-03a', 'CI-03b', 'CI-03c', 'CI-04', 'CI-05', 'CI-06', 'CI-07', 'CI-08', 'CI-09a', 'CI-09b', 'CI-09c'];
  const byId = new Map<CheckId, CheckSummary>();
  const rank = (s: CheckSummary['status']) =>
    s === 'findings' ? 5 : s === 'unavailable' ? 4 : s === 'unverified_dynamic' ? 3 : s === 'unverified' ? 2 : s === 'pass' ? 1 : 0;
  for (const s of summaries) {
    const prev = byId.get(s.id);
    if (!prev) {
      byId.set(s.id, { ...s });
      continue;
    }
    const nextStatus = rank(s.status) > rank(prev.status) ? s.status : prev.status;
    const notes = [prev.note, s.note].filter((n): n is string => Boolean(n));
    byId.set(s.id, {
      id: s.id,
      status: nextStatus,
      findings_count: prev.findings_count + s.findings_count,
      note: notes.length > 0 ? [...new Set(notes)].join(' | ') : undefined,
    });
  }
  return order.filter((id) => byId.has(id)).map((id) => byId.get(id)!);
}

function formatTruncationMessage(flags: string[], ranges: UncoveredRangeSummary[]): string {
  const parts: string[] = [];
  const raiseFlags = flags.filter((f) => f.startsWith('--'));
  if (raiseFlags.length > 0) parts.push(`raise ${raiseFlags.join(' / ')}`);
  if (flags.includes('unsplittable-1s-burst')) {
    parts.push('unsplittable 1-second burst (>1,000 runs in 1s cannot be bisected further)');
  }
  const detail = parts.length > 0 ? parts.join('; ') : 'history coverage incomplete';
  return `History collection truncated (${ranges.length} uncovered range(s)): ${detail}. Pass --allow-partial to accept a lower-bound report.`;
}

function evaluateCollectedRepo(
  collected: CollectedRepoRuntime,
  config: CiAuditConfig | null,
  todayIsoDate: string,
  endIso: string,
  attributor: SavingsAttributor,
  ownerHeadroom?: OwnerConcurrencyHeadroom,
): { checks: CheckSummary[]; findings: Finding[] } {
  const thresholds = resolveThresholds(config);
  const reuseJobs = config?.reuse_jobs ?? ['reuse'];
  const staticCtx: StaticCheckContext = {
    repoRoot: '',
    workflows: collected.sources.workflows,
    scriptFiles: collected.sources.scriptFiles,
    repoVisibility: collected.visibility !== 'unknown' ? collected.visibility : (config?.repo_visibility ?? 'unknown'),
    customRates: config?.rates,
    thresholds,
    todayIsoDate,
    billingAlertVerifiedAt: config?.billing_alert?.verified_at,
  };

  const c1Static = runCi01Static(staticCtx);
  const c3c = runCi03cStatic(staticCtx);
  const c4Static = runCi04Static(staticCtx);
  const c6Static = runCi06Static(staticCtx);

  const c2 = runCi02RedundantPrRuns(collected.repo, collected.runs, collected.mergedPrs, collected.jobMetrics, thresholds, reuseJobs, attributor, collected.sources.workflows);
  const c3a = runCi03aReuseHitRate(collected.repo, collected.jobMetrics, reuseJobs, thresholds, collected.sources.workflows);
  const c3b = runCi03bCacheChurn(collected.repo, collected.caches, thresholds, endIso);
  const c4Runtime = runCi04Runtime(collected, thresholds, config?.rates, attributor);
  const c5Runtime = runCi05Runtime(collected, thresholds, attributor, ownerHeadroom);
  const c6Runtime = runCi06Runtime(collected, attributor);
  const c7Runtime = runCi07FailedWaste(collected, thresholds, attributor);

  // Remove static unverified_dynamic findings that runtime job.labels resolved cleanly
  const filteredC4Static = c4Static.findings.filter((f) => !c4Runtime.resolvedDynamicFingerprints.has(f.fingerprint));

  const c8 = collected.localCheckout
    ? runCi08Static(staticCtx)
    : { summary: { id: 'CI-08' as const, status: 'unavailable' as const, findings_count: 0, note: 'unavailable: no_local_checkout' }, findings: [] };
  const c9a = collected.localCheckout
    ? runCi09aStatic(staticCtx)
    : { summary: { id: 'CI-09a' as const, status: 'unavailable' as const, findings_count: 0, note: 'unavailable: no_local_checkout' }, findings: [], hasVmScripts: false };
  const c9c = runCi09cStatic(staticCtx, c9a.hasVmScripts);

  const checks: CheckSummary[] = [
    c1Static.summary,
    c2.summary,
    c3a.summary,
    c3b.summary,
    c3c.summary,
    c4Runtime.summary,
    c5Runtime.summary,
    c6Static.summary,
    c6Runtime.summary,
    c7Runtime.summary,
    c8.summary,
    c9a.summary,
    c9c.summary,
  ];
  const findings: Finding[] = [
    ...c1Static.findings,
    ...c2.findings,
    ...c3a.findings,
    ...c3b.findings,
    ...c3c.findings,
    ...filteredC4Static,
    ...c4Runtime.findings,
    ...c5Runtime.findings,
    ...c6Static.findings,
    ...c6Runtime.findings,
    ...c7Runtime.findings,
    ...c8.findings,
    ...c9a.findings,
    ...c9c.findings,
  ];
  return { checks, findings };
}

interface CollectedTargetsBundle {
  collectedRepos: CollectedRepoRuntime[];
  offlineChecks: CheckSummary[];
  offlineFindings: Finding[];
  workflowsFailed: WorkflowParseFailure[];
  uncoveredRanges: UncoveredRangeSummary[];
  truncationFlags: Set<string>;
  workflowsDiscovered: number;
  workflowsParsed: number;
  skippedScriptsCount: number;
  offlineWorkflows: import('./yaml').ParsedWorkflow[];
}

async function collectAuditTargets(
  opts: RunAuditOptions,
  config: CiAuditConfig | null,
  targetRepos: string[],
  startIso: string,
  endIso: string,
  todayIsoDate: string,
  nowMsFn: () => number,
): Promise<CollectedTargetsBundle> {
  const thresholds = resolveThresholds(config);
  const collectedRepos: CollectedRepoRuntime[] = [];
  const offlineChecks: CheckSummary[] = [];
  const offlineFindings: Finding[] = [];
  const workflowsFailed: WorkflowParseFailure[] = [];
  const uncoveredRanges: UncoveredRangeSummary[] = [];
  const truncationFlags = new Set<string>();
  let workflowsDiscovered = 0;
  let workflowsParsed = 0;
  let skippedScriptsCount = 0;
  let offlineWorkflows: import('./yaml').ParsedWorkflow[] = [];

  if (opts.offline) {
    const localSources = discoverWorktreeSources(opts.repoRoot);
    workflowsDiscovered = localSources.workflowsDiscovered;
    workflowsParsed = localSources.workflows.length;
    offlineWorkflows = localSources.workflows;
    workflowsFailed.push(...localSources.workflowsFailed);
    skippedScriptsCount += localSources.skippedScripts.length;
    const staticCtx: StaticCheckContext = {
      repoRoot: opts.repoRoot,
      workflows: localSources.workflows,
      scriptFiles: localSources.scriptFiles,
      repoVisibility: config?.repo_visibility ?? 'unknown',
      customRates: config?.rates,
      thresholds,
      todayIsoDate,
      billingAlertVerifiedAt: config?.billing_alert?.verified_at,
    };
    const c1s = runCi01Static(staticCtx);
    const c3c = runCi03cStatic(staticCtx);
    const c6s = runCi06Static(staticCtx);
    const c8 = runCi08Static(staticCtx);
    const c9a = runCi09aStatic(staticCtx);
    const c9c = runCi09cStatic(staticCtx, c9a.hasVmScripts);
    offlineChecks.push(c1s.summary, c3c.summary, c6s.summary, c8.summary, c9a.summary, c9c.summary);
    offlineFindings.push(...c1s.findings, ...c3c.findings, ...c6s.findings, ...c8.findings, ...c9a.findings, ...c9c.findings);
  } else {
    const deadlineMs = nowMsFn() + (opts.deadlineSeconds ?? 120) * 1000;
    const transport = opts.transport ?? new FetchGitHubTransport({ deadlineMs, nowMs: nowMsFn });
    const client = new GitHubActionsHistoryClient(transport);
    const cache = opts.noCache ? null : new HistoryDiskCache({ repoRoot: opts.repoRoot, maxMb: opts.cacheMaxMb ?? 100 });
    let remListCalls = opts.maxListCalls ?? 200;
    let remJobCalls = opts.maxJobCalls ?? 200;

    for (const repo of targetRepos) {
      if (nowMsFn() >= deadlineMs) {
        truncationFlags.add('--deadline-s');
        uncoveredRanges.push({ repo, workflow: '*', start_iso: startIso, end_iso: endIso, reason: 'deadline' });
        continue;
      }
      const col = await collectRepoRuntimeData({
        repo,
        repoRoot: opts.repoRoot,
        startIso,
        endIso,
        client,
        cache,
        customRates: config?.rates,
        maxListCalls: remListCalls,
        maxJobCalls: remJobCalls,
        deadlineMs,
        forceRemote: opts.forceRemote,
        nowMs: nowMsFn,
      });
      collectedRepos.push(col);
      workflowsDiscovered += col.sources.workflowsDiscovered;
      workflowsParsed += col.sources.workflows.length;
      workflowsFailed.push(...col.sources.workflowsFailed);
      skippedScriptsCount += col.sources.skippedScripts.length;
      uncoveredRanges.push(...col.uncoveredRanges);
      for (const f of col.truncationFlags) truncationFlags.add(f);
      remListCalls = Math.max(0, remListCalls - col.listCallsUsed);
      remJobCalls = Math.max(0, remJobCalls - col.jobCallsUsed);
    }
    cache?.prune({ maxMb: opts.cacheMaxMb ?? 100, nowMs: nowMsFn() });
  }

  return {
    collectedRepos,
    offlineChecks,
    offlineFindings,
    workflowsFailed,
    uncoveredRanges,
    truncationFlags,
    workflowsDiscovered,
    workflowsParsed,
    skippedScriptsCount,
    offlineWorkflows,
  };
}

function buildAggregateSnapshot(p: {
  collectedRepos: CollectedRepoRuntime[];
  billing: ParsedBillingCsv | null;
  billedTotalUsd?: number;
  allUncoveredRanges: UncoveredRangeSummary[];
  isOfflineCsvOnly: boolean;
  endIso: string;
  windowDays: number;
  targetRepos: string[];
}) {
  const totalRuns = p.collectedRepos.reduce((s, c) => s + c.runs.length, 0);
  const csvMinutes = p.billing
    ? (p.targetRepos.length > 0 ? p.billing.matchedUsageMinutes : p.billing.totalUsageMinutes)
    : 0;
  const totalMinutes = p.collectedRepos.length > 0
    ? Number(p.collectedRepos.reduce((s, c) => s + c.totalMinutes, 0).toFixed(2))
    : Number(csvMinutes.toFixed(2));
  const offlineScopedUsd = p.billing && p.targetRepos.length > 0
    ? p.billing.ledger.matched_repos_usd
    : (p.billedTotalUsd ?? 0);
  const estimatedUsd = p.collectedRepos.length > 0
    ? Number(p.collectedRepos.reduce((s, c) => s + c.estimatedUsd, 0).toFixed(2))
    : Number(offlineScopedUsd.toFixed(2));
  const ci95HalfWidth = Number(Math.sqrt(p.collectedRepos.reduce((s, c) => s + c.ci95HalfWidthMinutes ** 2, 0)).toFixed(2));
  const observedFailedMinutes = Number(p.collectedRepos.reduce((s, c) => s + c.observedFailedMinutes, 0).toFixed(2));
  const avoidableWasteMinutes = Number(p.collectedRepos.reduce((s, c) => s + c.avoidableWasteMinutes, 0).toFixed(2));
  const isTruncated = p.allUncoveredRanges.length > 0 || p.collectedRepos.some((c) => c.truncated);
  const sampleInsufficient = p.collectedRepos.some((c) => c.sampleInsufficient);
  const coverage: AuditReport['coverage'] = p.isOfflineCsvOnly
    ? 'static'
    : isTruncated || p.collectedRepos.some((c) => c.coverage === 'lower_bound')
      ? 'lower_bound'
      : 'exact';
  const costBasis: 'billed_csv' | 'estimated_minutes_only' = p.billing ? 'billed_csv' : 'estimated_minutes_only';
  const snapshot: CiAuditWeeklySnapshot = {
    schema_version: 1,
    week_end: p.endIso.slice(0, 10),
    window_days: p.windowDays,
    repos: p.targetRepos,
    total_minutes: totalMinutes,
    estimated_usd: estimatedUsd,
    ...(p.billedTotalUsd !== undefined ? { billed_usd: p.billedTotalUsd } : {}),
    ...(p.billing && (p.billing.formats.includes('github-actions') || p.billing.ledger.non_actions_usd !== 0) ? { billed_scope: 'actions_only' as const } : {}),
    cost_basis: costBasis,
    ci95_half_width_minutes: ci95HalfWidth,
    ...(sampleInsufficient ? { sample_insufficient: true } : {}),
    coverage: coverage === 'exact' ? 'exact' : 'lower_bound',
    runs_count: totalRuns,
  };
  return { totalRuns, totalMinutes, estimatedUsd, ci95HalfWidth, observedFailedMinutes, avoidableWasteMinutes, isTruncated, coverage, costBasis, snapshot };
}

function buildPerRepoBreakdowns(
  collectedRepos: CollectedRepoRuntime[],
  billing: ParsedBillingCsv | null,
  attrSummary: { deduplicatedSavingsUsd: number; deduplicatedSavingsMinutes: number; byRepoUsd: Record<string, number>; byRepoMinutes: Record<string, number> },
): RepoRuntimeBreakdown[] {
  return collectedRepos.map((c) => {
    const repoBilled = billing?.ledger.by_repo_usd[c.repo];
    const repoSavUsd = collectedRepos.length === 1
      ? attrSummary.deduplicatedSavingsUsd
      : (attrSummary.byRepoUsd[c.repo] ?? 0);
    const repoSavMin = collectedRepos.length === 1
      ? attrSummary.deduplicatedSavingsMinutes
      : (attrSummary.byRepoMinutes[c.repo] ?? 0);
    return {
      repo: c.repo,
      visibility: c.visibility,
      local_checkout: c.localCheckout,
      runs_count: c.runs.length,
      jobs_sampled: c.jobMetrics.length,
      total_minutes: c.totalMinutes,
      estimated_usd: c.estimatedUsd,
      ...(repoBilled !== undefined ? { billed_usd: repoBilled } : {}),
      peak_standard_concurrency: c.peakStandardConcurrency,
      peak_concurrency_coverage: c.peakConcurrencyCoverage,
      observed_failed_minutes: c.observedFailedMinutes,
      avoidable_waste_minutes: c.avoidableWasteMinutes,
      deduplicated_savings_usd: repoSavUsd,
      deduplicated_savings_minutes: repoSavMin,
    };
  });
}

function resolveBillingAndTargets(
  opts: RunAuditOptions,
  config: CiAuditConfig | null,
  todayIsoDate: string,
): { billing: ParsedBillingCsv | null; startIso: string; endIso: string; windowDays: number; targetRepos: string[]; isOfflineCsvOnly: boolean } {
  const requestedRepos = (opts.repos ?? []).map((r) => r.trim()).filter(Boolean);
  const hasExplicitBounds = Boolean(opts.since || opts.until);
  const rawBilling = opts.billingCsvPaths && opts.billingCsvPaths.length > 0
    ? loadBillingCsvFiles(opts.billingCsvPaths, { targetRepos: requestedRepos, customRates: config?.rates })
    : null;
  const { startIso, endIso, windowDays } = resolveAuditWindow(opts, todayIsoDate, rawBilling);
  const billing = rawBilling && hasExplicitBounds
    ? loadBillingCsvFiles(opts.billingCsvPaths!, {
        targetRepos: requestedRepos,
        customRates: config?.rates,
        startDate: startIso.slice(0, 10),
        endDate: endIso.slice(0, 10),
      })
    : rawBilling;
  const isOfflineCsvOnly = Boolean(opts.offline);
  let targetRepos = requestedRepos;
  if (targetRepos.length === 0) {
    const inferred = inferLocalOriginRepo(opts.repoRoot);
    if (inferred) targetRepos = [inferred];
    else if (isOfflineCsvOnly && billing) targetRepos = Object.keys(billing.ledger.by_repo_usd);
    else if (!isOfflineCsvOnly) {
      throw new CiAuditError('CI_AUDIT_USAGE', 2, 'Could not infer GitHub owner/repo from git remote origin; pass --repo owner/name (or --offline with --billing-csv).');
    }
  }
  return { billing, startIso, endIso, windowDays, targetRepos, isOfflineCsvOnly };
}

function buildOwnerHeadroomMap(collectedRepos: CollectedRepoRuntime[]): Map<string, OwnerConcurrencyHeadroom> {
  const byOwner = new Map<string, { intervals: Array<{ start: number; end: number }>; count: number }>();
  for (const col of collectedRepos) {
    const owner = (col.repo.split('/')[0] ?? col.repo).toLowerCase();
    const slot = byOwner.get(owner) ?? { intervals: [], count: 0 };
    slot.intervals.push(...col.standardIntervals);
    slot.count++;
    byOwner.set(owner, slot);
  }
  const out = new Map<string, OwnerConcurrencyHeadroom>();
  for (const [owner, slot] of byOwner.entries()) {
    out.set(owner, { owner, combinedPeak: computeSweepPeak(slot.intervals), repoCount: slot.count });
  }
  return out;
}

/** Full live/CSV runtime audit entrypoint for `gstack-ci-audit run` (supports fleet rollup via repeatable --repo). */
export async function runLiveAudit(opts: RunAuditOptions): Promise<RunAuditResult> {
  const nowMsFn = opts.nowMs ?? (() => Date.now());
  const todayIsoDate = opts.todayIsoDate ?? new Date(nowMsFn()).toISOString().slice(0, 10);
  const { config, source: configSource } = opts.noConfig
    ? { config: null, source: 'none' as const }
    : loadWorktreeConfig(opts.repoRoot, opts.configPath);
  const thresholds = resolveThresholds(config);
  const { billing, startIso, endIso, windowDays, targetRepos, isOfflineCsvOnly } = resolveBillingAndTargets(opts, config, todayIsoDate);

  const bundle = await collectAuditTargets(opts, config, targetRepos, startIso, endIso, todayIsoDate, nowMsFn);
  const { collectedRepos, workflowsFailed: allWorkflowsFailed, uncoveredRanges: allUncoveredRanges, truncationFlags: allTruncationFlags, workflowsDiscovered, workflowsParsed, skippedScriptsCount } = bundle;
  const allChecks: CheckSummary[] = [...bundle.offlineChecks];
  const allFindings: Finding[] = [...bundle.offlineFindings];

  const allJobMetrics = collectedRepos.flatMap((c) => c.jobMetrics);
  const billedTotalUsd = billing
    ? Number((billing.ledger.account_total_usd - billing.ledger.non_actions_usd).toFixed(2))
    : undefined;
  const attributor = new SavingsAttributor(allJobMetrics, billedTotalUsd);

  const headroomByOwner = buildOwnerHeadroomMap(collectedRepos);
  for (const col of collectedRepos) {
    const owner = (col.repo.split('/')[0] ?? col.repo).toLowerCase();
    const ev = evaluateCollectedRepo(col, config, todayIsoDate, endIso, attributor, headroomByOwner.get(owner));
    allChecks.push(...ev.checks);
    allFindings.push(...ev.findings);
  }

  // CI-01 billing CSV rate divergence check (works offline too!)
  const allParsedWorkflows = collectedRepos.length > 0 ? collectedRepos.flatMap((c) => c.sources.workflows) : bundle.offlineWorkflows;
  const ci01Billing = runCi01BillingRate(billing, allParsedWorkflows, thresholds, attributor);
  allChecks.push(ci01Billing.summary);
  allFindings.push(...ci01Billing.findings);

  // CI-09b live VMs (opt-in only; failed explicit input exits 4 unless --allow-partial)
  const ci09b = runCi09bLiveVms({
    vmsJsonPath: opts.vmsJsonPath,
    checkUbicloudVms: opts.checkUbicloudVms,
    keepFilePath: opts.keepFilePath,
    todayIsoDate,
    nowMs: nowMsFn(),
    thresholds,
    ubicloudLister: opts.ubicloudLister,
  });
  allChecks.push(ci09b.summary);
  allFindings.push(...ci09b.findings);

  const attrSummary = attributor.summarize();
  const agg = buildAggregateSnapshot({
    collectedRepos,
    billing,
    billedTotalUsd,
    allUncoveredRanges,
    isOfflineCsvOnly,
    endIso,
    windowDays,
    targetRepos,
  });
  const { totalRuns, totalMinutes, estimatedUsd, ci95HalfWidth, observedFailedMinutes, avoidableWasteMinutes, isTruncated, coverage, costBasis, snapshot } = agg;

  const priorSnapshots = opts.priorSnapshotsPath ? readSnapshotHistoryFile(opts.priorSnapshotsPath) : [];
  const ci00 = runCi00WeeklyDelta(snapshot, priorSnapshots, thresholds);
  allChecks.push(ci00.summary);
  allFindings.push(...ci00.findings);

  // Persist clean exact/sampled snapshots (or billed-CSV snapshots); skip truncated/insufficient non-CSV weeks.
  const persistCurrent = (snapshot.coverage === 'exact' && !snapshot.sample_insufficient) || snapshot.billed_usd !== undefined;
  const updatedSnapshots = persistCurrent ? mergeWeeklySnapshot(priorSnapshots, snapshot) : priorSnapshots;
  if (opts.snapshotOutPath) {
    writeSnapshotHistoryFile(opts.snapshotOutPath, updatedSnapshots, { publicSafe: opts.publicSafe, repoRoot: path.resolve(opts.repoRoot) });
  }

  allFindings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || compareAscii(a.fingerprint, b.fingerprint));
  const { active, waived, expired } = applyWaivers(allFindings, config, todayIsoDate, opts.noWaivers);
  const counts = computeCounts(active, waived, expired.length);

  const perRepo = buildPerRepoBreakdowns(collectedRepos, billing, attrSummary);

  const runtime: RuntimeSection = {
    window_start: startIso,
    window_end: endIso,
    repos: targetRepos,
    cost_basis: costBasis,
    total_runs: totalRuns,
    total_minutes: totalMinutes,
    estimated_usd: estimatedUsd,
    ...(billedTotalUsd !== undefined ? { billed_usd: billedTotalUsd } : {}),
    ci95_half_width_minutes: ci95HalfWidth,
    observed_failed_minutes: observedFailedMinutes,
    avoidable_waste_minutes: avoidableWasteMinutes,
    deduplicated_savings_usd: attrSummary.deduplicatedSavingsUsd,
    deduplicated_savings_minutes: attrSummary.deduplicatedSavingsMinutes,
    savings_by_check_usd: attrSummary.byCheckUsd,
    truncation_flags: [...allTruncationFlags].sort(),
    uncovered_ranges: allUncoveredRanges,
    ...(billing ? { ledger: billing.ledger } : {}),
    snapshot,
    per_repo: perRepo,
  };

  const incomplete = isTruncated || allWorkflowsFailed.length > 0 || skippedScriptsCount > 0 || ci09b.sourceFailed || Boolean(ci09b.incompleteAge);
  const failOn = opts.failOn ?? 'none';
  const hasBlocking = findingsTriggerFailOn(active, failOn);
  const status: AuditReport['status'] = incomplete
    ? 'incomplete'
    : active.some((f) => f.status !== 'unverified_dynamic')
      ? 'findings'
      : 'pass';

  return finalizeRuntimeAuditResult({
    opts,
    configSource,
    nowMsFn,
    workflowsDiscovered,
    workflowsParsed,
    allWorkflowsFailed,
    allChecks,
    active,
    waived,
    expired,
    counts,
    runtime,
    coverage,
    status,
    incomplete,
    isTruncated,
    hasBlocking,
    allUncoveredRanges,
    vmSourceFailed: ci09b.sourceFailed || Boolean(ci09b.incompleteAge),
    vmSourceError: ci09b.error ?? (ci09b.incompleteAge ? ci09b.summary.note : undefined),
    updatedSnapshots,
  });
}

function finalizeRuntimeAuditResult(p: {
  opts: RunAuditOptions;
  configSource: AuditReport['config_source'];
  nowMsFn: () => number;
  workflowsDiscovered: number;
  workflowsParsed: number;
  allWorkflowsFailed: WorkflowParseFailure[];
  allChecks: CheckSummary[];
  active: Finding[];
  waived: Finding[];
  expired: AuditReport['expired_waivers'];
  counts: AuditReport['counts'];
  runtime: RuntimeSection;
  coverage: AuditReport['coverage'];
  status: AuditReport['status'];
  incomplete: boolean;
  isTruncated: boolean;
  hasBlocking: boolean;
  allUncoveredRanges: UncoveredRangeSummary[];
  vmSourceFailed: boolean;
  vmSourceError?: string;
  updatedSnapshots: CiAuditWeeklySnapshot[];
}): RunAuditResult {
  const report: AuditReport = {
    schema_version: CI_AUDIT_SCHEMA_VERSION,
    mode: 'run',
    status: p.status,
    coverage: p.coverage,
    rates_as_of: RATES_AS_OF,
    generated_at: new Date(p.nowMsFn()).toISOString(),
    repo_root: path.resolve(p.opts.repoRoot),
    config_source: p.configSource,
    workflows_discovered: p.workflowsDiscovered,
    workflows_parsed: p.workflowsParsed,
    workflows_failed: p.allWorkflowsFailed,
    checks: mergeCheckSummaries(p.allChecks),
    findings: p.active,
    waived_findings: p.waived,
    expired_waivers: p.expired,
    counts: p.counts,
    runtime: p.runtime,
  };

  if (p.incomplete && !p.opts.allowPartial) {
    if (p.isTruncated) {
      return {
        report,
        exitCode: 4,
        incompleteCode: 'CI_AUDIT_TRUNCATED',
        incompleteDetail: formatTruncationMessage(p.runtime.truncation_flags, p.allUncoveredRanges),
        updatedSnapshots: p.updatedSnapshots,
      };
    }
    const detail = p.vmSourceFailed
      ? `Requested live VM source failed: ${p.vmSourceError}`
      : `${p.allWorkflowsFailed.length} workflow(s) failed to parse`;
    return { report, exitCode: 4, incompleteCode: 'CI_AUDIT_INCOMPLETE', incompleteDetail: detail, updatedSnapshots: p.updatedSnapshots };
  }
  if (p.hasBlocking) return { report, exitCode: 1, updatedSnapshots: p.updatedSnapshots };
  return { report, exitCode: 0, updatedSnapshots: p.updatedSnapshots };
}
