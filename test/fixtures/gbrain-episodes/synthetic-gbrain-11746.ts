/**
 * Synthetic in-memory GBrain engineering episodes contract fixture (mode: "stub").
 *
 * TIER LABEL: "stub" (0 live API calls, 0 external DB, $0 spend).
 * Mirrors the GBrain engineering episodes contract (7da23de9c1c3 baseline and
 * 8905c699a51e Step 2) including compact search + cf-del-02 + post-ship
 * revert + --eligibility eligible semantics.
 */
import { createHash } from "node:crypto";
import {
  NON_PROMOTABLE_STATUSES,
  REVERT_REASON_TOKENS,
  validatePortableEvent,
  type ContractProtocolMode,
  type EpisodeEvent,
  type EpisodeEvidenceEligibility,
  type EpisodeExcludedCounts,
  type EpisodeItem,
  type EpisodeQuery,
  type EpisodeQueryResponse,
  type EpisodeVerifierInfo,
} from "../../../lib/gbrain-episodes/contract";
import type {
  EpisodeQueryTransportResult,
  EpisodeWriteTransportResult,
  EpisodesTransport,
  TransportErrorKind,
} from "../../../lib/gbrain-episodes/transport";

export interface StreamEnrollment {
  id: string;
  producer: string;
  principal: string;
  verifier: boolean;
}

export interface PartitionEnrollment {
  source_id: string;
  project: string;
  tenant: string;
  room: string;
  mode: "enabled" | "disabled" | "revoked";
  streams: Map<string, StreamEnrollment>;
}

interface StoredRow {
  event: EpisodeEvent;
  variantHash: string;
  producer: string;
  principal: string;
  verifier: boolean;
  firstAvailableAt: string;
}

function variantHash(ev: EpisodeEvent): string {
  const keys = Object.keys(ev).sort();
  const canonical: Record<string, unknown> = {};
  for (const k of keys) canonical[k] = (ev as unknown as Record<string, unknown>)[k];
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function tokenizeField(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function itemMatchesConjunctiveTerm(item: EpisodeItem, term: string, protocol: ContractProtocolMode): boolean {
  const fields: unknown[] = [
    item.event_id, item.run_id, item.tool, item.error_code, item.test_id,
    item.hypothesis, item.alternative, item.reason, item.applicability,
    item.domain, item.subject, item.counterexample, item.kind, item.status,
  ];
  if (protocol === "7da23de9") {
    return fields.some((f) => f !== undefined && f !== null && String(f) === term);
  }
  const required = tokenizeField(term);
  if (required.length === 0) return true;
  const bag = new Set<string>();
  for (const f of fields) {
    for (const tok of tokenizeField(f)) bag.add(tok);
    if (typeof f === "string") bag.add(f.toLowerCase());
  }
  for (const map of [item.args, item.result]) {
    if (!map) continue;
    for (const [k, v] of Object.entries(map)) {
      for (const tok of tokenizeField(k)) bag.add(tok);
      bag.add(String(v).toLowerCase());
    }
  }
  return required.every((tok) => bag.has(tok));
}

export class SyntheticGBrain11746Store {
  readonly protocol: ContractProtocolMode;
  asOfIso: string;
  readonly partitions = new Map<string, PartitionEnrollment>();
  readonly rowsByPartition = new Map<string, StoredRow[]>();
  queryCount = 0;
  writeCount = 0;
  faultMode: TransportErrorKind | null = null;
  tamperQueryResponse: ((res: EpisodeQueryResponse) => EpisodeQueryResponse) | null = null;

  constructor(opts: { protocol?: ContractProtocolMode; asOfIso?: string } = {}) {
    this.protocol = opts.protocol ?? "step2";
    this.asOfIso = opts.asOfIso ?? "2026-12-14T16:00:00Z";
  }

  private key(sourceId: string, project: string): string {
    return `${sourceId}::${project}`;
  }

  enrollPartition(opts: {
    source_id: string;
    project: string;
    tenant?: string;
    room?: string;
    streams?: StreamEnrollment[];
  }): void {
    const streams = new Map<string, StreamEnrollment>();
    const defaultStreams: StreamEnrollment[] = opts.streams ?? [
      { id: "main", producer: "ship-worker", principal: "author-lane", verifier: false },
      { id: "check", producer: "ci-verifier", principal: "verify-lane", verifier: true },
    ];
    for (const s of defaultStreams) streams.set(s.id, s);
    const k = this.key(opts.source_id, opts.project);
    this.partitions.set(k, {
      source_id: opts.source_id,
      project: opts.project,
      tenant: opts.tenant ?? "lab",
      room: opts.room ?? "dev",
      mode: "enabled",
      streams,
    });
    if (!this.rowsByPartition.has(k)) this.rowsByPartition.set(k, []);
  }

  setMode(sourceId: string, project: string, mode: "enabled" | "disabled" | "revoked"): void {
    const p = this.partitions.get(this.key(sourceId, project));
    if (p) p.mode = mode;
  }

  purgePartition(sourceId: string, project: string): void {
    const k = this.key(sourceId, project);
    this.partitions.delete(k);
    this.rowsByPartition.delete(k);
  }

  /**
   * Delete specific events from a partition (models retention expiry /
   * selective removal such as cf-del-02 deleting temp-queue-drain).
   */
  deleteEvents(sourceId: string, project: string, eventIds: readonly string[]): number {
    const k = this.key(sourceId, project);
    const rows = this.rowsByPartition.get(k);
    if (!rows) return 0;
    const target = new Set(eventIds);
    const before = rows.length;
    this.rowsByPartition.set(
      k,
      rows.filter((r) => !target.has(r.event.event_id)),
    );
    return before - (this.rowsByPartition.get(k)?.length ?? 0);
  }

  rowCount(sourceId: string, project: string): number {
    return this.rowsByPartition.get(this.key(sourceId, project))?.length ?? 0;
  }

  ingestDirect(sourceId: string, project: string, events: readonly EpisodeEvent[]): EpisodeWriteTransportResult {
    this.writeCount += 1;
    if (this.faultMode) {
      return { ok: false, mode: "stub", error_kind: this.faultMode, detail: `injected fault: ${this.faultMode}` };
    }
    const k = this.key(sourceId, project);
    const part = this.partitions.get(k);
    if (!part || part.mode === "revoked") {
      return { ok: false, mode: "stub", error_kind: "non_zero_exit", error_code: "episodes_unavailable", detail: "partition unavailable" };
    }
    if (part.mode === "disabled") {
      return { ok: false, mode: "stub", error_kind: "non_zero_exit", error_code: "episodes_disabled", detail: "partition disabled" };
    }
    const rows = this.rowsByPartition.get(k) ?? [];
    const written: string[] = [];
    const deduped: string[] = [];
    let conflicts = 0;

    for (const ev of events) {
      const valid = validatePortableEvent(ev, { protocol: this.protocol });
      if (!valid.ok) {
        return { ok: false, mode: "stub", error_kind: "non_zero_exit", error_code: "episodes_invalid", detail: valid.reason ?? "invalid" };
      }
      if (ev.source_id !== part.source_id || ev.project !== part.project || ev.tenant !== part.tenant || ev.room !== part.room) {
        return { ok: false, mode: "stub", error_kind: "non_zero_exit", error_code: "episodes_invalid", detail: "scope_mismatch" };
      }
      const stream = part.streams.get(ev.producer_stream);
      if (!stream) {
        return { ok: false, mode: "stub", error_kind: "non_zero_exit", error_code: "episodes_invalid", detail: `unenrolled stream ${ev.producer_stream}` };
      }
      const vh = variantHash(ev);
      const exactDup = rows.some((r) => r.event.event_id === ev.event_id && r.variantHash === vh);
      if (exactDup) {
        deduped.push(ev.event_id);
        continue;
      }
      if (rows.some((r) => r.event.event_id === ev.event_id)) conflicts += 1;
      rows.push({
        event: structuredClone(ev),
        variantHash: vh,
        producer: stream.producer,
        principal: stream.principal,
        verifier: stream.verifier,
        firstAvailableAt: this.asOfIso,
      });
      written.push(ev.event_id);
    }
    this.rowsByPartition.set(k, rows);
    return {
      ok: true,
      mode: "stub",
      written_event_ids: written,
      deduplicated_event_ids: deduped,
      sync_receipt: {
        contract_version: 1,
        code: "ok",
        inserted: written.length,
        duplicate: deduped.length,
        conflicts,
        committed: true,
        searchable: rows.length,
      },
    };
  }

  private projectPartition(rows: readonly StoredRow[]): EpisodeItem[] {
    const nowMs = Date.parse(this.asOfIso);
    const variantsById = new Map<string, StoredRow[]>();
    for (const r of rows) {
      const list = variantsById.get(r.event.event_id) ?? [];
      list.push(r);
      variantsById.set(r.event.event_id, list);
    }

    const verifiersByTarget = new Map<string, StoredRow[]>();
    for (const r of rows) {
      if (r.event.kind === "verification" && r.event.target_id) {
        const list = verifiersByTarget.get(r.event.target_id) ?? [];
        list.push(r);
        verifiersByTarget.set(r.event.target_id, list);
      }
    }

    return rows.map((r) => {
      const ev = r.event;
      const sameIdVariants = variantsById.get(ev.event_id) ?? [];
      const hasVariantConflict = sameIdVariants.length > 1;
      const checks = verifiersByTarget.get(ev.event_id) ?? [];

      const verifiedBy: EpisodeVerifierInfo[] = [];
      const supportingIds: string[] = [];
      const contradictingIds: string[] = [];
      const revertedByIds: string[] = [];
      const reversalReasons: string[] = [];

      for (const c of checks) {
        const independent =
          c.verifier === true &&
          c.principal !== r.principal &&
          c.event.worker_id !== ev.worker_id &&
          (!ev.test_id || !c.event.test_id || c.event.test_id === ev.test_id);
        const cValidMs = c.event.valid_until ? Date.parse(c.event.valid_until) : null;
        const cAppStatus = cValidMs !== null ? (nowMs > cValidMs ? "expired" : "applicable") : c.event.applicability ? "applicable" : "unknown";
        verifiedBy.push({
          event_id: c.event.event_id,
          principal: c.principal,
          worker_id: c.event.worker_id ?? null,
          verifier_id: c.event.verifier_id ?? null,
          verdict: c.event.verdict ?? "unknown",
          independent,
          applicability: c.event.applicability ?? null,
          valid_until: c.event.valid_until ?? null,
          applicability_status: cAppStatus,
        });
        if (c.event.verdict === "supports" && independent) supportingIds.push(c.event.event_id);
        if (c.event.verdict === "contradicts") {
          contradictingIds.push(c.event.event_id);
          const isRev =
            c.event.status === "reverted" ||
            (typeof c.event.reason === "string" && REVERT_REASON_TOKENS.has(c.event.reason));
          if (isRev) {
            revertedByIds.push(c.event.event_id);
            if (c.event.reason) reversalReasons.push(c.event.reason);
          }
        }
      }

      const validMs = ev.valid_until ? Date.parse(ev.valid_until) : null;
      const applicabilityStatus =
        validMs !== null ? (nowMs > validMs ? "expired" : "applicable") : ev.applicability ? "applicable" : "unknown";

      const isFailedDirect =
        NON_PROMOTABLE_STATUSES.has(ev.status) || ev.tool_exit_ok === false || ev.task_verified_ok === false;
      const isReverted = ev.status === "reverted" || revertedByIds.length > 0;
      const disputed = hasVariantConflict || contradictingIds.length > 0;

      // Hard Step 2 non-promotion guard: failed/reverted fixes NEVER become verified_independent.
      let verificationState: EpisodeItem["verification_state"] = "unknown";
      if (contradictingIds.length > 0) verificationState = "contradicted";
      else if (!isFailedDirect && supportingIds.length > 0) verificationState = "verified_independent";
      else if (checks.length > 0 || ev.provenance === "agent_reported") verificationState = "reported";

      let eligibility: EpisodeEvidenceEligibility = "unverified";
      if (isReverted) eligibility = "reverted";
      else if (isFailedDirect) eligibility = "failed";
      else if (disputed) eligibility = "disputed";
      else if (applicabilityStatus !== "applicable") eligibility = "expired";
      else if (verificationState === "verified_independent") eligibility = "eligible";

      return {
        ...structuredClone(ev),
        origin: "portable",
        producer: r.producer,
        principal: r.principal,
        verifier: r.verifier,
        input_id: ev.producer_stream,
        first_available_at: r.firstAvailableAt,
        redacted: false,
        disputed,
        conflict: hasVariantConflict,
        conflict_fields: hasVariantConflict ? ["variant_hash"] : [],
        applicability_status: applicabilityStatus,
        applicability_conditions: ev.applicability ?? null,
        applicability_valid_until: ev.valid_until ?? null,
        verification_state: verificationState,
        verified_by: verifiedBy,
        supporting_event_ids: supportingIds,
        contradicting_event_ids: contradictingIds,
        dispute_citations: disputed ? [...new Set([ev.event_id, ...contradictingIds])] : [],
        disputed_via_event_ids: [],
        has_missing_evidence: ev.unknown_fields.length > 0,
        evidence_status: ev.unknown_fields.length > 0 ? "partial" : "complete",
        reason_evidence: ev.reason ? (ev.provenance === "derived" ? "derived" : "stated") : "unknown",
        evidence_eligibility: eligibility,
        reverted: isReverted,
        reverted_by_event_ids: revertedByIds,
        reversal_reasons: reversalReasons,
      };
    });
  }

  executeQuery(query: EpisodeQuery): EpisodeQueryTransportResult {
    this.queryCount += 1;
    if (this.faultMode) {
      return { ok: false, mode: "stub", error_kind: this.faultMode, detail: `injected fault: ${this.faultMode}` };
    }
    const k = this.key(query.source_id, query.project);
    const part = this.partitions.get(k);
    if (!part || part.mode === "revoked") {
      return { ok: false, mode: "stub", error_kind: "non_zero_exit", error_code: "episodes_unavailable", detail: "partition unavailable or revoked" };
    }

    const rows = this.rowsByPartition.get(k) ?? [];
    let items = this.projectPartition(rows);

    if (query.view === "event") {
      items = items.filter((it) => it.event_id === query.event);
    } else {
      if (query.run) items = items.filter((it) => it.run_id === query.run);
      if (query.tool) items = items.filter((it) => it.tool === query.tool);
      if (query.outcome) items = items.filter((it) => it.status === query.outcome);
      if (query.domain && this.protocol === "step2") items = items.filter((it) => it.domain === query.domain);
      if (query.subject && this.protocol === "step2") items = items.filter((it) => it.subject === query.subject);
      if (query.term) items = items.filter((it) => itemMatchesConjunctiveTerm(it, query.term!, this.protocol));
    }

    const format = this.protocol === "step2" ? (query.format ?? (query.view === "event" ? "full" : "compact")) : undefined;
    const limit = query.limit ?? (this.protocol === "step2" ? 8 : 25);
    const excluded: EpisodeExcludedCounts = { failed: 0, reverted: 0, disputed: 0, expired: 0, unverified: 0 };
    let surfacedDisputes: EpisodeItem[] | undefined;

    const toCompact = (it: EpisodeItem): EpisodeItem => ({
      // Mirrors real 8905c699 toCompactEpisodeItem: intentionally omits source_id/project/hypothesis.
      event_id: it.event_id,
      kind: it.kind,
      status: it.status,
      provenance: it.provenance,
      occurred_at: it.occurred_at,
      run_id: it.run_id,
      domain: it.domain ?? null,
      subject: it.subject ?? null,
      tool: it.tool ?? null,
      applicability_status: it.applicability_status,
      verification_state: it.verification_state,
      evidence_eligibility: it.evidence_eligibility,
      disputed: it.disputed,
      dispute_citations: it.dispute_citations,
      cited_event_ids: it.cited_event_ids,
      ...(it.test_id !== undefined ? { test_id: it.test_id } : {}),
      ...(it.error_code !== undefined ? { error_code: it.error_code } : {}),
      ...(it.before_commit !== undefined ? { before_commit: it.before_commit } : {}),
      ...(it.after_commit !== undefined ? { after_commit: it.after_commit } : {}),
      ...(it.pr_number !== undefined ? { pr_number: it.pr_number } : {}),
      ...(it.reason !== undefined ? { reason: it.reason } : {}),
      ...(it.applicability !== undefined ? { applicability: it.applicability } : {}),
      ...(it.valid_until !== undefined ? { valid_until: it.valid_until } : {}),
      ...(it.counterexample !== undefined ? { counterexample: it.counterexample } : {}),
      ...(it.reverted
        ? { reverted: true, reverted_by_event_ids: it.reverted_by_event_ids, reversal_reasons: it.reversal_reasons }
        : {}),
      ...(it.target_id !== undefined ? { target_id: it.target_id } : {}),
    });

    const toDisputeSummary = (it: EpisodeItem): EpisodeItem => ({
      // Mirrors real 8905c699 toDisputeSummary: omits source_id/project/provenance/error_code/reason.
      event_id: it.event_id,
      kind: it.kind,
      status: it.status,
      domain: it.domain ?? null,
      subject: it.subject ?? null,
      tool: it.tool ?? null,
      disputed: true,
      verification_state: it.verification_state,
      evidence_eligibility: it.evidence_eligibility,
      dispute_citations: it.dispute_citations,
      contradicting_event_ids: it.contradicting_event_ids,
      cited_event_ids: it.cited_event_ids,
      ...(it.test_id !== undefined ? { test_id: it.test_id } : {}),
      ...(it.after_commit !== undefined ? { after_commit: it.after_commit } : {}),
      ...(it.revision !== undefined ? { revision: it.revision } : {}),
      ...(it.counterexample !== undefined ? { counterexample: it.counterexample } : {}),
    });

    if (this.protocol === "step2" && query.eligibility === "eligible" && query.view !== "event") {
      const eligibleItems: EpisodeItem[] = [];
      const disputeItems: EpisodeItem[] = [];
      for (const it of items) {
        if (it.evidence_eligibility === "eligible") {
          eligibleItems.push(it);
        } else if (it.evidence_eligibility === "disputed") {
          excluded.disputed += 1;
          disputeItems.push(toDisputeSummary(it));
        } else if (it.evidence_eligibility === "reverted") {
          excluded.reverted += 1;
        } else if (it.evidence_eligibility === "failed") {
          excluded.failed += 1;
        } else if (it.evidence_eligibility === "expired") {
          excluded.expired += 1;
        } else {
          excluded.unverified += 1;
        }
      }
      items = eligibleItems;
      surfacedDisputes = disputeItems.slice(0, limit);
    }

    const pageItems = items.slice(0, limit);
    const outItems = format === "compact" ? pageItems.map(toCompact) : pageItems;

    let response: EpisodeQueryResponse = {
      contract_version: 1,
      untrusted: true,
      ...(format ? { format } : {}),
      ...(this.protocol === "step2" && query.eligibility ? { eligibility: query.eligibility } : {}),
      items: outItems,
      ...(surfacedDisputes ? { disputes: surfacedDisputes } : {}),
      ...(this.protocol === "step2" && query.eligibility === "eligible" ? { excluded_counts: excluded } : {}),
      partial: false,
      gaps: {},
      cursor: null,
      total: items.length,
      coverage: {
        version: rows.length,
        observed: rows.length,
        expires_at: null,
        synthetic_as_of: this.asOfIso,
        mode: part.mode,
      },
    };
    if (this.tamperQueryResponse) response = this.tamperQueryResponse(response);
    return {
      ok: true,
      mode: "stub",
      response,
      scope_binding: {
        source_id: query.source_id,
        project: query.project,
        bound_by: "partition_store",
        response_format: format ?? "unspecified",
      },
    };
  }

  asTransport(): EpisodesTransport {
    return {
      mode: "stub",
      protocol: this.protocol,
      appendAndSync: ({ sourceId, project, events }) => this.ingestDirect(sourceId, project, events),
      query: (q) => this.executeQuery(q),
    };
  }
}
