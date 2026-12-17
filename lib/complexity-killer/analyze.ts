/**
 * Complexity Killer analysis engine — Chesterton's Fence 5-axis evaluation
 * (KEEP / NARROW / REMOVE / UNKNOWN), fail-closed harm classification,
 * verified independent-backstop detection, strict allowlist safety locks,
 * unit-separated lexicographic ranking, and 4-field reversal recipes.
 */
import * as crypto from 'node:crypto';
import { compareAscii } from '../ci-audit/sources';
import type { ParsedWorkflow, WorkflowJob, WorkflowStep } from '../ci-audit/yaml';
import {
  COMPLEXITY_KILLER_SCHEMA_VERSION,
  type Candidate, type CandidateBucket, type CandidateReversal, type CatchSignal,
  type CollectedEvidence, type ComplexityKillerOptions, type ComplexityKillerReport,
  type Disposition, type FailureClass, type FenceAxes, type FenceDisposition,
  type HarmTier, type LiveWorkflowCatchStats, type Provenance, type SavingsKind,
} from './collect';

export const RANKING_KEYS = [
  'cost.provenance (measured > structural_zero_harm > estimated > unknown)',
  'cost.estimated_usd (desc)',
  'cost.machine_minutes (desc)',
  'cost.human_delay_minutes (desc)',
  'cost.always_on_tokens (desc)',
  'cost.churn_commits (desc)',
  'id (ascii asc)',
] as const;

const PROVENANCE_RANK: Readonly<Record<Provenance, number>> = { measured: 3, structural_zero_harm: 2, estimated: 1, unknown: 0 };

const ACTIONABLE_DISPOSITIONS = new Set<Disposition>(['remove', 'narrow', 'merge', 'move_off_critical_path', 'make_advisory']);

const STRUCTURAL_ZERO_HARM_CI_IDS = new Set(['CI-04', 'CI-06', 'CI-10', 'CI-14']);
// Only deterministic lossless prose findings qualify (heuristic 50% overlap DUPLICATE_HOST_PROSE stays UNKNOWN / needs_evidence).
const STRUCTURAL_ZERO_HARM_PROSE_CODES = new Set(['DUPLICATE_BLOCK', 'STALE_REPO_PATH', 'RESTATED_SCRIPTS']);
const CACHE_EFFECT_CI_IDS = new Set(['CI-10', 'CI-14']);

const SAFE_LINT_SETUP_ACTION_RE = /^(?:actions\/checkout|oven-sh\/setup-bun|actions\/setup-node|actions\/setup-python|actions\/cache|pnpm\/action-setup|astral-sh\/setup-uv)(?:@|$)/i;
const TEST_JOB_RE = /\b(?:test|spec|jest|vitest|pytest|playwright|cypress|e2e|unit|shard)\b/i;
const STANDARD_SHELL_RE = /^(?:bash|sh)$/i;
const POSIX_RUNNER_RE = /^(?:ubuntu-|macos-|linux)/i;
const SHELL_UNSAFE_RE = /(?:[;&|<>()`#\\^$\r]|[\x00-\x08\x0b-\x1f\x7f])/;
const FALSY_IF_STRING_RE = /^(?:false|0|\$\{\{\s*(?:false|0)\s*\}\})$/i;
const PURE_LINT_LINE_RE = /^(?:(?:\.\/)?node_modules\/\.bin\/)?(?:eslint|biome|prettier|ruff|flake8|shellcheck|actionlint|yamllint|markdownlint|tsc\s+--noEmit)(?:\s|$)/i;
const FILE_ADDRESSED_TRIGGER_EVENTS = new Set(['workflow_call', 'workflow_dispatch']);
const EXACT_TRIGGER_EVENTS = new Set(['schedule', 'workflow_run']);
const TIER1_TRIGGER_EVENTS = new Set(['release', 'deployment', 'deployment_status', 'registry_package']);
const HANDLED_TRIGGER_KEYS = new Set(['paths', 'branches', 'paths-ignore', 'branches-ignore', 'tags', 'tags-ignore', 'types', 'workflows', 'inputs', 'secrets']);

const TIER1_PATTERNS: ReadonlyArray<{ re: RegExp; failureClass: FailureClass; label: string }> = [
  { re: /(?<![A-Za-z0-9])(?:gitleaks|trufflehog|gstack-redact|secret[-_ ]?scan|credential[-_ ]?scan|pii|privacy|redact|detect-secrets|talisman)(?![A-Za-z0-9])/i, failureClass: 'secret_pii_leak', label: 'secret or privacy scanning' },
  { re: /(?<![A-Za-z0-9])(?:codeql|dependency-review|scorecard|trivy|snyk|cosign|slsa|sbom|osv-scanner|npm\s+audit|bun\s+audit|pip-audit|cargo-audit|security-events)(?![A-Za-z0-9])/i, failureClass: 'supply_chain', label: 'security or supply-chain verification' },
  { re: /(?<![A-Za-z0-9])(?:backup|restore|pg_dump|mysqldump|snapshot|disaster[-_ ]?recovery|dr[-_ ]?drill|db[-_ ]?migrat|migration[-_ ]?check|data[-_ ]?retention|erasure)(?![A-Za-z0-9])/i, failureClass: 'data_durability', label: 'data durability, backup, or migration guard' },
  { re: /(?<![A-Za-z0-9])(?:branch[-_ ]?protect|ruleset|human[-_ ]?approv|manual[-_ ]?approv|require[-_ ]?approv|careful|freeze|guard|force[-_ ]?push|destructive|write-all)(?![A-Za-z0-9])/i, failureClass: 'gate_integrity', label: 'destructive-op or human-approval protection' },
  { re: /(?<![A-Za-z0-9])(?:deploy|release|publish|rollback|canary|production|prod[-_ ]?smoke)(?![A-Za-z0-9])|(?:["']?(?:id-token|deployments|contents|packages|attestations)["']?\s*:\s*["']?write["']?)/i, failureClass: 'prod_reliability', label: 'production deploy, release, OIDC, write-permission, or rollback control' },
];

export interface HarmClassification {
  tier: HarmTier;
  failureClass: FailureClass;
  reasons: string[];
}

export function shellQuote(arg: string): string {
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

function safeStr(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return String(val);
  return stableJson(val);
}

function formatPermissions(perms: unknown): string[] {
  if (perms === undefined || perms === null) return [];
  if (typeof perms === 'string') return ['permissions: ' + perms];
  if (typeof perms === 'object' && !Array.isArray(perms)) {
    return Object.entries(perms as Record<string, unknown>)
      .sort(([a], [b]) => compareAscii(a, b))
      .map(([k, v]) => k + ': ' + safeStr(v));
  }
  return ['permissions: ' + stableJson(perms)];
}

function isFalsyLiteralIf(val: unknown): boolean {
  return val === false || val === 0 || (typeof val === 'string' && FALSY_IF_STRING_RE.test(val.trim()));
}

function extractDefaultsShell(defaults: unknown): unknown {
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) return undefined;
  const run = (defaults as Record<string, unknown>).run;
  if (!run || typeof run !== 'object' || Array.isArray(run)) return undefined;
  return (run as Record<string, unknown>).shell;
}

function isAllowedEffectiveShell(shell: unknown, runsOn: WorkflowJob['runsOn']): boolean {
  if (shell != null) return typeof shell === 'string' && STANDARD_SHELL_RE.test(shell.trim());
  return runsOn.kind === 'literal' && !runsOn.unresolved && runsOn.labels.length > 0 && runsOn.labels.every((l) => POSIX_RUNNER_RE.test(l.trim()));
}

function hasNonEmptyEnv(val: unknown): boolean {
  if (val == null) return false;
  return typeof val === 'object' && !Array.isArray(val) ? Object.keys(val as Record<string, unknown>).length > 0 : true;
}

function hasUnsafePureLintPerms(perms: unknown): boolean {
  if (perms == null) return false;
  if (typeof perms === 'string') return perms.trim().toLowerCase() !== 'read-all';
  if (typeof perms !== 'object' || Array.isArray(perms)) return true;
  return Object.values(perms as Record<string, unknown>).some((v) => typeof v !== 'string' || !/^(?:read|none)$/i.test(v.trim()));
}

function jobInspectionBlob(wf: ParsedWorkflow, job: WorkflowJob, topPerms: string[]): string {
  const parts: string[] = [wf.file, wf.name ?? '', job.id, job.name ?? '', ...topPerms];
  if (wf.env != null) parts.push('env:' + safeStr(wf.env));
  if (job.uses) parts.push('uses:' + job.uses);
  if (job.raw?.with != null) parts.push('with:' + safeStr(job.raw.with));
  if (job.raw?.secrets != null) parts.push('secrets:' + safeStr(job.raw.secrets));
  const jobEnv = job.raw?.env ?? job.env;
  if (jobEnv != null) parts.push('env:' + safeStr(jobEnv));
  const rawEnv = job.raw?.environment ?? job.environment;
  if (rawEnv != null) parts.push('environment:' + safeStr(rawEnv));
  if (job.raw?.container != null) parts.push('container:' + safeStr(job.raw.container));
  if (job.raw?.services != null) parts.push('services:' + safeStr(job.raw.services));
  parts.push(...formatPermissions(job.raw?.permissions));
  for (const step of job.steps) {
    if (step.name) parts.push(step.name);
    if (step.uses) parts.push('uses:' + step.uses);
    const rawStep = rawStepOf(job, step.index);
    const stepEnv = rawStep['env'] ?? step.env;
    if (stepEnv != null) parts.push('env:' + safeStr(stepEnv));
    const stepWith = rawStep['with'] ?? step.with;
    if (stepWith != null) parts.push('with:' + safeStr(stepWith).replace(/"restore-keys":/g, '"cache-fallback-keys":'));
    if (step.run) parts.push(step.run);
  }
  return parts.join('\n');
}

function rawStepOf(job: WorkflowJob, index: number): Record<string, unknown> {
  const rawSteps = Array.isArray(job.raw?.steps) ? job.raw.steps : [];
  const item = rawSteps[index];
  return item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
}

export function isPureLintWorkflow(wf: ParsedWorkflow): boolean {
  const jobs = Object.values(wf.jobs);
  if (jobs.length === 0 || hasNonEmptyEnv(wf.env) || hasUnsafePureLintPerms(wf.permissions)) return false;
  if (wf.triggerNames.some((ev) => ev.trim().toLowerCase() === 'pull_request_target')) return false;
  const wfShell = extractDefaultsShell(wf.defaults);
  let sawLintCmd = false;
  for (const job of jobs) {
    if (job.uses || job.continueOnError || job.steps.length === 0 || isFalsyLiteralIf(job.raw?.if)) return false;
    if (hasNonEmptyEnv(job.raw?.env ?? job.env) || job.raw?.container != null || job.raw?.services != null || hasUnsafePureLintPerms(job.raw?.permissions)) return false;
    const jobShell = extractDefaultsShell(job.raw?.defaults);
    for (const step of job.steps) {
      const rawStep = rawStepOf(job, step.index);
      if (hasNonEmptyEnv(rawStep['env'] ?? step.env)) return false;
      if (rawStep['with'] != null && (typeof rawStep['with'] !== 'object' || Array.isArray(rawStep['with']))) return false;
      if ((rawStep['continue-on-error'] !== undefined && rawStep['continue-on-error'] !== false) || isFalsyLiteralIf(rawStep['if'])) return false;
      if (step.uses) {
        if (!SAFE_LINT_SETUP_ACTION_RE.test(step.uses.trim()) || step.run) return false;
        continue;
      }
      if (!step.run) return false;
      const effShell = rawStep['shell'] !== undefined ? rawStep['shell'] : (jobShell !== undefined ? jobShell : wfShell);
      if (!isAllowedEffectiveShell(effShell, job.runsOn)) return false;
      const normalized = step.run.replace(/\r\n/g, '\n');
      if (normalized.includes('\r')) return false;
      let stepLintLines = 0;
      for (const rawLine of normalized.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        let inSingle = false, inDouble = false;
        for (const ch of line) {
          if (ch === "'" && !inDouble) inSingle = !inSingle;
          else if (ch === '"' && !inSingle) inDouble = !inDouble;
        }
        if (inSingle || inDouble || SHELL_UNSAFE_RE.test(line) || !PURE_LINT_LINE_RE.test(line)) return false;
        stepLintLines++; sawLintCmd = true;
      }
      if (stepLintLines === 0) return false;
    }
  }
  return sawLintCmd;
}

/** Fail-closed harm classification: Tier-1 signals -> tier1_irreversible; proven pure-lint -> tier2_reversible; all else -> unknown. */
export function classifyWorkflowHarm(wf: ParsedWorkflow): HarmClassification {
  const reasons: string[] = [];
  let firstClass: FailureClass = 'unproven_or_unknown';
  const addTier1 = (cls: FailureClass, msg: string) => { reasons.push(msg); if (firstClass === 'unproven_or_unknown') firstClass = cls; };
  const topPerms = formatPermissions(wf.permissions);
  const jobList = Object.values(wf.jobs);
  for (const evName of wf.triggerNames) {
    if (TIER1_TRIGGER_EVENTS.has(evName)) addTier1('prod_reliability', 'workflow triggers on "' + evName + '"');
  }
  if (jobList.length === 0 && (topPerms.length > 0 || wf.env != null)) {
    const topBlob = [...topPerms, ...(wf.env != null ? ['env:' + safeStr(wf.env)] : [])].join('\n');
    for (const pat of TIER1_PATTERNS) if (pat.re.test(topBlob)) addTier1(pat.failureClass, 'workflow permissions/env contain ' + pat.label);
  }
  for (const job of jobList) {
    const rawEnv = job.raw?.environment ?? job.environment;
    if (rawEnv != null) addTier1('prod_reliability', 'job "' + job.id + '" targets deployment environment "' + safeStr(rawEnv) + '"');
    const blob = jobInspectionBlob(wf, job, topPerms);
    for (const pat of TIER1_PATTERNS) if (pat.re.test(blob)) addTier1(pat.failureClass, 'job "' + job.id + '" contains ' + pat.label);
  }
  if (reasons.length > 0) return { tier: 'tier1_irreversible', failureClass: firstClass, reasons };
  if (isPureLintWorkflow(wf)) return { tier: 'tier2_reversible', failureClass: 'flow_efficiency', reasons: ['positively verified pure lint/typecheck/formatting workflow (no opaque scripts or Tier-1 guards)'] };
  const hasReusable = jobList.some((j) => Boolean(j.uses));
  return { tier: 'unknown', failureClass: 'unproven_or_unknown', reasons: [hasReusable ? 'calls reusable workflow(s) whose internal protections are opaque; defaults to unknown' : 'executable workflow without verified harm classification; defaults to unknown (unknown != harmless)'] };
}

function stableJson(val: unknown): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'bigint') return JSON.stringify(val.toString());
  if (val instanceof Date) return JSON.stringify(val.toISOString());
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableJson).join(',') + ']';
  const rec = val as Record<string, unknown>;
  return '{' + Object.keys(rec).sort(compareAscii).map((k) => JSON.stringify(k) + ':' + stableJson(rec[k])).join(',') + '}';
}

function normalizeRawIf(val: unknown): unknown {
  if (val === undefined || val === null) return null;
  return typeof val === 'string' ? val.trim() : val;
}

function extractStepSignature(job: WorkflowJob, step: WorkflowStep): string {
  const rawStep = rawStepOf(job, step.index);
  const normRun = step.run !== undefined
    ? step.run.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd()
    : null;
  return stableJson({
    id: step.id ?? null, uses: step.uses ? step.uses.trim().toLowerCase() : null, with: rawStep['with'] ?? step.with ?? null,
    run: normRun, if: normalizeRawIf(rawStep['if']), env: rawStep['env'] ?? step.env ?? null,
    timeoutMinutes: rawStep['timeout-minutes'] ?? null, continueOnError: rawStep['continue-on-error'] ?? null,
    workingDirectory: rawStep['working-directory'] ?? null, shell: rawStep['shell'] ?? null,
  });
}

function computeJobSignature(wf: ParsedWorkflow, job: WorkflowJob, visiting: Set<string>, memo: Map<string, string>): { sig: string; sawCycle: boolean } {
  const cached = memo.get(job.id);
  if (cached !== undefined && !visiting.has(job.id)) return { sig: cached, sawCycle: false };
  const nextVisiting = new Set(visiting);
  nextVisiting.add(job.id);
  let sawCycle = false;
  const resolvedNeeds = [...job.needs].sort(compareAscii).map((depId) => {
    const dep = Object.prototype.hasOwnProperty.call(wf.jobs, depId) ? wf.jobs[depId] : undefined;
    if (!dep) return { id: depId, missing: true };
    if (nextVisiting.has(depId)) {
      sawCycle = true;
      return { id: depId, cycle: true };
    }
    const child = computeJobSignature(wf, dep, nextVisiting, memo);
    if (child.sawCycle) sawCycle = true;
    return { id: depId, sig: child.sig };
  });
  const payload = stableJson({
    uses: job.uses ? job.uses.trim().toLowerCase() : null, needs: resolvedNeeds,
    runsOn: job.runsOnRaw ?? null, strategy: job.strategyRaw ?? null,
    if: normalizeRawIf(job.raw?.if), continueOnError: job.continueOnError ?? null,
    concurrency: job.raw?.concurrency ?? null, timeoutMinutes: job.raw?.['timeout-minutes'] ?? null,
    environment: job.raw?.environment ?? job.environment ?? null, env: job.raw?.env ?? job.env ?? null,
    defaults: job.raw?.defaults ?? null, container: job.raw?.container ?? null,
    services: job.raw?.services ?? null, permissions: job.raw?.permissions ?? null,
    outputs: job.raw?.outputs ?? null, with: job.raw?.with ?? null, secrets: job.raw?.secrets ?? null,
    wfConcurrency: wf.concurrencyRaw ?? wf.concurrency ?? null, wfEnv: wf.env ?? null,
    wfDefaults: wf.defaults ?? null, wfPerms: wf.permissions ?? null,
    steps: job.steps.map((s) => extractStepSignature(job, s)),
  });
  const sig = crypto.createHash('sha256').update(payload).digest('hex');
  if (!sawCycle) memo.set(job.id, sig);
  return { sig, sawCycle };
}

function extractJobSignature(wf: ParsedWorkflow, job: WorkflowJob, visiting: Set<string> = new Set(), memo: Map<string, string> = new Map()): string {
  return computeJobSignature(wf, job, visiting, memo).sig;
}

function normStringList(val: unknown): string[] | null {
  if (val === undefined || val === null) return null;
  if (Array.isArray(val)) {
    const items = val.map(safeStr);
    return items.some((s) => s.startsWith('!')) ? items : items.sort(compareAscii);
  }
  if (typeof val === 'string') return [val];
  return ['__complex__:' + stableJson(val)];
}

function listCovers(other: string[] | null, target: string[] | null): boolean {
  if (other?.some((s) => s.startsWith('!')) || target?.some((s) => s.startsWith('!'))) {
    return stableJson(other) === stableJson(target);
  }
  if (other === null) return true;
  if (target === null) return false;
  const set = new Set(other);
  return target.every((item) => set.has(item));
}

function triggerConfigCovers(ev: string, otherRaw: unknown, targetRaw: unknown): boolean {
  if (FILE_ADDRESSED_TRIGGER_EVENTS.has(ev)) return false;
  const otherIsObj = otherRaw !== null && typeof otherRaw === 'object' && !Array.isArray(otherRaw);
  const targetIsObj = targetRaw !== null && typeof targetRaw === 'object' && !Array.isArray(targetRaw);
  if (
    EXACT_TRIGGER_EVENTS.has(ev)
    || (otherRaw !== undefined && otherRaw !== null && !otherIsObj)
    || (targetRaw !== undefined && targetRaw !== null && !targetIsObj)
  ) {
    return stableJson(otherRaw ?? null) === stableJson(targetRaw ?? null);
  }
  const o = otherIsObj ? (otherRaw as Record<string, unknown>) : {};
  const t = targetIsObj ? (targetRaw as Record<string, unknown>) : {};
  const oTagOnly = (o.tags !== undefined || o['tags-ignore'] !== undefined) && o.branches === undefined && o['branches-ignore'] === undefined;
  if (oTagOnly && t.branches !== undefined) return false;
  if (!listCovers(normStringList(o.paths), normStringList(t.paths))) return false;
  if (!listCovers(normStringList(o.branches), normStringList(t.branches))) return false;
  for (const key of ['paths-ignore', 'branches-ignore', 'tags', 'tags-ignore', 'types', 'workflows', 'inputs', 'secrets']) {
    if (stableJson(normStringList(o[key])) !== stableJson(normStringList(t[key]))) return false;
  }
  for (const key of new Set([...Object.keys(o), ...Object.keys(t)])) {
    if (HANDLED_TRIGGER_KEYS.has(key)) continue;
    if (stableJson(o[key] ?? null) !== stableJson(t[key] ?? null)) return false;
  }
  return true;
}

function hasNeedsCycle(wf: ParsedWorkflow): boolean {
  const state = new Map<string, number>();
  const visit = (id: string): boolean => {
    const st = state.get(id) ?? 0;
    if (st === 1) return true;
    if (st === 2) return false;
    state.set(id, 1);
    const job = Object.prototype.hasOwnProperty.call(wf.jobs, id) ? wf.jobs[id] : undefined;
    if (job) {
      for (const dep of job.needs) {
        if (visit(dep)) return true;
      }
    }
    state.set(id, 2);
    return false;
  };
  for (const id of Object.keys(wf.jobs)) {
    if (visit(id)) return true;
  }
  return false;
}

function workflowCoversTarget(other: ParsedWorkflow, target: ParsedWorkflow): boolean {
  if (other.file === target.file || target.triggerNames.length === 0 || hasNeedsCycle(other) || hasNeedsCycle(target)) return false;
  for (const ev of target.triggerNames) {
    if (!other.triggerNames.includes(ev) || !triggerConfigCovers(ev, other.triggers?.[ev], target.triggers?.[ev])) return false;
  }
  const targetJobs = Object.values(target.jobs);
  if (targetJobs.length === 0) return false;
  const otherMemo = new Map<string, string>();
  const targetMemo = new Map<string, string>();
  const otherSigs = new Set(Object.values(other.jobs).map((j) => extractJobSignature(other, j, new Set(), otherMemo)));
  return targetJobs.every((tj) => otherSigs.has(extractJobSignature(target, tj, new Set(), targetMemo)));
}

function collectReferencedWorkflowKeys(allWorkflows: ParsedWorkflow[]): Set<string> {
  const refs = new Set<string>();
  for (const wf of allWorkflows) {
    for (const job of Object.values(wf.jobs)) {
      if (job.uses && /^\.\/\.github\/workflows\//.test(job.uses.trim())) {
        refs.add(job.uses.trim().replace(/^\.\//, '').replace(/@.*$/, ''));
      }
    }
    const wfRun = wf.triggers?.workflow_run;
    if (wfRun && typeof wfRun === 'object' && !Array.isArray(wfRun)) {
      for (const n of normStringList((wfRun as Record<string, unknown>).workflows) ?? []) refs.add('name:' + n.trim().toLowerCase());
    }
  }
  return refs;
}

function isWorkflowReferenced(wf: ParsedWorkflow, refs: Set<string>): boolean {
  return refs.has(wf.file) || refs.has('name:' + wf.file.toLowerCase()) || Boolean(wf.name && refs.has('name:' + wf.name.trim().toLowerCase()));
}

/** Deterministic backstop rule: another active workflow covering EVERY trigger, filter, job, action, and step of target. */
export function detectWorkflowBackstops(target: ParsedWorkflow, allWorkflows: ParsedWorkflow[]): string[] {
  if (isWorkflowReferenced(target, collectReferencedWorkflowKeys(allWorkflows))) return [];
  const backstops: string[] = [];
  for (const other of allWorkflows) {
    if (workflowCoversTarget(other, target)) {
      backstops.push(other.file + ' (covers all triggers: ' + target.triggerNames.join(',') + '; identical jobs/steps)');
    }
  }
  return backstops.sort(compareAscii);
}

export function deriveFenceDisposition(c: Candidate): FenceDisposition {
  if (c.bucket === 'protected' || c.harm.tier === 'tier1_irreversible' || c.action.disposition === 'keep_protected') return 'KEEP';
  if (c.bucket === 'safe_to_simplify') return c.action.disposition === 'remove' ? 'REMOVE' : 'NARROW';
  return 'UNKNOWN';
}

function buildFenceAxes(c: Candidate, observedFreq: string): FenceAxes {
  const savingsTag = c.cost.savings_kind && c.cost.savings_kind !== 'none' ? ' / ' + c.cost.savings_kind : '';
  const revClass = c.harm.tier === 'tier1_irreversible' ? 'irreversible / high blast radius' : c.harm.tier === 'tier2_reversible' ? 'reversible' : 'unknown';
  return {
    worst_credible_harm: c.harm.tier + ' (' + c.harm.failure_class + ') — ' + c.harm.summary,
    observed_frequency: observedFreq,
    downstream_detection: c.harm.backstops.length > 0 ? c.harm.backstops.join('; ') : 'none_verified (no independent downstream check proven)',
    reversibility: revClass + ' — ' + c.reversal.pre_commit_rollback,
    recurring_cost_of_prevention: '[' + c.cost.provenance + savingsTag + '] ' + c.cost.summary,
  };
}

function lookupHistoryContext(ev: CollectedEvidence | null, targetPath: string): string {
  if (!ev || ev.git.provenance !== 'measured') return 'unknown (no full git/incident history available)';
  const cleanPath = targetPath.split(':')[0]!;
  const commits = ev.git.recentCommitsByPath[cleanPath];
  if (!commits || commits.length === 0) return 'unknown (no recent git commits in window for ' + cleanPath + ')';
  return commits.slice(0, 3).join(' | ');
}

/** Strict allowlist safety lock + Chesterton's Fence disposition & 5-axis binding. */
export function enforceSafetyLocks(candidate: Candidate, ev: CollectedEvidence | null = null, observedFreq?: string): Candidate {
  let locked: Candidate;
  if (candidate.harm.tier === 'tier1_irreversible') {
    const backstopNote = candidate.harm.backstops.length > 0
      ? ' Overlapping backstop(s) noted for manual human verification only: ' + candidate.harm.backstops.join('; ') + '.'
      : '';
    locked = {
      ...candidate, bucket: 'protected', cost: { ...candidate.cost, savings_kind: 'none' },
      action: { ...candidate.action, disposition: 'keep_protected', recipe: 'KEEP protected (unique irreversible harm guard).' + backstopNote, lock_reason: 'Unique or irreversible Tier-1 protection locked by code.' + backstopNote },
    };
  } else {
    const allowedCut =
      candidate.harm.tier === 'tier2_reversible'
      && ACTIONABLE_DISPOSITIONS.has(candidate.action.disposition)
      && (candidate.evidence_kind === 'structural_zero_harm' || (candidate.evidence_kind === 'measured' && candidate.harm.backstops.length > 0));
    const keepDelegate = candidate.action.disposition === 'delegate_test_audit';
    locked = allowedCut
      ? { ...candidate, bucket: 'safe_to_simplify' }
      : {
          ...candidate, bucket: 'needs_evidence', cost: { ...candidate.cost, savings_kind: 'none' },
          action: {
            ...candidate.action, disposition: keepDelegate ? 'delegate_test_audit' : 'keep_unknown',
            lock_reason: keepDelegate
              ? 'Slow test job requires per-test measurement; run /test-audit before narrowing or pruning tests.'
              : candidate.harm.tier === 'unknown'
                ? 'Harm tier is unknown (unknown != harmless); hold in place until catch history or backstop is proven.'
                : 'Insufficient measured history or unverified independent backstop; hold in place until evidenced.',
          },
        };
  }
  const freq = observedFreq ?? (locked.cost.churn_commits !== null && locked.cost.churn_commits > 0 ? locked.cost.churn_commits + ' git edits in window; catch rate unknown' : 'unknown (no measured incident/catch rate in window)');
  return { ...locked, fence_disposition: deriveFenceDisposition(locked), original_failure_context: locked.original_failure_context ?? lookupHistoryContext(ev, locked.action.target), fence_axes: buildFenceAxes(locked, freq) };
}

function buildReversal(
  targetPath: string, auditedSha: string | null, focusedCheck: string,
  checkProvenance: 'verified_command' | 'suggested_check', isWorkflow: boolean,
): CandidateReversal {
  const preCommit = auditedSha ? 'git restore --source=' + auditedSha.slice(0, 12) + ' -- ' + shellQuote(targetPath) : 'Restore the backed-up copy of ' + shellQuote(targetPath) + ' before committing';
  return {
    focused_check: focusedCheck, check_provenance: checkProvenance,
    pre_commit_rollback: preCommit, post_commit_rollback: 'Commit the change alone, then run git revert COMMIT_SHA',
    ...(isWorkflow ? { branch_protection_note: 'Check repository branch-protection/ruleset required status checks and .gstack/ship-policy.json before removing or renaming any workflow job; git revert alone does not update GitHub branch protection.' } : {}),
  };
}

function buildStaticCiCandidates(ev: CollectedEvidence): Candidate[] {
  const out: Candidate[] = [];
  for (const f of ev.staticFindings) {
    if (f.status !== 'open' || !STRUCTURAL_ZERO_HARM_CI_IDS.has(f.id)) continue;
    const wf = ev.worktree.workflows.find((w) => w.file === f.file);
    const wfHarm = wf ? classifyWorkflowHarm(wf) : null;
    // Fail closed: ONLY positively proven tier2_reversible workflows (non-info CI-10, non-workflow_call CI-06) qualify for safe NARROW cuts.
    const isTier1 = wfHarm?.tier === 'tier1_irreversible';
    const isCallableWf = Boolean(wf?.triggerNames.includes('workflow_call'));
    const isProvenTier2 = wfHarm?.tier === 'tier2_reversible' && !(f.id === 'CI-10' && f.severity === 'info') && !(f.id === 'CI-06' && isCallableWf);
    const live = ev.liveCi.workflowStats[f.file];
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[f.file] ?? 0) : null;
    const estUsd = f.estimated_delta_usd ?? f.savings_usd ?? null;
    const estMin = f.estimated_delta_runner_min ?? f.savings_minutes ?? null;
    const billing = live ? (live.isPaidOnRepo ? 'paid_runner' : live.isStandardFreeOnPublic ? 'public_free' : 'unknown') : 'unknown (run --live for runner billing)';
    const disp: Disposition = f.id === 'CI-04' ? 'move_off_critical_path' : 'narrow';
    const savingsKind: SavingsKind = !isProvenTier2 ? 'none' : CACHE_EFFECT_CI_IDS.has(f.id) ? 'cache_effect' : 'mixed';
    const costBits: string[] = [];
    if (estUsd !== null) costBits.push('$' + estUsd.toFixed(2) + ' (' + billing + ')');
    if (estMin !== null && estMin > 0) costBits.push(estMin.toFixed(1) + ' runner min');
    if (costBits.length === 0) costBits.push(live ? 'structural CI overhead (' + f.id + '; workflow context: $' + live.estimatedUsd.toFixed(2) + ' ' + billing + ', ' + live.totalMinutes.toFixed(1) + ' total min)' : 'structural CI overhead (' + f.id + '; exact minutes/USD unknown offline)');
    if (churn !== null && churn > 0) costBits.push(churn + ' git edits in window');
    const freq = live ? (live.totalRuns + ' runs, ' + live.suspectedCatches + ' suspected catches, ' + live.sameShaFlakes + ' same-SHA flakes') : undefined;

    out.push(enforceSafetyLocks({
      id: 'ci-static:' + f.fingerprint, title: f.title + ' (' + f.id + ')', surface: 'ci_workflow',
      bucket: isTier1 ? 'protected' : isProvenTier2 ? 'safe_to_simplify' : 'needs_evidence',
      evidence_kind: isProvenTier2 ? 'structural_zero_harm' : 'unknown',
      cost: {
        provenance: (estUsd !== null || estMin !== null) ? 'measured' : isProvenTier2 ? 'structural_zero_harm' : 'estimated', savings_kind: savingsKind,
        estimated_usd: estUsd, billing_basis: billing, machine_minutes: estMin, human_delay_minutes: null, always_on_tokens: null, churn_commits: churn,
        summary: costBits.join('; '),
      },
      harm: isTier1 && wfHarm
        ? { tier: 'tier1_irreversible', failure_class: wfHarm.failureClass, catch_signal: 'unknown', backstops: [], summary: wfHarm.reasons.join('; ') + ' — static ' + f.id + ' suggestion stays KEEP on Tier-1 workflow.' }
        : isProvenTier2
          ? { tier: 'tier2_reversible', failure_class: 'flow_efficiency', catch_signal: 'structural_zero_harm', backstops: ['zero safety coverage removed (' + f.id + ' optimizes execution on proven pure-lint workflow without dropping assertions)'], summary: 'Removes redundant runner overhead only; preserves every check assertion in ' + (wf?.file ?? f.file) + '.' }
          : { tier: 'unknown', failure_class: 'unproven_or_unknown', catch_signal: 'unknown', backstops: [], summary: 'Workflow harm is unproven (unknown != harmless); static ' + f.id + ' suggestion stays UNKNOWN until script/check dependencies are verified.' },
      action: { disposition: isTier1 ? 'keep_protected' : isProvenTier2 ? disp : 'keep_unknown', target: f.file + (f.line ? ':' + f.line : ''), recipe: f.recommendation },
      reversal: buildReversal(f.file, ev.git.auditedSha, 'gstack-ci-audit static --root . && actionlint ' + shellQuote(f.file), 'suggested_check', true),
    }, ev, freq));
  }
  return out;
}

function buildRemoteLiveOnlyCandidates(ev: CollectedEvidence, seenFiles: Set<string>): Candidate[] {
  const out: Candidate[] = [];
  for (const wfPath of Object.keys(ev.liveCi.workflowStats).sort(compareAscii)) {
    if (seenFiles.has(wfPath)) continue;
    const live = ev.liveCi.workflowStats[wfPath]!;
    if (live.totalMinutes < 1 && live.estimatedUsd <= 0 && live.failedRuns === 0) continue;
    const billing = live.isPaidOnRepo ? 'paid_runner' : live.isStandardFreeOnPublic ? 'public_free' : 'unknown';
    const freq = live.totalRuns + ' runs, ' + live.suspectedCatches + ' suspected catches, ' + live.sameShaFlakes + ' same-SHA flakes';
    out.push(enforceSafetyLocks({
      id: 'workflow-live-only:' + wfPath, title: wfPath + ' (live telemetry only; workflow YAML not fetched)', surface: 'ci_workflow',
      bucket: 'needs_evidence', evidence_kind: 'measured',
      cost: {
        provenance: 'measured', savings_kind: 'none', estimated_usd: Math.round(live.estimatedUsd * 100) / 100, billing_basis: billing,
        machine_minutes: Math.round(live.totalMinutes * 10) / 10, human_delay_minutes: null, always_on_tokens: null, churn_commits: null,
        summary: '$' + live.estimatedUsd.toFixed(2) + ' (' + billing + '); ' + live.totalMinutes.toFixed(1) + ' total min (' + live.avoidableWasteMinutes.toFixed(1) + ' min avoidable)',
      },
      harm: {
        tier: 'unknown', failure_class: 'unproven_or_unknown',
        catch_signal: live.suspectedCatches > 0 ? 'suspected_catch_unverified' : live.sameShaFlakes > 0 ? 'flake_same_sha' : 'unknown',
        backstops: [], summary: 'Workflow YAML was not available for harm classification; hold in place until inspected.',
      },
      action: { disposition: 'keep_unknown', target: wfPath, recipe: 'Inspect ' + wfPath + ' on the target repository default branch before simplifying.' },
      reversal: buildReversal(wfPath, ev.git.auditedSha, 'Inspect workflow YAML and branch protection rules before editing', 'suggested_check', true),
    }, ev, freq));
  }
  return out;
}

function selectActiveBackstopWorkflows(ev: CollectedEvidence, sortedWorkflows: ParsedWorkflow[]): ParsedWorkflow[] {
  if (ev.worktree.workflowsFailed.length > 0) return [];
  if (ev.liveCi.mode === 'offline') return sortedWorkflows;
  const liveWfList = ev.liveCi.runtime?.workflows as (Array<{ path?: string; state?: string }> & { truncated?: boolean }) | undefined;
  if (!liveWfList || ev.liveCi.truncated || ev.liveCi.runtime?.truncated || liveWfList.truncated) return [];
  const activePaths = new Set<string>();
  for (const rw of liveWfList) {
    if (rw.path && rw.state === 'active') activePaths.add(rw.path.replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  return sortedWorkflows.filter((w) => activePaths.has(w.file));
}

function buildWorkflowAuditCandidates(ev: CollectedEvidence): Candidate[] {
  const out: Candidate[] = [];
  const sortedWorkflows = [...ev.worktree.workflows].sort((a, b) => compareAscii(a.file, b.file));
  const activeWorkflows = selectActiveBackstopWorkflows(ev, sortedWorkflows);
  const harmByFile = new Map(sortedWorkflows.map((w) => [w.file, classifyWorkflowHarm(w)]));
  const referencedKeys = collectReferencedWorkflowKeys(sortedWorkflows);
  const coverMap = new Map<string, Set<string>>();
  for (const wf of sortedWorkflows) {
    coverMap.set(wf.file, isWorkflowReferenced(wf, referencedKeys) ? new Set() : new Set(activeWorkflows.filter((o) => workflowCoversTarget(o, wf)).map((o) => o.file)));
  }
  const retainedActive = new Set<string>();
  for (const wf of activeWorkflows) {
    const h = harmByFile.get(wf.file)!;
    const dominated = h.tier === 'tier2_reversible' && [...(coverMap.get(wf.file) ?? [])].some((o) => {
      const mutual = coverMap.get(o)?.has(wf.file) ?? false;
      return !mutual || compareAscii(o, wf.file) < 0;
    });
    if (!dominated) retainedActive.add(wf.file);
  }
  const retainedWorkflows = activeWorkflows.filter((w) => retainedActive.has(w.file));
  const seenFiles = new Set<string>();

  for (const wf of sortedWorkflows) {
    seenFiles.add(wf.file);
    const harmCls = harmByFile.get(wf.file)!;
    const backstops = isWorkflowReferenced(wf, referencedKeys) ? [] : detectWorkflowBackstops(wf, retainedWorkflows);
    const backstopFiles = [...(coverMap.get(wf.file) ?? [])].sort(compareAscii);
    const live: LiveWorkflowCatchStats | undefined = ev.liveCi.workflowStats[wf.file];
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[wf.file] ?? 0) : null;
    const isTestHeavy = Object.values(wf.jobs).some((j) => TEST_JOB_RE.test(j.id + ' ' + (j.name ?? '')));

    let catchSignal: CatchSignal = 'unknown';
    let evidenceKind: Candidate['evidence_kind'] = 'unknown';
    if (live && live.totalRuns > 0) {
      evidenceKind = 'measured';
      if (live.suspectedCatches > 0) catchSignal = 'suspected_catch_unverified';
      else if (live.sameShaFlakes > 0) catchSignal = 'flake_same_sha';
    }
    const isNotable = harmCls.tier === 'tier1_irreversible' || backstops.length > 0
      || (live !== undefined && (live.avoidableWasteMinutes >= 5 || live.totalMinutes >= 15 || live.estimatedUsd >= 0.5))
      || (churn !== null && churn >= 4)
      || harmCls.tier === 'unknown';
    if (!isNotable) continue;

    const retainedBackstop = !retainedActive.has(wf.file)
      ? backstopFiles.find((otherFile) => retainedActive.has(otherFile))
      : undefined;

    const tier: HarmTier = harmCls.tier;
    const failureClass: FailureClass = harmCls.failureClass;
    let disposition: Disposition = 'keep_unknown';
    let savingsKind: SavingsKind = 'none';
    let recipe = 'Hold in place (UNKNOWN): collect live CI catch history with `gstack-complexity-killer --live` before simplifying.';

    if (harmCls.tier === 'tier2_reversible' && retainedBackstop) {
      evidenceKind = 'structural_zero_harm'; catchSignal = 'structural_zero_harm';
      disposition = 'remove'; savingsKind = 'deletion_only';
      recipe = 'REMOVE duplicate reversible check ' + wf.file + ' (caught later by retained canonical backstop: ' + retainedBackstop + ').';
    } else if (harmCls.tier !== 'tier1_irreversible' && isTestHeavy && live && live.topSlowJobMinutes >= 10) {
      disposition = 'delegate_test_audit';
      recipe = 'Investigate slow test job "' + (live.topSlowJobName ?? 'test') + '" (' + live.topSlowJobMinutes + ' min) with /test-audit (`bin/gstack-test-knockout`) to measure per-test catch value before narrowing or pruning tests.';
    }

    const billing = live ? (live.isPaidOnRepo ? 'paid_runner' : live.isStandardFreeOnPublic ? 'public_free' : 'unknown') : 'unknown (offline)';
    const costParts: string[] = live
      ? ['$' + live.estimatedUsd.toFixed(2) + ' (' + billing + ')', live.totalMinutes.toFixed(1) + ' total min (' + live.avoidableWasteMinutes.toFixed(1) + ' min avoidable retry/cancel)', ...(live.sameShaFlakes > 0 ? [live.sameShaFlakes + ' same-SHA flake reruns'] : [])]
      : ['CI runtime minutes/USD unknown (offline)'];
    if (churn !== null && churn > 0) costParts.push(churn + ' git edits in window');
    const freq = live ? (live.totalRuns + ' runs, ' + live.suspectedCatches + ' suspected catches, ' + live.sameShaFlakes + ' same-SHA flakes') : undefined;

    out.push(enforceSafetyLocks({
      id: 'workflow:' + wf.file, title: wf.name ? wf.name + ' (' + wf.file + ')' : wf.file, surface: 'ci_workflow',
      bucket: 'needs_evidence', evidence_kind: evidenceKind,
      cost: {
        provenance: live ? 'measured' : churn !== null ? 'estimated' : 'unknown', savings_kind: savingsKind,
        estimated_usd: live ? Math.round(live.estimatedUsd * 100) / 100 : null, billing_basis: billing,
        machine_minutes: live ? Math.round(live.totalMinutes * 10) / 10 : null, human_delay_minutes: null, always_on_tokens: null, churn_commits: churn,
        summary: costParts.join('; '),
      },
      harm: {
        tier, failure_class: failureClass, catch_signal: catchSignal, backstops,
        summary: harmCls.reasons.join('; ') + (live ? ' (observed: ' + live.suspectedCatches + ' suspected catches, ' + live.sameShaFlakes + ' same-SHA flakes).' : '.'),
      },
      action: { disposition, target: wf.file, recipe },
      reversal: buildReversal(wf.file, ev.git.auditedSha, isTestHeavy ? 'Run /test-audit or the workflow test command locally before modifying' : 'gstack-ci-audit static --root . && actionlint ' + shellQuote(wf.file), 'suggested_check', true),
    }, ev, freq));
  }
  return [...out, ...buildRemoteLiveOnlyCandidates(ev, seenFiles)];
}

function buildProseCandidates(ev: CollectedEvidence): Candidate[] {
  if (!ev.prose) return [];
  const out: Candidate[] = [];
  const tierByFile = new Map(ev.prose.files.map((pf) => [pf.path, pf.tier]));
  for (let i = 0; i < ev.prose.findings.length; i++) {
    const f = ev.prose.findings[i]!;
    const isCrossFileDup = f.code === 'DUPLICATE_BLOCK' && Boolean(f.relatedFile && f.relatedFile !== f.file);
    const isSafetyProse = f.code === 'DUPLICATE_BLOCK' || f.code === 'DUPLICATE_HOST_PROSE' || f.code === 'PROSE_ONLY_INVARIANT';
    const tier1Match = isSafetyProse ? TIER1_PATTERNS.find((p) => p.re.test(f.message + '\n' + (f.excerpt ?? ''))) : undefined;
    const isTier1 = Boolean(tier1Match);
    const isStructural = !isTier1 && !isCrossFileDup && STRUCTURAL_ZERO_HARM_PROSE_CODES.has(f.code);
    const isNeedsEvidence = !isTier1 && (isCrossFileDup || f.code === 'PROSE_ONLY_INVARIANT' || f.code === 'DUPLICATE_HOST_PROSE');
    if (!isTier1 && !isStructural && !isNeedsEvidence) continue;
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[f.file] ?? 0) : null;
    const tokens = f.wastedTokens ?? null;
    const isAlwaysOn = tierByFile.get(f.file) === 'always-on';
    const targetPath = f.sourceFile ?? f.file;
    const idSuffix = f.stalePath ?? f.relatedFile ?? String(i);
    const harmSummary = isTier1 ? f.message + ' Matches Tier-1 ' + tier1Match!.label + '; KEEP protected.'
      : isCrossFileDup ? f.message + ' Cross-file duplicates across separate host or scoped instruction files may not auto-load each other and may carry Tier-1 safety rules; hold UNKNOWN until verified.'
        : f.code === 'DUPLICATE_HOST_PROSE' ? f.message + ' Heuristic overlap may omit host-unique rules; hold UNKNOWN until verified.' : f.message;
    out.push(enforceSafetyLocks({
      id: 'prose:' + f.code + ':' + f.file + ':' + (f.line ?? 0) + ':' + idSuffix, title: f.code + ' in ' + f.file + (f.line ? ':' + f.line : ''), surface: 'agent_prose',
      bucket: isTier1 ? 'protected' : isStructural ? 'safe_to_simplify' : 'needs_evidence', evidence_kind: isStructural ? 'structural_zero_harm' : 'unknown',
      cost: {
        provenance: isStructural ? 'structural_zero_harm' : 'estimated', savings_kind: isStructural ? 'deletion_only' : 'none',
        estimated_usd: null, billing_basis: 'agent_context_tokens (TOKEN_DIVISOR=' + ev.prose.tokenDivisor + ')',
        machine_minutes: null, human_delay_minutes: null, always_on_tokens: isAlwaysOn ? tokens : null, churn_commits: churn,
        summary: (tokens !== null ? '~' + tokens + (isAlwaysOn ? ' always-on tokens/turn' : ' scoped/reference tokens') : 'prose overhead') + (churn ? '; ' + churn + ' edits in window' : ''),
      },
      harm: {
        tier: isTier1 ? 'tier1_irreversible' : isStructural ? 'tier2_reversible' : 'unknown',
        failure_class: isTier1 ? tier1Match!.failureClass : isStructural ? 'flow_efficiency' : 'unproven_or_unknown',
        catch_signal: isStructural ? 'structural_zero_harm' : 'unknown',
        backstops: isStructural ? [f.relatedFile ? 'canonical copy in ' + f.relatedFile : 'deterministic prose-bill check (' + f.code + ')'] : [],
        summary: harmSummary,
      },
      action: { disposition: isTier1 ? 'keep_protected' : isStructural ? (f.code === 'DUPLICATE_BLOCK' ? 'merge' : 'narrow') : 'keep_unknown', target: targetPath + (f.sourceLine ? ':' + f.sourceLine : f.line ? ':' + f.line : ''), recipe: isTier1 ? 'KEEP protected.' : f.suggestion },
      reversal: buildReversal(targetPath, ev.git.auditedSha, 'gstack-prose-bill --repo .', 'suggested_check', false),
    }, ev));
  }
  return out;
}

function buildHookAndReviewCandidates(ev: CollectedEvidence): Candidate[] {
  const out: Candidate[] = [];
  for (const hook of ev.hooks) {
    const isTier1 = TIER1_PATTERNS.some((p) => p.re.test(hook.relPath + '\n' + hook.content));
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[hook.relPath] ?? 0) : null;
    if (!isTier1 && (churn === null || churn < 3) && hook.bytes < 2048) continue;
    out.push(enforceSafetyLocks({
      id: 'hook:' + hook.relPath, title: 'Git hook ' + hook.relPath, surface: 'git_hook',
      bucket: isTier1 ? 'protected' : 'needs_evidence', evidence_kind: 'unknown',
      cost: {
        provenance: churn !== null ? 'measured' : 'unknown', savings_kind: 'none',
        estimated_usd: null, billing_basis: 'local_commit_hook', machine_minutes: null, human_delay_minutes: null, always_on_tokens: null, churn_commits: churn,
        summary: hook.bytes + ' B hook script' + (churn !== null ? '; ' + churn + ' edits in window' : '; git churn unknown'),
      },
      harm: {
        tier: isTier1 ? 'tier1_irreversible' : 'unknown', failure_class: isTier1 ? 'secret_pii_leak' : 'unproven_or_unknown', catch_signal: 'unknown', backstops: [],
        summary: isTier1 ? 'Local pre-commit/pre-push hook enforces a Tier-1 safety or secret check.' : 'Hook catch history is unmeasured locally (unknown != harmless).',
      },
      action: { disposition: isTier1 ? 'keep_protected' : 'keep_unknown', target: hook.relPath, recipe: isTier1 ? 'KEEP protected.' : 'Measure hook catch rate and confirm CI backstop before removing.' },
      reversal: buildReversal(hook.relPath, ev.git.auditedSha, 'Run ' + shellQuote(hook.relPath) + ' on a test commit', 'suggested_check', false),
    }, ev));
  }

  const frictionCount = ev.reviews.friction.reduce((acc, s) => acc + s.errors + s.aborts + s.questions, 0);
  if (ev.reviews.available && (ev.reviews.stoppedPasses > 0 || ev.reviews.multiRoundBranchCount > 0 || frictionCount > 0)) {
    const summaryParts = [
      ev.reviews.reviewPassCount + ' passes', ev.reviews.multiRoundBranchCount + ' multi-round branches',
      ev.reviews.stoppedPasses + ' stopped passes', ev.reviews.zeroFindingSpecialistPasses + ' zero-finding passes',
      ...(frictionCount > 0 ? [frictionCount + ' logged skill-friction events'] : []),
    ];
    const freq = ev.reviews.reviewPassCount + ' review passes, ' + ev.reviews.stoppedPasses + ' stops, ' + frictionCount + ' friction events';
    out.push(enforceSafetyLocks({
      id: 'review:local-review-churn', title: 'Recurring local review stops and multi-round churn', surface: 'review_process',
      bucket: 'needs_evidence', evidence_kind: 'estimated',
      cost: {
        provenance: 'estimated', savings_kind: 'none',
        estimated_usd: null, billing_basis: 'local_review_logs', machine_minutes: null, human_delay_minutes: null, always_on_tokens: null, churn_commits: null,
        summary: summaryParts.join(', '),
      },
      harm: { tier: 'unknown', failure_class: 'review_integrity', catch_signal: 'unknown', backstops: [], summary: 'Local review logs show recurring stops/rounds; verify whether stopped findings prevented real defects before relaxing any review check.' },
      action: { disposition: 'keep_unknown', target: 'local review logs (' + (ev.reviews.slug ?? 'repo') + ')', recipe: 'Inspect recurring stopped review findings before narrowing any checklist rule.' },
      reversal: buildReversal('review-policy', ev.git.auditedSha, 'Verify review catches on prior bug-fix diffs before editing review prompts', 'suggested_check', false),
    }, ev, freq));
  }
  return out;
}

/** Strict unit-separated lexicographic ranking (never sums minutes + tokens + commits; no blanket composite score). */
export function compareCandidates(a: Candidate, b: Candidate): number {
  const pDiff = PROVENANCE_RANK[b.cost.provenance] - PROVENANCE_RANK[a.cost.provenance];
  if (pDiff !== 0) return pDiff;
  const usdDiff = (b.cost.estimated_usd ?? -1) - (a.cost.estimated_usd ?? -1);
  if (usdDiff !== 0) return usdDiff;
  const minDiff = (b.cost.machine_minutes ?? -1) - (a.cost.machine_minutes ?? -1);
  if (minDiff !== 0) return minDiff;
  const humanDiff = (b.cost.human_delay_minutes ?? -1) - (a.cost.human_delay_minutes ?? -1);
  if (humanDiff !== 0) return humanDiff;
  const tokDiff = (b.cost.always_on_tokens ?? -1) - (a.cost.always_on_tokens ?? -1);
  if (tokDiff !== 0) return tokDiff;
  const churnDiff = (b.cost.churn_commits ?? -1) - (a.cost.churn_commits ?? -1);
  if (churnDiff !== 0) return churnDiff;
  return compareAscii(a.id, b.id);
}

export function analyzeEvidence(ev: CollectedEvidence, opts: ComplexityKillerOptions): ComplexityKillerReport {
  const all = [
    ...buildStaticCiCandidates(ev),
    ...buildWorkflowAuditCandidates(ev),
    ...buildProseCandidates(ev),
    ...buildHookAndReviewCandidates(ev),
  ];
  const seen = new Set<string>();
  const unique: Candidate[] = [];
  for (const c of all) { if (!seen.has(c.id)) { seen.add(c.id); unique.push(c); } }
  const byBucket = (bucket: CandidateBucket): Candidate[] => unique.filter((c) => c.bucket === bucket).sort(compareCandidates);
  const safeAll = byBucket('safe_to_simplify');
  const unknownAll = byBucket('needs_evidence');
  const protectedAll = byBucket('protected');

  const fenceTotals: Record<FenceDisposition, number> = { KEEP: 0, NARROW: 0, REMOVE: 0, UNKNOWN: 0 };
  for (const c of unique) fenceTotals[c.fence_disposition ?? deriveFenceDisposition(c)]++;

  const warnings: string[] = [];
  if (ev.liveCi.cacheWarning) warnings.push(ev.liveCi.cacheWarning);
  if (ev.git.shallow) warnings.push('Shallow git clone detected: git churn and origin history marked unknown (fix: git fetch --unshallow).');
  if (ev.liveCi.truncated) warnings.push('Live GitHub CI collection hit bounds (' + ev.liveCi.truncationFlags.join(', ') + '): runtime metrics are lower bounds.');
  if (ev.worktree.workflowsFailed.length > 0) warnings.push(ev.worktree.workflowsFailed.length + ' workflow file(s) failed YAML parsing.');

  const coverage: ComplexityKillerReport['coverage'] =
    ev.liveCi.mode === 'offline' ? 'offline' : ev.liveCi.truncated || ev.git.shallow || ev.worktree.workflowsFailed.length > 0 ? 'partial' : 'exact';

  return {
    schema_version: COMPLEXITY_KILLER_SCHEMA_VERSION,
    generated_at: ev.today + 'T00:00:00Z',
    repo_root: ev.repoRoot,
    audited_sha: ev.git.auditedSha,
    mode: ev.mode,
    coverage,
    data_sources: ev.sources,
    ranking_policy: { unit_separation: 'strict_lexicographic_no_mixed_sums', keys: [...RANKING_KEYS] },
    headline: safeAll[0] ?? null,
    buckets: { safe_to_simplify: safeAll.slice(0, opts.top), needs_evidence: unknownAll.slice(0, opts.top), protected: protectedAll.slice(0, opts.top) },
    fence_totals: fenceTotals,
    totals: { safe_to_simplify: safeAll.length, needs_evidence: unknownAll.length, protected: protectedAll.length, total_candidates: unique.length },
    warnings,
  };
}
