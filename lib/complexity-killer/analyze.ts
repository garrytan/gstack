/**
 * Complexity Killer analysis engine — fail-closed harm classification,
 * verified independent-backstop detection, strict allowlist safety locks,
 * unit-separated lexicographic ranking, and 4-field reversal recipes.
 */
import { compareAscii } from '../ci-audit/sources';
import type { ParsedWorkflow, WorkflowJob } from '../ci-audit/yaml';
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
  measured: 3,
  structural_zero_harm: 2,
  estimated: 1,
  unknown: 0,
};

const ACTIONABLE_DISPOSITIONS = new Set<Disposition>([
  'remove',
  'narrow',
  'merge',
  'move_off_critical_path',
  'make_advisory',
  'delegate_test_audit',
]);

const STRUCTURAL_ZERO_HARM_CI_IDS = new Set(['CI-04', 'CI-06', 'CI-10', 'CI-14']);
const STRUCTURAL_ZERO_HARM_PROSE_CODES = new Set([
  'DUPLICATE_HOST_PROSE',
  'DUPLICATE_BLOCK',
  'STALE_REPO_PATH',
  'RESTATED_SCRIPTS',
]);

const TIER1_PATTERNS: ReadonlyArray<{ re: RegExp; failureClass: FailureClass; label: string }> = [
  {
    re: /\b(?:gitleaks|trufflehog|gstack-redact|secret[-_ ]?scan|credential[-_ ]?scan|pii|privacy|redact|detect-secrets|talisman)\b/i,
    failureClass: 'secret_pii_leak',
    label: 'secret or privacy scanning',
  },
  {
    re: /\b(?:codeql|dependency-review|scorecard|trivy|snyk|cosign|slsa|sbom|osv-scanner|npm\s+audit|bun\s+audit|pip-audit|cargo-audit|security-events)\b/i,
    failureClass: 'supply_chain',
    label: 'security or supply-chain verification',
  },
  {
    re: /\b(?:backup|restore|pg_dump|mysqldump|snapshot|disaster[-_ ]?recovery|dr[-_ ]?drill|db[-_ ]?migrat|migration[-_ ]?check|data[-_ ]?retention|erasure)\b/i,
    failureClass: 'data_durability',
    label: 'data durability, backup, or migration guard',
  },
  {
    re: /\b(?:branch[-_ ]?protect|ruleset|human[-_ ]?approv|manual[-_ ]?approv|require[-_ ]?approv|careful|freeze|guard|force[-_ ]?push|destructive)\b/i,
    failureClass: 'gate_integrity',
    label: 'destructive-op or human-approval protection',
  },
  {
    re: /\b(?:deploy|release|publish|rollback|canary|production|prod[-_ ]?smoke|id-token:\s*write|deployments:\s*write)\b/i,
    failureClass: 'prod_reliability',
    label: 'production deploy, release, or rollback control',
  },
];

const TEST_JOB_RE = /\b(?:test|spec|jest|vitest|pytest|playwright|cypress|e2e|unit|shard)\b/i;
const LINT_CMD_RE = /\b(?:eslint|biome|prettier|ruff|flake8|shellcheck|actionlint|yamllint|markdownlint|tsc\s+--noEmit|typecheck)\b/i;

export interface HarmClassification {
  tier: HarmTier;
  failureClass: FailureClass;
  reasons: string[];
}

/** Collect executable text from a job (reusable uses, environment, permissions, step uses/run). */
function jobInspectionBlob(wf: ParsedWorkflow, job: WorkflowJob): string {
  const parts: string[] = [wf.file, wf.name ?? '', job.id, job.name ?? ''];
  if (job.uses) parts.push('uses:' + job.uses);
  if (job.environment) parts.push('environment:' + job.environment);
  const perms = job.raw?.permissions;
  if (perms && typeof perms === 'object') parts.push(JSON.stringify(perms));
  for (const step of job.steps) {
    if (step.name) parts.push(step.name);
    if (step.uses) parts.push('uses:' + step.uses);
    if (step.run) parts.push(step.run);
  }
  return parts.join('\n');
}

/** Fail-closed harm classification: matches Tier-1 signals across job uses/steps/permissions; unmatched defaults to unknown. */
export function classifyWorkflowHarm(wf: ParsedWorkflow): HarmClassification {
  const reasons: string[] = [];
  let firstClass: FailureClass = 'unproven_or_unknown';
  const jobList = Object.values(wf.jobs);

  for (const job of jobList) {
    if (job.environment) {
      reasons.push('job "' + job.id + '" targets deployment environment "' + job.environment + '"');
      if (firstClass === 'unproven_or_unknown') firstClass = 'prod_reliability';
    }
    const blob = jobInspectionBlob(wf, job);
    for (const pat of TIER1_PATTERNS) {
      if (pat.re.test(blob)) {
        reasons.push('job "' + job.id + '" contains ' + pat.label);
        if (firstClass === 'unproven_or_unknown') firstClass = pat.failureClass;
      }
    }
  }
  if (reasons.length > 0) {
    return { tier: 'tier1_irreversible', failureClass: firstClass, reasons };
  }
  // Fail closed: any reusable-workflow call or ordinary executable workflow whose harm is not proven zero-harm stays unknown.
  const hasReusable = jobList.some((j) => Boolean(j.uses));
  return {
    tier: 'unknown',
    failureClass: 'unproven_or_unknown',
    reasons: [
      hasReusable
        ? 'calls reusable workflow(s) whose internal protections are opaque; defaults to unknown'
        : 'executable workflow without verified harm classification; defaults to unknown (unknown != harmless)',
    ],
  };
}

function extractNormalizedCommands(wf: ParsedWorkflow): string[] {
  const cmds: string[] = [];
  for (const job of Object.values(wf.jobs)) {
    if (job.uses) cmds.push('uses:' + job.uses.trim().toLowerCase());
    for (const step of job.steps) {
      if (step.run) {
        const norm = step.run.trim().replace(/\s+/g, ' ');
        if (norm.length >= 6) cmds.push(norm);
      }
    }
  }
  return [...new Set(cmds)].sort(compareAscii);
}

function extractTriggerPaths(wf: ParsedWorkflow, event: string): string[] | null {
  const raw = wf.triggers?.[event];
  if (!raw || typeof raw !== 'object') return null;
  const paths = (raw as Record<string, unknown>).paths;
  return Array.isArray(paths) ? paths.map(String).sort(compareAscii) : null;
}

function coversPathScope(otherPaths: string[] | null, targetPaths: string[] | null): boolean {
  if (otherPaths === null) return true; // unrestricted runs on all paths
  if (targetPaths === null) return false; // target is unrestricted, other is narrower
  const otherSet = new Set(otherPaths);
  return targetPaths.every((p) => otherSet.has(p));
}

/** Deterministic backstop rule: another active workflow with overlapping trigger, superset path scope, and identical command/action. */
export function detectWorkflowBackstops(target: ParsedWorkflow, allWorkflows: ParsedWorkflow[]): string[] {
  const targetCmds = new Set(extractNormalizedCommands(target));
  if (targetCmds.size === 0) return [];
  const backstops: string[] = [];
  for (const other of allWorkflows) {
    if (other.file === target.file) continue;
    const sharedTriggers = target.triggerNames.filter((t) => other.triggerNames.includes(t));
    if (sharedTriggers.length === 0) continue;
    const pathCovered = sharedTriggers.some((ev) =>
      coversPathScope(extractTriggerPaths(other, ev), extractTriggerPaths(target, ev)),
    );
    if (!pathCovered) continue;
    const otherCmds = extractNormalizedCommands(other);
    const overlap = otherCmds.filter((c) => targetCmds.has(c));
    if (overlap.length > 0 && overlap.length === targetCmds.size) {
      backstops.push(other.file + ' (triggers: ' + sharedTriggers.join(',') + '; identical check commands)');
    }
  }
  return backstops.sort(compareAscii);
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
      action: {
        ...candidate.action,
        disposition: 'keep_unknown',
        lock_reason:
          candidate.harm.tier === 'unknown'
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
    ? 'git restore --source=' + auditedSha.slice(0, 12) + ' -- ' + targetPath
    : 'Restore the backed-up copy of ' + targetPath + ' before committing';
  return {
    focused_check: focusedCheck,
    check_provenance: checkProvenance,
    pre_commit_rollback: preCommit,
    post_commit_rollback: 'Commit the change alone, then run git revert COMMIT_SHA',
    ...(isWorkflow
      ? {
          branch_protection_note:
            'Check repository branch-protection/ruleset required status checks and .gstack/ship-policy.json before removing or renaming any workflow job; git revert alone does not update GitHub branch protection.',
        }
      : {}),
  };
}

function buildStaticCiCandidates(ev: CollectedEvidence): Candidate[] {
  const out: Candidate[] = [];
  for (const f of ev.staticFindings) {
    if (f.status !== 'open' || !STRUCTURAL_ZERO_HARM_CI_IDS.has(f.id)) continue;
    const wf = ev.worktree.workflows.find((w) => w.file === f.file);
    const live = ev.liveCi.workflowStats[f.file];
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[f.file] ?? 0) : null;
    const estUsd = f.estimated_delta_usd ?? f.savings_usd ?? (live ? live.estimatedUsd : null);
    const estMin = f.estimated_delta_runner_min ?? f.savings_minutes ?? (live ? live.avoidableWasteMinutes : null);
    const costProv: Provenance = live ? 'measured' : 'structural_zero_harm';
    const billing = live
      ? (live.isPaidOnRepo ? 'paid_runner' : live.isStandardFreeOnPublic ? 'public_free' : 'unknown')
      : 'unknown (run --live for runner billing)';
    const disp: Disposition = f.id === 'CI-06' || f.id === 'CI-10' || f.id === 'CI-14' ? 'narrow' : 'make_advisory';
    const costBits: string[] = [];
    if (estUsd !== null) costBits.push('$' + estUsd.toFixed(2) + ' (' + billing + ')');
    if (estMin !== null && estMin > 0) costBits.push(estMin.toFixed(1) + ' runner min');
    if (costBits.length === 0) costBits.push('structural CI overhead (' + f.id + '; exact minutes/USD unknown offline)');
    if (churn !== null && churn > 0) costBits.push(churn + ' git edits in window');

    const cand: Candidate = {
      id: 'ci-static:' + f.fingerprint,
      title: f.title + ' (' + f.id + ')',
      surface: 'ci_workflow',
      bucket: 'safe_to_simplify',
      evidence_kind: 'structural_zero_harm',
      cost: {
        provenance: costProv,
        estimated_usd: estUsd,
        billing_basis: billing,
        machine_minutes: estMin,
        human_delay_minutes: null,
        always_on_tokens: null,
        churn_commits: churn,
        summary: costBits.join('; '),
      },
      harm: {
        tier: 'tier2_reversible',
        failure_class: 'flow_efficiency',
        catch_signal: 'structural_zero_harm',
        backstops: ['zero safety coverage removed (' + f.id + ' optimizes execution without dropping assertions)'],
        summary: 'Removes redundant runner overhead only; preserves every test and security assertion in ' + (wf?.file ?? f.file) + '.',
      },
      action: {
        disposition: disp,
        target: f.file + (f.line ? ':' + f.line : ''),
        recipe: f.recommendation,
      },
      reversal: buildReversal(
        f.file,
        ev.git.auditedSha,
        'gstack-ci-audit static --root . && actionlint ' + f.file,
        'suggested_check',
        true,
      ),
    };
    out.push(enforceSafetyLocks(cand));
  }
  return out;
}

function buildWorkflowAuditCandidates(ev: CollectedEvidence): Candidate[] {
  const out: Candidate[] = [];
  for (const wf of ev.worktree.workflows) {
    const harmCls = classifyWorkflowHarm(wf);
    const backstops = detectWorkflowBackstops(wf, ev.worktree.workflows);
    const live: LiveWorkflowCatchStats | undefined = ev.liveCi.workflowStats[wf.file];
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[wf.file] ?? 0) : null;
    const isTestHeavy = Object.values(wf.jobs).some((j) => TEST_JOB_RE.test(j.id + ' ' + (j.name ?? '')));
    const isPureLint = Object.values(wf.jobs).length > 0 && Object.values(wf.jobs).every((j) =>
      !j.uses && j.steps.some((s) => s.run && LINT_CMD_RE.test(s.run)),
    );

    // Determine catch signal & evidence kind honestly
    let catchSignal: CatchSignal = 'unknown';
    let evidenceKind: Candidate['evidence_kind'] = 'unknown';
    if (live && live.totalRuns > 0) {
      evidenceKind = 'measured';
      if (live.suspectedCatches > 0) catchSignal = 'suspected_catch_unverified';
      else if (live.sameShaFlakes > 0) catchSignal = 'flake_same_sha';
      else catchSignal = 'unknown';
    }

    // Only emit a candidate if protected, duplicated, slow/expensive live, or high churn
    const isNotable = harmCls.tier === 'tier1_irreversible'
      || backstops.length > 0
      || (live !== undefined && (live.avoidableWasteMinutes >= 5 || live.totalMinutes >= 15 || live.estimatedUsd >= 0.5))
      || (churn !== null && churn >= 4);
    if (!isNotable) continue;

    // Exact duplicate non-Tier-1 workflow is structural zero-harm; slow test workflow delegates to /test-audit
    let tier: HarmTier = harmCls.tier;
    let failureClass: FailureClass = harmCls.failureClass;
    let disposition: Disposition = 'keep_unknown';
    let recipe = 'Collect live CI catch history with `gstack-complexity-killer --live` before simplifying.';

    if (harmCls.tier !== 'tier1_irreversible' && backstops.length > 0 && isPureLint) {
      tier = 'tier2_reversible';
      failureClass = 'flow_efficiency';
      evidenceKind = 'structural_zero_harm';
      catchSignal = 'structural_zero_harm';
      disposition = 'remove';
      recipe = 'Remove duplicate workflow ' + wf.file + ' (already covered identically by ' + backstops[0] + ').';
    } else if (harmCls.tier !== 'tier1_irreversible' && isTestHeavy && live && live.topSlowJobMinutes >= 10) {
      tier = 'tier2_reversible';
      failureClass = 'flow_efficiency';
      disposition = 'delegate_test_audit';
      recipe = 'Slow test job "' + (live.topSlowJobName ?? 'test') + '" (' + live.topSlowJobMinutes + ' min): run /test-audit (`bin/gstack-test-knockout`) to prune low-value or duplicate tests rather than deleting the workflow.';
    }

    const billing = live
      ? (live.isPaidOnRepo ? 'paid_runner' : live.isStandardFreeOnPublic ? 'public_free' : 'unknown')
      : 'unknown (offline)';
    const costParts: string[] = [];
    if (live) {
      costParts.push('$' + live.estimatedUsd.toFixed(2) + ' (' + billing + ')');
      costParts.push(live.totalMinutes.toFixed(1) + ' total min (' + live.avoidableWasteMinutes.toFixed(1) + ' min avoidable retry/cancel)');
      if (live.sameShaFlakes > 0) costParts.push(live.sameShaFlakes + ' same-SHA flake reruns');
    } else {
      costParts.push('CI runtime minutes/USD unknown (offline)');
    }
    if (churn !== null && churn > 0) costParts.push(churn + ' git edits in window');

    const cand: Candidate = {
      id: 'workflow:' + wf.file,
      title: (wf.name ? wf.name + ' (' + wf.file + ')' : wf.file),
      surface: 'ci_workflow',
      bucket: 'needs_evidence',
      evidence_kind: evidenceKind,
      cost: {
        provenance: live ? 'measured' : churn !== null ? 'estimated' : 'unknown',
        estimated_usd: live ? Math.round(live.estimatedUsd * 100) / 100 : null,
        billing_basis: billing,
        machine_minutes: live ? Math.round(live.totalMinutes * 10) / 10 : null,
        human_delay_minutes: null,
        always_on_tokens: null,
        churn_commits: churn,
        summary: costParts.join('; '),
      },
      harm: {
        tier,
        failure_class: failureClass,
        catch_signal: catchSignal,
        backstops,
        summary: harmCls.reasons.join('; ') + (live ? ' (observed: ' + live.suspectedCatches + ' suspected catches, ' + live.sameShaFlakes + ' same-SHA flakes).' : '.'),
      },
      action: { disposition, target: wf.file, recipe },
      reversal: buildReversal(
        wf.file,
        ev.git.auditedSha,
        isTestHeavy ? 'Run /test-audit or the workflow test command locally before modifying' : 'gstack-ci-audit static --root . && actionlint ' + wf.file,
        'suggested_check',
        true,
      ),
    };
    out.push(enforceSafetyLocks(cand));
  }
  return out;
}

function buildProseCandidates(ev: CollectedEvidence): Candidate[] {
  if (!ev.prose) return [];
  const out: Candidate[] = [];
  for (let i = 0; i < ev.prose.findings.length; i++) {
    const f = ev.prose.findings[i]!;
    const isStructural = STRUCTURAL_ZERO_HARM_PROSE_CODES.has(f.code);
    const isUnbackedInv = f.code === 'PROSE_ONLY_INVARIANT';
    if (!isStructural && !isUnbackedInv) continue;
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[f.file] ?? 0) : null;
    const tokens = f.wastedTokens ?? null;
    const targetPath = f.sourceFile ?? f.file;
    const cand: Candidate = {
      id: 'prose:' + f.code + ':' + f.file + ':' + (f.line ?? i),
      title: f.code + ' in ' + f.file + (f.line ? ':' + f.line : ''),
      surface: 'agent_prose',
      bucket: isStructural ? 'safe_to_simplify' : 'needs_evidence',
      evidence_kind: isStructural ? 'structural_zero_harm' : 'unknown',
      cost: {
        provenance: tokens !== null ? 'measured' : isStructural ? 'structural_zero_harm' : 'estimated',
        estimated_usd: null,
        billing_basis: 'agent_context_tokens (TOKEN_DIVISOR=' + ev.prose.tokenDivisor + ')',
        machine_minutes: null,
        human_delay_minutes: null,
        always_on_tokens: tokens,
        churn_commits: churn,
        summary: (tokens !== null ? '~' + tokens + ' always-on tokens/turn' : 'always-on prose overhead') + (churn ? '; ' + churn + ' edits in window' : ''),
      },
      harm: {
        tier: isStructural ? 'tier2_reversible' : 'unknown',
        failure_class: isStructural ? 'flow_efficiency' : 'unproven_or_unknown',
        catch_signal: isStructural ? 'structural_zero_harm' : 'unknown',
        backstops: isStructural
          ? [f.relatedFile ? 'canonical copy in ' + f.relatedFile : 'deterministic prose-bill check (' + f.code + ')']
          : [],
        summary: f.message,
      },
      action: {
        disposition: isStructural ? (f.code === 'DUPLICATE_HOST_PROSE' || f.code === 'DUPLICATE_BLOCK' ? 'merge' : 'narrow') : 'keep_unknown',
        target: targetPath + (f.sourceLine ? ':' + f.sourceLine : f.line ? ':' + f.line : ''),
        recipe: f.suggestion,
      },
      reversal: buildReversal(
        targetPath,
        ev.git.auditedSha,
        'gstack-prose-bill --repo .',
        'suggested_check',
        false,
      ),
    };
    out.push(enforceSafetyLocks(cand));
  }
  return out;
}

function buildHookAndReviewCandidates(ev: CollectedEvidence): Candidate[] {
  const out: Candidate[] = [];
  for (const hook of ev.hooks) {
    const isTier1 = TIER1_PATTERNS.some((p) => p.re.test(hook.relPath + '\n' + hook.content));
    const churn = ev.git.provenance === 'measured' ? (ev.git.churnByPath[hook.relPath] ?? 0) : null;
    if (!isTier1 && (churn === null || churn < 3) && hook.bytes < 2048) continue;
    const cand: Candidate = {
      id: 'hook:' + hook.relPath,
      title: 'Git hook ' + hook.relPath,
      surface: 'git_hook',
      bucket: isTier1 ? 'protected' : 'needs_evidence',
      evidence_kind: 'unknown',
      cost: {
        provenance: churn !== null ? 'measured' : 'unknown',
        estimated_usd: null,
        billing_basis: 'local_commit_hook',
        machine_minutes: null,
        human_delay_minutes: null,
        always_on_tokens: null,
        churn_commits: churn,
        summary: hook.bytes + ' B hook script' + (churn !== null ? '; ' + churn + ' edits in window' : '; git churn unknown'),
      },
      harm: {
        tier: isTier1 ? 'tier1_irreversible' : 'unknown',
        failure_class: isTier1 ? 'secret_pii_leak' : 'unproven_or_unknown',
        catch_signal: 'unknown',
        backstops: [],
        summary: isTier1
          ? 'Local pre-commit/pre-push hook enforces a Tier-1 safety or secret check.'
          : 'Hook catch history is unmeasured locally (unknown != harmless).',
      },
      action: {
        disposition: isTier1 ? 'keep_protected' : 'keep_unknown',
        target: hook.relPath,
        recipe: isTier1 ? 'Keep protected.' : 'Measure hook catch rate and confirm CI backstop before removing.',
      },
      reversal: buildReversal(hook.relPath, ev.git.auditedSha, 'Run ' + hook.relPath + ' on a test commit', 'suggested_check', false),
    };
    out.push(enforceSafetyLocks(cand));
  }

  if (ev.reviews.available && (ev.reviews.stoppedPasses > 0 || ev.reviews.multiRoundBranchCount > 0)) {
    const cand: Candidate = {
      id: 'review:local-review-churn',
      title: 'Recurring local review stops and multi-round churn',
      surface: 'review_process',
      bucket: 'needs_evidence',
      evidence_kind: 'measured',
      cost: {
        provenance: 'measured',
        estimated_usd: null,
        billing_basis: 'local_review_logs',
        machine_minutes: null,
        human_delay_minutes: ev.reviews.stoppedPasses * 15 + ev.reviews.multiRoundBranchCount * 10,
        always_on_tokens: null,
        churn_commits: null,
        summary: ev.reviews.reviewPassCount + ' passes, ' + ev.reviews.multiRoundBranchCount + ' multi-round branches, ' + ev.reviews.stoppedPasses + ' stopped passes, ' + ev.reviews.zeroFindingSpecialistPasses + ' zero-finding passes',
      },
      harm: {
        tier: 'unknown',
        failure_class: 'review_integrity',
        catch_signal: 'unknown',
        backstops: [],
        summary: 'Local review logs show recurring stops/rounds; verify whether stopped findings prevented real defects before relaxing any review check.',
      },
      action: {
        disposition: 'keep_unknown',
        target: 'local review logs (' + (ev.reviews.slug ?? 'repo') + ')',
        recipe: 'Inspect recurring stopped review findings before narrowing any checklist rule.',
      },
      reversal: buildReversal('review-policy', ev.git.auditedSha, 'Verify review catches on prior bug-fix diffs before editing review prompts', 'suggested_check', false),
    };
    out.push(enforceSafetyLocks(cand));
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

export function analyzeEvidence(
  ev: CollectedEvidence,
  opts: ComplexityKillerOptions,
): ComplexityKillerReport {
  const all = [
    ...buildStaticCiCandidates(ev),
    ...buildWorkflowAuditCandidates(ev),
    ...buildProseCandidates(ev),
    ...buildHookAndReviewCandidates(ev),
  ];

  // Deduplicate by id deterministically
  const seen = new Set<string>();
  const unique: Candidate[] = [];
  for (const c of all) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    unique.push(c);
  }

  const byBucket = (bucket: CandidateBucket): Candidate[] =>
    unique.filter((c) => c.bucket === bucket).sort(compareCandidates);

  const safeAll = byBucket('safe_to_simplify');
  const unknownAll = byBucket('needs_evidence');
  const protectedAll = byBucket('protected');

  const warnings: string[] = [];
  if (ev.git.shallow) warnings.push('Shallow git clone detected: git churn and origin history marked unknown (fix: git fetch --unshallow).');
  if (ev.liveCi.truncated) warnings.push('Live GitHub CI collection hit bounds (' + ev.liveCi.truncationFlags.join(', ') + '): runtime metrics are lower bounds.');
  if (ev.worktree.workflowsFailed.length > 0) warnings.push(ev.worktree.workflowsFailed.length + ' workflow file(s) failed YAML parsing.');

  const coverage: ComplexityKillerReport['coverage'] =
    ev.liveCi.mode === 'offline'
      ? 'offline'
      : ev.liveCi.truncated || ev.git.shallow || ev.worktree.workflowsFailed.length > 0
        ? 'partial'
        : 'exact';

  return {
    schema_version: COMPLEXITY_KILLER_SCHEMA_VERSION,
    generated_at: ev.today + 'T00:00:00Z',
    repo_root: ev.repoRoot,
    audited_sha: ev.git.auditedSha,
    mode: ev.mode,
    coverage,
    data_sources: ev.sources,
    ranking_policy: {
      unit_separation: 'strict_lexicographic_no_mixed_sums',
      keys: [...RANKING_KEYS],
    },
    headline: safeAll[0] ?? null,
    buckets: {
      safe_to_simplify: safeAll.slice(0, opts.top),
      needs_evidence: unknownAll.slice(0, opts.top),
      protected: protectedAll.slice(0, opts.top),
    },
    totals: {
      safe_to_simplify: safeAll.length,
      needs_evidence: unknownAll.length,
      protected: protectedAll.length,
      total_candidates: unique.length,
    },
    warnings,
  };
}
