/**
 * Complexity Killer analysis engine — fail-closed harm classification,
 * verified independent-backstop detection, strict allowlist safety locks,
 * unit-separated lexicographic ranking, and 4-field reversal recipes.
 */
import { compareAscii } from '../ci-audit/sources';
import type { ParsedWorkflow, WorkflowJob, WorkflowStep } from '../ci-audit/yaml';
import {
  COMPLEXITY_KILLER_SCHEMA_VERSION,
  type Candidate,
  type CandidateBucket,
  type CandidateReversal,
  type CatchSignal,
  type CollectedEvidence,
  type ComplexityKillerOptions,
  type ComplexityKillerReport,
  type Disposition,
  type FailureClass,
  type HarmTier,
  type LiveWorkflowCatchStats,
  type Provenance,
  type SavingsKind,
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

const PROVENANCE_RANK: Readonly<Record<Provenance, number>> = {
  measured: 3, structural_zero_harm: 2, estimated: 1, unknown: 0,
};

const ACTIONABLE_DISPOSITIONS = new Set<Disposition>([
  'remove', 'narrow', 'merge', 'move_off_critical_path', 'make_advisory', 'delegate_test_audit',
]);

const STRUCTURAL_ZERO_HARM_CI_IDS = new Set(['CI-04', 'CI-06', 'CI-10', 'CI-14']);
// Only deterministic lossless prose findings qualify (heuristic 50% overlap DUPLICATE_HOST_PROSE stays needs_evidence).
const STRUCTURAL_ZERO_HARM_PROSE_CODES = new Set(['DUPLICATE_BLOCK', 'STALE_REPO_PATH', 'RESTATED_SCRIPTS']);
const CACHE_EFFECT_CI_IDS = new Set(['CI-06', 'CI-10']);

const SAFE_LINT_SETUP_ACTION_RE = /^(?:actions\/checkout|oven-sh\/setup-bun|actions\/setup-node|actions\/setup-python|actions\/cache|pnpm\/action-setup|astral-sh\/setup-uv)(?:@|$)/i;
const TEST_JOB_RE = /\b(?:test|spec|jest|vitest|pytest|playwright|cypress|e2e|unit|shard)\b/i;
const LINT_CMD_RE = /\b(?:eslint|biome|prettier|ruff|flake8|shellcheck|actionlint|yamllint|markdownlint|tsc\s+--noEmit|typecheck)\b/i;

const TIER1_PATTERNS: ReadonlyArray<{ re: RegExp; failureClass: FailureClass; label: string }> = [
  { re: /\b(?:gitleaks|trufflehog|gstack-redact|secret[-_ ]?scan|credential[-_ ]?scan|pii|privacy|redact|detect-secrets|talisman)\b/i, failureClass: 'secret_pii_leak', label: 'secret or privacy scanning' },
  { re: /\b(?:codeql|dependency-review|scorecard|trivy|snyk|cosign|slsa|sbom|osv-scanner|npm\s+audit|bun\s+audit|pip-audit|cargo-audit|security-events)\b/i, failureClass: 'supply_chain', label: 'security or supply-chain verification' },
  { re: /\b(?:backup|restore|pg_dump|mysqldump|snapshot|disaster[-_ ]?recovery|dr[-_ ]?drill|db[-_ ]?migrat|migration[-_ ]?check|data[-_ ]?retention|erasure)\b/i, failureClass: 'data_durability', label: 'data durability, backup, or migration guard' },
  { re: /\b(?:branch[-_ ]?protect|ruleset|human[-_ ]?approv|manual[-_ ]?approv|require[-_ ]?approv|careful|freeze|guard|force[-_ ]?push|destructive|write-all)\b/i, failureClass: 'gate_integrity', label: 'destructive-op or human-approval protection' },
  { re: /\b(?:deploy|release|publish|rollback|canary|production|prod[-_ ]?smoke)\b|(?:["']?id-token["']?\s*:\s*["']?write["']?)|(?:["']?deployments["']?\s*:\s*["']?write["']?)/i, failureClass: 'prod_reliability', label: 'production deploy, release, OIDC, or rollback control' },
];

export interface HarmClassification {
  tier: HarmTier;
  failureClass: FailureClass;
  reasons: string[];
}

export function shellQuote(arg: string): string {
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

function formatPermissions(perms: unknown): string[] {
  if (typeof perms === 'string') return ['permissions: ' + perms];
  if (perms && typeof perms === 'object' && !Array.isArray(perms)) {
    return Object.entries(perms as Record<string, unknown>)
      .sort(([a], [b]) => compareAscii(a, b))
      .map(([k, v]) => k + ': ' + String(v));
  }
  return [];
}

function extractTopLevelPermissionsLines(rawText: string): string[] {
  const out: string[] = [];
  let inTopPerms = false;
  for (const line of rawText.split(/\r?\n/)) {
    if (/^permissions\s*:/.test(line)) {
      out.push(line.trim());
      inTopPerms = /^permissions\s*:\s*(?:#.*)?$/.test(line);
    } else if (inTopPerms) {
      if (/^[ \t]+\S/.test(line)) out.push(line.trim());
      else if (/^\S/.test(line)) inTopPerms = false;
    }
  }
  return out;
}

function jobInspectionBlob(wf: ParsedWorkflow, job: WorkflowJob, topPerms: string[]): string {
  const parts: string[] = [wf.file, wf.name ?? '', job.id, job.name ?? '', ...topPerms];
  if (job.uses) parts.push('uses:' + job.uses);
  if (job.environment) parts.push('environment:' + job.environment);
  parts.push(...formatPermissions(job.raw?.permissions));
  for (const step of job.steps) {
    if (step.name) parts.push(step.name);
    if (step.uses) parts.push('uses:' + step.uses);
    if (step.run) parts.push(step.run);
  }
  return parts.join('\n');
}

/** Fail-closed harm classification: matches Tier-1 signals across workflow/job permissions, uses, and steps; unmatched defaults to unknown. */
export function classifyWorkflowHarm(wf: ParsedWorkflow): HarmClassification {
  const reasons: string[] = [];
  let firstClass: FailureClass = 'unproven_or_unknown';
  const topPerms = extractTopLevelPermissionsLines(wf.rawText);
  const jobList = Object.values(wf.jobs);

  for (const job of jobList) {
    if (job.environment) {
      reasons.push('job "' + job.id + '" targets deployment environment "' + job.environment + '"');
      if (firstClass === 'unproven_or_unknown') firstClass = 'prod_reliability';
    }
    const blob = jobInspectionBlob(wf, job, topPerms);
    for (const pat of TIER1_PATTERNS) {
      if (pat.re.test(blob)) {
        reasons.push('job "' + job.id + '" contains ' + pat.label);
        if (firstClass === 'unproven_or_unknown') firstClass = pat.failureClass;
      }
    }
  }
  if (reasons.length > 0) return { tier: 'tier1_irreversible', failureClass: firstClass, reasons };
  const hasReusable = jobList.some((j) => Boolean(j.uses));
  return {
    tier: 'unknown',
    failureClass: 'unproven_or_unknown',
    reasons: [hasReusable
      ? 'calls reusable workflow(s) whose internal protections are opaque; defaults to unknown'
      : 'executable workflow without verified harm classification; defaults to unknown (unknown != harmless)'],
  };
}

function stableJson(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableJson).join(',') + ']';
  const rec = val as Record<string, unknown>;
  return '{' + Object.keys(rec).sort(compareAscii).map((k) => JSON.stringify(k) + ':' + stableJson(rec[k])).join(',') + '}';
}

function extractStepSignature(step: WorkflowStep): string {
  const rawStep = step as unknown as Record<string, unknown>;
  return stableJson({
    uses: step.uses ? step.uses.trim().toLowerCase() : null,
    with: step.with ?? null,
    run: step.run ? step.run.trim().replace(/\s+/g, ' ') : null,
    if: step.if ? step.if.trim() : null,
    env: step.env ?? null,
    continueOnError: rawStep['continue-on-error'] ?? null,
    workingDirectory: rawStep['working-directory'] ?? null,
  });
}

function extractJobSignature(job: WorkflowJob): string {
  return stableJson({
    uses: job.uses ? job.uses.trim().toLowerCase() : null,
    runsOn: job.runsOnRaw ?? null,
    strategy: job.strategyRaw ?? null,
    if: job.if ? job.if.trim() : null,
    continueOnError: Boolean(job.continueOnError),
    env: job.env ?? null,
    defaults: job.raw?.defaults ?? null,
    steps: job.steps.map(extractStepSignature),
  });
}

function normStringList(val: unknown): string[] | null {
  if (val === undefined || val === null) return null;
  if (Array.isArray(val)) return val.map(String).sort(compareAscii);
  if (typeof val === 'string') return [val];
  return ['__complex__:' + stableJson(val)];
}

function listCovers(other: string[] | null, target: string[] | null): boolean {
  if (other === null) return true;
  if (target === null) return false;
  const set = new Set(other);
  return target.every((item) => set.has(item));
}

function triggerConfigCovers(otherRaw: unknown, targetRaw: unknown): boolean {
  const o = otherRaw && typeof otherRaw === 'object' ? (otherRaw as Record<string, unknown>) : {};
  const t = targetRaw && typeof targetRaw === 'object' ? (targetRaw as Record<string, unknown>) : {};
  if (!listCovers(normStringList(o.paths), normStringList(t.paths))) return false;
  if (!listCovers(normStringList(o.branches), normStringList(t.branches))) return false;
  for (const key of ['paths-ignore', 'branches-ignore', 'tags', 'tags-ignore', 'types', 'cron']) {
    if (stableJson(normStringList(o[key])) !== stableJson(normStringList(t[key]))) return false;
  }
  return true;
}

function workflowCoversTarget(other: ParsedWorkflow, target: ParsedWorkflow): boolean {
  if (other.file === target.file || target.triggerNames.length === 0) return false;
  for (const ev of target.triggerNames) {
    if (!other.triggerNames.includes(ev) || !triggerConfigCovers(other.triggers?.[ev], target.triggers?.[ev])) return false;
  }
  const targetJobs = Object.values(target.jobs);
  if (targetJobs.length === 0) return false;
  const otherSigs = new Set(Object.values(other.jobs).map(extractJobSignature));
  return targetJobs.every((tj) => otherSigs.has(extractJobSignature(tj)));
}

/** Deterministic backstop rule: another active workflow covering EVERY trigger, filter, job, action, and step of target. */
export function detectWorkflowBackstops(target: ParsedWorkflow, allWorkflows: ParsedWorkflow[]): string[] {
  const backstops: string[] = [];
  for (const other of allWorkflows) {
    if (workflowCoversTarget(other, target)) {
      backstops.push(other.file + ' (covers all triggers: ' + target.triggerNames.join(',') + '; identical jobs/steps)');
    }
  }
  return backstops.sort(compareAscii);
}

function isPureLintWorkflow(wf: ParsedWorkflow): boolean {
  const jobs = Object.values(wf.jobs);
  if (jobs.length === 0) return false;
  let sawLintCmd = false;
  for (const job of jobs) {
    if (job.uses || job.continueOnError || job.steps.length === 0) return false;
    for (const step of job.steps) {
      if (step.uses) {
        if (!SAFE_LINT_SETUP_ACTION_RE.test(step.uses.trim()) || step.run) return false;
        continue;
      }
      if (!step.run) return false;
      const lines = step.run.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      if (lines.length === 0 || !lines.every((l) => LINT_CMD_RE.test(l))) return false;
      sawLintCmd = true;
    }
  }
  return sawLintCmd;
}

/** Strict allowlist safety lock: ONLY positively verified Tier-2 reversible items may emit cut dispositions. */
export function enforceSafetyLocks(candidate: Candidate): Candidate {
  if (candidate.harm.tier === 'tier1_irreversible') {
    const backstopNote = candidate.harm.backstops.length > 0
      ? ' Overlapping backstop(s) noted for manual human verification only: ' + candidate.harm.backstops.join('; ') + '.'
      : '';
    return {
      ...candidate,
      bucket: 'protected',
      cost: { ...candidate.cost, savings_kind: 'none' },
      action: {
        ...candidate.action,
        disposition: 'keep_protected',
        recipe: 'Keep protected (unique irreversible harm guard).' + backstopNote,
        lock_reason: 'Unique or irreversible Tier-1 protection locked by code.' + backstopNote,
      },
    };
  }
  const allowedCut =
    candidate.harm.tier === 'tier2_reversible'
    && ACTIONABLE_DISPOSITIONS.has(candidate.action.disposition)
    && (
      candidate.evidence_kind === 'structural_zero_harm'
      || candidate.action.disposition === 'delegate_test_audit'
      || (candidate.evidence_kind === 'measured' && candidate.harm.backstops.length > 0)
    );
  if (!allowedCut) {
    return {
      ...candidate,
      bucket: 'needs_evidence',
      cost: { ...candidate.cost, savings_kind: 'none' },
      action: {
        ...candidate.action,
        disposition: 'keep_unknown',
        lock_reason: candidate.harm.tier === 'unknown'
          ? 'Harm tier is unknown (unknown != harmless); collect catch history or prove a backstop before removing.'
          : 'Insufficient measured history or unverified independent backstop; locked until evidenced.',
      },
    };
  }
  return { ...candidate, bucket: 'safe_to_simplify' };
}

function buildReversal(
  targetPath: string,
  auditedSha: string | null,
  focusedCheck: string,
  checkProvenance: 'verified_command' | 'suggested_check',
  isWorkflow: boolean,
): CandidateReversal {
  const preCommit = auditedSha
    ? 'git restore --source=' + auditedSha.slice(0, 12) + ' -- ' + shellQuote(targetPath)
    : 'Restore the backed-up copy of ' + shellQuote(targetPath) + ' before committing';
  return {
    focused_check: focusedCheck,
    check_provenance: checkProvenance,
    pre_commit_rollback: preCommit,
    post_commit_rollback: 'Commit the change alone, then run git revert COMMIT_SHA',
    ...(isWorkflow
      ? { branch_protection_note: 'Check repository branch-protection/ruleset required status checks and .gstack/ship-policy.json before removing or renaming any workflow job; git revert alone does not update GitHub branch protection.' }
      : {}),
  };
}

function buildStaticCiCandidates(ev: CollectedEvidence): Candidate[] {
  const out: Candidate[] = [];
  for (const f of ev.staticFindings) {
    if (f.status !== 'open' || !STRUCTURAL_ZERO_HARM_CI_IDS.has(f.id)) continue;
    const wf = ev.worktree.workflows.find((w) => w.file === f.file);
    const wfHarm = wf ? classifyWorkflowHarm(wf) : null;
    const isTier1 = wfHarm?.tier === 'tier1_irreversible';
    const isInfoOnly = f.id === 'CI-10' && f.severity === 'info';
    const live = ev.liveCi.workflowStats[f.file];
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[f.file] ?? 0) : null;
    const estUsd = f.estimated_delta_usd ?? f.savings_usd ?? (live ? live.estimatedUsd : null);
    const estMin = f.estimated_delta_runner_min ?? f.savings_minutes ?? (live ? live.avoidableWasteMinutes : null);
    const billing = live ? (live.isPaidOnRepo ? 'paid_runner' : live.isStandardFreeOnPublic ? 'public_free' : 'unknown') : 'unknown (run --live for runner billing)';
    const disp: Disposition = f.id === 'CI-04' ? 'move_off_critical_path' : 'narrow';
    const savingsKind: SavingsKind = isTier1 || isInfoOnly ? 'none' : CACHE_EFFECT_CI_IDS.has(f.id) ? 'cache_effect' : 'mixed';
    const costBits: string[] = [];
    if (estUsd !== null) costBits.push('$' + estUsd.toFixed(2) + ' (' + billing + ')');
    if (estMin !== null && estMin > 0) costBits.push(estMin.toFixed(1) + ' runner min');
    if (costBits.length === 0) costBits.push('structural CI overhead (' + f.id + '; exact minutes/USD unknown offline)');
    if (churn !== null && churn > 0) costBits.push(churn + ' git edits in window');

    out.push(enforceSafetyLocks({
      id: 'ci-static:' + f.fingerprint,
      title: f.title + ' (' + f.id + ')',
      surface: 'ci_workflow',
      bucket: isTier1 ? 'protected' : isInfoOnly ? 'needs_evidence' : 'safe_to_simplify',
      evidence_kind: isTier1 || isInfoOnly ? 'unknown' : 'structural_zero_harm',
      cost: {
        provenance: live ? 'measured' : isTier1 || isInfoOnly ? 'estimated' : 'structural_zero_harm',
        savings_kind: savingsKind,
        estimated_usd: estUsd,
        billing_basis: billing,
        machine_minutes: estMin,
        human_delay_minutes: null,
        always_on_tokens: null,
        churn_commits: churn,
        summary: costBits.join('; '),
      },
      harm: isTier1 && wfHarm
        ? { tier: 'tier1_irreversible', failure_class: wfHarm.failureClass, catch_signal: 'unknown', backstops: [], summary: wfHarm.reasons.join('; ') + ' — static ' + f.id + ' suggestion stays locked on Tier-1 workflow.' }
        : isInfoOnly
          ? { tier: 'unknown', failure_class: 'unproven_or_unknown', catch_signal: 'unknown', backstops: [], summary: 'Informational ' + f.id + ' hint requires verifying whether scripts depend on full git history before narrowing.' }
          : { tier: 'tier2_reversible', failure_class: 'flow_efficiency', catch_signal: 'structural_zero_harm', backstops: ['zero safety coverage removed (' + f.id + ' optimizes execution without dropping assertions)'], summary: 'Removes redundant runner overhead only; preserves every test and security assertion in ' + (wf?.file ?? f.file) + '.' },
      action: { disposition: isTier1 ? 'keep_protected' : isInfoOnly ? 'keep_unknown' : disp, target: f.file + (f.line ? ':' + f.line : ''), recipe: f.recommendation },
      reversal: buildReversal(f.file, ev.git.auditedSha, 'gstack-ci-audit static --root . && actionlint ' + shellQuote(f.file), 'suggested_check', true),
    }));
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
    out.push(enforceSafetyLocks({
      id: 'workflow-live-only:' + wfPath,
      title: wfPath + ' (live telemetry only; workflow YAML not fetched)',
      surface: 'ci_workflow',
      bucket: 'needs_evidence',
      evidence_kind: 'measured',
      cost: {
        provenance: 'measured',
        savings_kind: 'none',
        estimated_usd: Math.round(live.estimatedUsd * 100) / 100,
        billing_basis: billing,
        machine_minutes: Math.round(live.totalMinutes * 10) / 10,
        human_delay_minutes: null,
        always_on_tokens: null,
        churn_commits: null,
        summary: '$' + live.estimatedUsd.toFixed(2) + ' (' + billing + '); ' + live.totalMinutes.toFixed(1) + ' total min (' + live.avoidableWasteMinutes.toFixed(1) + ' min avoidable)',
      },
      harm: {
        tier: 'unknown',
        failure_class: 'unproven_or_unknown',
        catch_signal: live.suspectedCatches > 0 ? 'suspected_catch_unverified' : live.sameShaFlakes > 0 ? 'flake_same_sha' : 'unknown',
        backstops: [],
        summary: 'Workflow YAML was not available for harm classification; locked until inspected.',
      },
      action: { disposition: 'keep_unknown', target: wfPath, recipe: 'Inspect ' + wfPath + ' on the target repository default branch before simplifying.' },
      reversal: buildReversal(wfPath, ev.git.auditedSha, 'Inspect workflow YAML and branch protection rules before editing', 'suggested_check', true),
    }));
  }
  return out;
}

function buildWorkflowAuditCandidates(ev: CollectedEvidence): Candidate[] {
  const out: Candidate[] = [];
  const sortedWorkflows = [...ev.worktree.workflows].sort((a, b) => compareAscii(a.file, b.file));
  const seenFiles = new Set<string>();
  const coverMap = new Map<string, Set<string>>();
  for (const wf of sortedWorkflows) {
    coverMap.set(wf.file, new Set(sortedWorkflows.filter((o) => workflowCoversTarget(o, wf)).map((o) => o.file)));
  }
  const markedForRemoval = new Set<string>();

  for (const wf of sortedWorkflows) {
    seenFiles.add(wf.file);
    const harmCls = classifyWorkflowHarm(wf);
    const backstops = detectWorkflowBackstops(wf, sortedWorkflows);
    const backstopFiles = [...(coverMap.get(wf.file) ?? [])].sort(compareAscii);
    const live: LiveWorkflowCatchStats | undefined = ev.liveCi.workflowStats[wf.file];
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[wf.file] ?? 0) : null;
    const isTestHeavy = Object.values(wf.jobs).some((j) => TEST_JOB_RE.test(j.id + ' ' + (j.name ?? '')));
    const isPureLint = isPureLintWorkflow(wf);

    let catchSignal: CatchSignal = 'unknown';
    let evidenceKind: Candidate['evidence_kind'] = 'unknown';
    if (live && live.totalRuns > 0) {
      evidenceKind = 'measured';
      if (live.suspectedCatches > 0) catchSignal = 'suspected_catch_unverified';
      else if (live.sameShaFlakes > 0) catchSignal = 'flake_same_sha';
    }
    const isNotable = harmCls.tier === 'tier1_irreversible' || backstops.length > 0
      || (live !== undefined && (live.avoidableWasteMinutes >= 5 || live.totalMinutes >= 15 || live.estimatedUsd >= 0.5))
      || (churn !== null && churn >= 4);
    if (!isNotable) continue;

    // Require a RETAINED canonical backstop (strict superset or lexicographically earlier peer) so duplicate groups never self-destruct.
    const retainedBackstop = backstopFiles.find((otherFile) => {
      if (markedForRemoval.has(otherFile)) return false;
      const mutual = coverMap.get(otherFile)?.has(wf.file) ?? false;
      return !mutual || compareAscii(otherFile, wf.file) < 0;
    });

    let tier: HarmTier = harmCls.tier;
    let failureClass: FailureClass = harmCls.failureClass;
    let disposition: Disposition = 'keep_unknown';
    let savingsKind: SavingsKind = 'none';
    let recipe = 'Collect live CI catch history with `gstack-complexity-killer --live` before simplifying.';

    if (harmCls.tier !== 'tier1_irreversible' && retainedBackstop && isPureLint) {
      tier = 'tier2_reversible'; failureClass = 'flow_efficiency';
      evidenceKind = 'structural_zero_harm'; catchSignal = 'structural_zero_harm';
      disposition = 'remove'; savingsKind = 'deletion_only';
      markedForRemoval.add(wf.file);
      recipe = 'Remove duplicate workflow ' + wf.file + ' (retained canonical backstop: ' + retainedBackstop + ').';
    } else if (harmCls.tier !== 'tier1_irreversible' && isTestHeavy && live && live.topSlowJobMinutes >= 10) {
      tier = 'tier2_reversible'; failureClass = 'flow_efficiency';
      disposition = 'delegate_test_audit'; savingsKind = 'mixed';
      recipe = 'Slow test job "' + (live.topSlowJobName ?? 'test') + '" (' + live.topSlowJobMinutes + ' min): run /test-audit (`bin/gstack-test-knockout`) to prune low-value or duplicate tests rather than deleting the workflow.';
    }

    const billing = live ? (live.isPaidOnRepo ? 'paid_runner' : live.isStandardFreeOnPublic ? 'public_free' : 'unknown') : 'unknown (offline)';
    const costParts: string[] = live
      ? ['$' + live.estimatedUsd.toFixed(2) + ' (' + billing + ')', live.totalMinutes.toFixed(1) + ' total min (' + live.avoidableWasteMinutes.toFixed(1) + ' min avoidable retry/cancel)', ...(live.sameShaFlakes > 0 ? [live.sameShaFlakes + ' same-SHA flake reruns'] : [])]
      : ['CI runtime minutes/USD unknown (offline)'];
    if (churn !== null && churn > 0) costParts.push(churn + ' git edits in window');

    out.push(enforceSafetyLocks({
      id: 'workflow:' + wf.file,
      title: wf.name ? wf.name + ' (' + wf.file + ')' : wf.file,
      surface: 'ci_workflow',
      bucket: 'needs_evidence',
      evidence_kind: evidenceKind,
      cost: {
        provenance: live ? 'measured' : churn !== null ? 'estimated' : 'unknown',
        savings_kind: savingsKind,
        estimated_usd: live ? Math.round(live.estimatedUsd * 100) / 100 : null,
        billing_basis: billing,
        machine_minutes: live ? Math.round(live.totalMinutes * 10) / 10 : null,
        human_delay_minutes: null,
        always_on_tokens: null,
        churn_commits: churn,
        summary: costParts.join('; '),
      },
      harm: {
        tier, failure_class: failureClass, catch_signal: catchSignal, backstops,
        summary: harmCls.reasons.join('; ') + (live ? ' (observed: ' + live.suspectedCatches + ' suspected catches, ' + live.sameShaFlakes + ' same-SHA flakes).' : '.'),
      },
      action: { disposition, target: wf.file, recipe },
      reversal: buildReversal(wf.file, ev.git.auditedSha, isTestHeavy ? 'Run /test-audit or the workflow test command locally before modifying' : 'gstack-ci-audit static --root . && actionlint ' + shellQuote(wf.file), 'suggested_check', true),
    }));
  }
  return [...out, ...buildRemoteLiveOnlyCandidates(ev, seenFiles)];
}

function buildProseCandidates(ev: CollectedEvidence): Candidate[] {
  if (!ev.prose) return [];
  const out: Candidate[] = [];
  for (let i = 0; i < ev.prose.findings.length; i++) {
    const f = ev.prose.findings[i]!;
    const isStructural = STRUCTURAL_ZERO_HARM_PROSE_CODES.has(f.code);
    const isNeedsEvidence = f.code === 'PROSE_ONLY_INVARIANT' || f.code === 'DUPLICATE_HOST_PROSE';
    if (!isStructural && !isNeedsEvidence) continue;
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[f.file] ?? 0) : null;
    const tokens = f.wastedTokens ?? null;
    const targetPath = f.sourceFile ?? f.file;
    out.push(enforceSafetyLocks({
      id: 'prose:' + f.code + ':' + f.file + ':' + (f.line ?? i),
      title: f.code + ' in ' + f.file + (f.line ? ':' + f.line : ''),
      surface: 'agent_prose',
      bucket: isStructural ? 'safe_to_simplify' : 'needs_evidence',
      evidence_kind: isStructural ? 'structural_zero_harm' : 'unknown',
      cost: {
        provenance: tokens !== null ? 'measured' : isStructural ? 'structural_zero_harm' : 'estimated',
        savings_kind: isStructural ? 'deletion_only' : 'none',
        estimated_usd: null,
        billing_basis: 'agent_context_tokens (TOKEN_DIVISOR=' + ev.prose.tokenDivisor + ')',
        machine_minutes: null, human_delay_minutes: null, always_on_tokens: tokens, churn_commits: churn,
        summary: (tokens !== null ? '~' + tokens + ' always-on tokens/turn' : 'always-on prose overhead') + (churn ? '; ' + churn + ' edits in window' : ''),
      },
      harm: {
        tier: isStructural ? 'tier2_reversible' : 'unknown',
        failure_class: isStructural ? 'flow_efficiency' : 'unproven_or_unknown',
        catch_signal: isStructural ? 'structural_zero_harm' : 'unknown',
        backstops: isStructural ? [f.relatedFile ? 'canonical copy in ' + f.relatedFile : 'deterministic prose-bill check (' + f.code + ')'] : [],
        summary: f.code === 'DUPLICATE_HOST_PROSE' ? f.message + ' Heuristic overlap may omit host-unique rules; verify unique instructions before merging.' : f.message,
      },
      action: { disposition: isStructural ? (f.code === 'DUPLICATE_BLOCK' ? 'merge' : 'narrow') : 'keep_unknown', target: targetPath + (f.sourceLine ? ':' + f.sourceLine : f.line ? ':' + f.line : ''), recipe: f.suggestion },
      reversal: buildReversal(targetPath, ev.git.auditedSha, 'gstack-prose-bill --repo .', 'suggested_check', false),
    }));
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
      id: 'hook:' + hook.relPath,
      title: 'Git hook ' + hook.relPath,
      surface: 'git_hook',
      bucket: isTier1 ? 'protected' : 'needs_evidence',
      evidence_kind: 'unknown',
      cost: {
        provenance: churn !== null ? 'measured' : 'unknown', savings_kind: 'none',
        estimated_usd: null, billing_basis: 'local_commit_hook', machine_minutes: null, human_delay_minutes: null, always_on_tokens: null, churn_commits: churn,
        summary: hook.bytes + ' B hook script' + (churn !== null ? '; ' + churn + ' edits in window' : '; git churn unknown'),
      },
      harm: {
        tier: isTier1 ? 'tier1_irreversible' : 'unknown', failure_class: isTier1 ? 'secret_pii_leak' : 'unproven_or_unknown', catch_signal: 'unknown', backstops: [],
        summary: isTier1 ? 'Local pre-commit/pre-push hook enforces a Tier-1 safety or secret check.' : 'Hook catch history is unmeasured locally (unknown != harmless).',
      },
      action: { disposition: isTier1 ? 'keep_protected' : 'keep_unknown', target: hook.relPath, recipe: isTier1 ? 'Keep protected.' : 'Measure hook catch rate and confirm CI backstop before removing.' },
      reversal: buildReversal(hook.relPath, ev.git.auditedSha, 'Run ' + shellQuote(hook.relPath) + ' on a test commit', 'suggested_check', false),
    }));
  }

  const frictionCount = ev.reviews.friction.reduce((acc, s) => acc + s.errors + s.aborts + s.questions, 0);
  if (ev.reviews.available && (ev.reviews.stoppedPasses > 0 || ev.reviews.multiRoundBranchCount > 0 || frictionCount > 0)) {
    const summaryParts = [
      ev.reviews.reviewPassCount + ' passes',
      ev.reviews.multiRoundBranchCount + ' multi-round branches',
      ev.reviews.stoppedPasses + ' stopped passes',
      ev.reviews.zeroFindingSpecialistPasses + ' zero-finding passes',
      ...(frictionCount > 0 ? [frictionCount + ' logged skill-friction events'] : []),
    ];
    out.push(enforceSafetyLocks({
      id: 'review:local-review-churn',
      title: 'Recurring local review stops and multi-round churn',
      surface: 'review_process',
      bucket: 'needs_evidence',
      evidence_kind: 'estimated',
      cost: {
        provenance: 'estimated', savings_kind: 'none',
        estimated_usd: null, billing_basis: 'local_review_logs', machine_minutes: null, human_delay_minutes: null, always_on_tokens: null, churn_commits: null,
        summary: summaryParts.join(', '),
      },
      harm: { tier: 'unknown', failure_class: 'review_integrity', catch_signal: 'unknown', backstops: [], summary: 'Local review logs show recurring stops/rounds; verify whether stopped findings prevented real defects before relaxing any review check.' },
      action: { disposition: 'keep_unknown', target: 'local review logs (' + (ev.reviews.slug ?? 'repo') + ')', recipe: 'Inspect recurring stopped review findings before narrowing any checklist rule.' },
      reversal: buildReversal('review-policy', ev.git.auditedSha, 'Verify review catches on prior bug-fix diffs before editing review prompts', 'suggested_check', false),
    }));
  }
  return out;
}

/** Strict unit-separated lexicographic ranking (never sums minutes + tokens + commits). */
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
  for (const c of all) {
    if (!seen.has(c.id)) { seen.add(c.id); unique.push(c); }
  }
  const byBucket = (bucket: CandidateBucket): Candidate[] => unique.filter((c) => c.bucket === bucket).sort(compareCandidates);
  const safeAll = byBucket('safe_to_simplify');
  const unknownAll = byBucket('needs_evidence');
  const protectedAll = byBucket('protected');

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
    totals: { safe_to_simplify: safeAll.length, needs_evidence: unknownAll.length, protected: protectedAll.length, total_candidates: unique.length },
    warnings,
  };
}
