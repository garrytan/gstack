import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SafeReportRootError,
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
} from '../../safe-report-root';
import { spawnSync } from '../../spawn-sync';
import { applyWaivers, loadBaseRefConfig, loadWorktreeConfig, resolveThresholds } from '../config';
import { RATES_AS_OF } from '../pricing';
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
  type ReportCounts,
  type WorkflowParseFailure,
} from '../types';
import { MAX_WORKFLOW_BYTES, parseWorkflowYaml, type ParsedWorkflow } from '../yaml';
import { runCi01Static, type StaticCheckContext } from './ci01-premium-labels';
import { runCi03cStatic } from './ci03c-volatile-cache';
import { runCi04Static } from './ci04-soak-paid-runner';
import { runCi05Static } from './ci05-free-runner-candidates';
import { runCi06Static } from './ci06-concurrency';
import { runCi08Static } from './ci08-cost-scripts';
import { runCi09aStatic, runCi09cStatic } from './ci09-ephemeral-vms';

const SCRIPT_DIRS = ['scripts', 'bin', 'lib', '.github/scripts'] as const;
const SCRIPT_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs', '.sh', '.bash', '.py', '']);
const MAX_SCRIPT_BYTES = 512 * 1024;
const MAX_SCRIPTS_SCANNED = 500;

interface DiscoveredSources {
  workflows: ParsedWorkflow[];
  workflowsDiscovered: number;
  workflowsFailed: WorkflowParseFailure[];
  scriptFiles: Array<{ relPath: string; content: string }>;
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

function isExcludedScriptPath(relPosix: string): boolean {
  const parts = relPosix.split('/');
  if (parts.some((p) => p === 'test' || p === 'tests' || p === '__tests__' || p === 'node_modules' || p === 'dist' || p === 'fixtures' || p === '.git')) {
    return true;
  }
  if (relPosix.startsWith('lib/ci-audit/')) return true;
  if (/\.(?:test|spec)\.[a-z0-9]+$/i.test(relPosix)) return true;
  return false;
}

function isWorkflowFile(relPosix: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(relPosix);
}

function walkScriptsWorktree(
  safeRoot: string,
  dirAbs: string,
  out: Array<{ relPath: string; content: string }>,
): void {
  if (out.length >= MAX_SCRIPTS_SCANNED) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_SCRIPTS_SCANNED) break;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirAbs, entry.name);
    const relPosix = toPosix(path.relative(safeRoot, full));
    if (isExcludedScriptPath(relPosix)) continue;
    if (entry.isDirectory()) {
      walkScriptsWorktree(safeRoot, full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!SCRIPT_EXTS.has(ext)) continue;
    // Extensionless files are only scanned under bin/
    if (ext === '' && !relPosix.startsWith('bin/')) continue;
    try {
      const read = readRegularFileBounded(full, MAX_SCRIPT_BYTES);
      if (!read.oversize) out.push({ relPath: relPosix, content: read.data.toString('utf8') });
    } catch {
      // Skip oversized or unreadable script files
    }
  }
}

function discoverWorktreeSources(repoRoot: string): DiscoveredSources {
  let safeRoot: string;
  try {
    safeRoot = assertSafeReportRoot(repoRoot);
  } catch (err) {
    throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, (err as Error).message);
  }

  const workflows: ParsedWorkflow[] = [];
  const workflowsFailed: WorkflowParseFailure[] = [];
  let workflowsDiscovered = 0;

  const wfDir = path.join(safeRoot, '.github', 'workflows');
  if (fs.existsSync(wfDir)) {
    try {
      assertOwnedPath(safeRoot, wfDir);
      const entries = fs.readdirSync(wfDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!/\.ya?ml$/i.test(entry.name)) continue;
        const full = path.join(wfDir, entry.name);
        const relPosix = `.github/workflows/${entry.name}`;
        workflowsDiscovered++;
        try {
          const safeFile = assertOwnedPath(safeRoot, full);
          const read = readRegularFileBounded(safeFile, MAX_WORKFLOW_BYTES);
          if (read.oversize) {
            throw new Error(`Workflow exceeds ${MAX_WORKFLOW_BYTES} byte limit`);
          }
          workflows.push(parseWorkflowYaml(relPosix, read.data.toString('utf8')));
        } catch (err) {
          workflowsFailed.push({
            file: relPosix,
            error: err instanceof SafeReportRootError ? err.message : (err as Error).message,
          });
        }
      }
    } catch (err) {
      workflowsFailed.push({
        file: '.github/workflows',
        error: (err as Error).message,
      });
    }
  }

  const scriptFiles: Array<{ relPath: string; content: string }> = [];
  for (const sub of SCRIPT_DIRS) {
    const dirAbs = path.join(safeRoot, sub);
    if (!fs.existsSync(dirAbs)) continue;
    try {
      assertOwnedPath(safeRoot, dirAbs);
      walkScriptsWorktree(safeRoot, dirAbs, scriptFiles);
    } catch {
      // Skip symlinks or unowned dirs
    }
  }

  return { workflows, workflowsDiscovered, workflowsFailed, scriptFiles };
}

function discoverGitRefSources(repoRoot: string, ref: string): DiscoveredSources {
  const lsRes = spawnSync(
    'git',
    ['-C', repoRoot, 'ls-tree', '-r', '--name-only', ref, '--', '.github/workflows', ...SCRIPT_DIRS],
    { encoding: 'utf8', timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
  );
  if (lsRes.status !== 0) {
    throw new CiAuditError(
      'CI_AUDIT_BASE_REF_MISSING',
      2,
      `Could not list files at base ref "${ref}"`,
      lsRes.stderr.trim(),
    );
  }
  const files = lsRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();

  const workflows: ParsedWorkflow[] = [];
  const workflowsFailed: WorkflowParseFailure[] = [];
  let workflowsDiscovered = 0;
  const scriptFiles: Array<{ relPath: string; content: string }> = [];

  for (const relPosix of files) {
    if (isWorkflowFile(relPosix)) {
      workflowsDiscovered++;
      const show = spawnSync('git', ['-C', repoRoot, 'show', `${ref}:${relPosix}`], {
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: MAX_WORKFLOW_BYTES + 4096,
      });
      if (show.status !== 0) {
        workflowsFailed.push({ file: relPosix, error: show.stderr.trim() || 'git show failed' });
        continue;
      }
      try {
        workflows.push(parseWorkflowYaml(relPosix, show.stdout));
      } catch (err) {
        workflowsFailed.push({ file: relPosix, error: (err as Error).message });
      }
      continue;
    }

    if (scriptFiles.length >= MAX_SCRIPTS_SCANNED) continue;
    if (isExcludedScriptPath(relPosix)) continue;
    const ext = path.extname(relPosix).toLowerCase();
    if (!SCRIPT_EXTS.has(ext)) continue;
    if (ext === '' && !relPosix.startsWith('bin/')) continue;
    const show = spawnSync('git', ['-C', repoRoot, 'show', `${ref}:${relPosix}`], {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: MAX_SCRIPT_BYTES + 4096,
    });
    if (show.status === 0 && Buffer.byteLength(show.stdout, 'utf8') <= MAX_SCRIPT_BYTES) {
      scriptFiles.push({ relPath: relPosix, content: show.stdout });
    }
  }

  return { workflows, workflowsDiscovered, workflowsFailed, scriptFiles };
}

function executeStaticChecks(
  repoRoot: string,
  sources: DiscoveredSources,
  config: CiAuditConfig | null,
  todayIsoDate: string,
): { checks: CheckSummary[]; findings: Finding[] } {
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

  const c1 = runCi01Static(ctx);
  const c3 = runCi03cStatic(ctx);
  const c4 = runCi04Static(ctx);
  const c5 = runCi05Static(ctx);
  const c6 = runCi06Static(ctx);
  const c8 = runCi08Static(ctx);
  const c9a = runCi09aStatic(ctx);
  const c9c = runCi09cStatic(ctx, c9a.hasVmScripts);

  const checks: CheckSummary[] = [
    c1.summary,
    c3.summary,
    c4.summary,
    c5.summary,
    c6.summary,
    c8.summary,
    c9a.summary,
    c9c.summary,
  ];
  const findings = [
    ...c1.findings,
    ...c3.findings,
    ...c4.findings,
    ...c5.findings,
    ...c6.findings,
    ...c8.findings,
    ...c9a.findings,
    ...c9c.findings,
  ].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.fingerprint.localeCompare(b.fingerprint));

  return { checks, findings };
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

export function findingsTriggerFailOn(findings: Finding[], failOn: FailOnLevel): boolean {
  if (failOn === 'none') return false;
  const threshold = FAIL_ON_RANK[failOn];
  return findings.some((f) => f.status !== 'unverified_dynamic' && SEVERITY_RANK[f.severity] >= threshold);
}

export interface StaticAuditOptions {
  repoRoot: string;
  configPath?: string;
  noWaivers?: boolean;
  failOn?: FailOnLevel;
  allowPartial?: boolean;
  todayIsoDate?: string;
}

/** Run offline static audit over the target repository worktree. */
export function runStaticAudit(opts: StaticAuditOptions): { report: AuditReport; exitCode: 0 | 1 | 4 } {
  const todayIsoDate = opts.todayIsoDate ?? new Date().toISOString().slice(0, 10);
  const { config, source } = loadWorktreeConfig(opts.repoRoot, opts.configPath);
  const sources = discoverWorktreeSources(opts.repoRoot);
  const { checks, findings } = executeStaticChecks(opts.repoRoot, sources, config, todayIsoDate);
  const { active, waived, expired } = applyWaivers(findings, config, todayIsoDate, opts.noWaivers);

  const counts = computeCounts(active, waived, expired.length);
  const incomplete = sources.workflowsDiscovered > 0 && sources.workflows.length === 0;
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
  };

  if (incomplete && !opts.allowPartial) return { report, exitCode: 4 };
  if (hasBlocking) return { report, exitCode: 1 };
  return { report, exitCode: 0 };
}

function resolveDefaultBaseRef(repoRoot: string, requestedBase?: string): string {
  const candidate = requestedBase?.trim()
    || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/HEAD');

  const verify = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (verify.status === 0) return candidate;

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
  const baseRef = resolveDefaultBaseRef(opts.repoRoot, opts.baseRef);
  const { config: baseConfig, source: configSource } = loadBaseRefConfig(opts.repoRoot, baseRef);

  const baseSources = discoverGitRefSources(opts.repoRoot, baseRef);
  const headSources = discoverWorktreeSources(opts.repoRoot);

  const baseRaw = executeStaticChecks(opts.repoRoot, baseSources, baseConfig, todayIsoDate);
  const headRaw = executeStaticChecks(opts.repoRoot, headSources, baseConfig, todayIsoDate);

  const baseEvaluated = applyWaivers(baseRaw.findings, baseConfig, todayIsoDate, opts.noWaivers);
  const headEvaluated = applyWaivers(headRaw.findings, baseConfig, todayIsoDate, opts.noWaivers);

  const baseFingerprints = new Set(baseEvaluated.active.map((f) => f.fingerprint));
  const headFingerprints = new Set(headEvaluated.active.map((f) => f.fingerprint));

  const newFindings = headEvaluated.active.filter((f) => !baseFingerprints.has(f.fingerprint));
  const resolvedFingerprints = [...baseFingerprints].filter((fp) => !headFingerprints.has(fp)).sort();
  const unchangedCount = headEvaluated.active.length - newFindings.length;

  const counts = computeCounts(newFindings, headEvaluated.waived, headEvaluated.expired.length);
  const incomplete = headSources.workflowsDiscovered > 0 && headSources.workflows.length === 0;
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
    workflows_failed: headSources.workflowsFailed,
    checks: headRaw.checks,
    findings: newFindings,
    waived_findings: headEvaluated.waived,
    expired_waivers: headEvaluated.expired,
    counts,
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
