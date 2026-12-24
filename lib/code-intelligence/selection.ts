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

import { type Dirent, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join, relative, resolve, sep } from "path";
import { gitAnswer } from "../git-answer";
import { hasRepoPolicyStore, repoPolicyTierBatch } from "../gbrain-repo-policy-client";
import { canonicalizeRemote } from "../gstack-memory-helpers";
import type { CodeProviderId, OpClass } from "./contract";
import { resolveStateRoot } from "../state-root";

export interface Selection {
  provider: CodeProviderId | null;
  /** Absolute repo path → the user's answer for it; `false` keeps the repository out. */
  consents: Record<string, boolean>;
  /** Canonical origins and Git folders of repositories marked "no", so a worktree or another clone stays out too. */
  keptOut: string[];
  /** Paths marked "no" whose repository names, if any, are in `keptOut`. An older gstack stored only the path, which says nothing once the folder is gone. */
  named: string[];
  /** Folder the user said yes to → the names of repositories marked "no" that he let go along with it. A newer "no" takes its names out. */
  accepted: Record<string, string[]>;
  /** Provider id → the absolute repo path it last indexed (so search finds it). */
  roots: Record<string, string>;
  /** User explicitly chose no indexing — never offer again. */
  declined: boolean;
}

const EMPTY: Selection = { provider: null, consents: {}, keptOut: [], named: [], accepted: {}, roots: {}, declined: false };

function storePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveStateRoot(env);
  return join(home, "code-intelligence.json");
}

/** The stored answers. Throws when the file is there but cannot be read, because it may hold a "no". */
function stored(env: NodeJS.ProcessEnv = process.env): Selection {
  const p = storePath(env);
  let raw: Partial<Selection>;
  try {
    raw = JSON.parse(readFileSync(p, "utf-8"));
    if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
    const { consents = {}, keptOut = [], named = [], accepted = {} } = raw;
    if (typeof consents !== "object" || consents === null || Array.isArray(consents) || !Object.values(consents).every((v) => typeof v === "boolean")) throw new Error("bad answers");
    if (typeof accepted !== "object" || accepted === null || Array.isArray(accepted)) throw new Error("bad answers");
    for (const list of [keptOut, named, ...Object.values(accepted)]) if (!Array.isArray(list) || !list.every((u) => typeof u === "string")) throw new Error("bad origins");
  } catch (err) {
    // A link whose target is away is not "no answers".
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(p, { throwIfNoEntry: false })) return { ...EMPTY };
    throw new Error(`${p} could not be read, and it may keep repositories out. Repair it, or delete it to start over`);
  }
  return {
    provider: raw.provider ?? null,
    consents: raw.consents ?? {},
    keptOut: raw.keptOut ?? [],
    named: raw.named ?? [],
    accepted: raw.accepted ?? {},
    roots: raw.roots && typeof raw.roots === "object" ? raw.roots : {},
    declined: raw.declined === true,
  };
}

/** The selection for display and defaults: a file that cannot be read counts as no provider chosen. */
export function readSelection(env: NodeJS.ProcessEnv = process.env): Selection {
  try {
    return stored(env);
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

/** One writer at a time, so two answers given at the same moment are both kept. */
function update(env: NodeJS.ProcessEnv, change: (current: Selection) => Selection): Selection {
  const lock = `${storePath(env)}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  for (const end = Date.now() + 5000; ; ) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 30_000) rmSync(lock, { recursive: true, force: true }); // its writer died: a write takes milliseconds
      else if (Date.now() > end) throw new Error(`${lock} is held by another gstack command; nothing was recorded. Try again`);
      else Bun.sleepSync(10);
    }
  }
  try {
    const next = change(stored(env));
    save(storePath(env), next);
    return next;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function setProvider(provider: CodeProviderId | null, env: NodeJS.ProcessEnv = process.env): Selection {
  // Choosing a provider clears a prior decline; clearing to null records one,
  // so the session-start offer is never repeated after an explicit "none".
  return update(env, (current) => ({ ...current, provider, declined: provider === null }));
}

const real = (p: string): string => {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
};

const git = (repoPath: string, ...args: string[]): string => gitAnswer(repoPath, args);

/** Every URL of the origin, as Git contacts it and as configured (a `url.*.insteadOf` rule rewrites it): a policy or a "no" can hold any of them. */
export function originUrls(repoPath: string, timeout?: number): string[] {
  const used = gitAnswer(repoPath, ["remote", "get-url", "--all", "origin"], timeout);
  return used ? [...new Set(`${used}\n${gitAnswer(repoPath, ["config", "--get-all", "remote.origin.url"], timeout)}`.split("\n").filter(Boolean))] : [];
}

/** One name for a repository however its URL is written: with a login or without, over HTTPS or SSH, with SSH's user left to its config. */
function originName(url: string): string {
  const name = canonicalizeRemote(withoutDefaultPort(url).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1")).toLowerCase();
  return url.includes("://") ? name : name.replace(/^([^/:]+):\/*/, "$1/");
}
const withoutDefaultPort = (url: string): string => url.replace(/^(ssh:\/\/[^/]*):22\/|^(https:\/\/[^/]*):443\/|^(http:\/\/[^/]*):80\//i, "$1$2$3/");
const origins = (repoPath: string): string[] => [...new Set(originUrls(repoPath).map(originName).filter(Boolean))];
const topLevel = (repoPath: string): string => real(git(repoPath, "rev-parse", "--show-toplevel") || repoPath);
const commonDir = (repoPath: string): string => git(repoPath, "rev-parse", "--path-format=absolute", "--git-common-dir");

/** Every name a "no" is kept under: the origins, and the Git folder that a repository and its worktrees share. */
const names = (repoPath: string): string[] => [...origins(repoPath), commonDir(repoPath)].filter(Boolean);

/**
 * Record the user's yes or no for one repository. The newest answer wins. A "no" is also kept under the repository's
 * names, which covers its worktrees and other clones and beats any older "yes" for them; a "yes" clears those names,
 * and any "no" for a folder inside it, though another repository in there stays out on its own.
 * When Git cannot say which repository this is, the answer is recorded for the folder alone and this throws.
 */
export function setConsent(repoPath: string, consented: boolean, env: NodeJS.ProcessEnv = process.env): Selection {
  const at = real(repoPath);
  let mine: string[] = [], replaced: string[] = [], others: string[] = [], along: string[] = [], failed: unknown;
  try {
    mine = names(repoPath);
    if (consented) replaced = noesOf(stored(env)).filter((p) => placesOf(p, repoPath).some((q) => q === at || isInside(q, at)));
    if (consented) along = innerNoes(repoPath, env).flatMap(names);
    others = replaced.map(names).filter((theirs) => !theirs.some((n) => mine.includes(n))).flat();
  } catch (err) {
    [mine, replaced, others, along, failed] = [[], [], [], [], err];
  }
  const next = update(env, (current) => {
    const keptOut = current.keptOut.filter((n) => !mine.includes(n));
    keptOut.push(...(consented ? others.filter((n) => !keptOut.includes(n)) : mine));
    const consents = Object.fromEntries(Object.entries(current.consents).filter(([p]) => real(p) !== at && !replaced.includes(p)));
    consents[resolve(repoPath)] = consented;
    const named = current.named.filter((p) => real(p) !== at);
    const known = named.length < current.named.length || (!failed && (mine.length > 0 || existsSync(at)));
    if (!consented && known) named.push(resolve(repoPath));
    const accepted = { ...current.accepted };
    if (consented) accepted[at] = [...new Set([...(accepted[at] ?? []), ...along])];
    else delete accepted[at];
    if (!consented) for (const [folder, list] of Object.entries(accepted)) accepted[folder] = list.filter((n) => !mine.includes(n));
    for (const [folder, list] of Object.entries(accepted)) if (list.length === 0) delete accepted[folder];
    return { ...current, consents, keptOut, named, accepted };
  });
  if (failed) {
    throw new Error(`recorded "${consented ? "yes" : "no"}" for ${repoPath} only, not for its worktrees or other clones, and an earlier "no" for those still holds here. Run this again once Git can read them. ${failed instanceof Error ? failed.message : failed}`);
  }
  return next;
}

/**
 * What to tell the user when an older gstack recorded a "no" for a folder that is gone now: which repository it held
 * can't be told, so any repository without its own answer could be the one. Undefined when there is no such folder.
 */
function lostNo(repoPath: string, env: NodeJS.ProcessEnv): string | undefined {
  const { consents, named } = stored(env);
  const lost = Object.keys(consents).find((p) => !consents[p] && !named.includes(p) && !existsSync(p));
  const yes = (p: string): string => `gstack-code-intelligence consent '${p.replaceAll("'", "'\\''")}' yes`;
  return lost && `you marked ${lost} "no", but that folder is gone, so it could have been this repository. ` +
    `If it wasn't: ${yes(resolve(repoPath))}. To drop the old "no": ${yes(lost)}`;
}

/**
 * Where a "no" for `p` falls, seen from `repoPath`: the folder itself and, for a folder inside a repository, the same
 * folder in `repoPath`'s checkout of it.
 */
function placesOf(p: string, repoPath: string): string[] {
  const own = real(p), top = topLevel(p);
  if (top === own) return [own];
  const mine = names(repoPath);
  return names(p).some((n) => mine.includes(n)) ? [own, join(topLevel(repoPath), relative(top, own))] : [own];
}

const isInside = (p: string, folder: string): boolean => p.startsWith(folder.endsWith(sep) ? folder : folder + sep);
const noesOf = ({ consents }: Selection): string[] => Object.keys(consents).filter((p) => !consents[p]);

/** The repositories inside a folder whose files go along with it. In a repository a provider reads what Git lists there; elsewhere, everything. */
function reposInside(at: string): string[] {
  const holdsRepo = (dir: string): boolean => dir !== at && existsSync(join(dir, ".git"));
  if (git(at, "rev-parse", "--show-toplevel")) {
    const dirs = new Set<string>();
    for (const file of gitAnswer(at, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], 60_000).split("\0")) {
      for (let dir = dirname(file); dir !== "." && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
    }
    return [...dirs].map((dir) => join(at, dir)).filter(holdsRepo);
  }
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (holdsRepo(dir)) found.push(dir);
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {} // a provider can't read it either
    for (const e of entries) if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules") walk(join(dir, e.name));
  };
  walk(at);
  return found;
}

/**
 * The folders the user kept out that go along when `repoPath` is sent, because a provider takes a folder whole: the
 * ones marked "no", and copies of a repository with a "no" in it, unless a newer yes covers them.
 */
export function innerNoes(repoPath: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const sel = stored(env), at = real(repoPath), noes = noesOf(sel);
  const inner = noes.filter((p) => placesOf(p, repoPath).some((q) => isInside(q, at)));
  const held = new Set([...sel.keptOut, ...noes.flatMap(names)]);
  if (held.size === 0) return inner;
  const yeses = Object.keys(sel.consents).filter((p) => sel.consents[p]).map(real);
  const copies = reposInside(at).filter((r) => {
    const settled = Object.entries(sel.accepted).flatMap(([folder, list]) => (folder === r || isInside(r, folder) ? list : []));
    const open = names(r).filter((n) => held.has(n) && !settled.includes(n));
    if (open.length === 0) return false;
    // Its own yes is enough, unless a "no" is for the whole repository or for a folder in it.
    return !yeses.includes(r) || open.some((n) => sel.keptOut.includes(n)) || noes.some((p) => placesOf(p, r).some((q) => isInside(q, r)));
  });
  return [...new Set([...inner, ...copies])];
}

/** The user has to answer once more before anything goes; the message says how. */
export class Unsettled extends Error {}

function innerNo(repoPath: string, env: NodeJS.ProcessEnv): string | undefined {
  const [inner] = innerNoes(repoPath, env), marked = !!inner && noesOf(stored(env)).includes(inner);
  const say = (answer: string): string => `gstack-code-intelligence consent '${resolve(repoPath).replaceAll("'", "'\\''")}' ${answer}`;
  return inner && `${marked ? `you marked ${inner}` : `${inner} is another copy of a repository you marked`} "no", and gstack can't leave it out of what it sends from ${resolve(repoPath)}. ` +
    `To send all of it, that folder too: ${say("yes")}. To keep all of it out: ${say("no")}`;
}

/**
 * Whether the user marked this repository "no". A "no" also covers the folders inside it, its worktrees and its
 * other clones, until a newer "yes" for one of them. Throws when Git could not say which repository this is, or when
 * the answers cannot be read.
 */
export function isKeptOut(repoPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const sel = stored(env);
  const noes = noesOf(sel);
  if (noes.length === 0 && sel.keptOut.length === 0) return false;
  const mine = names(repoPath);
  if (mine.some((n) => sel.keptOut.includes(n))) return true;
  const answers = new Map(Object.entries(sel.consents).map(([p, v]) => [real(p), v && !noes.some((n) => real(n) === real(p))]));
  const at = real(repoPath);
  // The nearest answer wins. A yes counts for its own repository, not for others inside its folder.
  const top = topLevel(repoPath);
  let yes: string | undefined;
  for (let dir = at, inside = true; !yes; dir = dirname(dir)) {
    const answer = answers.get(dir);
    if (answer === false) return true;
    if (answer && inside) yes = dir;
    if (dir === top) inside = false;
    if (dirname(dir) === dir) break;
  }
  // A "no" for this folder in another checkout counts here too, unless the yes is for this very folder or one nearer.
  if (yes && noes.some((p) => placesOf(p, repoPath).some((q) => isInside(q, yes) && (q === at || isInside(at, q))))) return true;
  if (!yes && noes.some((p) => names(p).some((n) => mine.includes(n)))) return true;
  const inner = innerNo(repoPath, env);
  if (inner) throw new Unsettled(inner);
  if (yes) return false;
  const lost = mine.length > 0 && lostNo(repoPath, env);
  if (lost) throw new Unsettled(lost);
  return false;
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
  const limit = originLimit(repoPath, env, opClass === "write")?.limit;
  return limit === "error" || limit === "deny" || (limit === "read-only" && opClass === "write");
}

/**
 * The origin URL a trust policy limits most, checked under every URL of the origin and, when the folder's content is
 * sent, of the repositories that go along inside it. Undefined when none is limited. Throws when Git could not say what
 * an origin is.
 */
export function originLimit(repoPath: string, env: NodeJS.ProcessEnv = process.env, content = true): { url: string; limit: "error" | "deny" | "read-only" } | undefined {
  if (!hasRepoPolicyStore(env)) return undefined; // nothing was ever set: skip the git spawn too
  return urlsLimit([repoPath, ...(content ? reposInside(real(repoPath)) : [])].flatMap((at) => originUrls(at)), env);
}

/** The one of these URLs that a trust policy limits most. */
export function urlsLimit(urls: string[], env: NodeJS.ProcessEnv = process.env): { url: string; limit: "error" | "deny" | "read-only" } | undefined {
  // The batch lookup: the single one replaces a damaged store with an empty one.
  const found = [...repoPolicyTierBatch([...new Set([...urls, ...urls.map(originName)])], env)].map(([url, { tier, error }]) => ({ url, limit: error ? "error" : tier }));
  for (const limit of ["error", "deny", "read-only"] as const) {
    const hit = found.find((f) => f.limit === limit);
    if (hit) return { url: hit.url, limit };
  }
  return undefined;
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
  return update(env, (current) => ({ ...current, roots: { ...current.roots, [provider]: resolve(repoPath) } }));
}

export function getRoot(provider: CodeProviderId, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readSelection(env).roots[provider];
}
