/**
 * Opt-in config resolution, verified-ship capture (capture once), independent
 * verification recording, and post-ship revert lifecycle.
 *
 * Asymmetric fail modes:
 *   - Availability (GBrain missing/errored/timed-out): FAIL OPEN (blocked: false).
 *   - Eligibility (unverified/failed/reverted fix): FAIL CLOSED (refused).
 */
import {
  deterministicEventId,
  isValidArtifactRef,
  isValidEventId,
  isValidHexDigest,
  isValidIsoTimestamp,
  isValidPrNumber,
  isValidShipId,
  isValidSourceId,
  isValidToken,
  toOpaqueHandle,
  validatePortableEvent,
  type EpisodeEvent,
  type EpisodeStatus,
  type EpisodeSyncReceipt,
} from "./contract";
import type { EpisodesTransport, TransportErrorKind } from "./transport";

export const DEFAULT_QUERY_TIMEOUT_MS = 1_500;
export const DEFAULT_SYNC_TIMEOUT_MS = 3_000;
export const DEFAULT_COMPACT_LIMIT = 8;

export interface EpisodesAdapterConfig {
  enabled: boolean;
  disabled_reason?: string;
  sourceId: string;
  project: string;
  tenant: string;
  room: string;
  feedPath?: string;
  verifierFeedPath?: string;
  queryTimeoutMs: number;
  syncTimeoutMs: number;
  /** Strictly false — adapter never enables or requests remote publication. */
  readonly remotePublication: false;
}

export interface ResolveConfigInput {
  enabled?: boolean | string;
  sourceId?: string;
  project?: string;
  tenant?: string;
  room?: string;
  feedPath?: string;
  verifierFeedPath?: string;
  queryTimeoutMs?: number;
  syncTimeoutMs?: number;
  remotePublication?: boolean;
  env?: NodeJS.ProcessEnv;
}

function parseOptInFlag(raw: boolean | string | undefined): "on" | "off" | "invalid" {
  if (raw === undefined || raw === false) return "off";
  if (raw === true) return "on";
  const norm = raw.trim().toLowerCase();
  if (norm === "" || norm === "off" || norm === "false" || norm === "0") return "off";
  if (norm === "on" || norm === "true" || norm === "1") return "on";
  return "invalid";
}

function clampIntTimeout(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function disabledConfig(reason: string, sourceId = "", project = "", tenant = "local", room = "dev"): EpisodesAdapterConfig {
  return {
    enabled: false,
    disabled_reason: reason,
    sourceId,
    project,
    tenant,
    room,
    queryTimeoutMs: DEFAULT_QUERY_TIMEOUT_MS,
    syncTimeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
    remotePublication: false,
  };
}

/**
 * Resolve opt-in adapter configuration. Strictly OFF by default; unrecognized
 * flags, invalid scope, or remotePublication=true fail closed to disabled.
 */
export function resolveEpisodesConfig(input: ResolveConfigInput = {}): EpisodesAdapterConfig {
  const env = input.env;
  if (input.remotePublication === true) return disabledConfig("remote_publication_forbidden");
  const rawFlag = input.enabled !== undefined ? input.enabled : env?.GSTACK_GBRAIN_EPISODES;
  const parsed = parseOptInFlag(rawFlag);
  if (parsed === "off") return disabledConfig("off_by_default");
  if (parsed === "invalid") return disabledConfig("invalid_opt_in_flag_failed_closed");

  const sourceId = (input.sourceId ?? env?.GSTACK_GBRAIN_EPISODES_SOURCE ?? "").trim();
  const project = (input.project ?? env?.GSTACK_GBRAIN_EPISODES_PROJECT ?? "").trim();
  const tenant = (input.tenant ?? env?.GSTACK_GBRAIN_EPISODES_TENANT ?? "local").trim();
  const room = (input.room ?? env?.GSTACK_GBRAIN_EPISODES_ROOM ?? "dev").trim();

  if (!isValidSourceId(sourceId) || !isValidToken(project) || !isValidToken(tenant) || !isValidToken(room)) {
    return disabledConfig("invalid_scope_failed_closed", sourceId, project, tenant, room);
  }

  return {
    enabled: true,
    sourceId,
    project,
    tenant,
    room,
    feedPath: input.feedPath ?? env?.GSTACK_GBRAIN_EPISODES_FEED_PATH,
    verifierFeedPath: input.verifierFeedPath ?? env?.GSTACK_GBRAIN_EPISODES_VERIFIER_FEED_PATH,
    queryTimeoutMs: clampIntTimeout(input.queryTimeoutMs, DEFAULT_QUERY_TIMEOUT_MS, 50, 10_000),
    syncTimeoutMs: clampIntTimeout(input.syncTimeoutMs, DEFAULT_SYNC_TIMEOUT_MS, 50, 15_000),
    remotePublication: false,
  };
}

export interface VerifiedShipCaptureInput {
  ship_id: string;
  run_id: string;
  worker_id: string;
  producer_stream?: string;
  occurred_at: string;
  ship_status: "verified_ship" | "failed" | "abandoned" | "discarded" | "pending" | "reverted";
  receipt_verified: boolean;
  tests_passed: boolean;
  reverted?: boolean;
  before_commit: string;
  after_commit: string;
  pr_number?: number;
  tool: string;
  test_id: string;
  artifact_ref?: string;
  artifact_hash?: string;
  domain?: string;
  subject?: string;
  failure: {
    error_code: string;
    reason: string;
  };
  correction: {
    hypothesis: string;
    reason: string;
    applicability: string;
    valid_until?: string;
  };
  counterexample?: {
    alternative: string;
    reason: string;
    token?: string;
  };
}

export interface ShipCaptureResult {
  status: "captured" | "deduplicated" | "disabled" | "refused" | "failed_open";
  /** Always false: shipping MUST NEVER be blocked by GBrain episodes. */
  blocked: false;
  captured_event_ids: string[];
  failure_event_id?: string;
  counterexample_event_id?: string;
  correction_event_id?: string;
  refusal_reason?: string;
  error_kind?: TransportErrorKind;
  error_code?: string;
  detail?: string;
  sync_receipt?: EpisodeSyncReceipt | null;
}

interface NormalizedShipHandles {
  runId: string;
  workerId: string;
}

function validateAndNormalizeShipInput(
  input: VerifiedShipCaptureInput,
): { ok: true; handles: NormalizedShipHandles } | { ok: false; refusal: string } {
  if (input.reverted === true || input.ship_status === "reverted") return { ok: false, refusal: "reverted_fix_never_proven" };
  if (input.ship_status !== "verified_ship") return { ok: false, refusal: `ship_status_not_verified:${input.ship_status}` };
  if (!input.receipt_verified) return { ok: false, refusal: "ship_receipt_unverified" };
  if (!input.tests_passed) return { ok: false, refusal: "supporting_tests_not_passed" };
  if (!isValidShipId(input.ship_id)) return { ok: false, refusal: "invalid_ship_id" };
  if (input.producer_stream !== undefined && !isValidToken(input.producer_stream)) {
    return { ok: false, refusal: "invalid_producer_stream" };
  }
  if (input.pr_number !== undefined && !isValidPrNumber(input.pr_number)) {
    return { ok: false, refusal: "invalid_pr_number" };
  }
  if (input.artifact_ref !== undefined && !isValidArtifactRef(input.artifact_ref)) {
    return { ok: false, refusal: "invalid_artifact_ref" };
  }
  if (input.artifact_hash !== undefined && !isValidHexDigest(input.artifact_hash)) {
    return { ok: false, refusal: "invalid_artifact_hash" };
  }
  const runId = toOpaqueHandle(input.run_id, "run");
  const workerId = toOpaqueHandle(input.worker_id, "worker");
  if (!runId || !workerId) return { ok: false, refusal: "invalid_run_or_worker_id" };
  if (!isValidIsoTimestamp(input.occurred_at)) return { ok: false, refusal: "invalid_occurred_at" };
  if (!isValidHexDigest(input.before_commit) || !isValidHexDigest(input.after_commit)) {
    return { ok: false, refusal: "invalid_commit_digests" };
  }
  if (input.before_commit === input.after_commit) return { ok: false, refusal: "after_commit_matches_before_commit" };
  if (!isValidToken(input.tool) || !isValidToken(input.test_id)) return { ok: false, refusal: "invalid_tool_or_test_id" };
  if (!isValidToken(input.failure.error_code) || !isValidToken(input.failure.reason)) {
    return { ok: false, refusal: "invalid_failure_tokens" };
  }
  if (
    !isValidToken(input.correction.hypothesis) ||
    !isValidToken(input.correction.reason) ||
    !isValidToken(input.correction.applicability)
  ) {
    return { ok: false, refusal: "invalid_correction_tokens" };
  }
  if (input.correction.valid_until !== undefined && !isValidIsoTimestamp(input.correction.valid_until)) {
    return { ok: false, refusal: "invalid_valid_until" };
  }
  if (input.domain !== undefined && !isValidToken(input.domain)) return { ok: false, refusal: "invalid_domain_token" };
  if (input.subject !== undefined && !isValidToken(input.subject)) return { ok: false, refusal: "invalid_subject_token" };
  if (input.counterexample) {
    if (!isValidToken(input.counterexample.alternative) || !isValidToken(input.counterexample.reason)) {
      return { ok: false, refusal: "invalid_counterexample_tokens" };
    }
    if (input.counterexample.token !== undefined && !isValidToken(input.counterexample.token)) {
      return { ok: false, refusal: "invalid_counterexample_token" };
    }
  }
  return { ok: true, handles: { runId, workerId } };
}

function buildShipEvents(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  input: VerifiedShipCaptureInput,
  handles: NormalizedShipHandles,
  ids: { failureId: string; counterId?: string; correctionId: string },
): EpisodeEvent[] {
  const step2 = transport.protocol === "step2";
  const scope = {
    schema_version: "engineering-event/v1" as const,
    source_id: config.sourceId,
    tenant: config.tenant,
    project: config.project,
    room: config.room,
    producer_stream: input.producer_stream ?? "main",
    run_id: handles.runId,
    worker_id: handles.workerId,
  };
  const step2Meta = step2
    ? { ...(input.domain ? { domain: input.domain } : {}), ...(input.subject ? { subject: input.subject } : {}) }
    : {};

  const events: EpisodeEvent[] = [
    {
      ...scope,
      ...step2Meta,
      event_id: ids.failureId,
      seq: 1,
      occurred_at: input.occurred_at,
      kind: "tool_result",
      status: "error",
      provenance: "observed",
      tool: input.tool,
      tool_exit_ok: false,
      task_verified_ok: false,
      test_id: input.test_id,
      error_code: input.failure.error_code,
      reason: input.failure.reason,
      before_commit: input.before_commit,
      result: { exit_code: 1, failed: 1 },
      cited_event_ids: [],
      unknown_fields: [],
    },
  ];

  if (input.counterexample && ids.counterId) {
    events.push({
      ...scope,
      ...step2Meta,
      event_id: ids.counterId,
      seq: 2,
      occurred_at: input.occurred_at,
      kind: "experiment_attempt",
      status: "discarded",
      provenance: "observed",
      parent_event_id: ids.failureId,
      tool: input.tool,
      tool_exit_ok: true,
      task_verified_ok: false,
      test_id: input.test_id,
      alternative: input.counterexample.alternative,
      reason: input.counterexample.reason,
      before_commit: input.before_commit,
      cited_event_ids: [ids.failureId],
      unknown_fields: [],
    });
  }

  events.push({
    ...scope,
    ...step2Meta,
    ...(step2 && input.counterexample
      ? { counterexample: input.counterexample.token ?? input.counterexample.alternative }
      : {}),
    event_id: ids.correctionId,
    seq: ids.counterId ? 3 : 2,
    occurred_at: input.occurred_at,
    kind: "correction",
    status: "passed",
    provenance: "observed",
    parent_event_id: ids.counterId ?? ids.failureId,
    tool: input.tool,
    tool_exit_ok: true,
    task_verified_ok: true,
    test_id: input.test_id,
    error_code: input.failure.error_code,
    hypothesis: input.correction.hypothesis,
    ...(input.counterexample ? { alternative: input.counterexample.alternative } : {}),
    reason: input.correction.reason,
    applicability: input.correction.applicability,
    ...(input.correction.valid_until ? { valid_until: input.correction.valid_until } : {}),
    before_commit: input.before_commit,
    after_commit: input.after_commit,
    ...(input.pr_number !== undefined ? { pr_number: input.pr_number } : {}),
    ...(input.artifact_ref ? { artifact_ref: input.artifact_ref } : {}),
    ...(input.artifact_hash ? { artifact_hash: input.artifact_hash } : {}),
    target_id: ids.failureId,
    result: { exit_code: 0, passed: 1, failed: 0 },
    cited_event_ids: ids.counterId ? [ids.failureId, ids.counterId] : [ids.failureId],
    unknown_fields: [],
  });
  return events;
}

/**
 * Capture a verified ship episode ONCE into GBrain via the enrolled portable
 * feed + `gbrain episodes sync`. Zero parallel local memory store.
 */
export function captureVerifiedShip(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  input: VerifiedShipCaptureInput,
): ShipCaptureResult {
  if (!config.enabled) {
    return { status: "disabled", blocked: false, captured_event_ids: [], detail: config.disabled_reason };
  }
  const checked = validateAndNormalizeShipInput(input);
  if (!checked.ok) {
    return { status: "refused", blocked: false, captured_event_ids: [], refusal_reason: checked.refusal };
  }
  if (!config.feedPath) {
    return {
      status: "failed_open",
      blocked: false,
      captured_event_ids: [],
      error_kind: "feed_error",
      detail: "no enrolled portable feedPath configured",
    };
  }

  const keyBase = [config.sourceId, config.project, input.ship_id, input.after_commit, input.test_id];
  const failureId = deterministicEventId([...keyBase, "failure"]);
  const counterId = input.counterexample ? deterministicEventId([...keyBase, "counterexample"]) : undefined;
  const correctionId = deterministicEventId([...keyBase, "correction"]);

  const events = buildShipEvents(config, transport, input, checked.handles, { failureId, counterId, correctionId });
  for (const ev of events) {
    const v = validatePortableEvent(ev, { protocol: transport.protocol });
    if (!v.ok) return { status: "refused", blocked: false, captured_event_ids: [], refusal_reason: v.reason };
  }

  const existing = transport.query(
    { view: "event", source_id: config.sourceId, project: config.project, event: correctionId, limit: 1 },
    { timeoutMs: config.queryTimeoutMs },
  );
  if (
    existing.ok &&
    existing.response.items.some(
      (it) => it && typeof it === "object" && it.event_id === correctionId && it.source_id === config.sourceId && it.project === config.project,
    )
  ) {
    return {
      status: "deduplicated",
      blocked: false,
      captured_event_ids: [correctionId],
      failure_event_id: failureId,
      counterexample_event_id: counterId,
      correction_event_id: correctionId,
    };
  }

  const writeRes = transport.appendAndSync({
    feedPath: config.feedPath,
    sourceId: config.sourceId,
    project: config.project,
    events,
    timeoutMs: config.syncTimeoutMs,
  });
  if (!writeRes.ok) {
    return {
      status: "failed_open",
      blocked: false,
      captured_event_ids: [],
      error_kind: writeRes.error_kind,
      error_code: writeRes.error_code,
      detail: writeRes.detail,
    };
  }

  const allDeduped = writeRes.written_event_ids.length === 0 && writeRes.deduplicated_event_ids.length > 0;
  return {
    status: allDeduped ? "deduplicated" : "captured",
    blocked: false,
    captured_event_ids: allDeduped ? writeRes.deduplicated_event_ids : writeRes.written_event_ids,
    failure_event_id: failureId,
    counterexample_event_id: counterId,
    correction_event_id: correctionId,
    sync_receipt: writeRes.sync_receipt,
  };
}

export interface IndependentVerificationInput {
  target_correction_event_id: string;
  run_id: string;
  worker_id: string;
  verifier_id: string;
  verifier_stream?: string;
  occurred_at: string;
  verdict: "supports" | "contradicts";
  test_id: string;
  after_commit: string;
  artifact_ref?: string;
  artifact_hash?: string;
  applicability?: string;
  valid_until?: string;
  reason?: string;
  domain?: string;
  subject?: string;
}

export interface VerificationRecordResult {
  status: "recorded" | "deduplicated" | "disabled" | "refused" | "failed_open";
  blocked: false;
  event_id?: string;
  refusal_reason?: string;
  error_kind?: TransportErrorKind;
  error_code?: string;
  detail?: string;
  sync_receipt?: EpisodeSyncReceipt | null;
}

export function recordIndependentVerification(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  input: IndependentVerificationInput,
): VerificationRecordResult {
  if (!config.enabled) return { status: "disabled", blocked: false };
  const runId = toOpaqueHandle(input.run_id, "run");
  const workerId = toOpaqueHandle(input.worker_id, "worker");
  const verifierId = toOpaqueHandle(input.verifier_id, "verifier");
  if (
    !isValidEventId(input.target_correction_event_id) ||
    !runId ||
    !workerId ||
    !verifierId ||
    !isValidIsoTimestamp(input.occurred_at) ||
    (input.verdict !== "supports" && input.verdict !== "contradicts") ||
    !isValidToken(input.test_id) ||
    !isValidHexDigest(input.after_commit) ||
    (input.verifier_stream !== undefined && !isValidToken(input.verifier_stream)) ||
    (input.artifact_ref !== undefined && !isValidArtifactRef(input.artifact_ref)) ||
    (input.artifact_hash !== undefined && !isValidHexDigest(input.artifact_hash)) ||
    (input.applicability !== undefined && !isValidToken(input.applicability)) ||
    (input.valid_until !== undefined && !isValidIsoTimestamp(input.valid_until)) ||
    (input.reason !== undefined && !isValidToken(input.reason)) ||
    (input.domain !== undefined && !isValidToken(input.domain)) ||
    (input.subject !== undefined && !isValidToken(input.subject))
  ) {
    return { status: "refused", blocked: false, refusal_reason: "invalid_verification_input" };
  }
  const feedPath = config.verifierFeedPath ?? config.feedPath;
  if (!feedPath) {
    return { status: "failed_open", blocked: false, error_kind: "feed_error", detail: "no verifier feedPath configured" };
  }

  const eventId = deterministicEventId([
    config.sourceId,
    config.project,
    input.target_correction_event_id,
    verifierId,
    input.verdict,
    input.after_commit,
    input.test_id,
  ]);

  const step2 = transport.protocol === "step2";
  const event: EpisodeEvent = {
    schema_version: "engineering-event/v1",
    source_id: config.sourceId,
    tenant: config.tenant,
    project: config.project,
    room: config.room,
    event_id: eventId,
    producer_stream: input.verifier_stream ?? "check",
    seq: 1,
    occurred_at: input.occurred_at,
    kind: "verification",
    status: input.verdict === "supports" ? "passed" : "failed",
    provenance: "observed",
    run_id: runId,
    worker_id: workerId,
    verifier_id: verifierId,
    target_id: input.target_correction_event_id,
    verdict: input.verdict,
    test_id: input.test_id,
    after_commit: input.after_commit,
    ...(input.artifact_ref ? { artifact_ref: input.artifact_ref } : {}),
    ...(input.artifact_hash ? { artifact_hash: input.artifact_hash } : {}),
    ...(input.applicability ? { applicability: input.applicability } : {}),
    ...(input.valid_until ? { valid_until: input.valid_until } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(step2 && input.domain ? { domain: input.domain } : {}),
    ...(step2 && input.subject ? { subject: input.subject } : {}),
    cited_event_ids: [input.target_correction_event_id],
    unknown_fields: [],
  };

  const valid = validatePortableEvent(event, { protocol: transport.protocol });
  if (!valid.ok) return { status: "refused", blocked: false, refusal_reason: valid.reason };

  const existing = transport.query(
    { view: "event", source_id: config.sourceId, project: config.project, event: eventId, limit: 1 },
    { timeoutMs: config.queryTimeoutMs },
  );
  if (
    existing.ok &&
    existing.response.items.some(
      (it) => it && typeof it === "object" && it.event_id === eventId && it.source_id === config.sourceId && it.project === config.project,
    )
  ) {
    return { status: "deduplicated", blocked: false, event_id: eventId };
  }

  const writeRes = transport.appendAndSync({
    feedPath,
    sourceId: config.sourceId,
    project: config.project,
    events: [event],
    timeoutMs: config.syncTimeoutMs,
  });
  if (!writeRes.ok) {
    return {
      status: "failed_open",
      blocked: false,
      error_kind: writeRes.error_kind,
      error_code: writeRes.error_code,
      detail: writeRes.detail,
    };
  }
  const deduped = writeRes.written_event_ids.length === 0 && writeRes.deduplicated_event_ids.length > 0;
  return {
    status: deduped ? "deduplicated" : "recorded",
    blocked: false,
    event_id: eventId,
    sync_receipt: writeRes.sync_receipt,
  };
}

export interface PostShipRevertInput {
  original_correction_event_id: string;
  original_ship_commit: string;
  revert_commit: string;
  run_id: string;
  worker_id: string;
  verifier_id: string;
  verifier_stream?: string;
  occurred_at: string;
  test_id: string;
  revert_reason?: string;
  domain?: string;
  subject?: string;
}

/**
 * Record a post-ship revert against a previously verified shipment using
 * the GBrain engineering-episodes canonical reversal event. Preserves historical
 * records & reversal reason while stopping the reverted shipment from entering
 * future proven /autoplan evidence.
 */
export function recordPostShipRevert(
  config: EpisodesAdapterConfig,
  transport: EpisodesTransport,
  input: PostShipRevertInput,
): VerificationRecordResult {
  if (!config.enabled) return { status: "disabled", blocked: false };
  const reason = input.revert_reason ?? "reason-ship-reverted";
  const runId = toOpaqueHandle(input.run_id, "run");
  const workerId = toOpaqueHandle(input.worker_id, "worker");
  const verifierId = toOpaqueHandle(input.verifier_id, "verifier");
  if (
    !isValidEventId(input.original_correction_event_id) ||
    !isValidHexDigest(input.original_ship_commit) ||
    !isValidHexDigest(input.revert_commit) ||
    input.original_ship_commit === input.revert_commit ||
    !runId ||
    !workerId ||
    !verifierId ||
    !isValidIsoTimestamp(input.occurred_at) ||
    !isValidToken(input.test_id) ||
    !isValidToken(reason) ||
    (input.verifier_stream !== undefined && !isValidToken(input.verifier_stream)) ||
    (input.domain !== undefined && !isValidToken(input.domain)) ||
    (input.subject !== undefined && !isValidToken(input.subject))
  ) {
    return { status: "refused", blocked: false, refusal_reason: "invalid_revert_input" };
  }
  const feedPath = config.verifierFeedPath ?? config.feedPath;
  if (!feedPath) {
    return { status: "failed_open", blocked: false, error_kind: "feed_error", detail: "no verifier feedPath configured" };
  }

  const eventId = deterministicEventId([
    config.sourceId,
    config.project,
    input.original_correction_event_id,
    input.revert_commit,
    "post-ship-revert",
  ]);

  const step2 = transport.protocol === "step2";
  const status: EpisodeStatus = step2 ? "reverted" : "failed";

  const event: EpisodeEvent = {
    schema_version: "engineering-event/v1",
    source_id: config.sourceId,
    tenant: config.tenant,
    project: config.project,
    room: config.room,
    event_id: eventId,
    producer_stream: input.verifier_stream ?? "check",
    seq: 1,
    occurred_at: input.occurred_at,
    kind: "verification",
    status,
    provenance: "observed",
    run_id: runId,
    worker_id: workerId,
    verifier_id: verifierId,
    target_id: input.original_correction_event_id,
    verdict: "contradicts",
    reason,
    before_commit: input.original_ship_commit,
    after_commit: input.revert_commit,
    test_id: input.test_id,
    ...(step2 && input.domain ? { domain: input.domain } : {}),
    ...(step2 && input.subject ? { subject: input.subject } : {}),
    cited_event_ids: [input.original_correction_event_id],
    unknown_fields: [],
  };

  const valid = validatePortableEvent(event, { protocol: transport.protocol });
  if (!valid.ok) return { status: "refused", blocked: false, refusal_reason: valid.reason };

  const existing = transport.query(
    { view: "event", source_id: config.sourceId, project: config.project, event: eventId, limit: 1 },
    { timeoutMs: config.queryTimeoutMs },
  );
  if (
    existing.ok &&
    existing.response.items.some(
      (it) => it && typeof it === "object" && it.event_id === eventId && it.source_id === config.sourceId && it.project === config.project,
    )
  ) {
    return { status: "deduplicated", blocked: false, event_id: eventId };
  }

  const writeRes = transport.appendAndSync({
    feedPath,
    sourceId: config.sourceId,
    project: config.project,
    events: [event],
    timeoutMs: config.syncTimeoutMs,
  });
  if (!writeRes.ok) {
    return {
      status: "failed_open",
      blocked: false,
      error_kind: writeRes.error_kind,
      error_code: writeRes.error_code,
      detail: writeRes.detail,
    };
  }
  const deduped = writeRes.written_event_ids.length === 0 && writeRes.deduplicated_event_ids.length > 0;
  return {
    status: deduped ? "deduplicated" : "recorded",
    blocked: false,
    event_id: eventId,
    sync_receipt: writeRes.sync_receipt,
  };
}
