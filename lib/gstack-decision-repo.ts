/**
 * gstack-decision-repo — optional repo-committed append-only decision log
 * (<repo-root>/.gstack/decisions.jsonl), local Git merge driver wiring
 * (bin/gstack-jsonl-merge), and git HEAD append-only diff guard.
 *
 * Writes are strictly opt-in (--init-repo, --repo); committed repo decision logs
 * are validated through the same injection/secret/schema checks on read before
 * surfacing in gstack-decision-search or gstack-decision-trail --repo.
 */

import { spawnSync } from "./spawn-sync";
import { appendFileSync, closeSync, existsSync, lstatSync, openSync, readFileSync, realpathSync } from "fs";
import { isAbsolute, join, relative, resolve, sep } from "path";
import { toMsysPath } from "./bin-context";
import { mkdirpSync } from "./fs-utils";
import {
  DECISION_SCOPES,
  DECISION_SOURCES,
  isValidIsoTimestamp,
  validateDecide,
  type DecisionEvent,
  type DecisionScope,
  type DecisionSource,
} from "./gstack-decision";
import { appendJsonl, hasInjection, readJsonl } from "./jsonl-store";
import { scan } from "./redact-engine";

export const REPO_DECISIONS_REL = ".gstack/decisions.jsonl";
export const GITATTRIBUTES_RULE = ".gstack/decisions.jsonl merge=jsonl-append";
export const MERGE_DRIVER_NAME = "gstack JSONL append-only merger";

const GIT_TIMEOUT_MS = 15_000;
const GIT_SHOW_MAX_BUFFER = 64 * 1024 * 1024;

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

  const ignoredCheck = spawnSync("git", ["-C", rootReal, "check-ignore", "-q", REPO_DECISIONS_REL], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });

  return {
    ok: true,
    repoRoot: rootReal,
    logPath: logCheck.absPath,
    createdLog,
    gitattributesChanged: attrRes.changed,
    driverConfigured,
    gitignored: ignoredCheck.status === 0,
  };
}

export function readMaxEventTsMs(logPath: string): number {
  if (!existsSync(logPath)) return 0;
  let maxMs = 0;
  for (const event of readJsonl<Partial<DecisionEvent>>(logPath)) {
    const raw = typeof event.ts === "string" ? event.ts : typeof event.date === "string" ? event.date : "";
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms) && ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

export function nextMonotonicIso(afterMs: number): string {
  const ms = Math.max(Date.now(), afterMs + 1);
  return new Date(ms).toISOString();
}

export function appendRepoEvents(repoRootReal: string, events: readonly DecisionEvent[]): void {
  const safe = assertNoSymlinkEscape(repoRootReal, REPO_DECISIONS_REL, { expectKind: "file", allowMissing: true });
  if (!safe.ok) {
    throw new Error(safe.error);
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
  } catch {
    return { ok: true, repoRoot: rootRes.rootReal, logPath: safe.absPath, events: [], skippedCount: 0 };
  }

  const events: DecisionEvent[] = [];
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
    const normalizedDate = typeof obj.date === "string" && obj.date.trim() ? obj.date : (obj.ts as string);
    events.push({
      id: obj.id as string,
      kind: obj.kind as DecisionEvent["kind"],
      decision: typeof obj.decision === "string" ? obj.decision.trim() : undefined,
      rationale: typeof obj.rationale === "string" ? obj.rationale : undefined,
      alternatives_considered: typeof obj.alternatives_considered === "string" ? obj.alternatives_considered : undefined,
      supersedes: typeof obj.supersedes === "string" ? obj.supersedes : undefined,
      scope: (obj.scope ?? "repo") as DecisionScope,
      branch: typeof obj.branch === "string" && obj.branch ? obj.branch : undefined,
      issue: typeof obj.issue === "string" && obj.issue ? obj.issue : undefined,
      date: normalizedDate,
      ...(typeof obj.ts === "string" ? { ts: obj.ts } : {}),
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

export type AppendOnlyViolationCode =
  | "NOT_GIT_REPO"
  | "INVALID_BASE"
  | "INVALID_PATH"
  | "FILE_DELETED"
  | "HISTORICAL_LINE_MODIFIED_OR_DELETED"
  | "HISTORICAL_LINE_REORDERED"
  | "BLANK_LINE"
  | "INVALID_JSON"
  | "INVALID_SCHEMA"
  | "SECRET_OR_INJECTION";

export interface AppendOnlyViolation {
  code: AppendOnlyViolationCode;
  line?: number;
  message: string;
}

export interface AppendOnlyCheckResult {
  ok: boolean;
  base: string;
  baseCommit?: string;
  file: string;
  baseLines: number;
  headLines: number;
  appendedLines: number;
  violations: AppendOnlyViolation[];
}

export function splitPhysicalLines(raw: string): string[] {
  if (raw.length === 0) return [];
  const normalized = raw.replace(/\r\n/g, "\n");
  if (normalized === "\n") return [""];
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return body.split("\n");
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
}

export function validateAppendedDecisionLine(line: string, lineNumber: number): AppendOnlyViolation[] {
  if (line.trim().length === 0) {
    return [{ code: "BLANK_LINE", line: lineNumber, message: `line ${lineNumber}: blank line is not allowed` }];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [{ code: "INVALID_JSON", line: lineNumber, message: `line ${lineNumber}: malformed JSON` }];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [{ code: "INVALID_JSON", line: lineNumber, message: `line ${lineNumber}: expected a JSON object` }];
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id.trim()) {
    return [{ code: "INVALID_SCHEMA", line: lineNumber, message: `line ${lineNumber}: missing nonempty string id` }];
  }
  const hasDate = typeof obj.date === "string" && obj.date.trim().length > 0;
  const hasTs = typeof obj.ts === "string" && obj.ts.trim().length > 0;
  if (!hasDate && !hasTs) {
    return [{ code: "INVALID_SCHEMA", line: lineNumber, message: `line ${lineNumber}: missing date or ts timestamp` }];
  }
  if (obj.ts !== undefined && (typeof obj.ts !== "string" || !isValidIsoTimestamp(obj.ts))) {
    return [{ code: "INVALID_SCHEMA", line: lineNumber, message: `line ${lineNumber}: ts must be a valid ISO-8601 timestamp` }];
  }
  if (obj.date !== undefined && (typeof obj.date !== "string" || !obj.date.trim())) {
    return [{ code: "INVALID_SCHEMA", line: lineNumber, message: `line ${lineNumber}: date must be a nonempty string` }];
  }

  if (obj.kind === "decide") {
    const res = validateDecide(obj as Partial<DecisionEvent>);
    if (!res.ok) {
      const isSecurity = /secret|sensitive|injection/i.test(res.error);
      return [{
        code: isSecurity ? "SECRET_OR_INJECTION" : "INVALID_SCHEMA",
        line: lineNumber,
        message: `line ${lineNumber}: ${res.error}`,
      }];
    }
  } else if (obj.kind === "supersede" || obj.kind === "redact") {
    if (typeof obj.supersedes !== "string" || !obj.supersedes.trim()) {
      return [{
        code: "INVALID_SCHEMA",
        line: lineNumber,
        message: `line ${lineNumber}: ${obj.kind} event requires nonempty string supersedes`,
      }];
    }
    if (obj.scope !== undefined && !DECISION_SCOPES.includes(obj.scope as DecisionScope)) {
      return [{
        code: "INVALID_SCHEMA",
        line: lineNumber,
        message: `line ${lineNumber}: invalid scope "${String(obj.scope)}"`,
      }];
    }
    if (obj.source !== undefined && !DECISION_SOURCES.includes(obj.source as DecisionSource)) {
      return [{
        code: "INVALID_SCHEMA",
        line: lineNumber,
        message: `line ${lineNumber}: invalid source "${String(obj.source)}"`,
      }];
    }
  } else {
    return [{
      code: "INVALID_SCHEMA",
      line: lineNumber,
      message: `line ${lineNumber}: invalid or missing kind "${String(obj.kind)}"; expected decide, supersede, or redact`,
    }];
  }

  const allStrings: string[] = [];
  collectStrings(obj, allStrings);
  const combined = allStrings.join("\n");
  if (hasInjection(combined)) {
    return [{
      code: "SECRET_OR_INJECTION",
      line: lineNumber,
      message: `line ${lineNumber}: event contains instruction-like content (injection)`,
    }];
  }
  const redacted = scan(combined);
  if (redacted.counts.HIGH > 0 || redacted.counts.MEDIUM > 0) {
    return [{
      code: "SECRET_OR_INJECTION",
      line: lineNumber,
      message: `line ${lineNumber}: event contains sensitive/secret content (HIGH=${redacted.counts.HIGH}, MEDIUM=${redacted.counts.MEDIUM})`,
    }];
  }

  return [];
}

function classifyHistoricalViolations(
  baseNonEmpty: readonly string[],
  headLines: readonly string[],
  firstMissingBaseIdx: number,
  base: string,
): AppendOnlyViolation[] {
  const headRemaining = new Map<string, number>();
  for (const line of headLines) headRemaining.set(line, (headRemaining.get(line) ?? 0) + 1);

  const violations: AppendOnlyViolation[] = [];
  const survivingBase: string[] = [];
  for (let i = 0; i < baseNonEmpty.length; i++) {
    const line = baseNonEmpty[i]!;
    const rem = headRemaining.get(line) ?? 0;
    if (rem > 0) {
      headRemaining.set(line, rem - 1);
      survivingBase.push(line);
    } else if (violations.length < 5) {
      violations.push({
        code: "HISTORICAL_LINE_MODIFIED_OR_DELETED",
        line: i + 1,
        message: `historical line ${i + 1} from ${base} was deleted or modified`,
      });
    }
  }

  let sIdx = 0;
  for (let hIdx = 0; hIdx < headLines.length && sIdx < survivingBase.length; hIdx++) {
    if (headLines[hIdx] === survivingBase[sIdx]) sIdx++;
  }
  if (sIdx < survivingBase.length && violations.length < 5) {
    violations.push({
      code: "HISTORICAL_LINE_REORDERED",
      line: firstMissingBaseIdx + 1,
      message: `historical lines from ${base} were reordered`,
    });
  }

  if (violations.length === 0) {
    violations.push({
      code: "HISTORICAL_LINE_MODIFIED_OR_DELETED",
      line: firstMissingBaseIdx + 1,
      message: `historical line ${firstMissingBaseIdx + 1} from ${base} is missing or out of order`,
    });
  }
  return violations;
}

function readBaseFileAtRef(
  repoRootReal: string,
  baseCommit: string,
  relPosix: string,
): { ok: true; exists: boolean; raw: string } | { ok: false; code: "INVALID_PATH" | "INVALID_BASE"; error: string } {
  const lsTree = spawnSync("git", ["-C", repoRootReal, "ls-tree", "--full-tree", "-z", baseCommit, "--", relPosix], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (lsTree.status !== 0) {
    return { ok: false, code: "INVALID_BASE", error: `git ls-tree failed for ${baseCommit}:${relPosix}` };
  }
  const entry = (lsTree.stdout || "").split("\0").filter(Boolean)[0];
  if (!entry) {
    return { ok: true, exists: false, raw: "" };
  }
  const mode = entry.split(" ")[0] ?? "";
  if (!mode.startsWith("100")) {
    return { ok: false, code: "INVALID_PATH", error: `base path ${relPosix} is not a regular file (git mode ${mode})` };
  }
  const show = spawnSync("git", ["-C", repoRootReal, "show", `${baseCommit}:${relPosix}`], {
    encoding: "utf-8",
    maxBuffer: GIT_SHOW_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
  });
  if (show.status !== 0) {
    return { ok: false, code: "INVALID_BASE", error: `git show failed for ${baseCommit}:${relPosix}` };
  }
  return { ok: true, exists: true, raw: show.stdout || "" };
}

export function checkAppendOnly(
  opts: { cwd?: string; base?: string; file?: string } = {},
): AppendOnlyCheckResult {
  const cwd = opts.cwd ?? process.cwd();
  const base = opts.base ?? "HEAD";
  const fallbackFile = opts.file ?? REPO_DECISIONS_REL;

  const fail = (
    code: AppendOnlyViolationCode,
    message: string,
    extra: Partial<AppendOnlyCheckResult> = {},
  ): AppendOnlyCheckResult => ({
    ok: false,
    base,
    file: extra.file ?? fallbackFile,
    baseLines: extra.baseLines ?? 0,
    headLines: extra.headLines ?? 0,
    appendedLines: extra.appendedLines ?? 0,
    ...extra,
    violations: [{ code, message }],
  });

  if (!base.trim() || base.startsWith("-") || /[\0\r\n]/.test(base)) {
    return fail("INVALID_BASE", `invalid base ref "${base}"`);
  }

  const rootRes = resolveGitRepoRoot(cwd);
  if (!rootRes.ok) {
    return fail("NOT_GIT_REPO", rootRes.error);
  }

  const fileRes = resolveRepoBoundedFile(rootRes.root, rootRes.rootReal, cwd, opts.file);
  if (!fileRes.ok) {
    return fail("INVALID_PATH", fileRes.error);
  }

  const rev = spawnSync("git", ["-C", rootRes.rootReal, "rev-parse", "--verify", "--quiet", `${base}^{commit}`], {
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  const baseCommit = (rev.stdout || "").trim();
  if (rev.status !== 0 || !baseCommit) {
    return fail("INVALID_BASE", `base ref "${base}" does not resolve to a commit`, { file: fileRes.relPosix });
  }

  const baseFile = readBaseFileAtRef(rootRes.rootReal, baseCommit, fileRes.relPosix);
  if (!baseFile.ok) {
    return fail(baseFile.code, baseFile.error, { baseCommit, file: fileRes.relPosix });
  }

  if (!baseFile.exists && !fileRes.exists) {
    return {
      ok: true,
      base,
      baseCommit,
      file: fileRes.relPosix,
      baseLines: 0,
      headLines: 0,
      appendedLines: 0,
      violations: [],
    };
  }

  const basePhysical = splitPhysicalLines(baseFile.raw);
  const baseNonEmpty = basePhysical.filter((l) => l.trim().length > 0);
  const baseBlankCount = basePhysical.length - baseNonEmpty.length;
  if (baseFile.exists && !fileRes.exists) {
    if (baseNonEmpty.length === 0) {
      return {
        ok: true,
        base,
        baseCommit,
        file: fileRes.relPosix,
        baseLines: 0,
        headLines: 0,
        appendedLines: 0,
        violations: [],
      };
    }
    return fail(
      "FILE_DELETED",
      `${fileRes.relPosix} existed in ${base} with ${baseNonEmpty.length} line(s) and was deleted`,
      { baseCommit, file: fileRes.relPosix, baseLines: baseNonEmpty.length },
    );
  }

  const headRaw = readFileSync(fileRes.absPath, "utf-8");
  const headLines = splitPhysicalLines(headRaw);

  let bIdx = 0;
  const matchedHead = new Set<number>();
  for (let hIdx = 0; hIdx < headLines.length && bIdx < baseNonEmpty.length; hIdx++) {
    if (headLines[hIdx] === baseNonEmpty[bIdx]) {
      matchedHead.add(hIdx);
      bIdx++;
    }
  }

  const violations: AppendOnlyViolation[] = [];
  if (bIdx < baseNonEmpty.length) {
    violations.push(...classifyHistoricalViolations(baseNonEmpty, headLines, bIdx, base));
  }

  let preservedHistoricalBlanks = 0;
  for (let hIdx = 0; hIdx < headLines.length; hIdx++) {
    if (matchedHead.has(hIdx)) continue;
    const line = headLines[hIdx]!;
    if (line.trim().length === 0 && preservedHistoricalBlanks < baseBlankCount) {
      preservedHistoricalBlanks++;
      continue;
    }
    violations.push(...validateAppendedDecisionLine(line, hIdx + 1));
  }

  return {
    ok: violations.length === 0,
    base,
    baseCommit,
    file: fileRes.relPosix,
    baseLines: baseNonEmpty.length,
    headLines: headLines.length,
    appendedLines: headLines.length - matchedHead.size - preservedHistoricalBlanks,
    violations,
  };
}
