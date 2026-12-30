/**
 * Bounded read-only repository backing-evidence index for W102 prose-only
 * invariant detection (lib/agent-prose-invariants.ts).
 *
 * Distinguishes active enforcement (hooks, guards, source-audit tests, CI jobs,
 * linter configs, .gitignore) from coincidental path or command mentions.
 * Zero third-party npm dependencies, zero network calls, strictly read-only.
 */
import * as path from "node:path";
import {
  isCaseInsensitiveFs,
  isPathGitignored,
  parseGitignoreFile,
  type GitignoreFile,
  type GitignoreRule,
} from "./agent-prose-bill-git";

export { isCaseInsensitiveFs, type GitignoreFile, type GitignoreRule };

export type BackingSourceKind = "hook" | "test" | "ci" | "linter-config" | "gitignore";

export interface BackingCandidate {
  category: "command-ban" | "file-path" | "flag-or-env" | "threshold" | "format-schema";
  polarity: "ban" | "require";
  clause: string;
  tokens: string[];
  companionTokens?: string[];
}

export interface BackingEntry {
  path: string;
  kind: BackingSourceKind;
  text: string;
  lower: string;
  codeOnlyLower?: string;
  codeLinesLower?: string[];
  hasEnforcementAction: boolean;
  isSourceAuditTest: boolean;
  isGuardOrLintTest: boolean;
}

export interface BackingIndex {
  entries: BackingEntry[];
  workflowJobs: Set<string>;
  workflowCommandsLower: string;
  tsconfigStrict: boolean;
  gitignoreFiles: GitignoreFile[];
  gitignoreIgnoreCase: boolean;
}

export interface BackingLookupOptions {
  backingIndex: BackingIndex;
  pathExists: (relPosix: string) => boolean;
  readText: (relPosix: string) => string | null;
}

export const MAX_BACKING_FILES = 2_500;
export const MAX_BACKING_BYTES = 40 * 1024 * 1024;
export const MAX_BACKING_FILE_BYTES = 1024 * 1024;

const ENFORCEMENT_CITE_VERB_RE =
  /\b(?:enforces?|enforced\s+by|rejects?|fails?\s+(?:ci|on)|checks?|checked\s+by|validates?|guards?|caps?|pins?|ratchets?|blocks?|catches?|tripwire|must\s+pass|prevents?|refuses?|scans?|monitors?)\b/i;

const ENFORCEMENT_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|hooks|\.githooks|\.husky|\.github\/workflows)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go))$|(?:^|\/)bin\/[a-z0-9._-]*(?:lint|guard|ratchet|pregate|redact|careful|freeze)[a-z0-9._-]*$|(?:^|\/)lib\/(?:[a-z0-9._-]*(?:lint|guard|contract|ratchet|redact)[a-z0-9._-]*\.ts|skill-contract\.ts)$|(?:eslint|biome\.json|tsconfig\.json|\.pre-commit-config\.ya?ml)/i;

/** True when a repo-relative path is eligible for inline enforcement citations. */
export function isCitableEnforcementPath(relPosix: string): boolean {
  return ENFORCEMENT_PATH_RE.test(relPosix.replace(/\\/g, "/"));
}

/** Extract candidate inline-cited enforcement paths from enforcement-bearing paragraphs. */
export function extractCitedEnforcementPaths(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const block of text.split(/\r?\n\s*\r?\n/)) {
    if (!ENFORCEMENT_CITE_VERB_RE.test(block)) continue;
    const backticks = [...block.matchAll(/`([^`\r\n]{3,160})`/g)].map((m) => m[1]!.trim());
    const links = [...block.matchAll(/\]\(([^)\s#]+)/g)].map((m) => m[1]!.trim());
    for (const raw of [...backticks, ...links]) {
      const cleaned = raw.replace(/^\.\//, "").split("#", 1)[0]!;
      if (!cleaned || seen.has(cleaned) || !ENFORCEMENT_PATH_RE.test(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

/** Deduplicate, filter, and priority-sort candidate repository backing-evidence paths. */
export function selectBackingPaths(walkedFiles: Iterable<string>): string[] {
  const seen = new Set<string>();
  const candidates: Array<{ path: string; priority: number }> = [];
  for (const rel of walkedFiles) {
    if (seen.has(rel)) continue;
    const cls = classifyBackingPath(rel);
    if (!cls) continue;
    seen.add(rel);
    candidates.push({ path: rel, priority: cls.priority });
  }
  candidates.sort((a, b) => a.priority - b.priority || a.path.localeCompare(b.path));
  return candidates.map((c) => c.path);
}



const BACKING_TEST_NAME_RE =
  /(?:ratchet|tripwire|guard|lint|isolation|budget|sync|freshness|parity|alignment|wiring|contract|policy|security|conformance|anchor|invocation|schema|forbidden|ban|no-legacy|version|changelog|fragment|gen-skill|route|server|redact|egress|careful|freeze|harness|recovery|pipeline|argv|readonly|seeding|sink|fixture)/i;

const HOOK_ACTION_RE =
  /\b(?:deny|block|ask|refuse|permissionDecision|exit\s+[12]|process\.exit\s*\(\s*[12]|HIGH|DANGEROUS|FORBIDDEN|reject|throw\s+new\s+Error|violations)\b/;

const HOOK_PATTERN_LINE_RE =
  /(?:\bcase\b|\bgrep\b|\bawk\b|\btest\s*\(|\.match\s*\(|\.includes\s*\(|new\s+RegExp|\/[^\/\s]{3,}\/|\b(?:FORBIDDEN|DENY|BLOCK|REJECT|DISALLOW|BAN|DANGEROUS|PROHIBITED|PERMISSIONDECISION)\b|=~)/i;

const GENERIC_SHELL_WORDS = new Set([
  "git", "date", "cp", "mv", "rm", "env", "export", "set", "bash", "sh",
  "find", "sed", "awk", "curl", "echo", "cat", "test", "eval",
]);

const GENERIC_DOC_FILES = new Set([
  "skill.md", "agents.md", "claude.md", "readme.md", "package.json", "changelog.md", "version",
]);

const TEST_ASSERT_RE =
  /\b(?:expect\s*\(|assert\b|throw\s+new\s+Error|violations|toEqual\s*\(\s*\[\s*\]|toHaveLength\s*\(\s*0\s*\)|not\.toContain|not\.toMatch|toBe\s*\(\s*(?:true|false)\s*\))/;

const TEST_SOURCE_AUDIT_RE =
  /\b(?:readFileSync|readdirSync|Bun\.Glob|discoverTemplates|gen-skill-docs|DOC_TEXT|loadRatchet|ratchetViolations|check-careful|check-freeze|readFragments|GATE_OUTCOMES|outside-review-result|runtime-root|bunIsolationArgs|state-root|PRELUDE_BYTE_BUDGET|CATALOG_BUDGET|ratchet|tripwire|offenders|violations|refused|rejected|runWithSecretSink|createSharedLibsFixture|fakeVm)\b/;

const STRICT_NEGATIVE_ASSERT_RE =
  /\b(?:not\.toContain|not\.toMatch|toEqual\s*\(\s*\[\s*\]|toHaveLength\s*\(\s*0\s*\)|rejects?\b|rejected\b|refuses?\b|refused\b|forbid(?:den|s)?\b|disallow(?:ed|s)?\b|permissionDecision|violations|offenders|tripwire|prohibited|ratchet|must\s+not|never\s+allow|blocked|denied|invalid)\b/i;

/** Escape all RegExp metacharacters including braces and forward slash. */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** Strict boundary-aware token match (prevents "date" matching "validate" or "git add ." matching "git add .qa"). */
export function hasTokenBounded(haystack: string, token: string): boolean {
  const low = token.toLowerCase().trim();
  if (!low) return false;
  const escaped = escapeRegex(low);
  const left = /^[a-z0-9_]/i.test(low) ? "(?:^|[^a-z0-9_-])" : '(?:^|[\\s\'"`(,;:|&])';
  const right = /[a-z0-9_.]/i.test(low[low.length - 1]!) ? "(?:$|[^a-z0-9_.-])" : '(?:$|[\\s\'"` ),;:|&])';
  try {
    return new RegExp(`${left}${escaped}${right}`).test(haystack);
  } catch {
    return haystack.includes(low);
  }
}

interface ParsedWorkflowCommand {
  exec: string;
  execBase: string;
  rest: string;
}

function splitShellSegments(script: string): string[] {
  const out: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  const push = (end: number) => {
    const seg = script.slice(start, end).trim();
    if (seg) out.push(seg);
  };
  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    if (ch === "\\" && !inSingle) { i++; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (!inSingle && ch === "$" && script[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      let s = false;
      let d = false;
      for (; j < script.length && depth > 0; j++) {
        const c = script[j]!;
        if (c === "\\" && !s) { j++; continue; }
        if (c === "'" && !d) s = !s;
        else if (c === '"' && !s) d = !d;
        else if (!s && !d) {
          if (c === "(") depth++;
          else if (c === ")") depth--;
        }
      }
      if (depth === 0) {
        out.push(...splitShellSegments(script.slice(i + 2, j - 1)));
        i = j - 1;
      }
      continue;
    }
    if (!inSingle && !inDouble && (ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "`")) {
      push(i);
      start = i + 1;
    }
  }
  push(script.length);
  return out;
}

function extractExecutedCommands(script: string, depth: number = 0): ParsedWorkflowCommand[] {
  if (depth > 3) return [];
  const cmds: ParsedWorkflowCommand[] = [];
  for (const rawSeg of splitShellSegments(script)) {
    let s = rawSeg.trim();
    for (let guard = 0; guard < 16 && s; guard++) {
      const kw = /^(?:!|if|then|else|elif|do|time)\s+/.exec(s);
      if (kw) { s = s.slice(kw[0].length).trimStart(); continue; }
      const envAssign = /^[a-z_][a-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(s);
      if (envAssign) { s = s.slice(envAssign[0].length).trimStart(); continue; }
      const envWrap = /^(?:\/\S*\/)?env\s+(?:-(?:u|c|s)\s+\S+\s+|-[a-z0-9-]+\s+|--\s+)*/.exec(s);
      if (envWrap) { s = s.slice(envWrap[0].length).trimStart(); continue; }
      const sudoWrap = /^(?:\/\S*\/)?sudo\s+(?:-(?:u|g)\s+\S+\s+|-[a-z-]+\s+|--\s+)*/.exec(s);
      if (sudoWrap) { s = s.slice(sudoWrap[0].length).trimStart(); continue; }
      const execWrap = /^(?:\/\S*\/)?exec\s+(?:-a\s+\S+\s+|-[cl]\s+|--\s+)*/.exec(s);
      if (execWrap) { s = s.slice(execWrap[0].length).trimStart(); continue; }
      const simpleWrap = /^(?:\/\S*\/)?(?:command|nohup|xvfb-run)\s+(?:-[a-z-]+\s+|--\s+)*/.exec(s);
      if (simpleWrap) { s = s.slice(simpleWrap[0].length).trimStart(); continue; }
      const timeoutWrap = /^(?:\/\S*\/)?timeout\s+(?:-(?:s|k)\s+\S+\s+|-[a-z-]+(?:=\S+)?\s+)*\S+\s+/.exec(s);
      if (timeoutWrap) { s = s.slice(timeoutWrap[0].length).trimStart(); continue; }
      const niceWrap = /^(?:\/\S*\/)?nice\s+(?:-n\s+\S+\s+|-\d+\s+)?/.exec(s);
      if (niceWrap) { s = s.slice(niceWrap[0].length).trimStart(); continue; }
      break;
    }
    if (!s) continue;
    const tokM = /^(?:"([^"]+)"|'([^']+)'|(\S+))(.*)$/.exec(s);
    if (!tokM) continue;
    const exec = (tokM[1] ?? tokM[2] ?? tokM[3] ?? "").trim();
    const rest = (tokM[4] ?? "").trimStart();
    if (!exec) continue;
    const execBase = exec.includes("/") ? path.posix.basename(exec) : exec;
    cmds.push({ exec, execBase, rest });
    if (execBase === "sh" || execBase === "bash" || execBase === "zsh") {
      const cMatch = /^(?:-[a-z]*o\s+\S+\s+|-[a-z]+\s+)*-c\s+(?:"((?:\\.|[^"])*)"|'([^']*)')/.exec(rest);
      const inner = cMatch?.[1]?.replace(/\\(["\\])/g, "$1") ?? cMatch?.[2];
      if (inner) cmds.push(...extractExecutedCommands(inner, depth + 1));
    }
  }
  return cmds;
}

/** Match an executed command and its argument tokens on CI workflow run lines. */
export function hasWorkflowCommand(workflowCommandsLower: string, command: string): boolean {
  const parts = command.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  const [cmdExec, ...cmdArgs] = parts;
  const normCmdExec = cmdExec!.replace(/^\.\//, "");
  const cmdHasSlash = cmdExec!.includes("/");
  let argRe: RegExp | null = null;
  if (cmdArgs.length > 0) {
    const last = cmdArgs[cmdArgs.length - 1]!;
    const right = last.startsWith("-") ? '(?:$|[ \t\r=;|&)`\'"<>])' : '(?:$|[ \t\r;|&)`\'"<>])';
    try {
      argRe = new RegExp(`^${cmdArgs.map(escapeRegex).join("[ \t]+")}${right}`);
    } catch {
      return false;
    }
  }
  for (const seg of extractExecutedCommands(workflowCommandsLower)) {
    const execMatch = cmdHasSlash ? seg.exec.replace(/^\.\//, "") === normCmdExec : seg.execBase === cmdExec;
    if (!execMatch) continue;
    if (!argRe || argRe.test(seg.rest)) return true;
  }
  return false;
}

function hasWorkflowExecWithArgs(workflowCommandsLower: string, requiredArgs: string[]): boolean {
  const res = requiredArgs.map((tok) => {
    const low = tok.toLowerCase();
    const right = low.startsWith("-") ? '(?:$|[ \t\r=;|&)`\'"<>])' : '(?:$|[ \t\r;|&)`\'"<>])';
    return new RegExp(`(?:^|[ \t])${escapeRegex(low)}${right}`);
  });
  for (const seg of extractExecutedCommands(workflowCommandsLower)) {
    if (seg.execBase === "echo" || seg.execBase === "printf") continue;
    if (res.every((re) => re.test(seg.rest))) return true;
  }
  return false;
}

function ensureCodeLines(entry: BackingEntry): { codeOnlyLower: string; codeLinesLower: string[] } {
  if (entry.codeOnlyLower === undefined || entry.codeLinesLower === undefined) {
    const lines = entry.text
      .split(/\r?\n/)
      .filter((l) => !/^\s*(?:\/\/|#(?!\!)|\*)/.test(l))
      .map((l) => l.toLowerCase());
    entry.codeLinesLower = lines;
    entry.codeOnlyLower = lines.join("\n");
  }
  return { codeOnlyLower: entry.codeOnlyLower, codeLinesLower: entry.codeLinesLower };
}

/** Classify whether a repo-relative path is a candidate backing-evidence file. */
export function classifyBackingPath(relPosix: string): { kind: BackingSourceKind; priority: number } | null {
  const norm = relPosix.replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(norm);
  if (
    norm.startsWith(".githooks/") ||
    norm.startsWith(".husky/") ||
    norm.startsWith(".claude/hooks/") ||
    norm.startsWith("hooks/") ||
    /^hosts\/[^/]+\/hooks\//.test(norm) ||
    /(?:^|\/)bin\/check-[a-z0-9._-]+\.(?:sh|ts|js)$/.test(norm) ||
    /(?:^|\/)bin\/[a-z0-9._-]*(?:guard|lint|redact|pregate|ratchet)[a-z0-9._-]*$/.test(norm) ||
    norm === "lib/skill-contract.ts" ||
    norm === ".claude/settings.json" ||
    norm === ".pre-commit-config.yaml"
  ) {
    return { kind: "hook", priority: 1 };
  }
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(norm)) {
    return { kind: "ci", priority: 2 };
  }
  if (
    base === "tsconfig.json" ||
    base === "biome.json" ||
    base === ".gitignore" ||
    /^\.?eslint(?:rc|\.config)/.test(base)
  ) {
    return { kind: base === ".gitignore" ? "gitignore" : "linter-config", priority: 2 };
  }
  const isTestFile = /\.(?:test|spec)\.[a-z0-9]+$/.test(base) || /^(?:test_.+\.py|.+_test\.(?:py|go))$/.test(base);
  if (
    isTestFile &&
    !norm.includes("/fixtures/") &&
    !norm.startsWith("test/fixtures/") &&
    !norm.includes("/helpers/") &&
    !norm.startsWith("test/helpers/")
  ) {
    return { kind: "test", priority: BACKING_TEST_NAME_RE.test(base) ? 3 : 4 };
  }
  return null;
}

export interface BuildBackingIndexOptions {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
  ignoreCase?: boolean;
  onWarning?: (msg: string) => void;
  onTruncated?: (reason: string) => void;
}

function stripUnquotedYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function extractWorkflowRunCommands(yamlText: string): string {
  const out: string[] = [];
  const lines = yamlText.split(/\r?\n/);
  let inRunBlock = false;
  let blockIndent = -1;

  for (const raw of lines) {
    if (inRunBlock) {
      if (!raw.trim()) continue;
      const indent = raw.search(/\S/);
      if (indent > blockIndent) {
        const trimmed = raw.trim();
        if (!trimmed.startsWith("#")) out.push(stripUnquotedYamlComment(trimmed).toLowerCase());
        continue;
      }
      inRunBlock = false;
      blockIndent = -1;
    }
    const m = /^(\s*(?:-\s+)?)run\s*:\s*(.*)$/.exec(raw);
    if (!m) continue;
    const val = stripUnquotedYamlComment(m[2]!).trim();
    if (/^[|>][+-]?\d*$/.test(val)) {
      inRunBlock = true;
      blockIndent = raw.indexOf("run");
    } else if (val) {
      const unwrapped =
        val.length >= 2 && val[0] === "'" && val[val.length - 1] === "'"
          ? val.slice(1, -1).replace(/''/g, "'")
          : val.length >= 2 && val[0] === '"' && val[val.length - 1] === '"'
            ? val.slice(1, -1).replace(/\\(["\\])/g, "$1")
            : val;
      out.push(unwrapped.toLowerCase());
    }
  }
  return out.join("\n");
}

/** Build a bounded, strictly read-only index of repository hooks, enforcement tests, CI, and configs. */
export function buildBackingIndex(
  walkedFiles: string[],
  readText: (relPosix: string, maxFileBytes: number, remainingBytes: number) => string | null,
  opts: BuildBackingIndexOptions = {},
): BackingIndex {
  const maxFiles = opts.maxFiles ?? MAX_BACKING_FILES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_BACKING_BYTES;
  const maxFileBytes = opts.maxFileBytes ?? MAX_BACKING_FILE_BYTES;
  const candidates: Array<{ path: string; kind: BackingSourceKind; priority: number }> = [];
  for (const rel of walkedFiles) {
    const cls = classifyBackingPath(rel);
    if (cls) candidates.push({ path: rel, ...cls });
  }
  candidates.sort((a, b) => a.priority - b.priority || a.path.localeCompare(b.path));

  const entries: BackingEntry[] = [];
  const workflowJobs = new Set<string>();
  const workflowCmdChunks: string[] = [];
  let tsconfigStrict = false;
  const gitignoreFiles: GitignoreFile[] = [];
  let totalBytes = 0;

  for (const item of candidates) {
    if (entries.length >= maxFiles) {
      const msg = `Backing index reached ${maxFiles} file cap (${candidates.length - entries.length} candidate files skipped).`;
      opts.onWarning?.(msg);
      opts.onTruncated?.(msg);
      break;
    }
    const remaining = maxTotalBytes - totalBytes;
    if (remaining <= 0) {
      const msg = `Backing index reached ${maxTotalBytes} byte cap.`;
      opts.onWarning?.(msg);
      opts.onTruncated?.(msg);
      break;
    }
    const text = readText(item.path, maxFileBytes, remaining);
    if (!text) continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxFileBytes || totalBytes + bytes > maxTotalBytes) {
      const msg = `Skipped backing file '${item.path}': exceeds backing read cap.`;
      opts.onWarning?.(msg);
      opts.onTruncated?.(msg);
      continue;
    }
    totalBytes += bytes;

    const lower = text.toLowerCase();
    const base = path.posix.basename(item.path).toLowerCase();

    if (item.kind === "ci") {
      workflowJobs.add(base.replace(/\.ya?ml$/i, ""));
      for (const m of text.matchAll(/^\s{2}([a-zA-Z0-9_-]+)\s*:/gm)) {
        workflowJobs.add(m[1]!.toLowerCase());
      }
      for (const m of text.matchAll(/^\s*name:\s*['"]?([^'"\r\n]+)['"]?$/gm)) {
        workflowJobs.add(m[1]!.trim().toLowerCase());
      }
      const runCmds = extractWorkflowRunCommands(text);
      if (runCmds) workflowCmdChunks.push(runCmds);
    } else if (item.kind === "linter-config" && base === "tsconfig.json") {
      if (/"strict"\s*:\s*true/.test(text)) tsconfigStrict = true;
    } else if (item.kind === "gitignore") {
      gitignoreFiles.push(parseGitignoreFile(item.path, text));
    }

    entries.push({
      path: item.path,
      kind: item.kind,
      text,
      lower,
      hasEnforcementAction: item.kind === "test" ? TEST_ASSERT_RE.test(text) : HOOK_ACTION_RE.test(text),
      isSourceAuditTest: item.kind === "test" && TEST_SOURCE_AUDIT_RE.test(text),
      isGuardOrLintTest:
        item.kind === "test" &&
        (BACKING_TEST_NAME_RE.test(base) ||
          /\b(?:tripwire|ratchet)\b|expect\s*\(\s*violations\s*\)\.toEqual\s*\(\s*\[\s*\]\s*\)/i.test(
            text.slice(0, 2000),
          )),
    });
  }

  gitignoreFiles.sort((a, b) => a.dir.split("/").length - b.dir.split("/").length || a.dir.localeCompare(b.dir));
  return {
    entries,
    workflowJobs,
    workflowCommandsLower: workflowCmdChunks.join("\n"),
    tsconfigStrict,
    gitignoreFiles,
    gitignoreIgnoreCase: Boolean(opts.ignoreCase),
  };
}

function findInlineCitationBacking(
  sentence: string,
  nextSentence: string | undefined,
  opts: BackingLookupOptions,
): string | null {
  const scopes = [sentence];
  if (nextSentence && ENFORCEMENT_CITE_VERB_RE.test(nextSentence)) scopes.push(nextSentence);

  for (const scope of scopes) {
    if (!ENFORCEMENT_CITE_VERB_RE.test(scope)) continue;
    const backticks = [...scope.matchAll(/`([^`\r\n]{3,160})`/g)].map((m) => m[1]!.trim());
    const links = [...scope.matchAll(/\]\(([^)\s#]+)/g)].map((m) => m[1]!.trim());

    for (const raw of [...backticks, ...links]) {
      const cleaned = raw.replace(/^\.\//, "").split("#", 1)[0]!;
      if (ENFORCEMENT_PATH_RE.test(cleaned) && opts.pathExists(cleaned)) {
        const content = opts.readText(cleaned);
        if (content && (TEST_ASSERT_RE.test(content) || HOOK_ACTION_RE.test(content) || /\brun\s*:/.test(content))) {
          return cleaned;
        }
      }
      if (opts.backingIndex.workflowJobs.has(cleaned.toLowerCase())) {
        return `.github/workflows (${cleaned})`;
      }
    }
  }
  return null;
}

function matchesHookBacking(entry: BackingEntry, candidate: BackingCandidate): boolean {
  if (!entry.hasEnforcementAction) return false;
  const pathLow = entry.path.toLowerCase();
  if (!/permissiondecision|check-careful|check-freeze|\.githooks|\.husky|pre-commit|pre-push|redact|pregate|guard/.test(pathLow + " " + entry.lower.slice(0, 600))) {
    return false;
  }
  const { codeOnlyLower, codeLinesLower } = ensureCodeLines(entry);

  for (const tok of candidate.tokens) {
    const low = tok.toLowerCase();
    if (low === "force-push" || low === "git push --force" || low === "git push -f") {
      if (`${pathLow}\n${codeOnlyLower}`.includes("push") && (codeOnlyLower.includes("--force") || codeOnlyLower.includes("push_force"))) {
        return true;
      }
    }
    if (low === "rm -rf" && codeOnlyLower.includes("rm") && (codeOnlyLower.includes("rm_unsafe") || codeOnlyLower.includes("-rf"))) {
      return true;
    }
    if (low === "git reset --hard" && codeOnlyLower.includes("reset") && codeOnlyLower.includes("--hard")) {
      return true;
    }
    if (candidate.category === "file-path" && /\bcopy\b/i.test(candidate.clause)) continue;
    if (GENERIC_SHELL_WORDS.has(low) || GENERIC_DOC_FILES.has(low) || low.length < 4) continue;
    if (codeLinesLower.some((line) => HOOK_PATTERN_LINE_RE.test(line) && hasTokenBounded(line, low))) {
      return true;
    }
  }
  return false;
}

function matchesTestBacking(entry: BackingEntry, candidate: BackingCandidate): boolean {
  if (!entry.hasEnforcementAction || !entry.isSourceAuditTest) return false;

  // Fast pre-check before stripping comment lines; keep "(" for function calls like "eval()" -> "eval("
  const rawAnchors = candidate.tokens
    .map((t) => {
      const low = t.toLowerCase().replace(/^\.\//, "");
      if (!low.endsWith("()")) return low;
      return low.includes(".") ? low.slice(0, -2) : low.slice(0, -1);
    })
    .filter((t) => t.length >= 3 && !t.includes("*"));
  const companion = (candidate.companionTokens ?? [])
    .map((t) => t.toLowerCase().replace(/^\.\//, ""))
    .filter((t) => t.length >= 5 && !GENERIC_SHELL_WORDS.has(t));

  const rawLow = candidate.tokens.map((t) => t.toLowerCase());
  const hasCpMvPair = rawLow.includes("cp") && rawLow.includes("mv");
  const anyQuickHit =
    rawAnchors.some((a) => entry.lower.includes(a)) ||
    companion.some((c) => entry.lower.includes(c)) ||
    (hasCpMvPair && (entry.lower.includes("cp|mv") || entry.lower.includes("cp/mv"))) ||
    (candidate.category === "file-path" && (entry.lower.includes("gen-skill-docs") || entry.lower.includes("readfragments")));
  if (!anyQuickHit) return false;

  const { codeOnlyLower, codeLinesLower } = ensureCodeLines(entry);

  if (
    candidate.category === "file-path" &&
    candidate.tokens.some((t) => /skill\.md$/i.test(t) || /preamble\.md$/i.test(t)) &&
    /\b(?:edit|hand-?edit|modify|resolve\s+conflicts)\b/i.test(candidate.clause) &&
    !/\bcopy\b/i.test(candidate.clause) &&
    (codeOnlyLower.includes("gen-skill-docs") || codeOnlyLower.includes("discovertemplates"))
  ) {
    return true;
  }

  if (
    candidate.category === "file-path" &&
    candidate.tokens.some((t) => /^(?:version|changelog\.md)$/i.test(t)) &&
    /\b(?:edit|edits|write|writes|hand-?roll)\b/i.test(candidate.clause) &&
    !/\bwrite\s+tool\b/i.test(candidate.clause.replace(/`/g, "")) &&
    (codeOnlyLower.includes("readfragments") || codeOnlyLower.includes("changelog-fragments") || codeOnlyLower.includes("version-gate"))
  ) {
    return true;
  }

  // Companion enforcement binary (e.g. "use gstack-ship-queue, never gh pr merge") tested for refusal
  if (companion.length > 0 && entry.isGuardOrLintTest && STRICT_NEGATIVE_ASSERT_RE.test(entry.text)) {
    if (companion.some((c) => hasTokenBounded(codeOnlyLower, c))) return true;
  }

  if (candidate.category === "command-ban" && candidate.polarity === "ban") {
    if (!entry.isGuardOrLintTest || !STRICT_NEGATIVE_ASSERT_RE.test(entry.text)) return false;
    if (
      hasCpMvPair &&
      codeLinesLower.some((line) => /(?:cp\|mv|cp\/mv)/.test(line) && /(?:violations|banned|forbidden|reject|match)/.test(line))
    ) {
      return true;
    }
    for (const tok of rawAnchors) {
      if (tok.length < 4 || GENERIC_SHELL_WORDS.has(tok) || tok === "bun test") continue;
      if (tok === "printenv" && hasTokenBounded(codeOnlyLower, "printenv")) return true;
      if (tok === "curl -o" && codeOnlyLower.includes("curl") && (codeOnlyLower.includes("'-o'") || codeOnlyLower.includes('"-o"') || codeOnlyLower.includes("curl-output"))) {
        return true;
      }
      if (codeLinesLower.some((line) => hasTokenBounded(line, tok) && STRICT_NEGATIVE_ASSERT_RE.test(line))) {
        return true;
      }
    }
    return false;
  }

  if (rawAnchors.length === 0) return false;
  if (rawAnchors.length === 1 && (GENERIC_DOC_FILES.has(rawAnchors[0]!) || GENERIC_SHELL_WORDS.has(rawAnchors[0]!))) {
    return false;
  }
  if (candidate.polarity === "ban" && !entry.isGuardOrLintTest) return false;

  // Match up to 2 concrete non-wildcard anchors; for multi-env-var bans (3+ env vars), matching >=2 proves backing
  const specificAnchors = rawAnchors.filter((a) => !GENERIC_SHELL_WORDS.has(a));
  if (specificAnchors.length === 0) return false;
  const matchedAnchors = specificAnchors.filter((a) => hasTokenBounded(codeOnlyLower, a));
  const needed = Math.min(2, specificAnchors.length);
  if (matchedAnchors.length < needed) return false;
  if (candidate.polarity === "ban") {
    if (!STRICT_NEGATIVE_ASSERT_RE.test(entry.text)) return false;
    // Reject prose-presence-only doc assertions (expect(SKILL).toContain("token"))
    // and require local negative/guard context for generic --flag tokens (e.g. --list).
    const isGenericCliFlag = matchedAnchors.every((a) => /^--[a-z][a-z0-9-]*$/.test(a));
    const hasEnforcingLine = matchedAnchors.some((a) =>
      codeLinesLower.some((line, idx) => {
        if (!hasTokenBounded(line, a)) return false;
        const isPositiveDocContain = /\.tocontain\s*\(/.test(line) && !/\.not\.tocontain\s*\(/.test(line);
        if (isPositiveDocContain) return false;
        if (!isGenericCliFlag) return true;
        const win = codeLinesLower.slice(Math.max(0, idx - 3), Math.min(codeLinesLower.length, idx + 4)).join("\n");
        return STRICT_NEGATIVE_ASSERT_RE.test(win);
      }),
    );
    if (!hasEnforcingLine) return false;
  }
  return true;
}

function matchesCiOrConfigBacking(candidate: BackingCandidate, index: BackingIndex): string | null {
  if (index.tsconfigStrict && candidate.tokens.some((t) => t.toLowerCase() === "strict: true")) {
    return "tsconfig.json";
  }

  for (const tok of candidate.tokens) {
    const low = tok.toLowerCase();
    if (index.workflowJobs.has(low)) return `.github/workflows (${tok})`;
    if (
      candidate.category === "command-ban" &&
      candidate.polarity === "require" &&
      low.length >= 6 &&
      hasWorkflowCommand(index.workflowCommandsLower, low)
    ) {
      return ".github/workflows";
    }
  }

  if (
    candidate.category === "file-path" &&
    candidate.tokens.some((t) => /skill\.md$/i.test(t)) &&
    /\b(?:edit|hand-?edit|modify)\b/i.test(candidate.clause) &&
    !/\bcopy\b/i.test(candidate.clause) &&
    hasWorkflowExecWithArgs(index.workflowCommandsLower, ["gen:skill-docs", "--dry-run"])
  ) {
    return ".github/workflows (gen:skill-docs --dry-run)";
  }

  if (candidate.category === "flag-or-env" || candidate.category === "format-schema") {
    for (const entry of index.entries) {
      if (entry.kind !== "linter-config") continue;
      // Never match tsconfig exclude/include path arrays; check compilerOptions only for tsconfig.json
      let scopeLower = ensureCodeLines(entry).codeOnlyLower;
      if (path.posix.basename(entry.path).toLowerCase() === "tsconfig.json") {
        const m = /"compileroptions"\s*:\s*\{[^}]*\}/i.exec(scopeLower);
        scopeLower = m ? m[0] : "";
      }
      if (!scopeLower) continue;
      for (const tok of candidate.tokens) {
        if (tok.length >= 4 && hasTokenBounded(scopeLower, tok)) {
          return entry.path;
        }
      }
    }
  }

  if (
    candidate.category === "file-path" &&
    candidate.polarity === "ban" &&
    candidate.tokens.length > 0 &&
    /\b(?:commit|track|stage)\b/i.test(candidate.clause) &&
    !/git\s+add\s+-f|force-?add/i.test(candidate.clause) &&
    candidate.tokens.every((tok) => isPathGitignored(tok, index.gitignoreFiles, index.gitignoreIgnoreCase))
  ) {
    return ".gitignore";
  }

  return null;
}

/** Return the repo-relative backing path if a candidate mechanical invariant is already enforced. */
export function findBackingEvidence(
  candidate: BackingCandidate,
  sentence: string,
  nextSentence: string | undefined,
  opts: BackingLookupOptions,
): string | null {
  const inline = findInlineCitationBacking(sentence, nextSentence, opts);
  if (inline) return inline;

  const ciOrCfg = matchesCiOrConfigBacking(candidate, opts.backingIndex);
  if (ciOrCfg) return ciOrCfg;

  for (const entry of opts.backingIndex.entries) {
    if (entry.kind === "hook" && matchesHookBacking(entry, candidate)) return entry.path;
    if (entry.kind === "test" && matchesTestBacking(entry, candidate)) return entry.path;
  }
  return null;
}
