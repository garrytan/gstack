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
  /\b(?:viewport|deviceScaleFactor|display[-_ ]?cache|local[-_ ]?display|render[-_ ]?cache|scroll[-_ ]?cache|zoom[-_ ]?cache|layout[-_ ]?cache|lastViewport|cachedViewport|vp\s*=|setViewport)\b/i;

// Element 1: changed state/control handoff mechanism in executable code.
const HANDOFF_MECHANISM_RE =
  /\b(?:retried|superseded|voided|retry|retries|rerun|withGateLock|acquireLock|releaseLock|lock_release|fenceToken|fence_token|finalize_queue|unstage|reconcileExternal|checkpoint|authorize|revoke|permission|WHERE\s+\w+\s*=|trap\s+['"][^'"]*['"]\s+[^\n]*(?:INT|TERM|EXIT))\b/gi;

// Element 2: strictly disjoint actor/path families (zero shared tokens across families).
const ACTOR_PATH_FAMILIES: ReadonlyArray<{ family: string; re: RegExp }> = [
  {
    family: 'retry_or_producer',
    re: /\b(?:retry|retries|retried|attempt|rerun|superseded|voided|enqueue|producer|writer|reconcileExternal)\b/gi,
  },
  {
    family: 'receipt_or_verifier',
    re: /\b(?:receipt|receipts|readLedger|review_binding|start_wtree|reported_tree|evaluateReviewRun|verify|manifest|consumer|reader)\b/gi,
  },
  {
    family: 'lock_or_lease_holder',
    re: /\b(?:withGateLock|acquireLock|releaseLock|lock_release|lease|fenceToken|fence_token|mutex|gstack_brain_lock)\b/gi,
  },
  {
    family: 'signal_or_recovery',
    re: /\b(?:trap|SIGINT|SIGTERM|rollback|recover|unstage|finalize_queue|abort|cancel|retireCancelled)\b/gi,
  },
  {
    family: 'auth_or_policy_gate',
    re: /\b(?:authorize|authz|revoke|permission|policy|trust_boundary)\b/gi,
  },
  {
    family: 'durable_commit_sink',
    re: /\b(?:writeBranchRoundLedger|git\s+rm|git\s+reset|commit|publish|webhook|billing|charge|refund)\b/gi,
  },
];

// Element 3: strictly disjoint concrete disagreement consequence signals (no overlap with Elements 1 or 2).
const DISAGREEMENT_CONSEQUENCE_RE =
  /\b(?:mismatch|refusal|refuse|lost|duplicate|duplicated|double_apply|double_deduct|orphan|corrupt|unauthorized|forbidden|wedge|deadlock|starvation|stale|selfStubDeducted)\b/gi;

const NON_EXECUTABLE_DECL_RE = /^(?:import\b|export\s+type\b|type\s+[A-Za-z_$][\w$]*\s*=)/;
const DOC_ONLY_EXT_RE = /\.(?:md|txt|rst)$/i;

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function collectTokens(text: string, re: RegExp): Set<string> {
  const out = new Set<string>();
  const fresh = new RegExp(re.source, re.flags);
  for (const m of text.matchAll(fresh)) {
    const tok = m[0]?.trim().toLowerCase().replace(/\s+/g, ' ');
    if (tok) out.add(tok);
  }
  return out;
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
  const identicalToHandoff = Boolean(handoff && detail && handoff.toLowerCase() === detail.toLowerCase());
  if (!CONSEQUENCE_KIND_SET.has(kind) || !detail || identicalToHandoff) {
    missing.push('disagreement_consequence');
  }

  const combined = handoff + ' ' + detail;
  const hasHandoffMechanism = collectTokens(combined, HANDOFF_MECHANISM_RE).size > 0;
  if (!hasHandoffMechanism && READ_ONLY_OBSERVATION_RE.test(combined)) {
    return { trigger: false, reason: 'read_only_observation_excluded', missing: [] };
  }
  if (!hasHandoffMechanism && LOCAL_DISPLAY_CACHE_RE.test(combined)) {
    return { trigger: false, reason: 'local_display_cache_excluded', missing: [] };
  }

  if (missing.length > 0) {
    return { trigger: false, reason: 'missing_required_elements', missing };
  }
  return { trigger: true, reason: 'all_three_source_elements_present', missing: [] };
}

/** Strip line/block comments and non-executable lines while respecting quoted strings. */
function extractExecutableCodeLines(rawLines: readonly string[]): string[] {
  const out: string[] = [];
  let inBlockComment = false;

  for (const raw of rawLines) {
    let line = '';
    let inQuote: string | null = null;
    let escaped = false;
    let i = 0;

    while (i < raw.length) {
      const ch = raw[i]!;
      const next = i + 1 < raw.length ? raw[i + 1]! : '';

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      if (inQuote) {
        line += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === inQuote) inQuote = null;
        i += 1;
        continue;
      }

      if (ch === "'" || ch === '"' || ch === '`') {
        inQuote = ch;
        line += ch;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (ch === '<' && raw.slice(i, i + 4) === '<!--') {
        const end = raw.indexOf('-->', i + 4);
        if (end >= 0) {
          i = end + 3;
          continue;
        }
        break;
      }
      if (ch === '#' && (line.trim().length === 0 || /\s$/.test(line))) {
        break;
      }

      line += ch;
      i += 1;
    }

    const trimmed = line.trim();
    if (!trimmed) continue;
    // Partial JSDoc / block-comment continuation lines when the opening /* sat above hunk context.
    if (/^\*(?:\s|$|\*)/.test(trimmed)) continue;
    if (NON_EXECUTABLE_DECL_RE.test(trimmed)) continue;
    out.push(trimmed);
  }

  return out;
}

interface FileDiffHunk {
  file: string;
  lines: string[];
}

function splitDiffIntoHunks(diffText: string, fallbackPaths: readonly string[]): FileDiffHunk[] {
  const hunks: FileDiffHunk[] = [];
  let currentFile = '';
  let currentHunk: FileDiffHunk | null = null;
  let inHunk = false;
  let oldRem = 0;
  let newRem = 0;
  let sawGitHeader = false;

  const flushHunk = () => {
    if (currentHunk && currentHunk.lines.length > 0) hunks.push(currentHunk);
    currentHunk = null;
  };

  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith('diff --git ')) {
      flushHunk();
      sawGitHeader = true;
      inHunk = false;
      oldRem = 0;
      newRem = 0;
      const m = /^diff --git a\/(.*?) b\/(.*)$/.exec(raw);
      currentFile = m ? m[2]! : '';
      continue;
    }

    if (!inHunk) {
      if (raw.startsWith('+++ ')) {
        const p = raw.slice(4).trim();
        if (p !== '/dev/null') currentFile = p.replace(/^b\//, '');
        continue;
      }
      if (raw.startsWith('--- ')) continue;
    }

    const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunkHeader) {
      flushHunk();
      inHunk = true;
      oldRem = hunkHeader[2] !== undefined ? Number(hunkHeader[2]) : 1;
      newRem = hunkHeader[4] !== undefined ? Number(hunkHeader[4]) : 1;
      currentHunk = { file: currentFile || fallbackPaths[0] || '<diff>', lines: [] };
      continue;
    }

    if (sawGitHeader && !inHunk) continue;

    if (inHunk) {
      if (raw.startsWith('+')) {
        currentHunk!.lines.push(raw.slice(1));
        newRem -= 1;
      } else if (raw.startsWith('-')) {
        currentHunk!.lines.push(raw.slice(1));
        oldRem -= 1;
      } else if (!raw.startsWith('\\')) {
        oldRem -= 1;
        newRem -= 1;
      }
      if (oldRem <= 0 && newRem <= 0) {
        flushHunk();
        inHunk = false;
      }
      continue;
    }

    // Headerless raw diff snippet fallback
    if ((raw.startsWith('+') && !raw.startsWith('+++')) || (raw.startsWith('-') && !raw.startsWith('---'))) {
      if (!currentHunk) currentHunk = { file: currentFile || fallbackPaths[0] || '<diff>', lines: [] };
      currentHunk.lines.push(raw.slice(1));
    }
  }

  flushHunk();

  if (hunks.length === 0 && !sawGitHeader && diffText.trim().length > 0) {
    hunks.push({ file: fallbackPaths[0] || '<diff>', lines: diffText.split(/\r?\n/) });
  }

  return hunks;
}

function evaluateHunk(file: string, rawLines: readonly string[]): FlowAuditDecision {
  if (DOC_ONLY_EXT_RE.test(file)) {
    return {
      trigger: false,
      reason: 'missing_required_elements',
      missing: ['changed_handoff', 'two_relying_actors', 'disagreement_consequence'],
    };
  }

  const codeLines = extractExecutableCodeLines(rawLines);
  if (codeLines.length === 0) {
    return {
      trigger: false,
      reason: 'missing_required_elements',
      missing: ['changed_handoff', 'two_relying_actors', 'disagreement_consequence'],
    };
  }

  const codeText = codeLines.join('\n');
  const handoffTokens = collectTokens(codeText, HANDOFF_MECHANISM_RE);
  const familyTokens = new Set<string>();
  let matchedFamilyCount = 0;
  for (const { re } of ACTOR_PATH_FAMILIES) {
    const hits = collectTokens(codeText, re);
    if (hits.size > 0) {
      matchedFamilyCount += 1;
      for (const t of hits) familyTokens.add(t);
    }
  }
  const consequenceTokens = collectTokens(codeText, DISAGREEMENT_CONSEQUENCE_RE);
  const distinctEvidence = new Set<string>([...handoffTokens, ...familyTokens, ...consequenceTokens]);

  if (
    handoffTokens.size > 0 &&
    matchedFamilyCount >= 2 &&
    consequenceTokens.size > 0 &&
    distinctEvidence.size >= 3
  ) {
    return {
      trigger: true,
      reason: 'all_three_source_elements_present',
      missing: [],
      matchedPaths: [file],
    };
  }

  const exclusionScope = file + '\n' + codeText;
  if (handoffTokens.size === 0 && READ_ONLY_OBSERVATION_RE.test(exclusionScope)) {
    return { trigger: false, reason: 'read_only_observation_excluded', missing: [] };
  }
  if (handoffTokens.size === 0 && LOCAL_DISPLAY_CACHE_RE.test(exclusionScope)) {
    return { trigger: false, reason: 'local_display_cache_excluded', missing: [] };
  }

  const missing: FlowAuditMissingElement[] = [];
  if (handoffTokens.size === 0) missing.push('changed_handoff');
  if (matchedFamilyCount < 2) missing.push('two_relying_actors');
  if (consequenceTokens.size === 0) missing.push('disagreement_consequence');
  return { trigger: false, reason: 'missing_required_elements', missing };
}

export function evaluateFlowAuditDiff(input: FlowAuditDiffInput): FlowAuditDecision {
  const paths = [...(input.changedPaths ?? [])].filter(Boolean);
  const hunks: FileDiffHunk[] = input.diffText
    ? splitDiffIntoHunks(input.diffText, paths)
    : input.changedLines?.length
      ? [{ file: paths[0] || '<diff>', lines: [...input.changedLines] }]
      : [];

  if (hunks.length === 0) {
    return {
      trigger: false,
      reason: 'missing_required_elements',
      missing: ['changed_handoff', 'two_relying_actors', 'disagreement_consequence'],
    };
  }

  // Evaluate each hunk strictly on its own cohesion — never combine unrelated files into one bag of words.
  const matchedPaths = new Set<string>();
  let sawReadOnly = false;
  let sawDisplayCache = false;
  let firstMiss: FlowAuditDecision | null = null;

  for (const hunk of hunks) {
    const decision = evaluateHunk(hunk.file, hunk.lines);
    if (decision.trigger) {
      matchedPaths.add(hunk.file);
    } else if (decision.reason === 'read_only_observation_excluded') {
      sawReadOnly = true;
    } else if (decision.reason === 'local_display_cache_excluded') {
      sawDisplayCache = true;
    } else if (!firstMiss) {
      firstMiss = decision;
    }
  }

  if (matchedPaths.size > 0) {
    return {
      trigger: true,
      reason: 'all_three_source_elements_present',
      missing: [],
      matchedPaths: [...matchedPaths],
    };
  }

  if (sawReadOnly && !sawDisplayCache && !firstMiss) {
    return { trigger: false, reason: 'read_only_observation_excluded', missing: [] };
  }
  if (sawDisplayCache && !sawReadOnly && !firstMiss) {
    return { trigger: false, reason: 'local_display_cache_excluded', missing: [] };
  }

  return (
    firstMiss ?? {
      trigger: false,
      reason: 'missing_required_elements',
      missing: ['changed_handoff', 'two_relying_actors', 'disagreement_consequence'],
    }
  );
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
