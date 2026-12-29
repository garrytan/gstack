/**
 * gstack-prose-bill — deterministic repo-wide agent instruction prose billing,
 * static bloat detection, and always-on context budget ratcheting.
 *
 * Clean-room implementation inspired by Lauren Tan's pstack /no-prose and
 * Dan McAteer's earn-your-tokens (both MIT; see NOTICE.md).
 *
 * Security & runtime invariants:
 * - Zero third-party npm dependencies (Node/Bun builtins + repo helpers only).
 * - Strictly read-only and offline: never writes to the target repository.
 * - Symlink and path-traversal containment: refuses to read any file or
 *   linked document resolving outside the target repository's real root, and
 *   verifies opened file descriptor containment on Linux (/proc/self/fd).
 * - Rejects special files (FIFOs, sockets, device nodes) before and after open.
 * - Fail-closed CI budgets: truncated or unreadable scans fail --budget checks.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  estimateTokens,
  RE_READ_TURNS,
  TOKEN_DIVISOR,
  TOKEN_ESTIMATE_ERROR_PCT,
} from "./context-bill";
import {
  classifyAgentFile,
  countLines,
  extractRootLinkedDocPaths,
  isBillableAgentPath,
  isReferenceDocPath,
  runStaticBloatChecks,
  sortFindings,
  type BloatFinding,
  type ProseTier,
  type ScannedDoc,
} from "./agent-prose-bill-checks";
import {
  ALL_TIERS,
  collectDocsFromGitRef,
  computeProseDiff,
  findGitignoredDirs,
  findGitignoredFiles,
  IGNORED_DIRS,
  isGitignoredDir,
  isIgnoredRelPath,
  makeEscapeFinding,
  markSymlinkDeduplication,
  MAX_DIR_DEPTH,
  MAX_FILE_BYTES,
  MAX_SYMLINK_DIRS,
  MAX_TOTAL_BYTES,
  summarizeTree,
  type ProseDiffFileRow,
  type ProseDiffSummary,
  type ProseDiffTierRow,
  type ProseFileEntry,
  type TierSummary,
  type TreeScanData,
} from "./agent-prose-bill-diff";
import { resolveGitignoreIgnoreCase } from "./agent-prose-bill-git";
import { buildBackingIndex, detectProseOnlyInvariants } from "./agent-prose-invariants";
import {
  PROSE_BILL_USAGE,
  renderInvariantIssueDrafts,
  renderProseBillMarkdown,
  renderProseBillText,
} from "./agent-prose-bill-format";

export type { BloatFinding, BloatFindingCode, BloatSeverity, ProseTier } from "./agent-prose-bill-checks";
export type { ProseDiffFileRow, ProseDiffSummary, ProseDiffTierRow, ProseFileEntry, TierSummary };
export type { InvariantCategory, EnforcementMechanism, TemplateAttribution } from "./agent-prose-invariants";
export { renderInvariantIssueDrafts, renderProseBillMarkdown, renderProseBillText };

export class ProseBillUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProseBillUsageError";
  }
}

export class ProseBillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProseBillError";
  }
}

export interface ProseBillOptions {
  repo?: string;
  includeDocs?: boolean;
  budgetTokens?: number;
  budgetBytes?: number;
  diffRef?: string;
  /** Run advisory W102 prose-only-invariant detection (default: true). */
  checkInvariants?: boolean;
  /** Fail with exit 1 when unbacked prose-only invariants exist (or scan truncated). */
  gate?: boolean;
  /** Optional cap overrides for tests exercising truncated scans. */
  maxWalkEntries?: number;
  maxBaseReadBytes?: number;
  maxBackingBytes?: number;
  maxBackingFiles?: number;
}

export interface BudgetCheckResult {
  passed: boolean;
  maxTokens?: number;
  actualTokens: number;
  maxBytes?: number;
  actualBytes: number;
  violations: string[];
}

export interface InvariantGateResult {
  passed: boolean;
  count: number;
  violations: string[];
}

export interface ProseBillReport {
  schemaVersion: 1;
  repo: string;
  includeDocs: boolean;
  truncated: boolean;
  tokenDivisor: number;
  tokenEstimateErrorPct: number;
  reReadTurns: readonly [number, number];
  tiers: Record<ProseTier, TierSummary>;
  totals: TierSummary;
  files: ProseFileEntry[];
  findings: BloatFinding[];
  warnings: string[];
  budget?: BudgetCheckResult;
  invariantGate?: InvariantGateResult;
  diff?: ProseDiffSummary;
  ok: boolean;
}

const DEFAULT_MAX_WALK_ENTRIES = 50_000;
const HAS_PROC_SELF_FD = process.platform === "linux" && fs.existsSync("/proc/self/fd");

const USAGE = PROSE_BILL_USAGE;

/** True when candidate path is inside (or equal to) rootReal. */
export function isInsideRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function toPosix(rel: string): string {
  return rel.replace(/\\/g, "/");
}

function specialFileKind(st: fs.Stats): string | null {
  if (st.isFIFO()) return "FIFO";
  if (st.isSocket()) return "socket";
  if (st.isCharacterDevice()) return "character device";
  if (st.isBlockDevice()) return "block device";
  return null;
}

function resolveTargetRoot(repoArg: string): string {
  const resolved = path.resolve(repoArg);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolved);
  } catch {
    throw new ProseBillUsageError(`target repository does not exist: ${repoArg}`);
  }
  let real: string;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    throw new ProseBillUsageError(`cannot resolve target repository: ${repoArg}`);
  }
  const st = lst.isSymbolicLink() ? fs.statSync(real) : lst;
  if (!st.isDirectory()) {
    throw new ProseBillUsageError(`target path is not a directory: ${repoArg}`);
  }
  return real;
}

type InspectResult =
  | { kind: "file"; realPath: string; symlinkTarget?: string }
  | { kind: "dir"; realPath: string; isSymlink: boolean }
  | { kind: "escaped"; target: string }
  | { kind: "special"; fileType: string }
  | { kind: "skip" };

function inspectPathWithinRoot(
  rootReal: string,
  absPath: string,
  relPosix: string,
  onEscape: (rel: string, target: string) => void,
  onWarning: (msg: string) => void,
): InspectResult {
  if (!isInsideRoot(rootReal, absPath)) {
    onEscape(relPosix, absPath);
    return { kind: "escaped", target: absPath };
  }
  const relNative = path.relative(rootReal, absPath);
  const parts = relNative ? relNative.split(path.sep).filter(Boolean) : [];
  let cur = rootReal;
  let sawSymlink = false;
  let lastStat: fs.Stats | null = null;

  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    const curRel = parts.slice(0, i + 1).join("/");
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(cur);
    } catch {
      return { kind: "skip" };
    }
    const special = specialFileKind(lst);
    if (special) {
      onWarning(`Skipped ${special} at ${curRel}.`);
      return { kind: "special", fileType: special };
    }
    if (lst.isSymbolicLink()) {
      sawSymlink = true;
      let linkTarget = "<unreadable>";
      try { linkTarget = fs.readlinkSync(cur); } catch { /* ignore */ }
      let resolved: string;
      try {
        resolved = fs.realpathSync(cur);
      } catch {
        const lexical = path.resolve(path.dirname(cur), linkTarget);
        if (!isInsideRoot(rootReal, lexical)) {
          onEscape(curRel, linkTarget);
          return { kind: "escaped", target: linkTarget };
        }
        onWarning(`Skipped dangling symlink at ${curRel}.`);
        return { kind: "skip" };
      }
      if (!isInsideRoot(rootReal, resolved)) {
        onEscape(curRel, linkTarget);
        return { kind: "escaped", target: linkTarget };
      }
      let targetStat: fs.Stats;
      try {
        targetStat = fs.lstatSync(resolved);
      } catch {
        return { kind: "skip" };
      }
      const targetSpecial = specialFileKind(targetStat);
      if (targetSpecial) {
        onWarning(`Skipped symlink to ${targetSpecial} at ${curRel}.`);
        return { kind: "special", fileType: targetSpecial };
      }
      cur = resolved;
      lastStat = targetStat;
      continue;
    }
    lastStat = lst;
  }

  if (!lastStat) return { kind: "dir", realPath: rootReal, isSymlink: false };
  if (lastStat.isDirectory()) return { kind: "dir", realPath: cur, isSymlink: sawSymlink };
  if (lastStat.isFile()) {
    const symlinkTarget = sawSymlink ? toPosix(path.relative(rootReal, cur)) : undefined;
    return { kind: "file", realPath: cur, symlinkTarget };
  }
  return { kind: "skip" };
}

function readSafeUtf8(
  realPath: string,
  rootReal: string,
  relPosix: string,
  budget: { bytesRead: number },
  onWarning: (msg: string) => void,
  onTruncated: (reason: string) => void,
  limits: { maxFileBytes?: number; maxTotalBytes?: number } = {},
): { text: string; bytes: number } | null {
  const maxFile = limits.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotal = limits.maxTotalBytes ?? MAX_TOTAL_BYTES;
  if (!isInsideRoot(rootReal, realPath)) return null;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd = -1;
  try {
    fd = fs.openSync(realPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (HAS_PROC_SELF_FD) {
      const fdReal = fs.realpathSync(`/proc/self/fd/${fd}`);
      if (!isInsideRoot(rootReal, fdReal)) {
        onWarning(`Blocked fd containment mismatch at ${relPosix}.`);
        onTruncated(`fd containment mismatch at ${relPosix}`);
        return null;
      }
    }
    if (st.size > maxFile) {
      const msg = `Skipped ${relPosix}: file exceeds ${maxFile} byte cap.`;
      onWarning(msg);
      onTruncated(msg);
      return null;
    }
    if (budget.bytesRead + st.size > maxTotal) {
      const msg = `Skipped ${relPosix}: scan reached ${maxTotal} byte cap.`;
      onWarning(msg);
      onTruncated(msg);
      return null;
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const slice = offset === st.size ? buf : buf.subarray(0, offset);
    budget.bytesRead += slice.length;
    return { text: slice.toString("utf8"), bytes: slice.length };
  } catch (err) {
    const msg = `Could not read ${relPosix}: ${err instanceof Error ? err.message : String(err)}`;
    onWarning(msg);
    onTruncated(msg);
    return null;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function pathExistsInsideRoot(rootReal: string, relPosix: string): boolean {
  const abs = path.resolve(rootReal, ...relPosix.split("/"));
  if (!isInsideRoot(rootReal, abs)) return false;
  const noop = () => {};
  const inspected = inspectPathWithinRoot(rootReal, abs, relPosix, noop, noop);
  return inspected.kind === "file" || inspected.kind === "dir";
}

function collectRootLinkedDocsFromFs(
  rootReal: string,
  docs: ScannedDoc[],
  seenPaths: Set<string>,
  budget: { bytesRead: number },
  onEscape: (rel: string, target: string) => void,
  onWarning: (msg: string) => void,
  onTruncated: (reason: string) => void,
): void {
  for (const rootDoc of docs.filter((d) => d.tier === "always-on")) {
    const baseDir = path.dirname(path.join(rootReal, ...rootDoc.path.split("/")));
    for (const linked of extractRootLinkedDocPaths(rootDoc.text)) {
      const absLinked = path.resolve(baseDir, linked);
      if (!isInsideRoot(rootReal, absLinked)) {
        onEscape(linked, absLinked);
        continue;
      }
      const relPosix = toPosix(path.relative(rootReal, absLinked));
      if (!relPosix || seenPaths.has(relPosix) || isIgnoredRelPath(relPosix)) continue;
      const inspected = inspectPathWithinRoot(rootReal, absLinked, relPosix, onEscape, onWarning);
      if (inspected.kind !== "file") continue;
      const read = readSafeUtf8(inspected.realPath, rootReal, relPosix, budget, onWarning, onTruncated);
      if (!read) continue;
      seenPaths.add(relPosix);
      docs.push({
        path: relPosix,
        realPath: inspected.realPath,
        tier: "reference-doc",
        tierReason: "root-linked-doc",
        bytes: read.bytes,
        lines: countLines(read.text),
        tokens: estimateTokens(read.bytes),
        text: read.text,
        symlinkTarget: inspected.symlinkTarget,
      });
    }
  }
}

interface BackingLimits {
  maxBackingBytes?: number;
  maxBackingFiles?: number;
}

function collectDocsFromFs(
  rootReal: string,
  includeDocs: boolean,
  maxWalkEntries: number,
  checkInvariants: boolean,
  backingLimits: BackingLimits = {},
): TreeScanData {
  const docs: ScannedDoc[] = [];
  const escapeFindings: BloatFinding[] = [];
  const warnings: string[] = [];
  const truncatedReasons: string[] = [];
  const seenPaths = new Set<string>();
  const seenEscapes = new Set<string>();
  const walkedFiles: string[] = [];
  const gitignoredDirs = findGitignoredDirs(rootReal);
  const budget = { entries: 0, bytesRead: 0, symlinkDirs: 0, depthWarned: false };

  const onWarning = (msg: string) => { warnings.push(msg); };
  const onTruncated = (reason: string) => { truncatedReasons.push(reason); };
  const onEscape = (rel: string, target: string) => {
    if (seenEscapes.has(rel)) return;
    seenEscapes.add(rel);
    escapeFindings.push(makeEscapeFinding(rel, target));
    warnings.push(`Blocked path escape at ${rel} -> ${target}`);
  };

  const maybeAddDoc = (relPosix: string, realPath: string, symlinkTarget?: string) => {
    if (seenPaths.has(relPosix)) return;
    const isAgent = isBillableAgentPath(relPosix);
    const refReason = includeDocs ? isReferenceDocPath(relPosix) : null;
    if (!isAgent && !refReason) return;
    const read = readSafeUtf8(realPath, rootReal, relPosix, budget, onWarning, onTruncated);
    if (!read) return;
    const classified = isAgent ? classifyAgentFile(relPosix, read.text) : null;
    if (!classified && !refReason) return;
    seenPaths.add(relPosix);
    docs.push({
      path: relPosix,
      realPath,
      tier: classified ? classified.tier : "reference-doc",
      tierReason: classified ? classified.reason : refReason!,
      bytes: read.bytes,
      lines: countLines(read.text),
      tokens: estimateTokens(read.bytes),
      text: read.text,
      symlinkTarget,
    });
  };

  const walk = (dirAbs: string, relPrefix: string, depth: number, ancestors: Set<string>) => {
    if (depth > MAX_DIR_DEPTH) {
      if (!budget.depthWarned) {
        budget.depthWarned = true;
        const msg = `Walk reached depth cap (${MAX_DIR_DEPTH}) at ${relPrefix || "."}.`;
        onWarning(msg);
        onTruncated(msg);
      }
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => {
        // Visit files before directories so root always-on files are never starved by deep subtrees
        const aDir = a.isDirectory() ? 1 : 0;
        const bDir = b.isDirectory() ? 1 : 0;
        return aDir - bDir || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      });
    } catch {
      const msg = `Skipped unreadable directory ${relPrefix || "."}.`;
      onWarning(msg);
      onTruncated(msg);
      return;
    }
    for (const entry of entries) {
      if (++budget.entries > maxWalkEntries) {
        if (budget.entries === maxWalkEntries + 1) {
          const msg = `Walk reached ${maxWalkEntries} entry cap.`;
          onWarning(msg);
          onTruncated(msg);
        }
        return;
      }
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (IGNORED_DIRS.has(entry.name) || isIgnoredRelPath(relPosix)) continue;
      const absPath = path.join(dirAbs, entry.name);

      if (entry.isDirectory()) {
        if (isGitignoredDir(relPosix, gitignoredDirs)) continue;
        let realDir: string;
        try {
          realDir = fs.realpathSync(absPath);
        } catch {
          const msg = `Skipped unreadable directory ${relPosix}.`;
          onWarning(msg);
          onTruncated(msg);
          continue;
        }
        if (isInsideRoot(rootReal, realDir) && isGitignoredDir(toPosix(path.relative(rootReal, realDir)), gitignoredDirs)) continue;
        if (!ancestors.has(realDir)) {
          ancestors.add(realDir);
          walk(absPath, relPosix, depth + 1, ancestors);
          ancestors.delete(realDir);
        }
        continue;
      }
      if (entry.isSymbolicLink()) {
        const inspected = inspectPathWithinRoot(rootReal, absPath, relPosix, onEscape, onWarning);
        if (inspected.kind === "dir") {
          const targetRel = toPosix(path.relative(rootReal, inspected.realPath));
          if (isIgnoredRelPath(targetRel) || isGitignoredDir(targetRel, gitignoredDirs) || ancestors.has(inspected.realPath)) continue;
          if (++budget.symlinkDirs > MAX_SYMLINK_DIRS) {
            if (budget.symlinkDirs === MAX_SYMLINK_DIRS + 1) {
              const msg = `Walk reached ${MAX_SYMLINK_DIRS} symlinked-directory cap.`;
              onWarning(msg);
              onTruncated(msg);
            }
            continue;
          }
          ancestors.add(inspected.realPath);
          walk(absPath, relPosix, depth + 1, ancestors);
          ancestors.delete(inspected.realPath);
          continue;
        }
        if (inspected.kind === "file") {
          walkedFiles.push(relPosix);
          maybeAddDoc(relPosix, inspected.realPath, inspected.symlinkTarget);
        }
        continue;
      }
      if (entry.isFile()) {
        walkedFiles.push(relPosix);
        if (!isBillableAgentPath(relPosix) && !(includeDocs && isReferenceDocPath(relPosix))) continue;
        const inspected = inspectPathWithinRoot(rootReal, absPath, relPosix, onEscape, onWarning);
        if (inspected.kind === "file") maybeAddDoc(relPosix, inspected.realPath, inspected.symlinkTarget);
        continue;
      }
      if (isBillableAgentPath(relPosix) || (includeDocs && isReferenceDocPath(relPosix))) {
        const inspected = inspectPathWithinRoot(rootReal, absPath, relPosix, onEscape, onWarning);
        if (inspected.kind === "special") onTruncated(`skipped ${inspected.fileType} at ${relPosix}`);
      }
    }
  };

  walk(rootReal, "", 0, new Set([rootReal]));
  if (includeDocs) collectRootLinkedDocsFromFs(rootReal, docs, seenPaths, budget, onEscape, onWarning, onTruncated);
  return finalizeFsScan(rootReal, docs, walkedFiles, escapeFindings, warnings, truncatedReasons, checkInvariants, backingLimits);
}

function finalizeFsScan(
  rootReal: string,
  docs: ScannedDoc[],
  walkedFiles: string[],
  escapeFindings: BloatFinding[],
  warnings: string[],
  truncatedReasons: string[],
  checkInvariants: boolean,
  backingLimits: BackingLimits,
): TreeScanData {
  const deduped = markSymlinkDeduplication(docs);
  const hasSuffix = (suffix: string) => walkedFiles.some((f) => f.endsWith(`/${suffix}`));
  const backingTruncatedReasons: string[] = [];
  const auxBudget = { bytesRead: 0 };
  const auxCache = new Map<string, string | null>();
  const readRootText = (relPosix: string): string | null => {
    if (auxCache.has(relPosix)) return auxCache.get(relPosix)!;
    const abs = path.resolve(rootReal, ...relPosix.split("/"));
    const inspected = inspectPathWithinRoot(rootReal, abs, relPosix, () => {}, () => {});
    if (inspected.kind !== "file") { auxCache.set(relPosix, null); return null; }
    const read = readSafeUtf8(
      inspected.realPath, rootReal, relPosix, auxBudget,
      (w) => warnings.push(w), (r) => backingTruncatedReasons.push(r),
    );
    const val = read ? read.text : null;
    auxCache.set(relPosix, val);
    return val;
  };
  const pathExists = (rel: string) => pathExistsInsideRoot(rootReal, rel);
  const bloat = runStaticBloatChecks(deduped, pathExists, readRootText, hasSuffix);
  let invariants: BloatFinding[] = [];
  if (checkInvariants) {
    const backingBudget = { bytesRead: 0 };
    const readBackingText = (relPosix: string, maxFileBytes: number, remainingBytes: number): string | null => {
      const abs = path.resolve(rootReal, ...relPosix.split("/"));
      const inspected = inspectPathWithinRoot(rootReal, abs, relPosix, () => {}, (w) => {
        warnings.push(w);
        backingTruncatedReasons.push(w);
      });
      if (inspected.kind !== "file") return null;
      if (path.posix.basename(relPosix).toLowerCase() === ".gitignore" && inspected.symlinkTarget !== undefined) return null;
      const read = readSafeUtf8(
        inspected.realPath,
        rootReal,
        relPosix,
        backingBudget,
        (w) => warnings.push(w),
        (r) => backingTruncatedReasons.push(r),
        { maxFileBytes, maxTotalBytes: backingBudget.bytesRead + remainingBytes },
      );
      return read ? read.text : null;
    };
    const backingIndex = buildBackingIndex(walkedFiles, readBackingText, {
      ...(backingLimits.maxBackingBytes !== undefined ? { maxTotalBytes: backingLimits.maxBackingBytes } : {}),
      ...(backingLimits.maxBackingFiles !== undefined ? { maxFiles: backingLimits.maxBackingFiles } : {}),
      ignoreCase: resolveGitignoreIgnoreCase(rootReal),
      onWarning: (w) => warnings.push(w),
      onTruncated: (r) => backingTruncatedReasons.push(r),
    });
    invariants = detectProseOnlyInvariants(deduped, { backingIndex, pathExists, readText: readRootText });
  }
  return {
    docs: deduped,
    findings: sortFindings([...escapeFindings, ...bloat, ...invariants]),
    warnings,
    truncatedReasons,
    backingTruncatedReasons,
  };
}

function evaluateBudget(
  alwaysOn: TierSummary,
  truncatedReasons: string[],
  budgetTokens?: number,
  budgetBytes?: number,
): BudgetCheckResult | undefined {
  if (budgetTokens === undefined && budgetBytes === undefined) return undefined;
  const violations: string[] = [];
  if (truncatedReasons.length > 0) {
    violations.push(
      `scan incomplete (always-on total may be understated): ${truncatedReasons.slice(0, 3).join("; ")}`,
    );
  }
  if (budgetTokens !== undefined && alwaysOn.tokens > budgetTokens) {
    violations.push(
      `always-on estimated tokens (${alwaysOn.tokens}) exceed budget (${budgetTokens}) by +${alwaysOn.tokens - budgetTokens}`,
    );
  }
  if (budgetBytes !== undefined && alwaysOn.bytes > budgetBytes) {
    violations.push(
      `always-on bytes (${alwaysOn.bytes}) exceed budget (${budgetBytes}) by +${alwaysOn.bytes - budgetBytes}`,
    );
  }
  return {
    passed: violations.length === 0,
    ...(budgetTokens !== undefined ? { maxTokens: budgetTokens } : {}),
    actualTokens: alwaysOn.tokens,
    ...(budgetBytes !== undefined ? { maxBytes: budgetBytes } : {}),
    actualBytes: alwaysOn.bytes,
    violations,
  };
}

function evaluateInvariantGate(
  findings: BloatFinding[],
  truncatedReasons: string[],
  gate: boolean,
): InvariantGateResult | undefined {
  if (!gate) return undefined;
  const count = findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT").length;
  const violations: string[] = [];
  if (truncatedReasons.length > 0) {
    violations.push(`scan incomplete (unbacked invariants may be missed): ${truncatedReasons.slice(0, 3).join("; ")}`);
  }
  if (count > 0) {
    violations.push(`found ${count} unbacked prose-only invariant${count === 1 ? "" : "s"} (W102)`);
  }
  return { passed: violations.length === 0, count, violations };
}

/** Build the complete deterministic prose bill report for a target repository. */
export function buildProseBill(options: ProseBillOptions = {}): ProseBillReport {
  const rootReal = resolveTargetRoot(options.repo ?? process.cwd());
  const includeDocs = Boolean(options.includeDocs);
  const checkInvariants = options.checkInvariants !== false;
  const gate = Boolean(options.gate);
  if (gate && !checkInvariants) {
    throw new ProseBillUsageError("--gate and --no-invariants cannot be used together");
  }
  const maxWalkEntries = options.maxWalkEntries ?? DEFAULT_MAX_WALK_ENTRIES;
  const scan = collectDocsFromFs(rootReal, includeDocs, maxWalkEntries, checkInvariants, {
    maxBackingBytes: options.maxBackingBytes,
    maxBackingFiles: options.maxBackingFiles,
  });
  const summary = summarizeTree(scan.docs);

  let diff: ProseDiffSummary | undefined;
  if (options.diffRef !== undefined) {
    if (!options.diffRef || options.diffRef.startsWith("-")) {
      throw new ProseBillUsageError(`invalid --diff ref '${options.diffRef}'`);
    }
    try {
      const base = collectDocsFromGitRef(rootReal, options.diffRef, includeDocs, options.maxBaseReadBytes, checkInvariants, { maxBackingBytes: options.maxBackingBytes, maxBackingFiles: options.maxBackingFiles });
      diff = computeProseDiff(options.diffRef, base.baseSha, base.data, summary, scan.findings.length);
      for (const w of base.data.warnings) scan.warnings.push(`[diff base] ${w}`);
      for (const t of base.data.truncatedReasons) scan.truncatedReasons.push(`[diff base] ${t}`);
      for (const t of base.data.backingTruncatedReasons ?? []) {
        (scan.backingTruncatedReasons ??= []).push(`[diff base] ${t}`);
      }
      for (const ignored of findGitignoredFiles(rootReal, summary.files)) {
        scan.warnings.push(
          `Billed head file '${ignored}' is gitignored and absent from tracked git ref '${options.diffRef}'.`,
        );
      }
    } catch (err) {
      throw new ProseBillError(err instanceof Error ? err.message : String(err));
    }
  }
  const backingTrunc = scan.backingTruncatedReasons ?? [];
  const allTrunc = [...scan.truncatedReasons, ...backingTrunc];
  const budget = evaluateBudget(summary.tiers["always-on"], scan.truncatedReasons, options.budgetTokens, options.budgetBytes);
  const invariantGate = evaluateInvariantGate(scan.findings, allTrunc, gate);

  return {
    schemaVersion: 1,
    repo: rootReal,
    includeDocs,
    truncated: allTrunc.length > 0,
    tokenDivisor: TOKEN_DIVISOR,
    tokenEstimateErrorPct: TOKEN_ESTIMATE_ERROR_PCT,
    reReadTurns: RE_READ_TURNS,
    tiers: summary.tiers,
    totals: summary.totals,
    files: summary.files,
    findings: scan.findings,
    warnings: scan.warnings,
    ...(budget ? { budget } : {}),
    ...(invariantGate ? { invariantGate } : {}),
    ...(diff ? { diff } : {}),
    ok: (budget ? budget.passed : true) && (invariantGate ? invariantGate.passed : true),
  };
}

function parsePositiveInt(flag: string, raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new ProseBillUsageError(`${flag} requires a non-negative integer, got '${raw ?? ""}'`);
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ProseBillUsageError(`${flag} requires a non-negative integer, got '${raw}'`);
  }
  return n;
}

/** CLI entry point for bin/gstack-prose-bill. Returns POSIX exit code (0, 1, or 2). */
export function proseBillMain(argv: string[]): number {
  let repo: string | undefined;
  let includeDocs = false;
  let json = false;
  let markdown = false;
  let budgetTokens: number | undefined;
  let budgetBytes: number | undefined;
  let diffRef: string | undefined;
  let checkInvariants = true;
  let gate = false;
  let issueDrafts = false;
  let endOfFlags = false;

  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (!endOfFlags) {
        if (arg === "-h" || arg === "--help") {
          process.stdout.write(USAGE + "\n");
          return 0;
        }
        if (arg === "--") { endOfFlags = true; continue; }
        if (arg === "--include-docs") { includeDocs = true; continue; }
        if (arg === "--json") { json = true; continue; }
        if (arg === "--markdown") { markdown = true; continue; }
        if (arg === "--gate") { gate = true; continue; }
        if (arg === "--issue-drafts") { issueDrafts = true; continue; }
        if (arg === "--no-invariants") { checkInvariants = false; continue; }
        if (arg === "--repo") {
          const val = argv[++i];
          if (!val) throw new ProseBillUsageError("--repo requires a directory path");
          if (repo !== undefined) throw new ProseBillUsageError("repository directory specified more than once");
          repo = val;
          continue;
        }
        if (arg === "--budget") { budgetTokens = parsePositiveInt("--budget", argv[++i]); continue; }
        if (arg === "--budget-bytes") { budgetBytes = parsePositiveInt("--budget-bytes", argv[++i]); continue; }
        if (arg === "--diff") {
          const val = argv[++i];
          if (!val) throw new ProseBillUsageError("--diff requires a git ref");
          diffRef = val;
          continue;
        }
        if (arg.startsWith("-")) throw new ProseBillUsageError(`unknown option '${arg}'`);
      }
      if (repo !== undefined) throw new ProseBillUsageError(`unexpected extra argument '${arg}'`);
      repo = arg;
    }

    if (json && markdown) {
      throw new ProseBillUsageError("--json and --markdown cannot be used together");
    }
    if (issueDrafts && !checkInvariants) {
      throw new ProseBillUsageError("--issue-drafts and --no-invariants cannot be used together");
    }
    if (json && issueDrafts) {
      throw new ProseBillUsageError("--json and --issue-drafts cannot be used together (JSON already includes structured PROSE_ONLY_INVARIANT findings)");
    }

    const report = buildProseBill({ repo, includeDocs, budgetTokens, budgetBytes, diffRef, checkInvariants, gate });
    const out = json
      ? JSON.stringify(report, null, 2) + "\n"
      : markdown
        ? renderProseBillMarkdown(report, { issueDrafts })
        : renderProseBillText(report, { issueDrafts });
    process.stdout.write(out);
    return report.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof ProseBillUsageError) {
      process.stderr.write(`gstack-prose-bill: ${err.message}\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`gstack-prose-bill: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
