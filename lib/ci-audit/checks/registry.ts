import * as path from 'node:path';
import { spawnSync } from '../../spawn-sync';
import {
  OFFLINE_GIT_FLAGS,
  applyWaivers,
  loadBaseRefConfig,
  loadWorktreeConfig,
  offlineGitEnv,
  resolveThresholds,
} from '../config';
import { RATES_AS_OF } from '../pricing';
import {
  compareAscii,
  discoverGitRefSources,
  discoverWorktreeSources,
  type DiscoveredSources,
} from '../sources';
import {
  CI_AUDIT_SCHEMA_VERSION,
  CiAuditError,
  FAIL_ON_RANK,
  SEVERITY_RANK,
  type AuditReport,
  type CheckSummary,
  type CiAuditConfig,
  type FailOnLevel,
  type Finding,
  type Lead,
  type ReportCounts,
  type WorkflowParseFailure,
} from '../types';
import type { StaticCheckContext } from './ci01-premium-labels';
import { collectLeads } from '../leads';
import { runStaticCheckSuite } from './static-suite';

function executeStaticChecks(
  repoRoot: string,
  sources: DiscoveredSources,
  config: CiAuditConfig | null,
  todayIsoDate: string,
): { checks: CheckSummary[]; findings: Finding[]; leads: Lead[] } {
  const ctx: StaticCheckContext = {
    repoRoot,
    workflows: sources.workflows,
    scriptFiles: sources.scriptFiles,
    repoVisibility: config?.repo_visibility ?? 'unknown',
    customRates: config?.rates,
    thresholds: resolveThresholds(config),
    todayIsoDate,
    billingAlertVerifiedAt: config?.billing_alert?.verified_at,
  };

  const suite = runStaticCheckSuite(ctx, { includeCi05Static: true, includeLocalScripts: true });
  return { checks: suite.checks, findings: suite.findings, leads: collectLeads(ctx) };
}

export function computeCounts(active: Finding[], waived: Finding[], expiredCount: number): ReportCounts {
  const counts: ReportCounts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
    unverified: 0,
    waived: waived.length,
    expired_waivers: expiredCount,
  };
  for (const f of active) {
    if (f.status === 'unverified_dynamic') {
      counts.unverified++;
      continue;
    }
    counts[f.severity]++;
  }
  return counts;
}

export function isNonBlockingAdvisoryFinding(f: Finding): boolean {
  return f.status === 'unverified_dynamic' || (f.status === 'candidate' && f.id === 'CI-14');
}

export function findingsTriggerFailOn(findings: Finding[], failOn: FailOnLevel): boolean {
  if (failOn === 'none') return false;
  const threshold = FAIL_ON_RANK[failOn];
  return findings.some(
    (f) => !isNonBlockingAdvisoryFinding(f) && SEVERITY_RANK[f.severity] >= threshold,
  );
}

function effectiveFindingRank(f: Finding): number {
  return f.status === 'unverified_dynamic' ? -1 : SEVERITY_RANK[f.severity];
}

function findingJobScope(f: Finding): string | null {
  const m = f.fingerprint.match(/^[^:]+:([^:]+:jobs\.[^:]+):/);
  return m ? m[1]! : null;
}

function diffActiveFindings(
  baseActive: Finding[],
  headActive: Finding[],
  headUncoveredPaths: Set<string>,
  headJobScopes?: Set<string>,
): {
  newFindings: Finding[];
  resolvedFingerprints: string[];
  unchangedCount: number;
  dynamicDowngradeJobs: string[];
} {
  const baseByFp = new Map<string, Finding[]>();
  for (const bf of baseActive) {
    const arr = baseByFp.get(bf.fingerprint) ?? [];
    arr.push(bf);
    baseByFp.set(bf.fingerprint, arr);
  }
  for (const arr of baseByFp.values()) {
    arr.sort((a, b) => effectiveFindingRank(b) - effectiveFindingRank(a));
  }

  const headByFp = new Map<string, Finding[]>();
  for (const hf of headActive) {
    const arr = headByFp.get(hf.fingerprint) ?? [];
    arr.push(hf);
    headByFp.set(hf.fingerprint, arr);
  }

  const newFindings: Finding[] = [];
  let unchangedCount = 0;

  for (const [fp, headGroup] of headByFp.entries()) {
    const sortedHead = [...headGroup].sort((a, b) => effectiveFindingRank(b) - effectiveFindingRank(a));
    const baseGroup = baseByFp.get(fp) ?? [];
    const used = new Array<boolean>(baseGroup.length).fill(false);

    for (const hf of sortedHead) {
      const hRank = effectiveFindingRank(hf);
      let matchedIdx = -1;
      for (let i = 0; i < baseGroup.length; i++) {
        if (!used[i] && effectiveFindingRank(baseGroup[i]!) >= hRank) {
          matchedIdx = i;
          break;
        }
      }
      if (matchedIdx >= 0) {
        used[matchedIdx] = true;
        unchangedCount++;
      } else {
        newFindings.push(hf);
      }
    }
  }

  newFindings.sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || compareAscii(a.fingerprint, b.fingerprint),
  );

  const baseDynamicScopes = new Set<string>();
  for (const bf of baseActive) {
    if (bf.status === 'unverified_dynamic') {
      const scope = findingJobScope(bf);
      if (scope) baseDynamicScopes.add(scope);
    }
  }
  const headDynamicJobs = new Set<string>();
  const newDynamicFiles = new Set<string>();
  for (const hf of headActive) {
    if (hf.status === 'unverified_dynamic') {
      const scope = findingJobScope(hf);
      if (scope) {
        headDynamicJobs.add(scope);
        if (!baseDynamicScopes.has(scope)) newDynamicFiles.add(hf.file);
      }
    }
  }
  const dynamicDowngradeJobs = new Set<string>();
  const resolvedFingerprints: string[] = [];

  for (const [fp, baseGroup] of baseByFp.entries()) {
    if (headByFp.has(fp)) continue;
    if (baseGroup.some((bf) => (bf.id === 'CI-09c' && headUncoveredPaths.size > 0) || headUncoveredPaths.has(bf.file) || [...headUncoveredPaths].some((p) => bf.file.startsWith(`${p}/`)))) {
      continue;
    }
    const shadowedByDynamic = baseGroup.some((bf) => {
      if (bf.id !== 'CI-01' && bf.id !== 'CI-04') return false;
      if (bf.status === 'unverified_dynamic') return false;
      const scope = findingJobScope(bf);
      if (scope && headDynamicJobs.has(scope)) {
        dynamicDowngradeJobs.add(scope);
        return true;
      }
      if (newDynamicFiles.has(bf.file) && (!scope || !headJobScopes || !headJobScopes.has(scope))) {
        dynamicDowngradeJobs.add(scope ?? bf.file);
        return true;
      }
      return false;
    });
    if (shadowedByDynamic) continue;
    resolvedFingerprints.push(fp);
  }
  resolvedFingerprints.sort(compareAscii);

  return {
    newFindings,
    resolvedFingerprints,
    unchangedCount,
    dynamicDowngradeJobs: [...dynamicDowngradeJobs].sort(compareAscii),
  };
}

/** Leads without the ones someone waived. An expired waiver brings the lead back and nothing else. */
export function unwaivedLeads(
  leads: Lead[],
  config: CiAuditConfig | null,
  todayIsoDate: string,
  noWaivers?: boolean,
  waiverOpts?: Parameters<typeof applyWaivers>[4],
): Lead[] {
  const waived = new Set(applyWaivers(leads, config, todayIsoDate, noWaivers, waiverOpts).waived.map((f) => f.fingerprint));
  return leads.filter((l) => !waived.has(l.fingerprint));
}

export interface StaticAuditOptions {
  repoRoot: string;
  configPath?: string;
  noConfig?: boolean;
  noWaivers?: boolean;
  failOn?: FailOnLevel;
  allowPartial?: boolean;
  todayIsoDate?: string;
}

/** Run offline static audit over the target repository worktree. */
export function runStaticAudit(opts: StaticAuditOptions): { report: AuditReport; exitCode: 0 | 1 | 4 } {
  const todayIsoDate = opts.todayIsoDate ?? new Date().toISOString().slice(0, 10);
  const { config, source } = opts.noConfig
    ? { config: null, source: 'none' as const }
    : loadWorktreeConfig(opts.repoRoot, opts.configPath);
  const sources = discoverWorktreeSources(opts.repoRoot);
  const { checks, findings, leads } = executeStaticChecks(opts.repoRoot, sources, config, todayIsoDate);
  const { active, waived, expired } = applyWaivers(findings, config, todayIsoDate, opts.noWaivers);

  const counts = computeCounts(active, waived, expired.length);
  const incomplete = sources.workflowsFailed.length > 0 || sources.skippedScripts.length > 0;
  const failOn = opts.failOn ?? 'none';
  const hasBlocking = findingsTriggerFailOn(active, failOn);

  const status: AuditReport['status'] = incomplete
    ? 'incomplete'
    : active.some((f) => f.status !== 'unverified_dynamic')
      ? 'findings'
      : 'pass';

  const report: AuditReport = {
    schema_version: CI_AUDIT_SCHEMA_VERSION,
    mode: 'static',
    status,
    coverage: 'static',
    rates_as_of: RATES_AS_OF,
    generated_at: new Date().toISOString(),
    repo_root: path.resolve(opts.repoRoot),
    config_source: source,
    workflows_discovered: sources.workflowsDiscovered,
    workflows_parsed: sources.workflows.length,
    workflows_failed: sources.workflowsFailed,
    checks,
    findings: active,
    waived_findings: waived,
    expired_waivers: expired,
    counts,
    leads: unwaivedLeads(leads, config, todayIsoDate, opts.noWaivers),
  };

  if (incomplete && !opts.allowPartial) return { report, exitCode: 4 };
  if (hasBlocking) return { report, exitCode: 1 };
  return { report, exitCode: 0 };
}

function resolveDefaultBaseRef(repoRoot: string, requestedBase?: string): { displayRef: string; commitOid: string } {
  const absRoot = path.resolve(repoRoot);
  const candidate = requestedBase?.trim()
    || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/HEAD');

  const verify = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`],
    { encoding: 'utf8', env: offlineGitEnv(), timeout: 15_000 },
  );
  if (verify.status === 0 && verify.stdout.trim()) {
    return { displayRef: candidate, commitOid: verify.stdout.trim() };
  }

  const stderr = (verify.stderr ?? '').trim();
  if (verify.error || (stderr && !/needed a single revision|unknown revision|not a valid object name/i.test(stderr))) {
    throw new CiAuditError(
      'CI_AUDIT_BASE_REF_MISSING',
      2,
      `git failed while resolving base ref "${candidate}": ${stderr || verify.error?.message || 'unknown error'}`,
      stderr || verify.error?.message,
    );
  }

  const branchName = candidate.replace(/^origin\//, '').replace(/^HEAD$/, 'main');
  const fetchCmd = `git fetch --no-tags --depth=1 origin refs/heads/${branchName}:refs/remotes/origin/${branchName}`;
  throw new CiAuditError(
    'CI_AUDIT_BASE_REF_MISSING',
    2,
    `Base ref "${candidate}" is missing in this checkout (often a shallow clone). Fetch it first: ${fetchCmd}`,
    fetchCmd,
  );
}

function formatEscapeHatch(newFindings: Finding[], todayIsoDate: string): string | undefined {
  const actionable = newFindings.filter((f) => f.status !== 'unverified_dynamic');
  if (actionable.length === 0) return undefined;
  const expiresDate = new Date(Date.parse(`${todayIsoDate}T00:00:00Z`) + 30 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const sampleWaivers = actionable.slice(0, 3).map((f) => ({
    fingerprint: f.fingerprint,
    check: f.id,
    reason: 'Explain why this runner/concurrency exception is required',
    expires: expiresDate,
    approved_by: 'maintainer-handle',
  }));
  return [
    'Sanctioned escape hatch: waivers are read ONLY from the base branch (PR self-waivers are ignored).',
    'To waive an intentional exception, land a CODEOWNERS/maintainer-approved entry in .gstack/ci-audit.json on the base branch:',
    JSON.stringify({ waivers: sampleWaivers }, null, 2),
  ].join('\n');
}

export interface DiffAuditOptions {
  repoRoot: string;
  baseRef?: string;
  noWaivers?: boolean;
  failOn?: FailOnLevel;
  allowPartial?: boolean;
  todayIsoDate?: string;
}

/**
 * Run PR regression diff against <baseRef> using base-owned .gstack/ci-audit.json
 * (waivers, thresholds, rates, reuse_jobs, billing_alert all come strictly from <baseRef>).
 */
export function runDiffAudit(opts: DiffAuditOptions): { report: AuditReport; exitCode: 0 | 1 | 4 } {
  const todayIsoDate = opts.todayIsoDate ?? new Date().toISOString().slice(0, 10);
  const { displayRef: baseRef, commitOid: baseOid } = resolveDefaultBaseRef(opts.repoRoot, opts.baseRef);
  const { config: baseConfig, source: configSource } = loadBaseRefConfig(opts.repoRoot, baseOid);

  const baseSources = discoverGitRefSources(opts.repoRoot, baseOid);
  const headSources = discoverWorktreeSources(opts.repoRoot);

  const baseRaw = executeStaticChecks(opts.repoRoot, baseSources, baseConfig, todayIsoDate);
  const headRaw = executeStaticChecks(opts.repoRoot, headSources, baseConfig, todayIsoDate);

  const baseEvaluated = applyWaivers(baseRaw.findings, baseConfig, todayIsoDate, opts.noWaivers);

  // Never allow a base waiver granted at a lower severity to silence a head severity upgrade on the same fingerprint
  const baseMaxRankByFp = new Map<string, number>();
  for (const bf of baseRaw.findings) {
    const r = effectiveFindingRank(bf);
    const prev = baseMaxRankByFp.get(bf.fingerprint);
    if (prev === undefined || r > prev) baseMaxRankByFp.set(bf.fingerprint, r);
  }
  const headWaivable: Finding[] = [];
  const headUpgradedUnwaivable: Finding[] = [];
  for (const hf of headRaw.findings) {
    const baseMax = baseMaxRankByFp.get(hf.fingerprint);
    if (baseMax !== undefined && effectiveFindingRank(hf) > baseMax) {
      headUpgradedUnwaivable.push(hf);
    } else {
      headWaivable.push(hf);
    }
  }
  const headWaivedEval = applyWaivers(headWaivable, baseConfig, todayIsoDate, opts.noWaivers);
  const headEvaluated = {
    active: [...headWaivedEval.active, ...headUpgradedUnwaivable],
    waived: headWaivedEval.waived,
    expired: headWaivedEval.expired,
  };

  const headUncoveredPaths = new Set<string>([
    ...headSources.workflowsFailed.map((w) => w.file),
    ...headSources.skippedScripts,
  ]);
  const headJobScopes = new Set<string>();
  for (const wf of headSources.workflows) {
    for (const jobId of Object.keys(wf.jobs)) {
      headJobScopes.add(`${wf.file}:jobs.${jobId}`);
    }
  }
  const { newFindings, resolvedFingerprints, unchangedCount, dynamicDowngradeJobs } = diffActiveFindings(
    baseEvaluated.active,
    headEvaluated.active,
    headUncoveredPaths,
    headJobScopes,
  );

  const combinedWorkflowFailures: WorkflowParseFailure[] = [
    ...headSources.workflowsFailed,
    ...baseSources.workflowsFailed.map((w) => ({
      file: `${w.file} (base:${baseRef})`,
      error: w.error,
    })),
  ];

  const counts = computeCounts(newFindings, headEvaluated.waived, headEvaluated.expired.length);
  const incomplete = combinedWorkflowFailures.length > 0
    || headSources.skippedScripts.length > 0
    || baseSources.skippedScripts.length > 0
    || dynamicDowngradeJobs.length > 0;
  const failOn = opts.failOn ?? 'high';
  const hasBlocking = findingsTriggerFailOn(newFindings, failOn);

  const status: AuditReport['status'] = incomplete
    ? 'incomplete'
    : newFindings.some((f) => f.status !== 'unverified_dynamic')
      ? 'findings'
      : 'pass';

  const report: AuditReport = {
    schema_version: CI_AUDIT_SCHEMA_VERSION,
    mode: 'diff',
    status,
    coverage: 'static',
    rates_as_of: RATES_AS_OF,
    generated_at: new Date().toISOString(),
    repo_root: path.resolve(opts.repoRoot),
    base_ref: baseRef,
    config_source: configSource,
    workflows_discovered: headSources.workflowsDiscovered,
    workflows_parsed: headSources.workflows.length,
    workflows_failed: combinedWorkflowFailures,
    checks: headRaw.checks,
    findings: newFindings,
    waived_findings: headEvaluated.waived,
    expired_waivers: headEvaluated.expired,
    counts,
    leads: unwaivedLeads(headRaw.leads, baseConfig, todayIsoDate, opts.noWaivers)
      .filter((lead) => !baseRaw.leads.some((b) => b.fingerprint === lead.fingerprint)),
    diff: {
      base_ref: baseRef,
      new_findings: newFindings,
      resolved_fingerprints: resolvedFingerprints,
      unchanged_count: unchangedCount,
      escape_hatch: hasBlocking ? formatEscapeHatch(newFindings, todayIsoDate) : undefined,
    },
  };

  if (incomplete && !opts.allowPartial) return { report, exitCode: 4 };
  if (hasBlocking) return { report, exitCode: 1 };
  return { report, exitCode: 0 };
}
