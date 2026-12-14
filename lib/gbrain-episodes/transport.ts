/**
 * Transport contract and real-CLI adapter for GBrain engineering episodes.
 *
 * Clearly distinguishes:
 *   - mode: "real-cli-contract" — builds exact GBrain episodes CLI invocations routed
 *     exclusively through lib/gbrain-exec.ts (spawnGbrain) for DATABASE_URL
 *     isolation, GBRAIN_HOME consistency, timeout protection, and Windows
 *     shell handling. Never enables remote publication; never creates a
 *     parallel gstack memory store (appends only to an owner-enrolled GBrain
 *     portable JSONL feed path with O_NOFOLLOW symlink refusal).
 *   - mode: "stub" — in-memory deterministic GBrain episodes contract fixture for $0
 *     offline tests (lives in test/fixtures/gbrain-episodes/).
 */
import type { SpawnSyncReturns } from "node:child_process";
import { isExecTimeout, spawnGbrain, type SpawnGbrainOptions } from "../gbrain-exec";
import {
  VALID_QUERY_VIEWS,
  VALID_STATUSES,
  isValidEventId,
  isValidHexDigest,
  isValidIsoTimestamp,
  isValidOpaqueHandle,
  isValidSourceId,
  isValidToken,
  type ContractProtocolMode,
  type EpisodeEvent,
  type EpisodeQuery,
  type EpisodeQueryResponse,
  type EpisodeSyncReceipt,
} from "./contract";
import { appendPortableFeedSafely } from "./feed-io";

export const MAX_SYNC_ITERATIONS = 8;

export type TransportErrorKind =
  | "enoent"
  | "timeout"
  | "non_zero_exit"
  | "invalid_json"
  | "invalid_query"
  | "feed_error"
  | "sync_not_ingested"
  | "scope_mismatch";

/**
 * Authoritative source/project scope binding attested by the transport that
 * executed a strictly --source + --project partitioned GBrain episodes query.
 */
export interface AuthoritativeQueryScope {
  readonly source_id: string;
  readonly project: string;
  readonly bound_by: "scoped_cli_contract" | "partition_store";
  readonly response_format: "compact" | "full" | "unspecified";
}

export type EpisodeWriteTransportResult =
  | {
      ok: true;
      mode: "real-cli-contract" | "stub";
      written_event_ids: string[];
      deduplicated_event_ids: string[];
      sync_receipt: EpisodeSyncReceipt | null;
    }
  | {
      ok: false;
      mode: "real-cli-contract" | "stub";
      error_kind: TransportErrorKind;
      error_code?: string;
      detail: string;
    };

export type EpisodeQueryTransportResult =
  | {
      ok: true;
      mode: "real-cli-contract" | "stub";
      response: EpisodeQueryResponse;
      /** Authoritative query scope bound by the executed CLI argv or partition store. */
      scope_binding?: AuthoritativeQueryScope;
    }
  | {
      ok: false;
      mode: "real-cli-contract" | "stub";
      error_kind: TransportErrorKind;
      error_code?: string;
      detail: string;
    };

export interface EpisodesTransport {
  readonly mode: "real-cli-contract" | "stub";
  readonly protocol: ContractProtocolMode;
  appendAndSync(opts: {
    feedPath: string;
    sourceId: string;
    project: string;
    events: readonly EpisodeEvent[];
    timeoutMs: number;
  }): EpisodeWriteTransportResult;
  query(query: EpisodeQuery, opts: { timeoutMs: number }): EpisodeQueryTransportResult;
}

export type GbrainSpawnFn = (
  args: string[],
  opts?: SpawnGbrainOptions,
) => SpawnSyncReturns<string>;

export interface RealCliTransportOptions {
  baseEnv?: NodeJS.ProcessEnv;
  cwd?: string;
  /**
   * Contract protocol mode:
   *   - "7da23de9" (default): strict compatibility with baseline draft SHA 7da23de9c1c3.
   *   - "step2": emits 8905c699 Step 2 flags (--domain, --subject, --eligibility, --format, tokenized --term).
   */
  protocol?: ContractProtocolMode;
  /** Bounded multi-stream sync drain cap (default MAX_SYNC_ITERATIONS = 8). */
  maxSyncIterations?: number;
  /** Test-only DI seam; defaults to lib/gbrain-exec spawnGbrain. */
  execOverride?: GbrainSpawnFn;
}

// Strict metachar/env-expansion/flag-injection safe allowlists (safe under
// Windows cmd.exe shell:true in spawnGbrain and POSIX execv).
const SAFE_SINGLE_TOKEN_TERM_RE = /^[A-Za-z0-9_.:/@][A-Za-z0-9_.:/@-]{0,255}$/;
const SAFE_MULTI_TOKEN_TERM_RE = /^[A-Za-z0-9_.:/@][A-Za-z0-9_.:/@ -]{0,255}$/;
const SAFE_CURSOR_RE = /^[A-Za-z0-9_.:=+/][A-Za-z0-9_.:=+/@-]{0,255}$/;

export function isSafeQueryTerm(raw: unknown, protocol: ContractProtocolMode = "7da23de9"): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const re = protocol === "step2" ? SAFE_MULTI_TOKEN_TERM_RE : SAFE_SINGLE_TOKEN_TERM_RE;
  return re.test(trimmed);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function safeRunGbrain(
  runGbrain: GbrainSpawnFn,
  argv: string[],
  opts: SpawnGbrainOptions,
): SpawnSyncReturns<string> {
  try {
    const safeTimeout =
      typeof opts.timeout === "number" && Number.isFinite(opts.timeout)
        ? Math.max(50, Math.trunc(opts.timeout))
        : 1_500;
    return runGbrain(argv, { ...opts, timeout: safeTimeout });
  } catch (err) {
    return {
      pid: 0,
      output: [],
      stdout: "",
      stderr: (err as Error)?.message ?? String(err),
      status: 1,
      signal: null,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

export function buildEpisodesQueryArgv(
  q: EpisodeQuery,
  opts: { protocol?: ContractProtocolMode } = {},
): string[] | null {
  const protocol = opts.protocol ?? "7da23de9";
  if (!isValidSourceId(q.source_id) || !isValidToken(q.project) || !VALID_QUERY_VIEWS.has(q.view)) return null;
  const argv = [
    "episodes",
    "query",
    "--source",
    q.source_id,
    "--project",
    q.project,
    "--view",
    q.view,
  ];
  if (q.run !== undefined) {
    if (!isValidOpaqueHandle(q.run)) return null;
    argv.push("--run", q.run);
  }
  if (q.event !== undefined) {
    if (!isValidEventId(q.event)) return null;
    argv.push("--event", q.event);
  }
  if (q.since !== undefined) {
    if (!isValidIsoTimestamp(q.since)) return null;
    argv.push("--since", q.since);
  }
  if (q.until !== undefined) {
    if (!isValidIsoTimestamp(q.until)) return null;
    argv.push("--until", q.until);
  }
  if (q.tool !== undefined) {
    if (!isValidToken(q.tool)) return null;
    argv.push("--tool", q.tool);
  }
  if (q.skill !== undefined) {
    if (!isValidToken(q.skill)) return null;
    argv.push("--skill", q.skill);
  }
  if (q.revision !== undefined) {
    if (!isValidToken(q.revision) && !isValidHexDigest(q.revision)) return null;
    argv.push("--revision", q.revision);
  }
  if (q.outcome !== undefined) {
    if (!VALID_STATUSES.has(q.outcome)) return null;
    argv.push("--outcome", q.outcome);
  }
  if (q.experiment !== undefined) {
    if (!isValidToken(q.experiment)) return null;
    argv.push("--experiment", q.experiment);
  }
  if (q.term !== undefined) {
    const trimmed = typeof q.term === "string" ? q.term.trim() : "";
    if (!isSafeQueryTerm(trimmed, protocol)) return null;
    argv.push("--term", trimmed);
  }
  if (protocol === "step2") {
    if (q.domain !== undefined) {
      if (!isValidToken(q.domain)) return null;
      argv.push("--domain", q.domain);
    }
    if (q.subject !== undefined) {
      if (!isValidToken(q.subject)) return null;
      argv.push("--subject", q.subject);
    }
    if (q.eligibility !== undefined) {
      if (q.eligibility !== "all" && q.eligibility !== "eligible") return null;
      argv.push("--eligibility", q.eligibility);
    }
    if (q.format !== undefined) {
      if (q.format !== "compact" && q.format !== "full") return null;
      argv.push("--format", q.format);
    }
  }
  if (q.cursor !== undefined) {
    if (typeof q.cursor !== "string" || !SAFE_CURSOR_RE.test(q.cursor)) return null;
    argv.push("--cursor", q.cursor);
  }
  if (q.limit !== undefined) {
    if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 100) return null;
    argv.push("--limit", String(q.limit));
  }
  argv.push("--json");
  return argv;
}

export function buildEpisodesSyncArgv(sourceId: string, project: string): string[] | null {
  if (!isValidSourceId(sourceId) || !isValidToken(project)) return null;
  return ["episodes", "sync", "--source", sourceId, "--project", project, "--json"];
}

function classifySpawnFailure(
  res: SpawnSyncReturns<string>,
): { error_kind: TransportErrorKind; error_code?: string; detail: string } {
  const err = res.error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | undefined;
  if (err?.code === "ENOENT") {
    return { error_kind: "enoent", detail: "gbrain binary not found on PATH" };
  }
  if (isExecTimeout(err) || res.signal === "SIGTERM") {
    return { error_kind: "timeout", detail: "gbrain episodes command timed out" };
  }
  let parsedCode: string | undefined;
  const rawOut = (res.stdout || res.stderr || "").trim();
  if (rawOut.startsWith("{")) {
    try {
      const obj = JSON.parse(rawOut) as { code?: unknown; error?: { code?: unknown } };
      if (typeof obj.code === "string") parsedCode = obj.code;
      else if (typeof obj.error?.code === "string") parsedCode = obj.error.code;
    } catch {
      // Retain non_zero_exit classification.
    }
  }
  return {
    error_kind: "non_zero_exit",
    error_code: parsedCode,
    detail: `gbrain episodes exited ${String(res.status)}${parsedCode ? ` (${parsedCode})` : ""}`,
  };
}

function extractBoundCliScope(
  argv: readonly string[],
): { source_id: string; project: string } | null {
  let sourceId: string | null = null;
  let project: string | null = null;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg.startsWith("--") && i + 1 < argv.length) {
      const val = argv[i + 1] ?? null;
      if (arg === "--source") sourceId = val;
      else if (arg === "--project") project = val;
      i += 1;
    }
  }
  if (!sourceId || !project || !isValidSourceId(sourceId) || !isValidToken(project)) return null;
  return { source_id: sourceId, project };
}

function hasMismatchedEnvelopeScope(
  parsed: Partial<EpisodeQueryResponse>,
  expectedSourceId: string,
  expectedProject: string,
): boolean {
  const candidates = [
    { source_id: parsed.source_id, project: parsed.project },
    parsed.scope,
    parsed.filters,
  ];
  for (const c of candidates) {
    if (!c || typeof c !== "object") continue;
    if (c.source_id !== undefined && c.source_id !== expectedSourceId) return true;
    if (c.project !== undefined && c.project !== expectedProject) return true;
  }
  return false;
}

interface SyncDrainSummary {
  ok: true;
  receipt: EpisodeSyncReceipt;
  capped: boolean;
  sawNamedInput: boolean;
  targetStreamCompleted: boolean;
  targetInserted: number;
  targetDuplicate: number;
  targetConflicts: number;
}

function drainMultiStreamSync(
  runGbrain: GbrainSpawnFn,
  syncArgv: string[],
  opts: { targetStream?: string; timeoutMs: number; maxIterations: number; cwd?: string; baseEnv?: NodeJS.ProcessEnv },
): SyncDrainSummary | { ok: false; error_kind: TransportErrorKind; error_code?: string; detail: string } {
  const deadline = Date.now() + opts.timeoutMs;
  let totalInserted = 0;
  let totalDuplicate = 0;
  let totalConflicts = 0;
  let targetInserted = 0;
  let targetDuplicate = 0;
  let targetConflicts = 0;
  let lastSearchable: number | undefined;
  let lastReceipt: EpisodeSyncReceipt = {};
  const syncedInputs: string[] = [];
  const visitedInputs = new Set<string>();
  let sawNamedInput = false;
  let seenTargetStream = !opts.targetStream;
  let targetStreamCompleted = !opts.targetStream;
  let completedCleanly = false;

  for (let iter = 0; iter < opts.maxIterations; iter++) {
    const remainingMs = deadline - Date.now();
    if (iter > 0 && remainingMs <= 0) {
      return { ok: false, error_kind: "timeout", detail: "gbrain episodes sync drain exceeded timeout budget" };
    }
    const res = safeRunGbrain(runGbrain, syncArgv, {
      timeout: Math.max(50, remainingMs),
      cwd: opts.cwd,
      baseEnv: opts.baseEnv,
    });
    if (res.error || res.status !== 0) {
      return { ok: false, ...classifySpawnFailure(res) };
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(res.stdout || "{}");
    } catch {
      return { ok: false, error_kind: "invalid_json", detail: "gbrain episodes sync returned non-JSON stdout" };
    }
    if (!isPlainObject(parsedRaw)) {
      return { ok: false, error_kind: "invalid_json", detail: "gbrain episodes sync returned non-object JSON" };
    }
    const parsed = parsedRaw as EpisodeSyncReceipt;
    if (parsed.code && parsed.code !== "ok" && parsed.code !== "not_due") {
      return {
        ok: false,
        error_kind: "non_zero_exit",
        error_code: parsed.code,
        detail: "gbrain episodes sync reported " + parsed.code,
      };
    }

    lastReceipt = parsed;
    const ins = typeof parsed.inserted === "number" && Number.isFinite(parsed.inserted) ? parsed.inserted : 0;
    const dup = typeof parsed.duplicate === "number" && Number.isFinite(parsed.duplicate) ? parsed.duplicate : 0;
    const conf = typeof parsed.conflicts === "number" && Number.isFinite(parsed.conflicts) ? parsed.conflicts : 0;
    totalInserted += ins;
    totalDuplicate += dup;
    totalConflicts += conf;
    if (typeof parsed.searchable === "number" && Number.isFinite(parsed.searchable)) lastSearchable = parsed.searchable;

    if (typeof parsed.input === "string" && parsed.input.length > 0) {
      sawNamedInput = true;
      syncedInputs.push(parsed.input);
    }
    const isTarget = Boolean(opts.targetStream && parsed.input === opts.targetStream);
    if (isTarget) {
      seenTargetStream = true;
      targetInserted += ins;
      targetDuplicate += dup;
      targetConflicts += conf;
    }

    if (parsed.code === "not_due") {
      completedCleanly = true;
      break;
    }
    if (!parsed.input) {
      if (parsed.more !== true) {
        completedCleanly = true;
        break;
      }
      continue;
    }
    if (seenTargetStream && parsed.more !== true) {
      targetStreamCompleted = true;
      completedCleanly = true;
      break;
    }
    if (!seenTargetStream && parsed.more !== true && visitedInputs.has(parsed.input)) {
      completedCleanly = true;
      break;
    }
    visitedInputs.add(parsed.input);
  }

  return {
    ok: true,
    capped: !completedCleanly,
    sawNamedInput,
    targetStreamCompleted,
    targetInserted,
    targetDuplicate,
    targetConflicts,
    receipt: {
      ...lastReceipt,
      contract_version: 1,
      inserted: totalInserted,
      duplicate: totalDuplicate,
      conflicts: totalConflicts,
      ...(lastSearchable !== undefined ? { searchable: lastSearchable } : {}),
      ...(syncedInputs.length > 0 ? { synced_inputs: syncedInputs } : {}),
    },
  };
}

function executeScopedCliQuery(
  runGbrain: GbrainSpawnFn,
  protocol: ContractProtocolMode,
  query: EpisodeQuery,
  opts: { timeoutMs: number; cwd?: string; baseEnv?: NodeJS.ProcessEnv },
): EpisodeQueryTransportResult {
  const argv = buildEpisodesQueryArgv(query, { protocol });
  if (!argv) {
    return { ok: false, mode: "real-cli-contract", error_kind: "invalid_query", detail: "query failed #11746 validation" };
  }
  const boundScope = extractBoundCliScope(argv);
  if (!boundScope || boundScope.source_id !== query.source_id || boundScope.project !== query.project) {
    return {
      ok: false,
      mode: "real-cli-contract",
      error_kind: "scope_mismatch",
      error_code: "argv_scope_unbound",
      detail: "query argv failed authoritative --source/--project binding check",
    };
  }
  const res = safeRunGbrain(runGbrain, argv, {
    timeout: opts.timeoutMs,
    cwd: opts.cwd,
    baseEnv: opts.baseEnv,
  });
  if (res.error || res.status !== 0) {
    return { ok: false, mode: "real-cli-contract", ...classifySpawnFailure(res) };
  }
  try {
    const parsedRaw = JSON.parse(res.stdout || "null") as unknown;
    if (!isPlainObject(parsedRaw) || !Array.isArray(parsedRaw.items)) {
      return {
        ok: false,
        mode: "real-cli-contract",
        error_kind: "invalid_json",
        detail: "gbrain episodes query stdout missing items array",
      };
    }
    const parsed = parsedRaw as Partial<EpisodeQueryResponse>;
    if (
      (parsedRaw.contract_version !== undefined && parsedRaw.contract_version !== 1) ||
      parsedRaw.untrusted === false
    ) {
      return {
        ok: false,
        mode: "real-cli-contract",
        error_kind: "invalid_json",
        detail: "gbrain episodes query envelope contract_version/untrusted invalid",
      };
    }
    if (parsed.items!.some((it) => !isPlainObject(it))) {
      return {
        ok: false,
        mode: "real-cli-contract",
        error_kind: "invalid_json",
        detail: "gbrain episodes query items contained non-object entry",
      };
    }
    if (parsed.disputes !== undefined && (!Array.isArray(parsed.disputes) || parsed.disputes.some((d) => !isPlainObject(d)))) {
      return {
        ok: false,
        mode: "real-cli-contract",
        error_kind: "invalid_json",
        detail: "gbrain episodes query disputes contained non-object entry",
      };
    }
    if (hasMismatchedEnvelopeScope(parsed, boundScope.source_id, boundScope.project)) {
      return {
        ok: false,
        mode: "real-cli-contract",
        error_kind: "scope_mismatch",
        error_code: "envelope_scope_mismatch",
        detail: "gbrain episodes query envelope scope/filters disagreed with bound --source/--project",
      };
    }
    const envelopeVerified = parsed.contract_version === 1 && parsed.untrusted === true;
    const responseFormat = parsed.format === "compact" || parsed.format === "full" ? parsed.format : "unspecified";
    return {
      ok: true,
      mode: "real-cli-contract",
      ...(envelopeVerified
        ? {
            scope_binding: {
              source_id: boundScope.source_id,
              project: boundScope.project,
              bound_by: "scoped_cli_contract" as const,
              response_format: responseFormat,
            },
          }
        : {}),
      response: {
        contract_version: parsed.contract_version as 1,
        untrusted: parsed.untrusted as true,
        ...(parsed.source_id !== undefined ? { source_id: parsed.source_id } : {}),
        ...(parsed.project !== undefined ? { project: parsed.project } : {}),
        ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
        ...(parsed.filters !== undefined ? { filters: parsed.filters } : {}),
        format: parsed.format,
        eligibility: parsed.eligibility,
        items: parsed.items!,
        disputes: Array.isArray(parsed.disputes) ? parsed.disputes : undefined,
        excluded_counts: parsed.excluded_counts,
        partial: Boolean(parsed.partial),
        gaps: isPlainObject(parsed.gaps) ? (parsed.gaps as Record<string, number>) : {},
        cursor: typeof parsed.cursor === "string" ? parsed.cursor : null,
        total: typeof parsed.total === "number" ? parsed.total : parsed.items!.length,
        coverage: isPlainObject(parsed.coverage) ? parsed.coverage : undefined,
      },
    };
  } catch {
    return {
      ok: false,
      mode: "real-cli-contract",
      error_kind: "invalid_json",
      detail: "gbrain episodes query returned invalid JSON",
    };
  }
}

export function createRealCliEpisodesTransport(opts: RealCliTransportOptions = {}): EpisodesTransport {
  const runGbrain: GbrainSpawnFn = opts.execOverride ?? spawnGbrain;
  const protocol: ContractProtocolMode = opts.protocol ?? "7da23de9";
  const maxSyncIterations = Math.max(1, Math.min(16, opts.maxSyncIterations ?? MAX_SYNC_ITERATIONS));

  return {
    mode: "real-cli-contract",
    protocol,

    appendAndSync({ feedPath, sourceId, project, events, timeoutMs }): EpisodeWriteTransportResult {
      const syncArgv = buildEpisodesSyncArgv(sourceId, project);
      if (!syncArgv) {
        return { ok: false, mode: "real-cli-contract", error_kind: "invalid_query", detail: "invalid source_id or project" };
      }
      const appendRes = appendPortableFeedSafely(feedPath, events, protocol);
      if (!appendRes.ok) {
        return { ok: false, mode: "real-cli-contract", error_kind: "feed_error", detail: appendRes.detail };
      }

      // Always run bounded sync drain even when lines were already on disk (e.g.,
      // recovering from an earlier interrupted sync) — a persisted feed entry
      // alone is NEVER proof of successful ingestion.
      const drain = drainMultiStreamSync(runGbrain, syncArgv, {
        targetStream: events[0]?.producer_stream,
        timeoutMs,
        maxIterations: maxSyncIterations,
        cwd: opts.cwd,
        baseEnv: opts.baseEnv,
      });
      if (!drain.ok) {
        return {
          ok: false,
          mode: "real-cli-contract",
          error_kind: drain.error_kind,
          error_code: drain.error_code,
          detail: drain.detail,
        };
      }

      const allIds = events.map((e) => e.event_id);
      if ((drain.receipt.conflicts ?? 0) > 0 || drain.targetConflicts > 0) {
        return {
          ok: false,
          mode: "real-cli-contract",
          error_kind: "sync_not_ingested",
          error_code: "sync_conflict",
          detail: "gbrain episodes sync reported conflicting event variants",
        };
      }

      const targetStream = events[0]?.producer_stream;
      const effectiveInserted = targetStream && drain.sawNamedInput ? drain.targetInserted : (drain.receipt.inserted ?? 0);
      const effectiveDuplicate = targetStream && drain.sawNamedInput ? drain.targetDuplicate : (drain.receipt.duplicate ?? 0);
      const targetVerifiedBySync = !drain.capped && (!targetStream || !drain.sawNamedInput || drain.targetStreamCompleted);

      if (targetVerifiedBySync && effectiveInserted > 0) {
        return {
          ok: true,
          mode: "real-cli-contract",
          written_event_ids: allIds,
          deduplicated_event_ids: [],
          sync_receipt: drain.receipt,
        };
      }
      if (targetVerifiedBySync && effectiveDuplicate > 0) {
        return {
          ok: true,
          mode: "real-cli-contract",
          written_event_ids: [],
          deduplicated_event_ids: allIds,
          sync_receipt: drain.receipt,
        };
      }

      // Sync did not confirm target stream ingestion (not_due, capped drain,
      // another stream filled iterations, or already-advanced cursor). Verify
      // every written event via scoped read-back rather than assuming ingestion.
      if (allIds.length > 0) {
        const probeTimeout = Math.min(timeoutMs, 1_500);
        const allIngested = allIds.every((evId) => {
          const probe = executeScopedCliQuery(
            runGbrain,
            protocol,
            { view: "event", source_id: sourceId, project, event: evId, limit: 1 },
            { timeoutMs: probeTimeout, cwd: opts.cwd, baseEnv: opts.baseEnv },
          );
          return (
            probe.ok &&
            probe.response.items.some(
              (it) => it && typeof it === "object" && it.event_id === evId && it.source_id === sourceId && it.project === project,
            )
          );
        });
        if (allIngested) {
          return {
            ok: true,
            mode: "real-cli-contract",
            written_event_ids: [],
            deduplicated_event_ids: allIds,
            sync_receipt: drain.receipt,
          };
        }
      }

      return {
        ok: false,
        mode: "real-cli-contract",
        error_kind: "sync_not_ingested",
        error_code: drain.capped ? "sync_cap_reached" : (drain.receipt.code ?? "sync_not_ingested"),
        detail: "feed lines persisted on disk were not confirmed ingested by gbrain episodes sync",
      };
    },

    query(query, { timeoutMs }): EpisodeQueryTransportResult {
      return executeScopedCliQuery(runGbrain, protocol, query, {
        timeoutMs,
        cwd: opts.cwd,
        baseEnv: opts.baseEnv,
      });
    },
  };
}
