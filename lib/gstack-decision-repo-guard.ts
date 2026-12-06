/**
 * gstack-decision-repo-guard — line validation and Git HEAD append-only diff
 * guard for repo-committed .gstack/decisions.jsonl files.
 */

import { spawnSync } from "./spawn-sync";
import { readFileSync } from "fs";
import {
  DECISION_SCOPES,
  DECISION_SOURCES,
  isCanonicalUtcIsoTimestamp,
  validateDecide,
  type DecisionEvent,
  type DecisionScope,
  type DecisionSource,
} from "./gstack-decision";
import { hasInjection } from "./jsonl-store";
import { scan } from "./redact-engine";
import {
  REPO_DECISIONS_REL,
  resolveGitRepoRoot,
  resolveRepoBoundedFile,
} from "./gstack-decision-repo";

const GIT_TIMEOUT_MS = 15_000;
const GIT_SHOW_MAX_BUFFER = 64 * 1024 * 1024;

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
  | "DUPLICATE_ID"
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

const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 10_000;

function collectStringsBounded(root: unknown): { ok: true; strings: string[] } | { ok: false; reason: string } {
  const strings: string[] = [];
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    visited++;
    if (visited > MAX_JSON_NODES) {
      return { ok: false, reason: `JSON node limit (${MAX_JSON_NODES}) exceeded` };
    }
    if (cur.depth > MAX_JSON_DEPTH) {
      return { ok: false, reason: `JSON nesting depth exceeds maximum (${MAX_JSON_DEPTH})` };
    }
    const { value, depth } = cur;
    if (typeof value === "string") {
      strings.push(value);
    } else if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        stack.push({ value: value[i], depth: depth + 1 });
      }
    } else if (value && typeof value === "object") {
      const entries = Object.entries(value);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [k, v] = entries[i]!;
        strings.push(k);
        stack.push({ value: v, depth: depth + 1 });
      }
    }
  }
  return { ok: true, strings };
}

export function extractEventId(line: string): string | null {
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const id = (parsed as Record<string, unknown>).id;
      if (typeof id === "string" && id.trim().length > 0) return id;
    }
  } catch {
    // ignore malformed lines
  }
  return null;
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
  if (typeof obj.ts !== "string" || !isCanonicalUtcIsoTimestamp(obj.ts)) {
    return [{
      code: "INVALID_SCHEMA",
      line: lineNumber,
      message: `line ${lineNumber}: ts must be a canonical UTC ISO-8601 timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)`,
    }];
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
        message: `line ${lineNumber}: invalid scope; must be ${DECISION_SCOPES.join("|")}`,
      }];
    }
    if (obj.source !== undefined && !DECISION_SOURCES.includes(obj.source as DecisionSource)) {
      return [{
        code: "INVALID_SCHEMA",
        line: lineNumber,
        message: `line ${lineNumber}: invalid source; must be ${DECISION_SOURCES.join("|")}`,
      }];
    }
  } else {
    return [{
      code: "INVALID_SCHEMA",
      line: lineNumber,
      message: `line ${lineNumber}: invalid or missing kind; expected decide, supersede, or redact`,
    }];
  }

  // Screen BOTH the physical JSON line (catches duplicate keys dropped by JSON.parse
  // and raw key/value syntax) AND all decoded keys + string values iteratively with a
  // depth/node bound (catches \uXXXX escapes without risking stack overflow).
  const collected = collectStringsBounded(obj);
  if (!collected.ok) {
    return [{
      code: "INVALID_SCHEMA",
      line: lineNumber,
      message: `line ${lineNumber}: ${collected.reason}`,
    }];
  }
  const combined = collected.strings.join("\n");
  if (hasInjection(line) || hasInjection(combined)) {
    return [{
      code: "SECRET_OR_INJECTION",
      line: lineNumber,
      message: `line ${lineNumber}: event contains instruction-like content (injection)`,
    }];
  }
  const rawScan = scan(line);
  const decodedScan = scan(combined);
  const highCount = Math.max(rawScan.counts.HIGH, decodedScan.counts.HIGH);
  const mediumCount = Math.max(rawScan.counts.MEDIUM, decodedScan.counts.MEDIUM);
  if (highCount > 0 || mediumCount > 0) {
    return [{
      code: "SECRET_OR_INJECTION",
      line: lineNumber,
      message: `line ${lineNumber}: event contains sensitive/secret content (HIGH=${highCount}, MEDIUM=${mediumCount})`,
    }];
  }

  return [];
}

export function validateRepoEventsForAppend(
  events: readonly DecisionEvent[],
  existingIds?: ReadonlySet<string>,
): { ok: true } | { ok: false; error: string } {
  const seenBatchIds = new Set<string>();
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    const line = JSON.stringify(event);
    const violations = validateAppendedDecisionLine(line, i + 1);
    if (violations.length > 0) {
      return { ok: false, error: violations[0]!.message };
    }
    if (existingIds?.has(event.id) || seenBatchIds.has(event.id)) {
      return { ok: false, error: `duplicate decision id already exists in ${REPO_DECISIONS_REL}` };
    }
    seenBatchIds.add(event.id);
  }
  return { ok: true };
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
  if (!rootRes.ok) return fail("NOT_GIT_REPO", rootRes.error);

  const fileRes = resolveRepoBoundedFile(rootRes.root, rootRes.rootReal, cwd, opts.file);
  if (!fileRes.ok) return fail("INVALID_PATH", fileRes.error);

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
    return { ok: true, base, baseCommit, file: fileRes.relPosix, baseLines: 0, headLines: 0, appendedLines: 0, violations: [] };
  }

  const basePhysical = splitPhysicalLines(baseFile.raw);
  const baseNonEmpty = basePhysical.filter((l) => l.trim().length > 0);
  const baseBlankCount = basePhysical.length - baseNonEmpty.length;
  if (baseFile.exists && !fileRes.exists) {
    if (baseNonEmpty.length === 0) {
      return { ok: true, base, baseCommit, file: fileRes.relPosix, baseLines: 0, headLines: 0, appendedLines: 0, violations: [] };
    }
    return fail(
      "FILE_DELETED",
      `${fileRes.relPosix} existed in ${base} with ${baseNonEmpty.length} line(s) and was deleted`,
      { baseCommit, file: fileRes.relPosix, baseLines: baseNonEmpty.length },
    );
  }

  let headRaw: string;
  try {
    headRaw = readFileSync(fileRes.absPath, "utf-8");
  } catch (err) {
    return fail("INVALID_PATH", `cannot read ${fileRes.relPosix}: ${(err as Error).message}`, { baseCommit, file: fileRes.relPosix });
  }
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

  const baseIds = new Set<string>();
  for (const baseLine of baseNonEmpty) {
    const id = extractEventId(baseLine);
    if (id !== null) baseIds.add(id);
  }
  const seenNewIds = new Set<string>();

  let preservedHistoricalBlanks = 0;
  for (let hIdx = 0; hIdx < headLines.length; hIdx++) {
    if (matchedHead.has(hIdx)) continue;
    const line = headLines[hIdx]!;
    if (line.trim().length === 0 && preservedHistoricalBlanks < baseBlankCount) {
      preservedHistoricalBlanks++;
      continue;
    }
    const lineViolations = validateAppendedDecisionLine(line, hIdx + 1);
    violations.push(...lineViolations);
    const id = extractEventId(line);
    if (id !== null) {
      if (baseIds.has(id) || seenNewIds.has(id)) {
        violations.push({
          code: "DUPLICATE_ID",
          line: hIdx + 1,
          message: `line ${hIdx + 1}: duplicate decision id is not allowed`,
        });
      } else {
        seenNewIds.add(id);
      }
    }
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
