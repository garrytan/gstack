/**
 * bin-context — tiny shared helpers for non-interactive gstack bins that need the
 * project slug, current branch, and argv flags. Extracted from the decision bins
 * (gstack-decision-log / gstack-decision-search) so the slug/branch/flag plumbing
 * lives in one audited place instead of being copy-pasted per bin.
 */

import { spawnSync } from "child_process";
import { createHash, randomBytes } from "crypto";
import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "path";
import { resolveStateRoot } from "./state-root";
import {
  canonicalRemote,
  collisionSlug,
  legacyRemoteSlug,
  normalizeIdentityPath,
  readGitConfigOrigin,
  remoteIdentity,
  remoteSlug,
} from "./remote-identity";

/** Keep the slug inside the [a-zA-Z0-9._-] alphabet gstack-slug promises (`tr -cd`). */
export function sanitizeSlug(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, "");
}

/**
 * A Windows path in the MSYS form git-bash's `pwd` reports:
 * `C:\Users\j\foo` → `/c/Users/j/foo`. gstack-slug keys its cache on THAT form
 * (`tr '/' '_'`), so a native lookup must reproduce it exactly or it misses the very
 * entry gstack-slug wrote and silently re-derives instead of staying consistent.
 * Exported for the cache-key test; non-Windows paths pass through unchanged.
 */
export function toMsysPath(p: string): string {
  const drive = p.match(/^([A-Za-z]):[\\/]/);
  const body = (drive ? p.slice(2) : p).replace(/\\/g, "/");
  return drive ? `/${drive[1].toLowerCase()}${body}` : body;
}

/** `-f` in bash terms: a regular file (following symlinks), never a directory. */
function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

// Marker tiers mirror bin/gstack-slug's `_outermost_project_root` exactly.
// STRONG = canonical version-control / language project files ("this directory
// is a real project of its own"); .git is checked separately because it can be
// a directory (normal repo) or a file (worktree / submodule pointer).
// WEAK = content-only project signals (markdown bundles, asset collections).
const STRONG_FILE_MARKERS = [".project.yaml", "package.json", "pyproject.toml", "Cargo.toml", "Gemfile", "go.mod"];
const WEAK_FILE_MARKERS = ["README.md", "README", "README.rst", "LICENSE", "LICENSE.md"];

/**
 * Native port of bin/gstack-slug's `_outermost_project_root`: walk UP
 * from `startDir` tracking the OUTERMOST ancestor holding a strong marker and
 * the outermost holding a weak marker. Outermost STRONG wins; else outermost
 * WEAK; else "". Build/deploy artifacts (.vercel, node_modules, dist, ...) are
 * deliberately NOT markers, so they can't establish a phantom project root.
 *
 * Termination mirrors the bash fix for windows-free-tests: break on dirname's
 * FIXED POINT (drive roots `C:\`, relative `.`, UNC `//srv` never reach the
 * literal "/"), with a 64-depth belt-and-braces cap. Exported for the
 * hostile-path termination tests.
 */
export function outermostProjectRoot(startDir: string): string {
  let dir = startDir;
  let outermostStrong = "";
  let outermostWeak = "";
  let depth = 0;
  while (dir && dir !== "/" && depth < 64) {
    if (existsSync(join(dir, ".git")) || STRONG_FILE_MARKERS.some((m) => isFile(join(dir, m)))) {
      outermostStrong = dir;
    } else if (WEAK_FILE_MARKERS.some((m) => isFile(join(dir, m)))) {
      outermostWeak = dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break; // dirname fixed point (C:\, ., //srv)
    dir = parent;
    depth += 1;
  }
  // Strong markers win over weak; either wins over nothing.
  return outermostStrong || outermostWeak;
}

/**
 * Native port of bin/gstack-slug's `_outermost_remote_repo` (step 1a): walk UP
 * from `startDir` tracking the OUTERMOST ancestor that has a `.git` entry
 * (directory for normal clones, FILE for git-worktrees/submodules — `git -C`
 * resolves a worktree's remote through its main clone) AND whose `origin`
 * remote resolves. This is the canonical-identity walk: a marker-only
 * ancestor with no resolvable origin (stray empty ~/.git, stray package.json)
 * cannot win here, so it cannot hijack remote-derived identity the way it can
 * hijack the marker walk above. Nested-repo semantics preserved: an inner
 * repo under an outer canonical-remote repo still resolves to the OUTER
 * repo's remote (outermost wins). git spawns only at `.git`-bearing ancestors
 * — typically one. Exported for the parity tests.
 */
function gitRawOriginUrl(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync("git", ["-C", dir, "config", "--get-all", "remote.origin.url"], {
    encoding: "utf-8",
    env,
    timeout: 10_000,
  });
  if (r.status !== 0) return "";
  for (const raw of (r.stdout || "").split(/\r?\n/)) {
    const u = raw.trim();
    if (u) return u;
  }
  return "";
}

export function outermostRemoteRepo(startDir: string, env: NodeJS.ProcessEnv = process.env): { root: string; url: string } {
  let dir = startDir;
  let root = "";
  let url = "";
  let depth = 0;
  while (dir && dir !== "/" && depth < 64) {
    if (existsSync(join(dir, ".git"))) {
      const u = gitRawOriginUrl(dir, env);
      if (u) {
        root = dir;
        url = u;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break; // dirname fixed point (C:\, ., //srv)
    dir = parent;
    depth += 1;
  }
  return { root, url };
}

/**
 * Native port of bin/gstack-slug's resolution order, used when that script cannot be
 * spawned (see resolveSlug). Same steps, same alphabet, same cache file — so this and
 * the shell path always agree. They must: the bins WRITE using this, while the
 * Context Recovery preamble READS using the script.
 *
 * Resolution order (parity with the bash script, pinned by
 * test/bin-context-windows-slug.test.ts against test/gstack-slug-cwd-walk-up.test.ts
 * and test/gstack-slug-parity.test.ts):
 *   0. $GSTACK_PROJECT_SLUG env override — wins over everything, never cached.
 *   0m. A counted .gstack-project marker (see projectMarkerRoot): the marked
 *      folder's own remote slug, else its basename, cached in its own entry so
 *      removing the marker leaves the repo's entry as it was. Scope
 *      "repository" ignores every marker.
 *   1. Walk UP to the OUTERMOST project root (see outermostProjectRoot). Without
 *      the walk, a nested/vendored repo derived its slug from the INNERMOST
 *      `git remote get-url origin`, splitting the store the bash side keeps whole.
 *   2. Cached slug is sticky (#2212) — EXCEPT two provable bug shapes. Entries
 *      are versioned ("v2:<slug>"); an unversioned entry is recomputed once and
 *      moves only when it equals the pre-#3003 last-two slug of a 3+-segment
 *      remote:
 *      - old-bug shape (#1125): cached value equals basename(cwd) while the
 *        walk-up says cwd is NOT the project root; that cache came from the
 *        pre-walk-up resolver, so recompute and heal.
 *      - degraded-ancestor shape (2026-08-17), STRAY-REPO shape ONLY: cached
 *        equals the marker root's basename, the marker root is anchored by a
 *        .git entry whose origin does NOT resolve (the stray empty ~/.git
 *        live bug), and a remote-bearing repo BELOW it exists — the
 *        pre-remote-first resolver degraded to that stray ancestor's basename
 *        (SLUG=<username>). A marker root anchored by package.json /
 *        pyproject etc. with NO .git is legit #2212 sticky identity and must
 *        NOT be healed. Legit remote-adopting stickiness is safe too: there
 *        the repo that adopted the remote IS the marker root (remote root ==
 *        project root), so the heal never fires.
 *   3. Canonical remote-derived slug from the OUTERMOST remote-bearing repo
 *      (see outermostRemoteRepo — never PROJECT_ROOT, which may be a
 *      marker-only ancestor with no remote): remoteSlug() from
 *      lib/remote-identity.ts — owner-repo for 2-segment and local remotes,
 *      "<last-two>-<16 hex>" for 3+-segment hosted remotes (#3003) —
 *      byte-parity with browse/bin/remote-slug. Degenerate slugs
 *      ("", ".", "..", anything with "/") are rejected — a hostile origin
 *      like `url = ..` must never escape ~/.gstack/projects/<slug>.
 *   4. Project root's basename; else basename(cwd) for plain non-project folders.
 */
/** gstack-slug's per-path cache file: the cwd in MSYS form with "/" → "_". */
export function slugCacheFile(stateRoot: string, cwd: string): string {
  return join(stateRoot, "slug-cache", toMsysPath(cwd).replace(/\//g, "_"));
}

/**
 * Twin of gstack-slug's `_git_common_dir` (#2767): the physical git common dir
 * of the repository holding `cwd` (nearest `.git` entry), read from `.git`
 * files without spawning git; "" outside git. A linked worktree's `.git` file
 * names its gitdir, whose `commondir` file points at the shared dir.
 */
function gitDirs(cwd: string): { localDir: string; commonDir: string } {
  let dir = cwd;
  for (let depth = 0; dir && depth < 64; depth++) {
    const dotGit = join(dir, ".git");
    try {
      const st = statSync(dotGit);
      if (st.isDirectory()) {
        const phys = realpathSync(dotGit);
        return { localDir: phys, commonDir: phys };
      }
      if (st.isFile()) {
        const m = readFileSync(dotGit, "utf-8").match(/^gitdir: *(.+)$/m);
        if (!m) return { localDir: "", commonDir: "" };
        const gitdir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(dir, m[1].trim());
        let common = gitdir;
        try {
          const rel = readFileSync(join(gitdir, "commondir"), "utf-8").split("\n")[0].trim();
          if (rel) common = isAbsolute(rel) ? rel : resolve(gitdir, rel);
        } catch {
          // no commondir file: a submodule or plain gitdir is its own common dir
        }
        return { localDir: realpathSync(gitdir), commonDir: realpathSync(common) };
      }
    } catch {
      // no .git here (or unreadable) — keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { localDir: "", commonDir: "" };
}

export function gitCommonDir(cwd: string): string {
  return gitDirs(cwd).commonDir;
}

/**
 * The cache entries gstack-slug consults, in its deterministic read order:
 * the repository-scoped entry (keyed on the git common dir), then the main
 * checkout's pre-#2767 per-path entry, then this directory's own per-path
 * entry. Outside git all three collapse to the per-path entry.
 */
export function slugCacheReadOrder(stateRoot: string, cwd: string): string[] {
  const legacy = slugCacheFile(stateRoot, cwd);
  const common = gitCommonDir(cwd);
  if (!common) return [legacy];
  const files = [slugCacheFile(stateRoot, common)];
  if (basename(common) === ".git") files.push(slugCacheFile(stateRoot, dirname(common)));
  files.push(legacy);
  return [...new Set(files)];
}

/** Cache entries written since #3003 carry this version prefix ("v2:<slug>"). */
export const SLUG_CACHE_VERSION_PREFIX = "v2:";
/** v3 cache entries live under slug-cache/v3/ with ownership identity verification. */
export const SLUG_CACHE_V3_PREFIX = "v3:";
const REPO_IDENTITY_FILE = ".repo-identity";

/** Unambiguous v3 cache filename encoding (% -> %25, _ -> %5f, / -> _, hashed if >200 chars). */
export function slugCacheV3Key(p: string): string {
  const norm = toMsysPath(p);
  const escaped = norm.replace(/%/g, "%25").replace(/_/g, "%5f").replace(/\//g, "_");
  if (escaped.length > 200) {
    return `h-${createHash("sha256").update(norm).digest("hex").slice(0, 16)}`;
  }
  return escaped;
}

/** v3 cache file under <stateRoot>/slug-cache/v3/ (leaving top-level v2 entries readable by older installs). */
export function slugCacheV3File(stateRoot: string, p: string): string {
  return join(stateRoot, "slug-cache", "v3", slugCacheV3Key(p));
}

function markerCacheV3File(stateRoot: string, root: string): string {
  return join(stateRoot, "slug-cache", "v3", "marker", slugCacheV3Key(root));
}

function slugCachePairs(stateRoot: string, cwd: string): Array<{ v3: string; v2: string }> {
  const paths: string[] = [];
  const common = gitCommonDir(cwd);
  if (common) {
    paths.push(common);
    if (basename(common) === ".git") paths.push(dirname(common));
  }
  paths.push(cwd);
  const seen = new Set<string>();
  const pairs: Array<{ v3: string; v2: string }> = [];
  for (const p of paths) {
    const v3 = slugCacheV3File(stateRoot, p);
    if (seen.has(v3)) continue;
    seen.add(v3);
    pairs.push({ v3, v2: slugCacheFile(stateRoot, p) });
  }
  return pairs;
}

/**
 * Check whether a paired v2 cache file still agrees with a verified v3 entry.
 * Returns true if v2 matches v3.slug OR if v2 was overwritten by a different
 * repo whose path collided on the v2 filename (e.g. a/b_c vs a_b/c), so a
 * foreign v2 collision never invalidates this repo's v3 entry. Returns false
 * if v2 was intentionally changed to an unowned or self-owned slug (e.g. a
 * manual/test v2 override) or deleted.
 */
function v2AgreesWithV3(stateRoot: string, v2File: string, v3: ParsedV3Entry): boolean {
  let raw: string;
  try {
    raw = readFileSync(v2File, "utf-8");
  } catch {
    return false;
  }
  if (raw === `${SLUG_CACHE_VERSION_PREFIX}${v3.slug}`) return true;
  if (!raw.startsWith(SLUG_CACHE_VERSION_PREFIX)) return false;
  const otherSlug = sanitizeSlug(raw.slice(SLUG_CACHE_VERSION_PREFIX.length).trim());
  if (!otherSlug || otherSlug === "." || otherSlug === "..") return false;
  const otherOwner = readRepoIdentity(stateRoot, otherSlug);
  return otherOwner !== "" && otherOwner !== v3.id;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function isValidIdentity(id: string): boolean {
  return /^(remote|git|dir):.+/.test(id) && !/[\r\n]/.test(id);
}

function identityMatches(owner: string, primaryId: string, localId: string, prevDirId = ""): boolean {
  return (
    owner !== "" &&
    (owner === primaryId || (localId !== "" && owner === localId) || (prevDirId !== "" && owner === prevDirId))
  );
}

function shouldUpgradeIdentity(
  allowLocalFallback: boolean,
  owner: string,
  primaryId: string,
  localId: string,
  prevDirId: string,
): boolean {
  if (!allowLocalFallback || primaryId === owner) return false;
  if (primaryId.startsWith("remote:") && owner === localId) return true;
  if (prevDirId !== "" && owner === prevDirId) return true;
  return false;
}

function findUniqueRemoteBucket(stateRoot: string, primaryId: string): string {
  if (!primaryId.startsWith("remote:")) return "";
  const pdir = join(stateRoot, "projects");
  try {
    const st = lstatSync(pdir);
    if (st.isSymbolicLink() || !st.isDirectory()) return "";
  } catch {
    return "";
  }
  let entries: string[];
  try {
    entries = readdirSync(pdir);
  } catch {
    return "";
  }
  let found = "";
  let count = 0;
  for (const name of entries) {
    if (!name || name === "." || name === ".." || sanitizeSlug(name) !== name) continue;
    const owner = readRepoIdentity(stateRoot, name);
    if (owner === primaryId) {
      count += 1;
      if (count === 1) found = name;
      else return "";
    }
  }
  return count === 1 ? found : "";
}

export function readRepoIdentity(stateRoot: string, slug: string): string {
  const bucket = join(stateRoot, "projects", slug);
  try {
    if (!lstatSync(bucket).isDirectory()) return "";
    const idFile = join(bucket, REPO_IDENTITY_FILE);
    if (!lstatSync(idFile).isFile()) return "";
    const line = (readFileSync(idFile, "utf-8").split("\n")[0] || "").replace(/\r$/, "");
    return isValidIdentity(line) ? line : "";
  } catch {
    return "";
  }
}

function bucketHasUserFiles(bucket: string, depth = 0): boolean {
  if (depth > 8) return true;
  try {
    const st = lstatSync(bucket);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    for (const name of readdirSync(bucket)) {
      if (
        depth === 0 &&
        (name === REPO_IDENTITY_FILE ||
          name.startsWith(`${REPO_IDENTITY_FILE}.`) ||
          name === ".former-slugs" ||
          name.startsWith(".former-slugs."))
      ) {
        continue;
      }
      const full = join(bucket, name);
      try {
        const est = lstatSync(full);
        if (est.isSymbolicLink() || !est.isDirectory()) return true;
        if (bucketHasUserFiles(full, depth + 1)) return true;
      } catch {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

interface ParsedV3Entry {
  slug: string;
  id: string;
  cfg: string;
  rem: string;
  legacy: string;
  prev: string;
  adopt: string;
}

function parseV3Entry(file: string): ParsedV3Entry | undefined {
  let raw: string;
  try {
    if (!lstatSync(file).isFile()) return undefined;
    raw = readFileSync(file, "utf-8");
  } catch {
    return undefined;
  }
  const lines = raw.split(/\r?\n/);
  let slug = "";
  let id = "";
  let cfg = "";
  let rem = "";
  let legacy = "";
  let prev = "";
  let adopt = "";
  for (const line of lines.slice(0, 8)) {
    if (!line) continue;
    if (!slug && line.startsWith(SLUG_CACHE_V3_PREFIX)) {
      slug = sanitizeSlug(line.slice(SLUG_CACHE_V3_PREFIX.length).trim());
    } else if (!id && line.startsWith("id:")) {
      id = line.slice(3).trim();
    } else if (!cfg && line.startsWith("cfg:")) {
      const v = line.slice(4).trim();
      if (v === "none" || /^[0-9a-f]{16}$/.test(v) || /^c[0-9a-f]{15}$/.test(v)) cfg = v;
    } else if (!rem && line.startsWith("rem:")) {
      const v = line.slice(4).trim();
      if (v && !/[\s@]/.test(v)) rem = v;
    } else if (!legacy && line.startsWith("legacy:")) {
      const v = sanitizeSlug(line.slice(7).trim());
      if (v && v !== "." && v !== "..") legacy = v;
    } else if (!prev && line.startsWith("prev:")) {
      const v = line.slice(5).trim();
      if (isValidIdentity(v)) prev = v;
    } else if (!adopt && line.startsWith("adopt:")) {
      const v = sanitizeSlug(line.slice(6).trim());
      if (v && v !== "." && v !== "..") adopt = v;
    }
  }
  if (!slug || slug === "." || slug === ".." || !isValidIdentity(id)) return undefined;
  return { slug, id, cfg, rem, legacy, prev, adopt };
}

/**
 * Remember `former` as an earlier bucket of the project now filed under `slug`
 * (twin of gstack-slug's .former-slugs lines; --adopt-legacy --from reads them).
 */
function noteFormerBucket(stateRoot: string, slug: string, former: string): void {
  const file = join(stateRoot, "projects", slug, ".former-slugs");
  try {
    let current = "";
    try {
      current = readFileSync(file, "utf-8");
    } catch {
      // no file yet
    }
    if (current.split("\n").includes(former)) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${former}\n`, "utf-8");
  } catch {
    // best-effort reminder; the bucket itself is untouched
  }
}

function formatV3Entry(slug: string, id: string, cfg = "", legacy = "", rem = "", prev = "", adopt = ""): string {
  const parts = [`${SLUG_CACHE_V3_PREFIX}${slug}`, `id:${id}`];
  if (cfg) parts.push(`cfg:${cfg}`);
  if (rem) parts.push(`rem:${rem}`);
  if (legacy) parts.push(`legacy:${legacy}`);
  if (prev) parts.push(`prev:${prev}`);
  if (adopt) parts.push(`adopt:${adopt}`);
  return `${parts.join("\n")}\n`;
}

/**
 * Zero-git-spawn outermost origin lookup for warm-hit verification and fast reads.
 * A complex ancestor that wraps a different inner repository returns an empty
 * fp (never warm-cached): its digest cannot see the inner repository's origin change.
 */
function fastOutermostOrigin(cwd: string, markerRoot: string, env: NodeJS.ProcessEnv = process.env): { root: string; url: string; complex: boolean; fp: string } {
  if (markerRoot) {
    const common = existsSync(join(markerRoot, ".git")) ? gitCommonDir(markerRoot) : "";
    if (!common) return { root: "", url: "", complex: false, fp: "none" };
    const res = readGitConfigOrigin(common, env);
    if (res.status === "complex") return { root: markerRoot, url: "", complex: true, fp: res.fp };
    return res.status === "ok"
      ? { root: markerRoot, url: res.url, complex: false, fp: res.fp }
      : { root: "", url: "", complex: false, fp: "none" };
  }
  let dir = cwd;
  let root = "";
  let url = "";
  let fp = "none";
  let complex = false;
  let innerCommon = "";
  for (let depth = 0; dir && dir !== "/" && depth < 64; depth++) {
    if (existsSync(join(dir, ".git"))) {
      const common = gitCommonDir(dir);
      if (common) {
        const res = readGitConfigOrigin(common, env);
        if (res.status === "complex") {
          root = dir;
          url = "";
          fp = innerCommon && innerCommon !== common ? "" : res.fp;
          complex = true;
        } else if (res.status === "ok") {
          root = dir;
          url = res.url;
          fp = res.fp;
          complex = false;
        }
        innerCommon ||= common;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { root, url, complex, fp };
}

function effectiveOriginConfigFp(cwd: string, markerRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return fastOutermostOrigin(cwd, markerRoot, env).fp;
}

/**
 * Verify a warm v3 entry still matches the checkout currently on disk (zero git spawns).
 * Supports both simple origin-URL hashes and deterministic `c<15hex>` digests for
 * `[include]` / `config.worktree` repositories so sparse/included checkouts still hit warm.
 */
function v3ConfigAgreesWithCheckout(v3: ParsedV3Entry, cwd: string, markerRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (v3.id.startsWith("git:") || v3.id.startsWith("dir:")) {
    const anchor = markerRoot || outermostProjectRoot(cwd) || cwd;
    if (localIdentityFor(anchor).localId !== v3.id) return false;
  }
  const fo = fastOutermostOrigin(cwd, markerRoot, env);
  if (v3.cfg) return fo.fp !== "" && fo.fp === v3.cfg;
  if (fo.complex) return false;
  if (v3.id.startsWith("remote:")) {
    if (!fo.url) return false;
    return remoteIdentity(fo.url, safeRealpath(fo.root)) === v3.id;
  }
  return true;
}

function localIdentityFor(anchor: string): { localId: string; prevDirId: string; anchorCommon: string; mainRoot: string } {
  const phys = safeRealpath(anchor);
  const anchorCommon = existsSync(join(phys, ".git")) ? gitCommonDir(phys) : "";
  if (anchorCommon) {
    const mainRoot = basename(anchorCommon) === ".git" ? dirname(anchorCommon) : "";
    const prevDirId = mainRoot ? `dir:${normalizeIdentityPath(mainRoot)}` : "";
    return { localId: `git:${normalizeIdentityPath(anchorCommon)}`, prevDirId, anchorCommon, mainRoot };
  }
  return { localId: `dir:${normalizeIdentityPath(phys)}`, prevDirId: "", anchorCommon: "", mainRoot: "" };
}

function linkedWorktreeRoots(commonDir: string): string[] {
  if (!commonDir) return [];
  const wtDir = join(commonDir, "worktrees");
  const out: string[] = [];
  try {
    for (const name of readdirSync(wtDir)) {
      try {
        const gd = (readFileSync(join(wtDir, name, "gitdir"), "utf-8").split(/\r?\n/)[0] || "").trim();
        if (!gd) continue;
        const abs = isAbsolute(gd) ? gd : resolve(join(wtDir, name), gd);
        out.push(safeRealpath(dirname(abs)));
      } catch {
        // ignore unreadable worktree entry
      }
    }
  } catch {
    // no linked worktrees
  }
  return out;
}

function isSubdirV2Key(root: string, rest: string): boolean {
  if (!root || !rest) return false;
  if (rest === ".git") return true;
  const first = rest.split("_")[0];
  if (first && existsSync(join(root, first))) return true;
  // Handle single-component directory names containing underscores
  try {
    for (const entry of readdirSync(root)) {
      if (rest === entry || rest.startsWith(`${entry}_`)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function collectOwnV2Keys(cwd: string, commonDir: string, projectRoot: string, mainRoot: string): { exact: Set<string>; roots: string[] } {
  const exact = new Set<string>();
  const add = (p: string) => {
    if (p) exact.add(toMsysPath(p).replace(/\//g, "_"));
  };
  const physCwd = safeRealpath(cwd);
  add(cwd);
  add(physCwd);
  add(commonDir);
  add(mainRoot);
  add(projectRoot);
  if (projectRoot) add(safeRealpath(projectRoot));
  for (const wt of linkedWorktreeRoots(commonDir)) add(wt);
  const roots = [...new Set([mainRoot, projectRoot, projectRoot ? safeRealpath(projectRoot) : ""].filter(Boolean))];
  return { exact, roots };
}

/**
 * Resolve an underscore-encoded top-level v2 cache key (e.g. `_work_a_b_c_app_.git`)
 * back to all matching live paths currently on disk using bounded backtracking.
 * Returns [] when the cached checkout/worktree no longer exists on disk.
 */
function resolveLivePathsForV2Key(encodedKey: string): string[] {
  if (!encodedKey.startsWith("_")) return [];
  const rest0 = encodedKey.slice(1);
  if (!rest0) return [];
  const starts: Array<{ dir: string; rem: string }> = [];
  if (process.platform === "win32" && /^[A-Za-z]_/.test(rest0)) {
    starts.push({ dir: `${rest0[0].toUpperCase()}:/`, rem: rest0.slice(2) });
  } else {
    starts.push({ dir: "/", rem: rest0 });
  }
  const matches: string[] = [];
  let visited = 0;
  const MAX_STATES = 64;
  const MAX_MATCHES = 8;

  const walk = (dir: string, rem: string): void => {
    if (visited >= MAX_STATES || matches.length >= MAX_MATCHES) return;
    visited++;
    if (!rem) {
      if (existsSync(dir)) matches.push(dir);
      return;
    }
    const idx = rem.indexOf("_");
    if (idx === -1) {
      const direct = join(dir, rem);
      if (existsSync(direct)) matches.push(direct);
      return;
    }
    const p0 = rem.slice(0, idx);
    if (p0) {
      const direct = join(dir, p0);
      if (existsSync(direct)) walk(direct, rem.slice(idx + 1));
    }
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    const wantPrefix = `${p0}_`;
    for (const entry of entries) {
      if (visited >= MAX_STATES || matches.length >= MAX_MATCHES) break;
      if (!entry.startsWith(wantPrefix)) continue;
      if (rem === entry) {
        const full = join(dir, entry);
        if (existsSync(full)) matches.push(full);
      } else if (rem.startsWith(`${entry}_`)) {
        walk(join(dir, entry), rem.slice(entry.length + 1));
      }
    }
  };

  for (const st of starts) walk(st.dir, st.rem);
  return [...new Set(matches)];
}

/**
 * Determine whether a live path decoded from a v2 cache key belongs to a DIFFERENT
 * repository than (primaryId, localId). Same remote (e.g. second clone of same GitHub repo)
 * or same git common dir (linked worktree / subdir) returns false; deleted paths return false.
 */
function livePathDiffersFromOwn(
  livePath: string,
  primaryId: string,
  localId: string,
  ownCfgFp: string,
  allowGitSpawn: boolean,
  prevDirId = "",
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  let st;
  try {
    st = statSync(livePath);
  } catch {
    return false;
  }
  const phys = safeRealpath(livePath);
  let probeDir = phys;
  let knownCommon = "";
  if (st.isDirectory() && isFile(join(phys, "HEAD")) && isFile(join(phys, "config"))) {
    knownCommon = phys;
    probeDir = basename(phys) === ".git" ? dirname(phys) : phys;
  } else if (!st.isDirectory()) {
    probeDir = dirname(phys);
  }
  const projRoot = outermostProjectRoot(probeDir);
  const anchor = projRoot || probeDir;
  const anchorCommon = knownCommon || (existsSync(join(anchor, ".git")) ? gitCommonDir(anchor) : "") || gitCommonDir(probeDir);
  const liveLocalId = anchorCommon
    ? `git:${normalizeIdentityPath(anchorCommon)}`
    : `dir:${normalizeIdentityPath(safeRealpath(anchor))}`;
  if (identityMatches(liveLocalId, primaryId, localId, prevDirId)) return false;

  const fo = fastOutermostOrigin(probeDir, "", env);
  if (!fo.complex && fo.url) {
    const cand = remoteSlug(fo.url);
    if (cand && cand !== "." && cand !== ".." && !cand.includes("/")) {
      const liveRemoteId = remoteIdentity(fo.url, safeRealpath(fo.root));
      if (identityMatches(liveRemoteId, primaryId, localId, prevDirId)) return false;
    }
  }
  if (allowGitSpawn && (fo.complex || fo.url || anchorCommon)) {
    const remote = outermostRemoteRepo(probeDir, env);
    if (remote.url) {
      const cand = remoteSlug(remote.url);
      if (cand && cand !== "." && cand !== ".." && !cand.includes("/")) {
        const liveRemoteId = remoteIdentity(remote.url, safeRealpath(remote.root));
        if (identityMatches(liveRemoteId, primaryId, localId, prevDirId)) return false;
      }
    }
  }
  return true;
}

function inspectCompetingCacheEntries(
  stateRoot: string,
  candidate: string,
  primaryId: string,
  localId: string,
  ownV2: { exact: Set<string>; roots: string[] },
  markerRoot: string,
  ownCfgFp = "",
  allowGitSpawn = true,
  prevDirId = "",
  env: NodeJS.ProcessEnv = process.env,
): { competing: boolean; sameIdentityLiveV2: boolean } {
  let sameIdentityLiveV2 = false;
  const cacheDir = join(stateRoot, "slug-cache");
  // 1. Check v3 entries (both repo and marker namespaces) — exact identity comparison.
  for (const dir of [join(cacheDir, "v3"), join(cacheDir, "v3", "marker")]) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const parsed = parseV3Entry(join(dir, name));
      if (!parsed) continue;
      if (parsed.slug !== candidate && parsed.legacy !== candidate) continue;
      if (!identityMatches(parsed.id, primaryId, localId, prevDirId)) return { competing: true, sameIdentityLiveV2 };
    }
  }
  // 2. Check v2 marker entries (unambiguous escaped keys).
  const ownMarkerKey = markerRoot ? toMsysPath(markerRoot).replace(/%/g, "%25").replace(/_/g, "%5f").replace(/\//g, "_") : "";
  try {
    for (const name of readdirSync(join(cacheDir, "marker"))) {
      if (name.startsWith(".")) continue;
      const full = join(cacheDir, "marker", name);
      try {
        if (!lstatSync(full).isFile()) continue;
        const raw = readFileSync(full, "utf-8");
        const val = sanitizeSlug((raw.startsWith(SLUG_CACHE_VERSION_PREFIX) ? raw.slice(SLUG_CACHE_VERSION_PREFIX.length) : raw).trim());
        if (val !== candidate) continue;
        if (ownMarkerKey && name === ownMarkerKey) continue;
        return { competing: true, sameIdentityLiveV2 };
      } catch {
        continue;
      }
    }
  } catch {
    // no marker dir
  }
  // 3. Check v2 top-level cache entries by resolving live paths on disk:
  //    - stale entries (removed worktrees/Conductor workspaces with 0 live paths) never compete
  //    - sibling clones / worktrees resolving to the same remote or common dir never compete (and establish ownership evidence)
  //    - colliding live paths (including underscore-ambiguous /a_b/c vs /a/b_c sharing our own v2 key!) DO compete
  try {
    for (const name of readdirSync(cacheDir)) {
      if (name.startsWith(".") || name === "v3" || name === "marker") continue;
      const full = join(cacheDir, name);
      try {
        if (!lstatSync(full).isFile()) continue;
        const raw = readFileSync(full, "utf-8");
        const val = sanitizeSlug((raw.startsWith(SLUG_CACHE_VERSION_PREFIX) ? raw.slice(SLUG_CACHE_VERSION_PREFIX.length) : raw).trim());
        if (val !== candidate) continue;
        const livePaths = resolveLivePathsForV2Key(name);
        if (livePaths.length === 0) continue; // stale entry from removed worktree/clone
        for (const lp of livePaths) {
          if (livePathDiffersFromOwn(lp, primaryId, localId, ownCfgFp, allowGitSpawn, prevDirId, env)) {
            return { competing: true, sameIdentityLiveV2: false };
          }
        }
        sameIdentityLiveV2 = true;
      } catch {
        continue;
      }
    }
  } catch {
    // no cache dir
  }
  return { competing: false, sameIdentityLiveV2 };
}

function hasCompetingCacheEntry(
  stateRoot: string,
  candidate: string,
  primaryId: string,
  localId: string,
  ownV2: { exact: Set<string>; roots: string[] },
  markerRoot: string,
  ownCfgFp = "",
  allowGitSpawn = true,
  prevDirId = "",
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return inspectCompetingCacheEntries(stateRoot, candidate, primaryId, localId, ownV2, markerRoot, ownCfgFp, allowGitSpawn, prevDirId, env).competing;
}

function inspectLegacyCheckpoints(
  bucket: string,
  canonRemote: string,
  ownRoots: Set<string>,
): { matches: number; foreign: number } {
  const cpDir = join(bucket, "checkpoints");
  let entries: string[];
  try {
    if (!lstatSync(cpDir).isDirectory()) return { matches: 0, foreign: 0 };
    entries = readdirSync(cpDir);
  } catch {
    return { matches: 0, foreign: 0 };
  }
  let matches = 0;
  let foreign = 0;
  for (const name of entries) {
    if (!name.endsWith(".md")) continue;
    const full = join(cpDir, name);
    let text: string;
    try {
      if (!lstatSync(full).isFile()) continue;
      text = readFileSync(full, "utf-8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    if (lines[0] !== "---") continue;
    let r = "";
    let root = "";
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line === "---") break;
      if (!r && line.startsWith("remote:")) r = line.slice(7).trim();
      else if (!root && line.startsWith("project_root:")) root = line.slice(13).trim();
    }
    if (canonRemote && r) {
      if (r === canonRemote) matches++;
      else foreign++;
    } else if (root) {
      const normRoot = normalizeIdentityPath(safeRealpath(root));
      if (ownRoots.has(normRoot) || ownRoots.has(normalizeIdentityPath(root))) matches++;
      else foreign++;
    } else if (r) {
      foreign++;
    }
  }
  return { matches, foreign };
}

function upgradeRepoIdentity(stateRoot: string, slug: string, newId: string): boolean {
  const bucket = join(stateRoot, "projects", slug);
  const idFile = join(bucket, REPO_IDENTITY_FILE);
  try {
    if (!lstatSync(bucket).isDirectory() || !lstatSync(idFile).isFile()) return false;
  } catch {
    return false;
  }
  const tmp = join(bucket, `${REPO_IDENTITY_FILE}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmp, `${newId}\n`, "utf-8");
    renameSync(tmp, idFile);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch {}
    return false;
  }
}

function atomicClaimRepoIdentity(
  stateRoot: string,
  slug: string,
  primaryId: string,
  localId: string,
  allowLocalFallback = true,
  prevDirId = "",
): { status: "owned"; claimedId: string } | { status: "foreign" } | { status: "readonly" } {
  const bucket = join(stateRoot, "projects", slug);
  const idFile = join(bucket, REPO_IDENTITY_FILE);
  const effLocal = allowLocalFallback ? localId : "";
  const effPrev = allowLocalFallback ? prevDirId : "";
  try {
    const bst = lstatSync(bucket);
    if (bst.isSymbolicLink() || !bst.isDirectory()) return { status: "foreign" };
  } catch {
    // bucket does not exist yet
  }
  try {
    const ist = lstatSync(idFile);
    if (ist.isSymbolicLink() || !ist.isFile()) return { status: "foreign" };
    const owner = readRepoIdentity(stateRoot, slug);
    if (!identityMatches(owner, primaryId, effLocal, effPrev)) return { status: "foreign" };
    if (shouldUpgradeIdentity(allowLocalFallback, owner, primaryId, localId, prevDirId) && upgradeRepoIdentity(stateRoot, slug, primaryId)) {
      return { status: "owned", claimedId: primaryId };
    }
    return { status: "owned", claimedId: owner };
  } catch {
    // no .repo-identity yet
  }
  try {
    mkdirSync(bucket, { recursive: true });
  } catch {
    return { status: "readonly" };
  }
  const tmp = join(bucket, `${REPO_IDENTITY_FILE}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmp, `${primaryId}\n`, "utf-8");
  } catch {
    return { status: "readonly" };
  }
  try {
    linkSync(tmp, idFile);
    try { unlinkSync(tmp); } catch {}
    return { status: "owned", claimedId: primaryId };
  } catch {
    // Either EEXIST (raced) or hard links unsupported on this filesystem.
  }
  try { unlinkSync(tmp); } catch {}
  // Fallback when hard links are unsupported (e.g. FUSE/FAT): kernel-atomic O_CREAT | O_EXCL ("wx").
  try {
    writeFileSync(idFile, `${primaryId}\n`, { encoding: "utf-8", flag: "wx" });
    return { status: "owned", claimedId: primaryId };
  } catch {
    // Lost race or read-only filesystem.
  }
  let owner = readRepoIdentity(stateRoot, slug);
  let existsAfter = false;
  try {
    lstatSync(idFile);
    existsAfter = true;
  } catch {
    existsAfter = false;
  }
  if (!owner && existsAfter) {
    const sab = new Int32Array(new SharedArrayBuffer(4));
    for (let retry = 0; retry < 3 && !owner; retry++) {
      Atomics.wait(sab, 0, 0, 10);
      owner = readRepoIdentity(stateRoot, slug);
    }
  }
  if (identityMatches(owner, primaryId, effLocal, effPrev)) {
    if (shouldUpgradeIdentity(allowLocalFallback, owner, primaryId, localId, prevDirId) && upgradeRepoIdentity(stateRoot, slug, primaryId)) {
      return { status: "owned", claimedId: primaryId };
    }
    return { status: "owned", claimedId: owner };
  }
  return owner || existsAfter ? { status: "foreign" } : { status: "readonly" };
}

function claimOrDisambiguateBucket(
  stateRoot: string,
  baseSlug: string,
  primaryId: string,
  localId: string,
  canonRemote: string,
  ownRoots: Set<string>,
  ownV2: { exact: Set<string>; roots: string[] },
  markerRoot: string,
  seededFromV2: boolean,
  isHashedRemoteSlug = false,
  ownCfgFp = "",
  allowLocalFallback = true,
  prevDirId = "",
  env: NodeJS.ProcessEnv = process.env,
): { slug: string; claimedId: string; readonly: boolean; contestedLegacy: string; adoptableLegacy: string; seededAdoptLegacy: string } {
  const effLocal = allowLocalFallback ? localId : "";
  const effPrev = allowLocalFallback ? prevDirId : "";
  const baseBucket = join(stateRoot, "projects", baseSlug);
  const baseIdFile = join(baseBucket, REPO_IDENTITY_FILE);
  let baseOwned = false;
  let baseHasIdEntry = false;
  let baseIsSymlink = false;
  try {
    const bst = lstatSync(baseBucket);
    baseIsSymlink = bst.isSymbolicLink();
    if (!baseIsSymlink && bst.isDirectory()) {
      try {
        const ist = lstatSync(baseIdFile);
        baseHasIdEntry = true;
        if (!ist.isSymbolicLink() && ist.isFile()) {
          baseOwned = identityMatches(readRepoIdentity(stateRoot, baseSlug), primaryId, effLocal, effPrev);
        }
      } catch {
        baseHasIdEntry = false;
      }
    }
  } catch {
    // base bucket absent
  }
  if (!baseOwned && !seededFromV2 && primaryId.startsWith("remote:")) {
    if (baseHasIdEntry || baseIsSymlink || !bucketHasUserFiles(baseBucket)) {
      const existing = findUniqueRemoteBucket(stateRoot, primaryId);
      if (existing) return { slug: existing, claimedId: primaryId, readonly: false, contestedLegacy: "", adoptableLegacy: "", seededAdoptLegacy: "" };
    }
  }

  const tryCandidate = (
    slug: string,
    isBase: boolean,
  ):
    | { status: "owned"; claimedId: string }
    | { status: "foreign" }
    | { status: "ambiguous"; adoptable: boolean; seededAdopt: boolean }
    | { status: "readonly" } => {
    const bucket = join(stateRoot, "projects", slug);
    const idFile = join(bucket, REPO_IDENTITY_FILE);
    try {
      const bst = lstatSync(bucket);
      if (bst.isSymbolicLink() || !bst.isDirectory()) return { status: "foreign" };
    } catch {
      // absent
    }
    let hasIdFile = false;
    try {
      const ist = lstatSync(idFile);
      if (ist.isSymbolicLink() || !ist.isFile()) return { status: "foreign" };
      hasIdFile = true;
    } catch {
      hasIdFile = false;
    }
    if (hasIdFile) {
      const owner = readRepoIdentity(stateRoot, slug);
      if (!identityMatches(owner, primaryId, effLocal, effPrev)) return { status: "foreign" };
      if (shouldUpgradeIdentity(allowLocalFallback, owner, primaryId, localId, prevDirId) && upgradeRepoIdentity(stateRoot, slug, primaryId)) {
        return { status: "owned", claimedId: primaryId };
      }
      return { status: "owned", claimedId: owner };
    }
    const hasFiles = bucketHasUserFiles(bucket);
    if (!hasFiles) {
      if (isBase && hasCompetingCacheEntry(stateRoot, slug, primaryId, localId, ownV2, markerRoot, ownCfgFp, true, prevDirId, env)) {
        return { status: "foreign" };
      }
      return atomicClaimRepoIdentity(stateRoot, slug, primaryId, localId, allowLocalFallback, prevDirId);
    }
    // Non-empty legacy bucket without .repo-identity: claim ONLY with independent ownership evidence.
    const cp = inspectLegacyCheckpoints(bucket, canonRemote, ownRoots);
    const cacheInfo = inspectCompetingCacheEntries(stateRoot, slug, primaryId, localId, ownV2, markerRoot, ownCfgFp, true, prevDirId, env);
    if (cacheInfo.competing) return { status: "ambiguous", adoptable: false, seededAdopt: false };
    if (cp.foreign > 0) {
      const seededAdopt = isBase && seededFromV2;
      return { status: "ambiguous", adoptable: seededAdopt, seededAdopt };
    }
    if (cp.matches === 0 && !(isBase && (seededFromV2 || isHashedRemoteSlug || (primaryId.startsWith("remote:") && cacheInfo.sameIdentityLiveV2)))) {
      return { status: "ambiguous", adoptable: true, seededAdopt: false };
    }
    return atomicClaimRepoIdentity(stateRoot, slug, primaryId, localId, allowLocalFallback, prevDirId);
  };

  const first = tryCandidate(baseSlug, true);
  if (first.status === "owned") return { slug: baseSlug, claimedId: first.claimedId, readonly: false, contestedLegacy: "", adoptableLegacy: "", seededAdoptLegacy: "" };
  if (first.status === "readonly") return { slug: baseSlug, claimedId: "", readonly: true, contestedLegacy: "", adoptableLegacy: "", seededAdoptLegacy: "" };
  const contestedLegacy = first.status === "ambiguous" ? baseSlug : "";
  const adoptableLegacy = first.status === "ambiguous" && first.adoptable ? baseSlug : "";
  const seededAdoptLegacy = first.status === "ambiguous" && first.seededAdopt ? baseSlug : "";

  if (primaryId.startsWith("remote:")) {
    const existing = findUniqueRemoteBucket(stateRoot, primaryId);
    if (existing) return { slug: existing, claimedId: primaryId, readonly: false, contestedLegacy, adoptableLegacy, seededAdoptLegacy };
  }

  for (let attempt = 0; attempt < 64; attempt++) {
    const candidate = collisionSlug(baseSlug, primaryId, attempt);
    if (!candidate || candidate === "." || candidate === "..") continue;
    const res = tryCandidate(candidate, false);
    if (res.status === "owned") return { slug: candidate, claimedId: res.claimedId, readonly: false, contestedLegacy, adoptableLegacy, seededAdoptLegacy };
    if (res.status === "readonly") return { slug: candidate, claimedId: "", readonly: true, contestedLegacy, adoptableLegacy, seededAdoptLegacy };
  }
  return { slug: collisionSlug(baseSlug, primaryId, 64), claimedId: "", readonly: true, contestedLegacy, adoptableLegacy, seededAdoptLegacy };
}

/**
 * Project marker (#2649, #1923), twin of bin/gstack-slug's step 0m: the innermost
 * counted `.gstack-project` on the cwd chain makes its folder the project root.
 * A marker counts when it is a regular file (not a link or a directory) owned by
 * this user, below $HOME when the cwd is under $HOME, and its folder is a git
 * toplevel or not inside any git work tree. Stat-only: never spawns git.
 */
export const PROJECT_MARKER_FILE = ".gstack-project";

function homeForms(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || env.USERPROFILE || "";
  if (!home) return [];
  let phys = home;
  try {
    phys = realpathSync(home);
  } catch {
    // keep the logical form only
  }
  return [...new Set([home, phys])].filter((h) => h !== "/");
}

function isUnder(child: string, dir: string): boolean {
  return child.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

function isHomeOrAbove(dir: string, homes: string[]): boolean {
  return dirname(dir) === dir || homes.some((h) => h === dir || isUnder(h, dir));
}

/** Why the marker in `dir` does not count, or "" when it counts. */
export function markerIgnoredReason(dir: string, underHome: boolean, homes: string[] = homeForms()): string {
  const marker = join(dir, PROJECT_MARKER_FILE);
  let st;
  try {
    st = lstatSync(marker);
  } catch {
    return "not a regular file";
  }
  if (st.isSymbolicLink()) return "a symbolic link";
  if (st.isDirectory()) return `a directory, not a file: rmdir '${marker}' && touch '${marker}'`;
  if (!st.isFile()) return "not a regular file";
  if (process.platform !== "win32" && typeof process.geteuid === "function" && st.uid !== process.geteuid()) {
    return "owned by another user";
  }
  if (["", ".", ".."].includes(sanitizeSlug(basename(dir)))) {
    return "its folder name has no letter or digit gstack can use in a project name; rename the folder or set GSTACK_PROJECT_SLUG";
  }
  if (underHome && isHomeOrAbove(dir, homes)) return "at or above $HOME";
  if (existsSync(join(dir, ".git"))) return "";
  let d = dirname(dir);
  for (let depth = 0; depth < 64; depth++) {
    if (underHome && isHomeOrAbove(d, homes)) break;
    if (existsSync(join(d, ".git"))) {
      return `inside the git work tree at ${d}; a marker counts only at a repository's top folder`;
    }
    const parent = dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return "";
}

/** The innermost counted marker's folder (physical) on the cwd chain, plus every marker ignored on the way. */
export function findProjectMarker(cwd: string, env: NodeJS.ProcessEnv = process.env): { root: string; ignored: string[] } {
  const homes = homeForms(env);
  const underHome = homes.some((h) => isUnder(cwd, h));
  const ignored: string[] = [];
  let dir = cwd;
  for (let depth = 0; dir && depth < 64; depth++) {
    const marker = join(dir, PROJECT_MARKER_FILE);
    let present = false;
    try {
      lstatSync(marker);
      present = true;
    } catch {
      // no marker here
    }
    if (present) {
      const why = markerIgnoredReason(dir, underHome, homes);
      if (!why) {
        try {
          return { root: realpathSync(dir), ignored };
        } catch {
          ignored.push(`${marker} (unreadable folder)`);
        }
      } else {
        ignored.push(`${marker} (${why})`);
      }
    }
    if (underHome && isHomeOrAbove(dir, homes)) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { root: "", ignored };
}

function markerCacheFile(stateRoot: string, root: string): string {
  return join(stateRoot, "slug-cache", "marker", toMsysPath(root).replace(/%/g, "%25").replace(/_/g, "%5f").replace(/\//g, "_"));
}

/**
 * The marked folder that sets this cwd's identity, or "". A linked worktree
 * outside the marked folder follows its main checkout: on a miss the walk
 * repeats from there, as bin/gstack-slug does.
 */
export function projectMarkerRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  let root = findProjectMarker(cwd, env).root;
  if (!root) {
    const common = gitCommonDir(cwd);
    const main = common && basename(common) === ".git" ? dirname(common) : "";
    root = main && main !== cwd && !isUnder(cwd, main) ? findProjectMarker(main, env).root : "";
  }
  if (root && isFile(join(root, ".git"))) {
    const common = gitCommonDir(root);
    if (common && basename(common) === ".git") return dirname(common);
  }
  return root;
}

function writeCacheEntry(file: string, content: string): void {
  try {
    let current: string | undefined;
    try {
      current = readFileSync(file, "utf-8");
    } catch {
      // no entry yet
    }
    if (current === content) return;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, content, "utf-8");
    renameSync(tmp, file);
  } catch {
    // best-effort cache; a miss only costs a re-derive on the next call
  }
}

/** The marked folder's slug: its own canonical remote, else its basename; ownership-verified and v3-cached. */
function markerSlug(stateRoot: string, cwd: string, root: string, env: NodeJS.ProcessEnv = process.env): string {
  const v2File = markerCacheFile(stateRoot, root);
  const v3File = markerCacheV3File(stateRoot, root);
  const v3 = parseV3Entry(v3File);
  if (
    v3 &&
    readRepoIdentity(stateRoot, v3.slug) === v3.id &&
    v2AgreesWithV3(stateRoot, v2File, v3) &&
    v3ConfigAgreesWithCheckout(v3, cwd, root, env)
  ) {
    return v3.slug;
  }

  const { localId, prevDirId, anchorCommon, mainRoot } = localIdentityFor(root);
  let url = "";
  let derivedRemote = "";
  if (existsSync(join(root, ".git"))) {
    url = gitRawOriginUrl(root, env);
    const cand = url ? remoteSlug(url) : "";
    if (cand && cand !== "." && cand !== ".." && !cand.includes("/")) derivedRemote = cand;
  }
  const primaryId = derivedRemote ? remoteIdentity(url, root) || localId : localId;
  const canonRemote = derivedRemote ? canonicalRemote(url).canonical : "";
  const cfgFp = effectiveOriginConfigFp(cwd, root, env);

  const v3Replaced = Boolean(
    v3 &&
      (((v3.id.startsWith("remote:") || v3.id.startsWith("git:")) && !identityMatches(v3.id, primaryId, localId, prevDirId)) ||
        (v3.rem !== "" && canonRemote !== "" && canonRemote !== v3.rem)),
  );
  let v2Seed = "";
  if (!v3Replaced) {
    try {
      const raw = readFileSync(v2File, "utf-8");
      if (raw.startsWith(SLUG_CACHE_VERSION_PREFIX)) v2Seed = sanitizeSlug(raw.slice(SLUG_CACHE_VERSION_PREFIX.length).trim());
    } catch {
      // miss
    }
    if (v2Seed === "." || v2Seed === "..") v2Seed = "";
  }

  const baseSlug = v2Seed || derivedRemote || sanitizeSlug(basename(root));
  if (!baseSlug || baseSlug === "." || baseSlug === "..") return "";

  const ownRoots = new Set<string>([normalizeIdentityPath(root), mainRoot ? normalizeIdentityPath(mainRoot) : ""].filter(Boolean));
  const ownV2 = collectOwnV2Keys(cwd, anchorCommon, root, mainRoot);
  const isHashedRemote = derivedRemote !== "" && baseSlug === derivedRemote && derivedRemote !== legacyRemoteSlug(url);
  const claim = claimOrDisambiguateBucket(
    stateRoot,
    baseSlug,
    primaryId,
    localId,
    canonRemote,
    ownRoots,
    ownV2,
    root,
    v2Seed !== "",
    isHashedRemote,
    cfgFp,
    !v3Replaced,
    prevDirId,
    env,
  );
  const prevOwner = v3 ? (v3Replaced ? v3.id : v3.prev) : "";
  const adoptLegacy = claim.seededAdoptLegacy || (v3 && !v3Replaced ? v3.adopt : "");
  if (
    v3Replaced &&
    v3 &&
    !claim.readonly &&
    v3.slug !== claim.slug &&
    readRepoIdentity(stateRoot, v3.slug) === v3.id &&
    bucketHasUserFiles(join(stateRoot, "projects", v3.slug))
  ) {
    noteFormerBucket(stateRoot, claim.slug, v3.slug);
  }
  if (!claim.readonly && claim.adoptableLegacy && claim.adoptableLegacy !== claim.slug) {
    noteFormerBucket(stateRoot, claim.slug, claim.adoptableLegacy);
  }
  if (!claim.readonly && claim.claimedId) {
    writeCacheEntry(v3File, formatV3Entry(claim.slug, claim.claimedId, cfgFp, claim.contestedLegacy, canonRemote, prevOwner, adoptLegacy));
    writeCacheEntry(v2File, `${SLUG_CACHE_VERSION_PREFIX}${claim.slug}`);
  }
  return claim.slug;
}

/**
 * The slug a versioned cache entry records for `cwd`, or undefined when there is
 * no entry, the entry predates the versioned format, its bucket ownership does
 * not match this repository, or its value is unusable (empty, "." or "..").
 * Never spawns git: hot-path readers (the AskUserQuestion preference hook,
 * timeline stop hook, autoplan gate ledger) rely on gstack-slug having written
 * the cache. Scope "repository" skips the project marker's entry.
 */
export function readVersionedSlugCache(stateRoot: string, cwd: string, opts: { scope?: "memory" | "repository"; env?: NodeJS.ProcessEnv } = {}): string | undefined {
  const env = opts.env ?? process.env;
  const marker = opts.scope === "repository" ? "" : projectMarkerRoot(cwd, env);
  const pairs = marker ? [{ v3: markerCacheV3File(stateRoot, marker), v2: markerCacheFile(stateRoot, marker) }] : slugCachePairs(stateRoot, cwd);

  // 1. Prefer v3 cache when present, matching .repo-identity, consistent with v2, and matching checkout config.
  const v3Pair = pairs.find((p) => existsSync(p.v3));
  if (v3Pair) {
    const parsed = parseV3Entry(v3Pair.v3);
    if (parsed) {
      const owner = readRepoIdentity(stateRoot, parsed.slug);
      if (
        owner &&
        owner === parsed.id &&
        v2AgreesWithV3(stateRoot, v3Pair.v2, parsed) &&
        v3ConfigAgreesWithCheckout(parsed, cwd, marker, env)
      ) {
        return parsed.slug;
      }
      return undefined;
    }
  }

  // 2. Backward-compatible v2 read, verified against .repo-identity (if owned) and competing entries.
  const v2Order = marker ? [markerCacheFile(stateRoot, marker)] : slugCacheReadOrder(stateRoot, cwd);
  const file = v2Order.find((f) => existsSync(f));
  if (!file) return undefined;
  let raw: string;
  try {
    raw = readFileSync(file, "utf-8");
  } catch {
    return undefined;
  }
  if (!raw.startsWith(SLUG_CACHE_VERSION_PREFIX)) return undefined;
  const slug = sanitizeSlug(raw.slice(SLUG_CACHE_VERSION_PREFIX.length).trim());
  if (!slug || slug === "." || slug === "..") return undefined;

  const projectRoot = marker || outermostProjectRoot(cwd);
  const { localId, prevDirId, anchorCommon, mainRoot } = localIdentityFor(projectRoot || cwd);
  const fastOrigin = fastOutermostOrigin(cwd, marker, env);
  if (fastOrigin.complex) return undefined;
  const fastCfgFp = fastOrigin.url ? createHash("sha256").update(fastOrigin.url).digest("hex").slice(0, 16) : "none";
  const fastRemoteCand = fastOrigin.url ? remoteSlug(fastOrigin.url) : "";
  const fastRemoteValid = fastRemoteCand !== "" && fastRemoteCand !== "." && fastRemoteCand !== ".." && !fastRemoteCand.includes("/");
  const fastPrimaryId = fastRemoteValid ? remoteIdentity(fastOrigin.url, safeRealpath(fastOrigin.root)) || localId : localId;

  const owner = readRepoIdentity(stateRoot, slug);
  if (owner) {
    return identityMatches(owner, fastPrimaryId, localId, prevDirId) ? slug : undefined;
  }
  const common = anchorCommon || gitCommonDir(cwd);
  const ownV2 = collectOwnV2Keys(cwd, common, projectRoot, mainRoot);
  if (hasCompetingCacheEntry(stateRoot, slug, fastPrimaryId, localId, ownV2, marker, fastCfgFp, false, prevDirId, env)) {
    return undefined;
  }
  const fastCanonRemote = fastRemoteValid ? canonicalRemote(fastOrigin.url).canonical : "";
  const ownRoots = new Set<string>(
    [
      fastOrigin.root ? normalizeIdentityPath(safeRealpath(fastOrigin.root)) : "",
      projectRoot ? normalizeIdentityPath(safeRealpath(projectRoot)) : "",
      mainRoot ? normalizeIdentityPath(mainRoot) : "",
      normalizeIdentityPath(safeRealpath(cwd)),
    ].filter(Boolean),
  );
  if (inspectLegacyCheckpoints(join(stateRoot, "projects", slug), fastCanonRemote, ownRoots).foreign > 0) {
    return undefined;
  }
  return slug;
}

export function slugFromEnvironment(
  gstackHome?: string,
  cwd: string = process.cwd(),
  opts: { scope?: "memory" | "repository"; env?: NodeJS.ProcessEnv } = {},
): string {
  const env = opts.env ?? process.env;
  const home = gstackHome || resolveStateRoot(env);
  const pairs = slugCachePairs(home, cwd);
  const readOrder = slugCacheReadOrder(home, cwd);
  const writeV2Targets = [...new Set([readOrder[0], slugCacheFile(home, cwd)])];
  const writeV3Targets = [...new Set([pairs[0].v3, slugCacheV3File(home, cwd)])];

  // 0. explicit env override — per-invocation escape hatch, never persisted
  //    (caching it would rebind THIS cwd's slug for every later env-less run).
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || "").trim());
  if (envSlug && envSlug !== "." && envSlug !== "..") return envSlug;

  // 0m. project marker (#2649) — its own cache entry; the repo's entry below is never touched.
  const markerRoot = opts.scope === "repository" ? "" : projectMarkerRoot(cwd, env);
  if (markerRoot) {
    const slug = markerSlug(home, cwd, markerRoot, env);
    if (slug) return slug;
  }

  // 1. outermost project root along the cwd ancestor chain (may be "").
  const projectRoot = outermostProjectRoot(cwd);

  // Lazy, memoized remote discovery (mirrors gstack-slug's _resolve_remote):
  // skipped entirely on warm v3 cache hits.
  let remote: { root: string; url: string } | null = null;
  const resolveRemote = () => (remote ??= outermostRemoteRepo(cwd, env));

  const pwdBase = sanitizeSlug(basename(cwd));
  const rootBase = projectRoot ? sanitizeSlug(basename(projectRoot)) : "";
  const isBugShape = (candidate: string): boolean => {
    const oldBugShape = candidate === pwdBase && projectRoot !== "" && projectRoot !== cwd;
    if (oldBugShape) return true;
    if (projectRoot !== "" && candidate === rootBase && existsSync(join(projectRoot, ".git"))) {
      const rootUrl = gitRawOriginUrl(projectRoot, env);
      if (!rootUrl) {
        const r = resolveRemote();
        if (r.url !== "" && r.root !== projectRoot) return true;
      }
    }
    return false;
  };

  // 1a. Warm v3 cache hit: verified against bucket .repo-identity, v2, and current checkout config.
  const v3Hit = pairs.find((p) => existsSync(p.v3));
  const v3Parsed = v3Hit ? parseV3Entry(v3Hit.v3) : undefined;
  if (
    v3Hit &&
    v3Parsed &&
    !isBugShape(v3Parsed.slug) &&
    readRepoIdentity(home, v3Parsed.slug) === v3Parsed.id &&
    v2AgreesWithV3(home, v3Hit.v2, v3Parsed) &&
    v3ConfigAgreesWithCheckout(v3Parsed, cwd, "", env)
  ) {
    const cfgFp = v3Parsed.cfg || effectiveOriginConfigFp(cwd, "", env);
    const v3Body = formatV3Entry(v3Parsed.slug, v3Parsed.id, cfgFp, v3Parsed.legacy, v3Parsed.rem, v3Parsed.prev, v3Parsed.adopt);
    for (const target of writeV3Targets) writeCacheEntry(target, v3Body);
    for (const target of writeV2Targets) {
      let existingV2 = "";
      try { existingV2 = readFileSync(target, "utf-8"); } catch {}
      if (existingV2.startsWith(SLUG_CACHE_VERSION_PREFIX)) {
        const otherSlug = sanitizeSlug(existingV2.slice(SLUG_CACHE_VERSION_PREFIX.length).trim());
        const otherOwner = otherSlug && otherSlug !== v3Parsed.slug ? readRepoIdentity(home, otherSlug) : "";
        if (otherOwner && otherOwner !== v3Parsed.id) continue;
      }
      writeCacheEntry(target, `${SLUG_CACHE_VERSION_PREFIX}${v3Parsed.slug}`);
    }
    return v3Parsed.slug;
  }

  // 1b. Compute current identity first so a replaced checkout at the same path
  //     (whose stale v3 entry recorded a DIFFERENT remote: identity) never inherits
  //     the previous repo's v2 sticky slug.
  const { url: remoteUrl, root: remoteRoot } = resolveRemote();
  const remoteCand = remoteUrl ? remoteSlug(remoteUrl) : "";
  const validRemote = remoteCand !== "" && remoteCand !== "." && remoteCand !== ".." && !remoteCand.includes("/");
  const { localId, prevDirId, anchorCommon, mainRoot } = localIdentityFor(projectRoot || cwd);
  const common = anchorCommon || gitCommonDir(cwd);
  const physRemoteRoot = remoteRoot ? safeRealpath(remoteRoot) : "";
  const primaryId = validRemote ? remoteIdentity(remoteUrl, physRemoteRoot) || localId : localId;
  const canonRemote = validRemote ? canonicalRemote(remoteUrl).canonical : "";
  const cfgFp = effectiveOriginConfigFp(cwd, "", env);
  const v3Replaced = Boolean(
    v3Parsed &&
      (((v3Parsed.id.startsWith("remote:") || v3Parsed.id.startsWith("git:")) && !identityMatches(v3Parsed.id, primaryId, localId, prevDirId)) ||
        (v3Parsed.rem !== "" && canonRemote !== "" && canonRemote !== v3Parsed.rem)),
  );

  // Seed from existing v2/unversioned entry if valid (preserving #2212 stickiness).
  const cacheFile = !v3Replaced ? readOrder.find((f) => existsSync(f)) : undefined;
  let baseSlug = "";
  let seededFromV2 = false;
  if (cacheFile) {
    try {
      const raw = readFileSync(cacheFile, "utf-8");
      const versioned = raw.startsWith(SLUG_CACHE_VERSION_PREFIX);
      const cached = sanitizeSlug((versioned ? raw.slice(SLUG_CACHE_VERSION_PREFIX.length) : raw).trim());
      if (cached && cached !== "." && cached !== ".." && !isBugShape(cached)) {
        const seedOwner = readRepoIdentity(home, cached);
        if (!seedOwner || identityMatches(seedOwner, primaryId, localId, prevDirId)) {
          baseSlug = cached;
          seededFromV2 = true;
        }
      }
      if (baseSlug) {
        if (!versioned && remoteUrl) {
          const upgraded = remoteSlug(remoteUrl);
          const legacy = legacyRemoteSlug(remoteUrl);
          if (upgraded && upgraded !== legacy && cached === legacy) {
            baseSlug = upgraded;
            seededFromV2 = false;
          }
        }
      }
    } catch {
      baseSlug = "";
    }
  }

  // 2. Fallback candidate slug from canonical remote, project root, or cwd basename.
  if (!baseSlug && validRemote) baseSlug = remoteCand;
  if (!baseSlug && projectRoot) baseSlug = sanitizeSlug(basename(projectRoot));
  if (!baseSlug) baseSlug = sanitizeSlug(basename(cwd));
  baseSlug = sanitizeSlug(baseSlug);
  // A folder whose name leaves no usable letter or digit (a non-ASCII name with
  // no remote) gets a deterministic local-<8hex> name from its own identity,
  // claimed below like any other slug. Twin of gstack-slug step 3c.
  if (!baseSlug || baseSlug === "." || baseSlug === "..") {
    baseSlug = `local-${createHash("sha256").update(prevDirId || primaryId).digest("hex").slice(0, 8)}`;
  }

  // 3. Claim or disambiguate bucket BEFORE cache publication.
  const ownRoots = new Set<string>(
    [
      physRemoteRoot ? normalizeIdentityPath(physRemoteRoot) : "",
      projectRoot ? normalizeIdentityPath(safeRealpath(projectRoot)) : "",
      mainRoot ? normalizeIdentityPath(mainRoot) : "",
      normalizeIdentityPath(safeRealpath(cwd)),
    ].filter(Boolean),
  );
  const ownV2 = collectOwnV2Keys(cwd, common, projectRoot, mainRoot);
  const isHashedRemote = validRemote && baseSlug === remoteCand && remoteCand !== legacyRemoteSlug(remoteUrl);
  const claim = claimOrDisambiguateBucket(
    home,
    baseSlug,
    primaryId,
    localId,
    canonRemote,
    ownRoots,
    ownV2,
    "",
    seededFromV2,
    isHashedRemote,
    cfgFp,
    !v3Replaced,
    prevDirId,
    env,
  );

  // A checkout whose remote changed files under a new bucket (it may be another
  // repository cloned at the same path, so nothing is merged). The bucket its
  // previous remote owned is remembered so `gstack-slug --adopt-legacy --from`
  // can copy its files over. Twin of gstack-slug.
  const prevOwner = v3Parsed ? (v3Replaced ? v3Parsed.id : v3Parsed.prev) : "";
  const adoptLegacy = claim.seededAdoptLegacy || (v3Parsed && !v3Replaced ? v3Parsed.adopt : "");
  if (
    v3Replaced &&
    v3Parsed &&
    !claim.readonly &&
    v3Parsed.slug !== claim.slug &&
    readRepoIdentity(home, v3Parsed.slug) === v3Parsed.id &&
    bucketHasUserFiles(join(home, "projects", v3Parsed.slug))
  ) {
    noteFormerBucket(home, claim.slug, v3Parsed.slug);
  }
  if (!claim.readonly && claim.adoptableLegacy && claim.adoptableLegacy !== claim.slug) {
    noteFormerBucket(home, claim.slug, claim.adoptableLegacy);
  }

  // 4. Publish v3 cache and v2-compatible cache ONLY after ownership is durably recorded.
  if (!claim.readonly && claim.claimedId) {
    const v3Body = formatV3Entry(claim.slug, claim.claimedId, cfgFp, claim.contestedLegacy, canonRemote, prevOwner, adoptLegacy);
    for (const target of writeV3Targets) writeCacheEntry(target, v3Body);
    for (const target of writeV2Targets) {
      if (!v3Replaced) {
        let existingV2 = "";
        try { existingV2 = readFileSync(target, "utf-8"); } catch {}
        if (existingV2.startsWith(SLUG_CACHE_VERSION_PREFIX)) {
          const otherSlug = sanitizeSlug(existingV2.slice(SLUG_CACHE_VERSION_PREFIX.length).trim());
          const otherOwner = otherSlug && otherSlug !== claim.slug ? readRepoIdentity(home, otherSlug) : "";
          if (otherOwner && otherOwner !== claim.claimedId) continue;
        }
      }
      writeCacheEntry(target, `${SLUG_CACHE_VERSION_PREFIX}${claim.slug}`);
    }
  }
  return claim.slug;
}

/** Windows cannot exec an extensionless `#!/usr/bin/env bash` script (no shebang, no
 *  PATHEXT match for an explicit path), so gstack-slug spawns ENOENT there. */
export const NEEDS_NATIVE_SLUG_ON_WINDOWS = process.platform === "win32";

/**
 * Resolve the project slug via the `gstack-slug` helper (parses `SLUG=...`).
 *
 * On Windows that spawn fails ENOENT (see NEEDS_NATIVE_SLUG_ON_WINDOWS) and `r.stdout`
 * is undefined — the same class of hazard as the gbrain shim spawns in lib/gbrain-exec.ts
 * (#1731). Returning the literal "unknown" filed every decision under
 * ~/.gstack/projects/unknown/ — one bucket shared by every project on the machine —
 * while the bash-side Context Recovery preamble resolved the real slug, found no
 * decisions.active.json there, and skipped through a bare `if [ -f … ]` with no else.
 *
 * Nothing failed, for ten days: BOTH decision bins (log and search) missed identically,
 * so writes and searches stayed consistent with each other, and the only component that
 * resolved correctly was silent by design.
 *
 * `shell: true` is NOT the fix here, unlike #1731: cmd.exe cannot run a bash script
 * either. Nor is re-spawning through `bash` — on Windows that frequently resolves to
 * WSL, whose $HOME and /mnt/c paths yield a different slug AND a different cache
 * directory, trading one split store for another.
 *
 * POSIX behaviour is unchanged: the fallback is win32-only, where the previous result
 * was unconditionally wrong and so has nothing to regress.
 */
export function resolveSlug(slugBinPath: string): string {
  const r = spawnSync(slugBinPath, { encoding: "utf-8", timeout: 10_000 });
  const m = (r.stdout || "").match(/^SLUG=(.+)$/m);
  if (m) return m[1].trim();
  if (NEEDS_NATIVE_SLUG_ON_WINDOWS) return slugFromEnvironment();
  return "unknown";
}

/**
 * Sanitized git branch matching bin/gstack-slug --get BRANCH: reads .git/HEAD
 * directly on unambiguous local branches and detached SHAs (zero git spawns),
 * falling back to `git rev-parse --abbrev-ref HEAD`, then `/` -> `-` and
 * sanitizeSlug (or "unknown").
 */
export function repoBranch(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  let raw = "";
  let resolved = false;
  if (!env.GIT_DIR && !env.GIT_WORK_TREE) {
    const { localDir, commonDir } = gitDirs(cwd);
    if (localDir) {
      let headLine = "";
      try {
        headLine = readFileSync(join(localDir, "HEAD"), "utf-8").split(/\r?\n/, 1)[0] ?? "";
      } catch {
        headLine = "";
      }
      if (headLine && headLine !== "ref: refs/heads/.invalid") {
        if (headLine.startsWith("ref: refs/heads/")) {
          const bname = headLine.slice("ref: refs/heads/".length);
          if (
            commonDir &&
            isFile(join(commonDir, "refs", "heads", bname)) &&
            !existsSync(join(commonDir, "refs", "tags", bname)) &&
            !existsSync(join(commonDir, "refs", "remotes", bname)) &&
            !existsSync(join(commonDir, "refs", bname))
          ) {
            let packedAmbiguous = false;
            const packedPath = join(commonDir, "packed-refs");
            if (isFile(packedPath)) {
              try {
                const packed = readFileSync(packedPath, "utf-8");
                packedAmbiguous =
                  packed.includes(` refs/tags/${bname}`) ||
                  packed.includes(` refs/remotes/${bname}`) ||
                  packed.includes(` refs/${bname}`);
              } catch {
                packedAmbiguous = true;
              }
            }
            if (!packedAmbiguous) {
              raw = bname;
              resolved = true;
            }
          }
        } else if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(headLine)) {
          raw = "HEAD";
          resolved = true;
        }
      }
    }
  }
  if (!resolved) {
    const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      env,
      encoding: "utf-8",
      timeout: 10_000,
    });
    raw = r.status === 0 ? (r.stdout || "").trim() : "";
  }
  return sanitizeSlug(raw.replace(/\//g, "-")) || "unknown";
}

/** Current git branch, or undefined on detached HEAD / outside a repo. */
export function gitBranch(): string | undefined {
  const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf-8", timeout: 10_000 });
  const b = (r.stdout || "").trim();
  return b && b !== "HEAD" ? b : undefined;
}

/** The value following `--flag` in argv, or undefined if absent. */
export function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
