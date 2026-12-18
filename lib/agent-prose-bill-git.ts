/**
 * Offline git subprocess and bounded `cat-file --batch` blob reader shared by
 * `lib/agent-prose-bill-diff.ts`.
 *
 * Zero third-party dependencies, zero working-tree writes, strictly offline
 * (`GIT_NO_LAZY_FETCH=1`, `core.fsmonitor=false`, `core.hooksPath=/dev/null`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "./spawn-sync";

export interface GitignoreRule {
  pattern: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
}

export interface GitignoreFile {
  dir: string;
  rules: GitignoreRule[];
}

function escapeGitignoreRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** Parse one .gitignore file into ordered path-matching rules scoped to its directory. */
export function parseGitignoreFile(relPosix: string, text: string): GitignoreFile {
  const dir = path.posix.dirname(relPosix);
  const normDir = dir === "." ? "" : dir;
  const rules: GitignoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    let pat = negated ? line.slice(1) : line;
    if (!pat) continue;
    const dirOnly = pat.endsWith("/");
    if (dirOnly) pat = pat.replace(/\/+$/, "");
    const anchored = pat.startsWith("/") || pat.includes("/");
    pat = pat.replace(/^\/+/, "");
    if (!pat) continue;
    rules.push({ pattern: pat, negated, dirOnly, anchored });
  }
  return { dir: normDir, rules };
}

function globToRegex(pat: string, ignoreCase: boolean): RegExp {
  const escaped = escapeGitignoreRegex(pat).replace(/\\\*/g, "[^/]*").replace(/\\\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, ignoreCase ? "i" : "");
}

function matchesGitignoreRule(relToDir: string, isDirToken: boolean, rule: GitignoreRule, ignoreCase: boolean): boolean {
  const re = globToRegex(rule.pattern, ignoreCase);
  const parts = relToDir.split("/");
  if (rule.dirOnly) {
    const limit = isDirToken ? parts.length : parts.length - 1;
    for (let i = 0; i < limit; i++) {
      const prefix = parts.slice(0, i + 1).join("/");
      if (rule.anchored ? re.test(prefix) : re.test(parts[i]!)) return true;
    }
    return false;
  }
  if (rule.anchored) return re.test(relToDir);
  return parts.some((seg) => re.test(seg));
}

/** Return true when rawToken is ignored by the ordered list of scoped .gitignore files. */
export function isPathGitignored(rawToken: string, gitignoreFiles: GitignoreFile[], ignoreCase: boolean = false): boolean {
  const norm = rawToken.replace(/\\/g, "/").replace(/^\.\//, "");
  const isDirToken = norm.endsWith("/");
  const clean = norm.replace(/\/+$/, "");
  if (!clean) return false;

  let ignored = false;
  for (const gf of gitignoreFiles) {
    let relToDir = clean;
    if (gf.dir !== "") {
      const cleanCmp = ignoreCase ? clean.toLowerCase() : clean;
      const dirCmp = ignoreCase ? gf.dir.toLowerCase() : gf.dir;
      if (!cleanCmp.startsWith(`${dirCmp}/`)) continue;
      relToDir = cleanCmp.slice(dirCmp.length + 1);
    }
    if (!relToDir) continue;
    for (const rule of gf.rules) {
      if (matchesGitignoreRule(relToDir, isDirToken, rule, ignoreCase)) {
        ignored = !rule.negated;
      }
    }
  }
  return ignored;
}

/** Probe whether the filesystem hosting dirPath is case-insensitive, strictly read-only. */
export function isCaseInsensitiveFs(dirPath: string): boolean {
  const flipAsciiCase = (name: string): string =>
    name.replace(/[a-zA-Z]/g, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));

  const probeDir = (dir: string, names: string[], knownEntries: Set<string>): boolean | null => {
    for (const name of names) {
      if (!/[a-zA-Z]/.test(name)) continue;
      const flipped = flipAsciiCase(name);
      if (flipped === name) continue;
      if (knownEntries.has(flipped)) return false;
      let origStat: fs.Stats;
      try {
        origStat = fs.lstatSync(path.join(dir, name));
      } catch {
        continue;
      }
      try {
        const flipStat = fs.lstatSync(path.join(dir, flipped));
        return origStat.ino === 0 || (origStat.dev === flipStat.dev && origStat.ino === flipStat.ino);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
        continue;
      }
    }
    return null;
  };

  try {
    const entries = fs.readdirSync(dirPath);
    const probed = probeDir(dirPath, entries, new Set(entries));
    if (probed !== null) return probed;
  } catch {
    // fall through to parent/platform fallback
  }
  const base = path.basename(dirPath);
  const parent = path.dirname(dirPath);
  if (parent && parent !== dirPath && /[a-zA-Z]/.test(base)) {
    try {
      const siblings = fs.readdirSync(parent);
      const probed = probeDir(parent, [base], new Set(siblings));
      if (probed !== null) return probed;
    } catch {
      // fall through to platform default
    }
  }
  return process.platform === "win32" || process.platform === "darwin";
}

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const GIT_BATCH_CHUNK_BYTES = 16 * 1024 * 1024;

export interface GitByteBudget {
  bytesRead: number;
  maxTotalBytes: number;
  capped: boolean;
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_")) continue;
    if (v !== undefined) env[k] = v;
  }
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/** Run an offline, hookless git command inside `rootReal`. */
export function runGit(
  rootReal: string,
  args: string[],
  input?: string,
): { ok: boolean; status: number | null; stdout: Buffer; stderr: string } {
  const res = spawnSync(
    "git",
    ["-C", rootReal, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
    { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, input, env: sanitizedGitEnv() },
  );
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout ?? ""), "utf8"),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? ""),
  };
}

/** Resolve whether .gitignore matching is case-insensitive (Git core.ignoreCase in git repos, else FS probe). */
export function resolveGitignoreIgnoreCase(rootReal: string): boolean {
  const inGit = runGit(rootReal, ["rev-parse", "--git-dir"]);
  if (inGit.ok) {
    const cfg = runGit(rootReal, ["config", "--get", "--bool", "core.ignorecase"]);
    if (cfg.ok) return cfg.stdout.toString("utf8").trim() === "true";
    return false;
  }
  return isCaseInsensitiveFs(rootReal);
}

export interface GitignoredDirSet {
  dirs: Set<string>;
  ignoreCase: boolean;
}

function hasGitAncestor(startDir: string): boolean {
  let cur = startDir;
  for (let depth = 0; depth < 64; depth++) {
    if (fs.existsSync(path.join(cur, ".git"))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

/**
 * Return untracked gitignored directories relative to `rootReal` (POSIX paths
 * without trailing slash). Any directory that contains a tracked file is never
 * included, so real tracked files inside partially-ignored trees (such as
 * `.gstack/ship-policy.json`) remain visible while generated host-render output
 * directories (`.cursor/`, `.agents/`, `.gemini-cli/`, etc.) are pruned.
 */
export function findGitignoredDirs(rootReal: string): GitignoredDirSet {
  const empty: GitignoredDirSet = { dirs: new Set<string>(), ignoreCase: false };
  if (!hasGitAncestor(rootReal)) return empty;

  const topRes = runGit(rootReal, ["rev-parse", "--show-toplevel"]);
  if (!topRes.ok) return empty;

  const trackedRes = runGit(rootReal, ["ls-files", "-z"]);
  if (!trackedRes.ok) return empty;
  const trackedFiles = trackedRes.stdout.toString("utf8").split("\0").filter(Boolean);

  const prefixRes = runGit(rootReal, ["rev-parse", "--show-prefix"]);
  const prefix = prefixRes.ok ? prefixRes.stdout.toString("utf8").trim().replace(/\/+$/, "") : "";
  // Standalone directory nested inside a parent repo's ignored scratch area: do not apply parent ignore rules.
  if (prefix && trackedFiles.length === 0) {
    const selfIgnored = runGit(rootReal, ["check-ignore", "-q", "."]);
    if (selfIgnored.status === 0) return empty;
  }

  const ignoredRes = runGit(rootReal, [
    "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z",
  ]);
  if (!ignoredRes.ok) return empty;

  const cfg = runGit(rootReal, ["config", "--get", "--bool", "core.ignorecase"]);
  const ignoreCase = cfg.ok && cfg.stdout.toString("utf8").trim() === "true";
  const norm = (p: string) => (ignoreCase ? p.toLowerCase() : p);

  const trackedDirs = new Set<string>();
  for (const rel of trackedFiles) {
    let idx = rel.indexOf("/");
    while (idx !== -1) {
      trackedDirs.add(norm(rel.slice(0, idx)));
      idx = rel.indexOf("/", idx + 1);
    }
  }

  const candidates: string[] = [];
  for (const entry of ignoredRes.stdout.toString("utf8").split("\0")) {
    if (!entry || !entry.endsWith("/")) continue;
    const relDir = entry.replace(/\/+$/, "");
    if (!relDir || relDir === ".") continue;
    if (!trackedDirs.has(norm(relDir))) candidates.push(relDir);
  }
  const dirs = new Set<string>();
  for (const matched of checkGitIgnoredPaths(rootReal, candidates)) {
    const relDir = matched.replace(/\/+$/, "");
    if (relDir) dirs.add(norm(relDir));
  }
  return { dirs, ignoreCase };
}

/** True when `relPosix` or any of its ancestor directories is an untracked gitignored directory. */
export function isGitignoredDir(relPosix: string, ignored: GitignoredDirSet): boolean {
  if (ignored.dirs.size === 0) return false;
  const clean = relPosix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return false;
  const key = ignored.ignoreCase ? clean.toLowerCase() : clean;
  if (ignored.dirs.has(key)) return true;
  let idx = key.indexOf("/");
  while (idx !== -1) {
    if (ignored.dirs.has(key.slice(0, idx))) return true;
    idx = key.indexOf("/", idx + 1);
  }
  return false;
}

function checkGitIgnoredPaths(rootReal: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const batch = runGit(rootReal, ["check-ignore", "-z", "--stdin"], paths.join("\0") + "\0");
  if (batch.ok) return batch.stdout.toString("utf8").split("\0").filter(Boolean);
  if (batch.status === 1) return [];
  // Fallback one-by-one if a pathspec error (exit 128) aborted the batch
  const out: string[] = [];
  for (const p of paths) {
    const single = runGit(rootReal, ["check-ignore", "-z", "--stdin"], p + "\0");
    if (single.ok) out.push(...single.stdout.toString("utf8").split("\0").filter(Boolean));
  }
  return out;
}

/** Return which non-symlinked repo-relative head paths are matched by .gitignore rules. */
export function findGitignoredFiles(rootReal: string, files: { path: string; symlinkTarget?: string }[]): string[] {
  const eligible = files.filter((f) => !f.symlinkTarget).map((f) => f.path);
  return checkGitIgnoredPaths(rootReal, eligible);
}

function preflightGitBlobSizes(rootReal: string, uniqueOids: string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  if (uniqueOids.length === 0) return sizes;
  const check = runGit(rootReal, ["cat-file", "--batch-check"], `${uniqueOids.join("\n")}\n`);
  if (!check.ok) throw new Error(`git cat-file --batch-check failed: ${check.stderr.trim() || "unknown error"}`);
  for (const line of check.stdout.toString("utf8").split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    const oid = parts[0]!;
    const kind = parts[1] ?? "malformed";
    const size = Number.parseInt(parts[2] ?? "-1", 10);
    if (kind !== "blob" || !Number.isFinite(size) || size < 0) {
      throw new Error(`git base object ${oid} is unavailable (${kind}); fetch missing blobs before running --diff`);
    }
    sizes.set(oid, size);
  }
  for (const oid of uniqueOids) {
    if (!sizes.has(oid)) {
      throw new Error(`git cat-file --batch-check omitted object ${oid}; fetch missing blobs before running --diff`);
    }
  }
  return sizes;
}

/** Preflight blob sizes and read git blobs in bounded 16 MiB `cat-file --batch` chunks. */
export function batchReadGitBlobs(
  rootReal: string,
  oids: string[],
  maxFileBytes: number,
  oversizeOids: Set<string>,
  byteBudget: GitByteBudget,
  warnings: string[],
  truncatedReasons: string[],
  maxEntries?: number,
): Map<string, Buffer> {
  const unique = [...new Set(oids)];
  const map = new Map<string, Buffer>();
  if (unique.length === 0) return map;

  const sizes = preflightGitBlobSizes(rootReal, unique);
  const chunks: string[][] = [];
  let cur: string[] = [];
  let curBytes = 0;
  let kept = 0;

  for (const oid of unique) {
    const size = sizes.get(oid)!;
    if (size > maxFileBytes) {
      oversizeOids.add(oid);
      continue;
    }
    if (size === 0) {
      map.set(oid, Buffer.alloc(0));
      continue;
    }
    if (maxEntries !== undefined && kept >= maxEntries) {
      const msg = `Git base scan reached ${maxEntries} entry cap.`;
      warnings.push(msg);
      truncatedReasons.push(msg);
      break;
    }
    if (byteBudget.bytesRead + size > byteBudget.maxTotalBytes) {
      if (!byteBudget.capped) {
        byteBudget.capped = true;
        const msg = `Git base scan reached ${byteBudget.maxTotalBytes} byte cap.`;
        warnings.push(msg);
        truncatedReasons.push(msg);
      }
      break;
    }
    kept += 1;
    byteBudget.bytesRead += size;
    if (cur.length > 0 && curBytes + size + 128 > GIT_BATCH_CHUNK_BYTES) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(oid);
    curBytes += size + 128;
  }
  if (cur.length > 0) chunks.push(cur);

  for (const chunk of chunks) {
    const res = runGit(rootReal, ["cat-file", "--batch"], `${chunk.join("\n")}\n`);
    if (!res.ok) throw new Error(`git cat-file failed: ${res.stderr.trim() || "unknown error"}`);
    const buf = res.stdout;
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl < 0) throw new Error("truncated git cat-file --batch header");
      const header = buf.subarray(pos, nl).toString("utf8");
      pos = nl + 1;
      const parts = header.split(" ");
      const oid = parts[0]!;
      const kind = parts[1] ?? "malformed";
      if (kind !== "blob") {
        throw new Error(`git base object ${oid} is unavailable (${kind}); fetch missing blobs before running --diff`);
      }
      const size = Number.parseInt(parts[2] ?? "-1", 10);
      if (!Number.isFinite(size) || size < 0 || pos + size > buf.length) {
        throw new Error(`truncated git cat-file --batch payload for ${oid}`);
      }
      // Copy blob bytes so the up-to-16 MiB batch stdout buffer can be reclaimed immediately
      map.set(oid, Buffer.from(buf.subarray(pos, pos + size)));
      pos += size + 1;
    }
    for (const oid of chunk) {
      if (!map.has(oid)) {
        throw new Error(`git cat-file --batch omitted object ${oid}; fetch missing blobs before running --diff`);
      }
    }
  }
  return map;
}
