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
  REVERT_REASON_TOKENS,
  isValidEventId,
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
import type { AuthoritativeQueryScope, EpisodesTransport, TransportErrorKind } from "./transport";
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
  const parts = raw.toLowerCase().split(/[^a-z0-9]+/).filter((p) => p.length >= 3);
  const out = new Set<string>();
  for (const p of parts) {
    if (STOPWORDS.has(p)) continue;
    out.add(p);
    const stemmed = stemSubtoken(p);
    if (stemmed.length >= 3 && !STOPWORDS.has(stemmed)) out.add(stemmed);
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

function isRevertedItem(item: EpisodeItem): boolean {
  if (item.reverted === true || item.status === "reverted" || item.evidence_eligibility === "reverted") return true;
  if (Array.isArray(item.reverted_by_event_ids) && item.reverted_by_event_ids.length > 0) return true;
  if (Array.isArray(item.reversal_reasons) && item.reversal_reasons.length > 0) return true;
  if (typeof item.reason === "string" && REVERT_REASON_TOKENS.has(item.reason)) return true;
  if (Array.isArray(item.verified_by)) {
    for (const v of item.verified_by) {
      if (v.verdict === "contradicts" && typeof v.verifier_id === "string" && v.verifier_id.includes("revert")) {
        return true;
      }
    }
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
    disputed: item.disputed,
    domain: item.domain ?? null,
    subject: item.subject ?? null,
    error_code: item.error_code ?? null,
    hypothesis: item.hypothesis ?? null,
    reason: item.reason ?? null,
    test_id: item.test_id ?? null,
    after_commit: item.after_commit ?? null,
    applicability: item.applicability ?? item.applicability_conditions ?? null,
    valid_until: item.valid_until ?? item.applicability_valid_until ?? null,
    counterexample: item.counterexample ?? counterexampleOverride ?? item.alternative ?? null,
    cited_event_ids: Array.isArray(item.cited_event_ids) ? [...item.cited_event_ids] : [],
    dispute_citations: Array.isArray(item.dispute_citations) ? [...item.dispute_citations] : [],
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
): EpisodeQuery {
  if (transport.protocol !== "step2") {
    return {
      view: "timeline",
      source_id: config.sourceId,
      project: config.project,
      limit: Math.max(limit, 25),
    };
  }
  const explicitTerm = request.term?.trim() || request.subject;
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
    counterByEventId, revertEventsByTarget, proven, disputes, reverted, rejectedCounts,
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
  const derivedMissingCites =
    item.provenance === "derived" && (!Array.isArray(item.cited_event_ids) || item.cited_event_ids.length === 0);
  if (!isValidEventId(item.event_id) || !item.test_id || !item.after_commit || derivedMissingCites) {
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
    const revId = item.reverted_by_event_ids?.[0] ?? linkedRevert?.event_id ?? item.contradicting_event_ids?.[0] ?? item.event_id;
    const revReason = item.reversal_reasons?.[0] ?? linkedRevert?.reason ?? "reason-ship-reverted";
    reverted.push({
      original_event_id: item.event_id,
      reversal_event_id: revId,
      revert_reason: revReason,
      revert_commit: linkedRevert?.after_commit ?? null,
      test_id: item.test_id,
      lookup_command: buildEventLookupCommand(config.sourceId, config.project, item.event_id),
    });
    return;
  }

  const isDisputed =
    fromDisputeSummary ||
    item.disputed === true ||
    item.conflict === true ||
    item.verification_state === "contradicted" ||
    item.evidence_eligibility === "disputed" ||
    (Array.isArray(item.contradicting_event_ids) && item.contradicting_event_ids.length > 0);
  if (isDisputed) {
    bumpRejected(rejectedCounts, "disputed");
    const ce = (item.cited_event_ids ?? []).map((cid) => counterByEventId.get(cid)).find(Boolean) ?? null;
    disputes.push(toCompactEvidence(item, config.sourceId, config.project, ce));
    return;
  }

  if (
    NON_PROMOTABLE_STATUSES.has(item.status) ||
    item.tool_exit_ok === false ||
    item.task_verified_ok === false ||
    item.verification_state !== "verified_independent" ||
    (item.evidence_eligibility !== undefined && item.evidence_eligibility !== "eligible")
  ) {
    bumpRejected(rejectedCounts, "unverified_or_failed");
    return;
  }

  const validUntil = item.valid_until ?? item.applicability_valid_until;
  if (item.applicability_status !== "applicable" || (validUntil ? Date.parse(validUntil) <= nowMs : false)) {
    bumpRejected(rejectedCounts, "expired_or_inapplicable");
    return;
  }

  const ce = (item.cited_event_ids ?? []).map((cid) => counterByEventId.get(cid)).find(Boolean) ?? null;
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

export function retrievePrePlanEvidence(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  request: PrePlanEvidenceRequest,
): PrePlanEvidenceResult {
  if (!config.enabled) {
    return emptyPrePlanResult("disabled", { detail: config.disabled_reason });
  }

  const limit = Math.max(1, Math.min(25, request.limit ?? DEFAULT_COMPACT_LIMIT));
  const queryTokens = new Set<string>([
    ...extractSubtokens(request.task_text),
    ...(request.domain ? extractSubtokens(request.domain) : []),
    ...(request.subject ? extractSubtokens(request.subject) : []),
    ...(request.term ? extractSubtokens(request.term) : []),
    ...(request.keywords ?? []).flatMap((k) => extractSubtokens(k)),
  ]);

  const query = buildPrePlanQuery(config, transport, request, limit);
  const res = transport.query(query, { timeoutMs: config.queryTimeoutMs });
  if (!res.ok) {
    return emptyPrePlanResult("failed_open", {
      error_kind: res.error_kind,
      error_code: res.error_code,
      detail: res.detail,
    });
  }

  const response = res.response;
  if (response.coverage?.mode === "revoked" || response.coverage?.mode === "absent") {
    return emptyPrePlanResult("failed_open", {
      rejected_counts: { revoked_or_deleted: 1 },
      detail: "partition mode is " + response.coverage.mode,
    });
  }

  const nowMs = Date.parse(request.now ?? new Date().toISOString());
  const rejectedCounts: Partial<Record<EligibilityRejectionReason, number>> = {};

  const candidateMap = new Map<string, EpisodeItem>();
  const disputeSummaryIds = new Set<string>();
  for (const it of response.items) candidateMap.set(it.event_id, it);
  for (const d of response.disputes ?? []) {
    disputeSummaryIds.add(d.event_id);
    if (!candidateMap.has(d.event_id)) candidateMap.set(d.event_id, d);
  }

  // Fail closed on any top-level response envelope/filter scope mismatch.
  if (hasMismatchedResponseEnvelope(response, config)) {
    rejectedCounts.wrong_scope = Math.max(1, candidateMap.size);
    return emptyPrePlanResult("ok", {
      rejected_counts: rejectedCounts,
      detail: "response envelope/filter scope disagreed with configured source/project",
    });
  }

  if (response.excluded_counts?.reverted && response.excluded_counts.reverted > 0) {
    rejectedCounts.reverted = (rejectedCounts.reverted ?? 0) + response.excluded_counts.reverted;
  }

  const counterByEventId = new Map<string, string>();
  const revertEventsByTarget = new Map<string, EpisodeItem>();
  for (const it of candidateMap.values()) {
    if (it.kind === "experiment_attempt" && it.status === "discarded" && it.alternative) {
      counterByEventId.set(it.event_id, it.alternative);
    }
    if (it.target_id && isRevertedItem(it)) {
      revertEventsByTarget.set(it.target_id, it);
    }
  }

  const proven: CompactEvidenceRecord[] = [];
  const disputes: CompactEvidenceRecord[] = [];
  const reverted: CompactReversalRecord[] = [];

  for (const item of candidateMap.values()) {
    if (item.kind !== "correction") continue;
    classifyCorrectionItem(item, {
      config,
      response,
      scopeBinding: res.scope_binding,
      request,
      queryTokens,
      nowMs,
      fromDisputeSummary: disputeSummaryIds.has(item.event_id),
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
  if (hasMismatchedResponseEnvelope(res.response, config)) {
    return { status: "not_found", blocked: false, item: null, detail: "response envelope scope mismatch" };
  }
  const match = res.response.items.find((it) => it.event_id === eventId && hasStrictMatchingScope(it, config));
  if (!match || match.revoked === true || match.deleted === true) {
    return { status: "not_found", blocked: false, item: null };
  }
  return { status: "ok", blocked: false, item: match };
}
