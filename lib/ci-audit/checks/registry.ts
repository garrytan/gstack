import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SafeReportRootError,
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
} from '../../safe-report-root';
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

const SCRIPT_DIRS = ['.github/scripts', 'bin', 'lib', 'scripts'] as const;
const SCRIPT_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs', '.sh', '.bash', '.py', '']);
const MAX_SCRIPT_BYTES = 512 * 1024;
const MAX_TOTAL_SCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_SCRIPTS_SCANNED = 10_000;
const GIT_BATCH_MAX_FILES = 100;
const GIT_BATCH_MAX_BYTES = 8 * 1024 * 1024;

interface DiscoveredSources {
  workflows: ParsedWorkflow[];
  workflowsDiscovered: number;
  workflowsFailed: WorkflowParseFailure[];
  scriptFiles: Array<{ relPath: string; content: string }>;
  skippedScripts: string[];
}

interface GitTreeBlob {
  relPosix: string;
  oid: string;
  size: number;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

function isEligibleScriptPath(relPosix: string): boolean {
  if (isExcludedScriptPath(relPosix)) return false;
  const ext = path.extname(relPosix).toLowerCase();
  if (!SCRIPT_EXTS.has(ext)) return false;
  if (ext === '' && !relPosix.startsWith('bin/')) return false;
  return true;
}

function isWorkflowFile(relPosix: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(relPosix);
}

function collectWorktreeScriptPaths(
  safeRoot: string,
  dirAbs: string,
  out: Array<{ relPosix: string; fullPath: string }>,
  skippedScripts: string[],
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    skippedScripts.push(toPosix(path.relative(safeRoot, dirAbs)));
    return;
  }
  entries.sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirAbs, entry.name);
    const relPosix = toPosix(path.relative(safeRoot, full));
    if (isExcludedScriptPath(relPosix)) continue;
    if (entry.isDirectory()) {
      collectWorktreeScriptPaths(safeRoot, full, out, skippedScripts);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!isEligibleScriptPath(relPosix)) continue;
    out.push({ relPosix, fullPath: full });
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
      const entries = fs.readdirSync(wfDir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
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

  const candidates: Array<{ relPosix: string; fullPath: string }> = [];
  const skippedScripts: string[] = [];
  for (const sub of SCRIPT_DIRS) {
    const dirAbs = path.join(safeRoot, sub);
    if (!fs.existsSync(dirAbs)) continue;
    try {
      assertOwnedPath(safeRoot, dirAbs);
      collectWorktreeScriptPaths(safeRoot, dirAbs, candidates, skippedScripts);
    } catch {
      skippedScripts.push(sub);
    }
  }
  candidates.sort((a, b) => compareAscii(a.relPosix, b.relPosix));

  const bounded = candidates.slice(0, MAX_SCRIPTS_SCANNED);
  for (let i = MAX_SCRIPTS_SCANNED; i < candidates.length; i++) {
    skippedScripts.push(candidates[i]!.relPosix);
  }

  const scriptFiles: Array<{ relPath: string; content: string }> = [];
  let totalScriptBytes = 0;
  for (const item of bounded) {
    try {
      const read = readRegularFileBounded(item.fullPath, MAX_SCRIPT_BYTES);
      if (read.oversize || totalScriptBytes + read.data.length > MAX_TOTAL_SCRIPT_BYTES) {
        skippedScripts.push(item.relPosix);
        continue;
      }
      totalScriptBytes += read.data.length;
      scriptFiles.push({ relPath: item.relPosix, content: read.data.toString('utf8') });
    } catch {
      skippedScripts.push(item.relPosix);
    }
  }

  return { workflows, workflowsDiscovered, workflowsFailed, scriptFiles, skippedScripts };
}

function readGitBlobsBatch(absRoot: string, blobs: GitTreeBlob[]): Map<string, string> {
  const out = new Map<string, string>();
  const env = offlineGitEnv();
  let idx = 0;
  while (idx < blobs.length) {
    const chunk: GitTreeBlob[] = [];
    let chunkBytes = 0;
    while (idx < blobs.length && chunk.length < GIT_BATCH_MAX_FILES) {
      const next = blobs[idx]!;
      if (chunk.length > 0 && chunkBytes + next.size > GIT_BATCH_MAX_BYTES) break;
      chunk.push(next);
      chunkBytes += next.size;
      idx++;
    }
    const input = chunk.map((b) => b.oid).join('\n') + '\n';
    const res = spawnSync('git', [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'cat-file', '--batch'], {
      input,
      env,
      timeout: 30_000,
      maxBuffer: Math.max(chunkBytes + chunk.length * 128 + 65_536, 1024 * 1024),
    });
    if (res.status !== 0 || res.error) {
      const stderr = res.stderr ? res.stderr.toString('utf8').trim() : '';
      throw new CiAuditError(
        'CI_AUDIT_BASE_REF_MISSING',
        2,
        'git cat-file --batch failed while reading local base objects (partial clone objects may be missing locally)',
        stderr || res.error?.message,
      );
    }
    const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? '', 'utf8');
    let offset = 0;
    for (const blob of chunk) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl < 0) break;
      const header = buf.subarray(offset, nl).toString('utf8');
      offset = nl + 1;
      const parts = header.split(' ');
      if (parts[1] === 'missing') continue;
      const byteLen = Number.parseInt(parts[2] ?? '', 10);
      if (!Number.isFinite(byteLen) || offset + byteLen > buf.length) break;
      out.set(blob.relPosix, buf.subarray(offset, offset + byteLen).toString('utf8'));
      offset += byteLen + 1;
    }
  }
  return out;
}

function discoverGitRefSources(repoRoot: string, ref: string): DiscoveredSources {
  const absRoot = path.resolve(repoRoot);
  const lsRes = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'ls-tree', '-r', '-l', '-z', ref, '--', '.github/workflows', ...SCRIPT_DIRS],
    { encoding: 'utf8', env: offlineGitEnv(), timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (lsRes.status !== 0 || lsRes.error) {
    throw new CiAuditError(
      'CI_AUDIT_BASE_REF_MISSING',
      2,
      `Could not list local files at base ref "${ref}"`,
      lsRes.stderr?.trim() || lsRes.error?.message,
    );
  }

  const workflowBlobs: GitTreeBlob[] = [];
  const scriptCandidates: GitTreeBlob[] = [];
  const workflowsFailed: WorkflowParseFailure[] = [];
  const skippedScripts: string[] = [];
  let workflowsDiscovered = 0;

  for (const record of lsRes.stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx < 0) continue;
    const meta = record.slice(0, tabIdx).trim().split(/\s+/);
    const relPosix = record.slice(tabIdx + 1);
    const mode = meta[0];
    const objType = meta[1];
    const oid = meta[2];
    const size = Number.parseInt(meta[3] ?? '', 10);
    if (!oid || !Number.isFinite(size)) continue;

    if (isWorkflowFile(relPosix)) {
      workflowsDiscovered++;
      if (objType !== 'blob' || mode === '120000') {
        workflowsFailed.push({ file: relPosix, error: `Unsupported git object mode ${mode ?? 'unknown'}` });
        continue;
      }
      if (size > MAX_WORKFLOW_BYTES) {
        workflowsFailed.push({ file: relPosix, error: `Workflow exceeds ${MAX_WORKFLOW_BYTES} byte limit` });
        continue;
      }
      workflowBlobs.push({ relPosix, oid, size });
      continue;
    }

    if (objType !== 'blob' || mode === '120000') continue;
    if (!isEligibleScriptPath(relPosix)) continue;
    if (size > MAX_SCRIPT_BYTES) {
      skippedScripts.push(relPosix);
      continue;
    }
    scriptCandidates.push({ relPosix, oid, size });
  }

  workflowBlobs.sort((a, b) => compareAscii(a.relPosix, b.relPosix));
  scriptCandidates.sort((a, b) => compareAscii(a.relPosix, b.relPosix));

  const boundedScripts: GitTreeBlob[] = [];
  let totalScriptBytes = 0;
  for (let i = 0; i < scriptCandidates.length; i++) {
    const sc = scriptCandidates[i]!;
    if (boundedScripts.length >= MAX_SCRIPTS_SCANNED || totalScriptBytes + sc.size > MAX_TOTAL_SCRIPT_BYTES) {
      skippedScripts.push(sc.relPosix);
      continue;
    }
    totalScriptBytes += sc.size;
    boundedScripts.push(sc);
  }

  const contents = readGitBlobsBatch(absRoot, [...workflowBlobs, ...boundedScripts]);
  const workflows: ParsedWorkflow[] = [];
  for (const wf of workflowBlobs) {
    const raw = contents.get(wf.relPosix);
    if (raw === undefined) {
      workflowsFailed.push({ file: wf.relPosix, error: 'git cat-file did not return local blob' });
      continue;
    }
    try {
      workflows.push(parseWorkflowYaml(wf.relPosix, raw));
    } catch (err) {
      workflowsFailed.push({ file: wf.relPosix, error: (err as Error).message });
    }
  }

  const scriptFiles: Array<{ relPath: string; content: string }> = [];
  for (const sc of boundedScripts) {
    const raw = contents.get(sc.relPosix);
    if (raw !== undefined) scriptFiles.push({ relPath: sc.relPosix, content: raw });
    else skippedScripts.push(sc.relPosix);
  }

  return { workflows, workflowsDiscovered, workflowsFailed, scriptFiles, skippedScripts };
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
  ].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || compareAscii(a.fingerprint, b.fingerprint));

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

function effectiveFindingRank(f: Finding): number {
  return f.status === 'unverified_dynamic' ? -1 : SEVERITY_RANK[f.severity];
}

function findingJobScope(f: Finding): string | null {
  const m = f.fingerprint.match(/^[^:]+:([^:]+:jobs.[^:]+):/);
  return m ? m[1]! : null;
}

function diffActiveFindings(
  baseActive: Finding[],
  headActive: Finding[],
  headUncoveredPaths: Set<string>,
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

  // Detect jobs that traded a literal base CI-01/CI-04 finding for an unverified_dynamic runner on head
  const headDynamicJobs = new Set<string>();
  for (const hf of headActive) {
    if (hf.status === 'unverified_dynamic') {
      const scope = findingJobScope(hf);
      if (scope) headDynamicJobs.add(scope);
    }
  }
  const dynamicDowngradeJobs = new Set<string>();
  const resolvedFingerprints: string[] = [];

  for (const [fp, baseGroup] of baseByFp.entries()) {
    if (headByFp.has(fp)) continue;
    if (baseGroup.some((bf) => headUncoveredPaths.has(bf.file) || [...headUncoveredPaths].some((p) => bf.file.startsWith(`${p}/`)))) {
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
  const { checks, findings } = executeStaticChecks(opts.repoRoot, sources, config, todayIsoDate);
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
  };

  if (incomplete && !opts.allowPartial) return { report, exitCode: 4 };
  if (hasBlocking) return { report, exitCode: 1 };
  return { report, exitCode: 0 };
}

function resolveDefaultBaseRef(repoRoot: string, requestedBase?: string): string {
  const absRoot = path.resolve(repoRoot);
  const candidate = requestedBase?.trim()
    || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/HEAD');

  const verify = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`],
    { encoding: 'utf8', env: offlineGitEnv(), timeout: 15_000 },
  );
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

  const headUncoveredPaths = new Set<string>([
    ...headSources.workflowsFailed.map((w) => w.file),
    ...headSources.skippedScripts,
  ]);
  const { newFindings, resolvedFingerprints, unchangedCount, dynamicDowngradeJobs } = diffActiveFindings(
    baseEvaluated.active,
    headEvaluated.active,
    headUncoveredPaths,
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
