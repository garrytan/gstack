/**
 * autoplan-prior-art — deterministic prior-art-first classification, dual-ceiling
 * research budget enforcement, live-status verification checks, and attribution
 * validation for /autoplan (interactive and unattended).
 *
 * Operational callers:
 * - bin/gstack-autoplan (`classify`, `prior-art`)
 * - lib/autoplan-prior-art-cli.ts (`prior-art init|record|pass|check|status`, Markdown plan inspection)
 * - lib/autoplan-run.ts (`initRun`, `openPhase`, `nextStep`)
 * - lib/autoplan-prompts.ts (`writePrompts`)
 */
import type { CrossfirePlan } from './autoplan-crossfire';
import { stripOfferedOutcome } from './autoplan-offered-outcome';
import { formatCrossfirePlanLine, hasUnnegatedMatch, stripPlanBoilerplate, stripPriorArtSection } from './autoplan-crossfire';
import type { Scope } from './autoplan-prompts';

export type PriorArtTier = 'skip' | 'standard' | 'deep';
export type PriorArtCeremony = 'none' | 'compact' | 'full';

export interface PriorArtCeilings {
  max_cited_sources: number;
  max_tool_calls: number;
  max_searches: number;
  max_wall_clock_min: number;
  max_passes: number;
}

export interface PriorArtPlan {
  required: boolean;
  tier: PriorArtTier;
  ceremony: PriorArtCeremony;
  reason: string;
  ceilings: PriorArtCeilings;
  novelty_signals: string[];
  mechanical_skip: boolean;
  ui_independent: true;
}

export const PRIOR_ART_CEILINGS: Record<PriorArtTier, PriorArtCeilings> = {
  skip: { max_cited_sources: 0, max_tool_calls: 0, max_searches: 0, max_wall_clock_min: 0, max_passes: 0 },
  standard: { max_cited_sources: 6, max_tool_calls: 10, max_searches: 3, max_wall_clock_min: 5, max_passes: 3 },
  deep: { max_cited_sources: 12, max_tool_calls: 20, max_searches: 5, max_wall_clock_min: 10, max_passes: 5 },
};

const MECHANICAL_SMALL_RE = /\b(?:bulk\s+rename|rename\s+(?:helper|function|symbol|file|variable|class|method)|mechanical(?:\s+(?:rename|refactor|migration|edit|change))?|move\s+file|typo|copy\s+edit|formatting|lint\s+fix|bump\s+version|codemod)\b/i;

const MULTI_SUBSYSTEM_RE = /\b(?:new\s+(?:service|subsystem|architecture|protocol|storage\s+engine|control\s+plane)|cross-cutting|multi-phase\s+rollout|public\s+api\s+redesign)\b/i;

const NOVELTY_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['new_capability', /\b(?:add|build|introduce|implement|design|create)\s+(?:a\s+|an\s+|new\s+)?(?:[\w-]+\s+){0,3}(?:feature|capability|workflow|engine|worker|pipeline|daemon|command|subcommand|flag|format|exporter|importer|scheduler|webhook|plugin|connector|adapter|provider|integration|endpoint|route|protocol|schema|index|cache|queue|policy|evaluator|detector|classifier)\b/i],
  ['external_dependency', /\b(?:integrat(?:e|ion)|third[- ]party|open[- ]source|oss|(?:external|new|third[- ]party|upstream|npm|pypi|rust|go)\s+(?:library|package|dependency|spec(?:ification)?)|sdk|rfc\s*\d+|ietf|w3c|standard\s+(?:protocol|format|spec)|oauth|oidc|sarif|opentelemetry|otel|webhook)\b/i],
  ['architecture_choice', /\b(?:architect(?:ure|ural)|build\s+vs\.?\s+(?:buy|reuse)|reuse\s+vs\.?\s+build|trade[- ]?off|design\s+(?:doc|proposal|choice)|new\s+data\s+model|state\s+machine)\b/i],
];

function extractFileCount(crossfire: CrossfirePlan, explicit?: number): number {
  let maxCount = typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0 ? explicit : 0;
  for (const s of crossfire.scale_signals) {
    const m = /^(?:diff_files|plan_files)=(\d+)$/.exec(s);
    if (m) maxCount = Math.max(maxCount, Number(m[1]));
  }
  return maxCount;
}

export interface ClassifyPriorArtInput {
  kind?: 'fix' | 'feature';
  scope: Scope;
  crossfire: CrossfirePlan;
  planText: string;
  filesCount?: number;
}

export function classifyPriorArtNeed(inp: ClassifyPriorArtInput): PriorArtPlan {
  const mk = (tier: PriorArtTier, reason: string, novelty: string[] = [], mechanicalSkip = false): PriorArtPlan => ({
    required: tier !== 'skip',
    tier,
    ceremony: tier === 'skip' ? 'none' : tier === 'standard' ? 'compact' : 'full',
    reason,
    ceilings: { ...PRIOR_ART_CEILINGS[tier] },
    novelty_signals: novelty,
    mechanical_skip: mechanicalSkip,
    ui_independent: true,
  });

  if (inp.kind === 'fix') return mk('skip', 'bug_fix');
  if (inp.scope.docs_only && inp.crossfire.size_risk !== 'high_risk_irreversible') return mk('skip', 'docs_only');

  const clean = stripOfferedOutcome(stripPriorArtSection(stripPlanBoilerplate(inp.planText)));
  const filesCount = extractFileCount(inp.crossfire, inp.filesCount);
  const noRisk = inp.crossfire.risk_signals.length === 0;
  const novelty = NOVELTY_PATTERNS.filter(([, re]) => hasUnnegatedMatch(clean, re, true)).map(([id]) => id);

  if (inp.crossfire.size_risk === 'high_risk_irreversible') return mk('deep', 'high_risk_irreversible', novelty);
  if (hasUnnegatedMatch(clean, MULTI_SUBSYSTEM_RE, true)) return mk('deep', 'multi_subsystem', novelty);

  const isMechanical = inp.crossfire.scale_signals.includes('mechanical_migration_cue') || hasUnnegatedMatch(clean, MECHANICAL_SMALL_RE, true);
  if (noRisk && isMechanical && filesCount <= 5 && novelty.length === 0) return mk('skip', 'mechanical_small_no_risk', [], true);
  if (noRisk && inp.crossfire.size_risk === 'large_narrow' && inp.crossfire.ambition === 'narrow' && isMechanical && novelty.length === 0) {
    return mk('skip', 'narrow_mechanical', [], true);
  }
  if (novelty.length > 0) return mk('standard', 'substantive_new_feature', novelty);
  if (noRisk && inp.crossfire.size_risk === 'small_reversible') return mk('skip', 'small_reversible');
  if (filesCount > 5) return mk('standard', 'multi_file_feature');
  return mk('skip', 'no_novelty_signals');
}

export function formatPriorArtLine(plan: PriorArtPlan): string {
  const c = plan.ceilings;
  return `PRIOR_ART: required=${plan.required ? 'yes' : 'no'} tier=${plan.tier} sources<=${c.max_cited_sources} calls<=${c.max_tool_calls} searches<=${c.max_searches} wall_min<=${c.max_wall_clock_min} ceremony=${plan.ceremony} reason=${plan.reason}`;
}

export function formatClassifyPayload(
  crossfire: CrossfirePlan,
  priorArt: PriorArtPlan,
): { lines: string[]; payload: Record<string, unknown> } {
  const line = formatCrossfirePlanLine(crossfire);
  const priorArtLine = formatPriorArtLine(priorArt);
  return {
    lines: [line, priorArtLine],
    payload: { crossfire, line, prior_art: priorArt, prior_art_line: priorArtLine },
  };
}

// ---------------------------------------------------------------------------
// Executable Research Budget Enforcer (persisted via prior-art.json & run.json)
// ---------------------------------------------------------------------------
export type ResearchCallKind = 'search' | 'verification' | 'substantive';
export type PriorArtStopReason =
  | 'decision_invariant'
  | 'source_ceiling'
  | 'call_ceiling'
  | 'search_ceiling'
  | 'wall_clock_ceiling'
  | 'pass_ceiling';

export interface ResearchCallInput {
  kind: ResearchCallKind;
  ok: boolean;
  httpStatus?: number;
  sourceId?: string;
  decisionChanging?: boolean;
  openFork?: string;
  nowMs?: number;
}

export interface ResearchCallDecision {
  allowed: boolean;
  terminated: boolean;
  stop_reason?: PriorArtStopReason;
  escalate_open_forks_to_gate: boolean;
}

const TIER_RANK: Record<PriorArtTier, number> = { skip: 0, standard: 1, deep: 2 };

/** Escalation-only tier merge: revisions may promote skip->standard->deep, never silently downgrade. */
export function escalatePriorArtPlan(existing: PriorArtPlan | undefined, candidate: PriorArtPlan): PriorArtPlan {
  if (!existing || TIER_RANK[candidate.tier] >= TIER_RANK[existing.tier]) return candidate;
  return {
    ...existing,
    novelty_signals: [...new Set([...existing.novelty_signals, ...candidate.novelty_signals])],
  };
}

export interface PriorArtBudgetSummary {
  tier: PriorArtTier;
  ceilings: PriorArtCeilings;
  passes: number;
  calls: { search: number; verification: number; substantive: number; failed: number; total: number };
  cited_sources: { total: number; decision_changing: number; confirming_only: number };
  elapsed_ms: number;
  terminated: boolean;
  stop_reason?: PriorArtStopReason;
  invariance_log: string[];
  gate_forks_d: string[];
}

export interface PriorArtBudgetSnapshot {
  schema_version: 1;
  tier: PriorArtTier;
  ceilings: PriorArtCeilings;
  started_at_ms: number;
  last_at_ms: number;
  passes: number;
  calls: { search: number; verification: number; substantive: number; failed: number; total: number };
  cited_sources: Array<[string, boolean]>;
  terminated: boolean;
  stop_reason?: PriorArtStopReason;
  invariance_log: string[];
  open_forks: string[];
}

export class PriorArtBudgetTracker {
  readonly ceilings: PriorArtCeilings;
  private startedAtMs: number;
  private lastAtMs: number;
  private readonly clock: () => number;
  private passes = 0;
  private calls = { search: 0, verification: 0, substantive: 0, failed: 0, total: 0 };
  private citedSources = new Map<string, boolean>();
  private terminated = false;
  private stopReason?: PriorArtStopReason;
  private invarianceLog: string[] = [];
  private openForks = new Set<string>();

  constructor(readonly tier: PriorArtTier, opts: { nowMs?: () => number; ceilings?: PriorArtCeilings } = {}) {
    this.ceilings = { ...(opts.ceilings ?? PRIOR_ART_CEILINGS[tier]) };
    this.clock = opts.nowMs ?? (() => Date.now());
    this.startedAtMs = this.clock();
    this.lastAtMs = this.startedAtMs;
    if (tier === 'skip') {
      this.terminated = true;
      this.stopReason = 'decision_invariant';
    }
  }

  static fromSnapshot(snap: PriorArtBudgetSnapshot, nowMs?: () => number): PriorArtBudgetTracker {
    const tracker = new PriorArtBudgetTracker(snap.tier, { nowMs, ceilings: snap.ceilings });
    tracker.startedAtMs = snap.started_at_ms;
    tracker.lastAtMs = snap.last_at_ms;
    tracker.passes = snap.passes;
    tracker.calls = { ...snap.calls };
    tracker.citedSources = new Map(snap.cited_sources);
    tracker.terminated = snap.terminated;
    tracker.stopReason = snap.stop_reason;
    tracker.invarianceLog = [...snap.invariance_log];
    tracker.openForks = new Set(snap.open_forks);
    return tracker;
  }

  private effectiveNow(nowMs: number): number {
    return Math.max(this.startedAtMs, this.lastAtMs, Number.isFinite(nowMs) ? nowMs : this.lastAtMs);
  }

  private trackFork(openFork?: string): void {
    if (typeof openFork !== 'string') return;
    const clean = openFork.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 200);
    if (clean) this.openForks.add(clean);
  }

  toSnapshot(nowMs: number = this.lastAtMs): PriorArtBudgetSnapshot {
    const effNow = this.effectiveNow(nowMs);
    return {
      schema_version: 1,
      tier: this.tier,
      ceilings: { ...this.ceilings },
      started_at_ms: this.startedAtMs,
      last_at_ms: effNow,
      passes: this.passes,
      calls: { ...this.calls },
      cited_sources: [...this.citedSources.entries()],
      terminated: this.terminated,
      ...(this.stopReason ? { stop_reason: this.stopReason } : {}),
      invariance_log: [...this.invarianceLog],
      open_forks: [...this.openForks],
    };
  }

  private checkCeilings(nowMs: number, openFork?: string): PriorArtStopReason | undefined {
    const effNow = this.effectiveNow(nowMs);
    this.lastAtMs = effNow;
    const elapsedMs = Math.max(0, effNow - this.startedAtMs);
    if (elapsedMs >= this.ceilings.max_wall_clock_min * 60_000) return this.halt('wall_clock_ceiling', openFork);
    if (this.calls.total >= this.ceilings.max_tool_calls) return this.halt('call_ceiling', openFork);
    if (this.citedSources.size >= this.ceilings.max_cited_sources) return this.halt('source_ceiling', openFork);
    return undefined;
  }

  private halt(reason: PriorArtStopReason, openFork?: string): PriorArtStopReason {
    this.terminated = true;
    if (!this.stopReason || this.stopReason === 'search_ceiling') this.stopReason = reason;
    this.trackFork(openFork);
    return this.stopReason;
  }

  canRun(kind: ResearchCallKind, nowMs: number = this.clock(), openFork?: string): ResearchCallDecision {
    const effNow = this.effectiveNow(nowMs);
    this.lastAtMs = effNow;
    if (this.terminated) {
      if (this.stopReason !== 'decision_invariant') this.trackFork(openFork);
      return { allowed: false, terminated: true, stop_reason: this.stopReason, escalate_open_forks_to_gate: this.stopReason !== 'decision_invariant' && this.openForks.size > 0 };
    }
    this.trackFork(openFork);
    const elapsedMs = Math.max(0, effNow - this.startedAtMs);
    if (elapsedMs >= this.ceilings.max_wall_clock_min * 60_000) {
      this.halt('wall_clock_ceiling', openFork);
      return { allowed: false, terminated: true, stop_reason: this.stopReason, escalate_open_forks_to_gate: this.openForks.size > 0 };
    }
    if (this.calls.total >= this.ceilings.max_tool_calls) {
      this.halt('call_ceiling', openFork);
      return { allowed: false, terminated: true, stop_reason: this.stopReason, escalate_open_forks_to_gate: this.openForks.size > 0 };
    }
    if (this.citedSources.size >= this.ceilings.max_cited_sources) {
      this.halt('source_ceiling', openFork);
      return { allowed: false, terminated: true, stop_reason: this.stopReason, escalate_open_forks_to_gate: this.openForks.size > 0 };
    }
    if (kind === 'search' && this.calls.search >= this.ceilings.max_searches) {
      this.stopReason ??= 'search_ceiling';
      return { allowed: false, terminated: false, stop_reason: 'search_ceiling', escalate_open_forks_to_gate: this.openForks.size > 0 };
    }
    return { allowed: true, terminated: false, escalate_open_forks_to_gate: false };
  }

  /** Record any search or fetch attempt (including failed/retried 404/504 calls). */
  recordCall(inp: ResearchCallInput): ResearchCallDecision {
    const effNow = this.effectiveNow(inp.nowMs ?? this.clock());
    const gate = this.canRun(inp.kind, effNow, inp.openFork);
    if (!gate.allowed) return gate;

    this.lastAtMs = effNow;
    this.trackFork(inp.openFork);
    const httpValid = inp.httpStatus === undefined || (inp.httpStatus >= 200 && inp.httpStatus < 300);
    const effectiveOk = inp.ok && httpValid;
    this.calls.total += 1;
    this.calls[inp.kind] += 1;
    if (!effectiveOk) this.calls.failed += 1;

    if (effectiveOk && inp.sourceId?.trim()) {
      const id = inp.sourceId.trim().toLowerCase();
      const prev = this.citedSources.get(id) ?? false;
      this.citedSources.set(id, prev || Boolean(inp.decisionChanging));
    }

    const hit = this.checkCeilings(effNow, inp.openFork);
    return {
      allowed: !hit,
      terminated: Boolean(hit),
      ...(hit ? { stop_reason: hit } : {}),
      escalate_open_forks_to_gate: Boolean(hit) && this.openForks.size > 0,
    };
  }

  /** Per-pass early invariance check: stops immediately at first wouldFlip === false (after checking wall-clock ceiling). */
  recordPassInvariance(inp: { wouldFlip: boolean; rationale: string; openFork?: string; nowMs?: number }): ResearchCallDecision {
    const effNow = this.effectiveNow(inp.nowMs ?? this.clock());
    this.lastAtMs = effNow;
    if (this.terminated) {
      if (this.stopReason !== 'decision_invariant') this.trackFork(inp.openFork);
      return { allowed: false, terminated: true, stop_reason: this.stopReason, escalate_open_forks_to_gate: this.stopReason !== 'decision_invariant' && this.openForks.size > 0 };
    }
    const elapsedMs = Math.max(0, effNow - this.startedAtMs);
    if (elapsedMs >= this.ceilings.max_wall_clock_min * 60_000) {
      this.halt('wall_clock_ceiling', inp.openFork);
      return { allowed: false, terminated: true, stop_reason: this.stopReason, escalate_open_forks_to_gate: this.openForks.size > 0 };
    }
    this.passes += 1;
    this.invarianceLog.push(
      `Invariance check: would another pass flip a disposition, license constraint or architectural fork? ${inp.wouldFlip ? 'yes' : 'no'}, because ${inp.rationale.trim()}`,
    );
    if (!inp.wouldFlip) {
      this.openForks.clear();
      this.halt('decision_invariant');
      return { allowed: false, terminated: true, stop_reason: this.stopReason, escalate_open_forks_to_gate: false };
    }
    this.trackFork(inp.openFork);
    if (this.passes >= this.ceilings.max_passes) {
      this.halt('pass_ceiling', inp.openFork);
      return { allowed: false, terminated: true, stop_reason: this.stopReason, escalate_open_forks_to_gate: this.openForks.size > 0 };
    }
    const hit = this.checkCeilings(effNow, inp.openFork);
    return {
      allowed: !hit,
      terminated: Boolean(hit),
      ...(hit ? { stop_reason: hit } : {}),
      escalate_open_forks_to_gate: Boolean(hit) && this.openForks.size > 0,
    };
  }

  summary(nowMs: number = this.lastAtMs): PriorArtBudgetSummary {
    const effNow = this.effectiveNow(nowMs);
    let decisionChanging = 0;
    let confirmingOnly = 0;
    for (const changed of this.citedSources.values()) {
      if (changed) decisionChanging += 1;
      else confirmingOnly += 1;
    }
    return {
      tier: this.tier,
      ceilings: { ...this.ceilings },
      passes: this.passes,
      calls: { ...this.calls },
      cited_sources: { total: this.citedSources.size, decision_changing: decisionChanging, confirming_only: confirmingOnly },
      elapsed_ms: Math.max(0, effNow - this.startedAtMs),
      terminated: this.terminated,
      ...(this.stopReason ? { stop_reason: this.stopReason } : {}),
      invariance_log: [...this.invarianceLog],
      gate_forks_d: this.stopReason && this.stopReason !== 'decision_invariant' ? [...this.openForks] : [],
    };
  }
}

// ---------------------------------------------------------------------------
// Live-Status Verification & Honest Attribution Validators
// ---------------------------------------------------------------------------
export const DECISION_ORIGINS = [
  'brief/baseline',
  'internal peer/code audit',
  'engineering judgment',
  'external primary source',
] as const;

export interface VerificationRecord {
  candidate: string;
  claimStatus: 'verified_live' | 'unverified' | 'failed_fetch' | 'unmerged_proposal' | 'snippet_only';
  sourceKind: 'pr_or_issue' | 'repo_license' | 'spec_or_doc' | 'search_snippet';
  fetchedUrl?: string;
  httpOk?: boolean;
  citedAsSpec?: boolean;
  apiFields?: {
    state?: string;
    merged?: boolean;
    draft?: boolean;
    closed_at?: string | null;
    default_branch?: string;
    checked_branch?: string;
    license_spdx_id?: string;
  };
}

export interface AttributionRow {
  decision: string;
  changed: boolean;
  origin: string;
  unchangedNote?: string;
  evidence: string;
}

export interface ValidationIssue {
  code: string;
  subject: string;
  detail: string;
}

export interface PriorArtCheckSummary {
  status: 'ok' | 'invalid' | 'missing';
  tier: PriorArtTier;
  verification_records: number;
  attribution_rows: number;
  external_shift_count: number;
  unchanged_count: number;
  surfaced_unverified: string[];
  issues: ValidationIssue[];
}

export function validateVerificationRecords(records: readonly VerificationRecord[]): {
  ok: boolean;
  issues: ValidationIssue[];
  surfacedUnverified: string[];
} {
  const issues: ValidationIssue[] = [];
  const surfacedUnverified: string[] = [];

  for (const r of records) {
    if (r.claimStatus !== 'verified_live') surfacedUnverified.push(`${r.candidate} (${r.claimStatus})`);

    if (r.sourceKind === 'search_snippet' && r.claimStatus === 'verified_live') {
      issues.push({ code: 'SNIPPET_NOT_VERIFIED_LIVE', subject: r.candidate, detail: 'search snippet is a lead only and cannot be labeled verified_live' });
    }
    if (r.claimStatus === 'verified_live' && (!r.fetchedUrl || r.httpOk !== true)) {
      issues.push({ code: 'FAILED_FETCH_CLAIMED_VERIFIED', subject: r.candidate, detail: 'failed or missing fetch cannot be labeled verified_live; keep it visible as failed_fetch/unverified' });
    }
    if (r.sourceKind === 'pr_or_issue') {
      const f = r.apiFields as (VerificationRecord['apiFields'] & { kind?: string }) | undefined;
      const isIssue = Boolean((r.fetchedUrl && /\/issues\/\d+(?:[/?#]|$)/i.test(r.fetchedUrl)) || f?.kind === 'issue');
      const unmergedClosed = f?.state === 'closed' && (isIssue || f.merged !== true);
      const isDraft = f?.draft === true;
      if (r.citedAsSpec && (isIssue || unmergedClosed || isDraft || f?.merged !== true)) {
        issues.push({ code: 'UNMERGED_PROPOSAL_CITED_AS_SPEC', subject: r.candidate, detail: 'closed, draft, or unmerged PR/issue cannot be cited as a spec; cite as unmerged_proposal and anchor on a stable spec' });
      }
      if (r.claimStatus === 'verified_live' && (!f || typeof f.state !== 'string' || (!isIssue && (typeof f.merged !== 'boolean' || typeof f.draft !== 'boolean')) || (f.state === 'open' && f.merged === true))) {
        issues.push({ code: 'MISSING_LIVE_PR_FIELDS', subject: r.candidate, detail: isIssue ? 'verified_live issue requires explicit API fields (state, and closed_at if closed)' : 'verified_live PR requires explicit non-contradictory API fields (state, merged, draft, closed_at)' });
      }
      if (unmergedClosed && r.claimStatus === 'verified_live' && !f?.closed_at) {
        issues.push({ code: 'MISSING_CLOSED_AT', subject: r.candidate, detail: 'closed PR/issue must record exact closed_at date (never confuse created_at with closed_at)' });
      }
    }
    if (r.sourceKind === 'repo_license' && r.claimStatus === 'verified_live') {
      const f = r.apiFields;
      if (!f?.default_branch) {
        issues.push({ code: 'MISSING_DEFAULT_BRANCH', subject: r.candidate, detail: 'verified_live license must record default_branch from repo metadata, never a hard-coded branch' });
      } else if (f.checked_branch && f.checked_branch !== f.default_branch) {
        issues.push({ code: 'NON_DEFAULT_BRANCH_LICENSE', subject: r.candidate, detail: `license checked on ${f.checked_branch}, not default branch ${f.default_branch}` });
      }
      if (!f?.license_spdx_id) {
        issues.push({ code: 'MISSING_SPDX_ID', subject: r.candidate, detail: 'verified_live repo license must record license.spdx_id' });
      }
    }
  }
  return { ok: issues.length === 0, issues, surfacedUnverified };
}

export function validateAttributionTable(opts: {
  rows: readonly AttributionRow[];
  claimedHeadlineExternalShifts?: number;
  isOverlayOnExistingDesign?: boolean;
  disclosedOverlay?: boolean;
}): { ok: boolean; externalShiftCount: number; unchangedCount: number; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  let externalShiftCount = 0;
  let unchangedCount = 0;

  for (const row of opts.rows) {
    const originOk = (DECISION_ORIGINS as readonly string[]).includes(row.origin);
    if (!originOk) {
      issues.push({
        code: 'INVALID_ORIGIN',
        subject: row.decision,
        detail: `origin ${JSON.stringify(row.origin)} must be one of: ${DECISION_ORIGINS.join(', ')}`,
      });
    }
    if (!row.changed) {
      unchangedCount += 1;
      if (!row.unchangedNote || !/unchanged\s*\(justified\)/i.test(row.unchangedNote)) {
        issues.push({
          code: 'MISSING_UNCHANGED_JUSTIFIED',
          subject: row.decision,
          detail: 'confirming-only row must explicitly carry "Unchanged (justified): <why>"',
        });
      }
    } else if (row.origin === 'external primary source') {
      externalShiftCount += 1;
    }
  }

  if (opts.claimedHeadlineExternalShifts !== undefined && opts.claimedHeadlineExternalShifts !== externalShiftCount) {
    issues.push({
      code: 'HEADLINE_COUNT_MISMATCH',
      subject: 'headline',
      detail: `headline claims ${opts.claimedHeadlineExternalShifts} external decision shifts, but table has ${externalShiftCount}`,
    });
  }
  if (opts.isOverlayOnExistingDesign && !opts.disclosedOverlay) {
    issues.push({
      code: 'UNDISCLOSED_OVERLAY',
      subject: 'overlay',
      detail: 'when the design was written before the research, the plan must say so',
    });
  }
  return { ok: issues.length === 0, externalShiftCount, unchangedCount, issues };
}

const STOP_WORDS: Record<PriorArtStopReason, string> = {
  decision_invariant: 'more research would not change a decision', source_ceiling: 'sources read', call_ceiling: 'tool calls', search_ceiling: 'searches', wall_clock_ceiling: 'time', pass_ceiling: 'passes',
};
export const stopReason = (rt: PriorArtBudgetSummary): string => rt.stop_reason ? STOP_WORDS[rt.stop_reason] : 'limit reached';

const LICENSE_GAP = 'its license was not properly checked';
const STATE_GAP = 'the plan does not record whether it is open, merged or closed';
const ISSUE_WORDS: Record<string, string> = {
  SNIPPET_NOT_VERIFIED_LIVE: 'only a search result was seen, but the plan calls it checked',
  FAILED_FETCH_CLAIMED_VERIFIED: 'the page did not load, but the plan calls it checked',
  UNMERGED_PROPOSAL_CITED_AS_SPEC: 'a proposal nobody has accepted is treated as a settled standard',
  MISSING_LIVE_PR_FIELDS: STATE_GAP, MISSING_CLOSED_AT: STATE_GAP,
  MISSING_DEFAULT_BRANCH: LICENSE_GAP, NON_DEFAULT_BRANCH_LICENSE: LICENSE_GAP, MISSING_SPDX_ID: LICENSE_GAP,
  INVALID_ORIGIN: 'the plan does not say where this decision came from',
  MISSING_UNCHANGED_JUSTIFIED: 'the plan does not say why research left this decision as it was',
};
const WHOLE_SECTION_WORDS: Record<string, string> = {
  HEADLINE_COUNT_MISMATCH: 'the plan says research changed one number of decisions, and its own table shows another',
  UNDISCLOSED_OVERLAY: 'the research was done after the design was written, and the plan does not say so',
};
const UNVERIFIED_WORDS: Record<string, string> = { failed_fetch: 'the page did not load', unmerged_proposal: 'a proposal, not accepted yet', snippet_only: 'only a search result was seen', unverified: 'not checked' };

/** The gaps in a plan's research, in words the owner can act on: with no reviewer to catch them, the approval step says them. */
export function researchGaps(plan: PriorArtPlan | undefined, check: PriorArtCheckSummary | undefined, runtime: PriorArtBudgetSummary | undefined): string[] {
  if (!plan?.required) return [];
  const gaps: string[] = [];
  if (check?.status === 'missing') gaps.push('The plan has no research section. A change like this should say what already exists and why it builds instead of reusing.');
  if (runtime?.stop_reason && runtime.stop_reason !== 'decision_invariant') gaps.push(`Research stopped at its limit (${stopReason(runtime)}), not because the answer was clear.`);
  for (const i of check?.issues ?? []) gaps.push(ISSUE_WORDS[i.code] ? `${i.subject}: ${ISSUE_WORDS[i.code]}.` : `In the research section, ${WHOLE_SECTION_WORDS[i.code] ?? i.detail}.`);
  for (const u of check?.surfaced_unverified ?? []) gaps.push(`${u.replace(/ \((\w+)\)$/, (_m, s: string) => `: ${UNVERIFIED_WORDS[s] ?? s}`)}.`);
  return [...new Set(gaps)];
}

export function priorArtReviewPrompt(
  plan: PriorArtPlan | undefined,
  runtime?: PriorArtBudgetSummary,
  check?: PriorArtCheckSummary,
): string {
  if (!plan || !plan.required) return '';
  const c = plan.ceilings;
  const runtimeLines: string[] = [];
  if (runtime) {
    const rc = runtime.ceilings ?? PRIOR_ART_CEILINGS[runtime.tier];
    runtimeLines.push(
      `Recorded research budget: status=${runtime.terminated ? `terminated(${runtime.stop_reason ?? 'stopped'})` : 'active'} calls=${runtime.calls.total}/${rc.max_tool_calls} (failed=${runtime.calls.failed}) sources=${runtime.cited_sources.total}/${rc.max_cited_sources} elapsed_ms=${runtime.elapsed_ms}.`,
    );
    const safeForks = runtime.stop_reason && runtime.stop_reason !== 'decision_invariant'
      ? runtime.gate_forks_d.map(f => String(f).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 200)).filter(Boolean)
      : [];
    if (safeForks.length) {
      runtimeLines.push(
        `CEILING-INTERRUPTED OPEN FORKS (the approval step asks the owner each one as a d<n> decision, never silently dropped): ${safeForks.join('; ')}.`,
      );
    }
  }
  if (check?.surfaced_unverified.length) {
    runtimeLines.push(
      `SURFACED UNVERIFIED / FAILED SOURCES (keep visible, never treat as verified_live): ${check.surfaced_unverified.join('; ')}.`,
    );
  }
  if (check?.status === 'invalid' && check.issues.length) {
    runtimeLines.push(
      `PRIOR-ART VALIDATION ISSUES DETECTED: ${check.issues.map(i => `${i.code}(${i.subject})`).join('; ')}.`,
    );
  }
  const suffix = runtimeLines.length ? '\n' + runtimeLines.join('\n') : '';

  if (plan.tier === 'standard') {
    return [
      '',
      '',
      `PRIOR-ART GROUNDING CHECK (Standard tier, advisory; ceilings <=${c.max_cited_sources} cited sources, <=${c.max_tool_calls} tool calls, <=${c.max_searches} searches, <=${c.max_wall_clock_min} min):`,
      'Verify the plan includes a compact prior-art block answering Q1-Q5 (Q2 table required only when >=1 external candidate is seriously considered). Flag missing primary evidence, unverified snippets claimed as verified_live, unmerged proposals cited as specs, or missing Origin attribution as advisory findings (never force heavyweight ceremony on small standard features).' + suffix,
    ].join('\n');
  }
  return [
    '',
    '',
    `PRIOR-ART GROUNDING CHECK (Deep tier; ceilings <=${c.max_cited_sources} cited sources, <=${c.max_tool_calls} tool calls, <=${c.max_searches} searches, <=${c.max_wall_clock_min} min — ceilings are never targets; $0 spend does not waive latency/context caps):`,
    '1. Verify Q1 (local reuse ladder + primary OSS/standards/docs/issues; X optional secondary lead only) and Q2 (reuse/adapt/build/skip with verified default-branch license.spdx_id and maintenance cost — skip license fetches for operational SKIPs).',
    '2. Verify Q3 contrary evidence targets the plan\'s chosen post-research direction (not only an unrevised baseline).',
    '3. Verify Q4 includes Origin (`brief/baseline`, `internal peer/code audit`, `engineering judgment`, `external primary source`), marks confirming-only rows `Unchanged (justified)`, and matches headline external shift count to the table.',
    '4. Verify Q5 stop-rule report (passes, calls split search/verification/substantive/failed, cited sources split decision-changing vs confirming-only, per-pass invariance check, any ceiling-interrupted fork routed to Phase 4 `d<n>`).',
    '5. Flag any failed fetch, search snippet, wrong-branch check, or closed/draft/unmerged PR masquerading as `verified_live` or a spec.' + suffix,
  ].join('\n');
}
