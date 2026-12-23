/**
 * selection — persists the user's chosen code-intelligence provider and the
 * repositories they keep out of it. Stored at `$GSTACK_HOME/code-intelligence.json`
 * (default `~/.gstack/`), the same home the rest of gstack uses.
 *
 * Portions copyright (c) 2026 Sina Matian, time-attack/gstack (GStack 2), MIT.
 *
 * Choosing a provider is the yes for every repository. One marked "no", or whose
 * trust policy is `deny`, stays out. No selection at all is the provider-OFF
 * default: callers degrade to grep / the file-only decision store.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { spawnSync } from "child_process";
import { hasRepoPolicyStore, repoPolicyTier } from "../gbrain-repo-policy-client";
import { canonicalizeRemote } from "../gstack-memory-helpers";
import type { CodeProviderId, OpClass } from "./contract";
import { resolveStateRoot } from "../state-root";

export interface Selection {
  provider: CodeProviderId | null;
  /** Absolute repo path → the user's answer for it; `false` keeps the repository out. */
  consents: Record<string, boolean>;
  /** Canonical origins of repositories marked "no", so another clone or a deleted folder stays out too. */
  keptOut: string[];
  /** Provider id → the absolute repo path it last indexed (so search finds it). */
  roots: Record<string, string>;
  /** User explicitly chose no indexing — never offer again. */
  declined: boolean;
}

const EMPTY: Selection = { provider: null, consents: {}, keptOut: [], roots: {}, declined: false };

function storePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveStateRoot(env);
  return join(home, "code-intelligence.json");
}

export function readSelection(env: NodeJS.ProcessEnv = process.env): Selection {
  const p = storePath(env);
  if (!existsSync(p)) return { ...EMPTY };
  try {
    const raw = JSON.parse(readFileSync(p, "utf-8")) as Partial<Selection>;
    return {
      provider: raw.provider ?? null,
      consents: raw.consents && typeof raw.consents === "object" ? raw.consents : {},
      keptOut: Array.isArray(raw.keptOut) ? raw.keptOut : [],
      roots: raw.roots && typeof raw.roots === "object" ? raw.roots : {},
      declined: raw.declined === true,
    };
  } catch {
    return { ...EMPTY };
  }
}

function save(p: string, value: unknown): void {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), "utf-8");
  renameSync(tmp, p);
}

const write = (selection: Selection, env: NodeJS.ProcessEnv = process.env): void => save(storePath(env), selection);

export function setProvider(provider: CodeProviderId | null, env: NodeJS.ProcessEnv = process.env): Selection {
  // Choosing a provider clears a prior decline; clearing to null records one,
  // so the session-start offer is never repeated after an explicit "none".
  const next = { ...readSelection(env), provider, declined: provider === null };
  write(next, env);
  return next;
}

const real = (p: string): string => {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
};

/** Git's answer for a folder; "" when there is none (not a repository, no such remote). Throws when Git could not say. */
const git = (repoPath: string, ...args: string[]): string => {
  const cwd = resolve(repoPath);
  if (!existsSync(cwd)) return "";
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: 5000, env: { ...process.env, LC_ALL: "C" } });
  if (r.status === 0) return r.stdout.trim();
  if (/not a git repository|No such remote|must be run in a work tree/i.test(r.stderr ?? "")) return "";
  throw new Error(`Git could not read ${cwd}: ${(r.stderr || r.error?.message || "no answer").trim().split("\n")[0]}`);
};

const origin = (repoPath: string): string => canonicalizeRemote(git(repoPath, "remote", "get-url", "origin")).toLowerCase();
const topLevel = (repoPath: string): string => real(git(repoPath, "rev-parse", "--show-toplevel") || repoPath);
const commonDir = (repoPath: string): string => git(repoPath, "rev-parse", "--path-format=absolute", "--git-common-dir");

/**
 * Record the user's yes or no for one repository. The newest answer wins: it replaces one recorded under another path
 * to the same folder, and a "no" also drops an older "yes" for its worktrees and other clones, and for folders that
 * are gone or that Git cannot read. When Git cannot say which
 * repository this is, the answer is recorded for the folder alone and this throws.
 */
export function setConsent(repoPath: string, consented: boolean, env: NodeJS.ProcessEnv = process.env): Selection {
  let url = "", common = "", failed: unknown;
  try {
    url = origin(repoPath);
    common = commonDir(repoPath);
  } catch (err) {
    failed = err;
  }
  const replaced = (p: string): boolean => {
    try {
      return !existsSync(p) || (!!common && commonDir(p) === common) || (!!url && origin(p) === url);
    } catch {
      return true;
    }
  };
  const at = real(repoPath);
  const older = Object.entries(readSelection(env).consents).filter(([p, yes]) => real(p) === at || (!consented && yes && replaced(p))).map(([p]) => p);
  // Read after the Git calls, so an answer given meanwhile is kept.
  const current = readSelection(env);
  const keptOut = current.keptOut.filter((u) => u !== url);
  if (!consented && url) keptOut.push(url);
  const consents = { ...current.consents };
  for (const p of older) delete consents[p];
  consents[resolve(repoPath)] = consented;
  const next: Selection = { ...current, consents, keptOut };
  write(next, env);
  if (failed) throw failed;
  return next;
}

/**
 * Whether the user marked this repository "no". A "no" also covers the folders inside it, its worktrees and its
 * other clones; a "yes" for this exact folder or its top level wins over a "no" recorded elsewhere. Throws when Git
 * could not say which repository this is.
 */
export function isKeptOut(repoPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const sel = readSelection(env);
  const noes = Object.keys(sel.consents).filter((p) => !sel.consents[p]);
  if (noes.length === 0 && sel.keptOut.length === 0) return false;
  const answers = new Map(Object.entries(sel.consents).map(([p, v]) => [real(p), v && !noes.some((n) => real(n) === real(p))]));
  const at = real(repoPath);
  const own = answers.get(at) ?? answers.get(topLevel(repoPath));
  if (own !== undefined) return !own;
  for (let dir = at; ; dir = dirname(dir)) {
    if (answers.get(dir) === false) return true;
    if (dirname(dir) === dir) break;
  }
  const url = origin(repoPath);
  if (url && sel.keptOut.includes(url)) return true;
  const common = commonDir(repoPath);
  return noes.some((p) => (!!common && commonDir(p) === common) || (!!url && origin(p) === url));
}

/**
 * True once per repository: the caller prints the first-use line. A repository the user said yes to needs none. Kept
 * in its own file, so recording a notice can never undo an answer given at the same moment.
 */
export function firstUse(repoPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let top = resolve(repoPath);
  try {
    top = topLevel(repoPath);
  } catch {}
  const { consents } = readSelection(env);
  if (consents[top] === true || consents[resolve(repoPath)] === true) return false;
  const p = join(dirname(storePath(env)), "code-intelligence-noticed.json");
  let noticed: string[] = [];
  try {
    const raw = JSON.parse(readFileSync(p, "utf-8"));
    if (Array.isArray(raw)) noticed = raw;
  } catch {}
  if (noticed.includes(top)) return false;
  save(p, [...noticed, top]);
  return true;
}

/**
 * The per-remote trust store (gstack-gbrain-repo-policy) is the SINGLE
 * authority for consent-to-send: a `deny` tier vetoes the provider choice
 * and any recorded yes, so two stores can never disagree about whether
 * code may leave this repo (R1, fork port wave 2 review). The veto is
 * op-class-aware (R2): `read-only` means "search allowed, page writes never"
 * (the exact semantics runCodeImport in bin/gstack-gbrain-sync.ts enforces —
 * code ingest writes pages), so it vetoes write-class ops (register / index /
 * refresh / add / delete) while read-class ops (search / export / status)
 * pass; `deny` vetoes both classes. Mirrors the gbrain-sync chokepoint's
 * polarity: no policy store → no veto (nothing was ever set); unreadable
 * store OR unspawnable policy helper → veto for every op class (fail-closed —
 * a policy the user set must not be bypassed by a broken store or a helper
 * that can't run). Reads through the shared lib/gbrain-repo-policy-client.ts
 * so this site and the gbrain-sync gate can never drift.
 */
function repoPolicyVeto(repoPath: string, opClass: OpClass, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!hasRepoPolicyStore(env)) return false; // fast path: nothing was ever set — skip the git spawn too
  const url = git(repoPath, "remote", "get-url", "origin");
  if (!url) return false; // no remote → policy (keyed by remote) has nothing set for this repo
  const res = repoPolicyTier(url, env);
  if (res.error) return true; // fail-closed (unreadable store or spawn failure alike)
  if (res.tier === "deny") return true; // deny beats consent for every op class
  return res.tier === "read-only" && opClass === "write"; // read-only: writes never, reads pass
}

/** `unreadable`: Git could not say which repository this is, so a "no" or a `deny` might apply and nothing is sent. */
export type Verdict = "ok" | "no_provider" | "kept_out" | "policy" | "unreadable";

/**
 * Whether the chosen provider may have this repository's content, and if not, why. `opClass` defaults to
 * "write" so a caller that doesn't classify its op gets the fail-closed answer; pass "read" only for ops
 * that write no pages (search / export / status).
 */
export function sendVerdict(repoPath: string, env: NodeJS.ProcessEnv = process.env, opClass: OpClass = "write"): Verdict {
  const sel = readSelection(env);
  if (sel.provider === null) return "no_provider";
  try {
    if (isKeptOut(repoPath, env)) return "kept_out";
    return repoPolicyVeto(repoPath, opClass, env) ? "policy" : "ok";
  } catch {
    return "unreadable";
  }
}

export function hasConsent(repoPath: string, env: NodeJS.ProcessEnv = process.env, opClass: OpClass = "write"): boolean {
  return sendVerdict(repoPath, env, opClass) === "ok";
}

/** Record the repo path a provider last indexed, so search reads the same graph. */
export function setRoot(provider: CodeProviderId, repoPath: string, env: NodeJS.ProcessEnv = process.env): Selection {
  const current = readSelection(env);
  const next: Selection = { ...current, roots: { ...current.roots, [provider]: resolve(repoPath) } };
  write(next, env);
  return next;
}

export function getRoot(provider: CodeProviderId, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readSelection(env).roots[provider];
}
