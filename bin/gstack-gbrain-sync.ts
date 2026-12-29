#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * gstack-gbrain-sync — V1 unified sync verb.
 *
 * Orchestrates three storage tiers per plan §"Storage tiering":
 *
 *   1. Code (current repo)         → `gbrain sources add` (idempotent via
 *                                    lib/gbrain-sources.ts) + `gbrain sync
 *                                    --strategy code` (incremental) or
 *                                    `gbrain reindex-code --yes` (--full).
 *                                    NEVER `gbrain import` (markdown only).
 *   2. Transcripts + curated memory → gstack-memory-ingest (typed put_page)
 *   3. Curated artifacts to git    → gstack-brain-sync (existing pipeline)
 *
 * Modes:
 *   --incremental (default) — mtime fast-path; runs all 3 stages with cache hits
 *   --full                  — first-run; full walk + reindex; honest budget per ED2
 *   --dry-run               — preview what would sync; no writes anywhere (incl. state file)
 *
 * Concurrency safety per /plan-eng-review D1:
 *   - Lock file at ~/.gstack/.sync-gbrain.lock (PID + start ts).
 *   - Stale-lock takeover after 5 min (process death).
 *   - State file written via tmp+rename for atomicity.
 *   - Lock released in finally; SIGINT/SIGTERM trapped for cleanup.
 *
 * --watch (V1.5 P0 TODO): file-watcher daemon. NOTE: gbrain v0.25.1 already
 * ships `gbrain sync --watch [--interval N]` and `gbrain sync --install-cron`;
 * when revisited, /sync-gbrain --watch wires through to the gbrain CLI rather
 * than building a gstack-side daemon.
 */

import { existsSync, statSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, unlinkSync, renameSync, realpathSync, readdirSync, appendFileSync } from "fs";
import { join, dirname, basename, isAbsolute, resolve } from "path";
import { execSync, spawnSync } from "child_process";
import { homedir, hostname, tmpdir } from "os";
import { createHash } from "crypto";

import "../lib/conductor-env-shim";
import { detectEngineTier, withErrorContext, canonicalizeRemote } from "../lib/gstack-memory-helpers";
import {
  constrainSourceId,
  ensureCodeSourceStrategy,
  ensureSourceRegistered,
  findCoveringSource,
  isArchivedSource,
  listSources,
  samePath,
  sourcePageCount,
  parseSourcesList,
  readCycleStatus,
  decidePrune,
  trackUnavailableSources,
  type CodeSourceRecord,
  type CycleStatus,
  type UnavailableSource,
} from "../lib/gbrain-sources";
import { detectAutopilot, decideSourceRemove, decideCodeSync } from "../lib/gbrain-guards";
import { writeReceipt } from "../lib/egress-receipt";
import { redactFindingSpans } from "../lib/redact-engine";
import { bunIsolationArgs } from "../lib/bun-isolation";
import { dbUnreachableReason, localEngineStatus, localEngineStatusDetail, type LocalEngineStatus } from "../lib/gbrain-local-status";
import { buildGbrainEnv, spawnGbrain, spawnGbrainAsync, execGbrainJson, NEEDS_SHELL_ON_WINDOWS, bashScriptInvocation } from "../lib/gbrain-exec";
import { repoPolicyTierBatch } from "../lib/gbrain-repo-policy-client";
import { checkOwnedStagingDir } from "../lib/staging-guard";
import { describeNotes, findNotesInProjects, noteLevel, noteSummary, type NoteCheck } from "../lib/note-leaks";
import { loadStateFile } from "../lib/memory-ingest-landing";
import { CHECK_NOTES, isCodeProject } from "../lib/note-source";
import { resolveStateRoot } from "../lib/state-root";
import { isKeptOut, originLimit } from "../lib/code-intelligence/selection";
import type { TranscriptConsent } from "./gstack-memory-ingest";
import {
  describeTranscriptPolicy,
  isScoped,
  readTranscriptConsent,
  reposHash,
  type TranscriptPolicy,
} from "../lib/transcript-consent";

// ── Types ──────────────────────────────────────────────────────────────────

type Mode = "incremental" | "full" | "dry-run";

export interface CliArgs {
  mode: Mode;
  quiet: boolean;
  noCode: boolean;
  noMemory: boolean;
  noBrainSync: boolean;
  codeOnly: boolean;
  /** Force the source-scoped dream cycle (builds this source's call graph). Always runs. */
  dream: boolean;
  /** Opt out of the dream cycle that `--full` would otherwise auto-run. */
  noDream: boolean;
  /** Opt in to incremental `gbrain embed --stale --yes` after sync when >0 pages changed. */
  embed?: boolean;
  /** #1734: opt-in to sync a URL-managed source whose code walk may auto-reclone. */
  allowReclone: boolean;
  /** #2922: `--sources <list|all>` for the memory stage; wins over GSTACK_MEMORY_INGEST_SOURCES. */
  memorySources?: string;
  /** A6: remove gstack code sources whose worktree is provably gone (with --dry-run: report only). */
  pruneGone?: boolean;
  /** Sync only the registered curated-artifacts source (used by gstack-brain-sync / wireup after worktree advance). */
  artifactsSyncOnly?: boolean;
  /** Only look for the person's notes in code projects and list every one. Changes nothing. */
  checkNotes?: boolean;
}

interface CodeStageDetail {
  source_id?: string;
  source_path?: string;
  covering_source_id?: string;
  covering_source_path?: string;
  page_count?: number | null;
  last_imported?: string;
  status?:
    | "ok"
    | "skipped"
    | "failed"
    | "refused-autopilot"
    | "refused-archived-pin"
    | "refused-reclone"
    | "refused-egress-receipt"
    | "skipped-policy-read-only"
    | "skipped-kept-out"
    | "refused-kept-out-unreadable"
    | "refused-policy-deny"
    | "refused-policy-unreadable";
}

export interface EmbedStageDetail {
  status:
    | "ok"
    | "dry-run"
    | "skipped-disabled"
    | "skipped-no-changes"
    | "skipped-unavailable"
    | "skipped-locked"
    | "warn"
    | "failed";
  /** Scope of `gbrain embed --stale --yes`: embeds all stale pages across the active gbrain DB. */
  scope: "corpus-wide-stale";
  /** Synced pages written/updated in this run that gated the embed stage. */
  pages_written: number;
  embedded_pages?: number | null;
  exit_code?: number | null;
  reason?: string;
}

interface StageResult {
  name: string;
  ran: boolean;
  ok: boolean;
  duration_ms: number;
  summary: string;
  /**
   * Stage ran and did not error, but the outcome is a degraded no-op the user
   * should know about (e.g. dream completed but the schema pack can't extract
   * code symbols, so the call graph stays empty). Rendered as WARN, counts as
   * ok for the exit code — it's not a failure, just not the happy path.
   */
  warn?: boolean;
  /** Stage-specific structured detail. Code stage carries source_id + page_count. */
  detail?: CodeStageDetail;
  /** Embed stage structured outcome (present when --embed is enabled). */
  embed_detail?: EmbedStageDetail;
  /** Number of newly written or updated pages reported by this stage. */
  pages_written?: number;
  /** Memory stage: the type selection its ingest staged (resume must match it). */
  memory_sources?: string[];
  /** Memory stage: transcript consent read at sync start (resume must match it). */
  transcript_consent?: TranscriptConsentRecord;
}

interface TranscriptConsentRecord {
  /** Normalized transcript_ingest_mode: recent | all | new | off | not-set | legacy | unrecognized | repos-unreadable. */
  mode: string;
  window: "recent" | "all" | "new" | null;
  /** Why transcripts were not ingested; absent when they were. */
  skip_reason?: string;
  /** The new@ cutoff in force; a changed cutoff restages. */
  cutoff?: string;
  /** Hash of the transcript_repos allowlist in force; a scope change restages. */
  repos_hash?: string;
}

// ── Constants ──────────────────────────────────────────────────────────────

const HOME = homedir();
const GSTACK_HOME = resolveStateRoot();
const STATE_PATH = join(GSTACK_HOME, ".gbrain-sync-state.json");
const LOCK_PATH = join(GSTACK_HOME, ".sync-gbrain.lock");
const STALE_LOCK_MS = 5 * 60 * 1000;

// Dream (call-graph build) is brain-global and runs LOCK-FREE after the sync
// lock releases, so it can't use the sync lock to dedupe across worktrees. A
// dedicated short-TTL marker prevents two worktrees from launching duplicate
// ~35-min global jobs. TTL matches the dream timeout default so a crashed run
// can't wedge the marker longer than one cycle.
const DEFAULT_DREAM_TIMEOUT_MS = 45 * 60 * 1000; // 45min — dream is the slow stage
const DREAM_MARKER_STALE_MS = DEFAULT_DREAM_TIMEOUT_MS;
const DEFAULT_EMBED_TIMEOUT_MS = 10 * 60 * 1000; // 10min — incremental stale-page embed

/**
 * Marker path computed fresh per call (not a module const) so tests can mutate
 * GSTACK_HOME at runtime — same pattern as cacheFilePath() in
 * lib/gbrain-local-status.ts. Avoids the ESM static-import hoist trap where a
 * module-load-time const captures the real ~/.gstack before a test can redirect.
 */
export function dreamMarkerPath(): string {
  return join(resolveStateRoot(), ".dream-in-progress");
}

// Default 35-minute timeout for code-walk + memory-ingest stages. Override via
// GSTACK_SYNC_CODE_TIMEOUT_MS / GSTACK_SYNC_MEMORY_TIMEOUT_MS. Bounds-checked
// in resolveStageTimeoutMs below so wildly-low values don't make resume
// useless and wildly-high values don't mask config typos. See #1611.
const DEFAULT_STAGE_TIMEOUT_MS = 35 * 60 * 1000; // 2_100_000ms = 35min
const MIN_STAGE_TIMEOUT_MS = 60_000;             // 1 minute floor
const MAX_STAGE_TIMEOUT_MS = 86_400_000;         // 24 hour ceiling

/**
 * Memory types that bin/gstack-memory-ingest.ts accepts via --sources.
 * Keep in sync with ALL_TYPES there (#2922).
 */
export const MEMORY_INGEST_TYPES = [
  "transcript",
  "eureka",
  "learning",
  "decision",
  "checkpoint",
  "timeline",
  "ceo-plan",
  "design-doc",
  "retro",
  "builder-profile-entry",
] as const;

/**
 * Memory types whose files a registered federated gstack source already
 * imports: the markdown paths gstack-artifacts-init allowlists
 * (projects/*\/ceo-plans/*.md, projects/*\/*-design-*.md) under gbrain's
 * markdown strategy, which skips .jsonl. Ingesting them again duplicates
 * every curated page (#2922).
 */
export const FEDERATED_CURATED_TYPES = ["ceo-plan", "design-doc"] as const;

/**
 * Parse a --sources / GSTACK_MEMORY_INGEST_SOURCES value into a validated
 * type subset (#2922). Returns null when the value is unset or empty, or is
 * `all` (walk every type). Unknown tokens are dropped with a stderr warning;
 * when nothing valid remains, returns null with a warning rather than
 * failing the whole memory stage.
 */
export function resolveMemoryIngestSources(
  envValue: string | undefined,
  envName: string,
): string[] | null {
  if (envValue === undefined || envValue.trim() === "" || envValue.trim() === "all") return null;
  const valid: string[] = [];
  const dropped: string[] = [];
  for (const token of envValue.split(",")) {
    const t = token.trim();
    if (t === "") continue;
    if ((MEMORY_INGEST_TYPES as readonly string[]).includes(t)) {
      if (!valid.includes(t)) valid.push(t);
    } else {
      dropped.push(t);
    }
  }
  if (dropped.length > 0) {
    console.warn(
      `[sync] ${envName}: ignoring unknown memory type(s): ${dropped.join(", ")} (valid: ${MEMORY_INGEST_TYPES.join(", ")})`,
    );
  }
  if (valid.length === 0) {
    console.warn(
      `[sync] ${envName}="${envValue}" names no valid memory types; running a full memory walk`,
    );
    return null;
  }
  return valid;
}

/**
 * The federated source registered for the gstack artifacts worktree (or the
 * state root itself), if any. Its pages already cover FEDERATED_CURATED_TYPES.
 */
export function federatedCuratedSourceId(env?: NodeJS.ProcessEnv): string | null {
  const rows = parseSourcesList(execGbrainJson(["sources", "list", "--json"], { baseEnv: env, timeout: 10_000 }));
  const explicit = (env ?? process.env).GSTACK_BRAIN_SOURCE_ID;
  const row = rows.find(
    (r) => (r as { federated?: boolean }).federated === true && (explicit ? r.id === explicit : isArtifactsSourceRow(r, env)),
  );
  return row?.id ?? null;
}

/** A source this installation maintains for its curated artifacts (the worktree or the state root). */
function normalizeSourcePath(p: string): string {
  let resolved = p;
  try {
    resolved = realpathSync(p);
  } catch {
    resolved = p;
  }
  resolved = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  const m = resolved.match(/^([A-Za-z]):(\/.*)?$/);
  if (m) resolved = "/" + m[1].toLowerCase() + (m[2] ?? "");
  return resolved;
}

function isArtifactsSourceRow(r: { local_path?: string | null }, env?: NodeJS.ProcessEnv): boolean {
  const effectiveEnv = env ?? process.env;
  const home = effectiveEnv.HOME || effectiveEnv.USERPROFILE || HOME;
  const stateRoot = resolveStateRoot(effectiveEnv);
  const owned = new Set([
    normalizeSourcePath(effectiveEnv.GSTACK_BRAIN_WORKTREE || join(home, ".gstack-brain-worktree")),
    normalizeSourcePath(stateRoot),
    normalizeSourcePath(GSTACK_HOME),
  ]);
  return !!r.local_path && owned.has(normalizeSourcePath(r.local_path));
}

function gitHeadOf(dir: string): string | null {
  if (!existsSync(join(dir, ".git"))) return null;
  const r = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf-8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return r.status === 0 ? (r.stdout || "").trim() || null : null;
}

function readIndexedHeadMarker(markerPath: string): string | null {
  if (!existsSync(markerPath)) return null;
  try {
    return readFileSync(markerPath, "utf-8").trim() || null;
  } catch {
    return null;
  }
}

function writeIndexedHeadMarker(markerPath: string, value: string): void {
  try {
    writeFileSync(markerPath, value + "\n", "utf-8");
  } catch {
    // Non-fatal; indexing retry state stays best-effort if state root is read-only.
  }
}

function sanitizeSyncDetail(raw: string): string {
  const scrubbedDsn = raw.replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://***REDACTED***");
  return sanitizeEmbedReason(scrubbedDsn);
}

function syncArtifactsSourceIfNeeded(
  drain: { status?: unknown } | null,
  env: NodeJS.ProcessEnv = process.env,
  allowReclone = false,
): { ok: true } | { ok: false; summary: string } {
  if (env.GSTACK_BRAIN_NO_SYNC === "1") return { ok: true };
  const status = typeof drain?.status === "string" ? drain.status : null;
  if (status && ["error", "blocked", "push_failed", "unknown"].includes(status)) return { ok: true };
  const raw = execGbrainJson(["sources", "list", "--json"], { baseEnv: env, timeout: 10_000 });
  if (raw === null) return { ok: true };
  const rows = parseSourcesList(raw);
  const explicit = env.GSTACK_BRAIN_SOURCE_ID;
  const row = rows.find((r) => (explicit ? r.id === explicit : isArtifactsSourceRow(r, env)));
  if (!row?.id) return { ok: true };

  const stateRoot = resolveStateRoot(env);
  const markerPath = join(stateRoot, ".brain-sync-indexed-head");
  const artifactsHead = gitHeadOf(stateRoot);
  const syncedHead = (row.local_path ? gitHeadOf(row.local_path) : null) ?? artifactsHead;
  const lastIndexed = readIndexedHeadMarker(markerPath);
  const retryPending =
    lastIndexed !== null && (lastIndexed === "pending" || (syncedHead !== null && lastIndexed !== syncedHead));
  const drainPushed = status === "ok" || status === "held" || status === "collision";
  if (row.page_count !== 0 && !drainPushed && !retryPending) return { ok: true };

  const ap = detectAutopilot(env);
  if (ap.active) {
    writeIndexedHeadMarker(markerPath, "pending");
    return {
      ok: false,
      summary: `refused: gbrain autopilot is active (${sanitizeSyncDetail(ap.signal || "detected") || "detected"}); stop autopilot before syncing source ${row.id}`,
    };
  }
  const reclone = decideCodeSync(row.id, env, allowReclone, () => rows);
  if (!reclone.allow) {
    writeIndexedHeadMarker(markerPath, "pending");
    return { ok: false, summary: `refused: ${sanitizeSyncDetail(reclone.reason) || "reclone refused"}` };
  }
  try {
    writeReceipt({
      sink: "gbrain-sync",
      host: "gbrain-db (user-configured DATABASE_URL)",
      payloadClass: `curated-artifacts-sync source=${row.id} (sent by gbrain subprocess)`,
      bytes: 0,
      sha256: null,
      consent: "gbrain setup consent + curated artifacts sync",
      env,
    });
  } catch (err) {
    writeIndexedHeadMarker(markerPath, "pending");
    const msg = sanitizeSyncDetail(err instanceof Error ? err.message : String(err)) || "receipt write failed";
    return { ok: false, summary: `EGRESS_RECEIPT_FAILED: ${msg} — artifacts sync refused` };
  }

  const help = spawnGbrain(["sync", "--help"], { baseEnv: env, timeout: 10_000, announce: false });
  const lacksSourceFlag = help.status === 0 && !/--source/.test((help.stdout || "") + (help.stderr || ""));
  const syncArgs = lacksSourceFlag && row.local_path ? ["sync", "--repo", row.local_path] : ["sync", "--source", row.id];
  const r = spawnGbrain(syncArgs, { baseEnv: env, timeout: 120_000, announce: false });
  if (r.status === 0) {
    if (syncedHead) writeIndexedHeadMarker(markerPath, syncedHead);
    return { ok: true };
  }
  writeIndexedHeadMarker(markerPath, "pending");
  const rawDetail =
    r.error?.message ||
    (r.stderr || r.stdout || "").trim().split("\n").pop()?.trim() ||
    `exit ${r.status ?? "unknown"}`;
  const detail = sanitizeSyncDetail(rawDetail) || `exit ${r.status ?? "unknown"}`;
  return {
    ok: false,
    summary: `gbrain sync --source ${row.id} failed (${detail.slice(0, 200)}); will retry on next /sync-gbrain`,
  };
}

/**
 * A5 (#2670): after an artifacts drain, report what gbrain actually holds. A
 * git push is not indexing; a maintained artifacts source with zero pages is
 * the one provably broken state and fails the stage. `lead` says what the
 * drain did.
 */
export function brainSyncIndexVerdict(
  env: NodeJS.ProcessEnv = process.env,
  lead = "curated artifacts pushed to git",
): { ok: boolean; summary: string } {
  const raw = execGbrainJson(["sources", "list", "--json"], { baseEnv: env, timeout: 10_000 });
  if (raw === null) {
    return { ok: true, summary: `${lead}; gbrain page count unavailable (gbrain sources list failed)` };
  }
  const explicit = env.GSTACK_BRAIN_SOURCE_ID;
  const row = parseSourcesList(raw).find((r) => (explicit ? r.id === explicit : isArtifactsSourceRow(r, env)));
  if (!row?.id) {
    return { ok: true, summary: `${lead} (no gbrain artifacts source on this machine, so indexing is not checked here)` };
  }
  if (typeof row.page_count !== "number") {
    return { ok: true, summary: `${lead}; gbrain source ${row.id} did not report a page count` };
  }
  if (row.page_count === 0) {
    return {
      ok: false,
      summary: `${lead}, but gbrain source ${row.id} has 0 indexed pages. Fix: gbrain sync --source ${row.id}, then re-run /sync-gbrain`,
    };
  }
  return { ok: true, summary: `${lead}; gbrain source ${row.id} has ${row.page_count} pages` };
}

/**
 * The brain-sync row (#4418). `gstack-brain-sync --once` exits 0 when its push
 * fails (the commit is kept and retried), so the row comes from the status the
 * drain wrote, and only a drain whose status is ok says "pushed". `drain` is
 * null when this run wrote no status (sync off, or another drain held the lock).
 */
export function brainSyncStageVerdict(
  drain: { status?: unknown; message?: unknown } | null,
  env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; warn?: boolean; summary: string } {
  if (!drain) return brainSyncIndexVerdict(env, "no artifacts drain ran (artifacts sync is off, or another sync held the lock), so nothing was pushed");
  const status = typeof drain.status === "string" ? drain.status : "unknown";
  const message = (typeof drain.message === "string" ? drain.message : "").slice(0, 400);
  const detail = `${status}: ${message || "no message"}; details: gstack-brain-sync --status`;
  if (status === "ok") return brainSyncIndexVerdict(env);
  if (status === "idle") return brainSyncIndexVerdict(env, `nothing new to push (${message || "idle"})`);
  if (status === "held" || status === "collision") {
    const v = brainSyncIndexVerdict(env, `artifacts not all pushed (${detail})`);
    return { ...v, warn: v.ok };
  }
  return { ok: false, summary: `artifacts not pushed (${detail})` };
}

/**
 * The memory row (#4417). gstack-memory-ingest exits 0 when single pages fail
 * (they are retried next run), so the exit code alone printed OK with every
 * page refused. The counts decide: a failed page makes the row WARN, and a run
 * that imported nothing while pages failed is ERR. A source file that could not
 * be parsed is never retried as an import, so it is a note, not a failure.
 * Sessions left for the next run because Git did not answer make the row WARN
 * and name the folder, or a Git that hangs every time would go unseen.
 */
export function memoryStageVerdict(
  status: number | null,
  stderr: string,
  counts: { written?: unknown; failed?: unknown; parse_failed?: unknown } | null,
): { ok: boolean; warn?: boolean; summary: string } {
  const memLines = stderr.split("\n").filter((l) => l.includes("[memory-ingest]"));
  const errLine = memLines.find((l) => l.includes("[memory-ingest] ERR"));
  const summary = (errLine || memLines.slice(-1)[0] || "ingest pass complete")
    .replace(/^.*\[memory-ingest\]\s*/, "")
    .replace(/^ERR:\s*/, "");
  const leftOut = memLines.filter((l) => /password or key|passwords and keys/.test(l)).map((l) => l.replace(/^.*\[memory-ingest\]\s*/, "")).filter((l) => l !== summary);
  const held = leftOut.length > 0 ? `; ${leftOut.join("; ")}` : "";
  if (status !== 0) {
    return { ok: false, summary: `${summary}${status === null ? " (killed by signal / timeout)" : ` (exit ${status})`}${held}` };
  }
  const parseFailed = typeof counts?.parse_failed === "number" ? counts.parse_failed : 0;
  const failed = Math.max(0, (typeof counts?.failed === "number" ? counts.failed : 0) - parseFailed);
  const unparsed = parseFailed > 0 ? `; ${parseFailed} source file(s) could not be parsed and were skipped` : "";
  const waiting = memLines.find((l) => l.includes("transcript(s) for the next run: Git did not answer"))?.replace(/^.*\[memory-ingest\]\s*/, "");
  const waits = waiting ? `; ${waiting}` : "";
  const changeKeys = memLines.some((l) => l.includes("were in the brain before") || l.includes("is still in the brain"));
  if (failed === 0) return { ok: true, ...(waiting || changeKeys ? { warn: true } : {}), summary: summary + (waiting === summary ? "" : waits) + held + unparsed };
  const written = typeof counts?.written === "number" ? counts.written : 0;
  const first = memLines.find((l) => l.includes("[memory-ingest] FAILED "));
  const cause = first ? `; first: ${first.replace(/^.*\[memory-ingest\] FAILED\s*/, "").slice(0, 240)}` : "";
  const line = `${written} imported, ${failed} failed (retried next run; each failure: gstack-memory-ingest --incremental)${cause}${waits}${held}${unparsed}`;
  return written === 0 ? { ok: false, summary: line } : { ok: true, warn: true, summary: line };
}

export interface MemorySourceSelection {
  /** null = no --sources flag (walk every type). */
  sources: string[] | null;
  why: string;
}

/**
 * Explicit --sources wins, then GSTACK_MEMORY_INGEST_SOURCES. With neither,
 * skip the curated types a registered federated gstack source already owns,
 * so a default sync stops duplicating them. `probe` false (dry-run) never
 * spawns gbrain.
 */
export function selectMemorySources(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
  probe: boolean,
): MemorySourceSelection {
  if (flag !== undefined) return { sources: resolveMemoryIngestSources(flag, "--sources"), why: "--sources" };
  const fromEnv = env.GSTACK_MEMORY_INGEST_SOURCES;
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return { sources: resolveMemoryIngestSources(fromEnv, "GSTACK_MEMORY_INGEST_SOURCES"), why: "GSTACK_MEMORY_INGEST_SOURCES" };
  }
  if (!probe) {
    return { sources: null, why: "default: curated types are skipped at run time when a federated gstack source is registered" };
  }
  const federated = federatedCuratedSourceId(env);
  if (!federated) return { sources: null, why: "default: no federated gstack source registered" };
  return {
    sources: MEMORY_INGEST_TYPES.filter((t) => !(FEDERATED_CURATED_TYPES as readonly string[]).includes(t)),
    why: `default: ${FEDERATED_CURATED_TYPES.join(",")} already indexed by federated source ${federated}`,
  };
}

export interface ConsentedSelection {
  /** Value for the ingest's --sources flag; null = let the ingest walk its default. */
  sources: string[] | null;
  /** Types this run stages (recorded for resume). */
  selected: string[];
  /** Transcripts are ingested only because an explicit list names them. */
  override: boolean;
  why: string;
}

/**
 * Apply transcript consent to a memory source selection. Without consent
 * (anything but `recent` or `all`), transcript is removed and the remaining
 * types are passed as an explicit list, so a config change made while the
 * sync runs cannot add transcripts to this run. Only an explicit --sources or
 * GSTACK_MEMORY_INGEST_SOURCES list that names transcript overrides that;
 * `all`, empty and invalid-only values resolve to null and do not.
 */
export function applyTranscriptConsent(selection: MemorySourceSelection, consent: TranscriptConsent): ConsentedSelection {
  const explicit = selection.why === "--sources" || selection.why === "GSTACK_MEMORY_INGEST_SOURCES";
  const override = !consent.affirmative && explicit && !!selection.sources?.includes("transcript");
  if (consent.affirmative || override) {
    return { sources: selection.sources, selected: selection.sources ?? [...MEMORY_INGEST_TYPES], override, why: selection.why };
  }
  const selected = (selection.sources ?? [...MEMORY_INGEST_TYPES]).filter((t) => t !== "transcript");
  return { sources: selected, selected, override: false, why: `${selection.why}; no transcript consent (${consent.reason})` };
}

export const TRANSCRIPT_CHOICE_HINT =
  "To choose: run /sync-gbrain, or gstack-config set transcript_ingest_mode recent|all|off. Details: setup-gbrain/memory.md#transcripts";

/**
 * The stderr notice for a run that does not ingest transcripts by consent.
 * Returns null when nothing should print: consent given, or a stored `off`
 * under --quiet.
 */
export function transcriptConsentNotice(consent: TranscriptConsent, quiet: boolean, override: string | null = null): string | null {
  if (consent.affirmative) return null;
  const value = consent.value ?? "not set";
  if (override) {
    const scope = isScoped(consent) ? " The new@ cutoff and transcript_repos allowlist still apply." : "";
    return `gbrain-sync: transcripts ingested because ${override} names transcript (transcript_ingest_mode=${value}).${scope} ${TRANSCRIPT_CHOICE_HINT}`;
  }
  if (consent.reason === "off") return quiet ? null : "gbrain-sync: transcripts off (your choice)";
  if (consent.reason === "repos-unreadable") {
    return `gbrain-sync: transcripts skipped (transcript_ingest_mode=${value}): its +repos marker needs a transcript_repos allowlist, which is missing or empty. Other memory still syncs. ${TRANSCRIPT_CHOICE_HINT}`;
  }
  return `gbrain-sync: transcripts skipped (transcript_ingest_mode=${value}). Other memory still syncs. ${TRANSCRIPT_CHOICE_HINT}`;
}

/** The consent in words for a consenting run (window or cutoff, repos, config roots). */
export function transcriptConsentSummary(consent: TranscriptPolicy, quiet: boolean): string | null {
  if (!consent.affirmative || quiet) return null;
  return `gbrain-sync: transcripts: ${describeTranscriptPolicy(consent)}`;
}

/** The consent record a memory stage stores; resume requires every field to match. */
export function transcriptConsentRecord(consent: TranscriptConsent, override: boolean): TranscriptConsentRecord {
  const record: TranscriptConsentRecord = { mode: consent.reason, window: consent.window };
  if (!consent.affirmative && !override) record.skip_reason = consent.reason;
  if (consent.cutoff !== undefined) record.cutoff = consent.cutoff;
  if (consent.repos !== undefined) record.repos_hash = reposHash(consent.repos);
  return record;
}

/**
 * Parse a stage-timeout env value with bounds validation. Returns the bounded
 * value or the default with a stderr warning if the env was malformed or
 * out-of-range. Exported for the regression test.
 */
export function resolveStageTimeoutMs(
  envValue: string | undefined,
  envName: string,
  defaultMs: number = DEFAULT_STAGE_TIMEOUT_MS,
): number {
  if (envValue === undefined || envValue === "") return defaultMs;
  const n = Number.parseInt(envValue, 10);
  if (!Number.isFinite(n) || Number.isNaN(n) || n <= 0) {
    console.warn(
      `[sync] ${envName}="${envValue}" is not a positive integer; falling back to ${defaultMs}ms`,
    );
    return defaultMs;
  }
  if (n < MIN_STAGE_TIMEOUT_MS) {
    console.warn(
      `[sync] ${envName}=${n} is below the ${MIN_STAGE_TIMEOUT_MS}ms (1min) floor; falling back to ${defaultMs}ms`,
    );
    return defaultMs;
  }
  if (n > MAX_STAGE_TIMEOUT_MS) {
    console.warn(
      `[sync] ${envName}=${n} is above the ${MAX_STAGE_TIMEOUT_MS}ms (24h) ceiling; falling back to ${defaultMs}ms`,
    );
    return defaultMs;
  }
  return n;
}

/**
 * gbrain writes ~/.gbrain/import-checkpoint.json on every import run. If a
 * previous /sync-gbrain hit the timeout (SIGTERM = exit 143), the checkpoint
 * + its staging dir survive on disk. Detect both and let gbrain resume from
 * processedIndex+1 on the next run. If the staging dir is missing/empty/
 * unreadable, fall through to a fresh restage with a one-line warning so the
 * user sees we noticed. See #1611 + plan D1/C1.
 */
interface GbrainCheckpoint {
  dir?: string;
  totalFiles?: number;
  processedIndex?: number;
  completedFiles?: number;
  timestamp?: string;
}

export function readGbrainCheckpoint(): GbrainCheckpoint | null {
  // Read HOME from env so tests can redirect via process.env.HOME = ...
  // (Node/Bun's os.homedir() caches at process start and ignores later
  // mutations.)
  const home = process.env.HOME || homedir();
  const cpPath = join(home, ".gbrain", "import-checkpoint.json");
  if (!existsSync(cpPath)) return null;
  try {
    const raw = readFileSync(cpPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as GbrainCheckpoint;
  } catch {
    // Corrupt JSON — treat as no checkpoint and fall through to fresh restage.
    return null;
  }
}

export type ResumeVerdict =
  | { kind: "no-checkpoint" }
  | { kind: "resume"; stagingDir: string; processedIndex: number; totalFiles: number }
  | { kind: "stale-staging-missing"; stagingDir: string; reason?: string };

/**
 * Decide whether the next memory-ingest run should resume from gbrain's
 * checkpoint or restage from scratch.
 *   - no checkpoint              → run a fresh ingest pass
 *   - checkpoint + staging ok    → resume (gbrain picks up at processedIndex+1)
 *   - checkpoint + staging gone  → warn, fall through to fresh restage
 */
export function decideResume(gstackHome: string = GSTACK_HOME): ResumeVerdict {
  const cp = readGbrainCheckpoint();
  if (!cp || !cp.dir) return { kind: "no-checkpoint" };
  const stagingDir = cp.dir;
  // #1802: only resume into a path we can PROVE is a gstack-minted staging dir.
  // A poisoned checkpoint (dir = repo root, written when an autopilot import was
  // SIGTERM'd while CWD was the repo) would otherwise be adopted as the staging
  // dir and later recursively deleted by cleanupStagingDir(). Fail-closed: any
  // unprovable path restages from scratch (cost: one re-stage; never data loss).
  // Pure decision: return the verdict (with reason) and let the caller log,
  // so we don't double-log the same event from here and the call site.
  const verdict = checkOwnedStagingDir(stagingDir, gstackHome);
  if (!verdict.ok) {
    return { kind: "stale-staging-missing", stagingDir, reason: verdict.reason };
  }
  return {
    kind: "resume",
    stagingDir,
    processedIndex: cp.processedIndex ?? 0,
    totalFiles: cp.totalFiles ?? 0,
  };
}

// ── CLI ────────────────────────────────────────────────────────────────────

function printUsage(): void {
  console.error(`Usage: gstack-gbrain-sync [--incremental|--full|--dry-run] [options]

Modes:
  --incremental        Default. mtime fast-path; ~50ms steady-state.
  --full               First-run; full walk + reindex. Honest ~25-35 min for big Macs (ED2).
  --dry-run            Preview what would sync; no writes anywhere.

Options:
  --quiet              Suppress per-stage output.
  --no-code            Skip the cwd code-import stage.
  --no-memory          Skip the gstack-memory-ingest stage (transcripts + artifacts).
  --no-brain-sync      Skip the gstack-brain-sync git pipeline stage.
  --code-only          Only run the code-import stage (alias for --no-memory --no-brain-sync).
  --embed              Run gbrain embed --stale --yes after sync when >0 pages
                       were written or updated in this run so imported pages are
                       immediately vector-searchable. Scope is corpus-wide:
                       gbrain embed --stale --yes embeds all stale pages in the
                       active brain database, even when --sources narrows sync.
                       Skips on 0 changes and under --dry-run; fail-soft if
                       gbrain or embedding API keys are unavailable. Default
                       timeout 10min, override GSTACK_SYNC_EMBED_TIMEOUT_MS.
  --no-embed           Disable incremental embedding (default; overrides an
                       earlier --embed flag).
  --dream              Force the source-scoped dream cycle that builds this
                       source's call graph (gbrain code-callers/code-callees).
                       Runs lock-free AFTER the sync stages. ~minutes. Default
                       timeout 45min, override GSTACK_SYNC_DREAM_TIMEOUT_MS.
  --no-dream           Opt out of the dream cycle that --full would auto-run.
  --prune-gone-worktrees  Remove gstack code sources whose worktree is provably
                       gone: missing on 2 consecutive syncs, created on this
                       host (its id recomputes from host + path), and no
                       longer listed by its repository. Prints the plan first;
                       add --dry-run to only print it. Never automatic.
  --allow-reclone      Permit the code walk for URL-managed sources (remote_url set)
                       even though gbrain may auto-reclone the working tree (#1734).
  --sources <list>     Memory types to ingest (comma-separated, or \`all\`):
                       ${MEMORY_INGEST_TYPES.join(",")}.
                       Env: GSTACK_MEMORY_INGEST_SOURCES. Default: every type
                       except ${FEDERATED_CURATED_TYPES.join(",")} when a federated
                       gstack source already indexes them, and except
                       transcript unless transcript_ingest_mode is recent
                       (last 90 days), all (all history; --full passes
                       --all-history) or new@<UTC> (sessions started after
                       it). Without that consent each run prints a notice,
                       even with --quiet. A list naming transcript overrides
                       the mode for that run, but a new@ cutoff and the
                       transcript_repos allowlist still apply. See
                       setup-gbrain/memory.md#transcripts.
  --check-notes        List private notes that ended up in a code project, with
                       how to remove each. Changes nothing. Exits 1 when it
                       finds any. Every sync also looks for them.
  --help               This text.

Stages run in order: code → memory ingest → curated git push, then (lock-free)
optional incremental embed (--embed, only when >0 pages changed) and the
optional dream call-graph build. --full auto-runs dream ONLY when the call
graph was never built; --dream always forces it. Each stage failure is
non-fatal; subsequent stages still run.
`);
}

function parseArgs(): CliArgs {
  const args = process.argv.slice(2);
  let mode: Mode = "incremental";
  let quiet = false;
  let noCode = false;
  let noMemory = false;
  let noBrainSync = false;
  let codeOnly = false;
  let dream = false;
  let noDream = false;
  let embed = false;
  let allowReclone = false;
  let memorySources: string | undefined;
  let pruneGone = false;
  let artifactsSyncOnly = false;
  let checkNotes = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    switch (a) {
      case "--incremental": mode = "incremental"; break;
      case "--full": mode = "full"; break;
      case "--dry-run": mode = "dry-run"; break;
      case "--quiet": quiet = true; break;
      case "--no-code": noCode = true; break;
      case "--no-memory": noMemory = true; break;
      case "--no-brain-sync": noBrainSync = true; break;
      case "--allow-reclone": allowReclone = true; break;
      case "--sources":
        memorySources = args[++i];
        if (memorySources === undefined || memorySources.trim() === "") {
          console.error("--sources requires a comma-separated list of memory types, or `all`");
          process.exit(1);
        }
        break;
      case "--code-only":
        codeOnly = true;
        noMemory = true;
        noBrainSync = true;
        break;
      case "--embed": embed = true; break;
      case "--no-embed": embed = false; break;
      // --dream forces the cycle; --full only chains it at the call site (so
      // --no-dream can override) — do NOT set dream from --full here.
      case "--dream": dream = true; break;
      case "--no-dream": noDream = true; break;
      case "--prune-gone-worktrees": pruneGone = true; break;
      case "--artifacts-sync-only": artifactsSyncOnly = true; break;
      case "--check-notes": checkNotes = true; break;
      case "--help":
      case "-h":
        printUsage();
        process.exit(0);
      default:
        console.error(`Unknown argument: ${a}`);
        printUsage();
        process.exit(1);
    }
  }

  return { mode, quiet, noCode, noMemory, noBrainSync, codeOnly, dream, noDream, embed, allowReclone, memorySources, pruneGone, artifactsSyncOnly, checkNotes };
}

// ── Helpers ────────────────────────────────────────────────────────────────

function repoRoot(): string | null {
  try {
    const out = execSync("git rev-parse --show-toplevel", { encoding: "utf-8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    return out.trim();
  } catch {
    return null;
  }
}

function originUrl(): string | null {
  try {
    const out = execSync("git config --get remote.origin.url", { encoding: "utf-8", timeout: 2000 });
    return out.trim();
  } catch {
    return null;
  }
}

/**
 * Derive a host- and worktree-aware source id for the cwd code corpus.
 *
 * Pattern: `gstack-code-<slug>-<hostpathhash8>` where slug comes from origin
 * (org/repo) and hostpathhash8 is the first 8 hex chars of
 * sha1(`${hostname}::${absolute repo path}`). Folding hostname into the hash
 * keeps Conductor worktrees of the same repo as distinct sources on one host
 * AND keeps two machines that share an absolute layout (e.g. chezmoi-managed
 * home dirs against a federated brain) from colliding on each other.
 *
 * Falls back to the repo basename when there is no origin (local repo).
 *
 * `GSTACK_HOSTNAME` env override is honored for deterministic tests; in
 * production paths it is unset and `os.hostname()` is used.
 *
 * gbrain enforces source ids to be 1-32 lowercase alnum chars with
 * optional interior hyphens. `constrainSourceId` handles the 32-char cap
 * with a hashed-tail fallback when the combined slug exceeds budget.
 */
export function deriveCodeSourceId(repoPath: string, remote: string = canonicalizeRemote(originUrl())): string {
  const host = process.env.GSTACK_HOSTNAME || hostname();
  const hostPathHash = createHash("sha1").update(`${host}::${repoPath}`).digest("hex").slice(0, 8);
  if (remote) {
    const segs = remote.split("/").filter(Boolean);
    const slugSource = segs.slice(-2).join("-");
    const fullId = constrainSourceId("gstack-code", `${slugSource}-${hostPathHash}`);
    // If the org+repo+hostpathhash fits cleanly (suffix preserved), use it.
    if (fullId.endsWith(`-${hostPathHash}`)) return fullId;
    // Otherwise drop the org prefix and retry with just repo+hostpathhash so
    // the repo name stays readable. If that still doesn't fit,
    // constrainSourceId falls back to a deterministic hash-only form.
    const repoOnly = segs[segs.length - 1] || "repo";
    return constrainSourceId("gstack-code", `${repoOnly}-${hostPathHash}`);
  }
  const base = repoPath.split("/").pop() || "repo";
  return constrainSourceId("gstack-code", `${base}-${hostPathHash}`);
}

/**
 * Reuse an explicit repo pin when it names a registered source for this exact
 * checkout. The path check prevents a stale or copied dotfile from redirecting
 * a code sync into another repo's source.
 */
function readPinnedSourceId(repoPath: string): string | null {
  const pinPath = join(repoPath, ".gbrain-source");
  if (!existsSync(pinPath)) return null;

  try {
    const sourceId = readFileSync(pinPath, "utf-8").trim();
    return /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(sourceId) ? sourceId : null;
  } catch {
    // A pin is advisory. A permission race or a directory at this path must
    // not turn a sync preview into an unexpected crash.
    return null;
  }
}

export function existingPinnedSourceId(repoPath: string, env?: NodeJS.ProcessEnv): string | null {
  const sourceId = readPinnedSourceId(repoPath);
  if (!sourceId) return null;

  const registeredPath = sourceLocalPath(sourceId, env);
  if (!registeredPath) return null;
  try {
    return realpathSync(registeredPath) === realpathSync(repoPath) ? sourceId : null;
  } catch {
    return null;
  }
}

/**
 * Return the pinned source ID when `.gbrain-source` points to an archived row
 * registered at `repoPath`. Kept distinct from an absent pin so an archived
 * legacy pin is never routed to `safeSourcesRemove --confirm-destructive`.
 */
function archivedPinnedSourceId(repoPath: string, env?: NodeJS.ProcessEnv): string | null {
  const sourceId = readPinnedSourceId(repoPath);
  if (!sourceId) return null;
  const raw = execGbrainJson<unknown>(["sources", "list", "--json"], { baseEnv: env });
  if (!raw) return null;
  const archived = parseSourcesList(raw).find((s) => s.id === sourceId && isArchivedSource(s));
  if (!archived?.local_path) return null;
  return samePath(archived.local_path, repoPath) ? sourceId : null;
}

function resolveCodeSourceId(repoPath: string, env?: NodeJS.ProcessEnv): string {
  return existingPinnedSourceId(repoPath, env) ?? deriveCodeSourceId(repoPath);
}

/**
 * Find an already-registered source that strictly covers `repoPath` as a wider
 * ancestor directory (never an exact match). Checked before destructive legacy
 * cleanup or code/dream sync so a nested repo/worktree never deletes or walks
 * a wider parent source outside this repo's checked policy.
 */
function findCoveringAncestorSource(
  repoPath: string,
  env?: NodeJS.ProcessEnv,
): { id: string; local_path: string } | null {
  try {
    const covering = findCoveringSource(listSources(env), repoPath);
    if (covering?.id && covering.local_path && !samePath(covering.local_path, repoPath)) {
      return { id: covering.id, local_path: covering.local_path };
    }
  } catch {
    // Non-fatal: fall through to normal registration which handles CLI failures.
  }
  return null;
}

/**
 * Pre-pathhash source id, kept for orphan detection only.
 *
 * Earlier /sync-gbrain versions registered `gstack-code-<slug>` (no pathhash
 * suffix). On a multi-worktree repo, those collapsed onto a single source id
 * with last-sync-wins semantics. The new path-keyed id leaves the legacy
 * source orphaned in the brain — federated cross-source search would return
 * stale duplicate hits. We remove the legacy id once, on the first new-format
 * sync from any worktree of this repo, so users don't accumulate orphans.
 */
function deriveLegacyCodeSourceId(repoPath: string): string {
  const remote = canonicalizeRemote(originUrl());
  if (remote) {
    const segs = remote.split("/").filter(Boolean);
    const slugSource = segs.slice(-2).join("-");
    return constrainSourceId("gstack-code", slugSource);
  }
  const base = repoPath.split("/").pop() || "repo";
  return constrainSourceId("gstack-code", base);
}

/**
 * Pre-#1468 path-only-hash source id, kept for hostname-fold migration only.
 *
 * Before the hostname fold, `deriveCodeSourceId` hashed only the absolute
 * repo path: `gstack-code-<slug>-<sha1(path).slice(0,8)>`. After #1468 the
 * hash key is `${hostname}::${path}`, so every existing user's brain has a
 * legacy id that no longer matches what `deriveCodeSourceId` produces. We
 * detect this form once, attempt rename-in-place if the gbrain CLI supports
 * `sources rename`, and otherwise clean up after the new source successfully
 * syncs. Distinct from `deriveLegacyCodeSourceId` (pre-pathhash v1.x form);
 * both probes run.
 */
export function derivePathOnlyHashLegacyId(repoPath: string): string {
  const pathHash = createHash("sha1").update(repoPath).digest("hex").slice(0, 8);
  const remote = canonicalizeRemote(originUrl());
  if (remote) {
    const segs = remote.split("/").filter(Boolean);
    const slugSource = segs.slice(-2).join("-");
    return constrainSourceId("gstack-code", `${slugSource}-${pathHash}`);
  }
  const base = repoPath.split("/").pop() || "repo";
  return constrainSourceId("gstack-code", `${base}-${pathHash}`);
}

/**
 * Feature-check whether the installed gbrain CLI ships `sources rename <old> <new>`.
 *
 * Per the v1.40.0.0 design review: probing `gbrain sources rename --help` and
 * matching for the exact argument shape catches the case where gbrain's
 * `sources` parent help mentions a `rename` subcommand but the CLI doesn't
 * accept the `<old> <new>` form (or vice versa). Cached for the lifetime
 * of the process. As of gbrain 0.35.0.0 this command does not exist, so the
 * function returns false and the migration path falls back to register-new
 * + sync-OK + remove-old.
 */
let _gbrainSupportsRenameCache: boolean | null = null;
export function _resetGbrainSupportsRenameCache(): void {
  _gbrainSupportsRenameCache = null;
}
function gbrainSupportsSourcesRename(env?: NodeJS.ProcessEnv): boolean {
  if (_gbrainSupportsRenameCache !== null) return _gbrainSupportsRenameCache;
  try {
    const r = spawnGbrain(["sources", "rename", "--help"], {
      timeout: 5_000,
      baseEnv: env,
    });
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    // Match the exact argument shape: `rename <old> <new>` (with literal
    // angle brackets in usage strings) or `rename OLD NEW`.
    const exact = /sources\s+rename\s+<old>\s+<new>/i.test(out)
      || /sources\s+rename\s+OLD\s+NEW/.test(out)
      || /sources\s+rename\s+<oldId>\s+<newId>/i.test(out);
    _gbrainSupportsRenameCache = exact && r.status === 0;
  } catch {
    _gbrainSupportsRenameCache = false;
  }
  return _gbrainSupportsRenameCache;
}

/**
 * Look up a source's `local_path` from `gbrain sources list --json`.
 * Returns null when the source is absent or the listing fails.
 *
 * `env` is the environment passed to the spawned `gbrain` process; defaults
 * to `process.env`. Tests inject a PATH that points at a gbrain shim so the
 * helper can be exercised without a real gbrain CLI.
 *
 * Shape note: `gbrain sources list --json` returns `{sources: [...]}` (v0.20+);
 * older versions returned a flat array. Accept both for forward/backward compat
 * (mirrors `probeSource`/`sourcePageCount` in lib/gbrain-sources.ts).
 */
export function sourceLocalPath(sourceId: string, env?: NodeJS.ProcessEnv): string | null {
  const raw = execGbrainJson<unknown>(
    ["sources", "list", "--json"],
    { baseEnv: env },
  );
  if (!raw) return null;
  const found = parseSourcesList(raw).find((s) => s.id === sourceId && !isArchivedSource(s));
  return found?.local_path ?? null;
}

/** Result of `planHostnameFoldMigration` — informs `runCodeImport` of next steps. */
export type HostnameFoldMigration =
  | { kind: "none"; reason: "ids-match" | "no-legacy-source" }
  | { kind: "skipped-path-drift"; oldId: string; oldPath: string; currentPath: string }
  | { kind: "renamed"; oldId: string; newId: string }
  | { kind: "pending-cleanup"; oldId: string };

/**
 * Decide how to migrate from the pre-#1468 path-only-hash source id to the
 * new hostname-fold id.
 *
 * Order:
 *   1. If old == new → no-op.
 *   2. Look up old source's local_path. Absent → no legacy source to migrate.
 *   3. local_path != currentRoot → user moved the repo or two machines share a
 *      hash slot. Skip migration; let the user clean up manually. We will NOT
 *      rename or remove anything; the new source is registered alongside.
 *   4. Otherwise: feature-check `gbrain sources rename`. If supported and the
 *      rename call exits 0 → renamed, pages preserved.
 *   5. Else: pending-cleanup. Caller registers + syncs new source first; only
 *      after sync succeeds with a non-zero page count does it remove the old.
 *      This avoids a data-loss window where the old source is gone before the
 *      new one is verifiably populated.
 */
export function planHostnameFoldMigration(
  currentRoot: string,
  newSourceId: string,
  legacyPathHashId: string,
  env?: NodeJS.ProcessEnv,
): HostnameFoldMigration {
  if (legacyPathHashId === newSourceId) {
    return { kind: "none", reason: "ids-match" };
  }
  const oldPath = sourceLocalPath(legacyPathHashId, env);
  if (oldPath === null) {
    return { kind: "none", reason: "no-legacy-source" };
  }
  if (oldPath !== currentRoot) {
    return {
      kind: "skipped-path-drift",
      oldId: legacyPathHashId,
      oldPath,
      currentPath: currentRoot,
    };
  }
  if (gbrainSupportsSourcesRename(env)) {
    const r = spawnGbrain(["sources", "rename", legacyPathHashId, newSourceId], { baseEnv: env });
    if (r.status === 0) {
      return { kind: "renamed", oldId: legacyPathHashId, newId: newSourceId };
    }
    // Rename failed at runtime — fall through to cleanup path.
  }
  return { kind: "pending-cleanup", oldId: legacyPathHashId };
}

export interface GuardedRemoveResult {
  removed: boolean;
  /** True when a guard refused the remove (autopilot active or unsafe source). */
  skipped: boolean;
  reason: string;
}

/**
 * #1734: run `gbrain sources remove <id> --confirm-destructive` only behind the
 * data-loss guards. Checked immediately before the destructive op (E8: as late
 * as possible) so the autopilot window is as small as we can make it without a
 * gbrain-side lease. Refuses when autopilot is active or when the source is
 * user-managed and gbrain can't keep its storage. Pure side-effect helper; the
 * caller decides whether a skip is fatal (it never is today — removes are
 * best-effort cleanup).
 */
export function safeSourcesRemove(sourceId: string, env?: NodeJS.ProcessEnv): GuardedRemoveResult {
  const ap = detectAutopilot(env);
  if (ap.active) {
    return {
      removed: false,
      skipped: true,
      reason: `autopilot active (${ap.signal}); refusing destructive remove of ${sourceId}. ` +
        `Stop autopilot, then re-run /sync-gbrain.`,
    };
  }
  const raw = execGbrainJson<unknown>(["sources", "list", "--json"], { baseEnv: env });
  if (raw !== null) {
    const rows = parseSourcesList(raw);
    const existingRow = rows.find((r) => r.id === sourceId);
    if (existingRow && isArchivedSource(existingRow)) {
      return {
        removed: false,
        skipped: true,
        reason: `source "${sourceId}" is archived (72h soft-delete TTL); refusing destructive remove`,
      };
    }
    const decision = decideSourceRemove(sourceId, env, { fetchRows: () => rows });
    if (!decision.allow) {
      return { removed: false, skipped: true, reason: decision.reason };
    }
    const r = spawnGbrain(
      ["sources", "remove", sourceId, "--confirm-destructive", ...decision.extraArgs],
      { baseEnv: env },
    );
    return { removed: r.status === 0, skipped: false, reason: decision.reason };
  }
  const decision = decideSourceRemove(sourceId, env);
  if (!decision.allow) {
    return { removed: false, skipped: true, reason: decision.reason };
  }
  const r = spawnGbrain(
    ["sources", "remove", sourceId, "--confirm-destructive", ...decision.extraArgs],
    { baseEnv: env },
  );
  return { removed: r.status === 0, skipped: false, reason: decision.reason };
}

/**
 * Remove an orphaned source. Called only after new-source sync verifies pages
 * exist, so the old source is provably redundant before deletion. Routed through
 * safeSourcesRemove for the #1734 guards.
 */
export function removeOrphanedSource(oldId: string, env?: NodeJS.ProcessEnv): boolean {
  return safeSourcesRemove(oldId, env).removed;
}

// ── Lock file (D1) ─────────────────────────────────────────────────────────

interface LockInfo {
  pid: number;
  started_at: string;
}

function acquireLock(): boolean {
  mkdirSync(GSTACK_HOME, { recursive: true });
  if (existsSync(LOCK_PATH)) {
    // Check if stale.
    try {
      const stat = statSync(LOCK_PATH);
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs > STALE_LOCK_MS) {
        // Stale; take over.
        unlinkSync(LOCK_PATH);
      } else {
        return false;
      }
    } catch {
      // Cannot stat; bail conservatively.
      return false;
    }
  }
  const info: LockInfo = { pid: process.pid, started_at: new Date().toISOString() };
  try {
    writeFileSync(LOCK_PATH, JSON.stringify(info), { encoding: "utf-8", flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

function releaseLock(): void {
  try {
    if (!existsSync(LOCK_PATH)) return;
    const raw = readFileSync(LOCK_PATH, "utf-8");
    const info = JSON.parse(raw) as LockInfo;
    if (info.pid === process.pid) {
      unlinkSync(LOCK_PATH);
    }
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Acquire the dream marker (`~/.gstack/.dream-in-progress`). Returns false when
 * a FRESH marker already exists (another worktree is mid-dream) — the caller
 * then SKIPs rather than launching a duplicate ~35-min global job. A stale
 * marker (older than DREAM_MARKER_STALE_MS, i.e. a crashed run) is taken over.
 * Mirrors acquireLock but with the dream TTL and its own path.
 */
export function acquireDreamMarker(): boolean {
  const path = dreamMarkerPath();
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    try {
      const stat = statSync(path);
      if (Date.now() - stat.mtimeMs > DREAM_MARKER_STALE_MS) {
        unlinkSync(path);
      } else {
        return false;
      }
    } catch {
      return false;
    }
  }
  const info: LockInfo = { pid: process.pid, started_at: new Date().toISOString() };
  try {
    writeFileSync(path, JSON.stringify(info), { encoding: "utf-8", flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

export function releaseDreamMarker(): void {
  try {
    const path = dreamMarkerPath();
    if (!existsSync(path)) return;
    const info = JSON.parse(readFileSync(path, "utf-8")) as LockInfo;
    if (info.pid === process.pid) unlinkSync(path);
  } catch {
    // Best-effort cleanup.
  }
}

/** Read the pid recorded in a fresh dream marker, for the "already running" message. */
function dreamMarkerPid(): number | null {
  try {
    const info = JSON.parse(readFileSync(dreamMarkerPath(), "utf-8")) as LockInfo;
    return typeof info.pid === "number" ? info.pid : null;
  } catch {
    return null;
  }
}

// ── Stage runners ──────────────────────────────────────────────────────────

/**
 * Build a SKIP result for the code/memory stage when the local engine is
 * not in 'ok' state (per plan D12). Surface the status verbatim so the
 * verdict block tells the user exactly what's wrong without re-probing.
 *
 * Reasons mapped to user-actionable summaries:
 *   no-cli         → "gbrain CLI not on PATH; install via /setup-gbrain"
 *   missing-config → "no local engine; run /setup-gbrain to add local PGLite"
 *   broken-config  → "config file at ~/.gbrain/config.json is malformed; see /setup-gbrain Step 1.5"
 *   broken-db      → "config points at unreachable DB; see /setup-gbrain Step 1.5"
 *   engine-locked  → PGLite is busy; stop its holder or sync outside the live session
 *   timeout        → kept for Record totality; stages PROCEED on timeout (#1964)
 *                    via the gate's warnProbeTimeout path, never this skip.
 *   thin-client    → remote-HTTP MCP brain, no local engine by design (#2051);
 *                    local sync stages skip (gbrain refuses sources/sync there),
 *                    but suppression gates treat the brain as USABLE.
 */
function skipStageForLocalStatus(
  stage: "code" | "memory" | "embed" | "dream",
  status: LocalEngineStatus,
  t0: number,
): StageResult {
  const reasons: Record<Exclude<LocalEngineStatus, "ok">, string> = {
    "no-cli": "gbrain CLI not on PATH; install via /setup-gbrain",
    "missing-config":
      "no local engine; run /setup-gbrain to add local PGLite for code search",
    "broken-config":
      "config at ~/.gbrain/config.json is malformed; see /setup-gbrain Step 1.5",
    "broken-db":
      "config points at unreachable DB; see /setup-gbrain Step 1.5",
    "engine-locked":
      "PGLite is busy (often held by gbrain serve); stop the holding process or run /sync-gbrain outside the live Claude session, then retry",
    "timeout":
      "engine probe timed out; raise GSTACK_GBRAIN_PROBE_TIMEOUT_MS if your pooler is slow",
    "db-unreachable": localEngineStatusDetail() ?? dbUnreachableReason("network error", ""),
    "thin-client":
      "thin client (remote-HTTP MCP brain, no local engine by design, #2051); " +
      "code indexing runs on the brain server, memory syncs via the remote " +
      "brain's artifacts pull — nothing to do locally",
  };
  const reason = reasons[status as Exclude<LocalEngineStatus, "ok">];
  return {
    name: stage,
    ran: false,
    ok: true, // SKIP (per D12) — not a stage failure, just an unsatisfied prerequisite
    duration_ms: Date.now() - t0,
    summary: `skipped — local engine ${status} — ${reason}`,
  };
}

/**
 * "timeout" means the probe hit its deadline with no recognized error — the
 * engine is most likely healthy but slow (#1964: cold pooler connections
 * measured at 6.9-10.7s). Stages proceed; a genuinely-dead engine surfaces
 * its REAL error at the first actual operation instead of a false
 * "config malformed" skip.
 */
function warnProbeTimeout(stage: "code" | "memory" | "embed" | "dream"): void {
  process.stderr.write(
    `[gstack-gbrain-sync] ${stage}: engine probe timed out — proceeding anyway; ` +
      `raise GSTACK_GBRAIN_PROBE_TIMEOUT_MS if your pooler is slow\n`,
  );
}


/**
 * Per-repo trust tier from ~/.gstack/gbrain-repo-policy.json, read through
 * the bin/gstack-gbrain-repo-policy CLI (which owns URL normalization and
 * schema migration — do not reimplement either here).
 *
 * The tier was previously enforced only in /sync-gbrain skill prose, so a
 * direct or cron invocation of this script ingested repo code regardless of
 * a `deny`/`read-only` setting — and the egress receipt below cited this
 * chokepoint as consent before it existed (#2140 sync path). This check
 * closes both gaps.
 *
 * Fail-open ONLY when no policy store exists (nothing was ever set — same
 * behavior as before for every non-policy user, and skips the subprocess).
 * Fail-closed ("error") when a store exists but can't be read: a policy the
 * user set must not be silently bypassed by a broken store or missing jq.
 *
 * Reads through the shared lib/gbrain-repo-policy-client.ts (same client as
 * the code-intelligence consent veto — the two gates can never drift, and
 * win32 gets the invoke-via-bash path). A spawn failure is still fail-closed
 * but says so, instead of the misleading "store could not be read".
 */
export function repoPolicyTier(url: string | null): "read-write" | "read-only" | "deny" | "unset" | "error" {
  // The batch lookup: the single one replaces a damaged store with an empty one, which would lift every deny.
  const res = url ? repoPolicyTierBatch([url], process.env).get(url) : undefined;
  if (!res) return "unset";
  if (res.error === "spawn-failed") {
    process.stderr.write(
      "[gstack-gbrain-sync] the repo-policy helper could not be spawned (bash missing from PATH?) — " +
        "refusing ingest rather than bypassing a possibly-set policy\n",
    );
    return "error";
  }
  if (res.error) return "error";
  return res.tier === "none" ? "unset" : res.tier;
}

// Bounded tail of a gbrain child's stderr: enough for the failure summary's
// last line without buffering a long code walk's output (spawnSync's 1 MiB
// maxBuffer turned a chatty walk into ENOBUFS).
const GBRAIN_STDERR_TAIL_BYTES = 8 * 1024;
// gstack's minimum gbrain (bin/gstack-gbrain-install MIN_GBRAIN_VERSION);
// `sync --no-pull` exists in every release since 0.2.0.
const MIN_GBRAIN_FOR_NO_PULL = "0.20.0";

export interface GbrainStreamResult {
  status: number | null;
  timedOut: boolean;
  stderrTail: string;
  stdoutTail?: string;
}

let activeAsyncGbrainChild: ReturnType<typeof spawnGbrainAsync> | null = null;

function terminateActiveAsyncGbrainChild(): void {
  const child = activeAsyncGbrainChild;
  activeAsyncGbrainChild = null;
  if (!child) return;
  try {
    child.kill("SIGTERM");
  } catch {}
}

/** Run gbrain, live-forwarding stdout/stderr unless quiet, keeping bounded tails. */
export function runGbrainStreaming(
  gbrainArgs: string[],
  opts: { quiet: boolean; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<GbrainStreamResult> {
  return new Promise((resolve) => {
    const child = spawnGbrainAsync(gbrainArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      baseEnv: opts.env,
    });
    activeAsyncGbrainChild = child;
    let stdoutTail = "";
    let tail = "";
    let timedOut = false;
    let settled = false;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      if (activeAsyncGbrainChild === child) activeAsyncGbrainChild = null;
      clearTimeout(timer);
      resolve({ status: timedOut ? null : status, timedOut, stderrTail: tail, stdoutTail });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
    }, opts.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!opts.quiet) process.stdout.write(chunk);
      stdoutTail = (stdoutTail + chunk.toString("utf-8")).slice(-GBRAIN_STDERR_TAIL_BYTES);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (!opts.quiet) process.stderr.write(chunk);
      tail = (tail + chunk.toString("utf-8")).slice(-GBRAIN_STDERR_TAIL_BYTES);
    });
    child.on("error", (err) => {
      tail = `${tail}\n${err.message}`.slice(-GBRAIN_STDERR_TAIL_BYTES);
      finish(null);
    });
    child.on("close", (status) => finish(status));
  });
}

export function gbrainFailureSummary(gbrainArgs: string[], run: GbrainStreamResult): string {
  if (gbrainArgs.includes("--no-pull") && /unknown (?:flag|option|argument)[^\n]*--no-pull/i.test(run.stderrTail)) {
    return `gbrain rejected --no-pull; upgrade gbrain to >= ${MIN_GBRAIN_FOR_NO_PULL} (gstack never lets gbrain pull your checkout)`;
  }
  const lastLine = run.stderrTail.split("\n").map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 300);
  const outcome = run.timedOut ? "timed out" : `exited ${run.status}`;
  return `gbrain ${gbrainArgs.join(" ")} ${outcome}${lastLine ? `: ${lastLine}` : ""}`;
}

interface GbrainCapturedResult {
  status: number | null;
  timedOut: boolean;
  stdoutTail: string;
  stderrTail: string;
  spawnError?: string;
}

const DEFAULT_EMBED_KILL_GRACE_MS = 2_000;

/**
 * Run gbrain capturing bounded stdout+stderr tails (avoids ENOBUFS, live-streams
 * progress to stderr unless quiet, and enforces a bounded SIGTERM → SIGKILL
 * deadline so a wedged child or pipe-holding descendant cannot hang the sync).
 */
function runGbrainCaptured(
  gbrainArgs: string[],
  opts: { quiet: boolean; timeoutMs: number; killGraceMs?: number; env?: NodeJS.ProcessEnv },
): Promise<GbrainCapturedResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawnGbrainAsync>;
    try {
      child = spawnGbrainAsync(gbrainArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        baseEnv: opts.env,
      });
    } catch (err) {
      resolve({
        status: null,
        timedOut: false,
        stdoutTail: "",
        stderrTail: "",
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    activeAsyncGbrainChild = child;
    let stdoutTail = "";
    let stderrTail = "";
    let timedOut = false;
    let settled = false;
    let spawnError: string | undefined;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      if (activeAsyncGbrainChild === child) activeAsyncGbrainChild = null;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ status: timedOut ? null : status, timedOut, stdoutTail, stderrTail, spawnError });
    };
    const killGraceMs = Math.max(50, opts.killGraceMs ?? DEFAULT_EMBED_KILL_GRACE_MS);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      }, killGraceMs);
      killTimer.unref?.();
    }, opts.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!opts.quiet) process.stderr.write(chunk);
      stdoutTail = (stdoutTail + chunk.toString("utf-8")).slice(-GBRAIN_STDERR_TAIL_BYTES);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (!opts.quiet) process.stderr.write(chunk);
      stderrTail = (stderrTail + chunk.toString("utf-8")).slice(-GBRAIN_STDERR_TAIL_BYTES);
    });
    child.on("error", (err) => {
      const e = err as NodeJS.ErrnoException;
      spawnError = e.code === "ENOENT" ? "gbrain not on PATH" : err.message;
      finish(null);
    });
    child.on("close", (status) => finish(status));
  });
}

/**
 * Parse the number of newly created, updated, or imported pages from a
 * `gbrain sync --strategy code` stdout/stderr tail. Returns null when the
 * output does not report change counts (caller falls back to page_count delta).
 */
export function parseCodeSyncChanges(out: string): number | null {
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const created = typeof parsed.created === "number" && Number.isFinite(parsed.created) ? Math.max(0, Math.floor(parsed.created)) : null;
        const updated = typeof parsed.updated === "number" && Number.isFinite(parsed.updated) ? Math.max(0, Math.floor(parsed.updated)) : null;
        if (created !== null || updated !== null) return (created ?? 0) + (updated ?? 0);
        for (const key of ["imported", "written", "changed", "pages_updated"]) {
          const val = parsed[key];
          if (typeof val === "number" && Number.isFinite(val) && val >= 0) return Math.floor(val);
        }
      } catch {
        // fall through to text parsing
      }
    }
  }
  const createdMatch = out.match(/\b(\d+)\s+(?:files?\s+|pages?\s+)?created\b/i);
  const updatedMatch = out.match(/\b(\d+)\s+(?:files?\s+|pages?\s+)?updated\b/i);
  if (createdMatch || updatedMatch) {
    return (createdMatch ? parseInt(createdMatch[1], 10) : 0) + (updatedMatch ? parseInt(updatedMatch[1], 10) : 0);
  }
  const importedMatch =
    out.match(/\b(\d+)\s+(?:files?\s+|pages?\s+)?(?:imported|synced|changed)\b/i) ??
    out.match(/\bimported=(\d+)\b/i);
  if (importedMatch) return parseInt(importedMatch[1], 10);
  if (/\b(?:no changes|0 changes|up to date|nothing to sync)\b/i.test(out)) return 0;
  return null;
}

async function runCodeImport(args: CliArgs, previous?: SyncState): Promise<StageResult> {
  const t0 = Date.now();
  const root = repoRoot();
  if (!root) {
    return { name: "code", ran: false, ok: true, duration_ms: 0, summary: "skipped (not in git repo)" };
  }

  // A preview must not spawn gbrain. Trust a syntactically-valid local pin
  // there; a real run confirms its registered path before using it.
  const gbrainEnv = args.mode === "dry-run" ? undefined : buildGbrainEnv({ announce: !args.quiet });
  const pinnedSourceId = args.mode === "dry-run"
    ? readPinnedSourceId(root)
    : existingPinnedSourceId(root, gbrainEnv);
  let sourceId = pinnedSourceId ?? deriveCodeSourceId(root);

  // Per-repo trust tier — checked BEFORE the dry-run branch so previews report
  // the refusal honestly instead of claiming they would sync.
  let policyUrl = originUrl();
  let tier: ReturnType<typeof repoPolicyTier>;
  try {
    const limited = originLimit(root); // any URL of the origin can carry the policy
    policyUrl = limited?.url ?? policyUrl;
    const own = repoPolicyTier(policyUrl);
    tier = limited?.limit ?? own; // one URL alone can look fine when another can't be read
  } catch {
    tier = "error";
  }
  const shownUrl = policyUrl?.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1"); // no login: this is printed and saved
  if (tier === "read-only") {
    // Honoring an explicit user setting (search allowed, page writes never) is
    // a clean skip, not a stage failure — code ingest writes pages.
    return {
      name: "code",
      ran: false,
      ok: true,
      duration_ms: Date.now() - t0,
      summary: `skipped — repo policy is read-only for ${shownUrl} (code ingest writes pages). Change with: gstack-gbrain-repo-policy set ${shownUrl} read-write`,
      detail: { source_id: sourceId, source_path: root, status: "skipped-policy-read-only" },
    };
  }
  if (tier === "deny" || tier === "error") {
    const why = tier === "deny"
      ? `repo policy is deny for ${shownUrl} — no gbrain ingest for this repo. Change with: gstack-gbrain-repo-policy set ${shownUrl} read-write`
      : "repo policy store exists but could not be read (gstack-gbrain-repo-policy get failed) — refusing ingest rather than bypassing a set policy";
    return {
      name: "code",
      ran: true,
      ok: false,
      duration_ms: Date.now() - t0,
      summary: `refused: ${why}`,
      detail: { source_id: sourceId, source_path: root, status: tier === "deny" ? "refused-policy-deny" : "refused-policy-unreadable" },
    };
  }

  let keptOut: boolean;
  try {
    keptOut = isKeptOut(root);
  } catch (err) {
    return {
      name: "code",
      ran: true,
      ok: false,
      duration_ms: Date.now() - t0,
      summary: `refused: could not check whether you marked this repository "no" (${err instanceof Error ? err.message : err})`,
      detail: { source_id: sourceId, source_path: root, status: "refused-kept-out-unreadable" },
    };
  }
  if (keptOut) {
    return {
      name: "code",
      ran: false,
      ok: true,
      duration_ms: Date.now() - t0,
      summary: `skipped — you marked this repository "no". Change with: gstack-code-intelligence consent '${root}' yes`,
      detail: { source_id: sourceId, source_path: root, status: "skipped-kept-out" },
    };
  }

  // dry-run preview always shows the would-do steps, regardless of local
  // engine state. Useful for "what would /sync-gbrain do" without probing
  // the engine.
  if (args.mode === "dry-run") {
    return {
      name: "code",
      ran: false,
      ok: true,
      duration_ms: 0,
      summary: pinnedSourceId
        ? `would: gbrain sync --strategy code --source ${sourceId} --no-pull; gbrain sources attach ${sourceId}`
        : `would: gbrain sources add ${sourceId} --path ${root} --federated; gbrain sources set-strategy ${sourceId} code; gbrain sync --strategy code --source ${sourceId} --no-pull; gbrain sources attach ${sourceId}`,
      detail: { source_id: sourceId, source_path: root, status: "skipped" },
    };
  }

  // Split-engine pre-flight (per plan D12): when local engine is not ok, SKIP
  // code stage cleanly. Brain-sync stage still runs because it doesn't depend
  // on local engine. The /sync-gbrain Step 1.5 pre-flight surfaces the user
  // remediation message; this skip just keeps the orchestrator from crashing
  // when the local DB is dead. Skipped on --dry-run (above) since dry-run
  // never actually probes anything.
  const localStatus = localEngineStatus({ noCache: false });
  if (localStatus === "timeout") {
    warnProbeTimeout("code"); // #1964: slow-but-healthy — proceed
  } else if (localStatus !== "ok") {
    return skipStageForLocalStatus("code", localStatus, t0);
  }

  // #1734: refuse on an active autopilot BEFORE any source-metadata change
  // (Step 0b rename, Step 1 `sources add`), so a refused stage leaves the
  // brain's source list untouched. The check right before the destructive walk
  // below stays: autopilot can start while the steps in between run.
  const refusedAutopilot = (signal: string | null): StageResult => ({
    name: "code", ran: true, ok: false, duration_ms: Date.now() - t0,
    summary: `refused: gbrain autopilot active (${signal}). Stop autopilot, then re-run /sync-gbrain.`,
    detail: { source_id: sourceId, source_path: root, status: "refused-autopilot" },
  });
  const apEarly = detectAutopilot(gbrainEnv);
  if (apEarly.active) return refusedAutopilot(apEarly.signal);

  if (!pinnedSourceId) {
    const archivedPin = archivedPinnedSourceId(root, gbrainEnv);
    if (archivedPin) {
      return {
        name: "code",
        ran: true,
        ok: false,
        duration_ms: Date.now() - t0,
        summary: `refused: pinned source "${archivedPin}" is archived (72h soft-delete TTL). Restore with "gbrain sources restore ${archivedPin}" or remove .gbrain-source before syncing.`,
        detail: { source_id: archivedPin, source_path: root, status: "refused-archived-pin" },
      };
    }
  }

  // Step 0a: Best-effort cleanup of pre-pathhash legacy source (v1.x form).
  // Earlier /sync-gbrain versions registered `gstack-code-<slug>` (no path
  // suffix). On a multi-worktree repo, those collapsed onto a single id
  // with last-sync-wins. Federated search would return stale duplicate
  // hits forever if we left the orphan in place. Remove the legacy id once
  // here so users don't accumulate orphans.
  // Failure is non-fatal — we still register the new id below.
  // gbrainEnv seeds DATABASE_URL from gbrain's config so this stage works
  // inside Next.js / Prisma / Rails projects with their own .env.local
  // (codex review #7 — bug fix is wider than #1508 as filed).
  // Before any destructive legacy cleanup or migration, check whether an
  // existing registered source already covers this repo strictly as an
  // ancestor (e.g. a workspace parent or main checkout covering a nested
  // worktree). Skip cleanly without deleting or walking the wider parent tree,
  // and without writing parent source_id/status:"ok" into shared last_stages.
  if (!pinnedSourceId) {
    const coveringAncestor = findCoveringAncestorSource(root, gbrainEnv);
    if (coveringAncestor) {
      const pageCount = sourcePageCount(coveringAncestor.id, gbrainEnv);
      return {
        name: "code",
        ran: false,
        ok: true,
        duration_ms: Date.now() - t0,
        summary: `skipped code walk — covered by ancestor source ${coveringAncestor.id} (${coveringAncestor.local_path}, page_count=${pageCount ?? "unknown"}); sync from ${coveringAncestor.local_path} to update`,
        detail: {
          source_path: root,
          covering_source_id: coveringAncestor.id,
          covering_source_path: coveringAncestor.local_path,
          page_count: pageCount,
          status: "skipped",
        },
      };
    }
  }

  const legacyId = deriveLegacyCodeSourceId(root);
  let legacyRemoved = false;
  if (!pinnedSourceId && legacyId !== sourceId) {
    // #1734: route through the data-loss guards (autopilot + source-safety).
    const rm = safeSourcesRemove(legacyId, gbrainEnv);
    if (rm.skipped && !args.quiet) {
      console.error(`[sync:code] legacy-source cleanup skipped: ${rm.reason}`);
    }
    if (rm.removed) legacyRemoved = true;
  }

  // Step 0b: Hostname-fold migration (#1414).
  // Before #1468 the source id hashed only the absolute repo path. After the
  // hostname fold, every existing user has a legacy id that no longer matches
  // what deriveCodeSourceId produces. Try rename-in-place first (preserves
  // pages); fall back to register-new → sync-OK → remove-old. Path-drift
  // (user moved the repo, etc.) skips migration with a warning.
  const pathOnlyHashLegacyId = derivePathOnlyHashLegacyId(root);
  const migration = pinnedSourceId
    ? { kind: "none", reason: "no-legacy-source" } as const
    : planHostnameFoldMigration(root, sourceId, pathOnlyHashLegacyId, gbrainEnv);
  if (migration.kind === "skipped-path-drift" && !args.quiet) {
    console.error(
      `[sync:code] hostname-fold migration skipped: legacy source ${migration.oldId} `
      + `points at ${migration.oldPath}, current repo is ${migration.currentPath}. `
      + `Clean up manually with: gbrain sources remove ${migration.oldId} --confirm-destructive`,
    );
  } else if (migration.kind === "renamed" && !args.quiet) {
    console.error(`[sync:code] hostname-fold migration: renamed ${migration.oldId} → ${migration.newId} (pages preserved)`);
  }

  // Step 1: Ensure generated sources are registered. A confirmed explicit pin
  // belongs to the user: its realpath was checked above, so never remove/add it
  // merely because the registered spelling differs (e.g. a symlinked checkout).
  let registered = false;
  let reusedCoveringSource: string | null = null;
  let forcedCodeOnly = false;
  if (!pinnedSourceId) {
    try {
      const result = await ensureSourceRegistered(sourceId, root, {
        federated: true,
        strategy: "code",
        allowUrlStrategyPromotion: args.allowReclone,
        env: gbrainEnv,
      });
      registered = result.changed;
      forcedCodeOnly = result.forced_code_only === true;
      if (result.reused_covering_source && result.source_id) {
        reusedCoveringSource = result.source_id;
        sourceId = result.source_id;
        if (result.covering_scope === "ancestor") {
          const coveringPath = result.state.registered_path ?? root;
          const pageCount = sourcePageCount(sourceId, gbrainEnv);
          return {
            name: "code",
            ran: false,
            ok: true,
            duration_ms: Date.now() - t0,
            summary: `skipped code walk — covered by ancestor source ${sourceId} (${coveringPath}, page_count=${pageCount ?? "unknown"}); sync from ${coveringPath} to update`,
            detail: {
              source_path: root,
              covering_source_id: sourceId,
              covering_source_path: coveringPath,
              page_count: pageCount,
              status: "skipped",
            },
          };
        }
      }
    } catch (err) {
      return {
        name: "code",
        ran: true,
        ok: false,
        duration_ms: Date.now() - t0,
        summary: `source registration failed: ${(err as Error).message}`,
        detail: { source_id: sourceId, source_path: root, status: "failed" },
      };
    }
  } else if (
    pinnedSourceId === deriveCodeSourceId(root) ||
    pinnedSourceId === legacyId ||
    pinnedSourceId === pathOnlyHashLegacyId
  ) {
    // Reconcile verified gstack-derived code pins for this checkout from
    // pre-set-strategy syncs without replacing the pin or touching operator-owned sources.
    try {
      ensureCodeSourceStrategy(pinnedSourceId, gbrainEnv, root);
    } catch (err) {
      return {
        name: "code",
        ran: true,
        ok: false,
        duration_ms: Date.now() - t0,
        summary: `source strategy persistence failed: ${(err as Error).message}`,
        detail: { source_id: sourceId, source_path: root, status: "failed" },
      };
    }
  }

  // Step 2: Always run the page-creating file walk first, then (for --full)
  // a full re-embed.
  //
  // `gbrain reindex-code` only RE-EMBEDS pages that already exist; it never
  // walks the filesystem. On a freshly-registered source (0 pages) a --full
  // run that called reindex-code alone found nothing ("No code pages to
  // reindex"), finished in ~1s, and left the code index permanently empty
  // while still reporting OK. The page-creating walk is `sync --strategy
  // code`, so --full must run it FIRST, then reindex-code, to honor the
  // documented "full walk + reindex" contract for both fresh and populated
  // sources.
  const codeTimeoutMs = resolveStageTimeoutMs(
    process.env.GSTACK_SYNC_CODE_TIMEOUT_MS,
    "GSTACK_SYNC_CODE_TIMEOUT_MS",
  );

  // #1734 guards, checked immediately before the destructive walk (E8):
  //   - autopilot active → refuse (the race that wiped a working tree).
  //   - URL-managed source → the walk can auto-reclone (rm-rf); require
  //     --allow-reclone. Both surface a visible reason and fail the stage so the
  //     verdict shows ERR rather than silently skipping protection.
  const apBeforeWalk = detectAutopilot(gbrainEnv);
  if (apBeforeWalk.active) return refusedAutopilot(apBeforeWalk.signal);
  const reclone = decideCodeSync(sourceId, gbrainEnv, args.allowReclone);
  if (!reclone.allow) {
    return {
      name: "code", ran: true, ok: false, duration_ms: Date.now() - t0,
      summary: `refused: ${reclone.reason}`,
      detail: { source_id: sourceId, source_path: root, status: "refused-reclone" },
    };
  }

  // Egress receipt BEFORE the code walk (fail-closed): the walk ships repo
  // content to the user's gbrain DB, which may be a remote Postgres. The
  // gbrain subprocess owns the wire bytes, so the receipt is content-free
  // (destination + payload class only; sha256 null).
  try {
    writeReceipt({
      sink: "gbrain-sync",
      host: "gbrain-db (user-configured DATABASE_URL)",
      payloadClass: `repo-code-index source=${sourceId} (sent by gbrain subprocess)`,
      bytes: 0,
      sha256: null,
      consent: "gbrain setup consent + per-repo policy chokepoint (repoPolicyTier)",
    });
  } catch (err) {
    return {
      name: "code", ran: true, ok: false, duration_ms: Date.now() - t0,
      summary: `EGRESS_RECEIPT_FAILED: ${(err as Error).message} — code sync refused`,
      detail: { source_id: sourceId, source_path: root, status: "refused-egress-receipt" },
    };
  }

  // `--full` must do a FULL walk, not a delta one.
  //
  // A bare `sync --strategy code` is incremental: it only revisits files that
  // changed since the source's checkpoint. So a file missed at the ORIGINAL
  // import is never revisited and stays invisible indefinitely — and the
  // reindex-code pass below cannot rescue it, because it re-chunks pages that
  // already exist and never walks the filesystem (the same property the comment
  // above already relies on).
  //
  // The failure is silent: no error, no warning, and the verdict block still
  // reports OK while `gbrain search` and `gbrain code-def` answer out of a
  // partial index. It presents as "gbrain is weak at code questions" rather
  // than "the index is incomplete", which is what makes it hard to spot.
  //
  // --yes because this is spawned non-interactively; a full walk otherwise
  // prompts to confirm the import cost.
  //
  // --no-pull always (#2985): gstack indexes the user's working checkout and
  // never wants gbrain to pull or rebase it, and managed gbrain (>= 0.51)
  // refuses `sync` without it. Every supported gbrain accepts the flag.
  const walkArgs = ["sync", "--strategy", "code", "--source", sourceId, "--no-pull"];
  if (args.mode === "full") walkArgs.push("--full", "--yes");
  const walkResult = await runGbrainStreaming(walkArgs, { quiet: args.quiet, timeoutMs: codeTimeoutMs, env: gbrainEnv });

  if (walkResult.status !== 0) {
    return {
      name: "code",
      ran: true,
      ok: false,
      duration_ms: Date.now() - t0,
      summary: gbrainFailureSummary(walkArgs, walkResult),
      detail: { source_id: sourceId, source_path: root, status: "failed" },
    };
  }

  if (args.mode === "full") {
    const reindexArgs = ["reindex-code", "--source", sourceId, "--yes"];
    const reindexResult = await runGbrainStreaming(reindexArgs, { quiet: args.quiet, timeoutMs: codeTimeoutMs, env: gbrainEnv });

    if (reindexResult.status !== 0) {
      return {
        name: "code",
        ran: true,
        ok: false,
        duration_ms: Date.now() - t0,
        summary: gbrainFailureSummary(reindexArgs, reindexResult),
        detail: { source_id: sourceId, source_path: root, status: "failed" },
      };
    }
  }

  // Step 3: Pin this worktree's CWD to the source via .gbrain-source. Subsequent
  // gbrain code-def / code-refs / code-callers calls from anywhere under <root>
  // route to this source by default — no --source flag needed.
  //
  // If attach fails the whole flow has a silent correctness problem: sync
  // succeeded but unqualified `gbrain code-def` from this worktree will hit
  // the wrong/default source. Treat it as a stage failure (ok=false) so the
  // verdict block surfaces ERR and the user knows to retry rather than
  // trusting stale results.
  const attach = spawnGbrain(["sources", "attach", sourceId], {
    timeout: 10_000,
    cwd: root,
    baseEnv: gbrainEnv,
  });
  const pageCount = sourcePageCount(sourceId, gbrainEnv);

  // Step 4: Deferred hostname-fold cleanup.
  // Only remove the pre-#1468 path-only-hash source NOW that the new source
  // has registered + synced + has pages. Removing before sync would create a
  // data-loss window if sync failed; removing without a page-count check would
  // wipe pages when sync silently no-op'd. This is the codex-review-flagged
  // safety: register → sync → verify → THEN delete.
  let hostnameLegacyRemoved = false;
  if (migration.kind === "pending-cleanup" && sourceId !== migration.oldId && pageCount !== null && pageCount > 0) {
    hostnameLegacyRemoved = removeOrphanedSource(migration.oldId, gbrainEnv);
    if (hostnameLegacyRemoved && !args.quiet) {
      console.error(`[sync:code] hostname-fold migration: removed legacy ${migration.oldId} after new source sync verified (page_count=${pageCount})`);
    }
  }

  const legacyParts: string[] = [];
  if (reusedCoveringSource) legacyParts.push(`reused existing source ${reusedCoveringSource}`);
  if (forcedCodeOnly) legacyParts.push("strategy=code alongside prior imports");
  if (legacyRemoved) legacyParts.push(`removed legacy ${legacyId}`);
  if (migration.kind === "renamed") legacyParts.push(`renamed ${migration.oldId}→${migration.newId}`);
  if (hostnameLegacyRemoved) legacyParts.push(`removed pre-hostname-fold ${migration.kind === "pending-cleanup" ? migration.oldId : ""}`);
  const legacyNote = legacyParts.length > 0 ? `, ${legacyParts.join(", ")}` : "";
  const baseSummary = `${registered && !reusedCoveringSource ? "registered + " : ""}synced ${sourceId} (page_count=${pageCount ?? "unknown"}${legacyNote})`;

  if (attach.status !== 0) {
    const reason = (attach.stderr || attach.stdout || "").trim().split("\n").pop() || `exit ${attach.status}`;
    return {
      name: "code",
      ran: true,
      ok: false,
      duration_ms: Date.now() - t0,
      summary: `${baseSummary}; attach FAILED (${reason}) — code-def queries from this worktree will hit the default source until /sync-gbrain succeeds`,
      detail: {
        source_id: sourceId,
        source_path: root,
        page_count: pageCount,
        last_imported: new Date().toISOString(),
        status: "failed",
      },
    };
  }

  // Keep the per-worktree .gbrain-source pin untracked via the repo's local
  // git info/exclude (shared across main checkout and linked worktrees) so
  // sibling worktrees never commit each other's pin and tracked .gitignore
  // files stay untouched.
  ensureGbrainSourceGitignored(root);

  const walkChanges = parseCodeSyncChanges([walkResult.stdoutTail || "", walkResult.stderrTail || ""].filter(Boolean).join("\n"));
  const prevCode = previous?.last_stages?.find((s) => s.name === "code");
  const prevPageCount =
    prevCode?.detail?.source_id === sourceId && typeof prevCode.detail.page_count === "number"
      ? prevCode.detail.page_count
      : null;
  const fallbackDelta =
    typeof pageCount === "number" && pageCount > 0
      ? registered
        ? pageCount
        : prevPageCount !== null && pageCount > prevPageCount
          ? pageCount - prevPageCount
          : 0
      : 0;
  const codePagesWritten = walkChanges !== null ? walkChanges : fallbackDelta;

  return {
    name: "code",
    ran: true,
    ok: true,
    duration_ms: Date.now() - t0,
    summary: baseSummary,
    pages_written: codePagesWritten,
    detail: {
      source_id: sourceId,
      source_path: root,
      page_count: pageCount,
      last_imported: new Date().toISOString(),
      status: "ok",
    },
  };
}

type RepoIgnoreState =
  | { kind: "ignored" }
  | { kind: "negated-in-exclude" }
  | { kind: "negated-in-gitignore"; source: string; pattern: string }
  | { kind: "not-ignored" };

function repoIgnoreStateForGbrainSource(toplevel: string, excludePath: string): RepoIgnoreState {
  const check = spawnSync(
    "git",
    ["-C", toplevel, "-c", "core.excludesFile=", "check-ignore", "--no-index", "-v", "-z", "--stdin"],
    {
      input: ".gbrain-source\0",
      encoding: "utf-8",
      timeout: 5_000,
    },
  );
  if (check.status !== 0) return { kind: "not-ignored" };
  const [source = "", , pattern = ""] = check.stdout.split("\0");
  if (!source) return { kind: "not-ignored" };

  const resolvedSource = isAbsolute(source) ? source : resolve(toplevel, source);
  if (samePath(resolvedSource, excludePath)) {
    return pattern.startsWith("!") ? { kind: "negated-in-exclude" } : { kind: "ignored" };
  }

  if (basename(source) !== ".gitignore" || isAbsolute(source)) {
    return { kind: "not-ignored" };
  }

  if (pattern.startsWith("!")) {
    return { kind: "negated-in-gitignore", source, pattern };
  }

  const tracked = spawnSync(
    "git",
    ["-C", toplevel, "ls-files", "--error-unmatch", "--", `:(top,literal)${source}`],
    {
      stdio: "ignore",
      timeout: 5_000,
    },
  );
  return tracked.status === 0 ? { kind: "ignored" } : { kind: "not-ignored" };
}

/**
 * Ensure `.gbrain-source` is ignored in the consumer repo without mutating
 * or creating a tracked `.gitignore`.
 *
 * Resolves the local exclude file via `git rev-parse --git-path info/exclude`
 * so the entry lives in the common gitdir (covering the main checkout,
 * subdirectories, and all linked worktrees). Skips writing when a tracked
 * `.gitignore` or `info/exclude` already ignores `.gbrain-source`, while
 * ignoring global `core.excludesFile` so repo-local ignore stays self-contained.
 * Appends with `appendFileSync` so existing entries and non-UTF-8 bytes in
 * the shared exclude file are never truncated or rewritten. Idempotent, no-op
 * outside a git worktree, and warns on write failure or winning `.gitignore`
 * negation so sync can continue.
 */
export function ensureGbrainSourceGitignored(root: string): void {
  const topRev = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], {
    encoding: "utf-8",
    timeout: 5_000,
  });
  if (topRev.status !== 0) return;
  const toplevel = topRev.stdout.replace(/\r?\n$/, "");
  if (!toplevel) return;

  const excludeRev = spawnSync("git", ["-C", root, "rev-parse", "--git-path", "info/exclude"], {
    encoding: "utf-8",
    timeout: 5_000,
  });
  if (excludeRev.status !== 0) return;
  const rawExclude = excludeRev.stdout.replace(/\r?\n$/, "");
  if (!rawExclude) return;

  const excludePath = isAbsolute(rawExclude) ? rawExclude : resolve(root, rawExclude);
  try {
    const ignoreState = repoIgnoreStateForGbrainSource(toplevel, excludePath);
    if (ignoreState.kind === "ignored") {
      return;
    }

    if (ignoreState.kind === "negated-in-gitignore") {
      console.warn(
        `[sync:code] ${ignoreState.source} explicitly un-ignores .gbrain-source (${ignoreState.pattern}), which overrides ${excludePath}; remove or adjust that rule to keep .gbrain-source ignored`,
      );
    }

    let existingBuf: Buffer = Buffer.alloc(0);
    try {
      existingBuf = readFileSync(excludePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    const alreadyListed =
      ignoreState.kind !== "negated-in-exclude" &&
      existingBuf
        .toString("latin1")
        .split(/\r?\n/)
        .some((line) => line.replace(/ +$/, "") === ".gbrain-source");
    if (alreadyListed) {
      return;
    }

    mkdirSync(dirname(excludePath), { recursive: true });
    const sep = existingBuf.length > 0 && existingBuf[existingBuf.length - 1] !== 0x0a ? "\n" : "";
    appendFileSync(excludePath, sep + ".gbrain-source\n");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[sync:code] could not add .gbrain-source to ${excludePath}: ${msg}`,
    );
  }
}

function printTranscriptNotice(args: CliArgs, consent: TranscriptPolicy, selection: ConsentedSelection, why: string): void {
  const notice = transcriptConsentNotice(consent, args.quiet, selection.override ? why : null) ?? transcriptConsentSummary(consent, args.quiet);
  if (notice) console.error(notice);
}

function runMemoryIngest(args: CliArgs, previous: SyncState, consent: TranscriptPolicy): StageResult {
  const t0 = Date.now();

  if (args.mode === "dry-run") {
    const raw = selectMemorySources(args.memorySources, process.env, false);
    const preview = applyTranscriptConsent(raw, consent);
    printTranscriptNotice(args, consent, preview, raw.why);
    const flag = preview.sources ? ` --sources ${preview.sources.join(",")}` : "";
    return { name: "memory", ran: false, ok: true, duration_ms: 0, summary: `would: gstack-memory-ingest --probe${flag} (${preview.why})` };
  }

  // Split-engine pre-flight (per plan D12). gstack-memory-ingest shells out
  // to `gbrain import` which targets the LOCAL engine. When that engine is
  // not ok, SKIP cleanly so brain-sync (the only stage that doesn't depend
  // on local engine) still runs.
  const localStatus = localEngineStatus({ noCache: false });
  if (localStatus === "timeout") {
    warnProbeTimeout("memory"); // #1964: slow-but-healthy — proceed
  } else if (localStatus !== "ok") {
    return skipStageForLocalStatus("memory", localStatus, t0);
  }

  // Resume detection (#1611 / plan D1 + C1). If a previous run hit the
  // timeout and gbrain left ~/.gbrain/import-checkpoint.json plus its staging
  // dir on disk, signal the grandchild via env so it skips the prepare phase
  // and lets `gbrain import` resume from processedIndex+1 against the same
  // staging dir. If the staging dir is gone (disk pressure cleanup, OS
  // reboot, user manual cleanup), warn and fall through to a fresh restage.
  const childEnv = buildGbrainEnv({ announce: false });
  const raw = selectMemorySources(args.memorySources, childEnv, true);
  const selection = applyTranscriptConsent(raw, consent);
  const selected = selection.selected;
  const consentRecord = transcriptConsentRecord(consent, selection.override);
  printTranscriptNotice(args, consent, selection, raw.why);
  let resume = decideResume();
  if (resume.kind === "resume") {
    // The staging dir holds whatever the checkpointed run selected under its
    // transcript consent; resuming it under a different selection or consent
    // would import pages the user excluded. Runs recorded before #2922 walked
    // every type; runs recorded before the consent record walked the 90-day
    // transcript window.
    const prevStage = previous.last_stages?.find((st) => st.name === "memory");
    const staged = prevStage?.memory_sources ?? [...MEMORY_INGEST_TYPES];
    const prevConsent: TranscriptConsentRecord = prevStage?.transcript_consent ?? { mode: "recent", window: "recent" };
    if ([...staged].sort().join(",") !== [...selected].sort().join(",")) {
      console.error(
        `[sync:memory] memory source selection changed since the checkpointed run (${staged.join(",")} → ${selected.join(",")}); restaging from scratch.`,
      );
      resume = { kind: "no-checkpoint" };
    }
    if (
      prevConsent.mode !== consentRecord.mode ||
      prevConsent.window !== consentRecord.window ||
      prevConsent.cutoff !== consentRecord.cutoff ||
      prevConsent.repos_hash !== consentRecord.repos_hash
    ) {
      console.error(
        `gbrain-sync: transcript consent changed since the interrupted import (${prevConsent.mode} → ${consentRecord.mode}); restaging memory from scratch once.`,
      );
      resume = { kind: "no-checkpoint" };
    }
  }
  if (resume.kind === "resume") {
    console.error(
      `[sync:memory] resuming from gbrain checkpoint (${resume.processedIndex}/${resume.totalFiles} files staged at ${resume.stagingDir})`,
    );
    childEnv.GSTACK_INGEST_RESUME_DIR = resume.stagingDir;
  } else if (resume.kind === "stale-staging-missing") {
    // The reason distinguishes "actually gone" (disk cleanup / reboot) from
    // "refused as unowned" (#1802 poison: the path may still exist on disk).
    // Logging "gone" for a refused poison path misdirects incident diagnosis.
    const why = resume.reason
      ? `staging dir not usable: ${resume.reason}`
      : `staging dir ${resume.stagingDir} gone`;
    console.error(
      `[sync:memory] previous checkpoint stale (${why}), restaging from scratch. ` +
        `Remove ~/.gbrain/import-checkpoint.json to silence.`,
    );
  }

  const ingestPath = join(import.meta.dir, "gstack-memory-ingest.ts");
  const ingestArgs = [...bunIsolationArgs(), "run", ingestPath];
  if (args.mode === "full") ingestArgs.push("--bulk");
  else ingestArgs.push("--incremental");
  if (args.mode === "full" && consent.affirmative && consent.window !== "recent") ingestArgs.push("--all-history");
  if (args.quiet) ingestArgs.push("--quiet");
  if (selection.sources) ingestArgs.push("--sources", selection.sources.join(","));
  if (!args.quiet) console.error(`[sync:memory] sources: ${selected.join(",")} (${selection.why})`);

  // Thread the seeded env into the bun grandchild (codex review #7 — the
  // .env.local footgun affects gstack-memory-ingest.ts too, not just the
  // direct gbrain spawns in this file). The grandchild calls gbrain import
  // internally and must see the DATABASE_URL from gbrain's own config.
  const memoryTimeoutMs = resolveStageTimeoutMs(
    process.env.GSTACK_SYNC_MEMORY_TIMEOUT_MS,
    "GSTACK_SYNC_MEMORY_TIMEOUT_MS",
  );
  // D6: the child's [memory-ingest] stderr lines carry the summary and any
  // system error; its counts (GSTACK_INGEST_RESULT_FILE) decide whether pages
  // failed, since per-page failures exit 0 (#4417).
  const resultFile = join(mkdtempSync(join(tmpdir(), "gstack-ingest-result-")), "result.json");
  childEnv.GSTACK_INGEST_RESULT_FILE = resultFile;
  const result = spawnSync(process.execPath, ingestArgs, {
    encoding: "utf-8",
    timeout: memoryTimeoutMs,
    env: childEnv,
  });
  let counts: { written?: unknown; imported?: unknown; failed?: unknown; parse_failed?: unknown } | null = null;
  try {
    counts = JSON.parse(readFileSync(resultFile, "utf-8"));
  } catch {}
  rmSync(dirname(resultFile), { recursive: true, force: true });

  const rawImported = typeof counts?.imported === "number" ? counts.imported : counts?.written;
  const pagesWritten =
    typeof rawImported === "number" && Number.isFinite(rawImported) && rawImported > 0
      ? Math.floor(rawImported)
      : 0;

  return {
    name: "memory",
    ran: true,
    duration_ms: Date.now() - t0,
    ...memoryStageVerdict(result.status, result.stderr || "", counts),
    pages_written: pagesWritten,
    memory_sources: selected,
    transcript_consent: consentRecord,
  };
}

export const NO_BASH_SUMMARY =
  "skipped (no bash found; set GSTACK_GIT_BASH (old name: GSTACK_BASH) to your Git bash.exe. PowerShell: [Environment]::SetEnvironmentVariable('GSTACK_GIT_BASH', 'C:\\Program Files\\Git\\bin\\bash.exe', 'User'), then restart Claude Code; or add it to the \"env\" block of ~/.claude/settings.json)";

function runBrainSyncPush(args: CliArgs): StageResult {
  const t0 = Date.now();

  if (args.mode === "dry-run") {
    return { name: "brain-sync", ran: false, ok: true, duration_ms: 0, summary: "would: gstack-brain-sync --discover-new --once" };
  }

  const brainSyncPath = join(import.meta.dir, "gstack-brain-sync");
  if (!existsSync(brainSyncPath)) {
    return { name: "brain-sync", ran: false, ok: true, duration_ms: 0, summary: "skipped (gstack-brain-sync not installed)" };
  }

  // gstack-brain-sync is a bash shebang script, so it needs an INTERPRETER, not
  // a shell. #1731 gave it `shell: NEEDS_SHELL_ON_WINDOWS`, which is right for
  // the gbrain.cmd shim and useless here: cmd.exe resolves .cmd/.bat via PATHEXT
  // and rejects an extension-less shebang script outright ("is not recognized as
  // an internal or external command"), so this stage failed on EVERY Windows run
  // while looking like a single red line in an otherwise green report. See
  // bashScriptInvocation.
  const discover = bashScriptInvocation(brainSyncPath, ["--discover-new"]);
  const once = bashScriptInvocation(brainSyncPath, ["--once"]);
  if (!discover || !once) {
    return {
      name: "brain-sync",
      ran: false,
      ok: true,
      duration_ms: Date.now() - t0,
      summary: NO_BASH_SUMMARY,
    };
  }

  const stdio: "ignore"[] | ("ignore" | "inherit")[] = args.quiet
    ? ["ignore", "ignore", "ignore"]
    : ["ignore", "inherit", "inherit"];

  const syncEnv = { ...buildGbrainEnv({ announce: false }), GSTACK_BRAIN_NO_SYNC: "1" };
  spawnSync(discover.cmd, discover.argv, { stdio, timeout: 60 * 1000, shell: discover.shell, env: syncEnv });
  const statusPath = join(GSTACK_HOME, ".brain-sync-status.json");
  const statusStamp = () => (existsSync(statusPath) ? `${statSync(statusPath).mtimeMs}:${readFileSync(statusPath, "utf-8")}` : null);
  const before = statusStamp();
  const result = spawnSync(once.cmd, once.argv, { stdio, timeout: 60 * 1000, shell: once.shell, env: syncEnv });

  if (result.status !== 0) {
    return { name: "brain-sync", ran: true, ok: false, duration_ms: Date.now() - t0, summary: `gstack-brain-sync exited ${result.status}` };
  }
  let drain: { status?: unknown; message?: unknown } | null = null;
  const after = statusStamp();
  if (after !== null && after !== before) {
    try {
      drain = JSON.parse(readFileSync(statusPath, "utf-8"));
    } catch {
      drain = { status: "unknown", message: `${statusPath} is unreadable` };
    }
  }
  const syncOutcome = syncArtifactsSourceIfNeeded(drain, process.env, args.allowReclone);
  const verdict = brainSyncStageVerdict(drain);
  if (!syncOutcome.ok) {
    return {
      name: "brain-sync",
      ran: true,
      duration_ms: Date.now() - t0,
      ok: false,
      summary: `${verdict.summary}; ${syncOutcome.summary}`,
    };
  }
  return { name: "brain-sync", ran: true, duration_ms: Date.now() - t0, ...verdict };
}

export type EmbedGateDecision =
  | { run: false; reason: "disabled" | "dry-run" | "no-changes" }
  | { run: true; pagesWritten: number };

export function countSyncedPagesWritten(stages: StageResult[]): number {
  let total = 0;
  for (const s of stages) {
    if (typeof s.pages_written === "number" && Number.isFinite(s.pages_written) && s.pages_written > 0) {
      total += Math.floor(s.pages_written);
    }
  }
  return total;
}

export function decideEmbed(args: CliArgs, pagesWritten: number): EmbedGateDecision {
  if (!args.embed) return { run: false, reason: "disabled" };
  if (args.mode === "dry-run") return { run: false, reason: "dry-run" };
  if (!Number.isFinite(pagesWritten) || pagesWritten <= 0) return { run: false, reason: "no-changes" };
  return { run: true, pagesWritten: Math.floor(pagesWritten) };
}

export function parseEmbeddedCount(out: string): number | null {
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        for (const key of ["embedded_pages", "pages_embedded", "embedded"]) {
          const val = parsed[key];
          if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
            return Math.floor(val);
          }
        }
      } catch {
        // fall through to text parsing
      }
    }
  }
  const match =
    out.match(/\b(\d+)\s+pages?\s+embedded\b/i) ??
    out.match(/\bembedded\s+(\d+)\s+pages?\b/i) ??
    out.match(/\bembedded=(\d+)\b/i);
  return match ? parseInt(match[1], 10) : null;
}

export type EmbedOutputOutcome =
  | { kind: "ok" }
  | { kind: "locked" }
  | { kind: "warn"; reason: string };

export function classifyEmbedOutcome(
  out: string,
  embeddedCount: number | null = parseEmbeddedCount(out),
): EmbedOutputOutcome {
  if (
    /\balready running\b/i.test(out) ||
    /\b(?:database|db|engine|pglite|write|cycle|embed)\s+(?:is\s+)?locked\b/i.test(out) ||
    /\(locked\)/i.test(out) ||
    /^Skipped:[^\n]*(?:lock|already running)/im.test(out)
  ) {
    return { kind: "locked" };
  }
  if (/confirmation_required/i.test(out)) {
    return { kind: "warn", reason: "confirmation_required (upgrade gbrain or pass --yes)" };
  }
  if (embeddedCount === null || embeddedCount === 0) {
    const keyLine = out
      .split("\n")
      .map((l) => l.trim())
      .find(
        (l) =>
          /requires\s+\S*_API_KEY/i.test(l) ||
          /missing\s+[^\n]*api[_ ]?key/i.test(l) ||
          /no\s+embedding\s+(?:provider|api)?\s*key/i.test(l) ||
          /embed(?:ding)?\s+phase\s+failed/i.test(l),
      );
    if (keyLine) {
      return { kind: "warn", reason: sanitizeEmbedReason(keyLine) || "embedding phase failed" };
    }
  }
  return { kind: "ok" };
}

export function sanitizeEmbedReason(raw: string): string {
  const collapsed = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const scrubbed = collapsed
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:api[_-]?key|token|secret|key|auth|password|access_token)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/((?:authorization|x-api-key|api-key)\s*[:=]\s*(?:bearer\s+|basic\s+)?)[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/\b(Bearer\s+)\S+/gi, "$1[REDACTED]");
  const redacted = redactFindingSpans(scrubbed);
  if (redacted === null) return "[redacted provider error]";
  return redacted.slice(0, 240);
}

function summarizeEmbedError(stderrTail: string, stdoutTail: string): string {
  const combined = [stderrTail, stdoutTail].filter(Boolean).join("\n");
  const lines = combined.split("\n").map((l) => l.trim()).filter(Boolean);
  const prioritized = lines.find((l) => /API_KEY|error|failed|unavailable/i.test(l));
  return sanitizeEmbedReason(prioritized ?? lines[lines.length - 1] ?? "");
}

/**
 * Run incremental `gbrain embed --stale --yes` when `--embed` is enabled and
 * the sync run wrote/updated >0 pages. Always fail-soft/non-fatal: missing
 * gbrain, missing embedding API keys, lock contention, or non-zero exits
 * surface as SKIP/WARN without failing the sync or losing synced pages.
 */
export async function runEmbed(
  args: CliArgs,
  pagesWritten: number,
  opts: { timeoutMs?: number; killGraceMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<StageResult> {
  const t0 = Date.now();
  const gate = decideEmbed(args, pagesWritten);
  if (!gate.run) {
    if (gate.reason === "disabled") {
      return {
        name: "embed",
        ran: false,
        ok: true,
        duration_ms: 0,
        summary: "skipped (--embed not enabled)",
        embed_detail: { status: "skipped-disabled", scope: "corpus-wide-stale", pages_written: Math.max(0, Math.floor(Number.isFinite(pagesWritten) ? pagesWritten : 0)) },
      };
    }
    if (gate.reason === "dry-run") {
      return {
        name: "embed",
        ran: false,
        ok: true,
        duration_ms: 0,
        summary: "would: gbrain embed --stale --yes (corpus-wide stale pages, if sync writes/updates >0 pages)",
        embed_detail: { status: "dry-run", scope: "corpus-wide-stale", pages_written: 0 },
      };
    }
    return {
      name: "embed",
      ran: false,
      ok: true,
      duration_ms: 0,
      summary: "skipped (0 pages written/updated)",
      embed_detail: { status: "skipped-no-changes", scope: "corpus-wide-stale", pages_written: 0 },
    };
  }

  const localStatus = localEngineStatus({ noCache: false });
  if (localStatus === "timeout") {
    warnProbeTimeout("embed");
  } else if (localStatus !== "ok") {
    const skipped = skipStageForLocalStatus("embed", localStatus, t0);
    return {
      ...skipped,
      embed_detail: {
        status: "skipped-unavailable",
        scope: "corpus-wide-stale",
        pages_written: gate.pagesWritten,
        reason: localStatus,
      },
    };
  }

  const gbrainEnv = buildGbrainEnv({ baseEnv: opts.env, announce: !args.quiet });
  const embedTimeoutMs =
    opts.timeoutMs ??
    resolveStageTimeoutMs(
      process.env.GSTACK_SYNC_EMBED_TIMEOUT_MS,
      "GSTACK_SYNC_EMBED_TIMEOUT_MS",
      DEFAULT_EMBED_TIMEOUT_MS,
    );

  // Fail-closed egress receipt before embedding: hosted embedding providers
  // receive page content even when gbrain itself runs on local PGLite.
  try {
    writeReceipt({
      sink: "gbrain-sync",
      host: "gbrain-embed (user-configured embedding provider)",
      payloadClass: `stale-page-embeddings scope=corpus-wide trigger_pages_written=${gate.pagesWritten} (all stale pages in gbrain db; sent by gbrain subprocess)`,
      bytes: 0,
      sha256: null,
      consent: "explicit --embed flag (corpus-wide stale embed) + gbrain embedding provider config",
    });
  } catch (err) {
    const reason =
      sanitizeEmbedReason(`EGRESS_RECEIPT_FAILED: ${err instanceof Error ? err.message : String(err)}`) ||
      "EGRESS_RECEIPT_FAILED";
    return {
      name: "embed",
      ran: true,
      ok: true,
      warn: true,
      duration_ms: Date.now() - t0,
      summary: `${reason} — gbrain embed --stale --yes skipped; synced pages preserved (keyword-searchable until embedded)`,
      embed_detail: {
        status: "failed",
        scope: "corpus-wide-stale",
        pages_written: gate.pagesWritten,
        exit_code: null,
        reason,
      },
    };
  }

  if (!args.quiet) {
    process.stderr.write(
      `[sync:embed] running gbrain embed --stale --yes (corpus-wide stale pages; triggered by ${gate.pagesWritten} synced page${gate.pagesWritten === 1 ? "" : "s"})...\n`,
    );
  }

  const run = await runGbrainCaptured(["embed", "--stale", "--yes"], {
    quiet: args.quiet,
    timeoutMs: embedTimeoutMs,
    killGraceMs: opts.killGraceMs,
    env: gbrainEnv,
  });

  const out = [run.stdoutTail, run.stderrTail].filter(Boolean).join("\n");

  if (run.spawnError) {
    const safeSpawnError = sanitizeEmbedReason(run.spawnError) || "spawn failed";
    return {
      name: "embed",
      ran: true,
      ok: true,
      warn: true,
      duration_ms: Date.now() - t0,
      summary: `gbrain embed --stale --yes failed to start (${safeSpawnError}); synced pages preserved (keyword-searchable until embedded)`,
      embed_detail: {
        status: "failed",
        scope: "corpus-wide-stale",
        pages_written: gate.pagesWritten,
        exit_code: null,
        reason: safeSpawnError,
      },
    };
  }

  if (run.timedOut) {
    return {
      name: "embed",
      ran: true,
      ok: true,
      warn: true,
      duration_ms: Date.now() - t0,
      summary: "gbrain embed --stale --yes timed out; synced pages preserved (keyword-searchable until embedded)",
      embed_detail: {
        status: "failed",
        scope: "corpus-wide-stale",
        pages_written: gate.pagesWritten,
        exit_code: null,
        reason: "timeout",
      },
    };
  }

  if (run.status !== 0) {
    const detail = summarizeEmbedError(run.stderrTail, run.stdoutTail);
    const reason = detail || (run.status === null ? "killed by signal" : `exit ${run.status}`);
    const exitLabel = run.status === null ? "null (killed by signal)" : String(run.status);
    return {
      name: "embed",
      ran: true,
      ok: true,
      warn: true,
      duration_ms: Date.now() - t0,
      summary: `gbrain embed --stale --yes exited ${exitLabel}${detail ? ` (${detail})` : ""}; synced pages preserved (keyword-searchable until embedded)`,
      embed_detail: {
        status: "failed",
        scope: "corpus-wide-stale",
        pages_written: gate.pagesWritten,
        exit_code: run.status,
        reason,
      },
    };
  }

  const embeddedPages = parseEmbeddedCount(out);
  const outcome = classifyEmbedOutcome(out, embeddedPages);
  if (outcome.kind === "locked") {
    return {
      name: "embed",
      ran: false,
      ok: true,
      duration_ms: Date.now() - t0,
      summary: "skipped — another gbrain operation holds the lock; synced pages preserved (keyword-searchable until embedded)",
      embed_detail: {
        status: "skipped-locked",
        scope: "corpus-wide-stale",
        pages_written: gate.pagesWritten,
        reason: "locked",
      },
    };
  }

  if (outcome.kind === "warn") {
    return {
      name: "embed",
      ran: true,
      ok: true,
      warn: true,
      duration_ms: Date.now() - t0,
      summary: `gbrain embed --stale --yes did not embed (${outcome.reason}); synced pages preserved (keyword-searchable until embedded)`,
      embed_detail: {
        status: "warn",
        scope: "corpus-wide-stale",
        pages_written: gate.pagesWritten,
        embedded_pages: 0,
        reason: outcome.reason,
      },
    };
  }

  const countText =
    embeddedPages !== null
      ? `embedded ${embeddedPages} stale page${embeddedPages === 1 ? "" : "s"}`
      : "embedded stale pages";
  return {
    name: "embed",
    ran: true,
    ok: true,
    duration_ms: Date.now() - t0,
    summary: `${countText} (${gate.pagesWritten} synced)`,
    embed_detail: {
      status: "ok",
      scope: "corpus-wide-stale",
      pages_written: gate.pagesWritten,
      embedded_pages: embeddedPages,
    },
  };
}

/**
 * Decide whether the dream (call-graph build) cycle should run. PURE so the
 * gate matrix is unit-testable without spawning a real ~35-min dream.
 *
 *   - explicit --dream → always run (force), regardless of cycle state / --no-code.
 *   - --full → run ONLY when the call graph was never built (cycle === "never"),
 *     and only when not opted out via --no-dream / --no-code. "completed" skips
 *     (edges already built); "unknown" skips (a flaky doctor must not trigger a
 *     surprise 35-min cycle — see gbrain-doctor-overstrict).
 *   - everything else → skip.
 *
 * `cycle` is only consulted on the --full auto path; pass null when forcing.
 */
export function shouldRunDream(args: CliArgs, cycle: CycleStatus | null): boolean {
  if (args.dream) return true;
  if (args.mode === "full" && !args.noDream && !args.noCode) {
    return cycle === "never";
  }
  return false;
}

/**
 * Run `gbrain dream` — the brain-global maintenance cycle whose
 * resolve_symbol_edges phase builds the call graph. Runs LOCK-FREE (called
 * after the sync lock releases) so it never freezes sibling worktrees; the
 * `.dream-in-progress` marker dedupes concurrent dreams instead.
 *
 * Returns a StageResult (never throws). SKIP (ran:false, ok:true) for: dry-run
 * preview, local engine not ok, or a fresh marker present. ERR (ran:true,
 * ok:false) for: non-zero/timeout exit, or a spawn-setup failure (missing
 * binary / malformed env) — a broken install must be visible, not disguised as
 * optional maintenance.
 */
/**
 * A7: detected, not assumed. gbrain validates --phase values while parsing,
 * before --help prints, so a gbrain without the phase exits non-zero and one
 * without --phase prints help that never mentions it.
 */
export function gbrainSupportsSymbolEdgePhase(env: NodeJS.ProcessEnv = process.env): boolean {
  const r = spawnGbrain(["dream", "--phase", "resolve_symbol_edges", "--help"], { baseEnv: env, timeout: 15_000 });
  return r.status === 0 && /--phase\b/.test(`${r.stdout || ""}${r.stderr || ""}`);
}

export async function runDream(args: CliArgs): Promise<StageResult> {
  const t0 = Date.now();

  if (args.mode === "dry-run") {
    const root = repoRoot();
    const sourceId = root ? readPinnedSourceId(root) ?? deriveCodeSourceId(root) : null;
    return {
      name: "dream",
      ran: false,
      ok: true,
      duration_ms: 0,
      summary: sourceId
        ? `would: gbrain dream --source ${sourceId} --phase resolve_symbol_edges  (build this source's call graph; skipped if gbrain cannot scope the phase)`
        : "would: gbrain dream --phase resolve_symbol_edges  (call-graph build; skipped if gbrain cannot scope the phase)",
    };
  }

  const gbrainEnv = buildGbrainEnv({ announce: !args.quiet });
  const localStatus = localEngineStatus({ noCache: false });
  if (localStatus === "timeout") {
    warnProbeTimeout("dream"); // #1964: slow-but-healthy — proceed
  } else if (localStatus !== "ok") {
    return skipStageForLocalStatus("dream", localStatus, t0);
  }

  // Dedupe concurrent dreams across worktrees (lock-free path).
  if (!acquireDreamMarker()) {
    const pid = dreamMarkerPid();
    return {
      name: "dream",
      ran: false,
      ok: true,
      duration_ms: Date.now() - t0,
      summary: `dream already running${pid !== null ? ` (pid ${pid})` : ""} — skipped`,
    };
  }

  try {
    const dreamTimeoutMs = resolveStageTimeoutMs(
      process.env.GSTACK_SYNC_DREAM_TIMEOUT_MS,
      "GSTACK_SYNC_DREAM_TIMEOUT_MS",
      DEFAULT_DREAM_TIMEOUT_MS,
    );

    // Scope the cycle to THIS worktree's code source: `gbrain dream --source <id>`.
    // Verified empirically (not just from `gbrain --help`): plain `gbrain dream`
    // cycles the brain's default source and never runs the source-scoped `extract`
    // phase for our code source, so the call graph for the pinned source stays
    // empty. `gbrain dream --source <id>` runs the per-source cycle (the form
    // `gbrain doctor` recommends for stale sources) and is what actually populates
    // code-callers/code-callees for this worktree. Falls back to plain `dream`
    // only when we can't derive the source id (not in a git repo).
    const root = repoRoot();
    if (root && !existingPinnedSourceId(root, gbrainEnv)) {
      const coveringAncestor = findCoveringAncestorSource(root, gbrainEnv);
      if (coveringAncestor) {
        return {
          name: "dream",
          ran: false,
          ok: true,
          duration_ms: Date.now() - t0,
          summary: `skipped — covered by ancestor source ${coveringAncestor.id} (${coveringAncestor.local_path}); run --dream from ${coveringAncestor.local_path}`,
        };
      }
    }
    const sourceId = root ? resolveCodeSourceId(root, gbrainEnv) : null;
    // A7 (#2783): the call graph needs only the resolve_symbol_edges phase. A
    // full `gbrain dream` runs every maintenance phase, LLM ones included
    // (~35 min). Scope it when the installed gbrain can; never fall back to
    // the full cycle on its own.
    if (!gbrainSupportsSymbolEdgePhase()) {
      return {
        name: "dream",
        ran: false,
        ok: true,
        duration_ms: Date.now() - t0,
        summary:
          "skipped — the installed gbrain cannot run only the resolve_symbol_edges phase, and the full dream cycle " +
          `costs about 35 minutes (LLM phases). Upgrade with gstack-gbrain-install, or run it yourself: gbrain dream${sourceId ? ` --source ${sourceId}` : ""}`,
      };
    }
    const dreamArgs = sourceId
      ? ["dream", "--source", sourceId, "--phase", "resolve_symbol_edges"]
      : ["dream", "--phase", "resolve_symbol_edges"];

    // spawnGbrain seeds DATABASE_URL from gbrain's config via buildGbrainEnv.
    //
    // We CAPTURE output (pipe) rather than inherit because `gbrain dream` exits 0
    // even when it SKIPS the cycle — when another cycle already holds gbrain's own
    // DB lock (e.g. a running `gbrain autopilot`), it prints "Skipped: another
    // cycle is already running. (locked)" and exits 0. Trusting the exit code
    // alone would falsely report "call graph built". Trade-off: no live streaming
    // for a long cycle; we echo the captured output afterward instead.
    if (!args.quiet) {
      process.stderr.write("[dream] running gbrain cycle (call-graph build; this can take a few minutes)...\n");
    }
    let result: ReturnType<typeof spawnGbrain>;
    try {
      result = spawnGbrain(dreamArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: dreamTimeoutMs,
        baseEnv: process.env,
        announce: !args.quiet,
      });
    } catch (err) {
      // Spawn-setup failure (missing binary, bad env): ERR, not a benign skip.
      return {
        name: "dream",
        ran: true,
        ok: false,
        duration_ms: Date.now() - t0,
        summary: `gbrain dream failed to start: ${(err as Error).message}`,
      };
    }

    if (result.error) {
      const e = result.error as NodeJS.ErrnoException;
      const why = e.code === "ENOENT" ? "gbrain not on PATH" : e.message;
      return {
        name: "dream",
        ran: true,
        ok: false,
        duration_ms: Date.now() - t0,
        summary: `gbrain dream failed to start: ${why}`,
      };
    }

    const out = `${result.stdout || ""}${result.stderr || ""}`;
    if (!args.quiet && out.trim()) {
      process.stderr.write(out.endsWith("\n") ? out : `${out}\n`);
    }

    if (result.status !== 0) {
      return {
        name: "dream",
        ran: true,
        ok: false,
        duration_ms: Date.now() - t0,
        summary: `gbrain dream exited ${result.status === null ? "null (killed by signal / timeout)" : result.status}`,
      };
    }

    // Exit 0 but the cycle was SKIPPED because gbrain's own lock is held by
    // another cycle (typically `gbrain autopilot`). Report SKIP, not "built" —
    // the graph builds on that other cycle, not this invocation.
    if (/already running|\block(?:ed)?\b|Skipped:/i.test(out)) {
      return {
        name: "dream",
        ran: false,
        ok: true,
        duration_ms: Date.now() - t0,
        summary: "skipped — a gbrain cycle is already running (e.g. autopilot); the call graph builds on that cycle",
      };
    }

    // Exit 0 and the cycle actually ran. Parse the cycle's OWN output to report
    // the truth, not a flat "built": `gbrain dream` exits 0 even when the call
    // graph could not be built, and a misleading "built" turns a multi-minute
    // no-op into a silent dead end. gbrain only surfaces these conditions in the
    // cycle log (there is no pre-flight pack-capability query as of 0.41.x), so
    // string-matching the log is the available signal; an unrecognized log
    // degrades to the generic success summary below.
    const dreamWarn = classifyDreamOutcome(out);
    if (dreamWarn) {
      return {
        name: "dream",
        ran: true,
        ok: true,
        warn: true,
        duration_ms: Date.now() - t0,
        summary: dreamWarn,
      };
    }

    const edges = parseResolvedEdges(out);
    return {
      name: "dream",
      ran: true,
      ok: true,
      duration_ms: Date.now() - t0,
      summary:
        edges !== null
          ? `call graph built (${edges} edge${edges === 1 ? "" : "s"} resolved)`
          : "call graph built (resolve_symbol_edges complete)",
    };
  } finally {
    releaseDreamMarker();
  }
}

/**
 * Parse `<n>` from a `resolve_symbol_edges ... resolved <n>` cycle-log line.
 * Returns null when the line is absent (older gbrain / different pack). The
 * `[^\n]*?` is newline-bounded so it matches the `✓ resolve_symbol_edges ...`
 * summary line, not the bracketed `[cycle.resolve_symbol_edges] start` markers.
 */
export function parseResolvedEdges(out: string): number | null {
  const m = out.match(/resolve_symbol_edges\b[^\n]*?\bresolved\s+(\d+)/i);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Inspect a completed (exit-0) `gbrain dream` log and return a WARN summary when
 * the cycle ran but could not actually build the call graph. Returns null on the
 * happy path (caller emits the normal "call graph built" summary). Order matters:
 * the pack-capability gap is the most actionable, so it wins over a 0-edge count
 * (both appear together when the pack lacks the code-symbol phase).
 */
export function classifyDreamOutcome(out: string): string | null {
  // The active schema pack doesn't declare the code-symbol extraction phase, so
  // no symbols are extracted and resolve_symbol_edges has nothing to match.
  // #2341: anchor the match to a GRAPH phase. The bare phrase false-positived
  // on every base-pack brain — gbrain's only emitters of "active pack does not
  // declare this phase" are the CONTENT phases (extract_atoms,
  // synthesize_concepts), which base packs legitimately skip while
  // resolve_symbol_edges still runs and builds the graph. Matching the bare
  // phrase sent users pack-churning ("switch schema packs") for nothing and
  // masked real graph bugs behind a wrong diagnosis.
  if (/(resolve_symbol_edges|extract_code_symbols)[^\n]*does not declare/i.test(out)) {
    return (
      "dream ran, but this source's schema pack does not extract code symbols, " +
      "so the call graph stays empty. Switch this source to a code-aware schema " +
      "pack (`gbrain schema use <pack>`) to enable code-callers/code-callees."
    );
  }
  // The embed phase failed for a missing key; symbols can't index without it.
  if (/embed phase failed/i.test(out) || /requires\s+\S*_API_KEY/i.test(out)) {
    return (
      "dream ran, but the embed phase failed (missing embedding API key), so " +
      "symbols won't index. Ensure the embedding provider's key is set for the " +
      "gbrain process, then re-run /sync-gbrain --dream."
    );
  }
  // Cycle ran and embedded fine, but matched zero call-graph edges.
  if (parseResolvedEdges(out) === 0) {
    return "dream ran but resolved 0 call-graph edges (no code symbols matched for this source yet).";
  }
  return null;
}

// ── State file ─────────────────────────────────────────────────────────────

interface SyncState {
  schema_version: 1;
  last_writer: string;
  last_sync?: string;
  last_full_sync?: string;
  last_stages?: StageResult[];
  /** A6: gstack code sources whose path was missing, with consecutive-miss counts. */
  unavailable_sources?: Record<string, UnavailableSource>;
  /** A6: what this machine knew about each code source it synced (ownership proof). */
  code_sources?: Record<string, CodeSourceRecord>;
  /** Notes in code projects: the sources and Git folders that need no second look, what the person was told once, and where notes can go (lib/note-source reads it). */
  notes_check?: { pages?: string[]; history?: string[]; told?: string[]; settings?: string[]; places?: string[] };
}

function loadSyncState(): SyncState {
  if (!existsSync(STATE_PATH)) {
    return { schema_version: 1, last_writer: "gstack-gbrain-sync" };
  }
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf-8")) as SyncState;
    if (raw.schema_version === 1) return raw;
  } catch {
    // fall through
  }
  return { schema_version: 1, last_writer: "gstack-gbrain-sync" };
}

/**
 * Atomic state file write per /plan-eng-review D1: write tmp file then rename.
 * rename(2) is atomic on POSIX filesystems.
 */
function saveSyncState(state: SyncState): void {
  try {
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    const tmp = `${STATE_PATH}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
    renameSync(tmp, STATE_PATH);
  } catch {
    // non-fatal
  }
}

/**
 * Persist the dream stage result with read-modify-write semantics.
 *
 * Dream runs AFTER the sync lock releases, so a sibling worktree may have
 * written newer state in the meantime. Overwriting the whole file with our
 * pre-dream snapshot + dream result would clobber that sibling's sync. Instead
 * re-read the CURRENT state, replace only the `dream` entry in last_stages, and
 * atomic-rename. (Atomic rename alone isn't race-safe; the re-read + targeted
 * merge is what prevents the clobber.)
 */
function mergeStageIntoState(stageName: string, stage: StageResult): void {
  const fresh = loadSyncState();
  const others = (fresh.last_stages || []).filter((s) => s.name !== stageName);
  fresh.last_stages = [...others, stage];
  fresh.last_sync = new Date().toISOString();
  saveSyncState(fresh);
}

function mergeDreamIntoState(dream: StageResult): void {
  mergeStageIntoState("dream", dream);
}

// ── Output ─────────────────────────────────────────────────────────────────

export function formatStage(s: StageResult): string {
  const status = !s.ran ? "SKIP" : !s.ok ? "ERR" : s.warn ? "WARN" : "OK";
  const dur = s.duration_ms > 0 ? ` (${(s.duration_ms / 1000).toFixed(1)}s)` : "";
  return `  ${status.padEnd(5)} ${s.name.padEnd(12)} ${s.summary}${dur}`;
}

// ── Main ───────────────────────────────────────────────────────────────────

// ── Gone worktree sources (A6, #2688) ──────────────────────────────────────

function gitCommonDir(root: string): string | null {
  const r = spawnSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf-8", timeout: 5000 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function currentCodeSourceRecord(): CodeSourceRecord | null {
  const root = repoRoot();
  return root ? { path: root, remote: canonicalizeRemote(originUrl()), git_common_dir: gitCommonDir(root) } : null;
}

/** Remember which repository a synced code source belongs to (the prune ownership proof). */
function recordCodeSource(state: SyncState, stages: StageResult[]): void {
  const code = stages.find((s) => s.name === "code" && s.ran && s.ok);
  const id = code?.detail?.source_id;
  const record = currentCodeSourceRecord();
  if (!id || !record || code?.detail?.source_path !== record.path) return;
  (state.code_sources ??= {})[id] = record;
}

/**
 * Count consecutive syncs that find a gstack code source's path missing, and
 * say so once per source. gstack never removes such a source on its own.
 */
function trackGoneSources(state: SyncState, quiet: boolean): void {
  const raw = execGbrainJson(["sources", "list", "--json"], { timeout: 10_000 });
  if (raw === null) return;
  const { next, newlyUnavailable } = trackUnavailableSources(parseSourcesList(raw), state.unavailable_sources ?? {}, existsSync, new Date().toISOString());
  state.unavailable_sources = next;
  for (const id of newlyUnavailable) {
    console.error(
      `[gbrain-sync] gbrain source ${id}: path unavailable (${next[id].path}); gstack skips it. ` +
        `If that worktree was deleted, review removal with: gstack-gbrain-sync --prune-gone-worktrees --dry-run`,
    );
  }
  if (!quiet && newlyUnavailable.length === 0 && Object.keys(next).length > 0) {
    console.error(`[gbrain-sync] ${Object.keys(next).length} gbrain source(s) still have an unavailable path (see --prune-gone-worktrees --dry-run)`);
  }
}

function readableDir(p: string): boolean {
  try {
    readdirSync(p);
    return true;
  } catch {
    return false;
  }
}

function worktreeListed(gitDir: string, path: string): boolean | null {
  const r = spawnSync("git", [`--git-dir=${gitDir}`, "worktree", "list", "--porcelain"], { encoding: "utf-8", timeout: 10_000 });
  if (r.status !== 0) return null;
  return r.stdout.split("\n").some((line) => line === `worktree ${path}`);
}

/**
 * `--prune-gone-worktrees`: remove gstack code sources whose worktree is
 * provably gone (lib/gbrain-sources.ts decidePrune). Prints the plan first;
 * with --dry-run that is all it does. Each removal re-checks the path right
 * before removing and is logged to ~/.gstack/.gbrain-prune.log.
 */
function pruneGoneWorktrees(dryRun: boolean): number {
  const raw = execGbrainJson(["sources", "list", "--json"], { timeout: 10_000 });
  if (raw === null) {
    console.error("[prune] gbrain sources list failed; nothing removed. Fix: run /setup-gbrain, then retry.");
    return 1;
  }
  if (!dryRun && !acquireLock()) {
    console.error(`[prune] another /sync-gbrain is running (lock at ${LOCK_PATH}); nothing removed.`);
    return 2;
  }
  try {
    const state = loadSyncState();
    const ctx = {
      unavailable: state.unavailable_sources ?? {},
      records: state.code_sources ?? {},
      current: currentCodeSourceRecord(),
      deriveId: deriveCodeSourceId,
      exists: existsSync,
      readableDir,
      worktreeListed,
    };
    const rows = parseSourcesList(raw).filter((r) => r.id?.startsWith("gstack-code-") && r.local_path && !existsSync(r.local_path));
    if (rows.length === 0) {
      console.log("[prune] no gstack code source has a missing path; nothing to do.");
      return 0;
    }
    const plan = rows.map((r) => ({ id: r.id!, path: r.local_path!, ...decidePrune(r.id!, r.local_path!, ctx) }));
    for (const p of plan) console.log(`[prune]${dryRun ? " (dry run)" : ""} ${p.remove ? "would remove" : "keep"} ${p.id} (${p.path}): ${p.reason}`);
    if (dryRun) return 0;
    let failed = 0;
    for (const p of plan.filter((x) => x.remove)) {
      if (existsSync(p.path)) {
        console.log(`[prune] keep ${p.id}: ${p.path} exists again`);
        continue;
      }
      const r = safeSourcesRemove(p.id);
      const line = `${new Date().toISOString()} ${r.removed ? "removed" : "not removed"} ${p.id} ${p.path}: ${r.removed ? p.reason : r.reason}`;
      console.log(`[prune] ${line}`);
      try {
        appendFileSync(join(GSTACK_HOME, ".gbrain-prune.log"), line + "\n");
      } catch {}
      if (r.removed) {
        delete state.unavailable_sources?.[p.id];
        delete state.code_sources?.[p.id];
      } else failed++;
    }
    saveSyncState(state);
    return failed > 0 ? 1 : 0;
  } finally {
    if (!dryRun) releaseLock();
  }
}

// ── Private notes in code projects ─────────────────────────────────────────

function checkNotes(state: SyncState, skipPages: string[] = [], skipHistory: string[] = []): NoteCheck {
  const engine = localEngineStatus({ noCache: false });
  const root = repoRoot();
  return findNotesInProjects({
    env: buildGbrainEnv({ announce: false }),
    brain: engine === "ok" || engine === "timeout" ? "ask" : engine === "no-cli" || engine === "missing-config" || engine === "thin-client" ? "none" : "unavailable",
    saved: loadStateFile(join(GSTACK_HOME, ".transcript-ingest-state.json")).state,
    folders: [
      ...Object.entries(state.code_sources ?? {}).filter(([id, r]) => id.startsWith("gstack-code-") || isCodeProject(r.path)).map(([, r]) => r.path),
      ...(root && isCodeProject(root) ? [root] : []),
    ],
    skipPages,
    skipHistory,
  });
}

/**
 * After the other stages: did a note end up in a code project, now or with an
 * older gstack? The first look at a project also lists its pages in the brain
 * and reads its Git history; later ones read the files, and the pages of the
 * source just synced.
 */
function runNoteCheck(state: SyncState, stages: StageResult[]): StageResult {
  const t0 = Date.now();
  const saved = state.notes_check ?? {};
  const source = stages.find((s) => s.name === "code")?.detail?.source_id;
  const wrote = (stages.find((s) => s.name === "memory")?.pages_written ?? 0) > 0;
  const check = checkNotes(state, (saved.pages ?? []).filter((id) => !(wrote && id === source)), saved.history);
  // Told once: what is only in the history, pages somebody may have saved there on purpose, and what an older gbrain can't answer.
  const told = new Set(saved.told ?? []);
  const isNew = (key: string) => !told.has(key) && !!told.add(key);
  check.past = check.past.filter((p) => isNew(`${p.folder}:${p.path}`));
  check.notes = check.notes.filter((n) => n.kind !== "put" || isNew(`${n.folder}:${n.slug}`));
  check.unchecked = check.unchecked.filter((u) => !u.lasting || isNew(u.what));
  state.notes_check = {
    pages: [...new Set([...(saved.pages ?? []), ...check.pagesDone])],
    history: [...new Set([...(saved.history ?? []), ...check.historyDone])],
    told: [...told],
    settings: check.asked ? check.settings : saved.settings,
    places: check.asked ? check.places : saved.places,
  };
  const level = noteLevel(check);
  if (level !== "clean") console.error(["", ...describeNotes(check, 10), ""].join("\n"));
  return {
    name: "notes",
    ran: true,
    ok: level !== "error",
    ...(level === "warn" ? { warn: true } : {}),
    duration_ms: Date.now() - t0,
    summary: noteSummary(check) + (level === "clean" ? "" : ` (see above; again with: ${CHECK_NOTES})`),
  };
}

async function main(): Promise<void> {
  const args = parseArgs();
  if (args.checkNotes) {
    const check = checkNotes(loadSyncState());
    console.log([noteSummary(check), ...describeNotes(check)].join("\n"));
    process.exit(noteLevel(check) === "clean" ? 0 : 1);
  }
  if (args.pruneGone) process.exit(pruneGoneWorktrees(args.mode === "dry-run"));
  if (args.artifactsSyncOnly) {
    const out = syncArtifactsSourceIfNeeded({ status: "ok" }, process.env, args.allowReclone);
    if (!out.ok) {
      if (!args.quiet) console.error(`[gbrain-sync] ${out.summary}`);
      process.exit(1);
    }
    process.exit(0);
  }
  // Read once at sync start: a config change made while the sync runs never
  // adds transcripts to this run.
  const consent = args.noMemory ? null : readTranscriptConsent();

  if (!args.quiet) {
    const engine = detectEngineTier();
    console.error(`[gbrain-sync] mode=${args.mode} engine=${engine.engine}`);
  }

  // Acquire lock (skip on dry-run since dry-run never writes).
  const needsLock = args.mode !== "dry-run";
  let haveLock = false;
  if (needsLock) {
    haveLock = acquireLock();
    if (!haveLock) {
      console.error(
        `[gbrain-sync] another /sync-gbrain is running (lock at ${LOCK_PATH}). ` +
        `If that process died, the lock auto-clears after 5 min, or remove it manually.`
      );
      process.exit(2);
    }
  }

  const cleanup = () => {
    if (haveLock) {
      releaseLock();
      haveLock = false;
    }
  };
  process.on("SIGINT", () => { terminateActiveAsyncGbrainChild(); cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { terminateActiveAsyncGbrainChild(); cleanup(); process.exit(143); });

  let exitCode = 0;
  let pagesWritten = 0;
  const stages: StageResult[] = [];
  try {
    const state = loadSyncState();

    if (!args.noCode) {
      stages.push(await withErrorContext("sync:code", () => runCodeImport(args, state), "gstack-gbrain-sync"));
    }
    if (!args.noMemory) {
      stages.push(await withErrorContext("sync:memory", () => runMemoryIngest(args, state, consent!), "gstack-gbrain-sync"));
    }
    if (!args.noBrainSync) {
      stages.push(await withErrorContext("sync:brain-sync", () => runBrainSyncPush(args), "gstack-gbrain-sync"));
    }

    pagesWritten = countSyncedPagesWritten(stages);

    if (args.mode !== "dry-run") {
      state.last_sync = new Date().toISOString();
      if (args.mode === "full") state.last_full_sync = state.last_sync;
      state.last_stages = stages;
      recordCodeSource(state, stages);
      if (stages.length > 0) {
        stages.push(await withErrorContext("sync:notes", () => runNoteCheck(state, stages), "gstack-gbrain-sync").catch((err: unknown): StageResult => (
          { name: "notes", ran: true, ok: false, duration_ms: 0, summary: `the check for private notes in code projects failed: ${err instanceof Error ? err.message : err}` }
        )));
      }
      trackGoneSources(state, args.quiet);
      saveSyncState(state);
    }

    const anyError = stages.some((s) => s.ran && !s.ok);
    exitCode = anyError ? 1 : 0;
  } finally {
    // Release the sync lock BEFORE optional embed and dream. Both can outlast
    // STALE_LOCK_MS (5 min); running them lock-free and persisting their stage
    // rows via read-modify-write avoids blocking sibling worktrees and avoids
    // clobbering state written by another worktree's sync.
    cleanup();
  }

  // ── Incremental embed — LOCK-FREE, after sync state commits and lock releases ─
  let embedStage: StageResult | null = null;
  if (args.embed) {
    embedStage = await withErrorContext("sync:embed", () => runEmbed(args, pagesWritten), "gstack-gbrain-sync");
    if (args.mode !== "dry-run") {
      mergeStageIntoState("embed", embedStage);
    }
  }

  // ── Dream (call-graph build) — LOCK-FREE, after the sync lock releases ─────
  let dreamStage: StageResult | null = null;
  if (args.mode === "dry-run") {
    // Preview only; never probes doctor or spawns. `--dry-run` and `--full` are
    // mutually exclusive modes (last one wins in parseArgs), so the only dream
    // preview that applies to a dry-run is the explicit --dream force.
    if (args.dream) {
      dreamStage = await runDream(args);
    }
  } else {
    // Resolve cycle state only on the --full auto path (perf: the steady-state
    // incremental sync never pays a doctor subprocess). Explicit --dream forces.
    let cycle: CycleStatus | null = null;
    let cycleWhy = "not in a git repo";
    const codeCoveredByAncestor = stages.find((s) => s.name === "code")?.detail?.covering_source_id;
    if (!args.dream && args.mode === "full" && !args.noDream && !args.noCode && !codeCoveredByAncestor) {
      const root = repoRoot();
      const gbrainEnv = buildGbrainEnv({ announce: !args.quiet });
      const read = root ? readCycleStatus(resolveCodeSourceId(root, gbrainEnv), gbrainEnv) : { status: "unknown" as const };
      cycle = read.status;
      cycleWhy = read.why ?? "gbrain doctor did not say whether this source cycled";
    }
    if (shouldRunDream(args, cycle)) {
      dreamStage = await runDream(args);
      mergeDreamIntoState(dreamStage);
      if (dreamStage.ran && !dreamStage.ok) exitCode = 1;
    } else if (cycle === "unknown") {
      // --full wanted to auto-build but doctor couldn't confirm the graph state.
      // Surface a WARN-style SKIP so the user knows to run --dream if needed,
      // rather than silently doing nothing (a flaky doctor must not trigger a
      // surprise 35-min run — gbrain-doctor-overstrict).
      dreamStage = {
        name: "dream",
        ran: false,
        ok: true,
        duration_ms: 0,
        summary: `call-graph state unknown (${cycleWhy}) — run /sync-gbrain --dream if code-callers returns 0`,
      };
    }
  }

  if (!args.quiet || args.mode === "dry-run") {
    const allStages = [...stages, ...(embedStage ? [embedStage] : []), ...(dreamStage ? [dreamStage] : [])];
    console.log(`\ngstack-gbrain-sync (${args.mode}):`);
    for (const s of allStages) console.log(formatStage(s));
    const okCount = allStages.filter((s) => s.ok).length;
    const errCount = allStages.filter((s) => !s.ok && s.ran).length;
    console.log(`\n  ${okCount} ok, ${errCount} error, ${allStages.length - okCount - errCount} skipped`);
    const gone = Object.keys(loadSyncState().unavailable_sources ?? {}).length;
    if (gone > 0) {
      console.log(`  ${gone} gbrain source(s) have an unavailable path; review with: gstack-gbrain-sync --prune-gone-worktrees --dry-run`);
    }
  }

  process.exit(exitCode);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`gstack-gbrain-sync fatal: ${err instanceof Error ? err.message : String(err)}`);
    releaseLock();
    process.exit(1);
  });
}
