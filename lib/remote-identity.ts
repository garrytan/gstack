/**
 * remote-identity — the one TypeScript owner of git-remote project identity
 * (twin of bin/gstack-remote-identity.sh; test/remote-identity-vectors.test.ts
 * runs both against test/fixtures/remote-identity-vectors.json).
 *
 * canonicalRemote: one spelling per repository whichever way it was cloned
 * (#3003). Hosted remotes become "<host>/<seg>/…" with the host lowercased
 * (ASCII only, locale-independent), userinfo, credentials and port dropped,
 * one trailing ".git" and stray slashes removed, and host-specific
 * normalization applied before segments are counted (Azure DevOps "v3/" and
 * "_git", *.visualstudio.com → dev.azure.com/<org>/…, Bitbucket Server "scm/").
 * Local remotes keep their path as identity.
 *
 * remoteSlug: hosted remotes with 3+ segments file under
 * "<last-two>-<16 hex of sha256(canonical)>"; everything else keeps the legacy
 * last-two parse byte-for-byte, so no 2-segment (GitHub) bucket moves.
 */
import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { join, resolve } from "path";

export interface CanonicalRemote {
  canonical: string;
  hosted: boolean;
  segments: string[];
}

const SLUG_ALPHABET = /[^a-zA-Z0-9._-]/g;

function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function stripTrailingSlashes(s: string, keepRoot: boolean): string {
  let out = s;
  while ((keepRoot ? out.length > 1 : out.length > 0) && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

export function canonicalRemote(rawUrl: string): CanonicalRemote {
  const url = rawUrl.replace(/[\r\n]/g, "");
  if (!url) return { canonical: "", hosted: false, segments: [] };
  let host = "";
  let path = "";
  let hosted = false;
  const schemeMatch = url.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/);
  const scpMatch = url.match(/^([^/:]+):(.*)$/);
  if (schemeMatch) {
    const rest = schemeMatch[2];
    if (asciiLower(schemeMatch[1]) !== "file") {
      const slash = rest.indexOf("/");
      let auth = slash === -1 ? rest : rest.slice(0, slash);
      path = slash === -1 ? "" : rest.slice(slash + 1);
      auth = auth.slice(auth.lastIndexOf("@") + 1);
      const v6 = auth.match(/^(\[[^\]]*\])/);
      host = v6 ? v6[1] : auth.split(":")[0];
      hosted = true;
    } else {
      path = rest;
    }
  } else if (scpMatch && !/^[A-Za-z]:([/\\]|$)/.test(url)) {
    host = scpMatch[1].slice(scpMatch[1].lastIndexOf("@") + 1);
    path = scpMatch[2];
    hosted = true;
  } else {
    path = url;
  }

  if (!hosted) {
    let p = stripTrailingSlashes(path, true);
    if (p.endsWith(".git")) p = p.slice(0, -4);
    p = stripTrailingSlashes(p, true);
    return { canonical: p, hosted: false, segments: [] };
  }

  host = asciiLower(host);
  path = stripTrailingSlashes(path, false);
  if (path.endsWith(".git")) path = path.slice(0, -4);
  let segments = path.split("/").filter((s) => s !== "");

  if (host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com") {
    if (segments[0] === "v3") segments = segments.slice(1);
    host = "dev.azure.com";
  } else if (host !== "dev.azure.com" && host.endsWith(".visualstudio.com")) {
    if (segments[0] === "DefaultCollection") segments = segments.slice(1);
    segments = [host.split(".")[0], ...segments];
    host = "dev.azure.com";
  } else if (host !== "dev.azure.com" && segments.length >= 3 && segments[0] === "scm") {
    segments = segments.slice(1);
  }
  if (host === "dev.azure.com") segments = segments.filter((s) => s !== "_git");

  return { canonical: [host, ...segments].join("/"), hosted: true, segments };
}

/** The pre-#3003 parse, byte-identical to bin/gstack-remote-identity.sh's gstack_legacy_remote_slug. */
export function legacyRemoteSlug(url: string): string {
  const stripped = url.endsWith(".git") ? url.slice(0, -4) : url;
  const m = stripped.match(/[:/]([^/]+)\/([^/]+)$/);
  const slug = (m ? `${m[1]}-${m[2]}` : stripped).replace(SLUG_ALPHABET, "");
  return slug === "." || slug === ".." ? "" : slug;
}

/** Project slug for a remote URL ("" when degenerate). */
export function remoteSlug(url: string): string {
  const id = canonicalRemote(url);
  const n = id.segments.length;
  if (!id.hosted || n < 3) return legacyRemoteSlug(url);
  const digest = createHash("sha256").update(id.canonical).digest("hex").slice(0, 16);
  return `${id.segments[n - 2]}-${id.segments[n - 1]}-${digest}`.replace(SLUG_ALPHABET, "");
}

/** Normalize a filesystem path to POSIX/MSYS form so Bash and TS produce byte-identical identities. */
export function normalizeIdentityPath(p: string): string {
  if (!p) return "";
  const isWin = process.platform === "win32" || /^[A-Za-z]:\\/.test(p);
  const slashified = isWin ? p.replace(/\\/g, "/") : p;
  const drive = slashified.match(/^([A-Za-z]):(\/.*)$/);
  const body = drive ? `/${asciiLower(drive[1])}${drive[2]}` : slashified;
  return stripTrailingSlashes(body, true);
}

/**
 * Canonical bucket-ownership identity string for a git remote URL:
 * "remote:<canonical>" for hosted remotes (credential- and port-free) or
 * normalized local-path remotes. Twin of bin/gstack-remote-identity.sh's
 * gstack_remote_identity.
 */
export function remoteIdentity(url: string, remoteRoot?: string): string {
  const id = canonicalRemote(url);
  if (!id.canonical) return "";
  if (id.hosted) return `remote:${id.canonical}`;
  let p = id.canonical.replace(/\\/g, "/");
  if (remoteRoot && !p.startsWith("/") && !/^[A-Za-z]:\//.test(p)) {
    p = resolve(remoteRoot, p);
  }
  p = normalizeIdentityPath(p);
  p = stripTrailingSlashes(p, true);
  return p ? `remote:${p}` : "";
}

/**
 * Deterministic disambiguated slug on bucket collision: "<base>-<8hex>" on the
 * first collision, widening to 16 hex (and an attempt suffix) only if an earlier
 * candidate is also owned by another repository. Twin of gstack_collision_slug.
 */
export function collisionSlug(baseSlug: string, identity: string, attempt = 0): string {
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 16);
  const suffix = attempt <= 0 ? digest.slice(0, 8) : attempt === 1 ? digest : `${digest}-${attempt}`;
  return `${baseSlug}-${suffix}`.replace(SLUG_ALPHABET, "");
}

export interface GitConfigOrigin {
  status: "ok" | "none" | "complex";
  url: string;
  fp: string;
}

function resolveIncludeTarget(commonDir: string, rawPath: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!rawPath) return "";
  if (rawPath.startsWith("~/")) {
    const home = env.HOME || env.USERPROFILE || "";
    return home ? join(home, rawPath.slice(2)) : "";
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath)) return rawPath;
  return join(commonDir, rawPath);
}

const INCLUDE_HEADER_RE = /^\[\s*include(?:if)?(?:\s|\]|")/i;
const STATIC_INCLUDE_IF_RE = /^\[\s*includeif\s+"gitdir(?:\/i)?:/i;

function isDynamicIncludeHeader(trimmed: string): boolean {
  return /^\[\s*includeif(?:\s|\]|")/i.test(trimmed) && !STATIC_INCLUDE_IF_RE.test(trimmed);
}

function hasNestedIncludeDirective(buf: Buffer): boolean {
  for (const rawLine of buf.toString("utf8").split(/\r?\n/)) {
    const t = rawLine.trim();
    if (!t || t.startsWith("#") || t.startsWith(";")) continue;
    if (INCLUDE_HEADER_RE.test(t)) return true;
  }
  return false;
}

function hashComplexGitConfig(commonDir: string, cfgBytes: Buffer, includePaths: string[], env: NodeJS.ProcessEnv = process.env): string {
  const h = createHash("sha256");
  h.update(cfgBytes);
  h.update("\n---worktree---\n");
  try {
    const wtPath = join(commonDir, "config.worktree");
    if (existsSync(wtPath)) {
      const wtBytes = readFileSync(wtPath);
      if (hasNestedIncludeDirective(wtBytes)) return "";
      h.update(wtBytes);
    }
  } catch {
    // unreadable worktree config still leaves marker in digest
  }
  for (const rawInc of includePaths.slice(0, 4)) {
    h.update(`\n---inc:${rawInc}---\n`);
    const target = resolveIncludeTarget(commonDir, rawInc, env);
    if (!target) continue;
    try {
      if (existsSync(target)) {
        const incBytes = readFileSync(target);
        if (hasNestedIncludeDirective(incBytes)) return "";
        h.update(incBytes);
      }
    } catch {
      // missing or unreadable include still records its raw path
    }
  }
  return `c${h.digest("hex").slice(0, 15)}`;
}

/**
 * Pure-file reader for [remote "origin"] url in <commonDir>/config (zero git
 * spawns). Uses Git's first-URL semantics when multiple url entries exist.
 * When config.worktree or [include]/[includeIf] is present, returns status="complex"
 * with a deterministic `c<15hex>` digest over config, config.worktree, and up to 4
 * referenced include files so warm hits stay zero-git-spawn and invalidate on edit.
 * Twin of bin/gstack-remote-identity.sh's gstack_git_config_origin.
 */
export function readGitConfigOrigin(commonDir: string, env: NodeJS.ProcessEnv = process.env): GitConfigOrigin {
  if (!commonDir) return { status: "none", url: "", fp: "none" };
  try {
    const hasWorktree = existsSync(join(commonDir, "config.worktree"));
    const cfgPath = join(commonDir, "config");
    const cfgBytes = existsSync(cfgPath) ? readFileSync(cfgPath) : Buffer.alloc(0);
    if (!hasWorktree && cfgBytes.length === 0) return { status: "none", url: "", fp: "none" };
    const text = cfgBytes.toString("utf8");
    let inOrigin = false;
    let inInclude = false;
    let sawComplex = hasWorktree;
    let sawDynamic = false;
    let firstUrl = "";
    const includePaths: string[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
      if (trimmed.startsWith("[")) {
        if (INCLUDE_HEADER_RE.test(trimmed)) {
          sawComplex = true;
          if (isDynamicIncludeHeader(trimmed)) sawDynamic = true;
          inInclude = true;
          inOrigin = false;
          continue;
        }
        inInclude = false;
        inOrigin = /^\[\s*remote\s+"origin"\s*\]/i.test(trimmed);
        continue;
      }
      if (inInclude) {
        const pm = trimmed.match(/^path\s*=\s*(.*)$/i);
        if (pm) {
          let pv = pm[1].trim();
          if (!pv.startsWith('"')) pv = pv.replace(/\s+[#;].*$/, "").trim();
          else if (pv.length >= 2 && pv.endsWith('"')) pv = pv.slice(1, -1);
          if (pv) {
            if (includePaths.length < 4) includePaths.push(pv);
            else sawDynamic = true;
          }
        }
        continue;
      }
      if (!inOrigin || firstUrl) continue;
      const m = trimmed.match(/^url\s*=\s*(.*)$/i);
      if (m) {
        let val = m[1].trim();
        if (!val.startsWith('"')) {
          val = val.replace(/\s+[#;].*$/, "").trim();
        } else if (val.length >= 2 && val.endsWith('"')) {
          val = val.slice(1, -1);
        }
        if (val) firstUrl = val;
      }
    }
    if (sawComplex) {
      return { status: "complex", url: "", fp: sawDynamic ? "" : hashComplexGitConfig(commonDir, cfgBytes, includePaths, env) };
    }
    if (firstUrl) {
      return { status: "ok", url: firstUrl, fp: createHash("sha256").update(firstUrl).digest("hex").slice(0, 16) };
    }
    return { status: "none", url: "", fp: "none" };
  } catch {
    return { status: "complex", url: "", fp: "" };
  }
}

/** Credential-free 16-char fingerprint of a checkout's origin config, `c<15hex>` for complex config, "none", or "". */
export function originConfigFingerprint(commonDir: string): string {
  return readGitConfigOrigin(commonDir).fp;
}
