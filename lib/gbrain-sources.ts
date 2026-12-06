/**
 * gbrain-sources — TypeScript helper for idempotent gbrain federated source registration.
 *
 * Mirrors the bash logic in bin/gstack-gbrain-source-wireup:204-310 but in a form
 * importable by other TS callers (currently bin/gstack-gbrain-sync.ts; future
 * callers welcome). gbrain has no `sources update` — drift recovery is
 * `sources remove` followed by `sources add`.
 *
 * Per /plan-eng-review D3 (DRY extraction).
 */

import { execFileSync, spawnSync } from "child_process";
import { createHash } from "crypto";
import { realpathSync } from "fs";
import { dirname, isAbsolute, relative, resolve, sep } from "path";
import { withErrorContext } from "./gstack-memory-helpers";
import { execGbrainJson, gbrainChildCwd, gbrainInvocation, spawnGbrain } from "./gbrain-exec";
import {
  detectAutopilot,
  decideSourceRemove,
  type AutopilotProbe,
  type DecideRemoveOpts,
} from "./gbrain-guards";

export interface SourceState {
  /** "absent" — id not registered. "match" — id at expected path. "drift" — id at different path. */
  status: "absent" | "match" | "drift";
  /** Path gbrain has registered for this id. Only set when status !== "absent". */
  registered_path?: string;
}

export type GbrainSourceStrategy = "code" | "auto" | "markdown";

export interface EnsureResult {
  /** True if registration state changed (added or re-registered). False on no-op. */
  changed: boolean;
  /** Final source state after the call. */
  state: SourceState;
  /** Effective source id after registration (names the reused source when covered). */
  source_id?: string;
  /** True when an existing covering source was reused instead of adding a duplicate. */
  reused_covering_source?: boolean;
  /** Whether a reused covering source matches the exact target path or a wider ancestor directory. */
  covering_scope?: "exact" | "ancestor";
  /** Persisted strategy applied or observed on the source, when known. */
  strategy?: GbrainSourceStrategy;
  /** True when Guard 1 prior-import overlap was recovered via `sources add --force` + `set-strategy code`. */
  forced_code_only?: boolean;
}

/**
 * One row of `gbrain sources list --json`. `config.remote_url` distinguishes
 * URL-managed sources (gbrain owns the clone, may auto-reclone) from
 * path-managed ones (user owns the working tree) — load-bearing for the #1734
 * destructive-op guards.
 */
export interface GbrainSourceRow {
  id?: string;
  local_path?: string | null;
  page_count?: number;
  strategy?: string | null;
  archived?: boolean;
  archived_at?: string | null;
  status?: string | null;
  config?: {
    remote_url?: string | null;
    strategy?: string | null;
  } | null;
}

/**
 * Normalize `gbrain sources list --json` output to an array of source rows.
 *
 * gbrain has shipped two shapes: a wrapped `{ sources: [...] }` object (v0.20+)
 * and, in older/other variants, a bare top-level array. #1576 was a crash when a
 * reader assumed one shape; the parse is centralized here so every reader
 * (probeSource, sourcePageCount, sourceLocalPath, the #1734 remote_url audit)
 * agrees on the shape in ONE place. Returns [] for null/garbage rather than
 * throwing — callers treat "no rows" as absent.
 */
export function parseSourcesList(raw: unknown): GbrainSourceRow[] {
  if (Array.isArray(raw)) return raw as GbrainSourceRow[];
  if (raw && typeof raw === "object" && Array.isArray((raw as { sources?: unknown }).sources)) {
    return (raw as { sources: GbrainSourceRow[] }).sources;
  }
  return [];
}

export interface EnsureOptions {
  /** Pass --federated to `gbrain sources add`. Default false. */
  federated?: boolean;
  /** When status=drift, force a remove+add to update the registered path. Default true. */
  reregister_on_drift?: boolean;
  /**
   * Desired persisted strategy (`gbrain sources set-strategy <id> <strategy>`).
   * Defaults to `"code"` for `gstack-code-*` sources and `undefined` for other
   * sources. Reused exact covering sources with unset/markdown strategy are
   * promoted to `"auto"` so existing markdown pages stay intact while code syncs.
   */
  strategy?: GbrainSourceStrategy;
  /**
   * Permit promoting persisted strategy on a reused URL-managed covering source
   * (remote_url set). Defaults to false so runs without --allow-reclone never
   * mutate a URL-managed source's strategy before decideCodeSync refuses.
   */
  allowUrlStrategyPromotion?: boolean;
  /**
   * Optional env override for the spawned `gbrain` calls. Production callers
   * leave this unset (inherit process.env). Tests pass a custom env to point
   * at a fake `gbrain` on PATH (Bun's execFileSync does not respect runtime
   * mutations of process.env.PATH unless env is passed explicitly).
   */
  env?: NodeJS.ProcessEnv;
  /**
   * #1734 test hooks for the drift-remove guards. Production callers leave
   * these unset (real autopilot detection + real remove decision). Tests pin
   * them so a live autopilot on the dev machine can't flip test outcomes.
   */
  autopilotProbe?: AutopilotProbe;
  removeDecision?: DecideRemoveOpts;
}

/**
 * Path equality with realpath normalization (macOS /tmp -> /private/tmp,
 * symlinked worktrees). A registered path that resolves to the same real
 * directory is NOT drift — declaring it drift triggers a destructive
 * remove+add and a full re-index for a no-op (#1985 reporter hit the remove
 * on an unmoved repo).
 */
const VALID_SOURCE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function samePath(registered: string | undefined, requested: string): boolean {
  if (!registered) return false;
  if (registered === requested) return true;
  return normalizePathForCompare(registered) === normalizePathForCompare(requested);
}

/**
 * True when `candidatePath` equals `targetPath` or is an ancestor directory
 * containing `targetPath` (realpath-normalized). Returns false for child
 * directories, sibling directories, and missing paths.
 */
export function coversPath(candidatePath: string | undefined | null, targetPath: string): boolean {
  if (!candidatePath) return false;
  const cand = normalizePathForCompare(candidatePath);
  const target = normalizePathForCompare(targetPath);
  if (cand === target) return true;
  const rel = relative(cand, target);
  if (!rel) return true;
  if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    return false;
  }
  return true;
}

export function isArchivedSource(row: GbrainSourceRow): boolean {
  if (row.archived === true) return true;
  if (typeof row.archived_at === "string" && row.archived_at.length > 0) return true;
  if (typeof row.status === "string" && row.status.toLowerCase() === "archived") return true;
  return false;
}

export function readSourceStrategy(row: GbrainSourceRow): string | null {
  const raw =
    typeof row.strategy === "string"
      ? row.strategy
      : typeof row.config?.strategy === "string"
        ? row.config.strategy
        : null;
  const normalized = raw?.trim().toLowerCase();
  return normalized && normalized.length > 0 ? normalized : null;
}

/**
 * Find the most specific non-archived registered source whose `local_path`
 * covers `targetPath` (exact match or ancestor directory), excluding `excludeId`.
 */
export function findCoveringSource(
  sources: GbrainSourceRow[],
  targetPath: string,
  excludeId?: string,
): GbrainSourceRow | null {
  const matches = sources.filter(
    (s): s is GbrainSourceRow & { id: string; local_path: string } =>
      !isArchivedSource(s) &&
      typeof s.id === "string" &&
      s.id.length > 0 &&
      s.id !== excludeId &&
      typeof s.local_path === "string" &&
      s.local_path.length > 0 &&
      coversPath(s.local_path, targetPath),
  );
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const lenDiff = normalizePathForCompare(b.local_path).length - normalizePathForCompare(a.local_path).length;
    if (lenDiff !== 0) return lenDiff;
    return a.id.localeCompare(b.id);
  });
  return matches[0];
}

export function isOverlappingPathError(output: string): boolean {
  return (
    /overlapping_path/i.test(output) ||
    /already imported into source\s+["']/i.test(output) ||
    /overlaps with existing source\s+["']/i.test(output) ||
    /cannot claim overlapping canonical directories/i.test(output)
  );
}

/**
 * True when stderr reports gbrain Guard 2 (canonical `local_path` / worktree
 * overlap), which `--force` NEVER bypasses.
 */
export function isCanonicalOverlapError(output: string): boolean {
  return (
    /cannot claim overlapping canonical directories/i.test(output) ||
    /overlaps with existing source\s+["']/i.test(output) ||
    /would nest inside or around source\s+["']/i.test(output)
  );
}

export function parseOverlappingSourceIds(output: string): { all: string[]; priorImports: string[] } {
  const normalized = output.replace(/\s+/g, " ");
  const priorImports: string[] = [];
  const all: string[] = [];
  const pushUnique = (list: string[], candidate: string) => {
    if (VALID_SOURCE_ID_RE.test(candidate) && !list.includes(candidate)) list.push(candidate);
  };

  const priorSection = normalized.match(/already imported into\s+(.+?)(?:\.\s|$)/i);
  if (priorSection) {
    for (const m of priorSection[1].matchAll(/source\s+["']([^"']+)["']/gi)) {
      pushUnique(priorImports, m[1]);
      pushUnique(all, m[1]);
    }
  }
  for (const re of [
    /overlaps with existing source\s+["']([^"']+)["']/gi,
    /would nest inside or around source\s+["']([^"']+)["']/gi,
  ]) {
    for (const m of normalized.matchAll(re)) {
      pushUnique(all, m[1]);
    }
  }
  return { all, priorImports };
}

export function listSources(env?: NodeJS.ProcessEnv): GbrainSourceRow[] {
  let stdout: string;
  try {
    const inv = gbrainInvocation(["sources", "list", "--json"]);
    stdout = execFileSync(inv.cmd, inv.argv, {
      encoding: "utf-8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
      env,
      cwd: gbrainChildCwd(undefined, env),
      shell: inv.shell, // #1731: gbrain is a .cmd shim on Windows (+#2471 quoting)
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer };
    const stderr = e.stderr?.toString() || "";
    if (e.code === "ENOENT" || stderr.includes("command not found")) {
      throw new Error("gbrain CLI not on PATH");
    }
    if (stderr.includes("Cannot connect to database") || stderr.includes("config.json")) {
      throw new Error("gbrain not configured (run /setup-gbrain)");
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`gbrain sources list returned non-JSON output: ${(err as Error).message}`);
  }

  return parseSourcesList(parsed);
}

/**
 * Probe the registration state of a source by id.
 *
 * Errors:
 *   - "gbrain CLI not on PATH" (exit 127) — caller should treat as absent + skip stage.
 *   - "gbrain DB connection failed" — caller should treat as absent + skip stage.
 *   - JSON parse error — propagate via withErrorContext caller.
 */
interface SetStrategyResult {
  ok: boolean;
  unsupported: boolean;
  error?: string;
}

function isUnsupportedSetStrategyError(output: string): boolean {
  return (
    /\b(?:unknown|unrecognized|invalid)(?:\s+\w+)?\s+(?:sub)?command\b/i.test(output) ||
    /\bnot a valid (?:sub)?command\b/i.test(output) ||
    /\busage:\s*gbrain\s+sources\s*(?:<|\[|\n|$)/i.test(output)
  );
}

function runSetStrategy(
  id: string,
  strategy: GbrainSourceStrategy,
  env?: NodeJS.ProcessEnv,
): SetStrategyResult {
  const inv = gbrainInvocation(["sources", "set-strategy", id, strategy]);
  const res = spawnSync(inv.cmd, inv.argv, {
    encoding: "utf-8",
    timeout: 30_000,
    env,
    cwd: gbrainChildCwd(undefined, env),
    shell: inv.shell, // #1731: gbrain is a .cmd shim on Windows (+#2471 quoting)
  });
  if (res.status === 0) return { ok: true, unsupported: false };
  const errOut =
    [res.stderr, res.stdout, res.error?.message].filter(Boolean).join("\n").trim() || `exit ${res.status}`;
  return {
    ok: false,
    unsupported: isUnsupportedSetStrategyError(errOut),
    error: errOut,
  };
}

function reuseCoveringSource(
  id: string,
  path: string,
  covering: GbrainSourceRow & { id: string },
  isCodeRegistration: boolean,
  viaOverlap: boolean,
  env?: NodeJS.ProcessEnv,
  allowUrlStrategyPromotion = false,
): EnsureResult {
  const coveringPath = covering.local_path ?? undefined;
  const scope = samePath(coveringPath, path) ? "exact" : "ancestor";
  console.error(
    viaOverlap
      ? `[gbrain-sources] overlapping_path on "${id}": reusing existing ${scope} covering source "${covering.id}" (${coveringPath})`
      : `[gbrain-sources] path ${path} is already covered by existing ${scope} source "${covering.id}" (${coveringPath}); reusing "${covering.id}" instead of adding "${id}"`,
  );

  let appliedStrategy: GbrainSourceStrategy | undefined;
  const isUrlManaged = Boolean(covering.config?.remote_url);
  if (scope === "exact" && isCodeRegistration && (!isUrlManaged || allowUrlStrategyPromotion)) {
    const current = readSourceStrategy(covering);
    if (current === null || current === "markdown") {
      // Promote reused covering sources to "auto" unless covering.id === id
      // (never infer "code" solely from an unrelated gstack-code-* prefix).
      const targetStrategy: GbrainSourceStrategy = covering.id === id ? "code" : "auto";
      const set = runSetStrategy(covering.id, targetStrategy, env);
      if (set.ok) {
        appliedStrategy = targetStrategy;
      } else if (set.unsupported) {
        console.error(
          `[gbrain-sources] warning: gbrain CLI does not support set-strategy (${set.error}); continuing with covering source "${covering.id}"`,
        );
      } else {
        throw new Error(
          `gbrain sources set-strategy ${covering.id} ${targetStrategy} failed while reusing covering source "${covering.id}" (${set.error})`,
        );
      }
    } else if (current === "auto" || current === "code") {
      appliedStrategy = current;
    }
  }

  return {
    changed: false,
    state: { status: "match", registered_path: coveringPath },
    source_id: covering.id,
    reused_covering_source: true,
    covering_scope: scope,
    ...(appliedStrategy ? { strategy: appliedStrategy } : {}),
  };
}

interface Guard1RecoveryOpts {
  federated: boolean;
  desiredStrategy?: GbrainSourceStrategy;
  isCodeRegistration: boolean;
  allowUrlStrategyPromotion?: boolean;
  env?: NodeJS.ProcessEnv;
  autopilotProbe?: AutopilotProbe;
  removeDecision?: DecideRemoveOpts;
}

/**
 * Guarded conditional rollback after `sources add --force` succeeded but
 * `sources set-strategy <id> code` failed. Only removes `id` when autopilot is
 * inactive, `decideSourceRemove` allows it, and `sources list --json` proves
 * the row is still the unchanged, empty (page_count=0), path-managed source we
 * just created — never erasing pages populated concurrently by another client.
 */
function rollbackForcedSource(
  id: string,
  path: string,
  setErr: string | undefined,
  opts: Guard1RecoveryOpts,
): never {
  const effectiveEnv = opts.env ?? process.env;
  const ap = detectAutopilot(effectiveEnv, opts.autopilotProbe ?? {});
  if (ap.active) {
    throw new Error(
      `gbrain sources set-strategy ${id} code failed after --force registration (${setErr}); ` +
        `skipped rollback remove because autopilot is active (${ap.signal}) — stop autopilot and run ` +
        `"gbrain sources set-strategy ${id} code" or remove "${id}" manually before syncing`,
    );
  }

  let afterSources: GbrainSourceRow[];
  try {
    afterSources = listSources(opts.env);
  } catch (listErr) {
    throw new Error(
      `gbrain sources set-strategy ${id} code failed after --force registration (${setErr}); ` +
        `skipped rollback remove because sources list could not be verified (${(listErr as Error).message}) — ` +
        `run "gbrain sources set-strategy ${id} code" or remove "${id}" manually before syncing`,
    );
  }

  const row = afterSources.find((s) => s.id === id && !isArchivedSource(s));
  if (!row) {
    throw new Error(
      `gbrain sources set-strategy ${id} code failed after --force registration (${setErr}); ` +
        `source "${id}" is no longer registered`,
    );
  }
  const unchangedEmpty =
    samePath(row.local_path ?? undefined, path) &&
    typeof row.page_count === "number" &&
    row.page_count === 0 &&
    !row.config?.remote_url &&
    readSourceStrategy(row) !== "code";
  if (!unchangedEmpty) {
    throw new Error(
      `gbrain sources set-strategy ${id} code failed after --force registration (${setErr}); ` +
        `skipped rollback remove because "${id}" is no longer an empty path-managed registration ` +
        `(page_count=${row.page_count ?? "unknown"}, strategy=${readSourceStrategy(row) ?? "null"}) — ` +
        `reconcile "${id}" manually with "gbrain sources set-strategy ${id} code"`,
    );
  }

  const removeOpts: DecideRemoveOpts = opts.removeDecision
    ? { fetchRows: () => afterSources, ...opts.removeDecision }
    : { fetchRows: () => afterSources };
  const decision = decideSourceRemove(id, effectiveEnv, removeOpts);
  if (!decision.allow) {
    throw new Error(
      `gbrain sources set-strategy ${id} code failed after --force registration (${setErr}); ` +
        `skipped rollback remove (${decision.reason}) — reconcile "${id}" manually before syncing`,
    );
  }

  // Omit --confirm-destructive on rollback: gbrain v0.60.809.0+ checkDestructiveConfirmation
  // allows --yes alone ONLY when pageCount===0 && factCount===0, and refuses (exit 5) if any
  // concurrent writer populated pages or facts after our listSources pre-check.
  const rmInv = gbrainInvocation(["sources", "remove", id, "--yes", ...decision.extraArgs]);
  const rm = spawnSync(rmInv.cmd, rmInv.argv, {
    encoding: "utf-8",
    timeout: 30_000,
    env: opts.env,
    cwd: gbrainChildCwd(undefined, opts.env),
    shell: rmInv.shell, // #1731: gbrain is a .cmd shim on Windows (+#2471 quoting)
  });
  if (rm.status === 0) {
    throw new Error(
      `gbrain sources set-strategy ${id} code failed after --force registration (${setErr}); ` +
        `rolled back "${id}" to prevent duplicate markdown imports`,
    );
  }
  const rmErr =
    [rm.stderr, rm.stdout, rm.error?.message].filter(Boolean).join("\n").trim() || `exit ${rm.status}`;
  throw new Error(
    `gbrain sources set-strategy ${id} code failed after --force registration (${setErr}); ` +
      `rollback remove of "${id}" also failed (${rmErr}) — remove "${id}" manually before syncing to prevent duplicate markdown imports`,
  );
}

function recoverOverlappingSource(
  id: string,
  path: string,
  errOut: string,
  initialSources: GbrainSourceRow[],
  opts: Guard1RecoveryOpts,
): EnsureResult | null {
  if (!isOverlappingPathError(errOut)) return null;
  let latestSources = initialSources;
  try {
    latestSources = listSources(opts.env);
  } catch {}

  // Case 1 / Guard 2 race: if a non-archived source covers `path` via
  // `local_path`, reuse it (never `--force`, which always fails Guard 2).
  const covering = findCoveringSource(latestSources, path, id);
  if (covering?.id) {
    return reuseCoveringSource(
      id,
      path,
      covering as GbrainSourceRow & { id: string },
      opts.isCodeRegistration,
      true,
      opts.env,
      opts.allowUrlStrategyPromotion,
    );
  }

  // Guard 2 (canonical local_path overlap, e.g. child subdir source): `--force`
  // NEVER bypasses Guard 2. Re-throw the original error clearly.
  if (isCanonicalOverlapError(errOut)) {
    return null;
  }

  // Case 2 / Guard 1 (prior-import duplicate guard, e.g. `default` holds
  // imported .md pages from `path` while `default.local_path` is
  // `~/.gbrain/content/<uuid>/default`): gbrain v0.60.809.0 `sources add`
  // rejects `--strategy`, so registration + strategy persistence is a 2-step
  // CLI sequence. Refuse while autopilot is active to close the concurrent-sync
  // window, run `sources add --force`, then immediately persist
  // `set-strategy <id> code` with guarded rollback on failure.
  const { priorImports } = parseOverlappingSourceIds(errOut);
  if (priorImports.length === 0 || opts.desiredStrategy !== "code") {
    return null;
  }

  const ap = detectAutopilot(opts.env ?? process.env, opts.autopilotProbe ?? {});
  if (ap.active) {
    throw new Error(
      `refusing --force code registration of ${id} over prior imports: autopilot active (${ap.signal}). ` +
        `Stop autopilot, then re-run /sync-gbrain.`,
    );
  }

  const forceArgs = ["sources", "add", id, "--path", path];
  if (opts.federated) forceArgs.push("--federated");
  forceArgs.push("--force");
  const forceInv = gbrainInvocation(forceArgs);
  const forceAdd = spawnSync(forceInv.cmd, forceInv.argv, {
    encoding: "utf-8",
    timeout: 30_000,
    env: opts.env,
    cwd: gbrainChildCwd(undefined, opts.env),
    shell: forceInv.shell, // #1731: gbrain is a .cmd shim on Windows (+#2471 quoting)
  });
  if (forceAdd.status !== 0) {
    const forceErr =
      [forceAdd.stderr, forceAdd.stdout, forceAdd.error?.message].filter(Boolean).join("\n").trim() ||
      `exit ${forceAdd.status}`;
    throw new Error(`gbrain sources add ${id} --force failed after overlapping_path (${errOut}): ${forceErr}`);
  }

  const set = runSetStrategy(id, "code", opts.env);
  if (!set.ok) {
    rollbackForcedSource(id, path, set.error, opts);
  }

  console.error(
    `[gbrain-sources] overlapping_path on "${id}": prior imports in ${priorImports.map((s) => `"${s}"`).join(", ")}; registered "${id}" with --force and persisted strategy "code"`,
  );
  return {
    changed: true,
    state: { status: "match", registered_path: path },
    source_id: id,
    strategy: "code",
    forced_code_only: true,
  };
}

/**
 * Reconcile persisted strategy on an already-pinned `gstack-code-*` source
 * without altering the pin or touching operator-owned sources. Promotes unset
 * (`null`) or `"markdown"` strategy to `"code"` once so managed `gbrain sync --all`
 * never duplicates Markdown pages or stalls as `selection_scoped`.
 */
export function ensureCodeSourceStrategy(
  id: string,
  env?: NodeJS.ProcessEnv,
  expectedPath?: string,
): GbrainSourceStrategy | undefined {
  if (!id.startsWith("gstack-code-")) return undefined;
  let rows: GbrainSourceRow[];
  try {
    rows = listSources(env);
  } catch {
    return undefined;
  }
  const row = rows.find((s) => s.id === id && !isArchivedSource(s));
  if (!row) return undefined;
  if (expectedPath && !samePath(row.local_path ?? undefined, expectedPath)) return undefined;
  const current = readSourceStrategy(row);
  if (current === "code" || current === "auto") return current;
  if (current === null || current === "markdown") {
    const set = runSetStrategy(id, "code", env);
    if (set.ok) return "code";
    if (set.unsupported) {
      console.error(
        `[gbrain-sources] warning: gbrain CLI does not support set-strategy (${set.error}); continuing with pinned source "${id}"`,
      );
      return undefined;
    }
    throw new Error(`gbrain sources set-strategy ${id} code failed on pinned source "${id}" (${set.error})`);
  }
  return undefined;
}

export function probeSource(id: string, env?: NodeJS.ProcessEnv): SourceState {
  const sources = listSources(env);
  const match = sources.find((s) => s.id === id && !isArchivedSource(s));
  if (!match) return { status: "absent" };
  return {
    status: "match",
    registered_path: match.local_path ?? undefined,
  };
}

/**
 * Ensure source <id> is registered at <path>. Idempotent.
 *
 * Behavior:
 *   - status=absent  → `gbrain sources add <id> --path <path> [--federated]`, returns changed=true.
 *   - status=match + same path → no-op, returns changed=false.
 *   - status=match + different path → `sources remove --confirm-destructive` + `sources add`, returns changed=true.
 *     (Skip when reregister_on_drift=false; returns changed=false.)
 *
 * Caller is responsible for catching errors. The function uses withErrorContext for
 * forensic logging to ~/.gstack/.gbrain-errors.jsonl.
 */
export async function ensureSourceRegistered(
  id: string,
  path: string,
  options: EnsureOptions = {}
): Promise<EnsureResult> {
  const federated = options.federated ?? false;
  const reregister_on_drift = options.reregister_on_drift ?? true;
  const allowUrlStrategyPromotion = options.allowUrlStrategyPromotion ?? false;
  const env = options.env;
  const desiredStrategy: GbrainSourceStrategy | undefined =
    options.strategy ?? (id.startsWith("gstack-code-") ? "code" : undefined);
  const isCodeRegistration = desiredStrategy === "code" || desiredStrategy === "auto";

  return withErrorContext(`ensureSourceRegistered:${id}`, () => {
    const sources = listSources(env);
    const existing = sources.find((s) => s.id === id && !isArchivedSource(s));
    const archivedSameId = !existing ? sources.find((s) => s.id === id && isArchivedSource(s)) : undefined;

    // Disambiguate match-but-different-path (realpath-normalized: a symlink
    // alias of the same directory is a match, not drift).
    let state: SourceState = !existing
      ? { status: "absent" }
      : samePath(existing.local_path ?? undefined, path)
        ? { status: "match", registered_path: existing.local_path ?? undefined }
        : { status: "drift", registered_path: existing.local_path ?? undefined };

    if (state.status === "match") {
      if (existing && (desiredStrategy === "code" || desiredStrategy === "auto")) {
        const current = readSourceStrategy(existing);
        if (current === null || current === "markdown") {
          // Preserve markdown pages on populated non-gstack-code sources by promoting to "auto";
          // honor explicit strategy="code" on gstack-code-* or still-empty sources.
          const hasPages = typeof existing.page_count === "number" && existing.page_count > 0;
          const targetStrategy: GbrainSourceStrategy =
            id.startsWith("gstack-code-") || (desiredStrategy === "code" && !hasPages) ? desiredStrategy : "auto";
          const set = runSetStrategy(id, targetStrategy, env);
          if (set.ok) {
            return { changed: false, state, source_id: id, strategy: targetStrategy };
          }
          if (set.unsupported) {
            console.error(
              `[gbrain-sources] warning: gbrain CLI does not support set-strategy (${set.error}); continuing with existing source "${id}"`,
            );
            return { changed: false, state, source_id: id };
          }
          if (id.startsWith("gstack-code-") || desiredStrategy === "code") {
            throw new Error(
              `gbrain sources set-strategy ${id} ${targetStrategy} failed on existing source "${id}" (${set.error})`,
            );
          }
          console.error(
            `[gbrain-sources] warning: could not persist strategy "${targetStrategy}" on source "${id}" (${set.error}); continuing`,
          );
          return { changed: false, state, source_id: id };
        }
        if (current === "code" || current === "auto") {
          return { changed: false, state, source_id: id, strategy: current };
        }
      }
      return { changed: false, state, source_id: id };
    }

    if (state.status === "drift" && !reregister_on_drift) {
      return { changed: false, state, source_id: id };
    }

    if (state.status === "absent") {
      if (archivedSameId) {
        throw new Error(
          `source "${id}" is archived (72h soft-delete TTL); restore it with "gbrain sources restore ${id}" or purge it before re-registering`,
        );
      }
      const covering = findCoveringSource(sources, path, id);
      if (covering?.id) {
        return reuseCoveringSource(
          id,
          path,
          covering as GbrainSourceRow & { id: string },
          isCodeRegistration,
          false,
          env,
          allowUrlStrategyPromotion,
        );
      }
    }

    // For drift, remove first.
    //
    // #1985: gbrain >= 0.42 gates `sources remove` behind --confirm-destructive
    // (`--yes` alone no longer suppresses the data-loss prompt). Without it the
    // remove fails with "To proceed, pass --confirm-destructive", which surfaces
    // as "source registration failed" and aborts the whole /sync-gbrain code
    // stage for any source that has drifted to a new path. This matches the
    // flag the orchestrator's own safeSourcesRemove() already passes.
    if (state.status === "drift") {
      // Loud drift observability: if this line shows up on every sync for some
      // environment, drift is perpetual there and the reindex-in-place design
      // from #1985 should be promoted (drop+rebuild re-embeds the full index).
      console.error(
        `[gbrain-sources] drift: ${id} registered at ${state.registered_path} -> re-registering at ${path}`,
      );

      // #1734: this remove deletes the source's pages/chunks/embeddings, so it
      // runs only behind the same data-loss guards as the orchestrator's
      // safeSourcesRemove(). A refusal is FATAL here (not best-effort): without
      // the remove the add cannot proceed, and returning changed=false would
      // silently hide the drifted registration.
      const ap = detectAutopilot(env ?? process.env, options.autopilotProbe ?? {});
      if (ap.active) {
        throw new Error(
          `refusing drift re-register of ${id}: autopilot active (${ap.signal}). ` +
            `Stop autopilot, then re-run /sync-gbrain.`,
        );
      }
      const decision = decideSourceRemove(id, env ?? process.env, options.removeDecision ?? {});
      if (!decision.allow) {
        throw new Error(`refusing drift re-register of ${id}: ${decision.reason}`);
      }

      const rmInv = gbrainInvocation(["sources", "remove", id, "--yes", "--confirm-destructive", ...decision.extraArgs]);
      const rm = spawnSync(rmInv.cmd, rmInv.argv, {
        encoding: "utf-8",
        timeout: 30_000,
        env,
        cwd: gbrainChildCwd(undefined, env),
        shell: rmInv.shell, // #1731: gbrain is a .cmd shim on Windows (+#2471 quoting)
      });
      if (rm.status !== 0) {
        throw new Error(`gbrain sources remove ${id} failed: ${rm.stderr || rm.stdout || `exit ${rm.status}`}`);
      }
    }

    // Add. `path` is a user repo path — the #2471 space-in-path victim; the
    // invocation seam quotes it for cmd.exe's re-parse.
    const addArgs = ["sources", "add", id, "--path", path];
    if (federated) addArgs.push("--federated");
    const addInv = gbrainInvocation(addArgs);
    const add = spawnSync(addInv.cmd, addInv.argv, {
      encoding: "utf-8",
      timeout: 30_000,
      env,
      cwd: gbrainChildCwd(undefined, env),
      shell: addInv.shell, // #1731: gbrain is a .cmd shim on Windows (+#2471 quoting)
    });
    if (add.status !== 0) {
      const errOut = [add.stderr, add.stdout, add.error?.message].filter(Boolean).join("\n").trim();
      const recovered = recoverOverlappingSource(id, path, errOut, sources, {
        federated,
        desiredStrategy,
        isCodeRegistration,
        allowUrlStrategyPromotion,
        env,
        autopilotProbe: options.autopilotProbe,
        removeDecision: options.removeDecision,
      });
      if (recovered) return recovered;
      throw new Error(`gbrain sources add ${id} failed: ${errOut || `exit ${add.status}`}`);
    }

    let persistedStrategy: GbrainSourceStrategy | undefined;
    if (desiredStrategy) {
      const set = runSetStrategy(id, desiredStrategy, env);
      if (set.ok) {
        persistedStrategy = desiredStrategy;
      } else if (set.unsupported) {
        console.error(
          `[gbrain-sources] warning: installed gbrain does not support "sources set-strategy"; continuing without persisted strategy "${desiredStrategy}" for "${id}"`,
        );
      } else {
        throw new Error(`gbrain sources set-strategy ${id} ${desiredStrategy} failed: ${set.error}`);
      }
    }

    return {
      changed: true,
      state: { status: "match", registered_path: path },
      source_id: id,
      ...(persistedStrategy ? { strategy: persistedStrategy } : {}),
    };
  }, "gbrain-sources");
}

/**
 * Get page_count for a registered source. Returns null if source is absent or if
 * page_count is missing/invalid in the JSON. Used by the verdict block + preamble
 * variant selection.
 */
export function sourcePageCount(id: string, env?: NodeJS.ProcessEnv): number | null {
  let stdout: string;
  try {
    const inv = gbrainInvocation(["sources", "list", "--json"]);
    stdout = execFileSync(inv.cmd, inv.argv, {
      encoding: "utf-8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
      env,
      cwd: gbrainChildCwd(undefined, env),
      shell: inv.shell, // #1731: gbrain is a .cmd shim on Windows (+#2471 quoting)
    });
  } catch {
    return null;
  }

  try {
    const match = parseSourcesList(JSON.parse(stdout)).find((s) => s.id === id);
    if (!match) return null;
    if (typeof match.page_count !== "number") return null;
    return match.page_count;
  } catch {
    return null;
  }
}

/**
 * Whether a source's call graph has been built.
 *
 *   "completed" — `gbrain dream` has run a full maintenance cycle, so the
 *                 brain-global `resolve_symbol_edges` phase populated this
 *                 source's call graph (`gbrain code-callers`/`code-callees`
 *                 return edges).
 *   "never"     — a cycle has provably NOT completed for this source.
 *   "unknown"   — doctor is unavailable, unparseable, or reports a failure
 *                 that doesn't name this source. Callers MUST treat unknown
 *                 conservatively (the orchestrator skips auto-dream and WARNs
 *                 rather than launch a ~35-min cycle on a flaky-doctor signal —
 *                 see the `gbrain-doctor-overstrict` learning).
 */
export type CycleStatus = "completed" | "never" | "unknown";

interface DoctorCheck {
  name?: string;
  status?: string;
  message?: string;
}
interface DoctorReport {
  checks?: DoctorCheck[];
}

/**
 * Read `gbrain doctor --json --scope=brain` and decide whether <sourceId>'s
 * call graph is built, by inspecting the `cycle_freshness` check.
 *
 * B9 (#2918): `doctor --fast` skips every DB check, cycle_freshness
 * included, so the old --fast read was always "unknown". `--scope=brain`
 * keeps the DB checks and skips only the skill-file walk. doctor exits 1
 * when any check fails, so the JSON is read whatever the exit code.
 *
 * Decision table (cycle_freshness.status / the issue naming <sourceId>):
 *   - ok                                         → "completed"
 *   - names <sourceId>: "never completed"         → "never"
 *   - names <sourceId>: "last cycled Nh ago"      → "completed" (it cycled; just stale)
 *   - fail|warn that omits <sourceId>             → "unknown" (never mask other sources)
 *   - check absent                                → "unknown", why: not exposed
 *   - no report                                   → "unknown", why: doctor unavailable
 *
 * `sourceId` is matched as a LITERAL substring (not a regex).
 */
export function readCycleStatus(sourceId: string, env?: NodeJS.ProcessEnv): { status: CycleStatus; why?: string } {
  const r = spawnGbrain(["doctor", "--json", "--scope=brain"], { baseEnv: env, timeout: 120_000 });
  let report: DoctorReport | null = null;
  try {
    report = JSON.parse(r.stdout || "null") as DoctorReport;
  } catch {}
  if (!report || !Array.isArray(report.checks)) return { status: "unknown", why: "gbrain doctor returned no report" };

  const check = report.checks.find((c) => c.name === "cycle_freshness");
  if (!check) return { status: "unknown", why: "installed gbrain does not expose cycle_freshness" };
  if (check.status === "ok") return { status: "completed" };
  if (check.status !== "fail" && check.status !== "warn") return { status: "unknown" };
  const issue = (check.message || "").split("; ").find((m) => m.includes(`'${sourceId}'`)) ?? "";
  if (issue.includes("never completed")) return { status: "never" };
  if (issue.includes("last cycled")) return { status: "completed" };
  return { status: "unknown" };
}

export function cycleCompleted(sourceId: string, env?: NodeJS.ProcessEnv): CycleStatus {
  return readCycleStatus(sourceId, env).status;
}

/**
 * Build a gbrain-valid source id (1-32 lowercase alnum + interior hyphens). Sanitizes
 * `raw`, prefixes with `prefix`, and falls back to a hashed-tail form when total length
 * would exceed 32 chars.
 *
 * Truncation cuts on hyphen boundaries (whole-word units) from the right, never
 * mid-word. Inputs like "drummerms-av-sow-wiz-skill-270c0001" produce
 * "${prefix}-270c0001-<hash>", not "${prefix}-kill-270c0001-<hash>".
 */
export function constrainSourceId(prefix: string, raw: string): string {
  const MAX = 32;
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  // Empty slug after sanitize (e.g. raw was all non-alnum like "___") would
  // produce "${prefix}-" which fails gbrain's validator on the trailing
  // hyphen. Fall back to a deterministic hash of the original input so the
  // result is stable across runs of the same repo.
  if (!slug) {
    const hash = createHash("sha1").update(raw || "_empty").digest("hex").slice(0, 6);
    return `${prefix}-${hash}`;
  }
  const full = `${prefix}-${slug}`;
  if (full.length <= MAX) return full;
  const hash = createHash("sha1").update(slug).digest("hex").slice(0, 6);
  // Total budget: prefix + "-" + tail + "-" + hash
  const tailBudget = MAX - prefix.length - 2 - hash.length;
  if (tailBudget < 1) return `${prefix}-${hash}`;
  // Cut on hyphen boundaries instead of mid-word. Walk tokens from the right,
  // accumulating until adding the next token would exceed tailBudget. This
  // preserves readable suffixes (pathhash, repo name) and avoids embarrassing
  // mid-word artifacts like "skill" → "kill".
  const tokens = slug.split("-").filter(Boolean);
  const kept: string[] = [];
  let len = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const add = kept.length === 0 ? tokens[i].length : tokens[i].length + 1;
    if (len + add > tailBudget) break;
    kept.unshift(tokens[i]);
    len += add;
  }
  const tail = kept.join("-");
  return tail ? `${prefix}-${tail}-${hash}` : `${prefix}-${hash}`;
}

// ── Gone worktree sources (A6, #2688) ──────────────────────────────────────

/** A gstack code source whose registered path is missing on this machine. */
export interface UnavailableSource {
  path: string;
  /** Consecutive syncs that found the path missing. */
  misses: number;
  since: string;
}

/** What gstack knew about a code source the last time it synced it here. */
export interface CodeSourceRecord {
  path: string;
  /** Canonical origin remote ("" for a repo without one). */
  remote: string;
  /** Absolute git common dir of the repository the worktree belongs to. */
  git_common_dir: string | null;
}

/**
 * Track gstack code sources whose path is missing. Absence on this machine
 * is not proof a source is dead (machines sharing a federated brain register
 * their own paths), so this only counts consecutive misses for the explicit
 * prune command and reports each newly unavailable source once.
 */
export function trackUnavailableSources(
  rows: GbrainSourceRow[],
  prev: Record<string, UnavailableSource>,
  exists: (p: string) => boolean,
  now: string,
): { next: Record<string, UnavailableSource>; newlyUnavailable: string[] } {
  const next: Record<string, UnavailableSource> = {};
  const newlyUnavailable: string[] = [];
  for (const r of rows) {
    if (!r.id?.startsWith("gstack-code-") || !r.local_path || exists(r.local_path)) continue;
    const before = prev[r.id];
    next[r.id] = { path: r.local_path, misses: (before?.misses ?? 0) + 1, since: before?.since ?? now };
    if (!before) newlyUnavailable.push(r.id);
  }
  return { next, newlyUnavailable };
}

export interface PruneContext {
  unavailable: Record<string, UnavailableSource>;
  /** Records from earlier syncs on this machine, by source id. */
  records: Record<string, CodeSourceRecord>;
  /** The current checkout's repository, a candidate owner for its deleted worktrees. */
  current: CodeSourceRecord | null;
  /** deriveCodeSourceId() for an explicit path and remote, on this host. */
  deriveId: (path: string, remote: string) => string;
  exists: (p: string) => boolean;
  readableDir: (p: string) => boolean;
  /** Whether `git worktree list` in the common dir still lists the path; null when git failed. */
  worktreeListed: (gitCommonDir: string, path: string) => boolean | null;
}

/**
 * Decide whether `gstack-gbrain-sync --prune-gone-worktrees` may remove a
 * source. Its indexed pages may be the only copy of uncommitted work, so
 * every condition must hold: the path is gone for two consecutive syncs, its
 * parent is readable (not an unmounted volume), recomputing
 * deriveCodeSourceId() for the path on this host yields the id (this machine
 * created it), and the repository still exists but no longer lists the
 * worktree.
 */
export function decidePrune(id: string, path: string, ctx: PruneContext): { remove: boolean; reason: string } {
  if (ctx.exists(path)) return { remove: false, reason: "path exists" };
  const parent = dirname(path);
  if (!ctx.readableDir(parent)) return { remove: false, reason: `parent directory ${parent} is not readable (unmounted volume?)` };
  const misses = ctx.unavailable[id]?.misses ?? 0;
  if (misses < 2) return { remove: false, reason: `path missing on ${misses} sync(s) so far; needs 2 consecutive syncs` };
  const record = [ctx.records[id], ctx.current].find((r) => r && ctx.deriveId(path, r.remote) === id);
  if (!record) {
    return { remove: false, reason: "not proven to be this machine's source (its id does not recompute from this host and path)" };
  }
  if (!record.git_common_dir || !ctx.exists(record.git_common_dir)) {
    return { remove: false, reason: `its repository (${record.git_common_dir ?? "unknown git dir"}) is not available to confirm the worktree was removed` };
  }
  const listed = ctx.worktreeListed(record.git_common_dir, path);
  if (listed === null) return { remove: false, reason: "git worktree list failed" };
  if (listed) return { remove: false, reason: "git still lists this worktree (run `git worktree prune` if it was deleted)" };
  return { remove: true, reason: `missing on ${misses} syncs; created on this host; ${record.git_common_dir} no longer lists it` };
}
