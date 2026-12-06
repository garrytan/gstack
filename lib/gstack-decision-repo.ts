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

import { randomUUID } from "crypto";
import { spawnSync } from "./spawn-sync";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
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
import { appendJsonl } from "./jsonl-store";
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
function tryReapStaleLock(lockPath: string, myToken: string): boolean {
  let observedIno: number;
  let observedContent: string;
  try {
    const st = statSync(lockPath);
    if (Date.now() - st.mtimeMs <= LOCK_STALE_MS) return false;
    observedIno = st.ino;
    observedContent = readFileSync(lockPath, "utf-8").trim();
  } catch {
    return false;
  }
  const holderPid = parseInt(observedContent.split(":")[0] ?? "", 10);
  const deadOrRecycledPid =
    !isPidAlive(holderPid) || (holderPid === process.pid && observedContent !== myToken);
  if (!deadOrRecycledPid) return false;

  // Serialize stale-lock eviction through a short-lived O_EXCL reaper lock and
  // re-verify token + inode inside it so two waiters can never unlink a live lock.
  const reapPath = `${lockPath}.reap`;
  let reapFd: number | undefined;
  try {
    reapFd = openSync(reapPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const rst = statSync(reapPath);
        if (Date.now() - rst.mtimeMs > LOCK_STALE_MS) unlinkSync(reapPath);
      } catch {
        // ignore
      }
    }
    return false;
  }
  try {
    const curSt = statSync(lockPath);
    const curContent = readFileSync(lockPath, "utf-8").trim();
    if (
      curContent === observedContent &&
      (observedIno === 0 || curSt.ino === observedIno) &&
      Date.now() - curSt.mtimeMs > LOCK_STALE_MS
    ) {
      unlinkSync(lockPath);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    try {
      closeSync(reapFd);
    } catch {
      // already closed
    }
    try {
      unlinkSync(reapPath);
    } catch {
      // best-effort reaper cleanup
    }
  }
}

export function withRepoDecisionLock<T>(repoRootReal: string, fn: () => T): T {
  const gitDir = resolveGitDir(repoRootReal);
  const lockPath = join(gitDir, "gstack-decisions.lock");
  const myToken = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let myIno = 0;
  let acquired = false;

  while (!acquired) {
    try {
      const lockFd = openSync(lockPath, "wx");
      try {
        writeFileSync(lockFd, `${myToken}\n`, "utf-8");
        myIno = fstatSync(lockFd).ino;
      } finally {
        closeSync(lockFd);
      }
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      if (tryReapStaleLock(lockPath, myToken)) {
        continue;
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
      const curSt = statSync(lockPath);
      const curContent = readFileSync(lockPath, "utf-8").trim();
      if (curContent === myToken && (myIno === 0 || curSt.ino === myIno)) {
        unlinkSync(lockPath);
      }
    } catch {
      // lock already removed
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
  let active = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tokens = trimmed.split(/\s+/);
    const pattern = tokens[0] ?? "";
    const matchesTarget =
      pattern === REPO_DECISIONS_REL ||
      pattern === `/${REPO_DECISIONS_REL}` ||
      pattern === "*.jsonl" ||
      pattern === "**/*.jsonl" ||
      pattern === ".gstack/*.jsonl" ||
      pattern === "/.gstack/*.jsonl" ||
      pattern === "*";
    if (!matchesTarget) continue;
    for (const attr of tokens.slice(1)) {
      if (attr === "merge=jsonl-append") active = true;
      else if (attr.startsWith("merge=") || attr === "-merge" || attr === "!merge") active = false;
    }
  }
  return active;
}

export function effectiveMergeAttribute(repoRootReal: string): string | null {
  const r = spawnSync("git", ["-C", repoRootReal, "check-attr", "merge", "--", REPO_DECISIONS_REL], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (r.status !== 0) return null;
  const line = (r.stdout || "").trim().split(/\r?\n/)[0] ?? "";
  const idx = line.lastIndexOf(": ");
  return idx >= 0 ? line.slice(idx + 2).trim() : null;
}

export function ensureGitattributesRule(
  repoRootReal: string,
): { ok: true; changed: boolean } | { ok: false; error: string } {
  const safe = assertNoSymlinkEscape(repoRootReal, ".gitattributes", { expectKind: "file", allowMissing: true });
  if (!safe.ok) return safe;

  const beforeAttr = effectiveMergeAttribute(repoRootReal);
  if (beforeAttr === "jsonl-append") {
    return { ok: true, changed: false };
  }
  if (beforeAttr === null && safe.exists && hasGitattributesRule(readFileSync(safe.absPath, "utf-8"))) {
    return { ok: true, changed: false };
  }

  if (safe.exists) {
    const existing = readFileSync(safe.absPath, "utf-8");
    const lead = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    appendFileSync(safe.absPath, `${lead}${GITATTRIBUTES_RULE}\n`, "utf-8");
  } else {
    appendFileSync(safe.absPath, `${GITATTRIBUTES_RULE}\n`, "utf-8");
  }

  const afterAttr = effectiveMergeAttribute(repoRootReal);
  if (afterAttr !== null && afterAttr !== "jsonl-append") {
    return {
      ok: false,
      error: `effective git merge attribute for ${REPO_DECISIONS_REL} is "${afterAttr}", not "jsonl-append" (overridden by another gitattributes file or .git/info/attributes)`,
    };
  }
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

export type RepoLogStateResult =
  | { ok: true; maxTsMs: number; existingIds: Set<string> }
  | { ok: false; error: string };

export function readRepoLogState(logPath: string): RepoLogStateResult {
  const existingIds = new Set<string>();
  let raw: string;
  try {
    raw = readFileSync(logPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, maxTsMs: 0, existingIds };
    }
    return { ok: false, error: `cannot read ${REPO_DECISIONS_REL}: ${(err as Error).message}` };
  }
  let maxTsMs = 0;
  for (const line of splitPhysicalLines(raw)) {
    if (!line.trim()) continue;
    let rawEvent: unknown;
    try {
      rawEvent = JSON.parse(line);
    } catch {
      continue;
    }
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
  return { ok: true, maxTsMs, existingIds };
}

export function readMaxEventTsMs(logPath: string): number {
  const res = readRepoLogState(logPath);
  if (!res.ok) throw new Error(res.error);
  return res.maxTsMs;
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
  let existingIds: ReadonlySet<string> | undefined;
  if (safe.exists) {
    const state = readRepoLogState(safe.absPath);
    if (!state.ok) {
      throw new Error(state.error);
    }
    existingIds = state.existingIds;
  }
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
