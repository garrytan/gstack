/**
 * Fail-closed pre-/autoplan evidence retrieval and on-demand deeper lookup.
 *
 * Asymmetric fail modes:
 *   - Availability (GBrain missing/errored/timed-out): FAIL OPEN (blocked: false).
 *   - Evidence eligibility (scope, revocation/deletion, cf-del-02 abstention,
 *     malformed/missing provenance, failed/unverified, reverted, disputed,
 *     expired/inapplicable): FAIL CLOSED.
 */
import {
  NON_PROMOTABLE_STATUSES,
  PROMOTABLE_STATUSES,
  REVERT_REASON_TOKENS,
  isValidEventId,
  isValidIsoTimestamp,
  isValidToken,
  type EpisodeItem,
  type EpisodeQuery,
  type EpisodeQueryResponse,
} from "./contract";
import {
  buildEventLookupCommand,
  renderEvidenceBlock,
  type CompactEvidenceRecord,
  type CompactReversalRecord,
} from "./render";
import {
  isSafeQueryTerm,
  type AuthoritativeQueryScope,
  type EpisodeQueryTransportResult,
  type EpisodesTransport,
  type TransportErrorKind,
} from "./transport";
import { DEFAULT_COMPACT_LIMIT, type EpisodesAdapterConfig } from "./capture";

export interface PrePlanEvidenceRequest {
  task_text: string;
  domain?: string;
  subject?: string;
  term?: string;
  keywords?: readonly string[];
  now?: string;
  limit?: number;
}

export type EligibilityRejectionReason =
  | "wrong_scope"
  | "revoked_or_deleted"
  | "malformed_or_missing_provenance"
  | "unverified_or_failed"
  | "expired_or_inapplicable"
  | "reverted"
  | "disputed"
  | "irrelevant_or_domain_mismatch";

export interface PrePlanEvidenceResult {
  status: "ok" | "disabled" | "failed_open";
  /** Always false: /autoplan MUST NEVER be blocked by GBrain errors/absence. */
  blocked: false;
  proven: CompactEvidenceRecord[];
  disputes: CompactEvidenceRecord[];
  reverted: CompactReversalRecord[];
  rendered_block: string;
  injection_sanitized: boolean;
  approx_tokens: number;
  rejected_counts: Partial<Record<EligibilityRejectionReason, number>>;
  error_kind?: TransportErrorKind;
  error_code?: string;
  detail?: string;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "when", "into", "add",
  "new", "use", "using", "across", "during", "only", "must", "should", "will",
  "have", "has", "are", "was", "were", "not", "all", "any", "our", "your",
  "cond", "reason", "hyp", "alt", "test", "suite", "ce", "obj", "var",
]);

function stemSubtoken(tok: string): string {
  if (tok.length > 4 && tok.endsWith("ies")) return tok.slice(0, -3) + "y";
  if (tok.length > 4 && tok.endsWith("ing")) return tok.slice(0, -3);
  if (tok.length > 3 && tok.endsWith("ed")) return tok.slice(0, -2);
  if (tok.length > 3 && tok.endsWith("s") && !tok.endsWith("ss")) return tok.slice(0, -1);
  return tok;
}

export function extractSubtokens(raw: string): string[] {
  if (typeof raw !== "string") return [];
  const parts = raw.toLowerCase().split(/[^a-z0-9]+/).filter((p) => p.length >= 3);
  const out = new Set<string>();
  for (const p of parts) {
    if (STOPWORDS.has(p)) continue;
    const stemmed = stemSubtoken(p);
    const canonical = stemmed.length >= 3 && !STOPWORDS.has(stemmed) ? stemmed : p;
    out.add(canonical);
  }
  return [...out];
}

function itemSearchTokens(item: EpisodeItem): Set<string> {
  const bag = new Set<string>();
  const fields = [
    item.domain, item.subject, item.test_id, item.error_code, item.hypothesis,
    item.alternative, item.counterexample, item.reason, item.applicability, item.tool,
  ];
  for (const f of fields) {
    if (typeof f !== "string") continue;
    for (const t of extractSubtokens(f)) bag.add(t);
  }
  return bag;
}

function passesDomainAndRelevance(
  item: EpisodeItem,
  req: PrePlanEvidenceRequest,
  queryTokens: Set<string>,
  fromDisputeSummary: boolean,
): boolean {
  if (req.domain && item.domain && req.domain !== item.domain) return false;

  // cf-del-02 subject guard: prevent coincidental single-token matches (e.g.
  // "drain" in "region-failover-route") when querying a specific subject.
  if (req.subject && item.subject && req.subject !== item.subject) {
    if (!req.domain || item.domain !== req.domain) return false;
    const reqSub = new Set(extractSubtokens(req.subject));
    const shared = extractSubtokens(item.subject).filter((t) => reqSub.has(t));
    if (shared.length < 2) return false;
  }

  if (req.subject && item.subject === req.subject) return true;
  if (queryTokens.size === 0) return Boolean(req.domain && item.domain === req.domain);

  // Real 8905c699 toDisputeSummary omits error_code/reason/applicability; when
  // domain matches explicitly on a surfaced dispute, preserve it in `disputes`
  // (it can never enter `proven`).
  if (fromDisputeSummary && req.domain && item.domain === req.domain) return true;

  const itemToks = itemSearchTokens(item);
  let hits = 0;
  for (const t of queryTokens) {
    if (itemToks.has(t)) hits += 1;
  }
  const requiredHits = queryTokens.size >= 2 ? 2 : 1;
  return hits >= requiredHits;
}

const MAX_COMPACT_CITATIONS = 32;
const MAX_QUERY_PAGES = 4;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function asOptString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function asStringArray(v: unknown, max = MAX_COMPACT_CITATIONS): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const entry of v) {
    if (typeof entry === "string") {
      out.push(entry);
      if (out.length >= max) break;
    }
  }
  return out;
}

function hasMalformedStringFields(item: EpisodeItem): boolean {
  const rec = item as unknown as Record<string, unknown>;
  const optStringFields = [
    "domain", "subject", "error_code", "hypothesis", "reason",
    "applicability", "applicability_conditions", "counterexample", "alternative",
    "valid_until", "applicability_valid_until", "before_commit",
  ];
  for (const k of optStringFields) {
    const v = rec[k];
    if (v !== undefined && v !== null && typeof v !== "string") return true;
  }
  return false;
}

function getBlockedCoverageMode(response: EpisodeQueryResponse): string | null {
  const mode = response.coverage?.mode;
  if (mode === undefined || mode === "enabled") return null;
  return String(mode);
}

function isTimestampExpiredOrInvalid(raw: unknown, nowMs: number): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== "string" || !isValidIsoTimestamp(raw)) return true;
  const ts = Date.parse(raw);
  return !Number.isFinite(ts) || ts <= nowMs;
}

function isRevertedItem(item: EpisodeItem): boolean {
  if (item.reverted === true || item.status === "reverted" || item.evidence_eligibility === "reverted") return true;
  if (Array.isArray(item.reverted_by_event_ids) && item.reverted_by_event_ids.length > 0) return true;
  if (Array.isArray(item.reversal_reasons) && item.reversal_reasons.length > 0) return true;
  if (typeof item.reason === "string" && REVERT_REASON_TOKENS.has(item.reason)) return true;
  if (
    item.kind === "verification" &&
    item.verdict === "contradicts" &&
    typeof item.before_commit === "string" &&
    typeof item.after_commit === "string" &&
    item.before_commit !== item.after_commit
  ) {
    return true;
  }
  if (item.verdict === "contradicts" && typeof item.reason === "string" && item.reason.includes("revert")) {
    return true;
  }
  return false;
}

function toCompactEvidence(
  item: EpisodeItem,
  sourceId: string,
  project: string,
  counterexampleOverride: string | null,
): CompactEvidenceRecord {
  return {
    event_id: item.event_id,
    kind: item.kind,
    status: item.status,
    verification_state: item.verification_state,
    disputed: Boolean(item.disputed),
    domain: asOptString(item.domain),
    subject: asOptString(item.subject),
    error_code: asOptString(item.error_code),
    hypothesis: asOptString(item.hypothesis),
    reason: asOptString(item.reason),
    test_id: asOptString(item.test_id),
    after_commit: asOptString(item.after_commit),
    applicability: asOptString(item.applicability) ?? asOptString(item.applicability_conditions),
    valid_until: asOptString(item.valid_until) ?? asOptString(item.applicability_valid_until),
    counterexample: asOptString(item.counterexample) ?? counterexampleOverride ?? asOptString(item.alternative),
    cited_event_ids: asStringArray(item.cited_event_ids),
    dispute_citations: asStringArray(item.dispute_citations),
    lookup_command: buildEventLookupCommand(sourceId, project, item.event_id),
  };
}

function bumpRejected(counts: Partial<Record<EligibilityRejectionReason, number>>, reason: EligibilityRejectionReason): void {
  counts[reason] = (counts[reason] ?? 0) + 1;
}

/**
 * Strict row-level scope eligibility check — NEVER weakened for missing fields.
 * Every candidate item MUST carry exact matching source_id and project.
 */
function hasStrictMatchingScope(item: EpisodeItem, config: EpisodesAdapterConfig): boolean {
  return item.source_id === config.sourceId && item.project === config.project;
}

function hasMismatchedResponseEnvelope(response: EpisodeQueryResponse, config: EpisodesAdapterConfig): boolean {
  const scopes = [
    { source_id: response.source_id, project: response.project },
    response.scope,
    response.filters,
  ];
  for (const s of scopes) {
    if (!s || typeof s !== "object") continue;
    if (s.source_id !== undefined && s.source_id !== config.sourceId) return true;
    if (s.project !== undefined && s.project !== config.project) return true;
  }
  return false;
}

/**
 * Authoritatively bind source_id/project onto GBrain Step 2 compact/dispute
 * projections ONLY when ALL of the following hold:
 *   1. The item omitted BOTH source_id and project (partial or mismatched row scope
 *      is NEVER patched and fails hasStrictMatchingScope closed).
 *   2. The transport attested an authoritative --source/--project query binding
 *      matching config.sourceId and config.project.
 *   3. The top-level response envelope passed contract_version=1 + untrusted=true
 *      + envelope/filter scope verification and declared the expected Step 2 format.
 */
function bindAuthoritativeItemScope(
  item: EpisodeItem,
  opts: {
    config: EpisodesAdapterConfig;
    response: EpisodeQueryResponse;
    scopeBinding?: AuthoritativeQueryScope;
    fromDisputeSummary: boolean;
  },
): EpisodeItem {
  const { config, response, scopeBinding, fromDisputeSummary } = opts;
  if (item.source_id !== undefined || item.project !== undefined) return item;
  if (!scopeBinding) return item;
  if (scopeBinding.source_id !== config.sourceId || scopeBinding.project !== config.project) return item;
  if (scopeBinding.bound_by !== "scoped_cli_contract" && scopeBinding.bound_by !== "partition_store") return item;
  if (response.contract_version !== 1 || response.untrusted !== true) return item;

  const isVerifiedCompactItem =
    !fromDisputeSummary && response.format === "compact" && scopeBinding.response_format === "compact";
  const isVerifiedDisputeSummary =
    fromDisputeSummary && (response.format === "compact" || response.format === "full");
  if (!isVerifiedCompactItem && !isVerifiedDisputeSummary) return item;

  return {
    ...item,
    source_id: scopeBinding.source_id,
    project: scopeBinding.project,
  };
}

function buildPrePlanQuery(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  request: PrePlanEvidenceRequest,
  limit: number,
  cursor?: string,
): EpisodeQuery {
  if (transport.protocol !== "step2") {
    return {
      view: "timeline",
      source_id: config.sourceId,
      project: config.project,
      limit: Math.min(100, Math.max(limit, 100)),
      ...(cursor ? { cursor } : {}),
    };
  }
  const rawCandidateTerm = request.term?.trim() || (request.subject && isValidToken(request.subject) ? request.subject : undefined);
  const explicitTerm = rawCandidateTerm && isSafeQueryTerm(rawCandidateTerm, "step2") ? rawCandidateTerm : undefined;
  return {
    view: "search",
    source_id: config.sourceId,
    project: config.project,
    ...(request.domain && isValidToken(request.domain) ? { domain: request.domain } : {}),
    ...(request.subject && isValidToken(request.subject) ? { subject: request.subject } : {}),
    ...(explicitTerm ? { term: explicitTerm } : {}),
    eligibility: "eligible",
    format: "compact",
    limit: Math.max(limit, 8),
    ...(cursor ? { cursor } : {}),
  };
}

function classifyCorrectionItem(
  rawItem: EpisodeItem,
  ctx: {
    config: EpisodesAdapterConfig;
    response: EpisodeQueryResponse;
    scopeBinding?: AuthoritativeQueryScope;
    request: PrePlanEvidenceRequest;
    queryTokens: Set<string>;
    nowMs: number;
    fromDisputeSummary: boolean;
    hasVariantCollision: boolean;
    counterByEventId: Map<string, string>;
    revertEventsByTarget: Map<string, EpisodeItem>;
    proven: CompactEvidenceRecord[];
    disputes: CompactEvidenceRecord[];
    reverted: CompactReversalRecord[];
    rejectedCounts: Partial<Record<EligibilityRejectionReason, number>>;
  },
): void {
  const {
    config, response, scopeBinding, request, queryTokens, nowMs, fromDisputeSummary,
    hasVariantCollision, counterByEventId, revertEventsByTarget, proven, disputes, reverted, rejectedCounts,
  } = ctx;

  const item = bindAuthoritativeItemScope(rawItem, {
    config,
    response,
    scopeBinding,
    fromDisputeSummary,
  });
  if (!hasStrictMatchingScope(item, config)) {
    bumpRejected(rejectedCounts, "wrong_scope");
    return;
  }
  if (item.revoked === true || item.deleted === true) {
    bumpRejected(rejectedCounts, "revoked_or_deleted");
    return;
  }
  const citedIds = asStringArray(item.cited_event_ids);
  const derivedMissingCites = item.provenance === "derived" && citedIds.length === 0;
  if (
    !isValidEventId(item.event_id) ||
    typeof item.test_id !== "string" ||
    !item.test_id ||
    typeof item.after_commit !== "string" ||
    !item.after_commit ||
    typeof item.status !== "string" ||
    typeof item.verification_state !== "string" ||
    hasMalformedStringFields(item) ||
    derivedMissingCites
  ) {
    bumpRejected(rejectedCounts, "malformed_or_missing_provenance");
    return;
  }
  if (!passesDomainAndRelevance(item, request, queryTokens, fromDisputeSummary)) {
    bumpRejected(rejectedCounts, "irrelevant_or_domain_mismatch");
    return;
  }

  const linkedRevert = revertEventsByTarget.get(item.event_id);
  if (isRevertedItem(item) || linkedRevert) {
    bumpRejected(rejectedCounts, "reverted");
    const revBy = asStringArray(item.reverted_by_event_ids);
    const revReasons = asStringArray(item.reversal_reasons);
    const contraIds = asStringArray(item.contradicting_event_ids);
    const revId = revBy[0] ?? asOptString(linkedRevert?.event_id) ?? contraIds[0] ?? item.event_id;
    const revReason = revReasons[0] ?? asOptString(linkedRevert?.reason) ?? "reason-ship-reverted";
    reverted.push({
      original_event_id: item.event_id,
      reversal_event_id: revId,
      revert_reason: revReason,
      revert_commit: asOptString(linkedRevert?.after_commit),
      test_id: item.test_id,
      lookup_command: buildEventLookupCommand(config.sourceId, config.project, item.event_id),
    });
    return;
  }

  const isDisputed =
    fromDisputeSummary ||
    hasVariantCollision ||
    item.disputed === true ||
    item.conflict === true ||
    item.verification_state === "contradicted" ||
    item.evidence_eligibility === "disputed" ||
    (Array.isArray(item.contradicting_event_ids) && item.contradicting_event_ids.length > 0);
  if (isDisputed) {
    bumpRejected(rejectedCounts, "disputed");
    const ce = citedIds.map((cid) => counterByEventId.get(cid)).find(Boolean) ?? null;
    disputes.push(toCompactEvidence({ ...item, disputed: true }, config.sourceId, config.project, ce));
    return;
  }

  if (
    !PROMOTABLE_STATUSES.has(item.status) ||
    NON_PROMOTABLE_STATUSES.has(item.status) ||
    item.tool_exit_ok === false ||
    item.task_verified_ok === false ||
    item.has_missing_evidence === true ||
    (item.evidence_status !== undefined && item.evidence_status !== "complete") ||
    item.verification_state !== "verified_independent" ||
    (item.evidence_eligibility !== undefined && item.evidence_eligibility !== "eligible")
  ) {
    bumpRejected(rejectedCounts, "unverified_or_failed");
    return;
  }

  if (
    item.applicability_status !== "applicable" ||
    isTimestampExpiredOrInvalid(item.valid_until, nowMs) ||
    isTimestampExpiredOrInvalid(item.applicability_valid_until, nowMs)
  ) {
    bumpRejected(rejectedCounts, "expired_or_inapplicable");
    return;
  }

  const ce = citedIds.map((cid) => counterByEventId.get(cid)).find(Boolean) ?? null;
  proven.push(toCompactEvidence(item, config.sourceId, config.project, ce));
}

function demoteCompetingHypotheses(
  proven: CompactEvidenceRecord[],
  disputes: CompactEvidenceRecord[],
  rejectedCounts: Partial<Record<EligibilityRejectionReason, number>>,
): CompactEvidenceRecord[] {
  const byTarget = new Map<string, CompactEvidenceRecord[]>();
  for (const rec of proven) {
    const key = `${rec.test_id ?? ""}::${rec.error_code ?? ""}`;
    const list = byTarget.get(key) ?? [];
    list.push(rec);
    byTarget.set(key, list);
  }
  const kept: CompactEvidenceRecord[] = [];
  for (const group of byTarget.values()) {
    const nonEmptyClaims = new Set(group.map((g) => g.hypothesis ?? g.reason).filter((h): h is string => Boolean(h)));
    if (group.length > 1 && nonEmptyClaims.size > 1) {
      const ids = group.map((g) => g.event_id);
      for (const rec of group) {
        bumpRejected(rejectedCounts, "disputed");
        disputes.push({
          ...rec,
          disputed: true,
          dispute_citations: [...new Set([...rec.dispute_citations, ...ids.filter((id) => id !== rec.event_id)])],
        });
      }
    } else {
      kept.push(...group);
    }
  }
  return kept;
}

/**
 * Retrieve compact, cited, fail-closed pre-/autoplan evidence from GBrain
 * strictly scoped to the configured project.
 */
function emptyPrePlanResult(
  status: "ok" | "disabled" | "failed_open",
  extra: Partial<Pick<PrePlanEvidenceResult, "rejected_counts" | "error_kind" | "error_code" | "detail">> = {},
): PrePlanEvidenceResult {
  return {
    status,
    blocked: false,
    proven: [],
    disputes: [],
    reverted: [],
    rendered_block: "",
    injection_sanitized: false,
    approx_tokens: 0,
    rejected_counts: extra.rejected_counts ?? {},
    ...(extra.error_kind !== undefined ? { error_kind: extra.error_kind } : {}),
    ...(extra.error_code !== undefined ? { error_code: extra.error_code } : {}),
    ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
  };
}

interface CandidateEntry {
  item: EpisodeItem;
  response: EpisodeQueryResponse;
  scopeBinding?: AuthoritativeQueryScope;
  fromDisputeSummary: boolean;
  hasVariantCollision: boolean;
}

function fetchPrePlanPages(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  request: PrePlanEvidenceRequest,
  limit: number,
):
  | { ok: true; pages: Array<Extract<EpisodeQueryTransportResult, { ok: true }>> }
  | { ok: false; failed: Extract<EpisodeQueryTransportResult, { ok: false }> } {
  const pages: Array<Extract<EpisodeQueryTransportResult, { ok: true }>> = [];
  const seenCursors = new Set<string>();
  const deadline = Date.now() + config.queryTimeoutMs;
  let cursor: string | undefined;

  for (let page = 0; page < MAX_QUERY_PAGES; page++) {
    const remainingMs = deadline - Date.now();
    if (page > 0 && remainingMs <= 0) break;
    const query = buildPrePlanQuery(config, transport, request, limit, cursor);
    const res = transport.query(query, { timeoutMs: Math.max(50, remainingMs) });
    if (!res.ok) {
      if (page === 0) return { ok: false, failed: res };
      break;
    }
    pages.push(res);
    const nextCursor = typeof res.response.cursor === "string" && res.response.cursor.trim() ? res.response.cursor.trim() : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return { ok: true, pages };
}

function mergeVariantPriority(existing: CandidateEntry, incoming: EpisodeItem): EpisodeItem {
  // Never allow a later clean row to mask an earlier revoked/deleted/reverted/wrong-scope variant.
  if (existing.item.revoked === true || existing.item.deleted === true) return existing.item;
  if (incoming.revoked === true || incoming.deleted === true) return incoming;
  if (isRevertedItem(existing.item)) return existing.item;
  if (isRevertedItem(incoming)) return incoming;
  return existing.item;
}

export function retrievePrePlanEvidence(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  request: PrePlanEvidenceRequest,
): PrePlanEvidenceResult {
  if (!config.enabled) {
    return emptyPrePlanResult("disabled", { detail: config.disabled_reason });
  }
  if (request.now !== undefined && !isValidIsoTimestamp(request.now)) {
    return emptyPrePlanResult("failed_open", {
      error_kind: "invalid_query",
      detail: "invalid request.now timestamp",
    });
  }
  const nowIso = request.now ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    return emptyPrePlanResult("failed_open", {
      error_kind: "invalid_query",
      detail: "unparseable current timestamp",
    });
  }

  const rawLimit = typeof request.limit === "number" && Number.isFinite(request.limit) ? Math.trunc(request.limit) : DEFAULT_COMPACT_LIMIT;
  const limit = Math.max(1, Math.min(25, rawLimit));
  const queryTokens = new Set<string>([
    ...extractSubtokens(request.task_text),
    ...(request.domain ? extractSubtokens(request.domain) : []),
    ...(request.subject ? extractSubtokens(request.subject) : []),
    ...(request.term ? extractSubtokens(request.term) : []),
    ...(request.keywords ?? []).flatMap((k) => extractSubtokens(k)),
  ]);

  const fetched = fetchPrePlanPages(config, transport, request, limit);
  if (!fetched.ok) {
    return emptyPrePlanResult("failed_open", {
      error_kind: fetched.failed.error_kind,
      error_code: fetched.failed.error_code,
      detail: fetched.failed.detail,
    });
  }

  const rejectedCounts: Partial<Record<EligibilityRejectionReason, number>> = {};
  const candidateMap = new Map<string, CandidateEntry>();

  for (const page of fetched.pages) {
    const response = page.response;
    const blockedMode = getBlockedCoverageMode(response);
    if (blockedMode) {
      return emptyPrePlanResult("failed_open", {
        rejected_counts: { revoked_or_deleted: 1 },
        detail: "partition mode is " + blockedMode,
      });
    }
    if (hasMismatchedResponseEnvelope(response, config)) {
      const count = Array.isArray(response.items) ? response.items.length + (Array.isArray(response.disputes) ? response.disputes.length : 0) : 1;
      rejectedCounts.wrong_scope = Math.max(1, count);
      return emptyPrePlanResult("ok", {
        rejected_counts: rejectedCounts,
        detail: "response envelope/filter scope disagreed with configured source/project",
      });
    }
    if (response.excluded_counts?.reverted && response.excluded_counts.reverted > 0) {
      rejectedCounts.reverted = (rejectedCounts.reverted ?? 0) + response.excluded_counts.reverted;
    }

    for (const rawIt of Array.isArray(response.items) ? response.items : []) {
      if (!isPlainRecord(rawIt)) continue;
      const it = rawIt as unknown as EpisodeItem;
      const id = typeof it.event_id === "string" ? it.event_id : "";
      if (!id) {
        bumpRejected(rejectedCounts, "malformed_or_missing_provenance");
        continue;
      }
      const prev = candidateMap.get(id);
      if (prev) {
        prev.hasVariantCollision = true;
        prev.item = mergeVariantPriority(prev, it);
      } else {
        candidateMap.set(id, {
          item: it,
          response,
          scopeBinding: page.scope_binding,
          fromDisputeSummary: false,
          hasVariantCollision: false,
        });
      }
    }

    for (const rawD of Array.isArray(response.disputes) ? response.disputes : []) {
      if (!isPlainRecord(rawD)) continue;
      const d = rawD as unknown as EpisodeItem;
      const id = typeof d.event_id === "string" ? d.event_id : "";
      if (!id) continue;
      const prev = candidateMap.get(id);
      if (prev) {
        prev.fromDisputeSummary = true;
        prev.item = mergeVariantPriority(prev, d);
      } else {
        candidateMap.set(id, {
          item: d,
          response,
          scopeBinding: page.scope_binding,
          fromDisputeSummary: true,
          hasVariantCollision: false,
        });
      }
    }
  }

  // Strictly bind and verify scope + non-revoked before hydrating auxiliary maps.
  const counterByEventId = new Map<string, string>();
  const revertEventsByTarget = new Map<string, EpisodeItem>();
  for (const entry of candidateMap.values()) {
    const scoped = bindAuthoritativeItemScope(entry.item, {
      config,
      response: entry.response,
      scopeBinding: entry.scopeBinding,
      fromDisputeSummary: entry.fromDisputeSummary,
    });
    if (!hasStrictMatchingScope(scoped, config) || scoped.revoked === true || scoped.deleted === true) {
      continue;
    }
    if (scoped.kind === "experiment_attempt" && scoped.status === "discarded" && typeof scoped.alternative === "string" && scoped.alternative) {
      counterByEventId.set(scoped.event_id, scoped.alternative);
    }
    if (typeof scoped.target_id === "string" && scoped.target_id && isRevertedItem(scoped)) {
      revertEventsByTarget.set(scoped.target_id, scoped);
    }
  }

  const proven: CompactEvidenceRecord[] = [];
  const disputes: CompactEvidenceRecord[] = [];
  const reverted: CompactReversalRecord[] = [];

  for (const entry of candidateMap.values()) {
    if (entry.item.kind !== "correction") continue;
    classifyCorrectionItem(entry.item, {
      config,
      response: entry.response,
      scopeBinding: entry.scopeBinding,
      request,
      queryTokens,
      nowMs,
      fromDisputeSummary: entry.fromDisputeSummary,
      hasVariantCollision: entry.hasVariantCollision,
      counterByEventId,
      revertEventsByTarget,
      proven,
      disputes,
      reverted,
      rejectedCounts,
    });
  }

  const boundedProven = demoteCompetingHypotheses(proven, disputes, rejectedCounts).slice(0, limit);
  const boundedDisputes = disputes.slice(0, limit);
  const boundedReverted = reverted.slice(0, limit);
  const rendered = renderEvidenceBlock({
    sourceId: config.sourceId,
    project: config.project,
    proven: boundedProven,
    disputes: boundedDisputes,
    reverted: boundedReverted,
  });

  return {
    status: "ok",
    blocked: false,
    proven: boundedProven,
    disputes: boundedDisputes,
    reverted: boundedReverted,
    rendered_block: rendered.block,
    injection_sanitized: rendered.injection_sanitized,
    approx_tokens: rendered.approx_tokens,
    rejected_counts: rejectedCounts,
  };
}
export interface LookupEpisodeDetailResult {
  status: "ok" | "not_found" | "disabled" | "failed_open";
  blocked: false;
  item: EpisodeItem | null;
  error_kind?: TransportErrorKind;
  detail?: string;
}

/**
 * On-demand deeper lookup (`--view event --event <id> --format full --json`).
 * Full records ALWAYS carry explicit scope; mismatched or missing scope fails closed.
 */
export function lookupEpisodeDetail(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  eventId: string,
): LookupEpisodeDetailResult {
  if (!config.enabled) return { status: "disabled", blocked: false, item: null, detail: config.disabled_reason };
  if (!isValidEventId(eventId)) return { status: "not_found", blocked: false, item: null, detail: "invalid_event_id" };

  const res = transport.query(
    {
      view: "event",
      source_id: config.sourceId,
      project: config.project,
      event: eventId,
      ...(transport.protocol === "step2" ? { eligibility: "all" as const, format: "full" as const } : {}),
      limit: 1,
    },
    { timeoutMs: config.queryTimeoutMs },
  );
  if (!res.ok) {
    return { status: "failed_open", blocked: false, item: null, error_kind: res.error_kind, detail: res.detail };
  }
  const blockedMode = getBlockedCoverageMode(res.response);
  if (blockedMode) {
    return { status: "not_found", blocked: false, item: null, detail: "partition mode is " + blockedMode };
  }
  if (hasMismatchedResponseEnvelope(res.response, config)) {
    return { status: "not_found", blocked: false, item: null, detail: "response envelope scope mismatch" };
  }
  const matching = (Array.isArray(res.response.items) ? res.response.items : []).filter(
    (it) => isPlainRecord(it) && it.event_id === eventId,
  );
  if (matching.length !== 1) {
    return { status: "not_found", blocked: false, item: null };
  }
  const match = matching[0];
  if (!hasStrictMatchingScope(match, config) || match.revoked === true || match.deleted === true) {
    return { status: "not_found", blocked: false, item: null };
  }
  return { status: "ok", blocked: false, item: match };
}
