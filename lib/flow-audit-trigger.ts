/**
 * Selective handoff-disagreement trigger for engineering review, AutoPlan,
 * simplification, and test-audit.
 *
 * Advisory gate (no new stage, no mandatory report, no new command):
 * Before drawing a handoff trace, require naming all three from source:
 *   1. the changed handoff
 *   2. two actors or paths relying on the same outcome
 *   3. one concrete consequence of disagreement (lost/duplicated work,
 *      wrong permission, incorrect durable result, or external effect)
 *
 * If any of the three cannot be named from source, skip the diagram silently;
 * ordinary inspection stays. Read-only observations and local display caches
 * alone do not qualify.
 */

export const DISAGREEMENT_CONSEQUENCE_KINDS = [
  'lost_or_duplicated_work',
  'wrong_permission',
  'incorrect_durable_result',
  'external_effect',
] as const;

export type DisagreementConsequenceKind = (typeof DISAGREEMENT_CONSEQUENCE_KINDS)[number];
const CONSEQUENCE_KIND_SET = new Set<string>(DISAGREEMENT_CONSEQUENCE_KINDS);

export type FlowAuditCandidateNature =
  | 'handoff'
  | 'read_only_observation'
  | 'local_display_cache'
  | 'comment_only'
  | 'unrelated_changes';

export type FlowAuditMissingElement =
  | 'changed_handoff'
  | 'two_relying_actors'
  | 'disagreement_consequence';

export type FlowAuditDecisionReason =
  | 'all_three_source_elements_present'
  | 'read_only_observation_excluded'
  | 'local_display_cache_excluded'
  | 'comment_only_excluded'
  | 'unrelated_changes_excluded'
  | 'missing_required_elements';

export interface FlowAuditTriggerCandidate {
  changedHandoff?: string | null;
  relyingActors?: readonly string[] | null;
  disagreementConsequence?: {
    kind?: string | null;
    detail?: string | null;
  } | null;
  nature?: FlowAuditCandidateNature;
  /** Set false when evidence is split across unrelated changes that do not share one outcome. */
  cohesiveHandoff?: boolean;
}

export interface FlowAuditDecision {
  trigger: boolean;
  reason: FlowAuditDecisionReason;
  missing: FlowAuditMissingElement[];
}

export const FLOW_AUDIT_TRIGGER_RULE =
  'Before drawing a handoff trace, name all three from source: (1) the changed handoff, (2) two actors or paths relying on the same outcome, and (3) one concrete consequence of disagreement (lost/duplicated work, wrong permission, incorrect durable result, or external effect). If you cannot name all three from source, skip the diagram silently; ordinary inspection stays. Read-only observations and local display caches alone do not qualify.';

export const FLOW_AUDIT_INLINE_GUIDANCE =
  'Alongside normal local inspection, before drawing a handoff trace name all three from source: (1) the changed handoff, (2) two actors or paths relying on the same outcome, and (3) one concrete consequence of disagreement (lost/duplicated work, wrong permission, incorrect durable result, or external effect). If you cannot name all three from source, skip the diagram silently; ordinary inspection stays. Read-only observations and local display caches alone do not qualify. When all three hold, trace one object from source (`file:line`), interrupt at each handoff, check what survives and what resumes, and require executable evidence before deleting safeguards or recovery paths.';

const READ_ONLY_OBSERVATION_RE =
  /(?:shadow[-_ ]?(?:log|telemetry|rows|reads?|convergence|cache)|observational[-_ ]?shadow|telemetry[-_ ]?log|audit[-_ ]?log[-_ ]?rotat|log[-_ ]?rotat|(?:rotate|prune|append|record)[-_ ]?(?:shadow|telemetry|audit|debug)[-_ ]?(?:log|telemetry|row|entry)?|read[-_ ]?only[-_ ]?observ|change[-_ ]?metrics|metrics[-_ ]?snapshot|debug[-_ ]?log)/i;

const LOCAL_DISPLAY_CACHE_RE =
  /\b(?:viewport|deviceScaleFactor|display[-_ ]?cache|local[-_ ]?display|render[-_ ]?cache|scroll[-_ ]?cache|zoom[-_ ]?cache|layout[-_ ]?cache|lastViewport|cachedViewport|setViewport)\b|\bvp\s*=/i;

const COMMENT_PREFIX_RE = /^(?:\/\/|\/\*|\*(?:\s|$)|#(?!!)|<!--)/;
const BARE_SINGLE_IDENTIFIER_RE = /^[A-Za-z_$][\w$.]*$/;

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function evaluateFlowAuditTrigger(candidate: FlowAuditTriggerCandidate): FlowAuditDecision {
  if (candidate.nature === 'read_only_observation') {
    return { trigger: false, reason: 'read_only_observation_excluded', missing: [] };
  }
  if (candidate.nature === 'local_display_cache') {
    return { trigger: false, reason: 'local_display_cache_excluded', missing: [] };
  }
  if (candidate.nature === 'comment_only') {
    return { trigger: false, reason: 'comment_only_excluded', missing: [] };
  }
  if (candidate.nature === 'unrelated_changes' || candidate.cohesiveHandoff === false) {
    return { trigger: false, reason: 'unrelated_changes_excluded', missing: [] };
  }

  const rawHandoff = isNonEmpty(candidate.changedHandoff) ? candidate.changedHandoff.trim() : '';
  if (rawHandoff && COMMENT_PREFIX_RE.test(rawHandoff)) {
    return { trigger: false, reason: 'comment_only_excluded', missing: [] };
  }

  const missing: FlowAuditMissingElement[] = [];
  if (!rawHandoff || BARE_SINGLE_IDENTIFIER_RE.test(rawHandoff)) {
    missing.push('changed_handoff');
  }

  const actors = new Set<string>();
  for (const raw of candidate.relyingActors ?? []) {
    if (isNonEmpty(raw)) actors.add(raw.trim().toLowerCase());
  }
  if (actors.size < 2) missing.push('two_relying_actors');

  const kind = isNonEmpty(candidate.disagreementConsequence?.kind)
    ? candidate.disagreementConsequence!.kind!.trim()
    : '';
  const detail = isNonEmpty(candidate.disagreementConsequence?.detail)
    ? candidate.disagreementConsequence!.detail!.trim()
    : '';
  const identicalToHandoff = Boolean(rawHandoff && detail && rawHandoff.toLowerCase() === detail.toLowerCase());
  if (!CONSEQUENCE_KIND_SET.has(kind) || !detail || BARE_SINGLE_IDENTIFIER_RE.test(detail) || identicalToHandoff) {
    missing.push('disagreement_consequence');
  }

  if (missing.length > 0) {
    return { trigger: false, reason: 'missing_required_elements', missing };
  }

  // Only apply heuristic observation/display-cache exclusions when caller did not explicitly classify nature: 'handoff'.
  if (candidate.nature === undefined) {
    const combined = rawHandoff + ' ' + detail;
    if (READ_ONLY_OBSERVATION_RE.test(combined)) {
      return { trigger: false, reason: 'read_only_observation_excluded', missing: [] };
    }
    if (LOCAL_DISPLAY_CACHE_RE.test(combined)) {
      return { trigger: false, reason: 'local_display_cache_excluded', missing: [] };
    }
  }

  return { trigger: true, reason: 'all_three_source_elements_present', missing: [] };
}
