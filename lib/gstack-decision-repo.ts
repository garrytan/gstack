/**
 * gstack-decision-repo — optional repo-committed append-only decision log
 * (<repo-root>/.gstack/decisions.jsonl), local Git merge driver wiring
 * (bin/gstack-jsonl-merge), per-repo O_EXCL write serialization, and git HEAD
 * append-only diff guard (re-exported from ./gstack-decision-repo-guard).
 *
 * Writes are strictly opt-in (--init-repo, --repo); committed repo decision logs
 * are validated through the same injection/secret/schema checks on read before
 * surfacing in gstack-decision-search or gstack-decision-trail --repo.
 */

import { spawnSync } from "./spawn-sync";
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { isAbsolute, join, relative, resolve, sep } from "path";
import { toMsysPath } from "./bin-context";
import { mkdirpSync } from "./fs-utils";
import {
  isValidIsoTimestamp,
  type DecisionEvent,
  type DecisionScope,
  type DecisionSource,
} from "./gstack-decision";
import { appendJsonl, readJsonl } from "./jsonl-store";
import {
  splitPhysicalLines,
  validateAppendedDecisionLine,
  validateRepoEventsForAppend,
} from "./gstack-decision-repo-guard";

export {
  checkAppendOnly,
  extractEventId,
  splitPhysicalLines,
  validateAppendedDecisionLine,
  validateRepoEventsForAppend,
  type AppendOnlyCheckResult,
  type AppendOnlyViolation,
  type AppendOnlyViolationCode,
} from "./gstack-decision-repo-guard";

export const REPO_DECISIONS_REL = ".gstack/decisions.jsonl";
export const GITATTRIBUTES_RULE = ".gstack/decisions.jsonl merge=jsonl-append";
export const MERGE_DRIVER_NAME = "gstack JSONL append-only merger";

const GIT_TIMEOUT_MS = 15_000;
const MAX_VALID_TS_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 998);
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export type RepoRootResult =
  | { ok: true; root: string; rootReal: string }
  | { ok: false; error: string };

export function resolveGitRepoRoot(cwd: string = process.cwd()): RepoRootResult {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  const top = (r.stdout || "").trim();
  if (r.status !== 0 || !top) {
    return { ok: false, error: "not inside a git repository" };
  }
  try {
    const rootReal = realpathSync(top);
    return { ok: true, root: top, rootReal };
  } catch {
    return { ok: false, error: `cannot resolve repository root: ${top}` };
  }
}

function resolveGitDir(repoRootReal: string): string {
  const r = spawnSync("git", ["-C", repoRootReal, "rev-parse", "--git-dir"], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  const dir = (r.stdout || "").trim();
  if (r.status !== 0 || !dir) {
    throw new Error("cannot resolve .git metadata directory for repository lock");
  }
  return isAbsolute(dir) ? dir : resolve(repoRootReal, dir);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Serialize --repo read-max-ts + append operations using an atomic O_EXCL lock
 * inside Git's metadata directory (never inside the working tree, never via mkdir).
 */
export function withRepoDecisionLock<T>(repoRootReal: string, fn: () => T): T {
  const gitDir = resolveGitDir(repoRootReal);
  const lockPath = join(gitDir, "gstack-decisions.lock");
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let lockFd: number | undefined;

  while (lockFd === undefined) {
    try {
      lockFd = openSync(lockPath, "wx");
      try {
        writeFileSync(lockFd, `${process.pid}\n`, "utf-8");
      } catch {
        // best-effort PID stamp
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          const holderPid = parseInt(readFileSync(lockPath, "utf-8").trim(), 10);
          if (!isPidAlive(holderPid)) {
            unlinkSync(lockPath);
            continue;
          }
        }
      } catch {
        // holder released or unreadable — retry
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for repository decision log lock (${lockPath})`);
      }
      Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(lockFd);
    } catch {
      // already closed
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // best-effort lock cleanup
    }
  }
}

export type SafePathResult =
  | { ok: true; absPath: string; relPosix: string; exists: boolean }
  | { ok: false; error: string };

export function assertNoSymlinkEscape(
  repoRootReal: string,
  relPosixPath: string,
  opts: { expectKind?: "file" | "dir" | "any"; allowMissing?: boolean } = {},
): SafePathResult {
  if (!relPosixPath || relPosixPath.includes("\0")) {
    return { ok: false, error: "invalid repository path" };
  }
  const segments = relPosixPath.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) {
    return { ok: false, error: "path must name a file inside the repository root" };
  }
  if (segments.some((s) => s === "." || s === "..")) {
    return { ok: false, error: `path escapes repository root: ${relPosixPath}` };
  }
  if (segments[0] === ".git") {
    return { ok: false, error: `refusing path inside .git: ${relPosixPath}` };
  }

  let cur = repoRootReal;
  const expectKind = opts.expectKind ?? "any";
  const allowMissing = opts.allowMissing ?? false;

  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]!);
    const isLast = i === segments.length - 1;
    const curRel = segments.slice(0, i + 1).join("/");
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (!allowMissing) {
          return { ok: false, error: `path does not exist: ${curRel}` };
        }
        const absPath = join(repoRootReal, ...segments);
        return { ok: true, absPath, relPosix: segments.join("/"), exists: false };
      }
      return { ok: false, error: `cannot inspect path ${curRel}: ${(err as Error).message}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, error: `refusing symlink path inside repository: ${curRel}` };
    }
    if (!isLast && !st.isDirectory()) {
      return { ok: false, error: `expected directory at ${curRel}` };
    }
    if (isLast) {
      if (expectKind === "file" && !st.isFile()) {
        return { ok: false, error: `expected regular file at ${curRel}` };
      }
      if (expectKind === "dir" && !st.isDirectory()) {
        return { ok: false, error: `expected directory at ${curRel}` };
      }
    }
  }

  const relCheck = relative(repoRootReal, cur);
  if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
    return { ok: false, error: `path escapes repository root: ${relPosixPath}` };
  }
  return { ok: true, absPath: cur, relPosix: segments.join("/"), exists: true };
}

export function resolveRepoBoundedFile(
  repoRoot: string,
  repoRootReal: string,
  cwd: string,
  fileArg?: string,
): SafePathResult {
  if (fileArg === undefined) {
    return assertNoSymlinkEscape(repoRootReal, REPO_DECISIONS_REL, { expectKind: "file", allowMissing: true });
  }
  if (!fileArg.trim() || fileArg.includes("\0")) {
    return { ok: false, error: "--file requires a valid file path" };
  }
  let candidate: string;
  if (isAbsolute(fileArg)) {
    const resolvedArg = resolve(fileArg);
    const repoPrefix = repoRoot.endsWith(sep) ? repoRoot : repoRoot + sep;
    if (repoRoot !== repoRootReal && resolvedArg.startsWith(repoPrefix)) {
      candidate = join(repoRootReal, resolvedArg.slice(repoPrefix.length));
    } else {
      candidate = resolvedArg;
    }
  } else {
    let cwdReal: string;
    try {
      cwdReal = realpathSync(cwd);
    } catch {
      cwdReal = resolve(cwd);
    }
    candidate = resolve(cwdReal, fileArg);
  }
  const rel = relative(repoRootReal, candidate);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, error: `file path escapes repository root: ${fileArg}` };
  }
  const relPosix = rel.split(sep).join("/");
  return assertNoSymlinkEscape(repoRootReal, relPosix, { expectKind: "file", allowMissing: true });
}

export function shellQuotePosix(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function formatMergeDriverCommand(binDir: string, platform: NodeJS.Platform = process.platform): string {
  const driverPath = join(binDir, "gstack-jsonl-merge");
  if (platform === "win32") {
    return `bash ${shellQuotePosix(toMsysPath(driverPath))} %O %A %B`;
  }
  return `${shellQuotePosix(driverPath)} %O %A %B`;
}

export function hasGitattributesRule(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tokens = trimmed.split(/\s+/);
    const pattern = tokens[0];
    if (pattern !== REPO_DECISIONS_REL && pattern !== `/${REPO_DECISIONS_REL}`) continue;
    if (tokens.slice(1).includes("merge=jsonl-append")) return true;
  }
  return false;
}

export function ensureGitattributesRule(
  repoRootReal: string,
): { ok: true; changed: boolean } | { ok: false; error: string } {
  const safe = assertNoSymlinkEscape(repoRootReal, ".gitattributes", { expectKind: "file", allowMissing: true });
  if (!safe.ok) return safe;

  if (safe.exists) {
    const existing = readFileSync(safe.absPath, "utf-8");
    if (hasGitattributesRule(existing)) {
      return { ok: true, changed: false };
    }
    const lead = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    appendFileSync(safe.absPath, `${lead}${GITATTRIBUTES_RULE}\n`, "utf-8");
    return { ok: true, changed: true };
  }

  appendFileSync(safe.absPath, `${GITATTRIBUTES_RULE}\n`, "utf-8");
  return { ok: true, changed: true };
}

/** True when .gstack/decisions.jsonl is both untracked by Git and matched by an ignore rule. */
export function isRepoLogUntrackedAndIgnored(repoRootReal: string): boolean {
  const tracked = spawnSync("git", ["-C", repoRootReal, "ls-files", "--error-unmatch", "--", REPO_DECISIONS_REL], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (tracked.status === 0) return false;
  const ignored = spawnSync("git", ["-C", repoRootReal, "check-ignore", "-q", "--", REPO_DECISIONS_REL], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  return ignored.status === 0;
}

export type InitRepoResult =
  | {
      ok: true;
      repoRoot: string;
      logPath: string;
      createdLog: boolean;
      gitattributesChanged: boolean;
      driverConfigured: boolean;
      gitignored: boolean;
    }
  | { ok: false; error: string };

export function initRepoDecisionStore(
  cwd: string,
  binDir: string,
  opts: { forceDriverUpdate?: boolean } = {},
): InitRepoResult {
  const rootRes = resolveGitRepoRoot(cwd);
  if (!rootRes.ok) return rootRes;
  const { rootReal } = rootRes;

  const driverBin = join(binDir, "gstack-jsonl-merge");
  if (!existsSync(driverBin)) {
    return { ok: false, error: `merge driver not found at ${driverBin}` };
  }

  const dirCheck = assertNoSymlinkEscape(rootReal, ".gstack", { expectKind: "dir", allowMissing: true });
  if (!dirCheck.ok) return dirCheck;

  const logCheck = assertNoSymlinkEscape(rootReal, REPO_DECISIONS_REL, { expectKind: "file", allowMissing: true });
  if (!logCheck.ok) return logCheck;

  const attrCheck = assertNoSymlinkEscape(rootReal, ".gitattributes", { expectKind: "file", allowMissing: true });
  if (!attrCheck.ok) return attrCheck;

  mkdirpSync(dirCheck.absPath);

  let createdLog = false;
  if (!existsSync(logCheck.absPath)) {
    const fd = openSync(logCheck.absPath, "a");
    closeSync(fd);
    createdLog = true;
  }

  const attrRes = ensureGitattributesRule(rootReal);
  if (!attrRes.ok) return attrRes;

  const desiredDriver = formatMergeDriverCommand(binDir);
  const existingDriver = spawnSync("git", ["-C", rootReal, "config", "--local", "--get", "merge.jsonl-append.driver"], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  const currentDriver = existingDriver.status === 0 ? (existingDriver.stdout || "").trim() : "";

  let driverConfigured = false;
  if (opts.forceDriverUpdate || !currentDriver) {
    if (currentDriver !== desiredDriver) {
      const setDriver = spawnSync(
        "git",
        ["-C", rootReal, "config", "--local", "merge.jsonl-append.driver", desiredDriver],
        { encoding: "utf-8", timeout: GIT_TIMEOUT_MS },
      );
      if (setDriver.status !== 0) {
        return { ok: false, error: `failed to configure local merge.jsonl-append.driver: ${(setDriver.stderr || "").trim()}` };
      }
      driverConfigured = true;
    }
    const setName = spawnSync(
      "git",
      ["-C", rootReal, "config", "--local", "merge.jsonl-append.name", MERGE_DRIVER_NAME],
      { encoding: "utf-8", timeout: GIT_TIMEOUT_MS },
    );
    if (setName.status !== 0) {
      return { ok: false, error: `failed to configure local merge.jsonl-append.name: ${(setName.stderr || "").trim()}` };
    }
  }

  return {
    ok: true,
    repoRoot: rootReal,
    logPath: logCheck.absPath,
    createdLog,
    gitattributesChanged: attrRes.changed,
    driverConfigured,
    gitignored: isRepoLogUntrackedAndIgnored(rootReal),
  };
}

export function readRepoLogState(logPath: string): { maxTsMs: number; existingIds: Set<string> } {
  const existingIds = new Set<string>();
  if (!existsSync(logPath)) return { maxTsMs: 0, existingIds };
  let maxTsMs = 0;
  for (const rawEvent of readJsonl<unknown>(logPath)) {
    if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) continue;
    const event = rawEvent as Partial<DecisionEvent>;
    if (typeof event.id === "string" && event.id.trim()) {
      existingIds.add(event.id);
    }
    const rawTs =
      typeof event.ts === "string" && isValidIsoTimestamp(event.ts)
        ? event.ts
        : typeof event.date === "string" && isValidIsoTimestamp(event.date)
          ? event.date
          : "";
    if (!rawTs) continue;
    const ms = Date.parse(rawTs);
    if (!Number.isNaN(ms) && ms > maxTsMs && ms <= MAX_VALID_TS_MS) maxTsMs = ms;
  }
  return { maxTsMs, existingIds };
}

export function readMaxEventTsMs(logPath: string): number {
  return readRepoLogState(logPath).maxTsMs;
}

export function nextMonotonicIso(afterMs: number): string {
  const boundedAfter = Math.min(Math.max(0, afterMs), MAX_VALID_TS_MS);
  const ms = Math.min(Math.max(Date.now(), boundedAfter + 1), MAX_VALID_TS_MS + 1);
  return new Date(ms).toISOString();
}

export function appendRepoEvents(repoRootReal: string, events: readonly DecisionEvent[]): void {
  const safe = assertNoSymlinkEscape(repoRootReal, REPO_DECISIONS_REL, { expectKind: "file", allowMissing: true });
  if (!safe.ok) {
    throw new Error(safe.error);
  }
  const existingIds = safe.exists ? readRepoLogState(safe.absPath).existingIds : undefined;
  const check = validateRepoEventsForAppend(events, existingIds);
  if (!check.ok) {
    throw new Error(check.error);
  }
  for (const event of events) {
    appendJsonl(safe.absPath, event);
  }
}

export type ReadRepoEventsResult =
  | { ok: true; repoRoot: string | null; logPath: string | null; events: DecisionEvent[]; skippedCount: number }
  | { ok: false; error: string };

export function readRepoDecisionEvents(
  cwd: string = process.cwd(),
  opts: { requireGitRepo?: boolean } = {},
): ReadRepoEventsResult {
  const rootRes = resolveGitRepoRoot(cwd);
  if (!rootRes.ok) {
    if (opts.requireGitRepo) return rootRes;
    return { ok: true, repoRoot: null, logPath: null, events: [], skippedCount: 0 };
  }
  const safe = assertNoSymlinkEscape(rootRes.rootReal, REPO_DECISIONS_REL, { expectKind: "file", allowMissing: true });
  if (!safe.ok) return safe;
  if (!safe.exists) {
    return { ok: true, repoRoot: rootRes.rootReal, logPath: safe.absPath, events: [], skippedCount: 0 };
  }
  let raw: string;
  try {
    raw = readFileSync(safe.absPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, repoRoot: rootRes.rootReal, logPath: safe.absPath, events: [], skippedCount: 0 };
    }
    return { ok: false, error: `cannot read ${REPO_DECISIONS_REL}: ${(err as Error).message}` };
  }

  const events: DecisionEvent[] = [];
  const seenIds = new Set<string>();
  let skippedCount = 0;
  const lines = splitPhysicalLines(raw);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    const violations = validateAppendedDecisionLine(line, i + 1);
    if (violations.length > 0) {
      skippedCount++;
      continue;
    }
    const obj = JSON.parse(line) as Partial<DecisionEvent>;
    const id = obj.id as string;
    if (seenIds.has(id)) {
      skippedCount++;
      continue;
    }
    seenIds.add(id);
    const normalizedDate = typeof obj.date === "string" && obj.date.trim() ? obj.date : (obj.ts as string);
    events.push({
      id,
      kind: obj.kind as DecisionEvent["kind"],
      decision: typeof obj.decision === "string" ? obj.decision.trim() : undefined,
      rationale: typeof obj.rationale === "string" ? obj.rationale : undefined,
      alternatives_considered: typeof obj.alternatives_considered === "string" ? obj.alternatives_considered : undefined,
      supersedes: typeof obj.supersedes === "string" ? obj.supersedes : undefined,
      scope: (obj.scope ?? "repo") as DecisionScope,
      branch: typeof obj.branch === "string" && obj.branch ? obj.branch : undefined,
      issue: typeof obj.issue === "string" && obj.issue ? obj.issue : undefined,
      date: normalizedDate,
      ts: obj.ts as string,
      session: typeof obj.session === "string" ? obj.session : undefined,
      source: (obj.source ?? "agent") as DecisionSource,
      confidence: obj.confidence === undefined ? undefined : Number(obj.confidence),
    });
  }

  return {
    ok: true,
    repoRoot: rootRes.rootReal,
    logPath: safe.absPath,
    events,
    skippedCount,
  };
}
