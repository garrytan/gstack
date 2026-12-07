/**
 * Offline git subprocess and bounded `cat-file --batch` blob reader shared by
 * `lib/agent-prose-bill-diff.ts`.
 *
 * Zero third-party dependencies, zero working-tree writes, strictly offline
 * (`GIT_NO_LAZY_FETCH=1`, `core.fsmonitor=false`, `core.hooksPath=/dev/null`).
 */
import { spawnSync } from "./spawn-sync";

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

/** Return which non-symlinked repo-relative head paths are matched by .gitignore rules. */
export function findGitignoredFiles(rootReal: string, files: { path: string; symlinkTarget?: string }[]): string[] {
  const eligible = files.filter((f) => !f.symlinkTarget).map((f) => f.path);
  if (eligible.length === 0) return [];
  const batch = runGit(rootReal, ["check-ignore", "-z", "--stdin"], eligible.join("\0") + "\0");
  if (batch.ok) return batch.stdout.toString("utf8").split("\0").filter(Boolean);
  if (batch.status === 1) return [];
  // Fallback one-by-one if a pathspec error (exit 128) aborted the batch
  const out: string[] = [];
  for (const p of eligible) {
    const single = runGit(rootReal, ["check-ignore", "-z", "--stdin"], p + "\0");
    if (single.ok) out.push(...single.stdout.toString("utf8").split("\0").filter(Boolean));
  }
  return out;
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
