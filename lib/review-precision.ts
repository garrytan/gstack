import { spawnSync } from './spawn-sync';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { applyDismissalMemory, type DismissalRecord, type StaleInvalidation, type SuppressedFinding } from './review-dismissal-memory';
import {
  breaksTest,
  HUNK_CONTEXT_LINES,
  inHunks,
  isTestFile,
  isTestGapCategory,
  locusOf,
  normalizePath,
  parseHunks,
  type HunkMap,
} from './review-hunks';
export type { DismissalRecord, StaleInvalidation, SuppressedFinding } from './review-dismissal-memory';
export const REVIEW_SKILL_TOKEN_BUDGET = 2_000;
export const REVIEW_SKILL_BYTE_BUDGET = 8_000;
export const REVIEW_EXCL_PREAMBLE_BYTE_BUDGET = 8_000;
export const LEAN_PREAMBLE_BYTE_ALLOWANCE = 1_400;
export const REVIEW_BODY_BYTE_BUDGET = REVIEW_SKILL_BYTE_BUDGET - LEAN_PREAMBLE_BYTE_ALLOWANCE;
export const NON_P0_BLOCKING_CONFIDENCE_FLOOR = 9;

export const PREFLIGHT_HOSTS = ['claude', 'codex', 'gemini'] as const;
export type PreflightHost = (typeof PREFLIGHT_HOSTS)[number];

export function parsePreflightHost(raw: string | undefined): PreflightHost | null {
  return raw === 'claude' || raw === 'codex' || raw === 'gemini' ? raw : null;
}

export const GATE_JSONL_SCHEMA_EXAMPLE =
  '{"path":"src/file.ts","line":42,"severity":"CRITICAL","summary":"...","quote":"<verbatim line>","trigger":"<reachable input>","executionTrace":"<step-by-step path>","caller_guard_checked":true,"confidence":9}';
export const GATE_JSONL_SCHEMA_HINT =
  'Schema (1 JSON object per line): ' +
  GATE_JSONL_SCHEMA_EXAMPLE +
  ' (for --diff-base cross-file regressions, add "cause":{"path":"<changed-file>","line":<n>} or "secondaryPaths":[{"path":"<changed-file>","line":<n>}])';

export const FORCED_CRITICAL_CLASSES = [
  'data_loss', 'trust_boundary_bypass', 'trust_boundary_violation', 'uncapped_spend',
] as const;
export type ForcedCriticalClass = (typeof FORCED_CRITICAL_CLASSES)[number];

export const ALWAYS_BLOCKING_VERIFIED_CLASSES = [
  'data_loss', 'trust_boundary_bypass', 'trust_boundary_violation', 'uncapped_spend', 'silent_safety_or_upgrade_gate_bypass', 'broken_cli_contract',
] as const;
export type AlwaysBlockingVerifiedClass = (typeof ALWAYS_BLOCKING_VERIFIED_CLASSES)[number];

export type ReviewSeverity = 'CRITICAL' | 'MEDIUM' | 'LOW' | 'INFORMATIONAL';
export type CandidateSeverityInput = ReviewSeverity | 'SHOULD' | 'P2' | 'P3';

export interface SecondaryPathAnchor { path: string; line?: number }
export interface PathLineAnchor { path: string; line: number; role: 'primary' | 'secondary' }
export type HelperTarget = string | { path: string; symbol: string };

export interface CandidateFinding {
  id?: string; path: string; line?: number; severity: ReviewSeverity; summary: string;
  file?: string; file_path?: string; filePath?: string;
  claim?: string; title?: string; description?: string; issue?: string; message?: string;
  secondaryPaths?: SecondaryPathAnchor[]; secondary_paths?: SecondaryPathAnchor[];
  cause?: SecondaryPathAnchor;
  blocking?: boolean; confidence?: number; category?: string; specialist?: string;
  quote?: string; verbatim_quote?: string; verbatimQuote?: string; snippet?: string; excerpt?: string; code?: string;
  trigger?: string; executionTrace?: string; execution_trace?: string;
  trace?: string; evidence?: string;
  callerGuardChecked?: boolean; caller_guard_checked?: boolean;
  callers_checked?: boolean; callersChecked?: boolean; checked_callers?: boolean; verified_callers?: boolean;
  callerGuardEvidence?: string; caller_guard_evidence?: string; codeTracedProof?: boolean;
  testsExecuted?: boolean; sandboxReadOnly?: boolean; sandbox_read_only?: boolean;
  rootCauseKey?: string; root_cause_key?: string; advisory?: boolean; test_stub?: string;
  evidence_paths?: string[]; helper_target?: HelperTarget; fingerprint?: string; fix?: string;
}

export type CandidateFindingInput = Omit<CandidateFinding, 'path' | 'summary' | 'severity'> & {
  path?: string;
  summary?: string;
  severity: CandidateSeverityInput;
  /** Ignored if supplied by a model; P0 exemptions are strictly gate-computed. */
  forced_critical?: boolean;
  forcedCritical?: boolean;
};

export type BlockerRejectionReason =
  | 'malformed_candidate' | 'advisory_finding' | 'missing_primary_line_anchor'
  | 'invalid_primary_line_anchor'
  | 'missing_secondary_line_anchor' | 'invalid_secondary_line_anchor' | 'file_absent_at_head'
  | 'missing_source_quote' | 'source_quote_mismatch' | 'missing_trigger_or_trace'
  | 'missing_caller_guard_check' | 'speculative_what_if' | 'style_or_nit'
  | 'defensive_null_paranoia' | 'invented_restriction' | 'low_confidence_unverified'
  | 'outside_diff_preexisting' | 'test_gap' | 'below_blocking_confidence_floor';

export interface BlockerGateDecision {
  action: 'keep_blocking' | 'needs_evidence' | 'downgrade_non_blocking' | 'drop';
  blocking: boolean; severity: ReviewSeverity; reasons: BlockerRejectionReason[];
  anchors: PathLineAnchor[]; calibratedReadOnly: boolean; sourceVerified: boolean | null;
}

export interface CanonicalFinding {
  path: string; line: number; anchors: PathLineAnchor[]; severity: ReviewSeverity;
  blocking: boolean; confidence: number; category?: string; confirmedBy: string[];
  summary: string; quote: string; trigger?: string; executionTrace?: string;
  callerGuardEvidence?: string; calibratedReadOnly: boolean;
  downgradeReasons?: BlockerRejectionReason[]; advisory?: boolean; test_stub?: string;
  evidence_paths?: string[]; helper_target?: HelperTarget; fingerprint?: string; fix?: string;
  mergedSummaries?: string[];
  rootCauseKey: string; explicitRootCauseKey?: string;
}

export interface DroppedFinding { finding: CandidateFindingInput; reasons: BlockerRejectionReason[] }
export interface MergedDuplicate { absorbed: CandidateFinding; intoRootCauseKey: string; intoAnchor: string }

export interface PrecisionFilterOptions {
  readFile?: (relativePath: string) => string | null; preImageReadFile?: (relativePath: string) => string | null;
  repoRoot?: string; sandboxReadOnly?: boolean; lineWindow?: number; dedupLineProximity?: number;
  dismissals?: DismissalRecord[]; dismissalPath?: string; diffBase?: string; diffText?: string;
  diffHunks?: HunkMap | null; diffContextLines?: number;

  now?: Date | string | number; pythonBin?: string;
}

export interface PrecisionFilterResult {
  acceptedBlockers: CanonicalFinding[]; needsEvidence: CanonicalFinding[];
  nonBlocking: CanonicalFinding[]; dropped: DroppedFinding[]; mergedDuplicates: MergedDuplicate[];
  suppressed?: SuppressedFinding[]; stale_invalidations?: StaleInvalidation[];
}

export const FOCUSED_SPECIALISTS = [
  'security',
  'data-migration',
  'api-contract',
  'design',
  'performance',
  'state-machines',
  'testing',
  'maintainability',
  'simplification',
  'cross-cutting',
] as const;

export type FocusedSpecialist = (typeof FOCUSED_SPECIALISTS)[number];

const FOCUSED_SPECIALIST_SET = new Set<string>(FOCUSED_SPECIALISTS);

export function normalizeForcedSpecialist(raw: string): FocusedSpecialist | null {
  const norm = raw.trim().toLowerCase().replace(/^--/, '').replace(/[\s_]+/g, '-');
  const mapped = norm === 'red-team' ? 'cross-cutting' : norm;
  return FOCUSED_SPECIALIST_SET.has(mapped) ? (mapped as FocusedSpecialist) : null;
}

export interface SpecialistSelection {
  name: FocusedSpecialist;
  checklistPath: string;
  reason: string;
  advisoryOnly: boolean;
}

export const SINGLE_PASS_LINE_LIMIT = 100;
export const SINGLE_PASS_TOTAL_LINE_LIMIT = 500;
export type ReviewExecutionMode = 'single-pass-inline' | 'multi-agent';
export type EdgeCaseAuditMode = 'inline' | 'subagent';

export interface DiffLineSplit {
  totalDiffLines: number;
  prodDiffLines: number;
  testDiffLines: number;
  changedPaths: string[];
}

export interface SpecialistSelectionResult {
  selected: SpecialistSelection[];
  skipped: Array<{ name: FocusedSpecialist; reason: string }>;
  gated: FocusedSpecialist[];
  dispatchLine: string;
  smallLowRisk: boolean;
  reviewMode: ReviewExecutionMode;
  edgeCaseAuditMode: EdgeCaseAuditMode;
  highRiskTriggers: string[];
  modeLine: string;
  prodDiffLines: number;
  testDiffLines: number;
  totalDiffLines: number;
}

export interface SpecialistSelectionInput {
  changedPaths: string[];
  diffLines: number;
  prodDiffLines?: number;
  testDiffLines?: number;
  scope?: Record<string, boolean | string | undefined>;
  forceSpecialists?: string[];
  allSpecialists?: boolean;
  deep?: boolean;
  army?: boolean;
  gatedOut?: string[];
  hasVerifiedBlocker?: boolean;
}

const SAFE_RELATIVE_PATH = /^(?![\\/])(?![A-Za-z]:)[^\x00\r\n]+$/;

const SPECULATIVE_RE =
  /\b(?:could potentially|might possibly|what if in the future|what if a future|what if someone|hypothetically|in theory|may someday|might someday|consider whether|consider adding|consider handling|consider checking|consider validating|just in case|just to be safe|for future callers|if a future caller|if someone later|if callers ever|if this ever|for defense in depth|as a precaution|might be worth|would be safer to|would be nice to|you may want to|nice to have)\b/i;

const SPECULATIVE_TRIGGER_RE =
  /\b(?:hypothetically|what if in the future|what if a future|if a future caller|if someone later|if callers ever|for future callers|may someday|might someday|no current caller (?:passes|calls|invokes|triggers|reaches|sends|supplies)|(?:trigger|path|branch|condition|bug|issue|case) is (?:not currently reachable|currently unreachable|unreachable today))\b/i;

const SPECULATIVE_SUMMARY_LEAD_RE =
  /^\s*(?:consider\s+(?:adding|handling|checking|validating|using|refactoring|extracting|wrapping|guarding)|you\s+(?:may|might)\s+want\s+to|it\s+(?:might|would)\s+be\s+(?:worth|nice|safer|good|better)\s+to|nice\s+to\s+have)\b/i;

const SCHEMA_PLACEHOLDER_RE = /^<(?:verbatim line|reachable input|step-by-step path)>$/i;

const PLACEHOLDER_TEXT_RE =
  /^(?:n\/a|none|null|undefined|tbd|tba|todo|unknown|-+|—|\?+|\.{2,}|<(?:verbatim line|reachable input|step-by-step path)>)$/i;

const STYLE_NIT_RE =
  /(?:^\s*(?:\(nit\)|nit\s*:)|\b(?:naming\s+nit|style\s+nit|formatting\s+nit|code\s+style|style\s+preference|prefer\s+renaming|rename\s+(?:variable|function|method|param(?:eter)?|field|class|symbol|constant|this)|better\s+name|inconsistent\s+naming|naming\s+convention|add\s+a\s+comment|missing\s+comment|comment\s+typo|stale\s+comment|add\s+(?:a\s+)?(?:jsdoc|docstring)|docs?\s+polish|comment\s+polish|documentation\s+(?:nit|polish)|more\s+readable|readability\s+preference|for\s+readability|for\s+clarity|i\s+would\s+have\s+written|prefer\s+writing|cleaner\s+to\s+write|minor\s+refactor(?:ing)?|refactoring\s+(?:preference|suggestion|nit)|could\s+be\s+simplified|extract\s+(?:a\s+)?helper|cosmetic|nice[- ]to[- ]have\s+tests?|(?:consider|recommend)\s+adding\s+(?:a\s+|more\s+)?(?:unit\s+)?tests?|could\s+add\s+(?:a\s+|more\s+)?(?:unit\s+)?tests?)\b)/i;

const DEFENSIVE_NULL_RE =
  /\b(?:possible null dereference|might be null|could be null|might be undefined|could be undefined|missing null check|missing undefined check|defensive null)\b/i;

const INVENTED_RESTRICTION_RE =
  /\b(?:policy not yet confirmed|not yet approved|should not send internal|prohibit sending internal|restrict endpoint access|security policy unclear|unapproved ai endpoint|restrict tool access)\b/i;

const CONCRETE_HARM_RE =
  /\b(?:(?:credential|secret|token|password|api[_ -]?key)s?\s+(?:leak|expos|log|commit|bypass|theft|disclos)|(?:leak|expos|exfiltrat)\w*\s+(?:a\s+|the\s+)?(?:credential|secret|token|password|api[_ -]?key)|public\s+exposure|unauthorized\s+third\s+party|data\s+loss|corrupt\w*|state\s+corruption|stale\s+state|dropped?\s+write|partial\s+write|overwrites?\s+(?:existing|unrelated|valid)|bypass\w*|fail[- ]open|silent(?:ly)?\s+(?:bypass|skip|ignore|swallow|drop|fail|regress)\w*|skips?\s+(?:a\s+|the\s+)?(?:safety|upgrade|verification|preflight|integrity|auth|validation|permission|policy)\s+(?:gate|check|guard)|exit(?:s|ing)?\s+0\s+on\s+(?:error|fail\w*)|wrong\s+exit\s+(?:code|status)|non-zero\s+exit\s+(?:on\s+success|ignored|swallowed|masked)|broken\s+(?:cli|api)\s+(?:flag|option|arg(?:ument)?|contract|response|endpoint)|(?:cli\s+)?(?:flag|option|arg(?:ument)?|opt[- ]out|disable\s+flag)\s+(?:is\s+|are\s+|gets?\s+)?(?:ignored|dropped|misparsed|broken|rejected|no-op|overridden)|(?:ignores?|drops?|misparses?|breaks?)\s+(?:the\s+|a\s+)?(?:cli\s+)?(?:flag|option|arg(?:ument)?|opt[- ]out|disable\s+flag)|wrong\s+(?:output|return(?:\s+value)?|result|value|status|behavior|calculation|order|count|precedence|slice|index)|returns?\s+(?:the\s+)?wrong|off[- ]by[- ]one|incorrect(?:ly)?\s+(?:returns?|computes?|calculates?|parses?|handles?|formats?|maps?|filters?|sorts?|compares?|matches?|writes?|reads?)|denial\s+of\s+service|dos|exhaust\w*|crash(?:es|ing)?|unhandled\s+(?:error|exception|rejection|promise)|panic(?:s|king)?|segfault|typeerror|referenceerror|zero[- ]?division|divide\s+by\s+zero|infinite\s+loop|stack\s+overflow|oom|hangs?|sql\s+injection|xss|ssrf|rce|command\s+injection|path\s+traversal|privilege\s+escalation|broken\s+contract|deadlock|race\s+condition|data\s+race|toctou|lost\s+update|truncat\w*|(?:resource|memory|fd|file\s+descriptor|socket|connection|handle|process)\s+leak|leaks?\s+(?:a\s+|the\s+)?(?:file\s+descriptor|fd|socket|connection|handle|process|memory|resource|child\s+process)|zombie\s+process|orphan(?:ed)?\s+process|unclosed\s+(?:file|handle|socket|connection|stream)|never\s+executes|always\s+returns)\b/i;

const STOP_WORDS = new Set([
  'this', 'that', 'with', 'from', 'into', 'when', 'where', 'does', 'will',
  'should', 'could', 'would', 'without', 'after', 'before', 'missing', 'line',
  'file', 'code', 'value', 'values', 'call', 'caller', 'path', 'check',
]);

export function normalizeRepoPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\.\//, '').replace(/\\/g, '/');
  if (!cleaned || !SAFE_RELATIVE_PATH.test(cleaned)) return null;
  const parts = cleaned.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p === '.git')) return null;
  return cleaned;
}

function coerceLineNumber(line: number | string | undefined): number | null {
  if (typeof line === 'number') return Number.isInteger(line) && line >= 1 ? line : null;
  if (typeof line === 'string' && /^\d+$/.test(line.trim())) {
    const parsed = Number(line.trim());
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

export function validatePathLineAnchor(
  rawPath: string,
  line: number | string | undefined,
  role: 'primary' | 'secondary' = 'primary',
): PathLineAnchor | null {
  const normalized = normalizeRepoPath(rawPath);
  if (!normalized) return null;
  const lineNo = coerceLineNumber(line);
  if (lineNo === null) return null;
  return { path: normalized, line: lineNo, role };
}

export function formatAnchor(anchor: Pick<PathLineAnchor, 'path' | 'line'>): string {
  return anchor.path + ':' + String(anchor.line);
}

function optStr(val: unknown): string | undefined | null {
  if (val === undefined || val === null) return undefined;
  return typeof val === 'string' ? val : null;
}

function optBool(val: unknown): boolean | undefined | null {
  if (val === undefined || val === null) return undefined;
  return typeof val === 'boolean' ? val : null;
}

function optStrArr(val: unknown): string[] | undefined | null {
  if (val === undefined || val === null) return undefined;
  return Array.isArray(val) && val.every((x) => typeof x === 'string') ? (val as string[]) : null;
}

function optHelperTarget(val: unknown): HelperTarget | undefined | null {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'string') return val;
  if (typeof val === 'object' && !Array.isArray(val)) {
    const obj = val as Record<string, unknown>;
    if (typeof obj.path === 'string' && obj.path.trim() && typeof obj.symbol === 'string' && obj.symbol.trim()) {
      return { path: obj.path.trim(), symbol: obj.symbol.trim() };
    }
  }
  return null;
}

function firstStr(...vals: Array<string | undefined>): string | undefined {
  for (const v of vals) if (v && v.trim()) return v;
  return undefined;
}

function hasOwnDefined(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

const MALFORMED = Symbol('malformed');

function resolveStrWithAliases(
  obj: Record<string, unknown>,
  canonicalKey: string,
  strictAliasKeys: readonly string[],
  looseAliasKeys: readonly string[],
): string | undefined | typeof MALFORMED {
  if (hasOwnDefined(obj, canonicalKey)) {
    const canonical = optStr(obj[canonicalKey]);
    return canonical === null ? MALFORMED : canonical;
  }
  let strictVal: string | undefined;
  for (const key of strictAliasKeys) {
    const val = optStr(obj[key]);
    if (val === null) return MALFORMED;
    if (strictVal === undefined && val && val.trim()) strictVal = val;
  }
  if (strictVal !== undefined) return strictVal;
  for (const key of looseAliasKeys) {
    const raw = obj[key];
    if (typeof raw === 'string' && raw.trim()) return raw;
  }
  return undefined;
}

function resolveBoolWithAliases(
  obj: Record<string, unknown>,
  canonicalKey: string,
  strictAliasKeys: readonly string[],
  looseAliasKeys: readonly string[],
): boolean | undefined | typeof MALFORMED {
  if (hasOwnDefined(obj, canonicalKey)) {
    const canonical = optBool(obj[canonicalKey]);
    return canonical === null ? MALFORMED : canonical;
  }
  let strictVal: boolean | undefined;
  for (const key of strictAliasKeys) {
    const val = optBool(obj[key]);
    if (val === null) return MALFORMED;
    if (strictVal === undefined && val !== undefined) strictVal = val;
  }
  if (strictVal !== undefined) return strictVal;
  for (const key of looseAliasKeys) {
    const raw = obj[key];
    if (typeof raw === 'boolean') return raw;
  }
  return undefined;
}

function normalizeSeverity(raw: unknown): ReviewSeverity | null {
  if (typeof raw !== 'string') return null;
  switch (raw.trim().toUpperCase()) {
    case 'CRITICAL': return 'CRITICAL';
    case 'MEDIUM':
    case 'SHOULD':
    case 'P2': return 'MEDIUM';
    case 'LOW':
    case 'P3': return 'LOW';
    case 'INFORMATIONAL': return 'INFORMATIONAL';
    default: return null;
  }
}

function normalizeCandidate(raw: CandidateFindingInput): CandidateFinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const severity = normalizeSeverity(raw.severity);
  if (!severity) return null;
  const r = raw as unknown as Record<string, unknown>;
  const resolvedPath = resolveStrWithAliases(r, 'path', [], ['file', 'file_path', 'filePath']);
  const resolvedSummary = resolveStrWithAliases(r, 'summary', [], ['claim', 'title', 'description', 'issue', 'message']);
  const rawQuote = resolveStrWithAliases(r, 'quote', [], ['verbatim_quote', 'verbatimQuote', 'snippet', 'excerpt', 'code']);
  const resolvedQuote = typeof rawQuote === 'string' && SCHEMA_PLACEHOLDER_RE.test(rawQuote.trim()) ? undefined : rawQuote;
  const trigger = optStr(r.trigger);
  const resolvedExecutionTrace = resolveStrWithAliases(r, 'executionTrace', ['execution_trace', 'trace'], ['evidence']);
  const resolvedCallerGuardChecked = resolveBoolWithAliases(
    r,
    'caller_guard_checked',
    ['callerGuardChecked'],
    ['callers_checked', 'callersChecked', 'checked_callers', 'verified_callers'],
  );
  if (
    resolvedPath === MALFORMED ||
    typeof resolvedPath !== 'string' ||
    resolvedSummary === MALFORMED ||
    typeof resolvedSummary !== 'string' ||
    !resolvedSummary.trim() ||
    PLACEHOLDER_TEXT_RE.test(resolvedSummary.trim()) ||
    resolvedQuote === MALFORMED ||
    trigger === null ||
    resolvedExecutionTrace === MALFORMED ||
    resolvedCallerGuardChecked === MALFORMED
  ) {
    return null;
  }
  const strFields = [
    optStr(r.callerGuardEvidence), optStr(r.caller_guard_evidence),
    optStr(r.category), optStr(r.specialist), optStr(r.fix), optStr(r.rootCauseKey), optStr(r.root_cause_key),
    optStr(r.test_stub), optStr(r.fingerprint),
  ];
  const boolFields = [
    optBool(r.blocking),
    optBool(r.codeTracedProof), optBool(r.testsExecuted), optBool(r.sandboxReadOnly),
    optBool(r.sandbox_read_only), optBool(r.advisory),
  ];
  const evidencePaths = optStrArr(r.evidence_paths);
  const helperTarget = optHelperTarget(r.helper_target);
  if (strFields.some((v) => v === null) || boolFields.some((v) => v === null) || evidencePaths === null || helperTarget === null) return null;
  if (r.confidence !== undefined && (typeof r.confidence !== 'number' || !Number.isFinite(r.confidence))) return null;
  const secRaw = r.secondaryPaths !== undefined ? r.secondaryPaths : r.secondary_paths;
  if (secRaw !== undefined && !Array.isArray(secRaw)) return null;
  const [cge, cgeS, category, specialist, fix, rck, rckS, testStub, fingerprint] = strFields as Array<string | undefined>;
  const [blocking, ctp, te, sro, sroS, adv] = boolFields as Array<boolean | undefined>;
  let cause: SecondaryPathAnchor | undefined;
  if (r.cause && typeof r.cause === 'object' && !Array.isArray(r.cause)) {
    const cObj = r.cause as Record<string, unknown>;
    const normCausePath = typeof cObj.path === 'string' ? normalizeRepoPath(cObj.path) : null;
    if (normCausePath) {
      const causeLine = cObj.line === undefined ? undefined : coerceLineNumber(cObj.line as number | string);
      if (cObj.line === undefined) {
        cause = { path: normCausePath };
      } else if (causeLine !== null) {
        cause = { path: normCausePath, line: causeLine };
      }
    }
  }
  // Per review-army.md: clear stray advisory bit on CRITICAL defects; keep advisory on non-CRITICAL findings.
  const advisory = severity === 'CRITICAL' ? undefined : adv;
  // Strip any model-supplied forced_critical flag; P0 status is strictly gate-computed.
  const { forced_critical: _ignoredForcedSnake, forcedCritical: _ignoredForcedCamel, ...restRaw } = raw;
  return {
    ...restRaw,
    severity,
    path: resolvedPath,
    summary: resolvedSummary,
    quote: resolvedQuote,
    trigger, category, specialist, fix, advisory, cause,
    test_stub: testStub, evidence_paths: evidencePaths, helper_target: helperTarget, fingerprint,
    blocking, codeTracedProof: ctp, testsExecuted: te,
    executionTrace: resolvedExecutionTrace,
    callerGuardChecked: resolvedCallerGuardChecked,
    caller_guard_checked: resolvedCallerGuardChecked,
    callerGuardEvidence: firstStr(cge, cgeS),
    secondaryPaths: secRaw as SecondaryPathAnchor[] | undefined,
    sandboxReadOnly: sro ?? sroS,
    rootCauseKey: firstStr(rck, rckS),
  };
}

export function extractAnchors(finding: CandidateFinding): {
  anchors: PathLineAnchor[];
  missingPrimary: boolean;
  missingSecondary: boolean;
} {
  const anchors: PathLineAnchor[] = [];
  const primary = typeof finding.path === 'string'
    ? validatePathLineAnchor(finding.path, finding.line, 'primary')
    : null;
  if (primary) anchors.push(primary);

  let missingSecondary = false;
  const secondaries = Array.isArray(finding.secondaryPaths)
    ? finding.secondaryPaths
    : Array.isArray(finding.secondary_paths)
      ? finding.secondary_paths
      : [];
  for (const sec of secondaries) {
    const valid = sec && typeof sec.path === 'string'
      ? validatePathLineAnchor(sec.path, sec.line, 'secondary')
      : null;
    if (valid) anchors.push(valid);
    else missingSecondary = true;
  }

  return { anchors, missingPrimary: !primary, missingSecondary };
}

function normalizeCodeText(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0).join('\n');
}

function stripDiffLineMarkers(text: string): string {
  return text.split(/\r?\n/).map((l) => l.replace(/^[+\- ]/, '')).join('\n');
}

function isMeaningfulQuote(text: string): boolean {
  return /[A-Za-z0-9_]{3,}/.test(text) || text.length >= 8;
}

function matchesWindowLiteral(windowLines: string[], quoteText: string): boolean {
  const qLines = quoteText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (qLines.length === 0) return false;
  if (!isMeaningfulQuote(qLines.join(' '))) return false;
  const trimmedWindow = windowLines.map((l) => l.trim());
  if (qLines.length === 1) {
    return trimmedWindow.some((wl) => wl.includes(qLines[0]!));
  }
  const joinedWindow = trimmedWindow.join('\n');
  return joinedWindow.includes(qLines.join('\n'));
}

export function verifyQuoteAgainstSource(
  filePath: string,
  line: number,
  quote: string,
  readFile: (relativePath: string) => string | null,
  lineWindow = 2,
): boolean {
  const source = readFile(filePath);
  if (source === null) return false;
  const lines = source.split(/\r?\n/);
  if (line < 1 || line > lines.length) return false;

  const quoteLines = quote.split(/\r?\n/).length;
  const start = Math.max(0, line - 1 - lineWindow);
  const end = Math.min(lines.length, line + Math.max(lineWindow, quoteLines - 1 + lineWindow));
  const slice = lines.slice(start, end);
  if (matchesWindowLiteral(slice, quote)) return true;

  const stripped = stripDiffLineMarkers(quote);
  return stripped !== quote && matchesWindowLiteral(slice, stripped);
}

type FileReader = (relativePath: string) => string | null;

const EXACT_READER_MAP = new WeakMap<FileReader, FileReader>();

function stripGitDiffPrefix(normalized: string): string | null {
  if (!normalized.startsWith('a/') && !normalized.startsWith('b/')) return null;
  return normalizeRepoPath(normalized.slice(2));
}

function readRepoFileExact(root: string, normalized: string): string | null {
  const resolved = path.resolve(root, normalized);
  if (!resolved.startsWith(root + path.sep)) return null;
  try {
    const real = fs.realpathSync(resolved);
    if (!real.startsWith(root + path.sep)) return null;
    return fs.readFileSync(real, 'utf8');
  } catch {
    return null;
  }
}

export function defaultRepoReader(repoRoot: string): FileReader {
  let root: string;
  try {
    root = fs.realpathSync(path.resolve(repoRoot));
  } catch {
    root = path.resolve(repoRoot);
  }
  const exact: FileReader = (relativePath: string): string | null => {
    const normalized = normalizeRepoPath(relativePath);
    return normalized ? readRepoFileExact(root, normalized) : null;
  };
  const withFallback: FileReader = (relativePath: string): string | null => {
    const normalized = normalizeRepoPath(relativePath);
    if (!normalized) return null;
    const direct = readRepoFileExact(root, normalized);
    if (direct !== null) return direct;
    const stripped = stripGitDiffPrefix(normalized);
    return stripped ? readRepoFileExact(root, stripped) : null;
  };
  EXACT_READER_MAP.set(withFallback, exact);
  return withFallback;
}

export function createGitPreImageReader(repoRoot: string, diffBase: string): FileReader | undefined {
  const trimmed = diffBase.trim();
  if (!trimmed || trimmed.startsWith('-')) return undefined;
  let topLevel: string;
  let baseSha: string;
  try {
    ({ topLevel, baseSha } = resolveGitDiffBase(repoRoot, trimmed));
  } catch {
    return undefined;
  }
  const rel = path.relative(safeRealpath(topLevel), safeRealpath(path.resolve(repoRoot))).replace(/\\/g, '/');
  const prefix = rel && rel !== '.' && !rel.startsWith('..') ? rel + '/' : '';
  const cache = new Map<string, string | null>();
  const readBlobExact = (normalized: string): string | null => {
    if (cache.has(normalized)) return cache.get(normalized)!;
    const res = spawnSync(
      'git',
      ['cat-file', 'blob', `${baseSha}:${prefix}${normalized}`],
      { cwd: topLevel, encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const out = !res.error && res.status === 0 ? res.stdout : null;
    cache.set(normalized, out);
    return out;
  };
  const exact: FileReader = (relativePath: string): string | null => {
    const normalized = normalizeRepoPath(relativePath);
    return normalized ? readBlobExact(normalized) : null;
  };
  const withFallback: FileReader = (relativePath: string): string | null => {
    const normalized = normalizeRepoPath(relativePath);
    if (!normalized) return null;
    const direct = readBlobExact(normalized);
    if (direct !== null) return direct;
    const stripped = stripGitDiffPrefix(normalized);
    return stripped ? readBlobExact(stripped) : null;
  };
  EXACT_READER_MAP.set(withFallback, exact);
  return withFallback;
}

function resolveFallbackPath(
  rawNormalized: string,
  reader: FileReader | undefined,
  preImageReader: FileReader | undefined,
  diffHunks: HunkMap | null,
): string {
  const stripped = stripGitDiffPrefix(rawNormalized);
  if (!stripped) return rawNormalized;
  const exactReader = reader ? (EXACT_READER_MAP.get(reader) ?? reader) : undefined;
  const exactPre = preImageReader ? (EXACT_READER_MAP.get(preImageReader) ?? preImageReader) : undefined;
  if (exactReader && exactReader(rawNormalized) !== null) return rawNormalized;
  if (exactPre && exactPre(rawNormalized) !== null) return rawNormalized;
  if (!exactReader && !exactPre && diffHunks && Object.hasOwn(diffHunks, rawNormalized)) return rawNormalized;
  if (exactReader && exactReader(stripped) !== null) return stripped;
  if (exactPre && exactPre(stripped) !== null) return stripped;
  if (!exactReader && !exactPre && diffHunks && Object.hasOwn(diffHunks, stripped)) return stripped;
  return rawNormalized;
}

function isConcreteText(val: string | undefined): boolean {
  const trimmed = val?.trim() ?? '';
  return trimmed.length > 0 && !PLACEHOLDER_TEXT_RE.test(trimmed);
}

function stripQuotedSpans(text: string): string {
  return text.replace(/`[^`]*`/g, ' ').replace(/"[^"]*"/g, ' ').replace(/'[^']*'/g, ' ');
}

function countPhysicalLines(source: string): number {
  if (source.length === 0) return 0;
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

function normalizeCategoryKey(category: string | undefined): string {
  return (category ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
}

function isForcedCriticalClass(finding: Pick<CandidateFinding, 'advisory' | 'category'>): boolean {
  if (finding.advisory) return false;
  const cat = normalizeCategoryKey(finding.category);
  return (FORCED_CRITICAL_CLASSES as readonly string[]).includes(cat);
}

function isAlwaysBlockingClass(finding: CandidateFinding): boolean {
  return !finding.advisory && (ALWAYS_BLOCKING_VERIFIED_CLASSES as readonly string[]).includes(normalizeCategoryKey(finding.category));
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

export function loadDiffHunksFromGit(repoRoot: string, diffBase: string): HunkMap | null {
  const trimmed = diffBase.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  let topLevel: string;
  let baseSha: string;
  try {
    ({ topLevel, baseSha } = resolveGitDiffBase(repoRoot, trimmed));
  } catch {
    return null;
  }
  const diff = spawnSync(
    'git',
    ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '--no-color', baseSha, '--'],
    { cwd: topLevel, encoding: 'utf8', timeout: 30_000, maxBuffer: MAX_TRACKED_DIFF_BYTES },
  );
  if (diff.error || diff.status !== 0) return null;
  const untracked = spawnSync(
    'git',
    ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard'],
    { cwd: topLevel, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (untracked.error || untracked.status !== 0) return null;
  const untrackedPaths = untracked.stdout.split('\0').filter(Boolean);
  const rawHunks = parseHunks(diff.stdout, untrackedPaths);
  const rel = path.relative(safeRealpath(topLevel), safeRealpath(path.resolve(repoRoot))).replace(/\\/g, '/');
  if (!rel || rel === '.' || rel.startsWith('..')) return rawHunks;
  const prefix = rel + '/';
  const scoped: HunkMap = {};
  for (const [k, v] of Object.entries(rawHunks)) {
    if (k.startsWith(prefix)) scoped[k.slice(prefix.length)] = v;
  }
  return scoped;
}

function resolveDiffHunks(opts: Pick<PrecisionFilterOptions, 'diffHunks' | 'diffText' | 'diffBase' | 'repoRoot'>): HunkMap | null {
  if (opts.diffHunks !== undefined) return opts.diffHunks;
  if (opts.diffText !== undefined) return parseHunks(opts.diffText);
  if (opts.diffBase !== undefined) return loadDiffHunksFromGit(opts.repoRoot ?? process.cwd(), opts.diffBase);
  return null;
}

function isValidCauseAnchor(
  cause: SecondaryPathAnchor,
  diffHunks: HunkMap | null,
  reader: ((relativePath: string) => string | null) | undefined,
): boolean {
  const norm = normalizePath(cause.path);
  if (!reader) return true;
  const src = reader(norm);
  if (src === null) return diffHunks !== null && Object.hasOwn(diffHunks, norm) && diffHunks[norm] === 'whole';
  if (cause.line === undefined) return true;
  return cause.line >= 1 && cause.line <= countPhysicalLines(src);
}

export function detectBannedBlockerClass(finding: CandidateFinding): BlockerRejectionReason[] {
  const reasons: BlockerRejectionReason[] = [];
  const triggerText = finding.trigger ?? '';
  const traceText = finding.executionTrace ?? '';
  const combined = [finding.summary, triggerText, traceText].join(' ');
  const summaryUnquoted = stripQuotedSpans(finding.summary);
  const triggerUnquoted = stripQuotedSpans(triggerText);
  const traceUnquoted = stripQuotedSpans(traceText);
  const hasConcreteHarm = CONCRETE_HARM_RE.test(combined);
  const triggerOrTraceSpeculative = SPECULATIVE_TRIGGER_RE.test(stripQuotedSpans(triggerText + ' ' + traceText));
  const hasTrace = isConcreteText(triggerText) && isConcreteText(traceText) && !triggerOrTraceSpeculative;

  if (STYLE_NIT_RE.test(combined) && !hasConcreteHarm) {
    reasons.push('style_or_nit');
  }
  if (
    triggerOrTraceSpeculative ||
    SPECULATIVE_RE.test(summaryUnquoted) ||
    SPECULATIVE_RE.test(triggerUnquoted) ||
    (SPECULATIVE_RE.test(traceUnquoted) && !hasTrace) ||
    (SPECULATIVE_SUMMARY_LEAD_RE.test(finding.summary) && !hasConcreteHarm)
  ) {
    reasons.push('speculative_what_if');
  }
  if (DEFENSIVE_NULL_RE.test(combined) && (!finding.callerGuardChecked || !hasTrace)) {
    reasons.push('defensive_null_paranoia');
  }
  if (INVENTED_RESTRICTION_RE.test(combined) && !hasConcreteHarm) {
    reasons.push('invented_restriction');
  }
  return reasons;
}

export function evaluateBlockerGate(
  rawFinding: CandidateFindingInput,
  opts: Pick<PrecisionFilterOptions, 'readFile' | 'preImageReadFile' | 'repoRoot' | 'sandboxReadOnly' | 'lineWindow' | 'diffBase' | 'diffText' | 'diffHunks' | 'diffContextLines'> = {},
): BlockerGateDecision {
  const finding = normalizeCandidate(rawFinding);
  if (!finding) {
    return {
      action: 'drop',
      blocking: false,
      severity: 'INFORMATIONAL',
      reasons: ['malformed_candidate'],
      anchors: [],
      calibratedReadOnly: false,
      sourceVerified: null,
    };
  }

  const diffHunks = resolveDiffHunks(opts);
  const reader = opts.readFile ?? (opts.repoRoot ? defaultRepoReader(opts.repoRoot) : undefined);
  const preImageReader =
    opts.preImageReadFile ??
    (!opts.readFile && opts.repoRoot && opts.diffBase && diffHunks !== null
      ? createGitPreImageReader(opts.repoRoot, opts.diffBase)
      : undefined);
  const extracted = extractAnchors(finding);
  const anchors = extracted.anchors.map((a) => ({
    ...a,
    path: resolveFallbackPath(a.path, reader, preImageReader, diffHunks),
  }));
  const { missingPrimary, missingSecondary } = extracted;
  const resolvedCause = finding.cause
    ? { ...finding.cause, path: resolveFallbackPath(finding.cause.path, reader, preImageReader, diffHunks) }
    : undefined;
  const reasons: BlockerRejectionReason[] = [];

  if (finding.advisory) reasons.push('advisory_finding');
  if (missingPrimary) reasons.push('missing_primary_line_anchor');
  if (missingSecondary) reasons.push('missing_secondary_line_anchor');

  const quote = typeof finding.quote === 'string' ? finding.quote.trim() : '';
  let sourceVerified: boolean | null = null;
  if (reader && anchors[0]) {
    const headSource = reader(anchors[0].path);
    if (headSource === null) {
      const preSource = preImageReader ? preImageReader(anchors[0].path) : null;
      if (preSource !== null) {
        const preLineCount = countPhysicalLines(preSource);
        if (anchors[0].line < 1 || anchors[0].line > preLineCount) {
          sourceVerified = false;
          reasons.push('invalid_primary_line_anchor');
        } else if (!quote) {
          reasons.push('missing_source_quote');
        } else {
          sourceVerified = verifyQuoteAgainstSource(
            anchors[0].path,
            anchors[0].line,
            quote,
            () => preSource,
            opts.lineWindow ?? 2,
          );
          if (!sourceVerified) reasons.push('source_quote_mismatch');
        }
      } else {
        if (!quote) reasons.push('missing_source_quote');
        sourceVerified = false;
        reasons.push('file_absent_at_head');
      }
    } else {
      const headLineCount = countPhysicalLines(headSource);
      if (anchors[0].line < 1 || anchors[0].line > headLineCount) {
        sourceVerified = false;
        reasons.push('invalid_primary_line_anchor');
      } else if (!quote) {
        reasons.push('missing_source_quote');
      } else {
        sourceVerified = verifyQuoteAgainstSource(
          anchors[0].path,
          anchors[0].line,
          quote,
          () => headSource,
          opts.lineWindow ?? 2,
        );
        if (!sourceVerified) {
          reasons.push('source_quote_mismatch');
        }
      }
    }
  } else if (!quote) {
    reasons.push('missing_source_quote');
  }

  if (reader) {
    for (const sec of anchors.slice(1)) {
      const secSource = reader(sec.path) ?? preImageReader?.(sec.path) ?? null;
      const secLines = secSource === null ? 0 : countPhysicalLines(secSource);
      if (secSource === null || sec.line > secLines) {
        reasons.push('invalid_secondary_line_anchor');
        break;
      }
    }
  }

  const forcedCritical = isForcedCriticalClass(finding);
  const alwaysBlockingClass = isAlwaysBlockingClass(finding);
  const explicitNonBlocking = finding.blocking === false && !forcedCritical;
  const wantsBlocking = !explicitNonBlocking && (finding.blocking === true || finding.severity === 'CRITICAL' || alwaysBlockingClass);
  const hasTriggerAndTrace = isConcreteText(finding.trigger) && isConcreteText(finding.executionTrace);
  if (wantsBlocking && !hasTriggerAndTrace) {
    reasons.push('missing_trigger_or_trace');
  }
  if (wantsBlocking && finding.callerGuardChecked !== true) {
    reasons.push('missing_caller_guard_check');
  }

  reasons.push(...detectBannedBlockerClass(finding));

  const diffContext = opts.diffContextLines ?? HUNK_CONTEXT_LINES;
  const primaryAnchor = anchors[0];
  const brokenUntouchedTest =
    primaryAnchor !== undefined &&
    (diffHunks !== null
      ? breaksTest(
          { path: primaryAnchor.path, line: primaryAnchor.line, category: finding.category, severity: wantsBlocking ? 'CRITICAL' : finding.severity },
          diffHunks,
        )
      : isTestGapCategory(finding.category) && isTestFile(primaryAnchor.path));

  if (wantsBlocking && isTestGapCategory(finding.category) && !brokenUntouchedTest) {
    reasons.push('test_gap');
  }

  const causeValid = resolvedCause !== undefined && isValidCauseAnchor(resolvedCause, diffHunks, reader);
  const causeInDiff =
    diffHunks !== null &&
    causeValid &&
    locusOf({ cause: resolvedCause }, diffHunks, null, diffContext) !== 'outside';
  if (causeInDiff && resolvedCause!.line !== undefined) {
    const causeAnchor: PathLineAnchor = { path: resolvedCause!.path, line: resolvedCause!.line, role: 'secondary' };
    const causeKey = formatAnchor(causeAnchor);
    if (!anchors.some((a) => formatAnchor(a) === causeKey)) {
      anchors.push(causeAnchor);
    }
  }

  if (wantsBlocking && diffHunks !== null && primaryAnchor !== undefined && !forcedCritical && !brokenUntouchedTest) {
    const primaryInDiff = locusOf({ path: primaryAnchor.path, line: primaryAnchor.line }, diffHunks, null, diffContext) !== 'outside';
    const secondaryInDiff =
      !reasons.includes('invalid_secondary_line_anchor') &&
      anchors.slice(1).some((sec) => locusOf({ path: sec.path, line: sec.line }, diffHunks, null, diffContext) !== 'outside');
    if (!primaryInDiff && !secondaryInDiff && !causeInDiff) {
      reasons.push('outside_diff_preexisting');
    }
  }

  const confidence = finding.confidence ?? (hasTriggerAndTrace && quote ? 8 : 5);
  if (confidence <= 4 || (wantsBlocking && (confidence < 7 || finding.codeTracedProof === false))) {
    reasons.push('low_confidence_unverified');
  }

  const normalizedFile = normalizeRepoPath(finding.path);
  const dropForMissingAnchor = missingPrimary && (wantsBlocking || !normalizedFile);

  const makeDecision = (
    action: BlockerGateDecision['action'],
    severity: ReviewSeverity,
    blocking: boolean,
    outReasons: BlockerRejectionReason[],
    calibratedReadOnly = false,
  ): BlockerGateDecision => ({ action, blocking, severity, reasons: outReasons, anchors, calibratedReadOnly, sourceVerified });

  if (
    reasons.includes('source_quote_mismatch') ||
    reasons.includes('invalid_primary_line_anchor') ||
    dropForMissingAnchor ||
    confidence <= 4
  ) {
    return makeDecision('drop', 'INFORMATIONAL', false, reasons);
  }
  if (!wantsBlocking) {
    const nonBlockingSeverity = finding.severity === 'CRITICAL' ? 'INFORMATIONAL' : finding.severity;
    return makeDecision('downgrade_non_blocking', nonBlockingSeverity, false, reasons);
  }
  const evidenceOnly =
    reasons.length > 0 &&
    finding.codeTracedProof !== false &&
    confidence >= 7 &&
    reasons.every((r) => r === 'missing_source_quote' || r === 'missing_trigger_or_trace' || r === 'missing_caller_guard_check' || r === 'file_absent_at_head');
  if (evidenceOnly) {
    return makeDecision('needs_evidence', 'CRITICAL', false, reasons);
  }
  if (reasons.length > 0 || finding.codeTracedProof === false) {
    return makeDecision('downgrade_non_blocking', 'INFORMATIONAL', false, reasons.length > 0 ? reasons : ['low_confidence_unverified']);
  }

  const confirmedP0 = isConfirmedP0Blocker(finding, brokenUntouchedTest);
  if (
    !confirmedP0 &&
    typeof finding.confidence === 'number' &&
    finding.confidence < NON_P0_BLOCKING_CONFIDENCE_FLOOR
  ) {
    return makeDecision('downgrade_non_blocking', 'MEDIUM', false, ['below_blocking_confidence_floor']);
  }

  const isReadOnly = Boolean(opts.sandboxReadOnly ?? finding.sandboxReadOnly);
  const testsNotRun = finding.testsExecuted === false || isReadOnly;
  return {
    action: 'keep_blocking',
    blocking: true,
    severity: 'CRITICAL',
    reasons: [],
    anchors,
    calibratedReadOnly: testsNotRun,
    sourceVerified,
  };
}

type HazardClass = 'data_loss' | 'auth' | 'injection' | 'security' | 'privacy' | 'spend' | 'concurrency' | 'performance' | 'style';

const SYMBOL_STOP_WORDS = new Set([
  'const', 'let', 'var', 'return', 'function', 'async', 'await', 'import', 'export', 'default',
  'class', 'interface', 'type', 'enum', 'throw', 'catch', 'finally', 'typeof', 'instanceof',
  'string', 'number', 'boolean', 'undefined', 'null', 'true', 'false', 'void', 'never', 'unknown',
  'object', 'array', 'promise', 'error', 'result', 'value', 'values', 'input', 'output', 'option',
  'options', 'config', 'params', 'param', 'state', 'index', 'length', 'count', 'items', 'entry',
  'entries', 'check', 'guard', 'throw', 'catch', 'expect', 'assert', 'print', 'console', 'debug',
]);

const DATA_LOSS_HAZARD_RE =
  /\b(?:data\s+loss|data\s+corruption|state\s+corruption|corrupts?\s+(?:data|database|records?|rows?|state|file|index)|overwrites?\s+(?:existing|unrelated|valid)|deletes?\s+(?:wrong|unrelated|all)\s+(?:data|records?|rows?|files?)|drops?\s+(?:committed\s+)?(?:data|records?|rows?|writes?|table|column)|truncat(?:es?|ing)\s+(?:data|records?|table|file)|lost\s+update)\b/i;

const INJECTION_HAZARD_RE =
  /\b(?:sql\s+injection|command\s+injection|shell\s+injection|code\s+injection|prompt\s+injection|template\s+injection|ldap\s+injection|header\s+injection|xss|cross[- ]site\s+scripting|ssrf|rce|remote\s+code\s+execution|path\s+traversal|directory\s+traversal|open\s+redirect|arbitrary\s+(?:file\s+(?:read|write|delete)|code\s+execution))\b/i;

const AUTH_HAZARD_RE =
  /\b(?:privilege\s+escalation|idor|csrf|trust[- ]boundary\s+(?:violation|bypass)|(?:auth(?:orization|entication)?|permission|rbac|tenant|sandbox|signature|access\s+control)\s+(?:lookup|check|guard|bypass\w*|skip(?:ped|s|ping)?|broken|missing|circumvent\w*|fail[- ]open)|bypass(?:es|ing)?\s+(?:auth(?:orization|entication)?|rbac|tenant|sandbox|signature|access\s+control)|unauthenticated\s+(?:access|caller|request|endpoint|admin)|unvalidated\b.*\bauth|auth\b.*\bunvalidated|unsigned\s+(?:session|token|jwt)|signature\s+validation)\b/i;

const GENERIC_SECURITY_HAZARD_RE = /\bsecurity\s+vulnerabilit(?:y|ies)\b/i;

const PRIVACY_HAZARD_RE =
  /\b(?:pii|(?:credential|secret|token|password|api[_ -]?key|private\s+key)s?\s+(?:leak|expos(?:e|ed|es|ure)|logged|committed|disclos)|(?:leak|expos|exfiltrat)\w*\s+(?:a\s+|the\s+)?(?:credential|secret|token|password|api[_ -]?key|private\s+key)|plaintext\s+logs?)\b/i;

const SPEND_HAZARD_RE = /\b(?:uncapped\s+spend|unbounded\s+(?:cost|spend|retries?))\b/i;
const CONCURRENCY_HAZARD_RE = /\b(?:deadlocks?|race\s+condition|data\s+race|toctou|livelock)\b/i;
const PERF_HAZARD_RE = /\b(?:connection\s+pool|exhausts?\s+(?:connection|pool|memory)|n\+1\s+quer)\b/i;

const P0_SECURITY_EXEMPT_RE =
  /\b(?:sql\s+injection|command\s+injection|shell\s+injection|code\s+injection|prompt\s+injection|xss|cross[- ]site\s+scripting|ssrf|rce|remote\s+code\s+execution|path\s+traversal|directory\s+traversal|privilege\s+escalation|idor|csrf|open\s+redirect|arbitrary\s+(?:file\s+(?:read|write|delete)|code\s+execution)|(?:auth(?:orization|entication)?|rbac|tenant|sandbox|signature)\s+(?:bypass\w*|skip(?:ped|s|ping)?|circumvent\w*|fail[- ]open)|bypass(?:es|ing)?\s+(?:auth(?:orization|entication)?|rbac|tenant|sandbox|signature|access\s+control)|unauthenticated\s+(?:access|caller|request|endpoint|admin)|unsigned\s+(?:session|token|jwt))\b/i;

const P0_SECRET_LEAK_EXEMPT_RE =
  /\b(?:(?:credential|secret|token|password|api[_ -]?key|private\s+key)s?\s+(?:leak\w*|expos(?:e|ed|es|ure)|logged|committed|disclos\w*|exfiltrat\w*)|(?:leak|expos|exfiltrat|logs?|logging|prints?|printing|commits?)\w*\s+(?:(?:a|the|raw|plaintext|user|auth|session)\s+){0,3}(?:credential|secret|token|password|api[_ -]?key|private\s+key)s?)\b/i;

const P0_DATA_LOSS_EXEMPT_RE =
  /\b(?:(?:permanent|persistent|irreversible|silent)\s+(?:data\s+loss|data\s+corruption|overwrite|deletion|truncation)|(?:causes?|causing|leads?\s+to|results?\s+in)\s+(?:permanent\s+|persistent\s+|silent\s+)?data\s+loss|(?:overwrites?|corrupts?|destroys?|wipes?|erases?|deletes?|drops?|truncat(?:es?|ing))\s+(?:(?:existing|unrelated|user|customer|committed|persisted|stored|production|all|wrong)\s+){0,3}(?:user\s+data|customer\s+(?:data|records?|rows?)|database|db\s+(?:rows?|records?|tables?)|records?|rows?|tables?|(?:user|persisted|stored|disk)\s+files?|files?\s+on\s+disk|backups?|ledger|journal|wal|store|storage)|silently\s+(?:overwrites?|corrupts?|drops?|deletes?|truncat(?:es?|ing))\s+(?:(?:existing|user|customer|committed|persisted|saved)\s+){0,3}(?:data|records?|rows?|writes?|files?|entries)|destructive\s+(?:migration|overwrite|delete|deletion|drop|truncat\w*))\b/i;

const P0_FATAL_CRASH_EXEMPT_RE =
  /\b(?:fatal\s+crash|process\s+crash|crash(?:es|ing)?\s+(?:the\s+)?(?:process|server|worker|daemon|runtime|event\s+loop|main\s+thread)|(?:uncaught|unhandled)\s+(?:typeerror|referenceerror|rangeerror|runtimeerror|exception|error|promise\s+rejection)\s+(?:crash(?:es|ing)?|terminat(?:es|ing)|kills?|aborts?|brings?\s+down)\s+(?:the\s+)?(?:process|server|worker|daemon|runtime)|segfault|segmentation\s+fault|sigsegv|sigabrt|abort\s+trap|out\s+of\s+memory|\boom\b|heap\s+exhaustion|stack\s+overflow|deadlocks?|livelock|infinite\s+(?:loop|recursion)|(?:kernel|process|rust)\s+panic(?:s|king)?)\b/i;

const BROKEN_TEST_BUILD_RE =
  /\b(?:breaks?\s+(?:existing\s+)?(?:tests?|build|compilation|typecheck|ci)|(?:existing\s+)?(?:tests?|build|compilation|typecheck)\s+(?:fails?|failures?|broken)|(?:build|test)\s+failure|syntax\s+error\s+(?:prevents?|breaks?)|compile\s+error|fails?\s+to\s+(?:compile|build|start|boot))\b/i;

const CONFIRMED_P0_CATEGORIES = new Set<string>([
  'auth_bypass',
  'injection', 'sql_injection', 'command_injection', 'shell_injection', 'code_injection', 'prompt_injection',
  'xss', 'ssrf', 'rce', 'path_traversal', 'privilege_escalation', 'idor', 'csrf', 'open_redirect',
  'secret_leak', 'credential_leak', 'secrets_leak', 'credentials_leak',
  'uncapped_spend',
  'oom', 'deadlock', 'segfault', 'fatal_crash', 'process_crash',
  'broken_test', 'test_failure', 'broken_build', 'build_failure', 'compile_error',
]);

const INJECTION_HAZARD_CATEGORIES = new Set<string>([
  'injection', 'sql_injection', 'command_injection', 'shell_injection', 'code_injection', 'prompt_injection',
  'template_injection', 'ldap_injection', 'header_injection', 'xss', 'ssrf', 'rce', 'path_traversal', 'open_redirect',
]);

const AUTH_HAZARD_CATEGORIES = new Set<string>([
  'auth', 'auth_bypass', 'authorization', 'authentication', 'privilege_escalation', 'idor', 'csrf',
  'trust_boundary', 'trust_boundary_bypass', 'trust_boundary_violation',
]);

const HIGH_SEVERITY_CATEGORIES = new Set<string>([
  ...CONFIRMED_P0_CATEGORIES,
  ...FORCED_CRITICAL_CLASSES,
  'security', 'auth', 'authorization', 'authentication', 'privacy', 'pii', 'crypto', 'trust_boundary',
  'data_corruption', 'corruption', 'crash', 'fatal', 'unhandled_error', 'unhandled_exception', 'panic',
  'syntax_error',
]);

function detectHazardClass(category: string | undefined, summary: string): HazardClass | null {
  const cat = normalizeCategoryKey(category);
  if (cat === 'data_loss' || cat === 'data_corruption' || cat === 'corruption') return 'data_loss';
  if (INJECTION_HAZARD_CATEGORIES.has(cat)) return 'injection';
  if (AUTH_HAZARD_CATEGORIES.has(cat)) return 'auth';
  if (cat === 'security' || cat === 'crypto') {
    const isInj = INJECTION_HAZARD_RE.test(summary);
    const isAuth = AUTH_HAZARD_RE.test(summary);
    if (isInj && !isAuth) return 'injection';
    if (isAuth && !isInj) return 'auth';
    return 'security';
  }
  if (cat === 'privacy' || cat === 'pii' || cat === 'secret_leak' || cat === 'credential_leak' || cat === 'secrets_leak' || cat === 'credentials_leak') {
    return 'privacy';
  }
  if (cat === 'uncapped_spend') return 'spend';
  if (cat === 'concurrency' || cat === 'race' || cat === 'deadlock') return 'concurrency';
  if (cat === 'performance') return 'performance';
  if (cat === 'style' || cat === 'nit' || cat === 'formatting' || cat === 'naming' || cat === 'docs' || isTestGapCategory(cat)) {
    return 'style';
  }
  if (DATA_LOSS_HAZARD_RE.test(summary)) return 'data_loss';
  if (PRIVACY_HAZARD_RE.test(summary)) return 'privacy';
  if (INJECTION_HAZARD_RE.test(summary)) return 'injection';
  if (AUTH_HAZARD_RE.test(summary)) return 'auth';
  if (GENERIC_SECURITY_HAZARD_RE.test(summary)) return 'security';
  if (SPEND_HAZARD_RE.test(summary)) return 'spend';
  if (CONCURRENCY_HAZARD_RE.test(summary)) return 'concurrency';
  if (PERF_HAZARD_RE.test(summary)) return 'performance';
  return null;
}

export function isConfirmedP0Blocker(
  finding: Pick<CandidateFinding, 'advisory' | 'category' | 'summary'>,
  brokenUntouchedTest = false,
): boolean {
  if (finding.advisory) return false;
  if (brokenUntouchedTest) return true;
  const cat = normalizeCategoryKey(finding.category);
  if (CONFIRMED_P0_CATEGORIES.has(cat)) return true;
  const summary = finding.summary ?? '';
  return (
    P0_SECURITY_EXEMPT_RE.test(summary) ||
    P0_SECRET_LEAK_EXEMPT_RE.test(summary) ||
    P0_DATA_LOSS_EXEMPT_RE.test(summary) ||
    SPEND_HAZARD_RE.test(summary) ||
    P0_FATAL_CRASH_EXEMPT_RE.test(summary) ||
    BROKEN_TEST_BUILD_RE.test(summary)
  );
}

function categorySeverityRank(category: string | undefined, confirmedP0 = false): number {
  const cat = normalizeCategoryKey(category);
  if (!cat) return 2;
  if (confirmedP0 || CONFIRMED_P0_CATEGORIES.has(cat)) return 4;
  if (cat === 'trust_boundary_violation' || cat === 'trust_boundary_bypass' || cat === 'trust_boundary') return 3;
  if (HIGH_SEVERITY_CATEGORIES.has(cat) || (ALWAYS_BLOCKING_VERIFIED_CLASSES as readonly string[]).includes(cat)) return 4;
  if (
    cat === 'correctness' || cat === 'concurrency' || cat === 'race' ||
    cat === 'api_contract' || cat === 'state_machine' || cat === 'state_machines' ||
    cat === 'data_migration' || cat === 'gate_integrity' || cat === 'enum_completeness'
  ) {
    return 3;
  }
  if (
    cat === 'edge_case' || cat === 'hardening' || cat === 'performance' ||
    cat === 'maintainability' || cat === 'completeness' || cat === 'simplification'
  ) {
    return 1;
  }
  if (cat === 'style' || cat === 'nit' || cat === 'formatting' || cat === 'naming' || cat === 'docs' || isTestGapCategory(cat)) {
    return 0;
  }
  return 2;
}

function categoryMergePriority(category: string | undefined): number {
  const cat = normalizeCategoryKey(category);
  if (!cat) return 0;
  if ((FORCED_CRITICAL_CLASSES as readonly string[]).includes(cat)) return 5;
  if (HIGH_SEVERITY_CATEGORIES.has(cat) || (ALWAYS_BLOCKING_VERIFIED_CLASSES as readonly string[]).includes(cat)) return 4;
  if (categorySeverityRank(cat) >= 3) return 3;
  if (categorySeverityRank(cat) >= 1) return 2;
  return 1;
}

function quotesOverlap(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const normA = normalizeCodeText(a);
  const normB = normalizeCodeText(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  return normA.length >= 12 && normB.length >= 12 && (normA.includes(normB) || normB.includes(normA));
}

function extractRootSymbols(summary: string, quote?: string): Set<string> {
  const out = new Set<string>();
  const add = (raw: string) => {
    const clean = raw.toLowerCase();
    if (clean.length >= 3 && !SYMBOL_STOP_WORDS.has(clean) && !STOP_WORDS.has(clean)) {
      out.add(clean);
    }
  };
  for (const m of summary.matchAll(/`([^`]+)`/g)) {
    for (const part of m[1]!.split(/[^A-Za-z0-9_]+/)) {
      if (part.length >= 3) add(part);
    }
  }
  for (const m of summary.matchAll(/\b(?:[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\b/g)) {
    add(m[0]!);
  }
  for (const m of summary.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/g)) {
    add(m[1]!);
  }
  if (quote) {
    // Only extract callee names from quote (not generic shared arguments across distinct statements on one line).
    for (const m of quote.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/g)) {
      add(m[1]!);
    }
  }
  return out;
}

const TIGHT_HUNK_PROXIMITY = 5;

function extractQuoteCallees(quote: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!quote) return out;
  for (const m of quote.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/g)) {
    const clean = m[1]!.toLowerCase();
    if (!SYMBOL_STOP_WORDS.has(clean) && !STOP_WORDS.has(clean)) out.add(clean);
  }
  return out;
}

function extractAnchorTokens(quote: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!quote) return out;
  for (const m of quote.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g)) {
    const clean = m[0]!.toLowerCase();
    if (!SYMBOL_STOP_WORDS.has(clean) && !STOP_WORDS.has(clean)) out.add(clean);
  }
  return out;
}

function inSameDiffHunk(diffHunks: HunkMap | null, filePath: string, lineA: number, lineB: number): boolean {
  if (Math.abs(lineA - lineB) > TIGHT_HUNK_PROXIMITY) return false;
  if (diffHunks === null) return true;
  const key = normalizePath(filePath);
  if (!Object.hasOwn(diffHunks, key)) return false;
  const ranges = diffHunks[key]!;
  if (ranges === 'whole') return true;
  return ranges.some(([a, b]) => lineA >= a - 1 && lineA <= b + 1 && lineB >= a - 1 && lineB <= b + 1);
}

function mechanismTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/`/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

function mechanismSimilarity(a: string, b: string): { overlap: number; jaccard: number } {
  const tokA = mechanismTokens(a);
  const tokB = mechanismTokens(b);
  let overlap = 0;
  for (const t of tokA) if (tokB.has(t)) overlap++;
  const union = tokA.size + tokB.size - overlap;
  return { overlap, jaccard: union > 0 ? overlap / union : 0 };
}

export function rootCauseSignature(finding: CandidateFinding, anchor: PathLineAnchor): string {
  if (finding.rootCauseKey?.trim()) return finding.rootCauseKey.trim().toLowerCase();
  const cat = (finding.category ?? 'general').toLowerCase().trim();
  const tokens = [...mechanismTokens(finding.summary)].sort().slice(0, 5).join('-');
  return anchor.path + ':' + cat + ':' + (tokens || String(anchor.line));
}

function isConfidenceFloorOnly(reasons: readonly BlockerRejectionReason[] | undefined): boolean {
  return Boolean(reasons && reasons.length === 1 && reasons[0] === 'below_blocking_confidence_floor');
}

function sameRootCause(
  existing: CanonicalFinding,
  candidate: CandidateFinding,
  candidateAnchors: PathLineAnchor[],
  candidateKey: string,
  proximity: number,
  candidateBlocking: boolean,
  diffHunks: HunkMap | null,
  existingForcedCritical: boolean,
  candidateBelowConfidenceFloor = false,
): boolean {
  // Partition defects and advisories per review-army.md: never merge advice with a defect.
  if (Boolean(existing.advisory) !== Boolean(candidate.advisory)) return false;

  const candExplicitKey = candidate.rootCauseKey?.trim().toLowerCase();
  if (existing.explicitRootCauseKey && candExplicitKey && existing.explicitRootCauseKey === candExplicitKey) {
    return true;
  }
  if (candExplicitKey && existing.rootCauseKey === candidateKey) return true;
  const hasConflictingExplicitKeys = Boolean(
    existing.explicitRootCauseKey && candExplicitKey && existing.explicitRootCauseKey !== candExplicitKey,
  );

  const existingPrimary = existing.anchors[0];
  const candidatePrimary = candidateAnchors[0];
  if (!existingPrimary || !candidatePrimary) return false;

  const sameFile = existingPrimary.path === candidatePrimary.path;
  const dist = sameFile ? Math.abs(existingPrimary.line - candidatePrimary.line) : Infinity;
  const catConflict =
    Boolean(existing.category && candidate.category) &&
    normalizeCategoryKey(existing.category) !== normalizeCategoryKey(candidate.category);
  const hazA = detectHazardClass(existing.category, existing.summary);
  const hazB = detectHazardClass(candidate.category, candidate.summary);
  const candForcedCritical = isForcedCriticalClass(candidate);
  const distinctHazards = hazA !== null && hazB !== null && hazA !== hazB;
  const forcedMismatch = existingForcedCritical !== candForcedCritical && (catConflict || hazA !== hazB);
  if (distinctHazards || forcedMismatch) return false;

  const sameQuote = quotesOverlap(existing.quote, candidate.quote);
  const tokA = mechanismTokens(existing.summary);
  const tokB = mechanismTokens(candidate.summary);
  let overlap = 0;
  let nonQuoteOverlap = 0;
  const quoteToks = sameQuote ? mechanismTokens(existing.quote + ' ' + (candidate.quote ?? '')) : null;
  for (const t of tokA) {
    if (tokB.has(t)) {
      overlap++;
      if (!quoteToks || !quoteToks.has(t)) nonQuoteOverlap++;
    }
  }
  const union = tokA.size + tokB.size - overlap;
  const jaccard = union > 0 ? overlap / union : 0;

  const sameHazardSameLine = hazA === hazB && (!catConflict || hazA === null);
  const sameHazardAdjacent = hazA === hazB && !catConflict;
  const existingTightEligible = existing.blocking || isConfidenceFloorOnly(existing.downgradeReasons);
  const candidateTightEligible = candidateBlocking || candidateBelowConfidenceFloor;
  const tightBase = sameFile && existingTightEligible && candidateTightEligible;

  if (tightBase && sameHazardSameLine && dist === 0) {
    const symA = extractRootSymbols(existing.summary, existing.quote);
    const symB = extractRootSymbols(candidate.summary, candidate.quote);
    let sharedSym = 0;
    for (const s of symA) if (symB.has(s)) sharedSym++;
    if (sameQuote || sharedSym >= 1 || (overlap >= 2 && jaccard >= 0.20)) return true;
  }

  if (hasConflictingExplicitKeys) return false;

  if (
    tightBase &&
    sameHazardAdjacent &&
    dist > 0 &&
    dist <= TIGHT_HUNK_PROXIMITY &&
    inSameDiffHunk(diffHunks, existingPrimary.path, existingPrimary.line, candidatePrimary.line)
  ) {
    const symA = extractRootSymbols(existing.summary, existing.quote);
    const symB = extractRootSymbols(candidate.summary, candidate.quote);
    let sharedSym = 0;
    for (const s of symA) if (symB.has(s)) sharedSym++;

    const calleesA = extractQuoteCallees(existing.quote);
    const calleesB = extractQuoteCallees(candidate.quote);
    let sharedCalleeMatch = false;
    for (const c of calleesA) if (symB.has(c)) { sharedCalleeMatch = true; break; }
    if (!sharedCalleeMatch) {
      for (const c of calleesB) if (symA.has(c)) { sharedCalleeMatch = true; break; }
    }

    const anchorA = extractAnchorTokens(existing.quote);
    const anchorB = extractAnchorTokens(candidate.quote);
    const sharedAnchors = new Set<string>();
    for (const a of anchorA) if (anchorB.has(a)) sharedAnchors.add(a);
    let summaryOverlapOutsideAnchor = 0;
    if (sharedAnchors.size > 0) {
      for (const t of tokA) {
        if (tokB.has(t) && !sharedAnchors.has(t)) summaryOverlapOutsideAnchor++;
      }
    }

    if (
      sameQuote ||
      (overlap >= 2 && nonQuoteOverlap >= 1 && jaccard >= 0.12) ||
      (sharedSym >= 1 && (overlap >= 2 || sharedCalleeMatch)) ||
      (sharedAnchors.size >= 1 && summaryOverlapOutsideAnchor >= 1)
    ) {
      return true;
    }
  }

  const matchesCause = !catConflict
    ? (sameQuote && overlap >= 1 && nonQuoteOverlap >= 1) ||
      (overlap >= 2 && nonQuoteOverlap >= 1 && jaccard >= 0.45)
    : (sameFile && sameQuote && overlap >= 2 && nonQuoteOverlap >= 1 && jaccard >= 0.35) ||
      (sameFile && dist <= 2 && overlap >= 2 && nonQuoteOverlap >= 1 && jaccard >= 0.45);

  if (sameFile && dist <= proximity && matchesCause) return true;

  for (const a of existing.anchors) {
    for (const b of candidateAnchors) {
      if (a.path === b.path && Math.abs(a.line - b.line) <= 2 && a.role !== b.role && matchesCause) {
        return true;
      }
    }
  }

  return false;
}

function mergeAnchors(base: PathLineAnchor[], incoming: PathLineAnchor[]): PathLineAnchor[] {
  const seen = new Set(base.map((a) => formatAnchor(a)));
  const out = [...base];
  for (const anchor of incoming) {
    const key = formatAnchor(anchor);
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ ...anchor, role: 'secondary' });
    }
  }
  return out;
}

function nonBlockingSeverityRank(sev: ReviewSeverity): number {
  if (sev === 'MEDIUM') return 2;
  if (sev === 'LOW') return 1;
  return 0;
}

interface BlockerRankMeta {
  forcedCritical: boolean;
  confirmedP0: boolean;
  alwaysBlocking: boolean;
  inDiffHunk: boolean;
  inDiffStrict: boolean;
  evidenceScore: number;
  isTestFile: boolean;
}

function recordMergedSummary(target: CanonicalFinding, summary: string): void {
  const trimmed = summary.trim();
  if (!trimmed || trimmed === target.summary.trim()) return;
  if (!target.mergedSummaries) target.mergedSummaries = [trimmed];
  else if (!target.mergedSummaries.includes(trimmed)) target.mergedSummaries.push(trimmed);
}

function computeEvidenceScore(finding: CandidateFinding, decision: BlockerGateDecision): number {
  let score = 0;
  if (decision.sourceVerified === true) score += 2;
  if (isConcreteText(finding.quote)) score += 1;
  if (isConcreteText(finding.trigger)) score += 1;
  if (isConcreteText(finding.executionTrace)) score += 1;
  if (isConcreteText(finding.callerGuardEvidence)) score += 1;
  if (decision.anchors.length > 1) score += 1;
  return score;
}

export function verifyAndDeduplicateFindings(
  findings: CandidateFindingInput[],
  opts: PrecisionFilterOptions = {},
): PrecisionFilterResult {
  const proximity = opts.dedupLineProximity ?? 25;
  const diffHunks = resolveDiffHunks(opts);
  const diffContext = opts.diffContextLines ?? HUNK_CONTEXT_LINES;
  const reader = opts.readFile ?? (opts.repoRoot ? defaultRepoReader(opts.repoRoot) : undefined);
  const preImageReader =
    opts.preImageReadFile ??
    (!opts.readFile && opts.repoRoot && opts.diffBase && diffHunks !== null
      ? createGitPreImageReader(opts.repoRoot, opts.diffBase)
      : undefined);
  const gateOpts: PrecisionFilterOptions = { ...opts, diffHunks, preImageReadFile: preImageReader };
  const dropped: DroppedFinding[] = [];
  const mergedDuplicates: MergedDuplicate[] = [];
  const canonicals: CanonicalFinding[] = [];
  const rankMeta = new Map<CanonicalFinding, BlockerRankMeta>();
  const outsideDiffCandidates = new Map<CanonicalFinding, CandidateFindingInput[]>();
  const recordOutsideDiffCandidate = (target: CanonicalFinding, dec: BlockerGateDecision, raw: CandidateFindingInput): void => {
    if (!dec.blocking && dec.reasons.length === 1 && dec.reasons[0] === 'outside_diff_preexisting') {
      const list = outsideDiffCandidates.get(target);
      if (list) list.push(raw);
      else outsideDiffCandidates.set(target, [raw]);
    }
  };
  const fileOnlyInDiffCause = new Map<CanonicalFinding, string>();
  const recordFileOnlyInDiffCause = (target: CanonicalFinding, f: CandidateFinding, primaryPath: string): void => {
    if (diffHunks === null || f.cause === undefined || f.cause.line !== undefined) return;
    const resolvedCause = { ...f.cause, path: resolveFallbackPath(f.cause.path, reader, preImageReader, diffHunks) };
    if (
      isValidCauseAnchor(resolvedCause, diffHunks, reader) &&
      normalizePath(resolvedCause.path) !== normalizePath(primaryPath) &&
      locusOf({ cause: resolvedCause }, diffHunks, null, diffContext) !== 'outside'
    ) {
      fileOnlyInDiffCause.set(target, normalizePath(resolvedCause.path));
    }
  };

  for (const rawFinding of findings) {
    const decision = evaluateBlockerGate(rawFinding, gateOpts);
    if (decision.action === 'drop') {
      dropped.push({ finding: rawFinding, reasons: decision.reasons });
      continue;
    }
    const finding = normalizeCandidate(rawFinding)!;

    const rawNormalizedFile = normalizeRepoPath(finding.path);
    const normalizedFile = rawNormalizedFile
      ? resolveFallbackPath(rawNormalizedFile, reader, preImageReader, diffHunks)
      : null;
    const primary = decision.anchors[0] ?? (normalizedFile ? { path: normalizedFile, line: 0, role: 'primary' as const } : null);
    if (!primary) {
      dropped.push({ finding: rawFinding, reasons: ['missing_primary_line_anchor'] });
      continue;
    }

    const candForcedCritical = isForcedCriticalClass(finding);
    const candBrokenTest =
      decision.anchors[0] !== undefined &&
      (diffHunks !== null
        ? breaksTest(
            {
              path: decision.anchors[0].path,
              line: decision.anchors[0].line,
              category: finding.category,
              severity: decision.blocking ? 'CRITICAL' : finding.severity,
            },
            diffHunks,
          )
        : isTestGapCategory(finding.category) && isTestFile(decision.anchors[0].path));
    const candConfirmedP0 = isConfirmedP0Blocker(finding, candBrokenTest);
    const candCatKey = normalizeCategoryKey(finding.category);
    const candIsTrustBoundaryTag = candCatKey === 'trust_boundary_violation' || candCatKey === 'trust_boundary_bypass';
    const candAlwaysBlocking = isAlwaysBlockingClass(finding) && (!candIsTrustBoundaryTag || candConfirmedP0);
    const candInDiffHunk =
      diffHunks !== null &&
      decision.anchors[0] !== undefined &&
      locusOf({ path: decision.anchors[0].path, line: decision.anchors[0].line }, diffHunks, null, diffContext) !== 'outside';
    const candInDiffStrict =
      diffHunks !== null &&
      decision.anchors[0] !== undefined &&
      inHunks(diffHunks, decision.anchors[0].path, decision.anchors[0].line, 0);
    const candEvidenceScore = computeEvidenceScore(finding, decision);
    const candIsTestFile = isTestPath(primary.path);

    const sourceLabel = typeof finding.specialist === 'string' && finding.specialist.trim()
      ? finding.specialist.trim()
      : 'core';
    const key = rootCauseSignature(finding, primary);
    const candBelowConfidenceFloor = !decision.blocking && isConfidenceFloorOnly(decision.reasons);
    const existing = decision.anchors.length > 0
      ? canonicals.find((c) =>
          sameRootCause(
            c,
            finding,
            decision.anchors,
            key,
            proximity,
            decision.blocking,
            diffHunks,
            Boolean(rankMeta.get(c)?.forcedCritical),
            candBelowConfidenceFloor,
          ),
        )
      : undefined;

    if (existing) {
      if (!existing.confirmedBy.includes(sourceLabel)) existing.confirmedBy.push(sourceLabel);
      const existingMeta = rankMeta.get(existing);
      if (existingMeta) {
        existingMeta.forcedCritical = existingMeta.forcedCritical || candForcedCritical;
        existingMeta.confirmedP0 = existingMeta.confirmedP0 || candConfirmedP0;
        existingMeta.alwaysBlocking = existingMeta.alwaysBlocking || candAlwaysBlocking;
        existingMeta.inDiffHunk = existingMeta.inDiffHunk || candInDiffHunk;
        existingMeta.inDiffStrict = existingMeta.inDiffStrict || candInDiffStrict;
        existingMeta.evidenceScore = Math.max(existingMeta.evidenceScore, candEvidenceScore);
        existingMeta.isTestFile = existingMeta.isTestFile && candIsTestFile;
      }
      if (categoryMergePriority(finding.category) > categoryMergePriority(existing.category)) {
        existing.category = finding.category;
      }
      if (decision.blocking && !existing.blocking) {
        const previousSummary = existing.summary;
        existing.path = primary.path;
        existing.line = primary.line;
        existing.anchors = mergeAnchors(decision.anchors, existing.anchors);
        existing.blocking = true;
        existing.severity = 'CRITICAL';
        existing.summary = finding.summary.trim();
        recordMergedSummary(existing, previousSummary);
        if (finding.quote?.trim()) existing.quote = finding.quote.trim();
        if (finding.trigger?.trim()) existing.trigger = finding.trigger.trim();
        if (finding.executionTrace?.trim()) existing.executionTrace = finding.executionTrace.trim();
        if (typeof finding.fix === 'string' && finding.fix.trim()) existing.fix = finding.fix.trim();
        existing.downgradeReasons = undefined;
        existing.calibratedReadOnly = existing.calibratedReadOnly || decision.calibratedReadOnly;
      } else {
        existing.anchors = mergeAnchors(existing.anchors, decision.anchors);
        recordMergedSummary(existing, finding.summary);
        if (decision.action === 'needs_evidence' && !existing.blocking && existing.severity !== 'CRITICAL') {
          existing.severity = 'CRITICAL';
          existing.downgradeReasons = decision.reasons;
        } else if (
          !existing.blocking &&
          existing.severity !== 'CRITICAL' &&
          !decision.blocking &&
          decision.severity !== 'CRITICAL' &&
          nonBlockingSeverityRank(decision.severity) > nonBlockingSeverityRank(existing.severity)
        ) {
          existing.severity = decision.severity;
        }
      }
      const nextConf = finding.confidence ?? existing.confidence;
      if (nextConf > existing.confidence) existing.confidence = nextConf;
      if (!existing.trigger && finding.trigger) existing.trigger = finding.trigger;
      if (!existing.executionTrace && finding.executionTrace) existing.executionTrace = finding.executionTrace;
      if (!existing.fix && finding.fix) existing.fix = finding.fix;
      if (!existing.test_stub && finding.test_stub) existing.test_stub = finding.test_stub;
      if (!existing.evidence_paths && finding.evidence_paths) existing.evidence_paths = finding.evidence_paths;
      if (!existing.helper_target && finding.helper_target) existing.helper_target = finding.helper_target;
      if (!existing.fingerprint && finding.fingerprint) existing.fingerprint = finding.fingerprint;
      if (!existing.blocking) recordOutsideDiffCandidate(existing, decision, rawFinding);
      recordFileOnlyInDiffCause(existing, finding, existing.path);
      mergedDuplicates.push({
        absorbed: finding,
        intoRootCauseKey: existing.rootCauseKey,
        intoAnchor: existing.anchors[0] ? formatAnchor(existing.anchors[0]) : existing.path,
      });
      continue;
    }

    const noteReasons: BlockerRejectionReason[] | undefined =
      decision.action === 'needs_evidence' || (!decision.blocking && (finding.blocking === true || finding.severity === 'CRITICAL') && decision.reasons.length > 0)
        ? decision.reasons
        : decision.reasons.filter((r) => r === 'file_absent_at_head' || r === 'missing_primary_line_anchor');

    const canonical: CanonicalFinding = {
      path: primary.path,
      line: primary.line,
      anchors: decision.anchors,
      severity: decision.severity,
      blocking: decision.blocking,
      confidence: finding.confidence ?? (decision.blocking ? 9 : 6),
      category: finding.category,
      confirmedBy: [sourceLabel],
      summary: finding.summary.trim(),
      quote: finding.quote?.trim() ?? '',
      trigger: finding.trigger?.trim(),
      executionTrace: finding.executionTrace?.trim(),
      callerGuardEvidence: finding.callerGuardEvidence?.trim(),
      calibratedReadOnly: decision.calibratedReadOnly,
      downgradeReasons: noteReasons && noteReasons.length > 0 ? noteReasons : undefined,
      advisory: finding.advisory,
      test_stub: finding.test_stub,
      evidence_paths: finding.evidence_paths,
      helper_target: finding.helper_target,
      fingerprint: finding.fingerprint,
      fix: typeof finding.fix === 'string' ? finding.fix.trim() : undefined,
      rootCauseKey: key,
      explicitRootCauseKey: finding.rootCauseKey?.trim().toLowerCase(),
    };
    rankMeta.set(canonical, {
      forcedCritical: candForcedCritical,
      confirmedP0: candConfirmedP0,
      alwaysBlocking: candAlwaysBlocking,
      inDiffHunk: candInDiffHunk,
      inDiffStrict: candInDiffStrict,
      evidenceScore: candEvidenceScore,
      isTestFile: candIsTestFile,
    });
    recordOutsideDiffCandidate(canonical, decision, rawFinding);
    recordFileOnlyInDiffCause(canonical, finding, primary.path);
    canonicals.push(canonical);
  }

  const byOrder = (a: CanonicalFinding, b: CanonicalFinding) =>
    b.confidence - a.confidence || a.path.localeCompare(b.path) || a.line - b.line;
  const byBlockerOrder = (a: CanonicalFinding, b: CanonicalFinding) => {
    const ma = rankMeta.get(a);
    const mb = rankMeta.get(b);
    return (
      Number(Boolean(mb?.confirmedP0)) - Number(Boolean(ma?.confirmedP0)) ||
      Number(Boolean(mb?.alwaysBlocking)) - Number(Boolean(ma?.alwaysBlocking)) ||
      Number(Boolean(mb?.inDiffHunk)) - Number(Boolean(ma?.inDiffHunk)) ||
      b.confirmedBy.length - a.confirmedBy.length ||
      categorySeverityRank(b.category, Boolean(mb?.confirmedP0)) - categorySeverityRank(a.category, Boolean(ma?.confirmedP0)) ||
      b.confidence - a.confidence ||
      (mb?.evidenceScore ?? 0) - (ma?.evidenceScore ?? 0) ||
      Number(Boolean(mb?.inDiffStrict)) - Number(Boolean(ma?.inDiffStrict)) ||
      Number(Boolean(ma?.isTestFile)) - Number(Boolean(mb?.isTestFile)) ||
      a.path.localeCompare(b.path) ||
      a.line - b.line
    );
  };
  const acceptedBlockers = canonicals.filter((f) => f.blocking).sort(byBlockerOrder);
  const needsEvidence = canonicals.filter((f) => !f.blocking && f.severity === 'CRITICAL').sort(byOrder);
  const nonBlocking = canonicals.filter((f) => !f.blocking && f.severity !== 'CRITICAL').sort(byOrder);
  if (opts.dismissals !== undefined || opts.dismissalPath !== undefined) {
    const memoryResult = applyDismissalMemory({ acceptedBlockers, needsEvidence, nonBlocking }, opts);
    // Preserve findings whose file-only cause (e.g. deleted or modified config file) changed in the diff
    if (memoryResult.suppressed.length > 0 && fileOnlyInDiffCause.size > 0) {
      const stillSuppressed: SuppressedFinding[] = [];
      let restored = false;
      for (const s of memoryResult.suppressed) {
        const causePath = fileOnlyInDiffCause.get(s.finding);
        if (causePath) {
          memoryResult.stale_invalidations.push({
            finding_path: s.finding.path,
            finding_line: s.finding.line,
            dismissal_id: s.dismissal_id,
            reason: 'caller_modified',
            detail: `validated file-only cause at ${causePath} changed in diff`,
          });
          if (s.finding.blocking) {
            memoryResult.acceptedBlockers.push(s.finding);
            restored = true;
          } else if (s.finding.severity === 'CRITICAL') {
            memoryResult.needsEvidence.push(s.finding);
          } else {
            memoryResult.nonBlocking.push(s.finding);
          }
        } else {
          stillSuppressed.push(s);
        }
      }
      memoryResult.suppressed = stillSuppressed;
      if (restored) memoryResult.acceptedBlockers.sort(byBlockerOrder);
    }
    const callerModifiedKeys = new Set(
      memoryResult.stale_invalidations
        .filter((inv) => inv.reason === 'caller_modified')
        .map((inv) => `${normalizePath(inv.finding_path)}:${inv.finding_line}`),
    );
    if (callerModifiedKeys.size > 0) {
      const remainingNonBlocking: CanonicalFinding[] = [];
      let promoted = false;
      for (const f of memoryResult.nonBlocking) {
        const candidates = outsideDiffCandidates.get(f);
        if (candidates && callerModifiedKeys.has(`${normalizePath(f.path)}:${f.line}`)) {
          const hit = candidates
            .map((raw) => ({ raw, recheck: evaluateBlockerGate(raw, { ...opts, diffBase: undefined, diffText: undefined, diffHunks: null }) }))
            .find(({ recheck }) => recheck.action === 'keep_blocking');
          if (hit) {
            const norm = normalizeCandidate(hit.raw)!;
            f.blocking = true;
            f.severity = 'CRITICAL';
            f.downgradeReasons = undefined;
            f.calibratedReadOnly = hit.recheck.calibratedReadOnly;
            if (norm.quote?.trim()) f.quote = norm.quote.trim();
            if (norm.trigger?.trim()) f.trigger = norm.trigger.trim();
            if (norm.executionTrace?.trim()) f.executionTrace = norm.executionTrace.trim();
            memoryResult.acceptedBlockers.push(f);
            promoted = true;
            continue;
          }
        }
        remainingNonBlocking.push(f);
      }
      if (promoted) {
        memoryResult.acceptedBlockers.sort(byBlockerOrder);
        memoryResult.nonBlocking = remainingNonBlocking;
      }
    }
    return {
      ...memoryResult,
      dropped,
      mergedDuplicates,
    };
  }
  return {
    acceptedBlockers,
    needsEvidence,
    nonBlocking,
    dropped,
    mergedDuplicates,
  };
}

const DOC_EXTENSION_PATH = /\.(?:md|mdx|txt|rst|adoc)$/i;
const DOC_ASSET_EXT = /\.(?:png|jpe?g|gif|webp|svg|pdf)$/i;
const ROOT_DOC_BASENAME = /^(?:README|CHANGELOG|LICENSE|CONTRIBUTING|NOTICE|AUTHORS)(?:\.(?:md|mdx|txt|rst|adoc))?$/i;
const CODE_OR_FRONTEND_EXT = /\.(?:html?|css|scss|sass|less|[cm]?[jt]sx?|vue|svelte|sh|bash|zsh|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|sql|json|ya?ml|toml|graphql|proto|wasm)$/i;
const SKILL_OR_PROMPT_PATH = /(?:SKILL\.md(?:\.tmpl)?|(?:^|\/)(?:sections|specialists|references)\/|checklist\.md|gate-integrity\.md|greptile-triage\.md|TODOS-format\.md|(?:^|\/)(?:DRIVER|AGENTS|CLAUDE|CREW)\.md(?:\.tmpl)?$|\.tmpl$)/;
const TEST_CODE_EXT =
  '(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|dart|php|cs|exs?|c|cc|cpp|h|hpp|sh|bash|zsh|vue|svelte|gd|scala|lua)';
const TEST_FILENAME_CI = new RegExp(
  `(?:^|/)(?:test_[^/]+\\.py|tests?\\.py)$|(?:_test|_spec|\\.(?:test|spec))\\.${TEST_CODE_EXT}$`,
  'i',
);
const TEST_DIR_CI = /(?:^|\/)(?:tests?|__tests__|e2e|cypress|testdata)\//i;
const SPEC_DIR_CODE_CI = new RegExp(`(?:^|/)specs?/[^\\0]*\\.${TEST_CODE_EXT}$`, 'i');
const TEST_HELPERS_DIR_CI = /(?:^|\/)tests?\/helpers\//i;
const TEST_FILE_PATH_CS = /(?:^|\/)[^/]+Tests\/|(?:Test|Tests)\.(?:swift|java|kt|cs)$/;
const MAX_UNTRACKED_COUNT_BYTES = 4 * 1024 * 1024;
const UNTRACKED_READ_CHUNK_BYTES = 64 * 1024;

export function isTestPath(rawPath: string): boolean {
  const p = rawPath.trim().replace(/^\.\//, '').replace(/\\/g, '/');
  if (!p) return false;
  if (SKILL_OR_PROMPT_PATH.test(p)) return false;
  if (TEST_FILENAME_CI.test(p) || TEST_FILE_PATH_CS.test(p)) return true;
  if (TEST_HELPERS_DIR_CI.test(p)) return false;
  return TEST_DIR_CI.test(p) || SPEC_DIR_CODE_CI.test(p);
}

function countFileLines(filePath: string, sizeHint?: number): number {
  if (sizeHint !== undefined && sizeHint > MAX_UNTRACKED_COUNT_BYTES) {
    return SINGLE_PASS_TOTAL_LINE_LIMIT;
  }
  const chunk = Buffer.allocUnsafe(UNTRACKED_READ_CHUNK_BYTES);
  const fd = fs.openSync(filePath, 'r');
  try {
    let totalBytes = 0;
    let lines = 0;
    let lastByte = -1;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      totalBytes += n;
      if (totalBytes > MAX_UNTRACKED_COUNT_BYTES) {
        return SINGLE_PASS_TOTAL_LINE_LIMIT;
      }
      for (let i = 0; i < n; i++) {
        if (chunk[i] === 0x0a) lines++;
      }
      lastByte = chunk[n - 1]!;
    }
    if (totalBytes === 0) return 0;
    if (lastByte !== 0x0a) lines++;
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

function resolveGitDiffBase(repoRoot: string, diffBase: string): { topLevel: string; baseSha: string } {
  const rev = diffBase.trim();
  if (!rev || rev.startsWith('-')) {
    throw new Error(`Invalid diff base ref: ${JSON.stringify(diffBase)}`);
  }
  const probeOpts = { cwd: repoRoot, encoding: 'utf8' as const, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 };
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], probeOpts);
  if (top.error || top.status !== 0 || !top.stdout.trim()) {
    throw new Error(`Unable to resolve git repository root from: ${repoRoot}`);
  }
  const topLevel = top.stdout.trim();
  const gitOpts = { cwd: topLevel, encoding: 'utf8' as const, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 };
  const verified = spawnSync('git', ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`], gitOpts);
  if (verified.error || verified.status !== 0 || !verified.stdout.trim()) {
    throw new Error(`Unresolvable diff base ref: ${rev}`);
  }
  return { topLevel, baseSha: verified.stdout.trim() };
}

const STATE_MACHINE_NON_CODE_PATH =
  /(?:^|\/)(?:test|tests|spec|__tests__|fixtures?|docs?)\/|\.(?:test|spec)\.[a-z0-9]+$|_(?:test|spec)\.[a-z0-9]+$|\.(?:md|txt|json|ya?ml|lock)$/i;
// Mirrors SUBJECT / ACTION / words in lib/state-matrix.ts without pulling review-brief -> scripts/ into lib/ hook bundles.
const STATE_MACHINE_SUBJECT_WORDS = new Set([
  'proposal', 'proposals', 'propose', 'proposed', 'hold', 'holds', 'held', 'approval', 'approvals', 'pending',
]);
const STATE_MACHINE_ACTION_WORDS = new Set([
  'accept', 'accepted', 'accepts', 'approve', 'approved', 'approves', 'drop', 'dropped', 'drops',
  'reject', 'rejected', 'rejects', 'deny', 'denied', 'dismiss', 'dismissed', 'withdraw', 'withdrawn', 'release', 'released',
]);

function isStateMachineCandidatePath(normPath: string): boolean {
  return !isDocOnlyPath(normPath) && !isTestPath(normPath) && !STATE_MACHINE_NON_CODE_PATH.test(normPath);
}

function detectStateMachineLines(files: Map<string, Array<{ line: number; text: string }>>): boolean {
  let hasSubject = false;
  let hasAction = false;
  for (const [file, lines] of files) {
    if (!isStateMachineCandidatePath(file)) continue;
    for (const l of lines) {
      const words = l.text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map((w) => w.toLowerCase());
      for (const w of words) {
        if (STATE_MACHINE_SUBJECT_WORDS.has(w)) hasSubject = true;
        if (STATE_MACHINE_ACTION_WORDS.has(w)) hasAction = true;
        if (hasSubject && hasAction) return true;
      }
    }
  }
  return false;
}

function changedDiffLines(diff: string): Map<string, Array<{ line: number; text: string }>> {
  const out = new Map<string, Array<{ line: number; text: string }>>();
  let oldFile = '';
  let newFile = '';
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      oldFile = '';
      newFile = '';
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (raw.startsWith('--- ')) {
        oldFile = raw.slice(4).replace(/^a\//, '').replace(/\t.*$/, '');
        if (oldFile === '/dev/null') oldFile = '';
        continue;
      }
      if (raw.startsWith('+++ ')) {
        newFile = raw.slice(4).replace(/^b\//, '').replace(/\t.*$/, '');
        if (newFile === '/dev/null') newFile = '';
        continue;
      }
      if (raw.startsWith('index ')) continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    const file = newFile || oldFile;
    if (!file) continue;
    if (raw.startsWith('+')) {
      (out.get(file) ?? out.set(file, []).get(file)!).push({ line: newLine++, text: raw.slice(1) });
    } else if (raw.startsWith('-')) {
      (out.get(file) ?? out.set(file, []).get(file)!).push({ line: oldLine++, text: raw.slice(1) });
    } else if (!raw.startsWith('\\')) {
      oldLine += 1;
      newLine += 1;
    }
  }
  return out;
}

const MAX_TRACKED_DIFF_BYTES = 64 * 1024 * 1024;
const TRACKED_PATH_BATCH_SIZE = 200;

export function detectStateMachineInDiff(repoRoot: string, diffBase: string): 'true' | 'false' | 'unknown' {
  const { topLevel, baseSha } = resolveGitDiffBase(repoRoot, diffBase);
  const listOpts = { cwd: topLevel, encoding: 'utf8' as const, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 };
  const diffOpts = { cwd: topLevel, encoding: 'utf8' as const, timeout: 120_000, maxBuffer: MAX_TRACKED_DIFF_BYTES };
  const nameOnly = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', '-z', baseSha, '--'], listOpts);
  if (nameOnly.error || nameOnly.status !== 0) {
    throw new Error(`git diff --name-only failed for ${baseSha}`);
  }
  const candidateTracked = nameOnly.stdout
    .split('\0')
    .filter(Boolean)
    .filter((rel) => isStateMachineCandidatePath(rel.replace(/^\.\//, '').replace(/\\/g, '/')));

  const files = new Map<string, Array<{ line: number; text: string }>>();
  let hasUnscannedCode = false;
  for (let i = 0; i < candidateTracked.length; i += TRACKED_PATH_BATCH_SIZE) {
    const batch = candidateTracked.slice(i, i + TRACKED_PATH_BATCH_SIZE);
    const diff = spawnSync(
      'git',
      ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--unified=0', '--no-color', baseSha, '--', ...batch],
      diffOpts,
    );
    const errCode = (diff.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ENOBUFS' || errCode === 'ETIMEDOUT') {
      hasUnscannedCode = true;
      break;
    }
    if (diff.error || diff.status !== 0) {
      throw new Error(`git diff failed for ${baseSha}`);
    }
    for (const [file, lines] of changedDiffLines(diff.stdout)) {
      const existing = files.get(file);
      if (existing) existing.push(...lines);
      else files.set(file, lines);
    }
    if (detectStateMachineLines(files)) return 'true';
  }
  const untracked = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard'], listOpts);
  if (untracked.error || untracked.status !== 0) {
    throw new Error('git ls-files --others failed');
  }
  for (const rel of untracked.stdout.split('\0')) {
    if (!rel) continue;
    const norm = rel.replace(/^\.\//, '').replace(/\\/g, '/');
    const full = path.join(topLevel, rel);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile()) continue;
      if (st.size > MAX_UNTRACKED_COUNT_BYTES) {
        if (isStateMachineCandidatePath(norm)) hasUnscannedCode = true;
        continue;
      }
      const buf = fs.readFileSync(full);
      if (buf.subarray(0, 1024).includes(0)) continue;
      files.set(
        norm,
        buf.toString('utf8').split('\n').map((text, idx) => ({ line: idx + 1, text })),
      );
    } catch {
      if (isStateMachineCandidatePath(norm)) hasUnscannedCode = true;
    }
  }
  if (detectStateMachineLines(files)) return 'true';
  return hasUnscannedCode ? 'unknown' : 'false';
}

export function measureDiffLineSplit(repoRoot: string, diffBase: string): DiffLineSplit {
  const { topLevel, baseSha } = resolveGitDiffBase(repoRoot, diffBase);
  const gitOpts = { cwd: topLevel, encoding: 'utf8' as const, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 };
  const numstat = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--numstat', '-z', baseSha, '--'], gitOpts);
  if (numstat.error || numstat.status !== 0) {
    throw new Error(`git diff --numstat failed for ${baseSha}`);
  }
  const untracked = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard'], gitOpts);
  if (untracked.error || untracked.status !== 0) {
    throw new Error('git ls-files --others failed');
  }

  let prodDiffLines = 0;
  let testDiffLines = 0;
  const seenPaths = new Set<string>();
  const changedPaths: string[] = [];
  const addPath = (raw: string) => {
    const cleaned = raw.trim().replace(/^\.\//, '').replace(/\\/g, '/');
    if (cleaned && !seenPaths.has(cleaned)) {
      seenPaths.add(cleaned);
      changedPaths.push(cleaned);
    }
  };

  const tokens = numstat.stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const firstTab = tok.indexOf('\t');
    const secondTab = firstTab >= 0 ? tok.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) continue;
    const addRaw = tok.slice(0, firstTab);
    const delRaw = tok.slice(firstTab + 1, secondTab);
    const pathPart = tok.slice(secondTab + 1);
    const lines = addRaw === '-' || delRaw === '-' ? 1 : (Number(addRaw) || 0) + (Number(delRaw) || 0);
    if (pathPart === '') {
      const oldPath = tokens[i + 1] ?? '';
      const newPath = tokens[i + 2] ?? '';
      i += 2;
      addPath(oldPath);
      addPath(newPath);
      if (oldPath && newPath && isTestPath(oldPath) && isTestPath(newPath)) testDiffLines += lines;
      else prodDiffLines += lines;
    } else {
      addPath(pathPart);
      if (isTestPath(pathPart)) testDiffLines += lines;
      else prodDiffLines += lines;
    }
  }

  for (const rel of untracked.stdout.split('\0')) {
    if (!rel) continue;
    addPath(rel);
    const full = path.join(topLevel, rel);
    let lines = 0;
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) lines = 1;
      else if (st.isFile()) lines = countFileLines(full, st.size);
      else lines = SINGLE_PASS_TOTAL_LINE_LIMIT;
    } catch {
      lines = SINGLE_PASS_TOTAL_LINE_LIMIT;
    }
    if (isTestPath(rel)) testDiffLines += lines;
    else prodDiffLines += lines;
  }

  return {
    totalDiffLines: prodDiffLines + testDiffLines,
    prodDiffLines,
    testDiffLines,
    changedPaths,
  };
}

const AUTH_SECURITY_PATH =
  /(?:auth|token|session|secret|cred|crypt|cipher|jwt|oauth|rbac|acl|perm|role|guard|redact|sanitiz|sandbox|policy|exec|spawn|shell|cookie|csrf|cors|webhook|(?:^|[/._-])secur|secur(?:e|ed|es|ing|ity)|(?:(?:^|\/)Info\.plist|-Info\.plist|\.(?:entitlements|xcprivacy))$)/i;
const MIGRATION_PATH =
  /(?:migrations?\/|schema\.(?:sql|prisma|rb|ts)|\.sql$|drizzle\/|alembic\/|knexfile|db\/migrate)/i;
const API_CONTRACT_PATH =
  /(?:routes?\/|controllers?\/|endpoints?\/|handlers?\/|openapi|swagger|graphql|\.graphql$|\.proto$|rpc|api\/)/i;
const FRONTEND_DESIGN_PATH =
  /\.(?:css|scss|sass|less|html|jsx|tsx|vue|svelte)$|(?:^|\/)(?:components|pages|views|ui|styles)\//i;
const PERFORMANCE_PATH =
  /(?:^|\/)(?:quer(?:y|ies)|cache|pool|worker|queue|batch|stream|database|repository|store|loader|search|perf)(?:[._/-]|$)/i;
const STATE_MACHINE_PATH =
  /(?:state[-_]?machine|fsm|reducer|transition|workflow|lifecycle|pipeline|status[-_]?enum)/i;
const LOCKFILE_PATH =
  /(?:^|\/)(?:package-lock\.json|packages\.lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|Pipfile\.lock|poetry\.lock|uv\.lock|composer\.lock|Podfile\.lock|pubspec\.lock|deno\.lock|mix\.lock|flake\.lock|go\.sum)$/i;
const MONEY_GATE_CONCURRENCY_PATH =
  /(?:^|\/|[-_.])(?:billing|payment|payments|invoice|invoices|charge|charges|refund|refunds|ledger|money|pricing|stripe|checkout|spend|budget|quota|(?:pre)?gate|gates|ship-(?:queue|merge|receipt|run|mechanical|policy|release)|review-(?:precision|verdict|depth|plan|risk|ledger)|ci-carry|tree-receipt|skill-contract|careful|(?:un)?freeze|consent|mutex|semaphore|rwlock|deadlock|concurren\w*|atomic|wal|transaction|transactions|occ)(?:[._/-]|$)|(?:^|\/|[-_])lock(?:s|ing|er)?(?:\.(?:[cm]?[jt]s|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|sh)|$|[/_-](?!icon|svg|img|image|badge|glyph|ui))|(?:^|\/)(?:setup|install\.sh)$/i;

const CHECKLIST_PATHS: Record<FocusedSpecialist, string> = {
  security: 'review/specialists/security.md',
  'data-migration': 'review/specialists/data-migration.md',
  'api-contract': 'review/specialists/api-contract.md',
  design: 'review/design-checklist.md',
  performance: 'review/specialists/performance.md',
  'state-machines': 'review/specialists/state-machines.md',
  testing: 'review/specialists/testing.md',
  maintainability: 'review/specialists/maintainability.md',
  simplification: 'review/specialists/simplification.md',
  'cross-cutting': 'review/specialists/cross-cutting.md',
};

function scopeTrue(scope: SpecialistSelectionInput['scope'], key: string): boolean {
  const val = scope?.[key];
  return val === true || val === 'true';
}

const APPLE_SECURITY_CONFIG_PATH = /(?:(?:^|\/)Info\.plist|-Info\.plist|\.(?:plist|entitlements|xcprivacy))$/i;

export function isDocOnlyPath(p: string): boolean {
  const norm = p.replace(/^\.\//, '').replace(/\\/g, '/');
  if (!norm || SKILL_OR_PROMPT_PATH.test(norm) || CODE_OR_FRONTEND_EXT.test(norm) || APPLE_SECURITY_CONFIG_PATH.test(norm)) return false;
  return DOC_EXTENSION_PATH.test(norm) || ROOT_DOC_BASENAME.test(norm) || (/^docs\//i.test(norm) && DOC_ASSET_EXT.test(norm));
}

export function isPureDocsDiff(paths: string[]): boolean {
  return paths.length > 0 && paths.every(isDocOnlyPath);
}

export interface HighRiskSignals {
  pureDocs: boolean;
  isLargeDiff: boolean;
  hasAuth: boolean;
  hasLargeBackend: boolean;
  hasMigrations: boolean;
  hasApi: boolean;
  hasFrontend: boolean;
  hasPerf: boolean;
  hasStateMachine: boolean;
  hasMoneyGateConcurrency: boolean;
  highRiskTriggers: string[];
}

function resolveDiffLineSplit(
  paths: string[],
  diffLines: number,
  prodDiffLinesInput?: number,
  testDiffLinesInput?: number,
): { totalDiffLines: number; prodDiffLines: number; testDiffLines: number } {
  const baseTotal = Math.max(0, Math.floor(Number.isFinite(diffLines) ? diffLines : 0));
  const hasTestPaths = paths.some((p) => isTestPath(p));
  const allTestPaths = paths.length > 0 && paths.every((p) => isTestPath(p));
  const hasProd = prodDiffLinesInput !== undefined && Number.isFinite(prodDiffLinesInput);
  const hasTest = testDiffLinesInput !== undefined && Number.isFinite(testDiffLinesInput);

  if (hasProd && hasTest) {
    const rawProd = Math.max(0, Math.floor(prodDiffLinesInput!));
    const rawTest = Math.max(0, Math.floor(testDiffLinesInput!));
    const effectiveTotal = Math.max(baseTotal, rawProd + rawTest);
    if (paths.length > 0 && !hasTestPaths) {
      return { totalDiffLines: effectiveTotal, prodDiffLines: effectiveTotal, testDiffLines: 0 };
    }
    if (allTestPaths && rawProd === 0) {
      return { totalDiffLines: effectiveTotal, prodDiffLines: 0, testDiffLines: effectiveTotal };
    }
    const clampedTest = Math.min(rawTest, effectiveTotal);
    const failClosedProd = Math.max(rawProd, effectiveTotal - clampedTest);
    return { totalDiffLines: effectiveTotal, prodDiffLines: failClosedProd, testDiffLines: effectiveTotal - failClosedProd };
  }
  if (hasProd) {
    const rawProd = Math.max(0, Math.floor(prodDiffLinesInput!));
    const effectiveTotal = Math.max(baseTotal, rawProd);
    if (paths.length > 0 && !hasTestPaths) {
      return { totalDiffLines: effectiveTotal, prodDiffLines: effectiveTotal, testDiffLines: 0 };
    }
    const clampedProd = Math.min(rawProd, effectiveTotal);
    return { totalDiffLines: effectiveTotal, prodDiffLines: clampedProd, testDiffLines: effectiveTotal - clampedProd };
  }
  if (hasTest) {
    const rawTest = Math.max(0, Math.floor(testDiffLinesInput!));
    const effectiveTotal = Math.max(baseTotal, rawTest);
    if (paths.length > 0 && !hasTestPaths) {
      return { totalDiffLines: effectiveTotal, prodDiffLines: effectiveTotal, testDiffLines: 0 };
    }
    const clampedTest = Math.min(rawTest, effectiveTotal);
    return { totalDiffLines: effectiveTotal, prodDiffLines: effectiveTotal - clampedTest, testDiffLines: clampedTest };
  }
  if (allTestPaths) {
    return { totalDiffLines: baseTotal, prodDiffLines: 0, testDiffLines: baseTotal };
  }
  return { totalDiffLines: baseTotal, prodDiffLines: baseTotal, testDiffLines: 0 };
}

export function detectHighRiskTriggers(
  input: Pick<SpecialistSelectionInput, 'changedPaths' | 'diffLines' | 'prodDiffLines' | 'testDiffLines' | 'scope' | 'deep'>,
): HighRiskSignals {
  const paths = input.changedPaths.map((p) => p.replace(/^\.\//, '').replace(/\\/g, '/'));
  const pureDocs = isPureDocsDiff(paths);
  const { totalDiffLines, prodDiffLines } = resolveDiffLineSplit(paths, input.diffLines, input.prodDiffLines, input.testDiffLines);

  const hasAuth = scopeTrue(input.scope, 'SCOPE_AUTH') || (!pureDocs && paths.some((p) => AUTH_SECURITY_PATH.test(p)));
  const hasMigrations = scopeTrue(input.scope, 'SCOPE_MIGRATIONS') || (!pureDocs && paths.some((p) => MIGRATION_PATH.test(p)));
  const hasApi = scopeTrue(input.scope, 'SCOPE_API') || (!pureDocs && paths.some((p) => API_CONTRACT_PATH.test(p)));
  const hasFrontend = scopeTrue(input.scope, 'SCOPE_FRONTEND') || (!pureDocs && paths.some((p) => FRONTEND_DESIGN_PATH.test(p)));
  const hasPerf = !pureDocs && paths.some((p) => PERFORMANCE_PATH.test(p));
  const hasDirectStateMachine =
    scopeTrue(input.scope, 'SCOPE_STATE_MACHINE') ||
    (!pureDocs && paths.some((p) => STATE_MACHINE_PATH.test(p)));
  const hasMoneyGateConcurrency =
    !pureDocs && paths.some((p) => !LOCKFILE_PATH.test(p) && MONEY_GATE_CONCURRENCY_PATH.test(p));
  const hasIntrinsicHighRisk = hasAuth || hasMigrations || hasApi || hasPerf || hasDirectStateMachine || hasMoneyGateConcurrency;
  const exceedsSinglePass = prodDiffLines >= SINGLE_PASS_LINE_LIMIT || totalDiffLines >= SINGLE_PASS_TOTAL_LINE_LIMIT;
  const isLargeDiff = totalDiffLines > 300 && (exceedsSinglePass || hasIntrinsicHighRisk || Boolean(input.deep));
  const hasLargeBackend = scopeTrue(input.scope, 'SCOPE_BACKEND') && isLargeDiff;
  const hasStateMachine = hasDirectStateMachine || (isLargeDiff && input.scope?.SCOPE_STATE_MACHINE === 'unknown');

  const highRiskTriggers: string[] = [];
  if (hasAuth) highRiskTriggers.push('auth/security');
  if (hasMigrations) highRiskTriggers.push('migrations');
  if (hasApi) highRiskTriggers.push('api');
  if (hasStateMachine) highRiskTriggers.push('state-machine');
  if (hasPerf) highRiskTriggers.push('performance');
  if (hasMoneyGateConcurrency) highRiskTriggers.push('money/gate/concurrency');

  return {
    pureDocs,
    isLargeDiff,
    hasAuth,
    hasLargeBackend,
    hasMigrations,
    hasApi,
    hasFrontend,
    hasPerf,
    hasStateMachine,
    hasMoneyGateConcurrency,
    highRiskTriggers,
  };
}

export function selectDiffTriggeredSpecialists(
  input: SpecialistSelectionInput,
): SpecialistSelectionResult {
  const paths = input.changedPaths.map((p) => p.replace(/^\.\//, '').replace(/\\/g, '/'));
  const forced = new Set(
    (input.forceSpecialists ?? [])
      .map(normalizeForcedSpecialist)
      .filter((s): s is FocusedSpecialist => s !== null),
  );
  const gatedSet = new Set(
    (input.gatedOut ?? [])
      .map(normalizeForcedSpecialist)
      .filter((s): s is FocusedSpecialist => s !== null),
  );
  const all = Boolean(input.allSpecialists);
  const deep = Boolean(input.deep || input.army);

  const selected: SpecialistSelection[] = [];
  const skipped: Array<{ name: FocusedSpecialist; reason: string }> = [];
  const gated: FocusedSpecialist[] = [];

  const { totalDiffLines, prodDiffLines, testDiffLines } = resolveDiffLineSplit(
    paths,
    input.diffLines,
    input.prodDiffLines,
    input.testDiffLines,
  );
  const smallDiff = totalDiffLines < 50;
  const hasOverride = all || forced.size > 0 || deep || Boolean(input.hasVerifiedBlocker);
  const risk = detectHighRiskTriggers({
    changedPaths: paths,
    diffLines: totalDiffLines,
    prodDiffLines,
    testDiffLines,
    scope: input.scope,
    deep: hasOverride,
  });
  const {
    pureDocs,
    isLargeDiff,
    hasAuth,
    hasLargeBackend,
    hasMigrations,
    hasApi,
    hasFrontend,
    hasPerf,
    hasStateMachine,
    highRiskTriggers,
  } = risk;

  const hasHighRisk = highRiskTriggers.length > 0;
  const exceedsProdLimit = prodDiffLines >= SINGLE_PASS_LINE_LIMIT;
  const exceedsTotalLimit = totalDiffLines >= SINGLE_PASS_TOTAL_LINE_LIMIT;
  const smallLowRisk = paths.length > 0 && !exceedsProdLimit && !exceedsTotalLimit && !hasHighRisk && !hasOverride;
  const leanDefault = !hasOverride;
  const reviewMode: ReviewExecutionMode = leanDefault ? 'single-pass-inline' : 'multi-agent';
  const edgeCaseAuditMode: EdgeCaseAuditMode = leanDefault ? 'inline' : 'subagent';

  const rules: Array<{
    name: FocusedSpecialist;
    triggered: boolean;
    reason: string;
    advisoryOnly: boolean;
    allowOnSmallDiff?: boolean;
  }> = [
    {
      name: 'security',
      triggered: !pureDocs && (hasAuth || hasLargeBackend),
      reason: hasAuth ? 'auth/security paths touched' : 'SCOPE_BACKEND with >300 diff lines',
      advisoryOnly: false,
    },
    { name: 'data-migration', triggered: !pureDocs && hasMigrations, reason: 'migration/schema paths touched', advisoryOnly: false },
    { name: 'api-contract', triggered: !pureDocs && hasApi, reason: 'API/route/contract paths touched', advisoryOnly: false },
    {
      name: 'design',
      triggered: !pureDocs && (exceedsProdLimit || exceedsTotalLimit || hasHighRisk || deep) && hasFrontend,
      reason: 'UI/frontend paths touched',
      advisoryOnly: false,
    },
    { name: 'performance', triggered: !pureDocs && !smallDiff && hasPerf, reason: 'query/cache/hot-path files touched', advisoryOnly: false },
    { name: 'state-machines', triggered: !pureDocs && hasStateMachine, reason: 'state transition/workflow paths touched', advisoryOnly: false, allowOnSmallDiff: true },
    {
      name: 'testing',
      triggered: !pureDocs && !smallDiff && (exceedsProdLimit || exceedsTotalLimit || hasHighRisk || deep) && paths.length > 0,
      reason: exceedsProdLimit
        ? 'non-test prod diff >= 100 lines'
        : exceedsTotalLimit
          ? 'total code diff >= 500 lines'
          : deep
            ? 'deep override on code diff >= 50 lines'
            : 'high-risk code diff >= 50 lines',
      advisoryOnly: false,
    },
    { name: 'maintainability', triggered: false, reason: 'opt-in advisory only (prevents blind fan-out)', advisoryOnly: true },
    { name: 'simplification', triggered: !pureDocs && isLargeDiff, reason: 'code diff > 300 lines (advisory only)', advisoryOnly: true },
    {
      name: 'cross-cutting',
      triggered: totalDiffLines > 200 || (!pureDocs && Boolean(input.hasVerifiedBlocker)),
      reason: input.hasVerifiedBlocker ? 'verified blocker found' : 'large diff > 200 lines',
      advisoryOnly: false,
    },
  ];

  for (const rule of rules) {
    const isForced = all || forced.has(rule.name);
    if (!isForced && leanDefault) {
      skipped.push({
        name: rule.name,
        reason: 'lean default (single-pass inline; pass --army for multi-agent)',
      });
      continue;
    }
    if (!isForced && smallDiff && !rule.allowOnSmallDiff) {
      skipped.push({ name: rule.name, reason: 'small diff (' + String(totalDiffLines) + ' lines)' });
      continue;
    }
    if (!isForced && !rule.triggered) {
      skipped.push({ name: rule.name, reason: pureDocs ? 'docs-only diff' : 'domain not touched' });
      continue;
    }
    if (!isForced && gatedSet.has(rule.name)) {
      gated.push(rule.name);
      continue;
    }
    selected.push({
      name: rule.name,
      checklistPath: CHECKLIST_PATHS[rule.name],
      reason: isForced && !rule.triggered ? 'forced by flag' : rule.reason,
      advisoryOnly: rule.advisoryOnly,
    });
  }

  const names = selected.map((s) => s.name).join(', ') || 'none';
  const skipPart = skipped.length ? ' Skipped: ' + skipped.map((s) => s.name).join(', ') + '.' : '';
  const gatePart = gated.length ? ' Gated: ' + gated.join(', ') + '.' : '';
  const dispatchLine = 'Dispatching ' + String(selected.length) + ' specialists: ' + names + '.' + skipPart + gatePart;
  const multiReasons: string[] = [];
  if (input.army) multiReasons.push('--army');
  else if (input.deep) multiReasons.push('--deep');
  if (all) multiReasons.push('--all-specialists');
  if (forced.size > 0) multiReasons.push('--force');
  if (input.hasVerifiedBlocker) multiReasons.push('verified blocker');
  if (exceedsProdLimit) multiReasons.push('prod diff >= ' + String(SINGLE_PASS_LINE_LIMIT) + ' lines');
  if (exceedsTotalLimit) multiReasons.push('total diff >= ' + String(SINGLE_PASS_TOTAL_LINE_LIMIT) + ' lines');
  if (hasHighRisk) multiReasons.push('high-risk: ' + highRiskTriggers.join(', '));
  const focusHints = highRiskTriggers.length ? highRiskTriggers.join(', ') : 'none';
  const modeLine = leanDefault
    ? 'REVIEW_MODE: single-pass-inline (lean default; pass --army for multi-agent; focus hints: ' + focusHints + ')'
    : 'REVIEW_MODE: multi-agent (' + multiReasons.join('; ') + ')';

  return {
    selected,
    skipped,
    gated,
    dispatchLine,
    smallLowRisk,
    reviewMode,
    edgeCaseAuditMode,
    highRiskTriggers,
    modeLine,
    prodDiffLines,
    testDiffLines,
    totalDiffLines,
  };
}

export function formatCanonicalFinding(finding: CanonicalFinding): string {
  const primary = finding.anchors[0] ? formatAnchor(finding.anchors[0]) : finding.path;
  const secondary = finding.anchors
    .slice(1)
    .map((a) => formatAnchor(a))
    .join(', ');
  const anchorText = secondary ? primary + ' (also: ' + secondary + ')' : primary;
  const tag = finding.blocking ? 'CRITICAL' : finding.severity === 'CRITICAL' ? 'NEEDS_EVIDENCE' : finding.advisory ? 'ADVISORY' : finding.severity;
  const blockingFlag = finding.blocking ? 'yes' : 'no';
  const confirmed = finding.confirmedBy.length > 1 ? ', confirmed by: ' + finding.confirmedBy.join('+') : '';
  const noteLabel = tag === 'NEEDS_EVIDENCE' ? ', missing: ' : ', downgraded: ';
  const downgraded = finding.downgradeReasons?.length ? noteLabel + finding.downgradeReasons.join(',') : '';
  const mergedLine = finding.mergedSummaries?.length ? '\n  Merged related: ' + finding.mergedSummaries.join('; ') : '';
  const fixLine = finding.fix ? '\n  Fix: ' + finding.fix : '';
  return '[' + tag + '] (confidence: ' + String(finding.confidence) + '/10, blocking: ' + blockingFlag + confirmed + downgraded + ') ' + anchorText + ' — ' + finding.summary + mergedLine + fixLine;
}
