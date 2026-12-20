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
  | 'local_display_cache';

export type FlowAuditMissingElement =
  | 'changed_handoff'
  | 'two_relying_actors'
  | 'disagreement_consequence';

export type FlowAuditDecisionReason =
  | 'all_three_source_elements_present'
  | 'read_only_observation_excluded'
  | 'local_display_cache_excluded'
  | 'missing_required_elements';

export interface FlowAuditTriggerCandidate {
  changedHandoff?: string | null;
  relyingActors?: readonly string[] | null;
  disagreementConsequence?: {
    kind?: string | null;
    detail?: string | null;
  } | null;
  nature?: FlowAuditCandidateNature;
}

export interface FlowAuditDecision {
  trigger: boolean;
  reason: FlowAuditDecisionReason;
  missing: FlowAuditMissingElement[];
  matchedPaths?: string[];
}

export interface FlowAuditDiffInput {
  changedPaths?: readonly string[];
  diffText?: string;
  changedLines?: readonly string[];
}

export interface FlowAuditGateInput extends FlowAuditDiffInput {
  candidate?: FlowAuditTriggerCandidate;
}

export const FLOW_AUDIT_TRIGGER_RULE =
  'Before drawing a handoff trace, name all three from source: (1) the changed handoff, (2) two actors or paths relying on the same outcome, and (3) one concrete consequence of disagreement (lost/duplicated work, wrong permission, incorrect durable result, or external effect). If you cannot name all three from source, skip the diagram silently; ordinary inspection stays. Read-only observations and local display caches alone do not qualify.';

export const FLOW_AUDIT_INLINE_GUIDANCE =
  'Alongside normal local inspection, before drawing a handoff trace name all three from source: (1) the changed handoff, (2) two actors or paths relying on the same outcome, and (3) one concrete consequence of disagreement (lost/duplicated work, wrong permission, incorrect durable result, or external effect). If you cannot name all three from source, skip the diagram silently; ordinary inspection stays. Read-only observations and local display caches alone do not qualify. When all three hold, trace one object from source (`file:line`), interrupt at each handoff, check what survives and what resumes, and require executable evidence before deleting safeguards or recovery paths.';

const READ_ONLY_OBSERVATION_RE =
  /(?:shadow[-_ ]?(?:log|telemetry|rows|reads?|convergence|cache)|observational[-_ ]?shadow|telemetry[-_ ]?log|audit[-_ ]?log[-_ ]?rotat|log[-_ ]?rotat|(?:rotate|prune|append|record)[-_ ]?(?:shadow|telemetry|audit|debug)[-_ ]?(?:log|telemetry|row|entry)?|read[-_ ]?only[-_ ]?observ|observability|change[-_ ]?metrics|metrics[-_ ]?snapshot|debug[-_ ]?log)/i;

const LOCAL_DISPLAY_CACHE_RE =
  /\b(?:viewport|deviceScaleFactor|display[-_ ]?cache|local[-_ ]?display|render[-_ ]?cache|scroll[-_ ]?cache|zoom[-_ ]?cache|layout[-_ ]?cache|lastViewport|cachedViewport|\bvp\s*=|setViewport)\b/i;

const HANDOFF_BOUNDARY_RE =
  /\b(?:retry|retries|retried|receipt|receipts|ledger|review_binding|start_wtree|reported_tree|eligib(?:le|ility)|supersede[ds]?|voided|lock_release|withGateLock|acquireLock|releaseLock|lease|fenceToken|fence_token|handoff|finalize_queue|unstage|reconcileExternal|writeBranchRoundLedger|pass-manifest|retired_zero_readers|checkpoint|authorize|revoke|permission|WHERE\s+\w+\s*=|trap\s+['"][^'"]*['"]\s+[^\n]*(?:INT|TERM|EXIT))\b/i;

const CONSEQUENCE_SIGNAL_RE =
  /\b(?:mismatch|refusal|refuse|lost|duplicat|double[-_ ]?(?:apply|charge|deduct|spend)|orphan|corrupt|unstage|finalize_queue|lock_release|permission|unauthorized|forbidden|wrong[-_ ]?permission|external[-_ ]?effect|selfStubDeducted|writeBranchRoundLedger|retired_zero_readers|deduct|charge|billing|refund|revoke|delete|renameSync|commit|publish|wedge|deadlock|starvation|stale[-_ ]?(?:write|lease|owner|receipt|result))\b/i;

const ACTOR_FAMILY_PATTERNS: ReadonlyArray<{ family: string; re: RegExp }> = [
  {
    family: 'retry_or_producer',
    re: /\b(?:retry|retries|retried|attempt|rerun|supersede[ds]?|voided|enqueue|dispatch|stage|producer|writer|writeBranchRoundLedger|reconcileExternal|selfStubDeducted)\b/i,
  },
  {
    family: 'receipt_or_verifier',
    re: /\b(?:receipt|receipts|ledger|readLedger|eligib(?:le|ility)|verify|evaluateReviewRun|review_binding|start_wtree|reported_tree|pass-manifest|manifest|consumer|reader)\b/i,
  },
  {
    family: 'lock_or_lease_owner',
    re: /\b(?:lock|lease|fenceToken|fence_token|mutex|withGateLock|gstack_brain_lock|acquire|release)\b/i,
  },
  {
    family: 'signal_or_recovery_path',
    re: /\b(?:trap\s+['"]|SIGINT|SIGTERM|INT\s+TERM|cleanup|rollback|recover|unstage|finalize_queue|abort|cancel|retireCancelled)\b/i,
  },
  {
    family: 'permission_or_auth_gate',
    re: /\b(?:permission|authorize|authz|allow|deny|refusal|policy|trust[-_ ]?boundary|revoke)\b/i,
  },
  {
    family: 'durable_or_external_sink',
    re: /\b(?:writeBranchRoundLedger|pass-manifest|finalize_queue|unstage|webhook|billing|charge|refund|publish|commit|git\s+rm|git\s+reset|WHERE\s+\w+\s*=)\b/i,
  },
];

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

  const missing: FlowAuditMissingElement[] = [];
  const handoff = isNonEmpty(candidate.changedHandoff) ? candidate.changedHandoff.trim() : '';
  if (!handoff) missing.push('changed_handoff');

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
  if (!CONSEQUENCE_KIND_SET.has(kind) || !detail) {
    missing.push('disagreement_consequence');
  }

  const combined = handoff + ' ' + detail;
  const hasRealHandoff = HANDOFF_BOUNDARY_RE.test(combined);
  if (!hasRealHandoff && READ_ONLY_OBSERVATION_RE.test(combined)) {
    return { trigger: false, reason: 'read_only_observation_excluded', missing: [] };
  }
  if (!hasRealHandoff && LOCAL_DISPLAY_CACHE_RE.test(combined)) {
    return { trigger: false, reason: 'local_display_cache_excluded', missing: [] };
  }

  if (missing.length > 0) {
    return { trigger: false, reason: 'missing_required_elements', missing };
  }
  return { trigger: true, reason: 'all_three_source_elements_present', missing: [] };
}

interface FileDiffChunk {
  file: string;
  lines: string[];
}

function splitDiffByFile(diffText: string, fallbackPaths: readonly string[]): FileDiffChunk[] {
  const chunks = new Map<string, string[]>();
  let currentFile = '';
  let inHunk = false;
  let sawGitHeader = false;

  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith('diff --git ')) {
      sawGitHeader = true;
      inHunk = false;
      const m = /^diff --git a\/(.*?) b\/(.*)$/.exec(raw);
      currentFile = m ? m[2]! : '';
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const p = raw.slice(4).trim();
      if (p !== '/dev/null') currentFile = p.replace(/^b\//, '');
      continue;
    }
    if (raw.startsWith('--- ')) continue;
    if (raw.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (sawGitHeader && !inHunk) continue;
    if ((raw.startsWith('+') && !raw.startsWith('+++')) || (raw.startsWith('-') && !raw.startsWith('---'))) {
      const key = currentFile || fallbackPaths[0] || '<diff>';
      const list = chunks.get(key) ?? [];
      list.push(raw.slice(1));
      chunks.set(key, list);
    }
  }

  if (chunks.size === 0 && diffText.trim().length > 0) {
    const key = fallbackPaths[0] || '<diff>';
    chunks.set(key, diffText.split(/\r?\n/));
  }

  return [...chunks.entries()].map(([file, lines]) => ({ file, lines }));
}

function evaluateChunk(file: string, lines: readonly string[]): FlowAuditDecision {
  const text = file + '\n' + lines.join('\n');
  const hasHandoff = HANDOFF_BOUNDARY_RE.test(text);
  const families = new Set<string>();
  for (const { family, re } of ACTOR_FAMILY_PATTERNS) {
    if (re.test(text)) families.add(family);
  }
  const hasConsequence = CONSEQUENCE_SIGNAL_RE.test(text);

  if (hasHandoff && families.size >= 2 && hasConsequence) {
    return {
      trigger: true,
      reason: 'all_three_source_elements_present',
      missing: [],
      matchedPaths: [file],
    };
  }

  if (READ_ONLY_OBSERVATION_RE.test(text) && !hasHandoff) {
    return { trigger: false, reason: 'read_only_observation_excluded', missing: [] };
  }
  if (LOCAL_DISPLAY_CACHE_RE.test(text) && !hasHandoff) {
    return { trigger: false, reason: 'local_display_cache_excluded', missing: [] };
  }

  const missing: FlowAuditMissingElement[] = [];
  if (!hasHandoff) missing.push('changed_handoff');
  if (families.size < 2) missing.push('two_relying_actors');
  if (!hasConsequence) missing.push('disagreement_consequence');
  return { trigger: false, reason: 'missing_required_elements', missing };
}

export function evaluateFlowAuditDiff(input: FlowAuditDiffInput): FlowAuditDecision {
  const paths = [...(input.changedPaths ?? [])].filter(Boolean);
  const chunks: FileDiffChunk[] = input.diffText
    ? splitDiffByFile(input.diffText, paths)
    : input.changedLines?.length
      ? [{ file: paths[0] || '<diff>', lines: [...input.changedLines] }]
      : paths.map((file) => ({ file, lines: [] }));

  if (chunks.length === 0) {
    return {
      trigger: false,
      reason: 'missing_required_elements',
      missing: ['changed_handoff', 'two_relying_actors', 'disagreement_consequence'],
    };
  }

  const matchedPaths: string[] = [];
  let sawReadOnly = false;
  let sawDisplayCache = false;
  for (const chunk of chunks) {
    const decision = evaluateChunk(chunk.file, chunk.lines);
    if (decision.trigger) matchedPaths.push(chunk.file);
    else if (decision.reason === 'read_only_observation_excluded') sawReadOnly = true;
    else if (decision.reason === 'local_display_cache_excluded') sawDisplayCache = true;
  }

  if (matchedPaths.length > 0) {
    return {
      trigger: true,
      reason: 'all_three_source_elements_present',
      missing: [],
      matchedPaths,
    };
  }

  // Also check cross-file handoffs (e.g., producer file + verifier file changed together)
  if (chunks.length > 1) {
    const combinedText = chunks.map((c) => c.file + '\n' + c.lines.join('\n')).join('\n');
    const combined = evaluateChunk(chunks.map((c) => c.file).join(','), [combinedText]);
    if (combined.trigger) {
      return {
        trigger: true,
        reason: 'all_three_source_elements_present',
        missing: [],
        matchedPaths: chunks.map((c) => c.file),
      };
    }
  }

  if (sawReadOnly && !sawDisplayCache) {
    return { trigger: false, reason: 'read_only_observation_excluded', missing: [] };
  }
  if (sawDisplayCache && !sawReadOnly) {
    return { trigger: false, reason: 'local_display_cache_excluded', missing: [] };
  }

  return evaluateChunk(chunks[0]!.file, chunks.flatMap((c) => c.lines));
}

export function evaluateFlowAuditGate(input: FlowAuditGateInput): FlowAuditDecision {
  if (input.candidate) {
    return evaluateFlowAuditTrigger(input.candidate);
  }
  return evaluateFlowAuditDiff(input);
}

/** Extract the embedded unified diff block from a lean autoplan brief, if present. */
export function extractDiffFromLeanBrief(brief: string | undefined): string | null {
  if (!brief) return null;
  const m = /(?:^|\n)(~{4,}|`{3,})diff\r?\n([\s\S]*?)\r?\n\1(?:$|\n)/.exec(brief);
  return m ? m[2]! : null;
}
