/**
 * git-host — purely local, zero-network detection of whether a repository's
 * origin remote is GitHub or GitLab.
 *
 * Reads the configured remote.origin.url (before any url.<base>.insteadOf rewrite)
 * through a raw remote parser that preserves HTTP(S) scheme, non-default ports,
 * and exact GitLab namespace segments (such as /scm/ groups) while distinguishing
 * SSH/SCP remotes (including git+ssh://, ssh+git://, userless SCP, and SSH-config
 * aliases) from HTTP(S) endpoints. Detection runs strictly offline in order:
 * explicit --host -> origin hostname (and local ssh -G alias resolution) ->
 * GH_HOST/GITLAB_HOST env vars -> local gh/glab CLI host config files, failing
 * closed (host: null) on unrecognized or ambiguous hosts without ever invoking
 * gh or glab network probes.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
  /** Resolved HostName from local `ssh -G` when an SSH alias differs from the remote hostname. */
  sshHost?: string;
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
  if (/^(?:ssh|git|git\+ssh|ssh\+git):\/\//i.test(trimmed)) {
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
  const scp = trimmed.match(/^(?:([^@/\s]+)@)?([^:/\\\s]+):(.+)$/);
  if (scp) {
    const user = scp[1];
    const host = scp[2]!.toLowerCase();
    const rawPath = scp[3]!;
    if ((!user && host.length < 2) || host.startsWith('-') || rawPath.includes('\\')) return { hosted: false };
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

function runQuiet(cmd: string, args: string[], cwd: string): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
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

const YAML_HOST_KEY = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._:[\]-]+))\s*:\s*(?:\{.*\}\s*)?(?:#.*)?$/;

function readFileSafe(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function parseGhHostsYaml(content: string): Set<string> {
  const hosts = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || line.startsWith('#') || line.startsWith('---') || line.startsWith('...')) continue;
    const m = line.match(YAML_HOST_KEY);
    const raw = m?.[1] ?? m?.[2] ?? m?.[3];
    const normalized = normalizeHostEnv(raw);
    if (normalized) hosts.add(normalized);
  }
  return hosts;
}

function parseGlabConfigYaml(content: string): Set<string> {
  const hosts = new Set<string>();
  let inHosts = false;
  let hostsChildIndent: number | null = null;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      if (/^hosts\s*:\s*(?:#.*)?$/.test(line)) {
        inHosts = true;
        hostsChildIndent = null;
        continue;
      }
      inHosts = false;
      hostsChildIndent = null;
      const topHost = line.match(/^host\s*:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/);
      const raw = topHost?.[1] ?? topHost?.[2] ?? topHost?.[3];
      const normalized = normalizeHostEnv(raw);
      if (normalized) hosts.add(normalized);
      continue;
    }
    if (!inHosts) continue;
    if (hostsChildIndent === null) hostsChildIndent = indent;
    if (indent !== hostsChildIndent) continue;
    const m = trimmed.match(YAML_HOST_KEY);
    const raw = m?.[1] ?? m?.[2] ?? m?.[3];
    const normalized = normalizeHostEnv(raw);
    if (normalized) hosts.add(normalized);
  }
  return hosts;
}

function ghConfigPaths(): string[] {
  const ghDir = process.env.GH_CONFIG_DIR?.trim();
  if (ghDir) return [path.join(ghDir, 'hosts.yml')];
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) return [path.join(xdg, 'gh', 'hosts.yml')];
  const homePath = path.join(os.homedir(), '.config', 'gh', 'hosts.yml');
  if (process.platform === 'win32' && process.env.APPDATA?.trim()) {
    return [path.join(process.env.APPDATA.trim(), 'GitHub CLI', 'hosts.yml'), homePath];
  }
  return [homePath];
}

function glabConfigPaths(): string[] {
  const glabDir = process.env.GLAB_CONFIG_DIR?.trim();
  if (glabDir) return [path.join(glabDir, 'config.yml')];
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) return [path.join(xdg, 'glab-cli', 'config.yml')];
  const homePath = path.join(os.homedir(), '.config', 'glab-cli', 'config.yml');
  if (process.platform === 'win32' && process.env.APPDATA?.trim()) {
    return [path.join(process.env.APPDATA.trim(), 'glab-cli', 'config.yml'), homePath];
  }
  if (process.platform === 'darwin') {
    return [homePath, path.join(os.homedir(), 'Library', 'Application Support', 'glab-cli', 'config.yml')];
  }
  return [homePath];
}

function readLocalHosts(paths: string[], parser: (content: string) => Set<string>): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    const raw = readFileSafe(p);
    if (!raw) continue;
    for (const h of parser(raw)) out.add(h);
  }
  return out;
}

export function detectGitHost(cwd: string, explicitHost?: string): DetectedGitHost {
  const urlRes = runQuiet('git', ['config', '--get', 'remote.origin.url'], cwd);
  const url = urlRes.ok ? urlRes.out : '';
  const parsed = url ? parseRemoteUrl(url) : { hosted: false };
  const sshAliasHost = parsed.hosted && parsed.isSsh && parsed.hostname
    && parsed.hostname !== 'github.com' && parsed.hostname !== 'gitlab.com'
    ? resolveSshAlias(parsed.hostname, cwd)
    : undefined;
  const base: Omit<DetectedGitHost, 'host'> = {
    hosted: parsed.hosted,
    hostname: parsed.hostname,
    ...(sshAliasHost ? { sshHost: sshAliasHost } : {}),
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

    if (sshAliasHost) {
      const aliasGh = sshAliasHost.includes('github');
      const aliasGl = sshAliasHost.includes('gitlab');
      if (aliasGh && !aliasGl) return { host: 'github', ...base, hostname: sshAliasHost };
      if (aliasGl && !aliasGh) return { host: 'gitlab', ...base, hostname: sshAliasHost };
    }

    const candidates = sshAliasHost ? [sshAliasHost, hostname] : [hostname];
    const candidateSet = new Set(candidates);
    const ghEnvHost = normalizeHostEnv(process.env.GH_HOST);
    const glabEnvHost = normalizeHostEnv(process.env.GITLAB_HOST);
    const matchesGlabEnv = Boolean(glabEnvHost && candidateSet.has(glabEnvHost));
    const matchesGhEnv = Boolean(ghEnvHost && candidateSet.has(ghEnvHost));
    if (matchesGlabEnv && matchesGhEnv) return { host: null, ...base };
    if (matchesGlabEnv) return { host: 'gitlab', ...base, hostname: glabEnvHost };
    if (matchesGhEnv) return { host: 'github', ...base, hostname: ghEnvHost };

    const ghConfigHosts = readLocalHosts(ghConfigPaths(), parseGhHostsYaml);
    const glabConfigHosts = readLocalHosts(glabConfigPaths(), parseGlabConfigYaml);
    const ghMatched = candidates.find(h => ghConfigHosts.has(h));
    const glabMatched = candidates.find(h => glabConfigHosts.has(h));
    if (glabMatched && !ghMatched) return { host: 'gitlab', ...base, hostname: glabMatched };
    if (ghMatched && !glabMatched) return { host: 'github', ...base, hostname: ghMatched };

    return { host: null, ...base };
  }

  return { host: null, hosted: false };
}
