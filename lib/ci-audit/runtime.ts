import * as path from 'node:path';
import {
  FetchGitHubTransport,
  GitHubActionsHistoryClient,
  HistoryDiskCache,
  type HistoryTransport,
} from '../github-actions-history';
import { assertCsvPeriodOverlap, loadBillingCsvFiles, type ParsedBillingCsv } from './billing-csv';
import { summarizeChecks } from './check-summary';
import { applyWaivers, loadWorktreeConfig, resolveThresholds } from './config';
import { collectRepoRuntimeData, computeSweepPeak, inferLocalGitHubOriginRepo, inferLocalOriginRepo, type CollectedRepoRuntime } from './github';
import { RATES_AS_OF } from './pricing';
import { mergeWeeklySnapshot, readSnapshotHistoryFile, writeSnapshotHistoryFile } from './snapshot';
import { compareAscii, discoverWorktreeSources } from './sources';
import {
  CI_AUDIT_SCHEMA_VERSION,
  CiAuditError,
  SEVERITY_RANK,
  type AuditReport,
  type CheckSummary,
  type CiAuditConfig,
  type CiAuditWeeklySnapshot,
  type FailOnLevel,
  type Finding,
  type Lead,
  type RepoRuntimeBreakdown,
  type RuntimeSection,
  type SpeedSection,
  type UncoveredRangeSummary,
  type WorkflowParseFailure,
} from './types';
import { SavingsAttributor } from './checks/attribution';
import { runCi00WeeklyDelta } from './checks/ci00-weekly-delta';
import { runCi01BillingRate } from './checks/ci01-billing-rate';
import type { StaticCheckContext } from './checks/ci01-premium-labels';
import { runCi02RedundantPrRuns } from './checks/ci02-redundant-pr-runs';
import { runCi03aReuseHitRate, runCi03bCacheChurn } from './checks/ci03-runtime-cache';
import { runCi04Runtime, runCi05Runtime, runCi06Runtime, runCi07FailedWaste, type OwnerConcurrencyHeadroom } from './checks/ci04-07-runtime-jobs';
import { runCi09bLiveVms, type LiveVmRecord } from './checks/ci09b-live-vms';
import { ci14StaticJobKey, extractCi14StaticJobRef } from './checks/ci14-cache-static';
import { collectRunEvidence } from './checks/lead-support';
import { computeCounts, findingsTriggerFailOn, isNonBlockingAdvisoryFinding, unwaivedLeads } from './checks/registry';
import { collectLeads } from './leads';
import { runStaticCheckSuite } from './checks/static-suite';
import { analyzeRepoSpeed, isWorkflowIgnored } from './speed';
import { rejectRepoDotSegments } from './speed-collect';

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
  noSpeed?: boolean;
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
  startIso: string,
  endIso: string,
  attributor: SavingsAttributor,
  repoRoot: string,
  opts: { ownerHeadroom?: OwnerConcurrencyHeadroom; scopeRepoInFp: boolean; noSpeed?: boolean },
): { checks: CheckSummary[]; findings: Finding[]; leads: Lead[]; speed?: SpeedSection } {
  const thresholds = resolveThresholds(config);
  const reuseJobs = config?.reuse_jobs ?? ['reuse'];
  const staticCtx: StaticCheckContext = {
    repoRoot: collected.localCheckout ? repoRoot : '',
    workflows: collected.sources.workflows,
    scriptFiles: collected.sources.scriptFiles,
    repoVisibility: collected.visibility !== 'unknown' ? collected.visibility : (config?.repo_visibility ?? 'unknown'),
    customRates: config?.rates,
    thresholds,
    todayIsoDate,
    billingAlertVerifiedAt: config?.billing_alert?.verified_at,
  };

  const staticSuite = runStaticCheckSuite(staticCtx, {
    includeCi05Static: false,
    includeLocalScripts: collected.localCheckout,
    repoScope: opts.scopeRepoInFp ? collected.repo : undefined,
  });

  const c2 = runCi02RedundantPrRuns(collected.repo, collected.runs, collected.mergedPrs, collected.jobMetrics, thresholds, reuseJobs, attributor, collected.sources.workflows);
  const c3a = runCi03aReuseHitRate(collected.repo, collected.jobMetrics, reuseJobs, thresholds, collected.sources.workflows);
  const c3b = runCi03bCacheChurn(collected.repo, collected.caches, thresholds, endIso);
  const c4Runtime = runCi04Runtime(collected, thresholds, config?.rates, attributor);
  const c5Runtime = runCi05Runtime(collected, thresholds, attributor, opts.ownerHeadroom);
  const c6Runtime = runCi06Runtime(collected, attributor);
  const c7Runtime = runCi07FailedWaste(collected, thresholds, attributor);

  let speed: SpeedSection | undefined;
  let speedChecks: CheckSummary[] = [];
  let speedFindings: Finding[] = [];
  let suppressedCi14 = new Set<string>();
  if (!opts.noSpeed) {
    const prRuns = collected.runs.filter(
      (r) => (r.event === 'pull_request' || r.event === 'pull_request_target' || r.event === 'merge_group') && !isWorkflowIgnored(r.workflow_path, config?.speed?.ignore_workflows),
    );
    const sampledPrRuns = prRuns.filter((r) => collected.jobsByRunAttempt.has(`${r.id}:1`));
    if (prRuns.length > 0) {
      const ci03cJobs = new Set<string>();
      for (const f of staticSuite.findings) {
        if (f.id !== 'CI-03c') continue;
        const m = f.fingerprint.match(/:jobs\.([^:]+):/);
        if (m) ci03cJobs.add(`${f.file}::${m[1]}`.toLowerCase());
      }
      const sp = analyzeRepoSpeed({
        repo: collected.repo,
        repoRoot: collected.localCheckout ? repoRoot : null,
        visibility: collected.visibility,
        windowStart: startIso,
        windowEnd: endIso,
        samplingBasis: 'opportunistic_run_sample',
        workflows: collected.sources.workflows,
        phase1Runs: prRuns,
        selectedRuns: sampledPrRuns,
        jobsByRunAttempt: collected.jobsByRunAttempt,
        config,
        thresholds,
        ci03cCoveredJobs: ci03cJobs,
        scopeRepoInFp: opts.scopeRepoInFp,
        completedOnlyList: true,
      });
      speed = sp.speed;
      speedChecks = sp.checks;
      speedFindings = sp.findings;
      suppressedCi14 = sp.suppressedStaticCi14Keys;
    }
  }

  const filteredStatic = staticSuite.findings.filter((f) => {
    if (f.id === 'CI-04' && (c4Runtime.resolvedDynamicFingerprints.has(f.fingerprint) || c4Runtime.resolvedDynamicFingerprints.has(f.fingerprint.replace(`:${collected.repo}:`, ':')))) {
      return false;
    }
    const ci14Ref = extractCi14StaticJobRef(f);
    if (ci14Ref && suppressedCi14.has(ci14StaticJobKey(collected.repo, ci14Ref.file, ci14Ref.jobId))) {
      return false;
    }
    return true;
  });

  const checks: CheckSummary[] = [
    ...staticSuite.checks.filter((c) => c.id !== 'CI-04'),
    c2.summary,
    c3a.summary,
    c3b.summary,
    c4Runtime.summary,
    c5Runtime.summary,
    c6Runtime.summary,
    c7Runtime.summary,
    ...speedChecks,
  ];
  const findings: Finding[] = [
    ...filteredStatic,
    ...c2.findings,
    ...c3a.findings,
    ...c3b.findings,
    ...c4Runtime.findings,
    ...c5Runtime.findings,
    ...c6Runtime.findings,
    ...c7Runtime.findings,
    ...speedFindings,
  ];
  const leads = collectLeads(staticCtx, collectRunEvidence({
    workflows: collected.sources.workflows,
    runs: collected.runs,
    jobsByRunAttempt: collected.jobsByRunAttempt,
  }), opts.scopeRepoInFp ? collected.repo : undefined);
  return { checks, findings, leads, speed };
}

interface CollectedTargetsBundle {
  collectedRepos: CollectedRepoRuntime[];
  offlineChecks: CheckSummary[];
  offlineFindings: Finding[];
  offlineLeads: Lead[];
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
  const offlineLeads: Lead[] = [];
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
    const offlineSuite = runStaticCheckSuite(staticCtx, { includeCi05Static: false, includeLocalScripts: true });
    offlineChecks.push(...offlineSuite.checks);
    offlineFindings.push(...offlineSuite.findings);
    offlineLeads.push(...collectLeads(staticCtx));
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
    offlineLeads,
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
  const requestedRepos = (opts.repos ?? []).map((r) => r.trim()).filter(Boolean).map(rejectRepoDotSegments);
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
    if (inferred) targetRepos = [rejectRepoDotSegments(inferred)];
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

function evaluateFleetCollectedRepos(
  collectedRepos: CollectedRepoRuntime[],
  config: CiAuditConfig | null,
  todayIsoDate: string,
  startIso: string,
  endIso: string,
  attributor: SavingsAttributor,
  repoRoot: string,
  noSpeed: boolean,
  multiRepo: boolean,
): { checks: CheckSummary[]; findings: Finding[]; leads: Lead[]; combinedSpeed?: SpeedSection } {
  const headroomByOwner = buildOwnerHeadroomMap(collectedRepos);
  const checks: CheckSummary[] = [];
  const findings: Finding[] = [];
  const leads: Lead[] = [];
  const repoSpeeds: SpeedSection[] = [];
  for (const col of collectedRepos) {
    const owner = (col.repo.split('/')[0] ?? col.repo).toLowerCase();
    const ev = evaluateCollectedRepo(col, config, todayIsoDate, startIso, endIso, attributor, repoRoot, {
      ownerHeadroom: headroomByOwner.get(owner),
      scopeRepoInFp: multiRepo,
      noSpeed,
    });
    checks.push(...ev.checks);
    findings.push(...ev.findings);
    leads.push(...ev.leads);
    if (ev.speed) repoSpeeds.push(ev.speed);
  }
  const combinedSpeed: SpeedSection | undefined = repoSpeeds.length === 1
    ? repoSpeeds[0]
    : repoSpeeds.length > 1
      ? {
          status: repoSpeeds.some((s) => s.status === 'ok') ? 'ok' : 'insufficient_samples',
          repo: '<fleet>',
          window_start: startIso,
          window_end: endIso,
          sampling_basis: 'opportunistic_run_sample',
          gate_basis: 'observed_workflow_elapsed',
          step_breakdown: repoSpeeds.every((s) => s.step_breakdown === 'available')
            ? 'available'
            : repoSpeeds.some((s) => s.step_breakdown !== 'unavailable')
              ? 'partial'
              : 'unavailable',
          workflows_profiled: [...new Set(repoSpeeds.flatMap((s) => s.workflows_profiled))].sort(),
          distinct_heads: repoSpeeds.reduce((a, s) => a + s.distinct_heads, 0),
          runs_analyzed: repoSpeeds.reduce((a, s) => a + s.runs_analyzed, 0),
          timing_only_runs: repoSpeeds.reduce((a, s) => a + s.timing_only_runs, 0),
          runs_excluded_cancelled: repoSpeeds.reduce((a, s) => a + s.runs_excluded_cancelled, 0),
          runs_excluded_failed: repoSpeeds.reduce((a, s) => a + s.runs_excluded_failed, 0),
          jobs_skipped: repoSpeeds.reduce((a, s) => a + s.jobs_skipped, 0),
          clock_skew_clamped: repoSpeeds.reduce((a, s) => a + s.clock_skew_clamped, 0),
          wall_p50_s: null,
          wall_p95_s: null,
          waiting_p50_s: null,
          waiting_p95_s: null,
          setup_p50_s: null,
          setup_p95_s: null,
          running_p50_s: null,
          running_p95_s: null,
          unclassified_active_p50_s: null,
          unattributed_boot_p50_s: null,
          rerun_rate_pct: null,
          effective_commit_to_green_p95_s: null,
          long_pole_job: null,
          long_pole_p50_s: null,
          cohorts: [],
          bottlenecks: [],
          top_steps: [],
          shard_groups: [],
          queue_wait: {
            waiting_p50_s: null,
            waiting_p95_s: null,
            distinct_heads_affected: repoSpeeds.reduce((a, s) => a + s.queue_wait.distinct_heads_affected, 0),
            gating_jobs_sampled: repoSpeeds.reduce((a, s) => a + s.queue_wait.gating_jobs_sampled, 0),
            elevated: repoSpeeds.some((s) => s.queue_wait.elevated),
            policy_wait_detected: repoSpeeds.some((s) => s.queue_wait.policy_wait_detected),
            note: 'Multi-repo fleet: inspect per_repo[] for repository-level queue wait and PR latency percentiles.',
          },
          cache_leads: [],
          per_repo: repoSpeeds,
          note: 'Multi-repo fleet: per-repository PR latency percentiles live in per_repo[]; top-level percentiles stay null to avoid blending distinct repositories.',
        }
      : undefined;
  return { checks, findings, leads, combinedSpeed };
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

  const multiRepo = targetRepos.length > 1;
  const fleetEval = evaluateFleetCollectedRepos(collectedRepos, config, todayIsoDate, startIso, endIso, attributor, opts.repoRoot, Boolean(opts.noSpeed), multiRepo);
  allChecks.push(...fleetEval.checks);
  allFindings.push(...fleetEval.findings);
  const combinedSpeed = fleetEval.combinedSpeed;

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
  if (combinedSpeed && !combinedSpeed.per_repo) {
    if (combinedSpeed.wall_p50_s !== null) snapshot.pr_wall_p50_s = combinedSpeed.wall_p50_s;
    if (combinedSpeed.wall_p95_s !== null) snapshot.pr_wall_p95_s = combinedSpeed.wall_p95_s;
    if (combinedSpeed.long_pole_job !== null) snapshot.pr_long_pole_job = combinedSpeed.long_pole_job;
    if (combinedSpeed.long_pole_p50_s !== null) snapshot.pr_long_pole_p50_s = combinedSpeed.long_pole_p50_s;
    if (combinedSpeed.rerun_rate_pct !== null) snapshot.pr_rerun_rate_pct = combinedSpeed.rerun_rate_pct;
  }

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
  const unscopedWaiverRepo = multiRepo
    ? (configSource === 'worktree' && !opts.forceRemote ? inferLocalGitHubOriginRepo(opts.repoRoot) : null)
    : undefined;
  const { active, waived, expired } = applyWaivers(
    allFindings,
    config,
    todayIsoDate,
    opts.noWaivers,
    multiRepo ? { unscopedWaiverRepo } : undefined,
  );
  const leads = unwaivedLeads([...bundle.offlineLeads, ...fleetEval.leads], config, todayIsoDate, opts.noWaivers, multiRepo ? { unscopedWaiverRepo } : undefined);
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
    : active.some((f) => !isNonBlockingAdvisoryFinding(f))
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
    leads,
    runtime,
    speed: combinedSpeed,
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
  leads: Lead[];
  runtime: RuntimeSection;
  speed?: SpeedSection;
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
    checks: summarizeChecks(p.allChecks, p.active),
    findings: p.active,
    waived_findings: p.waived,
    expired_waivers: p.expired,
    counts: p.counts,
    leads: p.leads,
    runtime: p.runtime,
    ...(p.speed ? { speed: p.speed } : {}),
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
