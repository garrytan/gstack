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
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { SpawnSyncReturns } from "node:child_process";
import { isExecTimeout, spawnGbrain, type SpawnGbrainOptions } from "../gbrain-exec";
import {
  isValidEventId,
  isValidSourceId,
  isValidToken,
  validatePortableEvent,
  type ContractProtocolMode,
  type EpisodeEvent,
  type EpisodeQuery,
  type EpisodeQueryResponse,
  type EpisodeSyncReceipt,
} from "./contract";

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

const SINGLE_TOKEN_TERM_RE = /^[^\s\u0000-\u001f\u007f\u2028\u2029]{1,256}$/;
const MULTI_TOKEN_TERM_RE = /^[^\u0000-\u001f\u007f\u2028\u2029]{1,256}$/;

export function buildEpisodesQueryArgv(
  q: EpisodeQuery,
  opts: { protocol?: ContractProtocolMode } = {},
): string[] | null {
  const protocol = opts.protocol ?? "7da23de9";
  if (!isValidSourceId(q.source_id) || !isValidToken(q.project)) return null;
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
  if (q.run !== undefined) argv.push("--run", q.run);
  if (q.event !== undefined) {
    if (!isValidEventId(q.event)) return null;
    argv.push("--event", q.event);
  }
  if (q.since !== undefined) argv.push("--since", q.since);
  if (q.until !== undefined) argv.push("--until", q.until);
  if (q.tool !== undefined) argv.push("--tool", q.tool);
  if (q.skill !== undefined) argv.push("--skill", q.skill);
  if (q.revision !== undefined) argv.push("--revision", q.revision);
  if (q.outcome !== undefined) argv.push("--outcome", q.outcome);
  if (q.experiment !== undefined) argv.push("--experiment", q.experiment);
  if (q.term !== undefined) {
    const trimmed = q.term.trim();
    const re = protocol === "step2" ? MULTI_TOKEN_TERM_RE : SINGLE_TOKEN_TERM_RE;
    if (!trimmed || !re.test(trimmed)) return null;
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
    if (q.eligibility !== undefined) argv.push("--eligibility", q.eligibility);
    if (q.format !== undefined) argv.push("--format", q.format);
  }
  if (q.cursor !== undefined) argv.push("--cursor", q.cursor);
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

function lineDigest(serializedLine: string): string {
  return createHash("sha256").update(serializedLine).digest("hex");
}

function readExistingLineDigests(feedPath: string): Set<string> {
  const digests = new Set<string>();
  const raw = fs.readFileSync(feedPath, "utf8");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    digests.add(lineDigest(trimmed));
  }
  return digests;
}

/**
 * Append validated JSONL rows to an owner-enrolled regular non-symlink file.
 * Deduplicates strictly by exact line digest (never by bare event_id alone) so
 * a previously failed/malformed line cannot poison a corrected retry, and the
 * caller still drains `episodes sync` if an earlier sync failed after append.
 */
function appendPortableFeedSafely(
  feedPath: string,
  events: readonly EpisodeEvent[],
  protocol: ContractProtocolMode,
): { ok: true; appended: string[]; alreadyOnDisk: string[] } | { ok: false; detail: string } {
  try {
    const stat = fs.lstatSync(feedPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, detail: "enrolled feed path must be a regular non-symlink file" };
    }
    const existingDigests = readExistingLineDigests(feedPath);
    const toAppendLines: string[] = [];
    const appended: string[] = [];
    const alreadyOnDisk: string[] = [];

    for (const ev of events) {
      const valid = validatePortableEvent(ev, { protocol });
      if (!valid.ok) {
        return { ok: false, detail: `outbound event failed #11746 validation: ${valid.reason}` };
      }
      const serialized = JSON.stringify(ev);
      const digest = lineDigest(serialized);
      if (existingDigests.has(digest)) {
        alreadyOnDisk.push(ev.event_id);
      } else {
        toAppendLines.push(serialized);
        appended.push(ev.event_id);
        existingDigests.add(digest);
      }
    }
    if (toAppendLines.length > 0) {
      const payload = toAppendLines.join("\n") + "\n";
      const fd = fs.openSync(feedPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
      try {
        fs.writeSync(fd, payload, null, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    return { ok: true, appended, alreadyOnDisk };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

/**
 * Bounded multi-stream sync drain per the GBrain episodes sync contract and
 * sync.ts:144-154 (round-robin across enrolled inputs such as main + check).
 * Drains until BOTH `more !== true` AND the target producer_stream has been
 * synced (or a full round-robin cycle completes / maxIterations / timeout).
 */
function extractBoundCliScope(
  argv: readonly string[],
): { source_id: string; project: string } | null {
  let sourceId: string | null = null;
  let project: string | null = null;
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === "--source") sourceId = argv[i + 1] ?? null;
    else if (argv[i] === "--project") project = argv[i + 1] ?? null;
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

function drainMultiStreamSync(
  runGbrain: GbrainSpawnFn,
  syncArgv: string[],
  opts: { targetStream?: string; timeoutMs: number; maxIterations: number; cwd?: string; baseEnv?: NodeJS.ProcessEnv },
):
  | { ok: true; receipt: EpisodeSyncReceipt; capped: boolean }
  | { ok: false; error_kind: TransportErrorKind; error_code?: string; detail: string } {
  const deadline = Date.now() + opts.timeoutMs;
  let totalInserted = 0;
  let totalDuplicate = 0;
  let totalConflicts = 0;
  let lastSearchable: number | undefined;
  let lastReceipt: EpisodeSyncReceipt = {};
  const syncedInputs: string[] = [];
  const visitedInputs = new Set<string>();
  let seenTargetStream = !opts.targetStream;
  let completedCleanly = false;

  for (let iter = 0; iter < opts.maxIterations; iter++) {
    const remainingMs = deadline - Date.now();
    if (iter > 0 && remainingMs <= 0) {
      return { ok: false, error_kind: "timeout", detail: "gbrain episodes sync drain exceeded timeout budget" };
    }
    const res = runGbrain(syncArgv, {
      timeout: Math.max(50, remainingMs),
      cwd: opts.cwd,
      baseEnv: opts.baseEnv,
    });
    if (res.error || res.status !== 0) {
      return { ok: false, ...classifySpawnFailure(res) };
    }
    let parsed: EpisodeSyncReceipt;
    try {
      parsed = JSON.parse(res.stdout || "{}") as EpisodeSyncReceipt;
    } catch {
      return { ok: false, error_kind: "invalid_json", detail: "gbrain episodes sync returned non-JSON stdout" };
    }
    if (parsed.code && parsed.code !== "ok" && parsed.code !== "not_due") {
      return {
        ok: false,
        error_kind: "non_zero_exit",
        error_code: parsed.code,
        detail: "gbrain episodes sync reported " + parsed.code,
      };
    }

    lastReceipt = parsed;
    totalInserted += typeof parsed.inserted === "number" ? parsed.inserted : 0;
    totalDuplicate += typeof parsed.duplicate === "number" ? parsed.duplicate : 0;
    totalConflicts += typeof parsed.conflicts === "number" ? parsed.conflicts : 0;
    if (typeof parsed.searchable === "number") lastSearchable = parsed.searchable;

    if (parsed.input) syncedInputs.push(parsed.input);
    if (opts.targetStream && parsed.input === opts.targetStream) seenTargetStream = true;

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
  const res = runGbrain(argv, {
    timeout: opts.timeoutMs,
    cwd: opts.cwd,
    baseEnv: opts.baseEnv,
  });
  if (res.error || res.status !== 0) {
    return { ok: false, mode: "real-cli-contract", ...classifySpawnFailure(res) };
  }
  try {
    const parsed = JSON.parse(res.stdout || "null") as Partial<EpisodeQueryResponse> | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
      return {
        ok: false,
        mode: "real-cli-contract",
        error_kind: "invalid_json",
        detail: "gbrain episodes query stdout missing items array",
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
        contract_version: 1,
        untrusted: true,
        ...(parsed.source_id !== undefined ? { source_id: parsed.source_id } : {}),
        ...(parsed.project !== undefined ? { project: parsed.project } : {}),
        ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
        ...(parsed.filters !== undefined ? { filters: parsed.filters } : {}),
        format: parsed.format,
        eligibility: parsed.eligibility,
        items: parsed.items,
        disputes: Array.isArray(parsed.disputes) ? parsed.disputes : undefined,
        excluded_counts: parsed.excluded_counts,
        partial: Boolean(parsed.partial),
        gaps: parsed.gaps && typeof parsed.gaps === "object" ? parsed.gaps : {},
        cursor: typeof parsed.cursor === "string" ? parsed.cursor : null,
        total: typeof parsed.total === "number" ? parsed.total : parsed.items.length,
        coverage: parsed.coverage,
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

      const insertedCount = drain.receipt.inserted ?? 0;
      const duplicateCount = drain.receipt.duplicate ?? 0;
      const allIds = events.map((e) => e.event_id);

      if (insertedCount > 0) {
        return {
          ok: true,
          mode: "real-cli-contract",
          written_event_ids: allIds,
          deduplicated_event_ids: [],
          sync_receipt: drain.receipt,
        };
      }
      if (duplicateCount > 0) {
        return {
          ok: true,
          mode: "real-cli-contract",
          written_event_ids: [],
          deduplicated_event_ids: allIds,
          sync_receipt: drain.receipt,
        };
      }

      // Sync reported 0 inserted and 0 duplicates (e.g. not_due, already-advanced
      // cursor, or capped multi-stream drain). Verify via scoped read-back rather
      // than assuming persisted feed lines were ingested.
      const primaryId = events[events.length - 1]?.event_id;
      if (primaryId) {
        const probe = executeScopedCliQuery(
          runGbrain,
          protocol,
          { view: "event", source_id: sourceId, project, event: primaryId, limit: 1 },
          { timeoutMs: Math.min(timeoutMs, 1_500), cwd: opts.cwd, baseEnv: opts.baseEnv },
        );
        if (
          probe.ok &&
          probe.response.items.some(
            (it) => it.event_id === primaryId && it.source_id === sourceId && it.project === project,
          )
        ) {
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
