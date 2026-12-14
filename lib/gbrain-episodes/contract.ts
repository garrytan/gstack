/**
 * Contract types and strict validators for the opt-in gstack <-> GBrain
 * engineering episodes adapter.
 *
 * Canonical contract alignment:
 *   - GBrain episodes baseline contract: 7da23de9c1c32cedbf4ab703bb055b8975416d87
 *   - GBrain episodes Step 2 contract:   8905c699a51e2764a4593db1fc44cf805db2f63d
 *   - Contract specification digest:     SHA-256 9b64737fc94b
 *
 * Zero runtime authority in event payloads: visibility, visibility_acl,
 * classification, first_available_at, and verifier are never emitted by gstack
 * and are rejected if present on outbound portable rows.
 */
import { createHash } from "node:crypto";

export const ENGINEERING_EVENT_SCHEMA_VERSION = "engineering-event/v1" as const;
export const GBRAIN_CONTRACT_PIN_SHA = "7da23de9c1c32cedbf4ab703bb055b8975416d87" as const;
export const GBRAIN_CONTRACT_STEP2_PIN_SHA = "8905c699a51e2764a4593db1fc44cf805db2f63d" as const;
export const GBRAIN_CONTRACT_DOC_SHA256 = "9b64737fc94b" as const;

export type EvidenceTierLabel =
  | "stub"
  | "real-cli-contract"
  | "deterministic-demo"
  | "live-model"
  | "landed";

export type ContractProtocolMode = "7da23de9" | "step2";

export type EpisodeOrigin =
  | "openclaw-file"
  | "openclaw-gateway"
  | "capy"
  | "agentrun"
  | "portable"
  | "junit";

export type EpisodeStatus =
  | "unknown"
  | "running"
  | "pending"
  | "waiting"
  | "blocked"
  | "ok"
  | "error"
  | "timeout"
  | "cancelled"
  | "crashed"
  | "failed"
  | "discarded"
  | "passed"
  | "completed"
  | "abandoned"
  | "reverted";

export type EpisodeKind =
  | "run"
  | "delegation"
  | "handoff"
  | "tool_call"
  | "tool_result"
  | "experiment_attempt"
  | "verification"
  | "correction"
  | "regression_link"
  | "skill_event"
  | "restart"
  | "recurrence"
  | "artifact"
  | "test"
  | "compaction";

export type EpisodeProvenance = "observed" | "agent_reported" | "derived";
export type EpisodeApplicabilityStatus = "applicable" | "expired" | "unknown";
export type EpisodeVerificationState =
  | "verified_independent"
  | "contradicted"
  | "reported"
  | "unknown";
export type EpisodeEvidenceEligibility =
  | "eligible"
  | "disputed"
  | "reverted"
  | "failed"
  | "expired"
  | "unverified";

export const NON_PROMOTABLE_STATUSES: ReadonlySet<EpisodeStatus> = new Set([
  "failed",
  "error",
  "timeout",
  "crashed",
  "discarded",
  "abandoned",
  "cancelled",
  "reverted",
  "unknown",
  "pending",
  "running",
  "waiting",
  "blocked",
]);

export const REVERT_REASON_TOKENS: ReadonlySet<string> = new Set([
  "reverted",
  "reason-ship-reverted",
  "reason-post-ship-revert",
]);

export interface EpisodeScope {
  source_id: string;
  tenant: string;
  project: string;
  room: string;
}

export interface EpisodeEvent extends EpisodeScope {
  schema_version: typeof ENGINEERING_EVENT_SCHEMA_VERSION;
  event_id: string;
  producer_stream: string;
  seq: number | null;
  occurred_at: string | null;
  kind: EpisodeKind;
  status: EpisodeStatus;
  provenance: EpisodeProvenance;
  run_id: string | null;
  parent_event_id?: string | null;
  parent_run_id?: string | null;
  session_id?: string | null;
  turn_id?: string | null;
  task_id?: string | null;
  worker_id?: string | null;
  call_id?: string | null;
  tool?: string;
  duration_ms?: number;
  tool_exit_ok?: boolean;
  task_verified_ok?: boolean;
  attempt?: number;
  retry_of?: string;
  model?: string;
  runtime?: string;
  args?: Record<string, boolean | number>;
  result?: Record<string, boolean | number>;
  error_code?: string;
  skill_id?: string;
  revision?: string;
  stage?: "suggested" | "read" | "applied";
  step_id?: string;
  artifact_ref?: string;
  artifact_hash?: string;
  test_id?: string;
  variant?: string;
  before_commit?: string;
  after_commit?: string;
  pr_number?: number;
  experiment_id?: string;
  objective?: string;
  hypothesis?: string;
  alternative?: string;
  setup?: string;
  control?: string;
  variable?: string;
  measurement?: number;
  unit?: string;
  reason?: string;
  target_id?: string;
  verifier_id?: string;
  verdict?: "supports" | "contradicts" | "unknown";
  applicability?: string;
  valid_until?: string;
  /** Step 2 additive fields (omitted when protocol === "7da23de9"). */
  domain?: string;
  subject?: string;
  counterexample?: string;
  cited_event_ids: string[];
  unknown_fields: string[];
}

export interface EpisodeVerifierInfo {
  event_id: string;
  principal: string;
  worker_id: string | null;
  verifier_id: string | null;
  verdict: "supports" | "contradicts" | "unknown";
  independent: boolean;
  applicability: string | null;
  valid_until: string | null;
  applicability_status: EpisodeApplicabilityStatus;
}

/**
 * Projected row returned by `gbrain episodes query` (covers full 7da23de9/view=event
 * items, 8905c699 toCompactEpisodeItem rows omitting source_id/project, and
 * 8905c699 toDisputeSummary rows omitting source_id/project/provenance).
 */
export interface EpisodeItem {
  schema_version?: typeof ENGINEERING_EVENT_SCHEMA_VERSION;
  source_id?: string;
  tenant?: string;
  project?: string;
  room?: string;
  event_id: string;
  producer_stream?: string;
  seq?: number | null;
  occurred_at?: string | null;
  kind: EpisodeKind;
  status: EpisodeStatus;
  provenance?: EpisodeProvenance;
  run_id?: string | null;
  parent_event_id?: string | null;
  parent_run_id?: string | null;
  session_id?: string | null;
  turn_id?: string | null;
  task_id?: string | null;
  worker_id?: string | null;
  call_id?: string | null;
  tool?: string | null;
  duration_ms?: number;
  tool_exit_ok?: boolean;
  task_verified_ok?: boolean;
  attempt?: number;
  retry_of?: string;
  model?: string;
  runtime?: string;
  args?: Record<string, boolean | number>;
  result?: Record<string, boolean | number>;
  error_code?: string;
  skill_id?: string;
  revision?: string;
  stage?: "suggested" | "read" | "applied";
  step_id?: string;
  artifact_ref?: string;
  artifact_hash?: string;
  test_id?: string;
  variant?: string;
  before_commit?: string;
  after_commit?: string;
  pr_number?: number;
  experiment_id?: string;
  objective?: string;
  hypothesis?: string;
  alternative?: string;
  setup?: string;
  control?: string;
  variable?: string;
  measurement?: number;
  unit?: string;
  reason?: string;
  target_id?: string;
  verifier_id?: string;
  verdict?: "supports" | "contradicts" | "unknown";
  applicability?: string;
  valid_until?: string;
  domain?: string | null;
  subject?: string | null;
  counterexample?: string;
  cited_event_ids: string[];
  unknown_fields?: string[];
  origin?: EpisodeOrigin;
  producer?: string;
  principal?: string;
  verifier?: boolean;
  input_id?: string;
  first_available_at?: string;
  redacted?: boolean;
  disputed: boolean;
  conflict?: boolean;
  conflict_fields?: string[];
  applicability_status?: EpisodeApplicabilityStatus;
  applicability_conditions?: string | null;
  applicability_valid_until?: string | null;
  verification_state: EpisodeVerificationState;
  verified_by?: EpisodeVerifierInfo[];
  supporting_event_ids?: string[];
  contradicting_event_ids?: string[];
  dispute_citations: string[];
  disputed_via_event_ids?: string[];
  has_missing_evidence?: boolean;
  evidence_status?: "complete" | "partial" | "unknown";
  reason_evidence?: "stated" | "derived" | "unknown";
  reconciled_event_ids?: string[];
  evidence_eligibility?: EpisodeEvidenceEligibility;
  reverted?: boolean;
  reverted_by_event_ids?: string[];
  reversal_reasons?: string[];
  revoked?: boolean;
  deleted?: boolean;
}

export interface EpisodeQuery {
  view: "timeline" | "tree" | "search" | "recurrence" | "event";
  source_id: string;
  project: string;
  run?: string;
  event?: string;
  since?: string;
  until?: string;
  tool?: string;
  skill?: string;
  revision?: string;
  outcome?: EpisodeStatus;
  experiment?: string;
  term?: string;
  cursor?: string;
  limit?: number;
  /** Step 2 additive query filters (omitted on strict 7da23de9 CLI). */
  domain?: string;
  subject?: string;
  eligibility?: "eligible" | "all";
  format?: "compact" | "full";
}

export interface EpisodeExcludedCounts {
  failed: number;
  reverted: number;
  disputed: number;
  expired: number;
  unverified: number;
}

export interface EpisodeScopeEnvelope {
  source_id?: string;
  project?: string;
}

export interface EpisodeQueryResponse {
  contract_version: 1;
  untrusted: true;
  source_id?: string;
  project?: string;
  scope?: EpisodeScopeEnvelope;
  filters?: EpisodeScopeEnvelope;
  format?: "compact" | "full";
  eligibility?: "eligible" | "all";
  items: EpisodeItem[];
  disputes?: EpisodeItem[];
  excluded_counts?: Partial<EpisodeExcludedCounts>;
  partial: boolean;
  gaps: Record<string, number>;
  cursor: string | null;
  total: number;
  coverage?: {
    version: number;
    observed: number;
    expires_at: string | null;
    synthetic_as_of: string | null;
    mode?: "enabled" | "disabled" | "revoked" | "absent";
  };
}

export interface EpisodeSyncReceipt {
  contract_version?: 1;
  code?: string;
  input?: string;
  synced_inputs?: string[];
  read?: number;
  inserted?: number;
  duplicate?: number;
  conflicts?: number;
  bytes?: number;
  committed?: boolean;
  redacted?: number;
  accepted?: number;
  searchable?: number;
  more?: boolean;
  receipt?: string;
}

const RESERVED_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_AUTHORITY_KEYS = new Set([
  "visibility",
  "visibility_acl",
  "classification",
  "first_available_at",
  "verifier",
]);

const VALID_KINDS = new Set<EpisodeKind>([
  "run", "delegation", "handoff", "tool_call", "tool_result", "experiment_attempt",
  "verification", "correction", "regression_link", "skill_event", "restart",
  "recurrence", "artifact", "test", "compaction",
]);

export const VALID_STATUSES: ReadonlySet<EpisodeStatus> = new Set<EpisodeStatus>([
  "unknown", "running", "pending", "waiting", "blocked", "ok", "error", "timeout",
  "cancelled", "crashed", "failed", "discarded", "passed", "completed", "abandoned",
  "reverted",
]);

export const PROMOTABLE_STATUSES: ReadonlySet<EpisodeStatus> = new Set<EpisodeStatus>([
  "passed", "ok", "completed",
]);

export const VALID_QUERY_VIEWS: ReadonlySet<EpisodeQuery["view"]> = new Set<EpisodeQuery["view"]>([
  "event", "tree", "timeline", "search", "recurrence",
]);

const SAFE_MAP_KEYS = new Set([
  "count", "limit", "offset", "exit_code", "bytes", "passed", "failed", "skipped",
  "ok", "timeout_ms", "release_order", "assertions", "todo", "threshold_value",
  "threshold_passed", "parallel", "retries", "exit-code", "failed-count",
]);

export const TOKEN_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
export const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Exact GBrain episodes opaque handle format (`validHandle`). */
export const OPAQUE_HANDLE_RE = /^(?:id-[a-f0-9]{32}|[a-z]{1,5}[0-9]{1,12})$/;
export const EVENT_ID_RE = OPAQUE_HANDLE_RE;
export const HEX_DIGEST_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const ISO_UTC_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
export const ARTIFACT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;
export const MAX_NORMALIZED_EVENT_BYTES = 4096;

export function isValidToken(v: unknown): v is string {
  return typeof v === "string" && TOKEN_RE.test(v) && !RESERVED_PROTOTYPE_KEYS.has(v);
}

export function isValidSourceId(v: unknown): v is string {
  return typeof v === "string" && SOURCE_ID_RE.test(v) && !RESERVED_PROTOTYPE_KEYS.has(v);
}

export function isValidOpaqueHandle(v: unknown): v is string {
  return typeof v === "string" && OPAQUE_HANDLE_RE.test(v) && !RESERVED_PROTOTYPE_KEYS.has(v);
}

export function isValidEventId(v: unknown): v is string {
  return isValidOpaqueHandle(v);
}

export function isValidHexDigest(v: unknown): v is string {
  return typeof v === "string" && HEX_DIGEST_RE.test(v);
}

export function isValidIsoTimestamp(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_UTC_RE.test(v)) return false;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === v.slice(0, 19);
}

export function isValidArtifactRef(v: unknown): v is string {
  return typeof v === "string" && ARTIFACT_REF_RE.test(v) && !v.includes("..") && !v.startsWith("/");
}

export function isValidShipId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 128 && !/[\u0000-\u001f\u007f\u2028\u2029\s]/.test(v);
}

export function isValidPrNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
}

/**
 * Deterministic GBrain episodes opaqueId (`id-<32 lowerhex>`) so repeated capture for
 * the same verified ship receipt produces identical event_ids (capture once).
 */
export function deterministicEventId(parts: readonly string[]): string {
  const hex = createHash("sha256").update(parts.join("\u001f")).digest("hex").slice(0, 32);
  return `id-${hex}`;
}

/**
 * Normalize a caller-provided handle (run_id, worker_id, verifier_id, etc.)
 * into a GBrain episodes compliant opaque handle:
 *   - Already valid `id-<32hex>` or `[a-z]{1,5}[0-9]{1,12}` -> preserved verbatim.
 *   - Non-empty printable identifier without control chars (e.g. "run-thread-a")
 *     -> deterministically hashed to `id-<32 lowerhex>` within its namespace so
 *     distinct callers stay distinct and real `gbrain episodes sync` never exits 11.
 */
export function toOpaqueHandle(raw: unknown, namespace: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\u0000-\u001f\u007f\u2028\u2029\s]/.test(trimmed)) {
    return null;
  }
  if (RESERVED_PROTOTYPE_KEYS.has(trimmed)) return null;
  if (isValidOpaqueHandle(trimmed)) return trimmed;
  return deterministicEventId([namespace, trimmed]);
}

export function toSafeToken(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return isValidToken(cleaned) ? cleaned : null;
}

export interface EventValidationResult {
  ok: boolean;
  reason?: string;
}

export function validatePortableEvent(
  event: unknown,
  opts: { protocol?: ContractProtocolMode } = {},
): EventValidationResult {
  const protocol = opts.protocol ?? "step2";
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return { ok: false, reason: "not_an_object" };
  }
  const e = event as Record<string, unknown>;
  for (const forbidden of FORBIDDEN_AUTHORITY_KEYS) {
    if (forbidden in e) return { ok: false, reason: `forbidden_authority_field:${forbidden}` };
  }
  if (e.schema_version !== ENGINEERING_EVENT_SCHEMA_VERSION) {
    return { ok: false, reason: "invalid_schema_version" };
  }
  if (!isValidSourceId(e.source_id) || !isValidToken(e.tenant) || !isValidToken(e.project) || !isValidToken(e.room)) {
    return { ok: false, reason: "invalid_scope" };
  }
  if (!isValidOpaqueHandle(e.event_id) || !isValidToken(e.producer_stream)) {
    return { ok: false, reason: "invalid_event_identity" };
  }
  if (e.seq !== null && (!Number.isSafeInteger(e.seq) || (e.seq as number) < 0)) {
    return { ok: false, reason: "invalid_seq" };
  }
  if (e.occurred_at !== null && !isValidIsoTimestamp(e.occurred_at)) {
    return { ok: false, reason: "invalid_occurred_at" };
  }
  if (!VALID_KINDS.has(e.kind as EpisodeKind) || !VALID_STATUSES.has(e.status as EpisodeStatus)) {
    return { ok: false, reason: "invalid_kind_or_status" };
  }
  if (protocol === "7da23de9" && e.status === "reverted") {
    return { ok: false, reason: "status_reverted_requires_step2" };
  }
  if (e.provenance !== "observed" && e.provenance !== "agent_reported" && e.provenance !== "derived") {
    return { ok: false, reason: "invalid_provenance" };
  }
  // Enforce exact GBrain episodes opaque handles so real `episodes sync` never exits 11.
  if (e.run_id !== null && !isValidOpaqueHandle(e.run_id)) {
    return { ok: false, reason: "invalid_opaque_handle:run_id" };
  }
  for (const hField of ["parent_event_id", "parent_run_id", "worker_id", "target_id", "verifier_id"] as const) {
    if (e[hField] !== undefined && e[hField] !== null && !isValidOpaqueHandle(e[hField])) {
      return { ok: false, reason: `invalid_opaque_handle:${hField}` };
    }
  }
  if (!Array.isArray(e.cited_event_ids) || e.cited_event_ids.length > 32 || !e.cited_event_ids.every(isValidOpaqueHandle)) {
    return { ok: false, reason: "invalid_cited_event_ids" };
  }
  if (e.provenance === "derived" && e.cited_event_ids.length === 0) {
    return { ok: false, reason: "derived_missing_citations" };
  }
  if (!Array.isArray(e.unknown_fields) || !e.unknown_fields.every((f) => typeof f === "string" && isValidToken(f))) {
    return { ok: false, reason: "invalid_unknown_fields" };
  }
  for (const digestKey of ["before_commit", "after_commit", "artifact_hash"] as const) {
    if (e[digestKey] !== undefined && !isValidHexDigest(e[digestKey])) {
      return { ok: false, reason: `invalid_${digestKey}` };
    }
  }
  if (e.valid_until !== undefined && !isValidIsoTimestamp(e.valid_until)) {
    return { ok: false, reason: "invalid_valid_until" };
  }
  if (e.artifact_ref !== undefined && !isValidArtifactRef(e.artifact_ref)) {
    return { ok: false, reason: "invalid_artifact_ref" };
  }
  if (e.pr_number !== undefined && !isValidPrNumber(e.pr_number)) {
    return { ok: false, reason: "invalid_pr_number" };
  }
  if (e.verdict !== undefined && e.verdict !== "supports" && e.verdict !== "contradicts") {
    return { ok: false, reason: "invalid_verdict" };
  }
  if (e.tool_exit_ok !== undefined && typeof e.tool_exit_ok !== "boolean") {
    return { ok: false, reason: "invalid_tool_exit_ok" };
  }
  if (e.task_verified_ok !== undefined && typeof e.task_verified_ok !== "boolean") {
    return { ok: false, reason: "invalid_task_verified_ok" };
  }
  for (const mapKey of ["args", "result"] as const) {
    if (e[mapKey] !== undefined) {
      if (!isValidToken(e.tool)) return { ok: false, reason: `${mapKey}_requires_tool` };
      const mapVal = e[mapKey];
      if (!mapVal || typeof mapVal !== "object" || Array.isArray(mapVal)) {
        return { ok: false, reason: `invalid_${mapKey}` };
      }
      for (const [k, v] of Object.entries(mapVal as Record<string, unknown>)) {
        const okVal = typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e9);
        if (!SAFE_MAP_KEYS.has(k) || !okVal) {
          return { ok: false, reason: `invalid_${mapKey}_entry:${k}` };
        }
      }
    }
  }
  const termFields = [
    "tool", "skill_id", "error_code", "model", "runtime", "test_id", "variant",
    "objective", "hypothesis", "alternative", "setup", "control", "variable",
    "unit", "reason", "applicability",
  ] as const;
  for (const tf of termFields) {
    if (e[tf] !== undefined && !isValidToken(e[tf])) {
      return { ok: false, reason: `invalid_term:${tf}` };
    }
  }
  for (const step2Field of ["domain", "subject", "counterexample"] as const) {
    if (e[step2Field] !== undefined) {
      if (protocol === "7da23de9") {
        return { ok: false, reason: `step2_field_disallowed_on_7da23de9:${step2Field}` };
      }
      if (!isValidToken(e[step2Field])) {
        return { ok: false, reason: `invalid_term:${step2Field}` };
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(e), "utf8") > MAX_NORMALIZED_EVENT_BYTES) {
    return { ok: false, reason: "event_exceeds_4kib" };
  }
  return { ok: true };
}
