/**
 * Read-only git ref tree reader, tier summarization, and delta calculator for
 * `bin/gstack-prose-bill --diff <base-ref>`.
 *
 * Zero third-party dependencies, zero working-tree writes. Reads git trees via
 * `git ls-tree --full-tree` and `git cat-file --batch` using lib/spawn-sync.ts.
 */
import * as path from "node:path";
import { estimateTokens, RE_READ_TURNS } from "./context-bill";
import { spawnSync } from "./spawn-sync";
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
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_GIT_SYMLINKS = 500;
const MAX_SYMLINK_EXPANDED_FILES = 5_000;

export const IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", ".output",
  ".next", ".nuxt", ".svelte-kit", ".venv", "venv", "target",
  "vendor", ".turbo", ".cache", "coverage", "__pycache__",
  ".pytest_cache", ".mypy_cache", ".tox",
]);

const IGNORED_FIXTURE_PREFIXES = [
  "test/fixtures/",
  "tests/fixtures/",
  "__tests__/fixtures/",
  "__fixtures__/",
];

const INTERESTING_SYMLINK_DIRS = new Set([
  ".cursor/rules", ".claude/rules", ".claude/skills", ".claude/commands",
  ".claude/agents", ".codex/skills", ".agents/skills", ".cursor/skills",
  ".github/instructions", "skills", "docs/adr", "docs/adrs", "docs/architecture",
]);

export function isIgnoredRelPath(relPosix: string): boolean {
  for (const part of relPosix.split("/")) {
    if (IGNORED_DIRS.has(part)) return true;
  }
  const lower = relPosix.toLowerCase();
  for (const prefix of IGNORED_FIXTURE_PREFIXES) {
    if (lower.startsWith(prefix) || lower + "/" === prefix) return true;
  }
  return false;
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
    files: 0,
    uniqueFiles: 0,
    bytes: 0,
    lines: 0,
    tokens: 0,
    reRead10: 0,
    reRead25: 0,
  });
  const tiers: Record<ProseTier, TierSummary> = {
    "always-on": empty(),
    scoped: empty(),
    "on-demand": empty(),
    "reference-doc": empty(),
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

function runGit(rootReal: string, args: string[], input?: string): { ok: boolean; stdout: Buffer; stderr: string } {
  const res = spawnSync("git", ["-C", rootReal, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    input,
  });
  return {
    ok: res.status === 0 && !res.error,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout ?? ""), "utf8"),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? ""),
  };
}

/** Return which repo-relative head paths are matched by .gitignore rules. */
export function findGitignoredFiles(rootReal: string, relPaths: string[]): string[] {
  if (relPaths.length === 0) return [];
  const res = runGit(rootReal, ["check-ignore", "-z", "--stdin"], relPaths.join("\0") + "\0");
  if (!res.ok) return [];
  return res.stdout.toString("utf8").split("\0").filter(Boolean);
}

function batchReadGitBlobs(rootReal: string, oids: string[]): Map<string, Buffer> {
  const unique = [...new Set(oids)];
  const map = new Map<string, Buffer>();
  if (unique.length === 0) return map;
  const res = runGit(rootReal, ["cat-file", "--batch"], `${unique.join("\n")}\n`);
  if (!res.ok) throw new Error(`git cat-file failed: ${res.stderr.trim() || "unknown error"}`);
  const buf = res.stdout;
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    const parts = header.split(" ");
    const oid = parts[0]!;
    if (parts[1] === "missing") continue;
    const size = Number.parseInt(parts[2] ?? "0", 10);
    if (!Number.isFinite(size) || size < 0 || pos + size > buf.length) break;
    map.set(oid, buf.subarray(pos, pos + size));
    pos += size + 1;
  }
  return map;
}

function listGitTree(rootReal: string, baseSha: string, prefix: string): Map<string, GitTreeEntry> {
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
  for (const rec of ls.stdout.toString("utf8").split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = rec.slice(0, tab).split(" ");
    const relPath = rec.slice(tab + 1);
    if (type !== "blob" || !mode || !oid || !relPath || isIgnoredRelPath(relPath)) continue;
    byPath.set(relPath, { mode, oid, path: relPath });
  }
  return byPath;
}

function expandGitSymlinks(
  rootReal: string,
  byPath: Map<string, GitTreeEntry>,
): { virtuals: VirtualFile[]; escapes: BloatFinding[]; warnings: string[] } {
  const symlinkEntries = [...byPath.values()].filter((e) => e.mode === "120000");
  const virtuals: VirtualFile[] = [];
  const escapes: BloatFinding[] = [];
  const warnings: string[] = [];
  if (symlinkEntries.length === 0) return { virtuals, escapes, warnings };

  const limited = symlinkEntries.slice(0, MAX_GIT_SYMLINKS);
  if (symlinkEntries.length > MAX_GIT_SYMLINKS) {
    warnings.push(`Git tree symlink expansion capped at ${MAX_GIT_SYMLINKS} symlinks.`);
  }
  const linkBlobs = batchReadGitBlobs(rootReal, limited.map((e) => e.oid));
  const regularEntries = [...byPath.values()].filter((e) => e.mode !== "120000");

  for (const sym of limited) {
    const targetRaw = (linkBlobs.get(sym.oid)?.toString("utf8") ?? "").trim();
    if (!targetRaw) continue;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(sym.path), targetRaw));
    if (resolved === ".." || resolved.startsWith("../") || path.posix.isAbsolute(targetRaw)) {
      if (isBillableAgentPath(sym.path) || INTERESTING_SYMLINK_DIRS.has(sym.path.toLowerCase())) {
        escapes.push(makeEscapeFinding(sym.path, targetRaw));
        warnings.push(`Blocked git symlink escape at ${sym.path} -> ${targetRaw}`);
      }
      continue;
    }
    const targetFile = byPath.get(resolved);
    if (targetFile && targetFile.mode !== "120000") {
      virtuals.push({ path: sym.path, realPath: resolved, oid: targetFile.oid, symlinkTarget: resolved });
      continue;
    }
    if (isIgnoredRelPath(resolved)) continue;
    const dirPrefix = resolved === "." ? "" : `${resolved}/`;
    for (const reg of regularEntries) {
      if (dirPrefix && !reg.path.startsWith(dirPrefix)) continue;
      if (!dirPrefix) continue;
      const sub = reg.path.slice(dirPrefix.length);
      const virtPath = `${sym.path}/${sub}`;
      if (byPath.has(virtPath) || isIgnoredRelPath(virtPath)) continue;
      if (virtuals.length >= MAX_SYMLINK_EXPANDED_FILES) {
        warnings.push(`Git tree symlink expansion reached ${MAX_SYMLINK_EXPANDED_FILES} file cap.`);
        return { virtuals, escapes, warnings };
      }
      virtuals.push({ path: virtPath, realPath: reg.path, oid: reg.oid, symlinkTarget: reg.path });
    }
  }
  return { virtuals, escapes, warnings };
}

function collectGitLinkedDocs(
  rootReal: string,
  docs: ScannedDoc[],
  seenPaths: Set<string>,
  byPath: Map<string, GitTreeEntry>,
  blobs: Map<string, Buffer>,
): void {
  const linkedPaths: string[] = [];
  const linkedOids: string[] = [];
  for (const rootDoc of docs.filter((d) => d.tier === "always-on")) {
    const dir = path.posix.dirname(rootDoc.path);
    for (const linked of extractRootLinkedDocPaths(rootDoc.text)) {
      const norm = path.posix.normalize(dir === "." ? linked : path.posix.join(dir, linked));
      if (norm === ".." || norm.startsWith("../") || path.posix.isAbsolute(linked)) continue;
      if (seenPaths.has(norm) || isIgnoredRelPath(norm)) continue;
      const entry = byPath.get(norm);
      if (!entry || entry.mode === "120000") continue;
      linkedPaths.push(norm);
      if (!blobs.has(entry.oid)) linkedOids.push(entry.oid);
    }
  }
  for (const [k, v] of batchReadGitBlobs(rootReal, linkedOids)) blobs.set(k, v);
  for (const rel of linkedPaths) {
    if (seenPaths.has(rel)) continue;
    const entry = byPath.get(rel);
    const buf = entry ? blobs.get(entry.oid) : undefined;
    if (!buf || buf.length > MAX_FILE_BYTES) continue;
    const text = buf.toString("utf8");
    seenPaths.add(rel);
    docs.push({
      path: rel,
      realPath: rel,
      tier: "reference-doc",
      tierReason: "root-linked-doc",
      bytes: buf.length,
      lines: countLines(text),
      tokens: estimateTokens(buf.length),
      text,
    });
  }
}

/** Read and classify agent instruction files at a git ref without touching the working tree. */
export function collectDocsFromGitRef(
  rootReal: string,
  baseRef: string,
  includeDocs: boolean,
): { baseSha: string; data: TreeScanData } {
  const rev = runGit(rootReal, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`]);
  if (!rev.ok) {
    throw new Error(`cannot resolve git ref '${baseRef}': ${rev.stderr.trim() || "not a git repository or unknown ref"}`);
  }
  const baseSha = rev.stdout.toString("utf8").trim();
  const prefixRes = runGit(rootReal, ["rev-parse", "--show-prefix"]);
  const prefix = prefixRes.ok ? prefixRes.stdout.toString("utf8").trim().replace(/\/+$/, "") : "";
  const byPath = listGitTree(rootReal, baseSha, prefix);
  const { virtuals, escapes, warnings } = expandGitSymlinks(rootReal, byPath);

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

  const blobs = batchReadGitBlobs(rootReal, candidates.map((c) => c.oid));
  const docs: ScannedDoc[] = [];
  const seenPaths = new Set<string>();

  for (const c of candidates) {
    if (seenPaths.has(c.path) || c.path === "package.json" || c.path === "Makefile" || c.path === "makefile") continue;
    const buf = blobs.get(c.oid);
    if (!buf || buf.length > MAX_FILE_BYTES) continue;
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

  if (includeDocs) collectGitLinkedDocs(rootReal, docs, seenPaths, byPath, blobs);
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
  return { baseSha, data: { docs: deduped, findings: sortFindings([...escapes, ...bloat]), warnings } };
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
      baseFiles: b.files,
      headFiles: h.files,
      deltaFiles: h.files - b.files,
      baseBytes: b.bytes,
      headBytes: h.bytes,
      deltaBytes: h.bytes - b.bytes,
      baseTokens: b.tokens,
      headTokens: h.tokens,
      deltaTokens: h.tokens - b.tokens,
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
