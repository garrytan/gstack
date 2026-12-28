/**
 * memory-ingest-gemini — path-safe discovery, prefix inspection, and transcript
 * parsing for Gemini CLI sessions stored under
 * `${GEMINI_CONFIG_DIR || (GEMINI_CLI_HOME || HOME)/.gemini}/tmp`.
 *
 * Supports both Gemini CLI's streaming JSONL format (`chats/session-*.jsonl`
 * and subagent `chats/<parentId>/<sessionId>.jsonl`) and its legacy single-JSON
 * format (`chats/session-*.json`), keeping probe/cutoff prefix reads in lockstep
 * with full parsing.
 */
import { createHash } from "crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, relative } from "path";

const PREFIX_CHUNK_BYTES = 256 * 1024;
const PREFIX_HARD_CAP_BYTES = PREFIX_CHUNK_BYTES * 16; // 4 MiB ceiling
const PROJECT_ROOT_MAX_BYTES = 4096;
const PROJECTS_JSON_MAX_BYTES = 10 * 1024 * 1024;
const MAX_BODY_CHARS = 200_000;
const MAX_CHATS_DEPTH = 1; // 0: chats/*.json[l], 1: chats/<parentId>/*.json[l]
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SUBAGENT_PARENT_DIR_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,64}|session-[A-Za-z0-9._-]+)$/i;
const CONTROL_CHARS_RE = /[\u0000\r\n]/;
const SAFE_OPEN_READ_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface ParsedGeminiSession {
  agent: "gemini-cli";
  session_id: string;
  cwd: string;
  start_time?: string;
  end_time?: string;
  message_count: number;
  tool_calls: number;
  body: string;
  cut: boolean;
  partial: boolean;
}

interface GeminiToolCall { id?: string; name?: string }
interface GeminiMessage { id?: string; timestamp?: string; type?: string; content?: unknown; displayContent?: unknown; toolCalls?: GeminiToolCall[] }
interface GeminiMetadataState { sessionId?: string; startTime?: string; lastUpdated?: string; directories?: string[]; cwd?: string }
export interface GeminiChatAncestry { geminiRoot: string; tmpDir: string; projectDir: string; projectId: string; chatsDir: string }

/**
 * Gemini CLI config root (`~/.gemini` by default).
 * Precedence:
 *   1. Non-blank `GEMINI_CONFIG_DIR` (direct config directory override)
 *   2. Non-blank `GEMINI_CLI_HOME` (`${GEMINI_CLI_HOME}/.gemini`, matching Gemini CLI)
 *   3. `${HOME || USERPROFILE || os.homedir()}/.gemini`
 */
export function geminiConfigRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env.GEMINI_CONFIG_DIR?.trim();
  if (configDir) return configDir;
  const cliHome = env.GEMINI_CLI_HOME?.trim();
  if (cliHome) return join(cliHome, ".gemini");
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, ".gemini");
}

function isWithinRoot(candidateReal: string, rootReal: string, allowEqual = false): boolean {
  const rel = relative(rootReal, candidateReal);
  if (rel === "") return allowEqual;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** Verify `targetPath` is not a symlink and resolves canonically inside `rootReal`. */
function safeNonSymlinkWithin(targetPath: string, rootReal: string): string | null {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) return null;
    const real = realpathSync(targetPath);
    return isWithinRoot(real, rootReal, false) ? real : null;
  } catch {
    return null;
  }
}

function readBoundedRegularFile(filePath: string, rootReal: string, maxBytes: number): string | null {
  const real = safeNonSymlinkWithin(filePath, rootReal);
  if (!real) return null;
  let fd: number | undefined;
  try {
    fd = openSync(real, SAFE_OPEN_READ_FLAGS);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(fd, "utf-8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sanitizeCwd(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return "";
  return isAbsolute(trimmed) ? trimmed : "";
}

function sanitizeTimestamp(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return "";
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : "";
}

function sanitizeSessionId(raw: unknown, filePath: string): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (SAFE_SESSION_ID_RE.test(trimmed) && !trimmed.includes("..")) return trimmed;
  }
  return createHash("sha256").update(filePath).digest("hex").slice(0, 16);
}

/** Detect `<geminiRoot>/tmp/<projectId>/chats/[<parentId>/]<file>` layout. */
export function resolveGeminiChatAncestry(filePath: string): GeminiChatAncestry | null {
  const parent = dirname(filePath);
  const chatsDir =
    basename(parent) === "chats"
      ? parent
      : basename(dirname(parent)) === "chats" && SUBAGENT_PARENT_DIR_RE.test(basename(parent))
        ? dirname(parent)
        : null;
  if (!chatsDir) return null;
  const projectDir = dirname(chatsDir);
  const tmpDir = dirname(projectDir);
  if (basename(tmpDir) !== "tmp") return null;
  const projectId = basename(projectDir);
  if (!projectId || projectId === "." || projectId === "..") return null;
  return { geminiRoot: dirname(tmpDir), tmpDir, projectDir, projectId, chatsDir };
}

export function isGeminiChatPath(filePath: string): boolean {
  return resolveGeminiChatAncestry(filePath) !== null;
}

/** Verify canonical, non-symlink containment for a Gemini chat file path. */
function verifyGeminiChatFilePath(filePath: string): {
  canonicalFile: string;
  canonicalGeminiRoot: string;
  canonicalProjectDir: string;
} | null {
  const ancestry = resolveGeminiChatAncestry(filePath);
  if (!ancestry) return null;
  let canonicalGeminiRoot: string;
  try {
    canonicalGeminiRoot = realpathSync(ancestry.geminiRoot);
  } catch {
    return null;
  }
  const canonicalTmpDir = safeNonSymlinkWithin(ancestry.tmpDir, canonicalGeminiRoot);
  const canonicalProjectDir = canonicalTmpDir ? safeNonSymlinkWithin(ancestry.projectDir, canonicalTmpDir) : null;
  const canonicalChatsDir = canonicalProjectDir ? safeNonSymlinkWithin(ancestry.chatsDir, canonicalProjectDir) : null;
  if (!canonicalProjectDir || !canonicalChatsDir) return null;
  const parentDir = dirname(filePath);
  if (parentDir !== ancestry.chatsDir && !safeNonSymlinkWithin(parentDir, canonicalChatsDir)) return null;
  const canonicalFile = safeNonSymlinkWithin(filePath, canonicalChatsDir);
  if (!canonicalFile) return null;
  return { canonicalFile, canonicalGeminiRoot, canonicalProjectDir };
}

/**
 * Open and read a Gemini chat file through a single `O_NOFOLLOW` descriptor
 * bound to canonical containment, returning both exact bytes and `mtime_ns`.
 */
export function readContainedGeminiFile(
  filePath: string,
): { bytes: Buffer; mtime_ns: number; canonicalPath: string } | null {
  const verified = verifyGeminiChatFilePath(filePath);
  if (!verified) return null;
  let fd: number | undefined;
  try {
    fd = openSync(verified.canonicalFile, SAFE_OPEN_READ_FLAGS);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const bytes = readFileSync(fd);
    return { bytes, mtime_ns: Math.floor(st.mtimeMs * 1e6), canonicalPath: verified.canonicalFile };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Resolve the project working directory for a Gemini CLI chat transcript from
 * sibling `.project_root` or `<geminiRoot>/projects.json`, enforcing non-symlink
 * canonical containment and matching `projects.json` by canonical project ID.
 */
export function resolveGeminiProjectCwd(sessionFilePath: string): string {
  const ancestry = resolveGeminiChatAncestry(sessionFilePath);
  if (!ancestry) return "";
  let canonicalGeminiRoot: string;
  try {
    canonicalGeminiRoot = realpathSync(ancestry.geminiRoot);
  } catch {
    return "";
  }
  const canonicalTmpDir = safeNonSymlinkWithin(ancestry.tmpDir, canonicalGeminiRoot);
  const canonicalProjectDir = canonicalTmpDir ? safeNonSymlinkWithin(ancestry.projectDir, canonicalTmpDir) : null;
  if (!canonicalProjectDir) return "";

  const rawRoot = readBoundedRegularFile(join(canonicalProjectDir, ".project_root"), canonicalProjectDir, PROJECT_ROOT_MAX_BYTES);
  if (rawRoot) {
    const clean = sanitizeCwd(rawRoot.split(/\r?\n/).find((l) => l.trim().length > 0));
    if (clean) return clean;
  }

  const canonicalProjectId = basename(canonicalProjectDir);
  const rawRegistry = readBoundedRegularFile(join(canonicalGeminiRoot, "projects.json"), canonicalGeminiRoot, PROJECTS_JSON_MAX_BYTES);
  if (rawRegistry) {
    try {
      const parsed = JSON.parse(rawRegistry) as { projects?: unknown };
      if (parsed && typeof parsed === "object" && parsed.projects && typeof parsed.projects === "object") {
        for (const [projPath, slug] of Object.entries(parsed.projects as Record<string, unknown>)) {
          if (slug === canonicalProjectId) {
            const clean = sanitizeCwd(projPath);
            if (clean) return clean;
          }
        }
      }
    } catch {
      // Malformed projects.json — stay fail-closed (unattributed).
    }
  }
  return "";
}

function extractInlineGeminiCwd(meta: { cwd?: unknown; directories?: unknown }): string {
  const direct = sanitizeCwd(meta.cwd);
  if (direct) return direct;
  if (Array.isArray(meta.directories)) {
    for (const dir of meta.directories) {
      const clean = sanitizeCwd(dir);
      if (clean) return clean;
    }
  }
  return "";
}

/**
 * Walk Gemini CLI session transcripts under `<geminiConfigRoot>/tmp/<project>/chats/`.
 * Enforces non-symlink canonical containment on `tmp/`, each project dir, `chats/`,
 * subagent subdirs, and every yielded regular file (yielding canonical paths).
 */
export function* walkGeminiSessionFiles(
  windowStartMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Generator<string> {
  const geminiRoot = geminiConfigRoot(env);
  if (!existsSync(geminiRoot)) return;
  let canonicalGeminiRoot: string;
  try {
    canonicalGeminiRoot = realpathSync(geminiRoot);
  } catch {
    return;
  }

  const canonicalTmpRoot = safeNonSymlinkWithin(join(canonicalGeminiRoot, "tmp"), canonicalGeminiRoot);
  if (!canonicalTmpRoot) return;
  let projectEntries: string[];
  try {
    if (!statSync(canonicalTmpRoot).isDirectory()) return;
    projectEntries = readdirSync(canonicalTmpRoot);
  } catch {
    return;
  }

  const seenFiles = new Set<string>();
  for (const projectEntry of projectEntries) {
    if (projectEntry.startsWith(".")) continue;
    const canonicalProjectDir = safeNonSymlinkWithin(join(canonicalTmpRoot, projectEntry), canonicalTmpRoot);
    if (!canonicalProjectDir) continue;
    const canonicalChatsDir = safeNonSymlinkWithin(join(canonicalProjectDir, "chats"), canonicalProjectDir);
    if (!canonicalChatsDir) continue;
    try {
      if (!statSync(canonicalChatsDir).isDirectory()) continue;
    } catch {
      continue;
    }

    const visitedDirs = new Set<string>([canonicalChatsDir]);
    yield* walkChatsDir(canonicalChatsDir, canonicalChatsDir, 0, windowStartMs, visitedDirs, seenFiles);
  }
}

function* walkChatsDir(
  dir: string,
  canonicalChatsDir: string,
  depth: number,
  windowStartMs: number,
  visitedDirs: Set<string>,
  seenFiles: Set<string>,
): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const fullPath = join(dir, entry);
    const canonicalPath = safeNonSymlinkWithin(fullPath, canonicalChatsDir);
    if (!canonicalPath) continue;
    let st;
    try {
      st = statSync(canonicalPath);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (depth < MAX_CHATS_DEPTH && SUBAGENT_PARENT_DIR_RE.test(entry) && !visitedDirs.has(canonicalPath)) {
        visitedDirs.add(canonicalPath);
        yield* walkChatsDir(canonicalPath, canonicalChatsDir, depth + 1, windowStartMs, visitedDirs, seenFiles);
      }
    } else if (st.isFile() && (entry.endsWith(".jsonl") || entry.endsWith(".json"))) {
      if (seenFiles.has(canonicalPath)) continue;
      seenFiles.add(canonicalPath);
      if (st.mtimeMs < windowStartMs) continue;
      yield canonicalPath;
    }
  }
}

/** True when `rec` is a Gemini CLI session metadata record (JSONL line 1 or legacy root object). */
export function isGeminiMetadataRecord(rec: unknown): rec is Record<string, unknown> {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
  const obj = rec as Record<string, unknown>;
  if (obj.type !== undefined) return false;
  if (typeof obj.sessionId === "string") {
    return typeof obj.startTime === "string" || typeof obj.projectHash === "string" || typeof obj.lastUpdated === "string" ||
      obj.kind === "main" || obj.kind === "subagent" || Array.isArray(obj.directories) || Array.isArray(obj.messages);
  }
  return Array.isArray(obj.messages) && (typeof obj.startTime === "string" || typeof obj.projectHash === "string");
}

function isGeminiMessageOrOpRecord(rec: unknown): boolean {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
  const obj = rec as Record<string, unknown>;
  if (obj.type === "gemini") return true;
  if (obj.$set !== undefined && typeof obj.$set === "object" && obj.$set !== null) return true;
  if (obj.$patch !== undefined && typeof obj.$patch === "object" && obj.$patch !== null) return true;
  return typeof obj.$rewindTo === "string";
}

function isGeminiMessageRecord(rec: unknown): rec is GeminiMessage {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
  const t = (rec as Record<string, unknown>).type;
  return t === "user" || t === "gemini" || t === "info" || t === "error" || t === "warning";
}

function extractGeminiPartText(part: unknown): string {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") return "";
  const p = part as Record<string, unknown>;
  if (p.thought === true) return "";
  return typeof p.text === "string" ? p.text : "";
}

function extractGeminiContentText(content: unknown, displayContent?: unknown): string {
  const fromValue = (val: unknown): string => {
    if (typeof val === "string") return val;
    if (Array.isArray(val)) return val.map(extractGeminiPartText).filter(Boolean).join("\n");
    return extractGeminiPartText(val);
  };
  return fromValue(content) || fromValue(displayContent);
}

function extractToolCallNames(msg: GeminiMessage): string[] {
  const names: string[] = [];
  if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
    for (const tc of msg.toolCalls) {
      const name = typeof tc?.name === "string" ? tc.name.replace(/[\r\n]+/g, " ").trim() : "";
      names.push(name || "tool");
    }
    return names;
  }
  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part && typeof part === "object" && "functionCall" in part) {
        const fc = (part as { functionCall?: { name?: unknown } }).functionCall;
        const name = typeof fc?.name === "string" ? fc.name.replace(/[\r\n]+/g, " ").trim() : "";
        names.push(name || "tool");
      }
    }
  }
  return names;
}

function renderGeminiMessages(
  messages: GeminiMessage[],
  meta: GeminiMetadataState,
  filePath: string,
  partial: boolean,
): ParsedGeminiSession {
  let messageCount = 0;
  let toolCalls = 0;
  const bodyParts: string[] = [];

  for (const msg of messages) {
    if (msg.type === "user") {
      const text = extractGeminiContentText(msg.content, msg.displayContent);
      if (text) {
        bodyParts.push(`## User\n\n${text}`);
        messageCount++;
      }
    } else if (msg.type === "gemini") {
      const text = extractGeminiContentText(msg.content, msg.displayContent);
      if (text) {
        bodyParts.push(`## Assistant\n\n${text}`);
        messageCount++;
      }
      for (const toolName of extractToolCallNames(msg)) {
        toolCalls++;
        bodyParts.push(`### Tool call: ${toolName}`);
      }
    }
  }

  let firstMsgTs = "";
  let lastMsgTs = "";
  for (const msg of messages) {
    const ts = sanitizeTimestamp(msg.timestamp);
    if (!ts) continue;
    if (!firstMsgTs) firstMsgTs = ts;
    lastMsgTs = ts;
  }

  const startTime = sanitizeTimestamp(meta.startTime) || firstMsgTs || undefined;
  const endTime = sanitizeTimestamp(meta.lastUpdated) || lastMsgTs || startTime;
  // Prefer canonical project-dir attribution (.project_root / projects.json) over
  // inline directories (which may reflect /dir add workspace additions).
  const cwd = resolveGeminiProjectCwd(filePath) || extractInlineGeminiCwd(meta);

  const body = bodyParts.join("\n\n");
  return {
    agent: "gemini-cli",
    session_id: sanitizeSessionId(meta.sessionId, filePath),
    cwd,
    start_time: startTime,
    end_time: endTime,
    message_count: messageCount,
    tool_calls: toolCalls,
    body: body.slice(0, MAX_BODY_CHARS),
    cut: body.length > MAX_BODY_CHARS,
    partial,
  };
}

function applyGeminiPatch(messages: Map<string, GeminiMessage>, patchObj: Record<string, unknown>): void {
  const applyOne = (p: Record<string, unknown>) => {
    if (typeof p.id !== "string") return;
    const existing = messages.get(p.id);
    if (!existing) return;
    const next: GeminiMessage = { ...existing };
    if (p.content !== undefined) next.content = p.content;
    messages.set(p.id, next);
  };
  if (typeof patchObj.id === "string") applyOne(patchObj);
  if (Array.isArray(patchObj.updates)) {
    for (const u of patchObj.updates) {
      if (u && typeof u === "object") applyOne(u as Record<string, unknown>);
    }
  }
  if (Array.isArray(patchObj.removeIds)) {
    for (const id of patchObj.removeIds) {
      if (typeof id === "string") messages.delete(id);
    }
  }
  if (Array.isArray(patchObj.orderIds)) applyGeminiOrderIds(messages, patchObj.orderIds);
}

function applyGeminiOrderIds<T>(messages: Map<string, T>, orderIds: unknown[]): void {
  const orderSet = new Set<string>();
  const ordered: Array<[string, T]> = [];
  for (const id of orderIds) {
    if (typeof id === "string" && messages.has(id) && !orderSet.has(id)) {
      orderSet.add(id);
      ordered.push([id, messages.get(id)!]);
    }
  }
  const prefix = [...messages.entries()].filter(([k]) => !orderSet.has(k));
  messages.clear();
  for (const [k, v] of [...prefix, ...ordered]) messages.set(k, v);
}

/** Rewind messages from `rewindId` onward; returns false when target id is unknown. */
function applyGeminiRewind<T>(messages: Map<string, T>, rewindId: string): boolean {
  let found = false;
  const toDelete: string[] = [];
  for (const id of messages.keys()) {
    if (id === rewindId) found = true;
    if (found) toDelete.push(id);
  }
  if (!found) return false;
  for (const id of toDelete) messages.delete(id);
  return true;
}

function mergeMetadata(meta: GeminiMetadataState, src: Record<string, unknown>): void {
  if (!meta.sessionId && typeof src.sessionId === "string" && src.sessionId.trim()) {
    meta.sessionId = src.sessionId;
  }
  if (!meta.startTime) {
    const ts = sanitizeTimestamp(src.startTime);
    if (ts) meta.startTime = ts;
  }
  const updated = sanitizeTimestamp(src.lastUpdated);
  if (updated) meta.lastUpdated = updated;
  // Lockstep with geminiJsonlPrefixFromLines: keep the first valid cwd and first valid directories.
  if (!meta.cwd) {
    const cleanCwd = sanitizeCwd(src.cwd);
    if (cleanCwd) meta.cwd = cleanCwd;
  }
  if (!meta.directories && Array.isArray(src.directories)) {
    const cleanDirs = src.directories.map(sanitizeCwd).filter(Boolean);
    if (cleanDirs.length > 0) meta.directories = cleanDirs;
  }
}

/**
 * Parse a Gemini CLI transcript file (streaming JSONL or legacy single-JSON).
 * Returns `null` if the file is unreadable, malformed, or not a Gemini session.
 */
export function parseGeminiTranscript(filePath: string, raw?: string): ParsedGeminiSession | null {
  let targetPath = filePath;
  if (raw === undefined) {
    if (isGeminiChatPath(filePath)) {
      const contained = readContainedGeminiFile(filePath);
      if (!contained) return null;
      targetPath = contained.canonicalPath;
      raw = contained.bytes.toString("utf-8");
    } else {
      let fd: number | undefined;
      try {
        fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        if (!fstatSync(fd).isFile()) return null;
        raw = readFileSync(fd, "utf-8");
      } catch {
        return null;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (filePath.endsWith(".json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (!isGeminiMetadataRecord(parsed)) return null;
    const meta: GeminiMetadataState = {};
    mergeMetadata(meta, parsed);
    const msgs = Array.isArray(parsed.messages)
      ? parsed.messages.filter(isGeminiMessageRecord)
      : [];
    if (!meta.sessionId && msgs.length === 0) return null;
    return renderGeminiMessages(msgs, meta, targetPath, false);
  }

  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return null;

  let partial = false;
  const parsedLines: unknown[] = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      parsedLines.push(JSON.parse(lines[i]));
    } catch {
      if (i === lines.length - 1) partial = true;
    }
  }
  if (parsedLines.length === 0) return null;

  const recognized =
    isGeminiMetadataRecord(parsedLines[0]) || parsedLines.some(isGeminiMessageOrOpRecord);
  if (!recognized) return null;

  const meta: GeminiMetadataState = {};
  const messages = new Map<string, GeminiMessage>();
  let syntheticIdx = 0;
  const setMessages = (arr: unknown[]) => {
    messages.clear();
    for (const item of arr) {
      if (!isGeminiMessageRecord(item)) continue;
      const id = typeof item.id === "string" && item.id ? item.id : `__msg_${syntheticIdx++}`;
      messages.set(id, item);
    }
  };

  for (const rec of parsedLines) {
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    if (isGeminiMetadataRecord(rec)) {
      mergeMetadata(meta, rec);
      if (Array.isArray(rec.messages)) setMessages(rec.messages);
      continue;
    }
    const obj = rec as Record<string, unknown>;
    if (obj.$set && typeof obj.$set === "object" && !Array.isArray(obj.$set)) {
      const setObj = obj.$set as Record<string, unknown>;
      mergeMetadata(meta, setObj);
      if (Array.isArray(setObj.messages)) setMessages(setObj.messages);
    } else if (typeof obj.$rewindTo === "string") {
      if (!applyGeminiRewind(messages, obj.$rewindTo)) partial = true;
    } else if (obj.$patch && typeof obj.$patch === "object" && !Array.isArray(obj.$patch)) {
      applyGeminiPatch(messages, obj.$patch as Record<string, unknown>);
    } else if (isGeminiMessageRecord(obj)) {
      const id = typeof obj.id === "string" && obj.id ? obj.id : `__msg_${syntheticIdx++}`;
      messages.set(id, obj);
    }
  }

  const msgList = [...messages.values()];
  const hasConvMsg = msgList.some((m) => m.type === "user" || m.type === "gemini");
  if (!meta.sessionId && !hasConvMsg) return null;
  return renderGeminiMessages(msgList, meta, targetPath, partial);
}

/**
 * Bounded prefix extraction for Gemini CLI sessions (both `.json` and `.jsonl`),
 * mirroring `parseGeminiTranscript` so probe counts and `new@` cutoff filtering
 * stay in lockstep with `preparePages`.
 */
export function geminiTranscriptPrefix(filePath: string): { cwd: string; startedAt: string } {
  let targetPath = filePath;
  if (isGeminiChatPath(filePath)) {
    const verified = verifyGeminiChatFilePath(filePath);
    if (!verified) return { cwd: "", startedAt: "" };
    targetPath = verified.canonicalFile;
  }
  let fd: number | undefined;
  try {
    fd = openSync(targetPath, SAFE_OPEN_READ_FLAGS);
    if (!fstatSync(fd).isFile()) return { cwd: "", startedAt: "" };
    const isLegacyJson = filePath.endsWith(".json");
    const chunks: Buffer[] = [];
    let offset = 0;
    let eof = false;
    const cap = PREFIX_HARD_CAP_BYTES;

    while (offset <= cap) {
      const want = isLegacyJson ? Math.min(PREFIX_CHUNK_BYTES, cap + 1 - offset) : Math.min(PREFIX_CHUNK_BYTES, cap - offset);
      if (want <= 0) break;
      const buf = Buffer.allocUnsafe(want);
      const n = readSync(fd, buf, 0, want, offset);
      if (n <= 0) {
        eof = true;
        break;
      }
      chunks.push(buf.subarray(0, n));
      offset += n;
      if (!isLegacyJson && offset >= PREFIX_CHUNK_BYTES && chunks[chunks.length - 1].includes(0x0a)) {
        const text = Buffer.concat(chunks).toString("utf-8");
        const lastNl = text.lastIndexOf("\n");
        const complete = text.slice(0, lastNl).split("\n").filter((l) => l.trim().length > 0);
        const probe = geminiJsonlPrefixState(targetPath, complete);
        if (probe.hasMetaStart && probe.settledCwd) return { cwd: probe.cwd, startedAt: probe.startedAt };
      }
    }

    const raw = Buffer.concat(chunks).toString("utf-8");
    if (isLegacyJson) return geminiLegacyJsonPrefix(targetPath, raw, !eof && offset > cap);
    const slice = eof ? raw : raw.slice(0, Math.max(0, raw.lastIndexOf("\n")));
    return geminiJsonlPrefixFromLines(targetPath, slice.split("\n").filter((l) => l.trim().length > 0));
  } catch { return { cwd: "", startedAt: "" }; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function firstMessageTimestamp(arr: unknown): string {
  if (!Array.isArray(arr)) return "";
  for (const m of arr) {
    const ts = isGeminiMessageRecord(m) ? sanitizeTimestamp(m.timestamp) : "";
    if (ts) return ts;
  }
  return "";
}

function geminiLegacyJsonPrefix(
  filePath: string,
  raw: string,
  hitCap: boolean,
): { cwd: string; startedAt: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { cwd: "", startedAt: "" };
  if (!hitCap) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return { cwd: "", startedAt: "" }; }
    if (!isGeminiMetadataRecord(parsed)) return { cwd: "", startedAt: "" };
    const startedAt = sanitizeTimestamp(parsed.startTime) || firstMessageTimestamp(parsed.messages);
    const cwd = resolveGeminiProjectCwd(filePath) || extractInlineGeminiCwd(parsed);
    return { cwd, startedAt };
  }
  // Oversized (>4 MiB) legacy JSON: parse only the verified root header before "messages"
  // so nested objects or message payloads can never spoof startTime or cwd.
  const head = trimmed.slice(0, 65536);
  const msgIdx = head.search(/"messages"\s*:/);
  if (msgIdx >= 0) {
    try {
      const parsedHeader = JSON.parse(head.slice(0, msgIdx).replace(/,\s*$/, "") + "}");
      if (parsedHeader && typeof parsedHeader === "object" && !Array.isArray(parsedHeader)) {
        const hdr = parsedHeader as Record<string, unknown>;
        if (typeof hdr.sessionId !== "string" && typeof hdr.projectHash !== "string" && typeof hdr.startTime !== "string") {
          return { cwd: "", startedAt: "" };
        }
        return {
          cwd: resolveGeminiProjectCwd(filePath) || extractInlineGeminiCwd(hdr),
          startedAt: sanitizeTimestamp(hdr.startTime),
        };
      }
    } catch {}
  }
  const hasId = /"sessionId"\s*:/.test(head) || /"projectHash"\s*:/.test(head);
  const startMatch = hasId ? head.match(/(?:^|[{,\s])"startTime"\s*:\s*"([^"\\]{1,64})"/) : null;
  return { cwd: resolveGeminiProjectCwd(filePath), startedAt: startMatch ? sanitizeTimestamp(startMatch[1]) : "" };
}

function geminiJsonlPrefixState(
  filePath: string,
  lines: string[],
): { cwd: string; startedAt: string; hasMetaStart: boolean; settledCwd: boolean } {
  let recognized = false;
  let metaStart = "";
  let inlineCwd = "";
  let inlineDir = "";
  let syntheticIdx = 0;
  const msgTs = new Map<string, string>();
  const projectCwd = resolveGeminiProjectCwd(filePath);
  const captureInline = (src: Record<string, unknown>) => {
    if (projectCwd) return;
    if (!inlineCwd) inlineCwd = sanitizeCwd(src.cwd);
    if (!inlineDir) inlineDir = extractInlineGeminiCwd({ directories: src.directories });
  };
  const replaceMsgTs = (arr: unknown[]) => {
    msgTs.clear();
    for (const item of arr) {
      if (!isGeminiMessageRecord(item)) continue;
      const id = typeof item.id === "string" && item.id ? item.id : `__msg_${syntheticIdx++}`;
      msgTs.set(id, sanitizeTimestamp(item.timestamp));
    }
  };

  for (const line of lines) {
    let rec: unknown;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    if (isGeminiMetadataRecord(rec)) {
      recognized = true;
      if (!metaStart) metaStart = sanitizeTimestamp(rec.startTime);
      captureInline(rec);
      if (!metaStart && Array.isArray(rec.messages)) replaceMsgTs(rec.messages);
      if (recognized && metaStart && (projectCwd || inlineCwd)) break;
      continue;
    }
    const obj = rec as Record<string, unknown>;
    if (obj.$set && typeof obj.$set === "object" && !Array.isArray(obj.$set)) {
      recognized = true;
      const setObj = obj.$set as Record<string, unknown>;
      if (!metaStart) metaStart = sanitizeTimestamp(setObj.startTime);
      captureInline(setObj);
      if (!metaStart && Array.isArray(setObj.messages)) replaceMsgTs(setObj.messages);
    } else if (typeof obj.$rewindTo === "string") {
      recognized = true;
      if (!metaStart) applyGeminiRewind(msgTs, obj.$rewindTo);
    } else if (obj.$patch && typeof obj.$patch === "object" && !Array.isArray(obj.$patch)) {
      recognized = true;
      if (!metaStart) {
        const patchObj = obj.$patch as Record<string, unknown>;
        if (Array.isArray(patchObj.removeIds)) {
          for (const id of patchObj.removeIds) if (typeof id === "string") msgTs.delete(id);
        }
        if (Array.isArray(patchObj.orderIds)) applyGeminiOrderIds(msgTs, patchObj.orderIds);
      }
    } else if (isGeminiMessageRecord(obj)) {
      if (obj.type === "gemini") recognized = true;
      if (!metaStart) {
        const id = typeof obj.id === "string" && obj.id ? obj.id : `__msg_${syntheticIdx++}`;
        msgTs.set(id, sanitizeTimestamp(obj.timestamp));
      }
    } else if (isGeminiMessageOrOpRecord(obj)) {
      recognized = true;
    }
    if (recognized && metaStart && (projectCwd || inlineCwd)) break;
  }

  if (!recognized) return { cwd: "", startedAt: "", hasMetaStart: false, settledCwd: false };
  let firstMsgTs = "";
  if (!metaStart) for (const ts of msgTs.values()) { if (ts) { firstMsgTs = ts; break; } }
  return { cwd: projectCwd || inlineCwd || inlineDir, startedAt: metaStart || firstMsgTs, hasMetaStart: Boolean(metaStart), settledCwd: Boolean(projectCwd || inlineCwd) };
}

/** Extract `{ cwd, startedAt }` from already-read JSONL lines of a Gemini transcript. */
export function geminiJsonlPrefixFromLines(filePath: string, lines: string[]): { cwd: string; startedAt: string } {
  const s = geminiJsonlPrefixState(filePath, lines); return { cwd: s.cwd, startedAt: s.startedAt };
}
