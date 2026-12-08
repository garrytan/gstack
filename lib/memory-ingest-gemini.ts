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
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "fs";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, relative } from "path";

const PREFIX_CHUNK_BYTES = 256 * 1024;
const PREFIX_HARD_CAP_BYTES = PREFIX_CHUNK_BYTES * 16; // 4MB ceiling
const PROJECT_ROOT_MAX_BYTES = 4096;
const PROJECTS_JSON_MAX_BYTES = 10 * 1024 * 1024;
const MAX_BODY_CHARS = 200_000;
const MAX_CHATS_DEPTH = 1; // 0: chats/*.json[l], 1: chats/<parentId>/*.json[l]
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHARS_RE = /[\u0000\r\n]/;

export interface ParsedGeminiSession {
  agent: "gemini-cli";
  session_id: string;
  cwd: string;
  start_time?: string;
  end_time?: string;
  message_count: number;
  tool_calls: number;
  body: string;
  partial: boolean;
}

interface GeminiToolCall {
  id?: string;
  name?: string;
}

interface GeminiMessage {
  id?: string;
  timestamp?: string;
  type?: string;
  content?: unknown;
  displayContent?: unknown;
  toolCalls?: GeminiToolCall[];
}

interface GeminiMetadataState {
  sessionId?: string;
  startTime?: string;
  lastUpdated?: string;
  directories?: unknown[];
  cwd?: string;
}

export interface GeminiChatAncestry {
  geminiRoot: string;
  tmpDir: string;
  projectDir: string;
  projectId: string;
  chatsDir: string;
}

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

function safeRealpathWithin(targetPath: string, rootReal: string, allowEqual = false): string | null {
  try {
    const real = realpathSync(targetPath);
    return isWithinRoot(real, rootReal, allowEqual) ? real : null;
  } catch {
    return null;
  }
}

function readBoundedRegularFile(filePath: string, rootReal: string, maxBytes: number): string | null {
  const real = safeRealpathWithin(filePath, rootReal);
  if (!real) return null;
  try {
    const st = statSync(real);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(real, "utf-8");
  } catch {
    return null;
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
  const base = basename(filePath).replace(/\.jsonl$|\.json$/i, "");
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 128);
  if (cleaned && SAFE_SESSION_ID_RE.test(cleaned) && !cleaned.includes("..")) return cleaned;
  return createHash("sha256").update(filePath).digest("hex").slice(0, 16);
}

/** Detect `<geminiRoot>/tmp/<projectId>/chats/[<parentId>/]<file>` layout. */
export function resolveGeminiChatAncestry(filePath: string): GeminiChatAncestry | null {
  const parent = dirname(filePath);
  const chatsDir =
    basename(parent) === "chats"
      ? parent
      : basename(dirname(parent)) === "chats"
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

/**
 * Resolve the project working directory for a Gemini CLI chat transcript from
 * sibling `.project_root` or `<geminiRoot>/projects.json`, enforcing strict
 * canonical containment so symlinks cannot escape the Gemini directory tree.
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

  const canonicalTmpDir = safeRealpathWithin(ancestry.tmpDir, canonicalGeminiRoot);
  const canonicalProjectDir = canonicalTmpDir
    ? safeRealpathWithin(ancestry.projectDir, canonicalTmpDir)
    : null;
  if (!canonicalProjectDir) return "";

  const rawRoot = readBoundedRegularFile(
    join(ancestry.projectDir, ".project_root"),
    canonicalProjectDir,
    PROJECT_ROOT_MAX_BYTES,
  );
  if (rawRoot) {
    const firstLine = rawRoot.split(/\r?\n/).find((l) => l.trim().length > 0);
    const clean = sanitizeCwd(firstLine);
    if (clean) return clean;
  }

  const rawRegistry = readBoundedRegularFile(
    join(ancestry.geminiRoot, "projects.json"),
    canonicalGeminiRoot,
    PROJECTS_JSON_MAX_BYTES,
  );
  if (rawRegistry) {
    try {
      const parsed = JSON.parse(rawRegistry) as { projects?: unknown };
      if (parsed && typeof parsed === "object" && parsed.projects && typeof parsed.projects === "object") {
        for (const [projPath, slug] of Object.entries(parsed.projects as Record<string, unknown>)) {
          if (slug === ancestry.projectId) {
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
 * Enforces canonical containment on `tmp/`, each project dir, `chats/`, subagent
 * subdirs, and every yielded regular file, rejecting symlink escapes and loops.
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

  const tmpRoot = join(geminiRoot, "tmp");
  const canonicalTmpRoot = safeRealpathWithin(tmpRoot, canonicalGeminiRoot);
  if (!canonicalTmpRoot) return;
  try {
    if (!statSync(canonicalTmpRoot).isDirectory()) return;
  } catch {
    return;
  }

  let projectEntries: string[];
  try {
    projectEntries = readdirSync(tmpRoot);
  } catch {
    return;
  }

  const seenFiles = new Set<string>();
  for (const projectEntry of projectEntries) {
    if (projectEntry.startsWith(".")) continue;
    const projectDir = join(tmpRoot, projectEntry);
    const canonicalProjectDir = safeRealpathWithin(projectDir, canonicalTmpRoot);
    if (!canonicalProjectDir) continue;
    try {
      if (!statSync(canonicalProjectDir).isDirectory()) continue;
    } catch {
      continue;
    }

    const chatsDir = join(projectDir, "chats");
    const canonicalChatsDir = safeRealpathWithin(chatsDir, canonicalProjectDir);
    if (!canonicalChatsDir) continue;
    try {
      if (!statSync(canonicalChatsDir).isDirectory()) continue;
    } catch {
      continue;
    }

    const visitedDirs = new Set<string>([canonicalChatsDir]);
    yield* walkChatsDir(chatsDir, canonicalChatsDir, 0, windowStartMs, visitedDirs, seenFiles);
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
    const canonicalPath = safeRealpathWithin(fullPath, canonicalChatsDir);
    if (!canonicalPath) continue;
    let st;
    try {
      st = statSync(canonicalPath);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (depth < MAX_CHATS_DEPTH && !visitedDirs.has(canonicalPath)) {
        visitedDirs.add(canonicalPath);
        yield* walkChatsDir(fullPath, canonicalChatsDir, depth + 1, windowStartMs, visitedDirs, seenFiles);
      }
    } else if (st.isFile() && (entry.endsWith(".jsonl") || entry.endsWith(".json"))) {
      if (seenFiles.has(canonicalPath)) continue;
      seenFiles.add(canonicalPath);
      if (st.mtimeMs < windowStartMs) continue;
      yield fullPath;
    }
  }
}

/** True when `rec` is a Gemini CLI session metadata record (JSONL line 1 or legacy root object). */
export function isGeminiMetadataRecord(rec: unknown): rec is Record<string, unknown> {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
  const obj = rec as Record<string, unknown>;
  if (obj.type !== undefined) return false;
  if (typeof obj.sessionId === "string") {
    return (
      typeof obj.startTime === "string" ||
      typeof obj.projectHash === "string" ||
      typeof obj.lastUpdated === "string" ||
      obj.kind === "main" ||
      obj.kind === "subagent" ||
      Array.isArray(obj.directories) ||
      Array.isArray(obj.messages)
    );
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
  const cwd = extractInlineGeminiCwd(meta) || resolveGeminiProjectCwd(filePath);

  return {
    agent: "gemini-cli",
    session_id: sanitizeSessionId(meta.sessionId, filePath),
    cwd,
    start_time: startTime,
    end_time: endTime,
    message_count: messageCount,
    tool_calls: toolCalls,
    body: bodyParts.join("\n\n").slice(0, MAX_BODY_CHARS),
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
  if (Array.isArray(patchObj.orderIds)) {
    const orderSet = new Set<string>();
    const ordered: Array<[string, GeminiMessage]> = [];
    for (const id of patchObj.orderIds) {
      if (typeof id === "string" && messages.has(id) && !orderSet.has(id)) {
        orderSet.add(id);
        ordered.push([id, messages.get(id)!]);
      }
    }
    const prefix: Array<[string, GeminiMessage]> = [];
    for (const entry of messages.entries()) {
      if (!orderSet.has(entry[0])) prefix.push(entry);
    }
    messages.clear();
    for (const [k, v] of [...prefix, ...ordered]) messages.set(k, v);
  }
}

function applyGeminiRewind(messages: Map<string, GeminiMessage>, rewindId: string): void {
  let found = false;
  const toDelete: string[] = [];
  for (const id of messages.keys()) {
    if (id === rewindId) found = true;
    if (found) toDelete.push(id);
  }
  if (found) {
    for (const id of toDelete) messages.delete(id);
  } else {
    messages.clear();
  }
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
  if (Array.isArray(src.directories) && src.directories.length > 0) {
    meta.directories = src.directories;
  }
  if (!meta.cwd && typeof src.cwd === "string" && src.cwd.trim()) {
    meta.cwd = src.cwd;
  }
}

/**
 * Parse a Gemini CLI transcript file (streaming JSONL or legacy single-JSON).
 * Returns `null` if the file is unreadable, malformed, or not a Gemini session.
 */
export function parseGeminiTranscript(filePath: string, raw?: string): ParsedGeminiSession | null {
  try {
    raw ??= readFileSync(filePath, "utf-8");
  } catch {
    return null;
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
    return renderGeminiMessages(msgs, meta, filePath, false);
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
      applyGeminiRewind(messages, obj.$rewindTo);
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
  return renderGeminiMessages(msgList, meta, filePath, partial);
}

/**
 * Bounded prefix extraction for Gemini CLI sessions (both `.json` and `.jsonl`),
 * mirroring `parseGeminiTranscript` so probe counts and `new@` cutoff filtering
 * stay in lockstep with `preparePages`.
 */
export function geminiTranscriptPrefix(filePath: string): { cwd: string; startedAt: string } {
  let raw = "";
  let hitCap = false;
  try {
    const fd = openSync(filePath, "r");
    try {
      const chunks: Buffer[] = [];
      let offset = 0;
      const isLegacyJson = filePath.endsWith(".json");
      while (offset < PREFIX_HARD_CAP_BYTES) {
        const buf = Buffer.allocUnsafe(PREFIX_CHUNK_BYTES);
        const n = readSync(fd, buf, 0, buf.length, offset);
        if (n <= 0) break;
        const slice = buf.subarray(0, n);
        chunks.push(slice);
        offset += n;
        if (!isLegacyJson && slice.includes(0x0a)) break;
      }
      if (offset >= PREFIX_HARD_CAP_BYTES) hitCap = true;
      raw = Buffer.concat(chunks).toString("utf-8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return { cwd: "", startedAt: "" };
  }

  if (filePath.endsWith(".json")) {
    return geminiLegacyJsonPrefix(filePath, raw, hitCap);
  }
  return geminiJsonlPrefixFromLines(
    filePath,
    raw.split("\n").filter((l) => l.trim().length > 0),
  );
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
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { cwd: "", startedAt: "" };
    }
    if (!isGeminiMetadataRecord(parsed)) return { cwd: "", startedAt: "" };
    let startedAt = sanitizeTimestamp(parsed.startTime);
    if (!startedAt && Array.isArray(parsed.messages)) {
      for (const m of parsed.messages) {
        if (isGeminiMessageRecord(m)) {
          const ts = sanitizeTimestamp(m.timestamp);
          if (ts) {
            startedAt = ts;
            break;
          }
        }
      }
    }
    const cwd = extractInlineGeminiCwd(parsed) || resolveGeminiProjectCwd(filePath);
    return { cwd, startedAt };
  }
  const head = trimmed.slice(0, 65536);
  if (!/"sessionId"\s*:/.test(head) && !/"projectHash"\s*:/.test(head)) {
    return { cwd: "", startedAt: "" };
  }
  const startMatch = head.match(/"startTime"\s*:\s*"([^"\\]{1,64})"/);
  const startedAt = startMatch ? sanitizeTimestamp(startMatch[1]) : "";
  const cwd = resolveGeminiProjectCwd(filePath);
  return { cwd, startedAt };
}

/** Extract `{ cwd, startedAt }` from already-read JSONL lines of a Gemini transcript. */
export function geminiJsonlPrefixFromLines(
  filePath: string,
  lines: string[],
): { cwd: string; startedAt: string } {
  let recognized = false;
  let metaStart = "";
  let firstMsgTs = "";
  let cwd = "";

  for (const line of lines) {
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    if (isGeminiMetadataRecord(rec)) {
      recognized = true;
      if (!metaStart) metaStart = sanitizeTimestamp(rec.startTime);
      if (!cwd) cwd = extractInlineGeminiCwd(rec);
      if (!firstMsgTs && Array.isArray(rec.messages)) {
        for (const m of rec.messages) {
          if (isGeminiMessageRecord(m)) {
            const ts = sanitizeTimestamp(m.timestamp);
            if (ts) {
              firstMsgTs = ts;
              break;
            }
          }
        }
      }
      if (recognized && metaStart && cwd) break;
      continue;
    }
    const obj = rec as Record<string, unknown>;
    if (obj.$set && typeof obj.$set === "object" && !Array.isArray(obj.$set)) {
      recognized = true;
      const setObj = obj.$set as Record<string, unknown>;
      if (!metaStart) metaStart = sanitizeTimestamp(setObj.startTime);
      if (!cwd) cwd = extractInlineGeminiCwd(setObj);
    } else if (isGeminiMessageRecord(obj)) {
      if (obj.type === "gemini") recognized = true;
      if (!firstMsgTs) firstMsgTs = sanitizeTimestamp(obj.timestamp);
    } else if (isGeminiMessageOrOpRecord(obj)) {
      recognized = true;
    }
    if (recognized && metaStart && cwd) break;
  }

  if (!recognized) return { cwd: "", startedAt: "" };
  const startedAt = metaStart || firstMsgTs;
  const resolvedCwd = cwd || resolveGeminiProjectCwd(filePath);
  return { cwd: resolvedCwd, startedAt };
}
