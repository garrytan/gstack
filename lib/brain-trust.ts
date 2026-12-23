/**
 * brain-trust — may a session with no repository go to the brain gbrain would write to?
 *
 * Only a brain marked `brain_trust_policy@<id>: personal` gets one. A brain marked shared, not marked, or whose
 * address or config cannot be read counts as shared. A brain on this machine (PGLite, no remote MCP) is always the
 * user's own.
 *
 * The id: a remote MCP brain uses the one `gstack-config endpoint-hash` prints, a hash of its URL. That command prints
 * `local` for every Postgres brain, and setup marks `local` personal without asking, so a Postgres brain gets its own
 * id: a hash of its address without the password.
 */
import { createHash } from "crypto";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { buildGbrainEnv, gbrainConfigDir } from "./gbrain-exec";
import { classifyGbrainMcpEntry, type GbrainMcpEntry } from "./gbrain-mcp-locality";
import { gitAnswer } from "./git-answer";
import { readConfigKey, resolveStateRoot } from "./state-root";

export interface BrainTrust {
  /** Which brain this is: `local`, a hash of its address, or "" when that could not be read. */
  id: string;
  /** Sessions with no repository may go to this brain. */
  personal: boolean;
  /** One line for the user when they may not. */
  why: string;
}

const sha = (text: string, chars: number): string => createHash("sha256").update(text).digest("hex").slice(0, chars);

const UNREADABLE: BrainTrust = { id: "", personal: false, why: "the brain is remote and its address could not be read, so it is treated as shared" };

/** The mark on a brain: under its long id first, then the short one `gstack-config endpoint-hash` prints. */
function markOf(id: string, env: NodeJS.ProcessEnv): { mark: string | null; key: string } {
  const long = readConfigKey(`brain_trust_policy@${id}`, env), short = id.slice(0, 8);
  return long === null ? { mark: readConfigKey(`brain_trust_policy@${short}`, env), key: short } : { mark: long, key: id };
}

function judge(address: string | null, env: NodeJS.ProcessEnv): BrainTrust {
  if (!address || address.includes("${")) return UNREADABLE;
  const id = sha(address, 16), { mark, key } = markOf(id, env);
  if (mark === "personal") return { id, personal: true, why: "" };
  return {
    id,
    personal: false,
    why: `the brain is remote and ${mark === "shared" ? "marked shared" : "not marked personal or shared, so it is treated as shared"}. ` +
      `If only you can read it: gstack-config set brain_trust_policy@${key} personal`,
  };
}

/** The Postgres address without its password; null when it names no host or cannot be parsed. */
function postgresAddress(url: string): string | null {
  try {
    const u = new URL(url.trim());
    if (!u.hostname && !u.searchParams.get("host")) return null;
    u.searchParams.delete("password");
    u.searchParams.sort();
    return `${u.username}@${u.host}${u.pathname}${u.searchParams.size > 0 ? `?${u.searchParams}` : ""}`;
  } catch {
    return null;
  }
}

function gbrainMcpEntry(env: NodeJS.ProcessEnv): GbrainMcpEntry | undefined {
  try {
    return JSON.parse(readFileSync(join(env.HOME || homedir(), ".claude.json"), "utf-8"))?.mcpServers?.gbrain;
  } catch {
    return undefined;
  }
}

/** The agent talks to a brain over HTTP on another machine, so pages are staged for it instead of imported here. */
export function isRemoteHttpBrain(env: NodeJS.ProcessEnv = process.env): boolean {
  return classifyGbrainMcpEntry(gbrainMcpEntry(env), env) === "remote";
}

export function brainTrust(env: NodeJS.ProcessEnv = process.env): BrainTrust {
  if (isRemoteHttpBrain(env)) {
    const url = gbrainMcpEntry(env)?.url;
    return judge(typeof url === "string" && url ? url : null, env);
  }
  const dir = gbrainConfigDir(env);
  if (!dir) return judge(null, env);
  const file = join(dir, "config.json");
  let cfg: { engine?: unknown; database_url?: unknown; remote_mcp?: { mcp_url?: unknown } } = {};
  if (existsSync(file)) {
    try {
      cfg = JSON.parse(readFileSync(file, "utf-8")) ?? {};
    } catch {
      return judge(null, env);
    }
  }
  if (cfg.remote_mcp) return judge(typeof cfg.remote_mcp.mcp_url === "string" ? cfg.remote_mcp.mcp_url : null, env);
  const used = buildGbrainEnv({ baseEnv: env });
  const url = used.GBRAIN_DATABASE_URL?.trim() || used.DATABASE_URL?.trim() || (typeof cfg.database_url === "string" ? cfg.database_url.trim() : "");
  if (!url) return { id: "local", personal: true, why: "" };
  return judge(postgresAddress(url), env);
}

/**
 * Trust for pages that go to the artifacts Git repository, which a brain on another machine pulls. Every brain that
 * repository was used with counts, because switching to a new brain does not stop the old one pulling.
 */
export function publishTrust(env: NodeJS.ProcessEnv = process.env): BrainTrust {
  const root = resolveStateRoot(env), file = join(root, ".artifacts-brains.json");
  try {
    const claude = join(env.HOME || homedir(), ".claude.json");
    if (existsSync(claude)) JSON.parse(readFileSync(claude, "utf-8"));
    if (!isRemoteHttpBrain(env)) return { id: "none", personal: false, why: "no brain on another machine is set up" };
    const trust = brainTrust(env);
    if (!trust.id) return trust;
    const used: Record<string, string[]> = existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : {};
    const repo = sha(gitAnswer(root, ["remote", "get-url", "origin"]), 16);
    const before = used[repo] ?? [];
    if (!before.includes(trust.id)) writeFileSync(file, JSON.stringify({ ...used, [repo]: [...before, trust.id] }));
    if (!trust.personal) return trust;
    // Pages staged before the repository was set up are recorded under no repository.
    for (const id of [...before, ...(used[sha("", 16)] ?? [])]) {
      const { mark, key } = markOf(id, env);
      if (mark !== "personal") {
        return { id: trust.id, personal: false, why: "its artifacts repository was also used with a brain not marked personal. " +
          `If only you can read that one too: gstack-config set brain_trust_policy@${key} personal` };
      }
    }
    return trust;
  } catch {
    return UNREADABLE;
  }
}
