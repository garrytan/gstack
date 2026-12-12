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
  if (p.endsWith(".git")) p = p.slice(0, -4);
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
}

/**
 * Pure-file reader for [remote "origin"] url in <commonDir>/config (zero git
 * spawns). Returns status="complex" when config.worktree or [include]/[includeIf]
 * is present so warm cache checks fail closed to full resolution.
 * Twin of bin/gstack-remote-identity.sh's gstack_git_config_origin.
 */
export function readGitConfigOrigin(commonDir: string): GitConfigOrigin {
  if (!commonDir) return { status: "none", url: "" };
  try {
    if (existsSync(join(commonDir, "config.worktree"))) {
      return { status: "complex", url: "" };
    }
    const cfgPath = join(commonDir, "config");
    if (!existsSync(cfgPath)) return { status: "none", url: "" };
    const text = readFileSync(cfgPath, "utf8");
    let inOrigin = false;
    let url = "";
    let found = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
      if (trimmed.startsWith("[")) {
        if (/^\[\s*include(?:if)?\b/i.test(trimmed)) {
          return { status: "complex", url: "" };
        }
        inOrigin = /^\[\s*remote\s+"origin"\s*\]/i.test(trimmed);
        continue;
      }
      if (!inOrigin) continue;
      const m = trimmed.match(/^url\s*=\s*(.*)$/i);
      if (m) {
        let val = m[1].trim();
        // Strip unquoted trailing inline comment (# or ;)
        if (!val.startsWith('"')) {
          val = val.replace(/\s+[#;].*$/, "").trim();
        } else if (val.length >= 2 && val.endsWith('"')) {
          val = val.slice(1, -1);
        }
        url = val;
        found = val.length > 0;
      }
    }
    return found ? { status: "ok", url } : { status: "none", url: "" };
  } catch {
    return { status: "complex", url: "" };
  }
}

/** Credential-free 16-hex fingerprint of a checkout's raw origin config URL, or "none" / "". */
export function originConfigFingerprint(commonDir: string): string {
  const res = readGitConfigOrigin(commonDir);
  if (res.status === "complex") return "";
  if (res.status === "none") return "none";
  return createHash("sha256").update(res.url).digest("hex").slice(0, 16);
}
