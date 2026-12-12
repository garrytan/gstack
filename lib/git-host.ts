/**
 * git-host — detect whether a repository's origin remote is GitHub or GitLab.
 *
 * Reads the configured remote.origin.url (before any url.<base>.insteadOf rewrite)
 * through a raw remote parser that preserves HTTP(S) scheme, non-default ports,
 * and exact GitLab namespace segments (such as /scm/ groups) while distinguishing
 * SSH/SCP remotes (including userless SCP and SSH-config aliases) from HTTP(S)
 * endpoints. Hostname matching never false-positives on repo path segments
 * (github.com/org/gitlab-tools stays github, gitlab.com/org/github-mirror stays
 * gitlab), ambiguous hostnames containing both fall through to verified probes,
 * and fallback CLI probes are accepted only when the returned project matches
 * origin's hostname, HTTP(S) port, and repository path.
 */
import { spawnSync } from './spawn-sync';

export type GitHost = 'github' | 'gitlab';

export interface ParsedRemote {
  hosted: boolean;
  hostname?: string;
  port?: string;
  repoPath?: string;
  /** Exact scheme://host[:port]/path target for http(s) remotes (credentials stripped). */
  httpTarget?: string;
  isSsh?: boolean;
}

export interface DetectedGitHost {
  host: GitHost | null;
  hosted: boolean;
  hostname?: string;
  port?: string;
  repoPath?: string;
  httpTarget?: string;
  isSsh?: boolean;
}

function cleanRepoPath(rawPath: string): string | undefined {
  const trimmed = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = trimmed.split('/').filter(Boolean);
  return parts.length >= 2 ? parts.join('/') : undefined;
}

/** Parse a Git remote URL without lossy Bitbucket /scm/ normalization or port stripping. */
export function parseRemoteUrl(raw: string): ParsedRemote {
  const trimmed = raw.trim();
  if (!trimmed) return { hosted: false };
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('.') || trimmed.startsWith('~')) {
    return { hosted: false };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const hostname = u.hostname.toLowerCase();
      const repoPath = cleanRepoPath(u.pathname);
      if (!hostname || !repoPath) return { hosted: false };
      const port = u.port || '';
      const hostWithPort = port ? `${hostname}:${port}` : hostname;
      return {
        hosted: true,
        hostname,
        port,
        repoPath,
        httpTarget: `${u.protocol}//${hostWithPort}/${repoPath}`,
        isSsh: false,
      };
    } catch {
      return { hosted: false };
    }
  }
  if (/^(?:ssh|git):\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const hostname = u.hostname.toLowerCase();
      const repoPath = cleanRepoPath(u.pathname);
      if (!hostname || !repoPath) return { hosted: false };
      return { hosted: true, hostname, repoPath, isSsh: true };
    } catch {
      return { hosted: false };
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return { hosted: false };
  const scp = trimmed.match(/^(?:[^@/\s]+@)?([^:/\\\s]+):(.+)$/);
  if (scp) {
    const host = scp[1]!.toLowerCase();
    const rawPath = scp[2]!;
    if (host.length < 2 || host.startsWith('-') || rawPath.includes('\\')) return { hosted: false };
    const repoPath = cleanRepoPath(rawPath);
    if (!repoPath) return { hosted: false };
    return { hosted: true, hostname: host, repoPath, isSsh: true };
  }
  return { hosted: false };
}

export function parseGitHost(raw: string | undefined): GitHost | undefined {
  if (raw === 'github' || raw === 'gitlab') return raw;
  return undefined;
}

/** Read the last `--host <v>` or `--host=<v>` flag from argv. */
export function readHostFlag(argv: readonly string[]): { present: boolean; value: string | undefined } {
  let present = false;
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--host') {
      present = true;
      value = argv[++i];
    } else if (a.startsWith('--host=')) {
      present = true;
      value = a.slice('--host='.length);
    }
  }
  return { present, value };
}

function normalizeHostEnv(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const noScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const authority = noScheme.split('/')[0] ?? '';
  const withoutUser = authority.slice(authority.lastIndexOf('@') + 1);
  const v6 = withoutUser.match(/^(\[[^\]]*\])/);
  const host = (v6 ? v6[1]! : withoutUser.split(':')[0] ?? '').toLowerCase();
  return host || undefined;
}

function runQuiet(cmd: string, args: string[], cwd: string, stripRepoEnv = false): { ok: boolean; out: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (stripRepoEnv) {
    delete env.GH_REPO;
    delete env.GITLAB_REPO;
  }
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env,
  });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

function resolveSshAlias(hostname: string, cwd: string): string | undefined {
  if (!hostname || hostname.startsWith('-')) return undefined;
  const r = runQuiet('ssh', ['-G', '--', hostname], cwd);
  if (!r.ok || !r.out) return undefined;
  const m = r.out.match(/^hostname\s+(\S+)/im);
  const resolved = m?.[1]?.trim().toLowerCase();
  return resolved && resolved !== hostname.toLowerCase() ? resolved : undefined;
}

function matchesOrigin(
  probed: ParsedRemote | undefined,
  probedPath: string | undefined,
  origin: ParsedRemote,
  sshAliasHost?: string,
): boolean {
  if (!probed?.hosted || !probed.hostname || !origin.hostname) return false;
  if (!probedPath) return false;
  if (origin.repoPath && probedPath.toLowerCase() !== origin.repoPath.toLowerCase()) return false;
  const probedHost = probed.hostname.toLowerCase();
  const originHost = origin.hostname.toLowerCase();
  const hostMatches = probedHost === originHost
    || (Boolean(origin.isSsh) && Boolean(sshAliasHost) && probedHost === sshAliasHost!.toLowerCase())
    || (Boolean(origin.isSsh) && !originHost.includes('.'));
  if (!hostMatches) return false;
  if (origin.httpTarget && probed.httpTarget && (probed.port ?? '') !== (origin.port ?? '')) return false;
  return true;
}

export function detectGitHost(cwd: string, explicitHost?: string): DetectedGitHost {
  const urlRes = runQuiet('git', ['config', '--get', 'remote.origin.url'], cwd);
  const url = urlRes.ok ? urlRes.out : '';
  const parsed = url ? parseRemoteUrl(url) : { hosted: false };
  const base: Omit<DetectedGitHost, 'host'> = {
    hosted: parsed.hosted,
    hostname: parsed.hostname,
    port: parsed.port,
    repoPath: parsed.repoPath,
    httpTarget: parsed.httpTarget,
    isSsh: parsed.isSsh,
  };

  const forced = parseGitHost(explicitHost);
  if (forced) return { host: forced, ...base };

  if (parsed.hosted && parsed.hostname) {
    const hostname = parsed.hostname;
    const hasGh = hostname.includes('github');
    const hasGl = hostname.includes('gitlab');
    if (hasGh && !hasGl) return { host: 'github', ...base };
    if (hasGl && !hasGh) return { host: 'gitlab', ...base };

    const sshAliasHost = parsed.isSsh ? resolveSshAlias(hostname, cwd) : undefined;
    if (sshAliasHost) {
      const aliasGh = sshAliasHost.includes('github');
      const aliasGl = sshAliasHost.includes('gitlab');
      if (aliasGh && !aliasGl) return { host: 'github', ...base, hostname: sshAliasHost };
      if (aliasGl && !aliasGh) return { host: 'gitlab', ...base, hostname: sshAliasHost };
    }

    const candidateHosts = new Set([hostname, ...(sshAliasHost ? [sshAliasHost] : [])]);
    const ghEnvHost = normalizeHostEnv(process.env.GH_HOST);
    const glabEnvHost = normalizeHostEnv(process.env.GITLAB_HOST);
    const matchesGlabEnv = Boolean(glabEnvHost && candidateHosts.has(glabEnvHost));
    const matchesGhEnv = Boolean(ghEnvHost && candidateHosts.has(ghEnvHost));
    if (matchesGlabEnv && !matchesGhEnv) {
      return { host: 'gitlab', ...base, hostname: glabEnvHost };
    }
    if (matchesGhEnv && !matchesGlabEnv) {
      return { host: 'github', ...base, hostname: ghEnvHost };
    }

    const ghTarget = parsed.httpTarget && !parsed.port && parsed.repoPath ? `${hostname}/${parsed.repoPath}` : undefined;
    const ghProbe = runQuiet('gh', ['repo', 'view', ...(ghTarget ? [ghTarget] : []), '--json', 'url', '--jq', '.url'], cwd, true);
    if (ghProbe.ok && ghProbe.out) {
      const probed = parseRemoteUrl(ghProbe.out);
      if (matchesOrigin(probed, probed.repoPath, parsed, sshAliasHost)) {
        return { host: 'github', ...base, hostname: probed.hostname, repoPath: probed.repoPath };
      }
    }

    const glabProbe = runQuiet('glab', ['repo', 'view', ...(parsed.httpTarget ? [parsed.httpTarget] : []), '--output', 'json'], cwd, true);
    if (glabProbe.ok && glabProbe.out) {
      try {
        const j = JSON.parse(glabProbe.out) as { web_url?: unknown; path_with_namespace?: unknown };
        const webUrl = typeof j.web_url === 'string' ? j.web_url : '';
        const probed = webUrl ? parseRemoteUrl(webUrl) : undefined;
        const pwn = typeof j.path_with_namespace === 'string' && j.path_with_namespace ? j.path_with_namespace : undefined;
        if (matchesOrigin(probed, pwn ?? probed?.repoPath, parsed, sshAliasHost)) {
          return { host: 'gitlab', ...base, hostname: probed?.hostname, repoPath: pwn ?? probed?.repoPath };
        }
      } catch {
        // non-JSON glab output is not a valid GitLab identification
      }
    }

    return { host: null, ...base };
  }

  return { host: null, hosted: false };
}
