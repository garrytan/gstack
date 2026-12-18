// Shared identity table, Codex 0.170 schema validation, and atomic IO helpers
// for bin/gstack-settings-hook. Kept as a sibling module under bin/ so
// gstack-settings-hook invokes Bun with a script path instead of passing ~32 KB
// of inline JS via `bun -e` (which exceeds Windows' CreateProcess argv limit).
import fs from 'node:fs';
import path from 'node:path';

export interface KnownHookRow {
  source: string;
  event: string;
  matcher: string;
  relpath: string;
  host?: 'codex';
}

export interface HookItem {
  type?: string;
  command?: string;
  commandWindows?: string;
  command_windows?: string;
  timeout?: number;
  [key: string]: unknown;
}

export interface HookGroup {
  matcher?: string;
  hooks?: HookItem[];
  _gstack_source?: string;
  gsSlot?: boolean;
  [key: string]: unknown;
}

export interface SettingsDoc {
  description?: string | null;
  hooks?: Record<string, HookGroup[]>;
  [key: string]: unknown;
}

interface UnreadableSettingsError extends Error {
  gstackUnreadableSettings?: boolean;
}

function unreadableError(message: string): UnreadableSettingsError {
  return Object.assign(new Error(message), { gstackUnreadableSettings: true });
}

// Umbrella fail-closed guard: any unexpected runtime throw becomes a loud
// exit 4 (or exit 3 for unreadable/refused settings) instead of a silent
// zero-exit no-op.
export function gsMain(fn: () => void): void {
  try {
    fn();
  } catch (err: unknown) {
    const e = err as UnreadableSettingsError | null | undefined;
    if (e && e.gstackUnreadableSettings === true) {
      process.stderr.write("gstack-settings-hook: " + e.message + " -- refusing to mutate\n");
      process.exit(3);
    }
    process.stderr.write("gstack-settings-hook: internal error (" + (e && e.message) + ") -- refusing to mutate\n");
    process.exit(4);
  }
}

export const KNOWN_HOOKS: Record<string, KnownHookRow> = {
  "question-log-hook":        { source: "plan-tune-cathedral", event: "PostToolUse",  matcher: "(AskUserQuestion|mcp__.*__AskUserQuestion)", relpath: "hosts/claude/hooks/question-log-hook" },
  "question-preference-hook": { source: "plan-tune-cathedral", event: "PreToolUse",   matcher: "(AskUserQuestion|mcp__.*__AskUserQuestion)", relpath: "hosts/claude/hooks/question-preference-hook" },
  "auq-error-fallback-hook":  { source: "auq-error-fallback",  event: "PostToolUse",  matcher: "(AskUserQuestion|mcp__.*__AskUserQuestion)", relpath: "hosts/claude/hooks/auq-error-fallback-hook" },
  "timeline-stop-hook":       { source: "gstack-timeline-stop", event: "Stop",        matcher: "", relpath: "hosts/claude/hooks/timeline-stop-hook" },
  "memorable-user-prompt-hook": { source: "gstack-memorable", event: "UserPromptSubmit", matcher: "", relpath: "hosts/claude/hooks/memorable-user-prompt-hook" },
  "gstack-session-update":    { source: "gstack-session-update", event: "SessionStart", matcher: "", relpath: "bin/gstack-session-update" },
  "gstack-verify-gate":       { source: "verify-gate", event: "Stop", matcher: "", relpath: "bin/gstack-verify-gate" },
  "skill-route-hook":         { source: "gstack-skill-route", event: "UserPromptSubmit", matcher: "", relpath: "hosts/claude/hooks/skill-route-hook" },
  "skill-contract-stop-hook": { source: "gstack-skill-contract", event: "Stop", matcher: "", relpath: "hosts/claude/hooks/skill-contract-stop-hook" },
  "destructive-guard-hook":   { source: "gstack-destructive-guard", event: "PreToolUse", matcher: "Bash|PowerShell", relpath: "hosts/claude/hooks/destructive-guard-hook" },
  "investigate-gate-pre":     { source: "gstack-investigate-gate", event: "PreToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash", relpath: "hosts/claude/hooks/investigate-gate-pre" },
  "investigate-gate-post":    { source: "gstack-investigate-gate", event: "PostToolUse", matcher: "Bash", relpath: "hosts/claude/hooks/investigate-gate-post" },
  "investigate-gate-post-failure": { source: "gstack-investigate-gate", event: "PostToolUseFailure", matcher: "Bash", relpath: "hosts/claude/hooks/investigate-gate-post-failure" },
  "investigate-gate-stop":    { source: "gstack-investigate-gate", event: "Stop", matcher: "", relpath: "hosts/claude/hooks/investigate-gate-stop" },
  "ceo-review-gate-stop":     { source: "gstack-ceo-review-gate", event: "Stop", matcher: "", relpath: "hosts/claude/hooks/ceo-review-gate-stop" },
  "ceo-review-gate-subagent-stop": { source: "gstack-ceo-review-gate", event: "SubagentStop", matcher: "", relpath: "hosts/claude/hooks/ceo-review-gate-subagent-stop" },
  "autoplan-stop-gate-stop":  { source: "gstack-autoplan-gate", event: "Stop", matcher: "", relpath: "hosts/claude/hooks/autoplan-stop-gate-stop" },
  "autoplan-stop-gate-publish": { source: "gstack-autoplan-gate", event: "PreToolUse", matcher: "Bash", relpath: "hosts/claude/hooks/autoplan-stop-gate-publish" },
  "codex-skill-route-hook":   { source: "gstack-skill-route", event: "UserPromptSubmit", matcher: "", relpath: "hosts/codex/hooks/codex-skill-route-hook", host: "codex" },
  "codex-destructive-guard-hook": { source: "gstack-destructive-guard", event: "PreToolUse", matcher: "Bash", relpath: "hosts/codex/hooks/codex-destructive-guard-hook", host: "codex" },
  "codex-freeze-hook":        { source: "gstack-freeze", event: "PreToolUse", matcher: "apply_patch", relpath: "hosts/codex/hooks/codex-freeze-hook", host: "codex" },
  "codex-skill-contract-stop-hook": { source: "gstack-skill-contract", event: "Stop", matcher: "", relpath: "hosts/codex/hooks/codex-skill-contract-stop-hook", host: "codex" },
};

// GSTACK_HOOKS_FORMAT=codex: the file is Codex hooks.json, and only rows with
// host codex identify gstack items in it; every other row belongs to
// settings.json. Codex skips the whole hooks.json when any key is unknown, so
// in this format nothing writes a _gstack_source tag and every write is
// checked against the Codex 0.170 schema (gsCodexProblem) before the rename.
export const GS_CODEX = process.env.GSTACK_HOOKS_FORMAT === "codex";

const GS_CODEX_EVENTS = [
  "PreModelRequest", "PostModelRequest", "PreToolUse", "PermissionRequest",
  "PostToolUse", "PreCompact", "PostCompact", "SessionStart", "SessionEnd",
  "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt",
];

const GS_CODEX_HANDLER_KEYS: Record<string, string[]> = {
  command: ["type", "command", "commandWindows", "command_windows", "timeout", "async", "statusMessage", "additionalContextLimit"],
  mcp_tool: ["type", "server", "tool", "input", "timeout", "statusMessage"],
  prompt: ["type"],
  agent: ["type"],
};

export function gsTag(entry: HookGroup, source: string): void {
  if (!GS_CODEX) entry._gstack_source = source;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isCount(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

// Codex 0.170 deserialize_mcp_tool_input: no null and no u64 past i64::MAX at
// any depth. JSON.parse cannot tell 2^63-1 from 2^63 or 1e19 from an integer,
// so integers from 2^63-1 up are refused too: refusing only leaves the file alone.
function isTomlSafe(v: unknown): boolean {
  if (v === null) return false;
  if (typeof v === "number") return !(Number.isInteger(v) && v >= 9223372036854775807);
  if (Array.isArray(v)) return v.every(isTomlSafe);
  if (typeof v === "object") {
    const rec = v as Record<string, unknown>;
    return Object.keys(rec).every((k) => isTomlSafe(rec[k]));
  }
  return true;
}

function findExtraKey(o: Record<string, unknown>, allowed: string[], at: string): string | null {
  const k = Object.keys(o).find((x) => allowed.indexOf(x) < 0);
  return k === undefined ? null : at + " has the key " + JSON.stringify(k) + ", which Codex does not know";
}

function gsCodexHandlerProblem(h: unknown, hat: string): string | null {
  if (!isPlainObj(h)) return hat + " is not an object";
  const hType = typeof h.type === "string" ? h.type : "";
  const keys = Object.prototype.hasOwnProperty.call(GS_CODEX_HANDLER_KEYS, hType) ? GS_CODEX_HANDLER_KEYS[hType] : null;
  if (!keys) return hat + ".type is " + JSON.stringify(h.type) + ", which Codex does not know";
  const bad = findExtraKey(h, keys, hat);
  if (bad) return bad;
  if (h.type === "command" && typeof h.command !== "string") return hat + ".command is not a string";
  if (h.type === "mcp_tool" && (typeof h.server !== "string" || typeof h.tool !== "string")) return hat + " needs string server and tool";
  if (h.type === "mcp_tool" && h.input !== undefined && !isPlainObj(h.input)) return hat + ".input is not an object";
  if (h.type === "mcp_tool" && h.input !== undefined && !isTomlSafe(h.input)) {
    return hat + ".input holds a null or an integer too large for TOML, which Codex rejects (MCP hook input must be representable as TOML)";
  }
  if (h.timeout !== undefined && !isCount(h.timeout)) return hat + ".timeout is not a whole number of seconds";
  if (h.additionalContextLimit !== undefined && !isCount(h.additionalContextLimit)) return hat + ".additionalContextLimit is not a whole number";
  if (h.async !== undefined && typeof h.async !== "boolean") return hat + ".async is not true or false";
  for (const sk of ["statusMessage", "commandWindows", "command_windows"]) {
    if (h[sk] !== undefined && typeof h[sk] !== "string") return hat + "." + sk + " is not a string";
  }
  return null;
}

export function gsCodexProblem(doc: unknown): string | null {
  if (!isPlainObj(doc)) return "the top level is not an object";
  let bad = findExtraKey(doc, ["description", "hooks"], "the top level");
  if (bad) return bad;
  if (doc.description !== undefined && doc.description !== null && typeof doc.description !== "string") return "description is not a string";
  if (doc.hooks === undefined) return null;
  if (!isPlainObj(doc.hooks)) return "hooks is not an object";
  bad = findExtraKey(doc.hooks, GS_CODEX_EVENTS, "hooks");
  if (bad) return bad;
  for (const ev of Object.keys(doc.hooks)) {
    const groups = doc.hooks[ev];
    if (!Array.isArray(groups)) return "hooks." + ev + " is not an array";
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const at = "hooks." + ev + "[" + gi + "]";
      if (!isPlainObj(g)) return at + " is not an object";
      bad = findExtraKey(g, ["matcher", "hooks"], at);
      if (bad) return bad;
      if (g.matcher !== undefined && g.matcher !== null && typeof g.matcher !== "string") return at + ".matcher is not a string";
      if (g.hooks === undefined) continue;
      if (!Array.isArray(g.hooks)) return at + ".hooks is not an array";
      for (let hi = 0; hi < g.hooks.length; hi++) {
        const hp = gsCodexHandlerProblem(g.hooks[hi], at + ".hooks[" + hi + "]");
        if (hp) return hp;
      }
    }
  }
  return null;
}

export function gsCodexConfigClash(): void {
  // config.toml [hooks] tables load beside hooks.json in the same layer, so a
  // gstack hook declared in both runs twice. Refuse instead of adding it.
  const file = gsResolveCallerPath(process.env.GSTACK_CODEX_CONFIG ?? "");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException | null;
    if (e && e.code === "ENOENT") return;
    throw err;
  }
  let cfg: Record<string, unknown>;
  try {
    cfg = Bun.TOML.parse(raw) as Record<string, unknown>;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw unreadableError(file + " does not parse (" + msg + "), so gstack cannot check it for hooks it already declares -- fix it and re-run ./setup");
  }
  const hooks = cfg && cfg.hooks;
  if (!isPlainObj(hooks)) return;
  for (const ev of Object.keys(hooks)) {
    const evGroups = hooks[ev];
    if (ev === "state" || !Array.isArray(evGroups)) continue;
    for (const g of evGroups) {
      const gRec = isPlainObj(g) ? g : null;
      const gMatcher = typeof gRec?.matcher === "string" ? gRec.matcher : undefined;
      const gHooks = gRec && Array.isArray(gRec.hooks) ? gRec.hooks : [];
      for (const h of gHooks) {
        const cmd = isPlainObj(h) && typeof h.command === "string" ? h.command : null;
        const row = cmd ? gsOwnedRow(cmd, ev, gMatcher || "") || gsCodexClashRow(cmd, ev, gMatcher) : null;
        if (row) {
          throw unreadableError(file + " already declares gstack hook " + row.source + " under [hooks." + ev + "], and Codex would run it twice -- remove it from config.toml (gstack keeps its hooks in hooks.json) and re-run ./setup");
        }
      }
    }
  }
}

// A gstack command declared under another matcher still runs twice when that
// matcher selects a tool the row names: Codex 0.170 matcher.rs treats empty
// or "*" as every tool, [A-Za-z0-9_|] as exact names and anything else as an
// unanchored regex (Rust syntax: a leading (?i), (?m) or (?s) group and \A / \z
// are translated). A matcher JS still cannot compile counts as a clash
// (refusal is the safe side). Codex matches apply_patch against Edit and Write
// aliases in PreToolUse matchers, while Bash has no matcher aliases.
const CODEX_MATCHER_ALIASES: Record<string, string[]> = { apply_patch: ["apply_patch", "Edit", "Write"] };

export function gsCodexClashRow(cmd: string, event: string, matcher: string | null | undefined): KnownHookRow | null {
  const b = gsBaseOf(cmd);
  const row = Object.prototype.hasOwnProperty.call(KNOWN_HOOKS, b) ? KNOWN_HOOKS[b] : null;
  if (!row || !gsOwnedRow(cmd, event, row.matcher)) return null;
  if (!row.matcher || matcher === undefined || matcher === null || matcher === "" || matcher === "*") return row;
  const tools: string[] = [];
  row.matcher.split("|").forEach((t) => {
    (CODEX_MATCHER_ALIASES[t] || [t]).forEach((alias) => {
      if (tools.indexOf(alias) < 0) tools.push(alias);
    });
  });
  if (/^[A-Za-z0-9_|]+$/.test(matcher)) {
    const names = matcher.split("|");
    return tools.some((t) => names.indexOf(t) >= 0) ? row : null;
  }
  let src = matcher;
  let flags = "";
  const lead = /^\(\?([a-zA-Z]+)\)/.exec(src);
  if (lead) {
    if (/[^ims]/.test(lead[1])) return row;
    flags = lead[1];
    src = src.slice(lead[0].length);
  }
  src = src.replace(/(^|[^\\])((?:\\\\)*)\\A/g, "$1$2^").replace(/(^|[^\\])((?:\\\\)*)\\z/g, "$1$2$$");
  let re: RegExp;
  try {
    re = new RegExp(src, flags);
  } catch {
    try {
      re = new RegExp(src, flags + "u");
    } catch {
      return row;
    }
  }
  return tools.some((t) => re.test(t)) ? row : null;
}

export function gsCodexRefuse(filePath: string, problem: string): never {
  throw unreadableError(filePath + " does not match the Codex hooks.json schema (" + problem + "); Codex skips that whole file, so gstack will not write it -- fix the file (or move it aside) and re-run ./setup");
}

function gsCodexMovedUserHooks(beforeText: string, settings: SettingsDoc): string[] {
  let before: SettingsDoc;
  try {
    before = JSON.parse(beforeText) as SettingsDoc;
  } catch {
    return [];
  }
  const bh = (before && before.hooks) || {};
  const ah = (settings && settings.hooks) || {};
  const moved: string[] = [];
  Object.keys(bh).forEach((ev) => {
    (Array.isArray(bh[ev]) ? bh[ev] : []).forEach((g, gi) => {
      (g && Array.isArray(g.hooks) ? g.hooks : []).forEach((h, hi) => {
        if (h && h.type === "command" && typeof h.command === "string" && gsOwnedRow(h.command, ev, g.matcher || "")) return;
        const ag = (Array.isArray(ah[ev]) ? ah[ev] : [])[gi];
        const same = ag && Array.isArray(ag.hooks) && JSON.stringify(ag.hooks[hi]) === JSON.stringify(h) && (ag.matcher || "") === (g.matcher || "");
        if (!same && moved.indexOf(ev) < 0) moved.push(ev);
      });
    });
  });
  return moved;
}

// The gstack handlers in beforeText that this change removes or moves, named by
// position and command: the refusal below tells the user to delete only these,
// never the group around them (a group can hold their own handlers too).
function gsCodexGstackHandlers(beforeText: string, settings: SettingsDoc): string[] {
  let before: SettingsDoc;
  try {
    before = JSON.parse(beforeText) as SettingsDoc;
  } catch {
    return [];
  }
  const bh = (before && before.hooks) || {};
  const ah = (settings && settings.hooks) || {};
  const out: string[] = [];
  Object.keys(bh).forEach((ev) => {
    (Array.isArray(bh[ev]) ? bh[ev] : []).forEach((g, gi) => {
      (g && Array.isArray(g.hooks) ? g.hooks : []).forEach((h, hi) => {
        if (!(h && h.type === "command" && typeof h.command === "string" && gsOwnedRow(h.command, ev, g.matcher || ""))) return;
        const ag = (Array.isArray(ah[ev]) ? ah[ev] : [])[gi];
        if (ag && Array.isArray(ag.hooks) && JSON.stringify(ag.hooks[hi]) === JSON.stringify(h)) return;
        out.push("hooks." + ev + "[" + gi + "].hooks[" + hi + "] (command " + JSON.stringify(h.command) + ")");
      });
    });
  });
  return out;
}

// Removing a Codex group shifts every later group of that event down one
// index, and Codex keys trust by index. A group gstack empties therefore stays
// as {"hooks": []} while any group follows it: Codex 0.170 enumerates empty
// groups when it numbers them (discovery.rs append_matcher_groups), loads one
// with no warning, and hashes only event, matcher and handler, so every later
// key and hash stays the same. Slots gstack makes at the end are dropped; the
// marker is not enumerable, so it never reaches the file.
export function gsCodexSlot(): HookGroup {
  const slot: HookGroup = { hooks: [] };
  Object.defineProperty(slot, "gsSlot", { value: true });
  return slot;
}

export function gsCodexTrimSlots(groups: HookGroup[]): HookGroup[] {
  while (groups.length > 0 && groups[groups.length - 1] && groups[groups.length - 1].gsSlot === true) {
    groups.pop();
  }
  return groups;
}

const GS_UNSET_BASH_ENV = "env -u BASH_ENV ";

export function gsHadUnsetBashEnv(c: unknown): boolean {
  return String(c == null ? "" : c).trim().indexOf(GS_UNSET_BASH_ENV) === 0;
}

export function gsHadBashPrefix(c: unknown): boolean {
  let s = String(c == null ? "" : c).trim();
  if (s.indexOf(GS_UNSET_BASH_ENV) === 0) s = s.slice(GS_UNSET_BASH_ENV.length).trim();
  return s.indexOf("bash ") === 0;
}

export function gsStripWrap(c: unknown): string {
  let s = String(c == null ? "" : c).trim();
  if (s.indexOf(GS_UNSET_BASH_ENV) === 0) s = s.slice(GS_UNSET_BASH_ENV.length).trim();
  if (s.indexOf("bash ") === 0) s = s.slice(5).trim();
  if (s.length >= 2 && s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') {
    // Unescape the gsQuoteCmd form so a re-pointed escaped command is still
    // recognized as ours on later passes (identity round-trips).
    s = s.slice(1, -1).replace(/\\([\\"$\x60])/g, "$1");
  }
  // Separator normalization is Windows-only (a rare-but-legal Unix path
  // containing a backslash must not be rewritten and mis-stat-ed).
  if (process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(s)) {
    s = s.replace(/\\/g, "/");
  }
  return s;
}

export function gsBaseOf(c: unknown): string {
  const p = gsStripWrap(c);
  return p.split("/").pop() ?? "";
}

export function gsOwnedRow(cmd: unknown, event: string, matcher: string): KnownHookRow | null {
  const p = gsStripWrap(cmd);
  const b = p.split("/").pop() ?? "";
  // hasOwnProperty guard: a foreign hook basename like "toString" or
  // "constructor" must not resolve to an inherited Object.prototype member.
  const row = Object.prototype.hasOwnProperty.call(KNOWN_HOOKS, b) ? KNOWN_HOOKS[b] : null;
  if (!row) return null;
  if (p !== row.relpath && p.slice(-(row.relpath.length + 1)) !== "/" + row.relpath) return null;
  if (row.event !== event) return null;
  if (row.matcher && (matcher || "") !== row.matcher) return null;
  if ((row.host || "claude") !== (GS_CODEX ? "codex" : "claude")) return null;
  return row;
}

export function gsWinPath(p: string, platform: NodeJS.Platform = process.platform): string {
  // Git Bash writes MSYS-form paths (/c/Users/...) into settings.json, but
  // native bun resolves them drive-relative (C:\c\Users\...) -- translate for
  // fs calls only; stored commands keep the form the firing shell expects.
  if (platform === "win32" && /^\/[A-Za-z]\//.test(p)) {
    return p.charAt(1) + ":" + p.slice(2);
  }
  return p;
}

export function gsCallerCwd(platform: NodeJS.Platform = process.platform): string {
  const raw = process.env.GSTACK_CALLER_CWD;
  if (!raw) return process.cwd();
  if (platform === "win32" && /^\/[A-Za-z]$/.test(raw)) return raw.charAt(1) + ":/";
  return gsWinPath(raw, platform);
}

export function gsResolveCallerPath(
  raw: string,
  platform: NodeJS.Platform = process.platform,
  base: string = gsCallerCwd(platform),
): string {
  const win = gsWinPath(raw, platform);
  if (!win) return "";
  if (platform === "win32") {
    if (/^[A-Za-z]:[\\/]/.test(win) || /^[\\/]{2}/.test(win)) return win;
    const cwd = /^\/[A-Za-z]$/.test(base) ? base.charAt(1) + ":/" : gsWinPath(base, platform);
    if (/^[\\/]/.test(win)) {
      const rootMatch = cwd.match(/^([A-Za-z]:|[\\/]{2}[^\\/]+[\\/][^\\/]+)/);
      return rootMatch ? rootMatch[1] + win : path.win32.resolve(cwd, win);
    }
    const driveRel = win.match(/^([A-Za-z]):(.*)$/);
    if (driveRel) {
      if (cwd.length >= 2 && cwd[1] === ":" && cwd[0].toLowerCase() === driveRel[1].toLowerCase()) {
        if (!driveRel[2]) return cwd;
        const sep = /[\\/]$/.test(cwd) ? "" : cwd.includes("/") && !cwd.includes("\\") ? "/" : "\\";
        return cwd + sep + driveRel[2];
      }
      return win;
    }
    if (!cwd) return win;
    const sep = /[\\/]$/.test(cwd) ? "" : cwd.includes("/") && !cwd.includes("\\") ? "/" : "\\";
    return cwd + sep + win;
  }
  if (win.startsWith("/")) return win;
  if (!base) return win;
  return base + (base.endsWith("/") ? "" : "/") + win;
}

export function gsResolveSettingsPath(input: string): string {
  const absolute = path.resolve(gsCallerCwd(), gsWinPath(input));
  let resolved: string;
  try {
    resolved = fs.realpathSync(absolute);
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException | null;
    if (e && (e.code === "EACCES" || e.code === "EPERM")) {
      throw unreadableError("cannot read " + absolute + " (" + e.code + ")");
    }
    if (!e || e.code !== "ENOENT") throw err;
    try {
      if (fs.lstatSync(absolute).isSymbolicLink()) throw new Error("settings link has no target");
    } catch (missingErr: unknown) {
      const missing = missingErr as NodeJS.ErrnoException | null;
      if (!missing || missing.code !== "ENOENT") throw missingErr;
    }
    resolved = path.join(gsResolveSettingsPath(path.dirname(absolute)), path.basename(absolute));
  }
  return process.platform === "win32" ? resolved.replace(/\\/g, "/") : resolved;
}

export function gsAssertSettingsTarget(settingsPath: string): void {
  if (gsResolveSettingsPath(process.env.GSTACK_SETTINGS_INPUT ?? "") !== settingsPath) {
    throw new Error("settings target changed while waiting or writing");
  }
}

export function gsSettingsIdentity(settingsPath: string): string | null {
  try {
    const stat = fs.lstatSync(settingsPath, { bigint: true });
    if (!stat.isFile()) throw new Error("settings target is not a regular file");
    return [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(":");
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException | null;
    if (e && e.code === "ENOENT") return null;
    throw err;
  }
}

let gsLoadedIdentity: string | null | undefined;

export function setLoadedIdentity(identity: string | null): void {
  gsLoadedIdentity = identity;
}

export function gsAssertSettingsUnchanged(settingsPath: string): void {
  gsAssertSettingsTarget(settingsPath);
  if (gsSettingsIdentity(settingsPath) !== gsLoadedIdentity) {
    throw new Error("settings changed during mutation");
  }
}

export function gsIsAlive(cmd: unknown): boolean {
  const raw = gsStripWrap(cmd);
  if (!raw) return false;
  const p = gsResolveCallerPath(raw);
  try {
    if (process.platform === "win32") return fs.existsSync(p);
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (err: unknown) {
    // Only provable absence counts as dead. EACCES/EIO/unmounted-volume
    // errors are transient unreachability -- pruning on those would be a
    // one-way ratchet, so conservatively treat the item as alive.
    const e = err as NodeJS.ErrnoException | null;
    const code = e && e.code;
    return !(code === "ENOENT" || code === "ENOTDIR");
  }
}

export function gsQuoteCmd(target: string, hadBash: boolean, hadUnsetBashEnv: boolean): string {
  // Shell-metacharacter hardening: Claude Code and Codex both run the command
  // string through a shell, so any path character outside the plain set
  // (letters, digits, non-ASCII, and _ @ % + = : , . / -) is wrapped in double
  // quotes, with $, backtick (x60), quote and backslash escaped. A bare ( or &
  // is a syntax error, exit 2, which Codex reads as a block on every event.
  // When env -u BASH_ENV precedes a path containing =, POSIX env would treat
  // the path as NAME=VALUE and print the environment unless bash sits between.
  const useBash = !!hadBash || (!!hadUnsetBashEnv && target.indexOf("=") !== -1);
  const needsQuote = /[^A-Za-z0-9_@%+=:,.\/\x2d\u0080-\uffff]/.test(target);
  const quoted = needsQuote
    ? '"' + target.replace(/[\\"$\x60]/g, (ch) => "\\" + ch) + '"'
    : target;
  return (hadUnsetBashEnv ? GS_UNSET_BASH_ENV : "") + (useBash ? "bash " : "") + quoted;
}

function gsRotateBackups(settingsPath: string, keep: number): void {
  // Backup files are change-gated but unbounded across months of setups --
  // keep the most recent N so ~/.claude does not accumulate forever.
  try {
    const dir = path.dirname(settingsPath);
    const base = path.basename(settingsPath) + ".bak.";
    const baks = fs.readdirSync(dir)
      .filter((f) => f.indexOf(base) === 0)
      .map((f) => {
        const full = path.join(dir, f);
        let m = 0;
        try { m = fs.statSync(full).mtimeMs; } catch {}
        return { full, m };
      })
      .sort((a, b) => a.m - b.m);
    for (let i = 0; i < baks.length - keep; i++) {
      try { fs.unlinkSync(baks[i].full); } catch {}
    }
  } catch {}
}

export function gsLoadSettings(filePath: string): { settings: SettingsDoc; existed: boolean } {
  gsAssertSettingsTarget(filePath);
  gsLoadedIdentity = gsSettingsIdentity(filePath);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException | null;
    if (e && e.code === "ENOENT") return { settings: {}, existed: false };
    process.stderr.write("gstack-settings-hook: cannot read " + filePath + ": " + (e && e.message) + " -- refusing to mutate\n");
    process.exit(3);
  }
  let parsed: SettingsDoc;
  try {
    parsed = JSON.parse(raw) as SettingsDoc;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write("gstack-settings-hook: " + filePath + " is not valid JSON (" + msg + ") -- refusing to mutate; fix or restore it (.bak files / rollback)\n");
    process.exit(3);
  }
  if (GS_CODEX) {
    const problem = gsCodexProblem(parsed);
    if (problem) gsCodexRefuse(filePath, problem);
  }
  return { settings: parsed, existed: true };
}

export function gsWriteIfChanged(filePath: string, beforeText: string, settings: SettingsDoc, existed: boolean): boolean {
  const afterText = JSON.stringify(settings, null, 2);
  if (afterText === beforeText) return false;
  if (GS_CODEX) {
    const moved = gsCodexMovedUserHooks(beforeText, settings);
    if (moved.length > 0) {
      const ours = gsCodexGstackHandlers(beforeText, settings);
      throw unreadableError(
        "left " + filePath + " unchanged: this change would move your own " + moved.join(", ") +
        " hooks, which come after the gstack hook there, to new positions. Codex keys hook trust by position, so they would stop running until you trust them again, and codex exec would skip them without asking. To remove the gstack hook yourself, delete only the gstack handler" +
        (ours.length === 1 ? " " : "s ") + ours.join(", ") + " from " + filePath +
        ", keeping your own handlers and groups as they are, then re-trust your hooks in Codex with /hooks",
      );
    }
  }
  gsAssertSettingsUnchanged(filePath);
  // Preserve the live file mode across the tmp+rename (settings.json can
  // carry API keys in its env block -- a user-tightened 0600 must never be
  // silently broadened to the default 0644). Fresh files start 0600.
  let mode = 0o600;
  if (existed) {
    try { mode = fs.statSync(filePath).mode & 0o777; } catch {}
    fs.copyFileSync(filePath, process.env.GSTACK_BACKUP_PATH ?? "");
    fs.writeFileSync(process.env.GSTACK_BAK_LATEST ?? "", (process.env.GSTACK_BACKUP_PATH ?? "") + "\n");
    gsRotateBackups(filePath, 10);
  }
  const tmp = process.env.GSTACK_TMP_PATH ?? "";
  if (GS_CODEX) {
    const before = gsCodexProblem(settings);
    if (before) gsCodexRefuse(filePath, "the new content: " + before);
  }
  fs.writeFileSync(tmp, afterText + "\n", { mode, flag: "wx" });
  try {
    fs.chmodSync(tmp, mode);
    if (GS_CODEX) {
      const reread = gsCodexProblem(JSON.parse(fs.readFileSync(tmp, "utf8")));
      if (reread) gsCodexRefuse(filePath, "the written copy: " + reread);
    }
    gsAssertSettingsUnchanged(filePath);
    fs.renameSync(tmp, filePath);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException | null;
      if (!e || e.code !== "ENOENT") throw err;
    }
  }
  return true;
}
