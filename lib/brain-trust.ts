/**
 * brain-trust — may a session with no repository go to the brain gbrain would write to?
 *
 * Only a brain marked `brain_trust_policy@<id>: personal` gets one. A brain marked shared, not marked, or whose
 * address or config cannot be read counts as shared. A brain on this machine (PGLite, no remote MCP) is always the
 * user's own. A brain the agent reaches over HTTP never gets one: its pages travel through the artifacts Git
 * repository, where a mark on one brain says nothing about who else reads them.
 *
 * The id is a hash of the brain's address without the password. `gstack-config endpoint-hash` prints `local` for every
 * Postgres brain, and setup marks `local` personal without asking, so that mark does not count here.
 */
import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { buildGbrainEnv, gbrainConfigDir } from "./gbrain-exec";
import { classifyGbrainMcpEntry, type GbrainMcpEntry } from "./gbrain-mcp-locality";
import { readConfigKey } from "./state-root";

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

/** `http` is the route the caller already chose, so a config that changes in between can't give two answers. */
export function brainTrust(env: NodeJS.ProcessEnv = process.env, http = isRemoteHttpBrain(env)): BrainTrust {
  if (http) {
    return {
      id: "http",
      personal: false,
      why: "your agent uses a brain on another machine, which gets pages through your artifacts repository. They would stay in its Git history for everyone and every brain that reads it",
    };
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
