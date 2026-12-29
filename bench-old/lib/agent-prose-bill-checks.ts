/**
 * Deterministic static classification and bloat detectors for bin/gstack-prose-bill.
 *
 * Clean-room implementation inspired by Lauren Tan's pstack /no-prose and
 * Dan McAteer's earn-your-tokens (both MIT; see NOTICE.md). Zero third-party
 * dependencies, zero subprocesses, zero network calls.
 */
import * as path from "node:path";
import { isAgentInstructionFile } from "./repo-trap/unicode";
import { estimateTokens } from "./context-bill";

export type ProseTier = "always-on" | "scoped" | "on-demand" | "reference-doc";

export type BloatFindingCode =
  | "DUPLICATE_HOST_PROSE"
  | "DUPLICATE_BLOCK"
  | "TREE_DUMP"
  | "STALE_REPO_PATH"
  | "RESTATED_SCRIPTS"
  | "SYMLINK_ESCAPE"
  | "PROSE_ONLY_INVARIANT";

export type BloatSeverity = "warning" | "info";

export interface BloatFinding {
  code: BloatFindingCode;
  severity: BloatSeverity;
  file: string;
  relatedFile?: string;
  line?: number;
  endLine?: number;
  message: string;
  suggestion: string;
  wastedTokens?: number;
  overlapPct?: number;
  stalePath?: string;
  scripts?: string[];
  ruleId?: string;
  category?: string;
  sourceFile?: string;
  sourceLine?: number;
  sourceOrigin?: "template" | "placeholder";
  excerpt?: string;
  mechanicalTokens?: string[];
  recommendedMechanism?: string;
  occurrences?: number;
}

export interface ScannedDoc {
  path: string;
  realPath: string;
  tier: ProseTier;
  tierReason: string;
  bytes: number;
  lines: number;
  tokens: number;
  text: string;
  symlinkTarget?: string;
  deduplicated?: boolean;
}

export interface ManifestScripts {
  scripts: Map<string, string>;
  makeTargets: Set<string>;
}

const MAX_DUPLICATE_FINDINGS = 50;

const ROOT_ALWAYS_ON_BASENAMES = new Set([
  "agents.md",
  "claude.md",
  "claude.local.md",
  "gemini.md",
  "codex.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
]);

const NESTED_SCOPED_BASENAMES = new Set([
  "agents.md",
  "claude.md",
  "claude.local.md",
  "gemini.md",
  "codex.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
]);

const DOC_TEXT_EXTS = new Set([".md", ".markdown", ".mdc", ".txt"]);

const EXTRA_AGENT_PREFIXES = [
  ".claude/rules/",
  ".claude/commands/",
  ".claude/agents/",
  ".cursor/skills/",
  ".windsurf/rules/",
  ".clinerules/",
];

const REPO_FILE_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rb", ".go", ".rs", ".java", ".kt", ".swift",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".php",
  ".sh", ".bash", ".zsh", ".ps1",
  ".md", ".mdx", ".markdown", ".mdc", ".txt", ".tmpl",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg",
  ".sql", ".css", ".scss", ".html", ".htm", ".xml", ".svg",
  ".prisma", ".graphql", ".proto", ".lock",
]);

const PLACEHOLDER_PATH_RE =
  /(?:^|\/)(?:foo|bar|baz|qux|example|examples|sample|demo|your-[^/]*|my-[^/]*|some-[^/]*|path\/to|a\/b|x\/y|xxx|placeholder)(?:\/|$|\.)/i;

const TREE_CONNECTOR_RE = /(?:├──|└──|├─|└─|\|--\s|\+--\s|`--\s)/;
const TREE_CONTINUATION_RE = /^\s*(?:│|\|)\s*(?:\S.*)?$/;

/** Count logical lines (0 for empty text; matches wc -l for trailing-newline text). */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.split("\n");
  return text.endsWith("\n") ? parts.length - 1 : parts.length;
}

function stripYamlInlineComment(rawVal: string): string {
  let quote: string | null = null;
  for (let i = 0; i < rawVal.length; i++) {
    const ch = rawVal[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(rawVal[i - 1]!))) {
      return rawVal.slice(0, i).trim();
    }
  }
  return rawVal.trim();
}

/** Parse top-level leading YAML frontmatter key/value pairs without third-party YAML deps. */
export function parseFrontmatter(text: string): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  const m = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return out;
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const keyMatch = /^([A-Za-z0-9_-]+)[ \t]*:(.*)$/.exec(rawLine);
    if (!keyMatch) continue;
    const key = keyMatch[1]!.toLowerCase();
    const cleaned = stripYamlInlineComment(keyMatch[2] ?? "");
    const unquoted = cleaned.replace(/^(['"])(.*)\1$/, "$2").trim();
    if (unquoted === "true") out[key] = true;
    else if (unquoted === "false") out[key] = false;
    else if (unquoted.length > 0) out[key] = unquoted;
    else {
      // Multi-line YAML sequence/block following an empty key value (indented or column-0 "- item")
      let hasBlockVal = false;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (/^\s*(?:#.*)?$/.test(next)) continue;
        if (/^[ \t]+/.test(next) || /^-(?:[ \t]|$)/.test(next)) { hasBlockVal = true; break; }
        break;
      }
      if (hasBlockVal) out[key] = "[block]";
    }
  }
  return out;
}

/** True when a repo-relative POSIX path is an agent instruction file eligible for billing. */
export function isBillableAgentPath(relPosix: string): boolean {
  const norm = relPosix.replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(norm);
  if (base.endsWith(".tmpl")) return false;
  if (base === "copilot-instructions.md") return norm === ".github/copilot-instructions.md";
  if (base === "claude.local.md") return true;
  if (isAgentInstructionFile(norm)) return true;
  const ext = path.posix.extname(base);
  for (const prefix of EXTRA_AGENT_PREFIXES) {
    if (norm.startsWith(prefix) && (DOC_TEXT_EXTS.has(ext) || !ext)) return true;
  }
  if (norm.startsWith("skills/") && DOC_TEXT_EXTS.has(ext)) return true;
  return false;
}

/** Classify a billable agent instruction file into always-on, scoped, or on-demand. */
export function classifyAgentFile(
  relPosix: string,
  text: string,
): { tier: Exclude<ProseTier, "reference-doc">; reason: string } | null {
  const norm = relPosix.replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(norm);
  if (!isBillableAgentPath(norm)) return null;

  if (base === "skill.md") return { tier: "on-demand", reason: "skill-doc" };
  if (
    norm.startsWith("skills/") ||
    norm.startsWith(".agents/skills/") ||
    norm.startsWith(".claude/skills/") ||
    norm.startsWith(".codex/skills/") ||
    norm.startsWith(".cursor/skills/")
  ) {
    return { tier: "on-demand", reason: "skill-asset" };
  }
  if (norm.startsWith(".claude/commands/") || norm.startsWith(".claude/agents/")) {
    return { tier: "on-demand", reason: "command-or-agent" };
  }

  if (!norm.includes("/") && ROOT_ALWAYS_ON_BASENAMES.has(base)) {
    return { tier: "always-on", reason: "root-instruction" };
  }
  if (norm === ".github/copilot-instructions.md") {
    return { tier: "always-on", reason: "copilot-root-instruction" };
  }
  if (norm === ".claude/claude.md" || norm === ".claude/agents.md") {
    return { tier: "always-on", reason: "claude-root-instruction" };
  }

  const fm = parseFrontmatter(text);
  if (norm.startsWith(".cursor/rules/")) {
    if (fm.alwaysapply === true) return { tier: "always-on", reason: "always-apply-frontmatter" };
    return { tier: "scoped", reason: "cursor-rule" };
  }
  if (norm.startsWith(".github/instructions/")) {
    const applyTo = typeof fm.applyto === "string" ? fm.applyto.trim() : "";
    if (fm.alwaysapply === true || applyTo === "**" || applyTo === "*") {
      return { tier: "always-on", reason: "copilot-global-instruction" };
    }
    return { tier: "scoped", reason: "copilot-scoped-instruction" };
  }
  if (norm.startsWith(".claude/rules/")) {
    if (fm.paths !== undefined || fm.globs !== undefined || fm.alwaysapply === false) {
      return { tier: "scoped", reason: "claude-path-scoped-rule" };
    }
    return { tier: "always-on", reason: "claude-unconditional-rule" };
  }
  if (norm.startsWith(".windsurf/rules/") || norm.startsWith(".clinerules/")) {
    return { tier: "scoped", reason: "host-rule" };
  }

  if (NESTED_SCOPED_BASENAMES.has(base)) {
    return { tier: "scoped", reason: "nested-instruction" };
  }

  if (norm.startsWith(".claude/") || norm.startsWith(".codex/") || norm.startsWith(".agents/")) {
    return { tier: "scoped", reason: "host-dir-doc" };
  }

  return null;
}

/** True when a repo-relative path belongs to docs/adr/** or docs/architecture/**. */
export function isReferenceDocPath(relPosix: string): "adr-doc" | "architecture-doc" | null {
  const norm = relPosix.replace(/\\/g, "/").toLowerCase();
  const ext = path.posix.extname(norm);
  if (!DOC_TEXT_EXTS.has(ext)) return null;
  if (norm.startsWith("docs/adr/") || norm.startsWith("docs/adrs/")) return "adr-doc";
  if (norm.startsWith("docs/architecture/")) return "architecture-doc";
  return null;
}

/** Iterate lines outside fenced code blocks, invoking fn(line, 1-based lineNumber). */
function forEachProseLine(text: string, fn: (line: string, lineNum: number) => void): void {
  const lines = text.split(/\r?\n/);
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fm = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fenceChar) {
      if (fm && !(fm[1]![0] === "`" && fm[2]!.includes("`"))) {
        fenceChar = fm[1]![0]!;
        fenceLen = fm[1]!.length;
        continue;
      }
      fn(line, i + 1);
    } else if (fm && fm[1]![0] === fenceChar && fm[1]!.length >= fenceLen && !fm[2]!.trim()) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
}

/** Extract repo-relative markdown/text links and @file includes from a root always-on file. */
export function extractRootLinkedDocPaths(text: string): string[] {
  const found = new Set<string>();
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  const includeRe = /(?:^|\s)@([A-Za-z0-9._/-]+\.(?:md|markdown|txt))\b/g;

  forEachProseLine(text, (line) => {
    for (const m of line.matchAll(linkRe)) {
      const raw = (m[1] ?? "").replace(/^<|>$/g, "").split("#", 1)[0]!.split("?", 1)[0]!.trim();
      if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//")) continue;
      if (DOC_TEXT_EXTS.has(path.posix.extname(raw).toLowerCase())) found.add(raw);
    }
    for (const m of line.matchAll(includeRe)) {
      const raw = (m[1] ?? "").trim();
      if (raw && !raw.includes("://")) found.add(raw);
    }
  });
  return [...found].sort();
}

function normalizeProseLine(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^\s*\d+\.\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function meaningfulLines(text: string): { norm: string; line: number }[] {
  const out: { norm: string; line: number }[] = [];
  const raw = text.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const trimmed = raw[i]!.trim();
    if (!trimmed || /^`{3,}|^~{3,}|^---+$|^\|[-:\s|]+\|$/.test(trimmed)) continue;
    const norm = normalizeProseLine(trimmed);
    if (norm.length >= 20) out.push({ norm, line: i + 1 });
  }
  return out;
}

/** Detect high-overlap duplicate host instruction files and large repeated multi-line blocks (bounded). */
export function detectDuplicateHostProse(docs: ScannedDoc[]): BloatFinding[] {
  const findings: BloatFinding[] = [];
  const candidates = docs.filter((d) => !d.deduplicated && (d.tier === "always-on" || d.tier === "scoped"));
  const parsed = candidates.map((doc) => {
    const lines = meaningfulLines(doc.text);
    return { doc, lines, set: new Set(lines.map((l) => l.norm)) };
  });
  const flaggedPairs = new Set<string>();
  const matchedDupes = new Set<string>();
  let hostFindings = 0;

  for (let i = 0; i < parsed.length && hostFindings < MAX_DUPLICATE_FINDINGS; i++) {
    const a = parsed[i]!;
    if (matchedDupes.has(a.doc.path) || a.set.size < 5) continue;
    for (let j = i + 1; j < parsed.length && hostFindings < MAX_DUPLICATE_FINDINGS; j++) {
      const b = parsed[j]!;
      if (matchedDupes.has(b.doc.path) || a.doc.realPath === b.doc.realPath || b.set.size < 5) continue;
      const sameDir = path.posix.dirname(a.doc.path) === path.posix.dirname(b.doc.path);
      if (!sameDir && !(a.doc.tier === "always-on" && b.doc.tier === "always-on")) continue;
      let shared = 0;
      for (const line of a.set) if (b.set.has(line)) shared++;
      const union = a.set.size + b.set.size - shared;
      const jaccard = union > 0 ? shared / union : 0;
      if (jaccard >= 0.5) {
        const pct = Math.round(jaccard * 100);
        const wastedTokens = Math.min(a.doc.tokens, b.doc.tokens);
        flaggedPairs.add([a.doc.path, b.doc.path].sort().join("\0"));
        matchedDupes.add(b.doc.path);
        hostFindings++;
        findings.push({
          code: "DUPLICATE_HOST_PROSE",
          severity: "warning",
          file: a.doc.path,
          relatedFile: b.doc.path,
          overlapPct: pct,
          wastedTokens,
          message: `${a.doc.path} and ${b.doc.path} share ${pct}% of meaningful lines (~${wastedTokens} duplicate tokens).`,
          suggestion: `Keep one canonical file (e.g., ${a.doc.path}) and replace ${b.doc.path} with a symlink or @${a.doc.path} include.`,
        });
      }
    }
  }

  const BLOCK_LEN = 5;
  const blockIndex = new Map<string, { file: string; realPath: string; line: number }>();
  const reportedFiles = new Set<string>();
  let blockFindings = 0;

  for (const item of parsed) {
    if (blockFindings >= MAX_DUPLICATE_FINDINGS) break;
    if (matchedDupes.has(item.doc.path)) continue;
    for (let k = 0; k + BLOCK_LEN <= item.lines.length; k++) {
      const slice = item.lines.slice(k, k + BLOCK_LEN);
      const key = slice.map((s) => s.norm).join("\n");
      if (key.length < 240) continue;
      const first = blockIndex.get(key);
      if (!first) {
        blockIndex.set(key, { file: item.doc.path, realPath: item.doc.realPath, line: slice[0]!.line });
        continue;
      }
      if (first.realPath === item.doc.realPath) continue;
      const pairKey = [first.file, item.doc.path].sort().join("\0");
      if (flaggedPairs.has(pairKey) || reportedFiles.has(item.doc.path)) continue;
      reportedFiles.add(item.doc.path);
      blockFindings++;
      const wastedTokens = estimateTokens(Buffer.byteLength(key, "utf8"));
      findings.push({
        code: "DUPLICATE_BLOCK",
        severity: "warning",
        file: item.doc.path,
        relatedFile: first.file,
        line: slice[0]!.line,
        wastedTokens,
        message: `${item.doc.path}:${slice[0]!.line} repeats a ${BLOCK_LEN}+ line prose block from ${first.file}:${first.line}.`,
        suggestion: "Move the shared rule into one source file and link to it instead of duplicating it across files.",
      });
      break;
    }
  }
  return findings;
}

/** Detect >= 5-line ASCII / Unicode directory tree dumps that restate the filesystem. */
export function detectTreeDumps(docs: ScannedDoc[]): BloatFinding[] {
  const findings: BloatFinding[] = [];
  for (const doc of docs) {
    if (doc.deduplicated) continue;
    const lines = doc.text.split(/\r?\n/);
    let start = -1;
    let end = -1;
    let connectorCount = 0;
    let blockBytes = 0;
    let gapCount = 0;

    const flush = () => {
      if (connectorCount >= 5 && start >= 0) {
        const wastedTokens = estimateTokens(blockBytes);
        findings.push({
          code: "TREE_DUMP",
          severity: "warning",
          file: doc.path,
          line: start + 1,
          endLine: end + 1,
          wastedTokens,
          message: `${doc.path}:${start + 1}-${end + 1} contains a ${connectorCount}-entry directory tree dump (~${wastedTokens} tokens).`,
          suggestion: "Delete static directory trees that drift out of date; let agents inspect the filesystem on demand.",
        });
      }
      start = -1;
      end = -1;
      connectorCount = 0;
      blockBytes = 0;
      gapCount = 0;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (TREE_CONNECTOR_RE.test(line)) {
        if (start < 0) start = i;
        end = i;
        connectorCount++;
        blockBytes += Buffer.byteLength(line, "utf8") + 1;
        gapCount = 0;
      } else if (start >= 0 && (TREE_CONTINUATION_RE.test(line) || line.trim() === "")) {
        gapCount++;
        blockBytes += Buffer.byteLength(line, "utf8") + 1;
        if (gapCount > 1) flush();
      } else {
        flush();
      }
    }
    flush();
  }
  return findings;
}

function cleanCandidateRepoPath(raw: string, allowBareFile: boolean): string | null {
  let s = raw.trim().replace(/^['"<(]+|[.,;:!?)>'"]+$/g, "");
  if (!s) return null;
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(s) ||
    s.startsWith("//") ||
    s.startsWith("/") ||
    s.startsWith("~") ||
    s.startsWith("$") ||
    s.startsWith("@") ||
    s.startsWith("-") ||
    s.startsWith("#")
  ) {
    return null;
  }
  s = s.split("#", 1)[0]!.split("?", 1)[0]!;
  s = s.replace(/:\d+(?::\d+)?$/, "");
  s = s.replace(/^\.\//, "");
  if (!s || s.includes("\\")) return null;
  if (!allowBareFile && !s.includes("/")) return null;
  if (/[\s<>{}*?[\]|"'`…()]/.test(s) || s.includes("...")) return null;
  if (PLACEHOLDER_PATH_RE.test(s)) return null;
  const ext = path.posix.extname(s).toLowerCase();
  if (!REPO_FILE_EXTS.has(ext)) return null;
  return s;
}

/** Detect broken/stale repo-relative file path references in always-on and scoped docs. */
export function detectStaleRepoPaths(
  docs: ScannedDoc[],
  pathExists: (relPosix: string) => boolean,
  hasRepoSuffix?: (relSuffix: string) => boolean,
): BloatFinding[] {
  const findings: BloatFinding[] = [];
  const backtickRe = /`([^`\r\n]{3,180})`/g;
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;

  for (const doc of docs) {
    if (doc.deduplicated || (doc.tier !== "always-on" && doc.tier !== "scoped")) continue;
    const seen = new Set<string>();
    const docDir = path.posix.dirname(doc.path);

    forEachProseLine(doc.text, (line, lineNum) => {
      const candidates: { raw: string; isLink: boolean }[] = [];
      for (const m of line.matchAll(backtickRe)) candidates.push({ raw: m[1]!, isLink: false });
      for (const m of line.matchAll(mdLinkRe)) candidates.push({ raw: m[1]!, isLink: true });

      for (const { raw, isLink } of candidates) {
        const cleaned = cleanCandidateRepoPath(raw, isLink);
        if (!cleaned) continue;
        const resolvedFromDoc = path.posix.normalize(docDir === "." ? cleaned : path.posix.join(docDir, cleaned));

        if (isLink) {
          if (resolvedFromDoc === ".." || resolvedFromDoc.startsWith("../") || seen.has(resolvedFromDoc)) continue;
          if (!pathExists(resolvedFromDoc)) {
            seen.add(resolvedFromDoc);
            findings.push({
              code: "STALE_REPO_PATH",
              severity: "warning",
              file: doc.path,
              line: lineNum,
              stalePath: cleaned,
              message: `${doc.path}:${lineNum} references missing path '${cleaned}'.`,
              suggestion: `Update or remove the broken reference to '${cleaned}'.`,
            });
          }
          continue;
        }

        if (cleaned.startsWith("../")) {
          if (resolvedFromDoc === ".." || resolvedFromDoc.startsWith("../") || seen.has(resolvedFromDoc)) continue;
          if (!pathExists(resolvedFromDoc)) {
            seen.add(resolvedFromDoc);
            findings.push({
              code: "STALE_REPO_PATH",
              severity: "warning",
              file: doc.path,
              line: lineNum,
              stalePath: cleaned,
              message: `${doc.path}:${lineNum} references missing path '${cleaned}'.`,
              suggestion: `Update or remove the broken reference to '${cleaned}'.`,
            });
          }
          continue;
        }

        const normalizedRoot = path.posix.normalize(cleaned);
        if (normalizedRoot === ".." || normalizedRoot.startsWith("../") || seen.has(normalizedRoot)) continue;
        const exists =
          pathExists(normalizedRoot) ||
          (docDir !== "." && !resolvedFromDoc.startsWith("../") && pathExists(resolvedFromDoc)) ||
          Boolean(hasRepoSuffix?.(normalizedRoot));
        if (!exists) {
          seen.add(normalizedRoot);
          findings.push({
            code: "STALE_REPO_PATH",
            severity: "warning",
            file: doc.path,
            line: lineNum,
            stalePath: normalizedRoot,
            message: `${doc.path}:${lineNum} references missing path '${normalizedRoot}'.`,
            suggestion: `Update or remove the broken reference to '${normalizedRoot}'.`,
          });
        }
      }
    });
  }
  return findings;
}

/** Extract root package.json scripts and Makefile targets for restated-script detection. */
export function extractManifestScripts(readText: (relPosix: string) => string | null): ManifestScripts {
  const scripts = new Map<string, string>();
  const makeTargets = new Set<string>();

  const pkgText = readText("package.json");
  if (pkgText) {
    try {
      const parsed = JSON.parse(pkgText) as { scripts?: Record<string, unknown> };
      if (parsed && typeof parsed === "object" && parsed.scripts && typeof parsed.scripts === "object") {
        for (const [name, cmd] of Object.entries(parsed.scripts)) {
          if (typeof cmd === "string" && name.trim()) scripts.set(name.trim(), cmd.trim());
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  const makefileText = readText("Makefile") ?? readText("makefile");
  if (makefileText) {
    for (const line of makefileText.split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)\s*:(?!=)/.exec(line);
      if (m && m[1] !== ".PHONY" && !m[1]!.startsWith(".")) makeTargets.add(m[1]!);
    }
  }

  return { scripts, makeTargets };
}

/** Flag always-on files that duplicate large catalogs of package.json scripts or Makefile targets. */
export function detectRestatedScripts(docs: ScannedDoc[], manifest: ManifestScripts): BloatFinding[] {
  const findings: BloatFinding[] = [];
  const totalManifest = manifest.scripts.size + manifest.makeTargets.size;
  if (totalManifest === 0) return findings;

  const pkgCmdRe = /\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?([a-zA-Z0-9][a-zA-Z0-9:._-]*)/g;
  const makeCmdRe = /\bmake\s+([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;

  for (const doc of docs) {
    if (doc.deduplicated || doc.tier !== "always-on") continue;
    const matched = new Set<string>();
    for (const m of doc.text.matchAll(pkgCmdRe)) {
      const name = m[1]!;
      if (manifest.scripts.has(name)) matched.add(name);
    }
    for (const m of doc.text.matchAll(makeCmdRe)) {
      const target = m[1]!;
      if (manifest.makeTargets.has(target)) matched.add(`make:${target}`);
    }
    for (const [name, body] of manifest.scripts.entries()) {
      if (body.length >= 20 && doc.text.includes(body)) matched.add(name);
    }

    const hitCount = matched.size;
    const ratio = hitCount / totalManifest;
    if (hitCount >= 5 || (hitCount >= 3 && totalManifest >= 3 && ratio >= 0.5)) {
      const list = [...matched].sort();
      findings.push({
        code: "RESTATED_SCRIPTS",
        severity: "info",
        file: doc.path,
        scripts: list,
        message: `${doc.path} restates ${hitCount} scripts/targets already declared in package.json or Makefile (${list.slice(0, 6).join(", ")}${list.length > 6 ? ", …" : ""}).`,
        suggestion: "Trim redundant command tables and point agents to package.json / Makefile for routine scripts.",
      });
    }
  }
  return findings;
}

/** Sort findings deterministically by code, file, line, and detail. */
export function sortFindings(findings: BloatFinding[]): BloatFinding[] {
  return [...findings].sort(
    (a, b) =>
      a.code.localeCompare(b.code) ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.stalePath ?? a.relatedFile ?? a.sourceFile ?? a.excerpt ?? "").localeCompare(
        b.stalePath ?? b.relatedFile ?? b.sourceFile ?? b.excerpt ?? "",
      ),
  );
}

/** Run all deterministic static bloat checks and return findings in deterministic order. */
export function runStaticBloatChecks(
  docs: ScannedDoc[],
  pathExists: (relPosix: string) => boolean,
  readText: (relPosix: string) => string | null,
  hasRepoSuffix?: (relSuffix: string) => boolean,
): BloatFinding[] {
  const manifest = extractManifestScripts(readText);
  return sortFindings([
    ...detectDuplicateHostProse(docs),
    ...detectTreeDumps(docs),
    ...detectStaleRepoPaths(docs, pathExists, hasRepoSuffix),
    ...detectRestatedScripts(docs, manifest),
  ]);
}
