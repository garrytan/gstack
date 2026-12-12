/**
 * git-host — detect whether a repository's origin remote is GitHub or GitLab.
 *
 * Reads the configured remote.origin.url (before any url.<base>.insteadOf rewrite)
 * through canonicalRemote so userless SCP remotes (gitlab.com:group/app.git) count
 * as hosted, hostname matching never false-positives on repo path segments
 * (github.com/org/gitlab-tools stays github, gitlab.com/org/github-mirror stays
 * gitlab), ambiguous hostnames containing both fall through to verified probes,
 * and fallback CLI probes are accepted only when the returned project matches
 * origin's canonical hostname and path.
 */
import { canonicalRemote } from './remote-identity';
import { spawnSync } from './spawn-sync';

export type GitHost = 'github' | 'gitlab';

export interface DetectedGitHost {
  host: GitHost | null;
  hosted: boolean;
  hostname?: string;
  repoPath?: string;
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

/** Exact CLI `--repo` target bound to origin's hostname and path, preventing upstream/GH_REPO hijacking. */
export function originRepoArg(detected: DetectedGitHost, host: GitHost): string | undefined {
  if (!detected.hosted || !detected.hostname || !detected.repoPath) return undefined;
  if (host === 'gitlab') return `https://${detected.hostname}/${detected.repoPath}`;
  return detected.hostname === 'github.com' ? detected.repoPath : `${detected.hostname}/${detected.repoPath}`;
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

function matchesOrigin(probedHost: string | undefined, probedPath: string | undefined, hostname: string, repoPath: string | undefined): boolean {
  if (!probedHost || probedHost.toLowerCase() !== hostname.toLowerCase()) return false;
  if (repoPath && probedPath && probedPath.toLowerCase() !== repoPath.toLowerCase()) return false;
  return Boolean(probedPath);
}

export function detectGitHost(cwd: string, explicitHost?: string): DetectedGitHost {
  const urlRes = runQuiet('git', ['config', '--get', 'remote.origin.url'], cwd);
  const url = urlRes.ok ? urlRes.out : '';
  const remote = url ? canonicalRemote(url) : { canonical: '', hosted: false, segments: [] };
  const hosted = remote.hosted && remote.segments.length >= 2;
  const hostname = hosted ? remote.canonical.split('/')[0] : undefined;
  const repoPath = hosted ? remote.segments.join('/') : undefined;

  const forced = parseGitHost(explicitHost);
  if (forced) return { host: forced, hosted, hostname, repoPath };

  if (hostname) {
    const hasGh = hostname.includes('github');
    const hasGl = hostname.includes('gitlab');
    if (hasGh && !hasGl) return { host: 'github', hosted: true, hostname, repoPath };
    if (hasGl && !hasGh) return { host: 'gitlab', hosted: true, hostname, repoPath };

    const ghEnvHost = normalizeHostEnv(process.env.GH_HOST);
    const glabEnvHost = normalizeHostEnv(process.env.GITLAB_HOST);
    if (glabEnvHost && glabEnvHost === hostname && ghEnvHost !== hostname) {
      return { host: 'gitlab', hosted: true, hostname, repoPath };
    }
    if (ghEnvHost && ghEnvHost === hostname && glabEnvHost !== hostname) {
      return { host: 'github', hosted: true, hostname, repoPath };
    }

    const ghTarget = repoPath ? `${hostname}/${repoPath}` : undefined;
    const ghProbe = runQuiet('gh', ['repo', 'view', ...(ghTarget ? [ghTarget] : []), '--json', 'url', '--jq', '.url'], cwd, true);
    if (ghProbe.ok && ghProbe.out) {
      const probed = canonicalRemote(ghProbe.out);
      const probedHost = probed.hosted && probed.segments.length >= 2 ? probed.canonical.split('/')[0] : undefined;
      const probedPath = probed.hosted && probed.segments.length >= 2 ? probed.segments.join('/') : undefined;
      if (matchesOrigin(probedHost, probedPath, hostname, repoPath)) {
        return { host: 'github', hosted: true, hostname: probedHost, repoPath: probedPath };
      }
    }

    const glabTarget = repoPath ? `https://${hostname}/${repoPath}` : undefined;
    const glabProbe = runQuiet('glab', ['repo', 'view', ...(glabTarget ? [glabTarget] : []), '--output', 'json'], cwd, true);
    if (glabProbe.ok && glabProbe.out) {
      try {
        const parsed = JSON.parse(glabProbe.out) as { web_url?: unknown; path_with_namespace?: unknown };
        const webUrl = typeof parsed.web_url === 'string' ? parsed.web_url : '';
        const probed = webUrl ? canonicalRemote(webUrl) : undefined;
        const probedHost = probed?.hosted && probed.segments.length >= 2 ? probed.canonical.split('/')[0] : undefined;
        const probedPath = probed?.hosted && probed.segments.length >= 2 ? probed.segments.join('/') : undefined;
        const pwn = typeof parsed.path_with_namespace === 'string' && parsed.path_with_namespace ? parsed.path_with_namespace : undefined;
        if (matchesOrigin(probedHost, pwn ?? probedPath, hostname, repoPath)) {
          return { host: 'gitlab', hosted: true, hostname: probedHost, repoPath: pwn ?? probedPath };
        }
      } catch {
        // non-JSON glab output is not a valid GitLab identification
      }
    }

    return { host: null, hosted: true, hostname, repoPath };
  }

  return { host: null, hosted: false };
}
