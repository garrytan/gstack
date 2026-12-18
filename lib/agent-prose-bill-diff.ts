/**
 * Read-only git ref tree reader, tier summarization, and delta calculator for
 * `bin/gstack-prose-bill --diff <base-ref>`.
 *
 * Zero third-party dependencies, zero working-tree writes, strictly offline
 * (`GIT_NO_LAZY_FETCH=1`, `core.fsmonitor=false`). Reads git trees via
 * `git ls-tree --full-tree`, size-preflights blobs with `cat-file --batch-check`,
 * and chunks `cat-file --batch` reads using lib/spawn-sync.ts.
 */
import * as path from "node:path";
import { estimateTokens, RE_READ_TURNS } from "./context-bill";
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
  batchReadGitBlobs,
  findGitignoredDirs,
  findGitignoredFiles,
  isGitignoredDir,
  resolveGitignoreIgnoreCase,
  runGit,
  type GitByteBudget,
  type GitignoredDirSet,
} from "./agent-prose-bill-git";
import { collectReferencedAuxPaths, detectProseOnlyInvariants } from "./agent-prose-invariants";
import {
  buildBackingIndex,
  classifyBackingPath,
  isCitableEnforcementPath,
  MAX_BACKING_BYTES,
  MAX_BACKING_FILE_BYTES,
  MAX_BACKING_FILES,
  selectBackingPaths,
} from "./agent-prose-invariants-backing";

export { findGitignoredDirs, findGitignoredFiles, isGitignoredDir, type GitignoredDirSet };

export interface ProseFileEntry {
  path: string;
  tier: ProseTier;
  tierReason: string;
  bytes: number;
  lines: number;
  tokens: number;
  reRead10: number;
  reRead25: number;
  exemptFromSingleTaskAblation: boolean;
  symlinkTarget?: string;
  deduplicated?: boolean;
}

export interface TierSummary {
  files: number;
  uniqueFiles: number;
  bytes: number;
  lines: number;
  tokens: number;
  reRead10: number;
  reRead25: number;
}

export interface ProseDiffTierRow {
  tier: ProseTier;
  baseFiles: number;
  headFiles: number;
  deltaFiles: number;
  baseBytes: number;
  headBytes: number;
  deltaBytes: number;
  baseTokens: number;
  headTokens: number;
  deltaTokens: number;
}

export interface ProseDiffFileRow {
  path: string;
  status: "added" | "removed" | "modified";
  tier: ProseTier;
  baseBytes: number;
  headBytes: number;
  deltaBytes: number;
  baseTokens: number;
  headTokens: number;
  deltaTokens: number;
}

export interface ProseDiffSummary {
  baseRef: string;
  baseSha: string;
  tiers: Record<ProseTier, ProseDiffTierRow>;
  totals: { deltaFiles: number; deltaBytes: number; deltaLines: number; deltaTokens: number };
  files: ProseDiffFileRow[];
  findingsDelta: { base: number; head: number; delta: number };
}

export interface TreeScanData {
  docs: ScannedDoc[];
  findings: BloatFinding[];
  warnings: string[];
  truncatedReasons: string[];
  backingTruncatedReasons?: string[];
}

interface GitTreeEntry {
  mode: string;
  oid: string;
  path: string;
}

interface VirtualFile {
  path: string;
  realPath: string;
  oid: string;
  symlinkTarget?: string;
}

export const ALL_TIERS: readonly ProseTier[] = ["always-on", "scoped", "on-demand", "reference-doc"];
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
export const MAX_DIR_DEPTH = 16;
export const MAX_SYMLINK_DIRS = 256;
const MAX_SYMLINK_CHAIN_DEPTH = 8;
const MAX_SYMLINK_EXPANDED_FILES = 5_000;

export const IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", ".output",
  ".next", ".nuxt", ".svelte-kit", ".venv", "venv", "target",
  "vendor", ".turbo", ".cache", "coverage", "__pycache__",
  ".pytest_cache", ".mypy_cache", ".tox",
]);

const NESTED_FIXTURE_RE = /(?:^|\/)(?:(?:test|tests|__tests__)\/fixtures|__fixtures__)(?:\/|$)/i;

const INTERESTING_SYMLINK_DIRS = new Set([
  ".cursor/rules", ".claude/rules", ".claude/skills", ".claude/commands",
  ".claude/agents", ".codex/skills", ".agents/skills", ".cursor/skills",
  ".github/instructions", "skills", "docs/adr", "docs/adrs", "docs/architecture",
]);

export function isIgnoredRelPath(relPosix: string): boolean {
  for (const part of relPosix.split("/")) {
    if (IGNORED_DIRS.has(part)) return true;
  }
  return NESTED_FIXTURE_RE.test(relPosix);
}

export function makeEscapeFinding(relPosix: string, target: string): BloatFinding {
  return {
    code: "SYMLINK_ESCAPE",
    severity: "warning",
    file: relPosix,
    message: `Refused to read '${relPosix}': target '${target}' resolves outside repository root.`,
    suggestion: "Replace external symlinks or parent-escaping links with files inside the repository root.",
  };
}

/** Deduplicate intra-repo symlinks pointing to the same realPath within a tier. */
export function markSymlinkDeduplication(docs: ScannedDoc[]): ScannedDoc[] {
  const sorted = [...docs].sort((a, b) => {
    const aLink = a.symlinkTarget ? 1 : 0;
    const bLink = b.symlinkTarget ? 1 : 0;
    return a.tier.localeCompare(b.tier) || aLink - bLink || a.path.localeCompare(b.path);
  });
  const seenInTier = new Set<string>();
  for (const doc of sorted) {
    const key = `${doc.tier}\0${doc.realPath}`;
    if (seenInTier.has(key)) doc.deduplicated = true;
    else seenInTier.add(key);
  }
  return sorted.sort((a, b) => a.path.localeCompare(b.path));
}

/** Build per-tier summaries, grand totals, and output file entries from scanned docs. */
export function summarizeTree(docs: ScannedDoc[]): {
  tiers: Record<ProseTier, TierSummary>;
  totals: TierSummary;
  files: ProseFileEntry[];
} {
  const empty = (): TierSummary => ({
    files: 0, uniqueFiles: 0, bytes: 0, lines: 0, tokens: 0, reRead10: 0, reRead25: 0,
  });
  const tiers: Record<ProseTier, TierSummary> = {
    "always-on": empty(), scoped: empty(), "on-demand": empty(), "reference-doc": empty(),
  };
  const totals = empty();
  const [t10, t25] = RE_READ_TURNS;

  const files: ProseFileEntry[] = docs.map((d) => {
    const entry: ProseFileEntry = {
      path: d.path,
      tier: d.tier,
      tierReason: d.tierReason,
      bytes: d.bytes,
      lines: d.lines,
      tokens: d.tokens,
      reRead10: d.tokens * t10,
      reRead25: d.tokens * t25,
      exemptFromSingleTaskAblation: d.tier === "on-demand",
      ...(d.symlinkTarget ? { symlinkTarget: d.symlinkTarget } : {}),
      ...(d.deduplicated ? { deduplicated: true } : {}),
    };
    const tierSum = tiers[d.tier];
    tierSum.files += 1;
    totals.files += 1;
    if (!d.deduplicated) {
      tierSum.uniqueFiles += 1;
      tierSum.bytes += d.bytes;
      tierSum.lines += d.lines;
      tierSum.tokens += d.tokens;
      totals.uniqueFiles += 1;
      totals.bytes += d.bytes;
      totals.lines += d.lines;
      totals.tokens += d.tokens;
    }
    return entry;
  });

  for (const tier of ALL_TIERS) {
    tiers[tier].reRead10 = tiers[tier].tokens * t10;
    tiers[tier].reRead25 = tiers[tier].tokens * t25;
  }
  totals.reRead10 = totals.tokens * t10;
  totals.reRead25 = totals.tokens * t25;
  return { tiers, totals, files };
}

function listGitTree(
  rootReal: string,
  baseSha: string,
  prefix: string,
  warnings: string[],
  truncatedReasons: string[],
): Map<string, GitTreeEntry> {
  const treeSpec = prefix ? `${baseSha}:${prefix}` : baseSha;
  if (prefix) {
    const exists = runGit(rootReal, ["cat-file", "-t", treeSpec]);
    if (!exists.ok || exists.stdout.toString("utf8").trim() !== "tree") return new Map();
  }
  const ls = runGit(rootReal, ["ls-tree", "-r", "-z", "--full-tree", treeSpec]);
  if (!ls.ok) {
    throw new Error(`git ls-tree failed for '${treeSpec}': ${ls.stderr.trim() || "unknown error"}`);
  }
  const byPath = new Map<string, GitTreeEntry>();
  let depthWarned = false;
  for (const rec of ls.stdout.toString("utf8").split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = rec.slice(0, tab).split(" ");
    const relPath = rec.slice(tab + 1);
    if (type !== "blob" || !mode || !oid || !relPath || isIgnoredRelPath(relPath)) continue;
    const depth = relPath.split("/").length - 1;
    if (depth > MAX_DIR_DEPTH) {
      if (!depthWarned) {
        depthWarned = true;
        const msg = `Git tree reached depth cap (${MAX_DIR_DEPTH}) at ${relPath}.`;
        warnings.push(msg);
        truncatedReasons.push(msg);
      }
      continue;
    }
    byPath.set(relPath, { mode, oid, path: relPath });
  }
  return byPath;
}

function resolveGitLinkChain(
  startPath: string,
  byPath: Map<string, GitTreeEntry>,
  linkTargets: Map<string, string>,
): { kind: "file"; entry: GitTreeEntry } | { kind: "dir"; relDir: string } | { kind: "escaped"; raw: string } | { kind: "missing" } {
  const queue = startPath.split("/");
  const resolved: string[] = [];
  let hops = 0;
  let lastRaw = "";

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length === 0) return { kind: "escaped", raw: lastRaw || ".." };
      resolved.pop();
      continue;
    }
    resolved.push(seg);
    const cur = resolved.join("/");
    const entry = byPath.get(cur);
    if (entry?.mode === "120000") {
      if (++hops > MAX_SYMLINK_CHAIN_DEPTH) return { kind: "missing" };
      const raw = linkTargets.get(cur);
      if (!raw) return { kind: "missing" };
      if (path.posix.isAbsolute(raw)) return { kind: "escaped", raw };
      lastRaw = raw;
      resolved.pop();
      queue.unshift(...raw.split("/"));
    }
  }
  if (resolved.length === 0) return { kind: "dir", relDir: "." };
  const finalPath = resolved.join("/");
  const target = byPath.get(finalPath);
  if (target && target.mode !== "120000") return { kind: "file", entry: target };
  return { kind: "dir", relDir: finalPath };
}

function expandGitSymlinks(
  rootReal: string,
  byPath: Map<string, GitTreeEntry>,
  includeDocs: boolean,
  checkInvariants: boolean,
  byteBudget: GitByteBudget,
  warnings: string[],
  truncatedReasons: string[],
): { virtuals: VirtualFile[]; escapes: BloatFinding[]; linkTargets: Map<string, string> } {
  const allSymlinks = [...byPath.values()].filter((e) => e.mode === "120000");
  const virtuals: VirtualFile[] = [];
  const escapes: BloatFinding[] = [];
  const linkTargets = new Map<string, string>();
  if (allSymlinks.length === 0) return { virtuals, escapes, linkTargets };

  const oversizeLinks = new Set<string>();
  const linkBlobs = batchReadGitBlobs(
    rootReal,
    allSymlinks.map((e) => e.oid),
    4096,
    oversizeLinks,
    byteBudget,
    warnings,
    truncatedReasons,
  );
  for (const sym of allSymlinks) {
    const raw = (linkBlobs.get(sym.oid)?.toString("utf8") ?? "").trim();
    if (raw) linkTargets.set(sym.path, raw);
  }

  // Prioritize billable file symlinks without cap; apply shared MAX_SYMLINK_DIRS cap to symlinked directories
  const regularEntries = [...byPath.values()].filter((e) => e.mode !== "120000");
  let expandedDirCount = 0;

  for (const sym of allSymlinks) {
    const res = resolveGitLinkChain(sym.path, byPath, linkTargets);
    if (res.kind === "escaped") {
      if (
        isBillableAgentPath(sym.path) ||
        (includeDocs && isReferenceDocPath(sym.path) !== null) ||
        INTERESTING_SYMLINK_DIRS.has(sym.path.toLowerCase()) ||
        (checkInvariants && (classifyBackingPath(sym.path) !== null || sym.path.endsWith(".tmpl") || isCitableEnforcementPath(sym.path)))
      ) {
        escapes.push(makeEscapeFinding(sym.path, res.raw));
        warnings.push(`Blocked git symlink escape at ${sym.path} -> ${res.raw}`);
      }
      continue;
    }
    if (res.kind === "file") {
      virtuals.push({ path: sym.path, realPath: res.entry.path, oid: res.entry.oid, symlinkTarget: res.entry.path });
      continue;
    }
    if (res.kind !== "dir" || isIgnoredRelPath(res.relDir)) continue;
    const dirPrefix = res.relDir === "." ? "" : `${res.relDir}/`;
    if (!dirPrefix) continue;
    const matching = regularEntries.filter((r) => r.path.startsWith(dirPrefix));
    if (matching.length === 0) continue;
    if (++expandedDirCount > MAX_SYMLINK_DIRS) {
      if (expandedDirCount === MAX_SYMLINK_DIRS + 1) {
        const msg = `Git tree symlinked-directory expansion reached ${MAX_SYMLINK_DIRS} cap.`;
        warnings.push(msg);
        truncatedReasons.push(msg);
      }
      continue;
    }
    for (const reg of matching) {
      const virtPath = `${sym.path}/${reg.path.slice(dirPrefix.length)}`;
      if (byPath.has(virtPath) || isIgnoredRelPath(virtPath)) continue;
      if (virtuals.length >= MAX_SYMLINK_EXPANDED_FILES) {
        const msg = `Git tree symlink expansion reached ${MAX_SYMLINK_EXPANDED_FILES} file cap.`;
        warnings.push(msg);
        truncatedReasons.push(msg);
        return { virtuals, escapes, linkTargets };
      }
      virtuals.push({ path: virtPath, realPath: reg.path, oid: reg.oid, symlinkTarget: reg.path });
    }
  }
  return { virtuals, escapes, linkTargets };
}

function collectGitLinkedDocs(
  rootReal: string,
  docs: ScannedDoc[],
  seenPaths: Set<string>,
  byPath: Map<string, GitTreeEntry>,
  virtualByPath: Map<string, VirtualFile>,
  linkTargets: Map<string, string>,
  blobs: Map<string, Buffer>,
  oversizeOids: Set<string>,
  byteBudget: GitByteBudget,
  escapes: BloatFinding[],
  warnings: string[],
  truncatedReasons: string[],
): void {
  const linkedFiles: VirtualFile[] = [];
  const linkedOids: string[] = [];
  const queuedPaths = new Set<string>();
  const seenEscapes = new Set(escapes.map((e) => e.file));
  for (const rootDoc of docs.filter((d) => d.tier === "always-on")) {
    const dir = path.posix.dirname(rootDoc.path);
    for (const linked of extractRootLinkedDocPaths(rootDoc.text)) {
      if (path.posix.isAbsolute(linked)) continue;
      const norm = path.posix.normalize(dir === "." ? linked : path.posix.join(dir, linked));
      if (norm === ".." || norm.startsWith("../")) continue;
      if (seenPaths.has(norm) || queuedPaths.has(norm) || isIgnoredRelPath(norm)) continue;
      const entry = byPath.get(norm);
      let resolved: VirtualFile | null = null;
      if (entry && entry.mode !== "120000") {
        resolved = { path: norm, realPath: norm, oid: entry.oid };
      } else if (entry?.mode === "120000") {
        const chain = resolveGitLinkChain(norm, byPath, linkTargets);
        if (chain.kind === "escaped") {
          if (!seenEscapes.has(norm)) {
            seenEscapes.add(norm);
            escapes.push(makeEscapeFinding(norm, chain.raw));
            warnings.push(`Blocked git symlink escape at ${norm} -> ${chain.raw}`);
          }
          continue;
        }
        if (chain.kind === "file" && !isIgnoredRelPath(chain.entry.path)) {
          resolved = {
            path: norm,
            realPath: chain.entry.path,
            oid: chain.entry.oid,
            symlinkTarget: chain.entry.path,
          };
        }
      } else if (virtualByPath.has(norm)) {
        resolved = virtualByPath.get(norm)!;
      }
      if (!resolved) continue;
      queuedPaths.add(norm);
      linkedFiles.push(resolved);
      if (!blobs.has(resolved.oid) && !oversizeOids.has(resolved.oid)) linkedOids.push(resolved.oid);
    }
  }
  const fetched = batchReadGitBlobs(rootReal, linkedOids, MAX_FILE_BYTES, oversizeOids, byteBudget, warnings, truncatedReasons);
  for (const [k, v] of fetched) blobs.set(k, v);
  for (const vf of linkedFiles) {
    if (seenPaths.has(vf.path)) continue;
    if (oversizeOids.has(vf.oid)) {
      const msg = `Skipped base blob '${vf.path}': exceeds ${MAX_FILE_BYTES} byte cap.`;
      warnings.push(msg);
      truncatedReasons.push(msg);
      continue;
    }
    const buf = blobs.get(vf.oid);
    if (!buf) continue;
    const text = buf.toString("utf8");
    seenPaths.add(vf.path);
    docs.push({
      path: vf.path,
      realPath: vf.realPath,
      tier: "reference-doc",
      tierReason: "root-linked-doc",
      bytes: buf.length,
      lines: countLines(text),
      tokens: estimateTokens(buf.length),
      text,
      symlinkTarget: vf.symlinkTarget,
    });
  }
}

function resolveGitFileOid(
  rel: string,
  byPath: Map<string, GitTreeEntry>,
  virtualByPath: Map<string, VirtualFile>,
): string | null {
  const raw = rel.replace(/\\/g, "/");
  if (!raw || path.posix.isAbsolute(raw)) return null;
  const norm = path.posix.normalize(raw);
  if (norm === "." || norm === ".." || norm.startsWith("../")) return null;
  const e = byPath.get(norm);
  return e && e.mode !== "120000" ? e.oid : (virtualByPath.get(norm)?.oid ?? null);
}

function collectGitBaseInvariants(
  rootReal: string,
  deduped: ScannedDoc[],
  byPath: Map<string, GitTreeEntry>,
  virtualByPath: Map<string, VirtualFile>,
  warnings: string[],
  backingTruncated: string[],
  limits: { maxBackingBytes?: number; maxBackingFiles?: number } = {},
): BloatFinding[] {
  const maxFiles = limits.maxBackingFiles ?? MAX_BACKING_FILES;
  const maxTotalBytes = limits.maxBackingBytes ?? MAX_BACKING_BYTES;
  // Git opens .gitignore with O_NOFOLLOW and ignores symlinked .gitignore files
  const isSymlinkedGitignore = (p: string): boolean => {
    if (path.posix.basename(p).toLowerCase() !== ".gitignore") return false;
    const e = byPath.get(p);
    return !e || e.mode === "120000";
  };
  const allFiles: string[] = [];
  for (const e of byPath.values()) if (e.mode !== "120000") allFiles.push(e.path);
  for (const v of virtualByPath.values()) if (!isSymlinkedGitignore(v.path)) allFiles.push(v.path);
  const backingPaths = selectBackingPaths(allFiles);
  const backingOids = backingPaths
    .map((p) => resolveGitFileOid(p, byPath, virtualByPath))
    .filter((o): o is string => o !== null);

  const backingOversize = new Set<string>();
  const backingBudget: GitByteBudget = { bytesRead: 0, maxTotalBytes, capped: false };
  const backingBlobs = batchReadGitBlobs(
    rootReal,
    backingOids,
    MAX_BACKING_FILE_BYTES,
    backingOversize,
    backingBudget,
    warnings,
    backingTruncated,
    maxFiles,
  );
  const readBacking = (rel: string): string | null => {
    if (isSymlinkedGitignore(rel)) return null;
    const oid = resolveGitFileOid(rel, byPath, virtualByPath);
    if (!oid) return null;
    if (backingOversize.has(oid)) {
      const m = `Skipped base backing blob '${rel}': exceeds ${MAX_BACKING_FILE_BYTES} byte cap.`;
      warnings.push(m);
      backingTruncated.push(m);
      return null;
    }
    return backingBlobs.get(oid)?.toString("utf8") ?? null;
  };
  const backingIndex = buildBackingIndex(backingPaths, readBacking, {
    maxFiles,
    maxTotalBytes,
    ignoreCase: resolveGitignoreIgnoreCase(rootReal),
    onWarning: (w) => warnings.push(w),
    onTruncated: (r) => backingTruncated.push(r),
  });

  // Selectively prefetch only referenced .tmpl and inline-cited enforcement paths, with lazy fallback
  const refOids = collectReferencedAuxPaths(deduped)
    .map((p) => resolveGitFileOid(p, byPath, virtualByPath))
    .filter((o): o is string => o !== null && !backingBlobs.has(o));
  const auxOversize = new Set<string>();
  const auxBudget: GitByteBudget = { bytesRead: 0, maxTotalBytes: MAX_TOTAL_BYTES, capped: false };
  const auxBlobs = batchReadGitBlobs(rootReal, refOids, MAX_FILE_BYTES, auxOversize, auxBudget, warnings, backingTruncated);
  const auxCache = new Map<string, string | null>();
  const readAux = (rel: string): string | null => {
    if (auxCache.has(rel)) return auxCache.get(rel)!;
    const oid = resolveGitFileOid(rel, byPath, virtualByPath);
    if (!oid) { auxCache.set(rel, null); return null; }
    let buf = backingBlobs.get(oid) ?? auxBlobs.get(oid);
    if (!buf && !auxOversize.has(oid) && !auxBudget.capped) {
      buf = batchReadGitBlobs(rootReal, [oid], MAX_FILE_BYTES, auxOversize, auxBudget, warnings, backingTruncated).get(oid);
      if (buf) auxBlobs.set(oid, buf);
    }
    if (auxOversize.has(oid)) {
      const m = `Skipped base blob '${rel}': exceeds ${MAX_FILE_BYTES} byte cap.`;
      warnings.push(m);
      backingTruncated.push(m);
      auxCache.set(rel, null);
      return null;
    }
    const val = buf ? buf.toString("utf8") : null;
    auxCache.set(rel, val);
    return val;
  };
  return detectProseOnlyInvariants(deduped, {
    backingIndex,
    pathExists: (rel) => resolveGitFileOid(rel, byPath, virtualByPath) !== null,
    readText: readAux,
  });
}

/** Read and classify agent instruction files at a git ref without touching the working tree. */
export function collectDocsFromGitRef(
  rootReal: string,
  baseRef: string,
  includeDocs: boolean,
  maxBaseReadBytes: number = MAX_TOTAL_BYTES,
  checkInvariants: boolean = false,
  backingLimits: { maxBackingBytes?: number; maxBackingFiles?: number } = {},
): { baseSha: string; data: TreeScanData } {
  const rev = runGit(rootReal, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`]);
  if (!rev.ok) {
    throw new Error(`cannot resolve git ref '${baseRef}': ${rev.stderr.trim() || "not a git repository or unknown ref"}`);
  }
  const baseSha = rev.stdout.toString("utf8").trim();
  const prefixRes = runGit(rootReal, ["rev-parse", "--show-prefix"]);
  const prefix = prefixRes.ok ? prefixRes.stdout.toString("utf8").trim().replace(/\/+$/, "") : "";
  const warnings: string[] = [];
  const truncatedReasons: string[] = [];
  const byteBudget: GitByteBudget = { bytesRead: 0, maxTotalBytes: maxBaseReadBytes, capped: false };
  const byPath = listGitTree(rootReal, baseSha, prefix, warnings, truncatedReasons);
  const { virtuals, escapes, linkTargets } = expandGitSymlinks(
    rootReal, byPath, includeDocs, checkInvariants, byteBudget, warnings, truncatedReasons,
  );
  const virtualByPath = new Map(virtuals.map((v) => [v.path, v]));

  const candidates: VirtualFile[] = [];
  for (const entry of byPath.values()) {
    if (entry.mode === "120000") continue;
    const want =
      isBillableAgentPath(entry.path) ||
      (includeDocs && isReferenceDocPath(entry.path) !== null) ||
      entry.path === "package.json" ||
      entry.path === "Makefile" ||
      entry.path === "makefile";
    if (want) candidates.push({ path: entry.path, realPath: entry.path, oid: entry.oid });
  }
  for (const vf of virtuals) {
    if (isBillableAgentPath(vf.path) || (includeDocs && isReferenceDocPath(vf.path) !== null)) {
      candidates.push(vf);
    }
  }

  const oversizeOids = new Set<string>();
  const blobs = batchReadGitBlobs(
    rootReal, candidates.map((c) => c.oid), MAX_FILE_BYTES, oversizeOids, byteBudget, warnings, truncatedReasons,
  );
  const docs: ScannedDoc[] = [];
  const seenPaths = new Set<string>();

  for (const c of candidates) {
    if (seenPaths.has(c.path) || c.path === "package.json" || c.path === "Makefile" || c.path === "makefile") continue;
    if (oversizeOids.has(c.oid)) {
      const msg = `Skipped base blob '${c.path}': exceeds ${MAX_FILE_BYTES} byte cap.`;
      warnings.push(msg);
      truncatedReasons.push(msg);
      continue;
    }
    const buf = blobs.get(c.oid);
    if (!buf) continue;
    const text = buf.toString("utf8");
    const classified = isBillableAgentPath(c.path) ? classifyAgentFile(c.path, text) : null;
    const refReason = includeDocs ? isReferenceDocPath(c.path) : null;
    if (!classified && !refReason) continue;
    seenPaths.add(c.path);
    docs.push({
      path: c.path,
      realPath: c.realPath,
      tier: classified ? classified.tier : "reference-doc",
      tierReason: classified ? classified.reason : refReason!,
      bytes: buf.length,
      lines: countLines(text),
      tokens: estimateTokens(buf.length),
      text,
      symlinkTarget: c.symlinkTarget,
    });
  }

  if (includeDocs) {
    collectGitLinkedDocs(
      rootReal, docs, seenPaths, byPath, virtualByPath, linkTargets, blobs, oversizeOids,
      byteBudget, escapes, warnings, truncatedReasons,
    );
  }
  const deduped = markSymlinkDeduplication(docs);
  const allPaths = [...byPath.keys(), ...virtuals.map((v) => v.path)];
  const allPathSet = new Set(allPaths);
  const hasSuffix = (suffix: string) => allPaths.some((p) => p.endsWith(`/${suffix}`));
  const readText = (rel: string) => {
    const entry = byPath.get(rel);
    if (!entry || entry.mode === "120000") return null;
    const b = blobs.get(entry.oid);
    return b ? b.toString("utf8") : null;
  };
  const bloat = runStaticBloatChecks(deduped, (rel) => allPathSet.has(rel), readText, hasSuffix);
  const backingTruncatedReasons: string[] = [];
  const invariants = checkInvariants
    ? collectGitBaseInvariants(rootReal, deduped, byPath, virtualByPath, warnings, backingTruncatedReasons, backingLimits)
    : [];
  return {
    baseSha,
    data: { docs: deduped, findings: sortFindings([...escapes, ...bloat, ...invariants]), warnings, truncatedReasons, backingTruncatedReasons },
  };
}

/** Compute per-tier, per-file, and total deltas between base ref and current tree. */
export function computeProseDiff(
  baseRef: string,
  baseSha: string,
  baseData: TreeScanData,
  headSummary: { tiers: Record<ProseTier, TierSummary>; totals: TierSummary; files: ProseFileEntry[] },
  headFindingsCount: number,
): ProseDiffSummary {
  const baseSummary = summarizeTree(baseData.docs);
  const tiers = {} as Record<ProseTier, ProseDiffTierRow>;
  for (const tier of ALL_TIERS) {
    const b = baseSummary.tiers[tier];
    const h = headSummary.tiers[tier];
    tiers[tier] = {
      tier,
      baseFiles: b.files, headFiles: h.files, deltaFiles: h.files - b.files,
      baseBytes: b.bytes, headBytes: h.bytes, deltaBytes: h.bytes - b.bytes,
      baseTokens: b.tokens, headTokens: h.tokens, deltaTokens: h.tokens - b.tokens,
    };
  }

  const baseByPath = new Map(baseSummary.files.map((f) => [f.path, f]));
  const headByPath = new Map(headSummary.files.map((f) => [f.path, f]));
  const fileRows: ProseDiffFileRow[] = [];

  for (const p of new Set([...baseByPath.keys(), ...headByPath.keys()])) {
    const b = baseByPath.get(p);
    const h = headByPath.get(p);
    if (!b && h) {
      fileRows.push({
        path: p, status: "added", tier: h.tier,
        baseBytes: 0, headBytes: h.bytes, deltaBytes: h.bytes,
        baseTokens: 0, headTokens: h.tokens, deltaTokens: h.tokens,
      });
    } else if (b && !h) {
      fileRows.push({
        path: p, status: "removed", tier: b.tier,
        baseBytes: b.bytes, headBytes: 0, deltaBytes: -b.bytes,
        baseTokens: b.tokens, headTokens: 0, deltaTokens: -b.tokens,
      });
    } else if (b && h && (b.bytes !== h.bytes || b.tier !== h.tier)) {
      fileRows.push({
        path: p, status: "modified", tier: h.tier,
        baseBytes: b.bytes, headBytes: h.bytes, deltaBytes: h.bytes - b.bytes,
        baseTokens: b.tokens, headTokens: h.tokens, deltaTokens: h.tokens - b.tokens,
      });
    }
  }

  fileRows.sort((a, b) => Math.abs(b.deltaBytes) - Math.abs(a.deltaBytes) || a.path.localeCompare(b.path));
  return {
    baseRef,
    baseSha,
    tiers,
    totals: {
      deltaFiles: headSummary.totals.files - baseSummary.totals.files,
      deltaBytes: headSummary.totals.bytes - baseSummary.totals.bytes,
      deltaLines: headSummary.totals.lines - baseSummary.totals.lines,
      deltaTokens: headSummary.totals.tokens - baseSummary.totals.tokens,
    },
    files: fileRows,
    findingsDelta: { base: baseData.findings.length, head: headFindingsCount, delta: headFindingsCount - baseData.findings.length },
  };
}
