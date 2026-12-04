/**
 * Authenticated GitHub probe fallback for `gstack-first-use links` (docs/first-use-check.md).
 *
 * GitHub intentionally returns HTTP 404 (rather than 401 or 403) to unauthenticated GET requests
 * on private repositories and their releases, commits, issues, pull requests, and files. When a
 * play link is explicitly marked `login_gated: true` and an unauthenticated GET gets 404 on an
 * `https://github.com/...` URL, this module verifies the specific target through authenticated
 * `gh api` (with `git ls-remote` fallback for repository roots and `.git` URLs when `gh` is
 * unavailable or unauthenticated). Missing targets, unknown subpaths, spoofed hosts, non-HTTPS
 * URLs, and unauthenticated environments all fail closed with static, non-secret error messages:
 * raw `gh`/`git` stdout and stderr are never copied into receipts or user-visible errors.
 */
import { spawnSync } from './spawn-sync';

export const GITHUB_PROBE_TIMEOUT_MS = 15_000;
const MAX_URL_LENGTH = 2048;
const MAX_PATH_SEGMENTS = 64;
const MAX_REF_SPLITS = 4;

const CONTROL_OR_BACKSLASH = /[\x00-\x1f\x7f\\]/;
const ENCODED_FORBIDDEN = /%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const SHA_RE = /^[0-9a-fA-F]{4,40}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,9}$/;
const GITHUB_AUTHORITY_RE = /^https:\/\/github\.com(?::443)?(\/[^?#]*)?(?:[?#].*)?$/i;

export interface ProbeCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
  signal?: NodeJS.Signals | null;
}

export type ProbeCommandRunner = (cmd: 'gh' | 'git', args: string[], timeoutMs: number) => ProbeCommandResult;

export type GitHubProbeResult =
  | { live: true; status: 200; via: 'gh-api' | 'git-ls-remote' }
  | { live: false; status: 404; error: string };

export type GitHubLinkProbe = (url: string) => Promise<GitHubProbeResult> | GitHubProbeResult;

export type ParsedGitHubTarget =
  | { kind: 'repo'; owner: string; repo: string }
  | { kind: 'releases'; owner: string; repo: string }
  | { kind: 'release-latest'; owner: string; repo: string }
  | { kind: 'release-tag'; owner: string; repo: string; tagSegments: string[] }
  | { kind: 'release-download'; owner: string; repo: string; tagSegments: string[]; asset: string }
  | { kind: 'release-latest-download'; owner: string; repo: string; asset: string }
  | { kind: 'commit'; owner: string; repo: string; sha: string }
  | { kind: 'issue'; owner: string; repo: string; number: string }
  | { kind: 'pull'; owner: string; repo: string; number: string }
  | { kind: 'blob'; owner: string; repo: string; rest: string[] }
  | { kind: 'tree'; owner: string; repo: string; rest: string[] };

export type ParseGitHubResult =
  | { ok: true; target: ParsedGitHubTarget }
  | { ok: false; kind: 'not-github' | 'invalid' | 'unsupported'; error: string };

export const defaultProbeCommandRunner: ProbeCommandRunner = (cmd, args, timeoutMs) => {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GH_PROMPT_DISABLED: '1',
      GCM_INTERACTIVE: 'never',
      NO_COLOR: '1',
    },
  });
  const errorCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    status: r.status,
    stdout: typeof r.stdout === 'string' ? r.stdout : '',
    stderr: typeof r.stderr === 'string' ? r.stderr : '',
    ...(errorCode ? { errorCode } : {}),
    ...(r.signal ? { signal: r.signal } : {}),
  };
};

/** True only for clean `https://github.com/...` URLs (no custom port, no embedded credentials, no control chars). */
export function isGitHubHttpsUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > MAX_URL_LENGTH || rawUrl !== rawUrl.trim() || CONTROL_OR_BACKSLASH.test(rawUrl)) return false;
  let u: URL;
  try { u = new URL(rawUrl); } catch { return false; }
  return u.protocol === 'https:' && u.hostname === 'github.com' && u.port === '' && u.username === '' && u.password === '';
}

/** Parses and validates a supported `https://github.com/...` URL, failing closed on traversal, control chars, and unknown subpaths. */
export function parseGitHubUrl(rawUrl: string): ParseGitHubResult {
  if (!isGitHubHttpsUrl(rawUrl)) return { ok: false, kind: 'not-github', error: 'not an https://github.com URL' };
  const rawMatch = GITHUB_AUTHORITY_RE.exec(rawUrl);
  if (!rawMatch) return { ok: false, kind: 'invalid', error: 'invalid GitHub URL' };
  const rawPath = rawMatch[1] ?? '';
  if (!rawPath || rawPath === '/') return { ok: false, kind: 'unsupported', error: 'unsupported GitHub URL path for authenticated probe' };
  if (ENCODED_FORBIDDEN.test(rawPath)) return { ok: false, kind: 'invalid', error: 'invalid GitHub URL path segment' };

  const hadTrailingSlash = rawPath.endsWith('/');
  const trimmedPath = hadTrailingSlash ? rawPath.slice(0, -1) : rawPath;
  const rawSegs = trimmedPath.slice(1).split('/');
  if (rawSegs.length > MAX_PATH_SEGMENTS) return { ok: false, kind: 'invalid', error: 'invalid GitHub URL path segment' };

  const segs: string[] = [];
  for (const rawSeg of rawSegs) {
    if (!rawSeg || rawSeg === '.' || rawSeg === '..') return { ok: false, kind: 'invalid', error: 'invalid GitHub URL path segment' };
    let decoded: string;
    try { decoded = decodeURIComponent(rawSeg); } catch { return { ok: false, kind: 'invalid', error: 'invalid GitHub URL path segment' }; }
    if (!decoded || decoded === '.' || decoded === '..' || CONTROL_OR_BACKSLASH.test(decoded) || decoded.includes('/') || decoded.includes('?') || decoded.includes('#')) {
      return { ok: false, kind: 'invalid', error: 'invalid GitHub URL path segment' };
    }
    segs.push(decoded);
  }

  if (segs.length < 2) return { ok: false, kind: 'unsupported', error: 'unsupported GitHub URL path for authenticated probe' };
  const owner = segs[0]!;
  if (!OWNER_RE.test(owner)) return { ok: false, kind: 'invalid', error: 'invalid GitHub owner segment' };

  if (segs.length === 2) {
    let repo = segs[1]!;
    const hasGitSuffix = repo.endsWith('.git');
    if (hasGitSuffix && hadTrailingSlash) return { ok: false, kind: 'unsupported', error: 'unsupported GitHub URL path for authenticated probe' };
    if (hasGitSuffix) repo = repo.slice(0, -4);
    if (!repo || repo === '.' || repo === '..' || repo.endsWith('.git') || !REPO_RE.test(repo)) return { ok: false, kind: 'invalid', error: 'invalid GitHub repository segment' };
    return { ok: true, target: { kind: 'repo', owner, repo } };
  }

  const repo = segs[1]!;
  if (!REPO_RE.test(repo) || repo === '.' || repo === '..' || repo.endsWith('.git')) {
    return { ok: false, kind: 'invalid', error: 'invalid GitHub repository segment' };
  }

  const section = segs[2]!;
  if (section === 'releases') {
    if (segs.length === 3) return { ok: true, target: { kind: 'releases', owner, repo } };
    if (segs.length === 4 && segs[3] === 'latest') return { ok: true, target: { kind: 'release-latest', owner, repo } };
    if (segs.length === 6 && segs[3] === 'latest' && segs[4] === 'download' && !hadTrailingSlash) {
      return { ok: true, target: { kind: 'release-latest-download', owner, repo, asset: segs[5]! } };
    }
    if (segs.length >= 5 && segs[3] === 'tag') {
      return { ok: true, target: { kind: 'release-tag', owner, repo, tagSegments: segs.slice(4) } };
    }
    if (segs.length >= 6 && segs[3] === 'download' && !hadTrailingSlash) {
      return { ok: true, target: { kind: 'release-download', owner, repo, tagSegments: segs.slice(4, -1), asset: segs[segs.length - 1]! } };
    }
    return { ok: false, kind: 'unsupported', error: 'unsupported GitHub URL path for authenticated probe' };
  }
  if (section === 'commit' && segs.length === 4 && SHA_RE.test(segs[3]!)) {
    return { ok: true, target: { kind: 'commit', owner, repo, sha: segs[3]! } };
  }
  if (section === 'issues' && segs.length === 4 && POSITIVE_INT_RE.test(segs[3]!)) {
    return { ok: true, target: { kind: 'issue', owner, repo, number: segs[3]! } };
  }
  if (section === 'pull' && segs.length === 4 && POSITIVE_INT_RE.test(segs[3]!)) {
    return { ok: true, target: { kind: 'pull', owner, repo, number: segs[3]! } };
  }
  if (section === 'blob' && segs.length >= 5 && !hadTrailingSlash) {
    return { ok: true, target: { kind: 'blob', owner, repo, rest: segs.slice(3) } };
  }
  if (section === 'tree' && segs.length >= 4) {
    return { ok: true, target: { kind: 'tree', owner, repo, rest: segs.slice(3) } };
  }
  return { ok: false, kind: 'unsupported', error: 'unsupported GitHub URL path for authenticated probe' };
}

type GhFailureKind = 'unavailable' | 'unauthenticated' | 'not-found' | 'forbidden' | 'timeout' | 'error';

function classifyGhFailure(r: ProbeCommandResult): { kind: GhFailureKind; error: string } {
  if (r.errorCode === 'ENOENT') return { kind: 'unavailable', error: 'authenticated GitHub probe unavailable (gh not installed)' };
  if (r.errorCode === 'ETIMEDOUT' || r.signal === 'SIGTERM' || r.signal === 'SIGKILL') return { kind: 'timeout', error: 'authenticated GitHub probe timed out' };
  const combined = `${r.stderr}\n${r.stdout}`;
  if (/\bHTTP 401\b|not logged into|gh auth login|To get started with GitHub CLI|set the GH_TOKEN|authentication token not found|Bad credentials|Requires authentication|no oauth token/i.test(combined)) {
    return { kind: 'unauthenticated', error: 'authenticated GitHub probe unavailable (gh not authenticated)' };
  }
  if (/\bHTTP 404\b|\b404 Not Found\b|^gh: Not Found\b|"message"\s*:\s*"Not Found"|No commit found for SHA|\bHTTP 422\b/im.test(combined)) {
    return { kind: 'not-found', error: 'private GitHub target not found' };
  }
  if (/\bHTTP 403\b|\b403 Forbidden\b|Resource not accessible/i.test(combined)) {
    return { kind: 'forbidden', error: 'authenticated GitHub probe forbidden (HTTP 403)' };
  }
  return { kind: 'error', error: 'authenticated GitHub probe failed' };
}

const encodePathSegments = (segments: string[]) => segments.map(encodeURIComponent).join('/');

function matchReleaseAsset(stdout: string, expectedAsset: string): GitHubProbeResult {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout || '[]'); } catch {
    return { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' };
  }
  if (!Array.isArray(parsed)) {
    return { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' };
  }
  const found = parsed.some(item => {
    if (!item || typeof item !== 'object') return false;
    const rec = item as { name?: unknown; url?: unknown };
    if (typeof rec.name === 'string' && rec.name === expectedAsset) return true;
    if (typeof rec.url === 'string') {
      try {
        const last = new URL(rec.url).pathname.split('/').pop();
        if (last && decodeURIComponent(last) === expectedAsset) return true;
      } catch { /* ignore malformed asset url */ }
    }
    return false;
  });
  return found ? { live: true, status: 200, via: 'gh-api' } : { live: false, status: 404, error: 'GitHub release asset not found' };
}

function probeContents(
  target: Extract<ParsedGitHubTarget, { kind: 'blob' | 'tree' }>,
  runner: ProbeCommandRunner,
  timeoutMs: number,
): GitHubProbeResult {
  const maxRefLen = Math.min(target.kind === 'blob' ? target.rest.length - 1 : target.rest.length, MAX_REF_SPLITS);
  for (let refLen = 1; refLen <= maxRefLen; refLen++) {
    const ref = target.rest.slice(0, refLen).join('/');
    const pathSegs = target.rest.slice(refLen);
    const base = `repos/${target.owner}/${target.repo}/contents`;
    const endpoint = pathSegs.length > 0
      ? `${base}/${encodePathSegments(pathSegs)}?ref=${encodeURIComponent(ref)}`
      : `${base}?ref=${encodeURIComponent(ref)}`;
    const r = runner('gh', [
      'api', '--method', 'GET',
      '-H', 'Accept: application/vnd.github.object',
      endpoint,
      '--jq', 'if type == "array" then "dir" else (.type // "") end',
    ], timeoutMs);
    if (r.status === 0) {
      const contentType = r.stdout.trim();
      if (target.kind === 'blob') {
        if (contentType === 'file' || contentType === 'symlink' || contentType === 'submodule') return { live: true, status: 200, via: 'gh-api' };
        if (contentType === 'dir') return { live: false, status: 404, error: 'private GitHub blob path is not a file' };
        return { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' };
      }
      if (contentType === 'dir' || contentType === 'submodule') return { live: true, status: 200, via: 'gh-api' };
      if (contentType === 'file' || contentType === 'symlink') return { live: false, status: 404, error: 'private GitHub tree path is not a directory' };
      return { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' };
    }
    const failure = classifyGhFailure(r);
    if (failure.kind !== 'not-found') return { live: false, status: 404, error: failure.error };
  }
  return { live: false, status: 404, error: 'private GitHub target not found' };
}

function probeGitFallback(owner: string, repo: string, ghKind: 'unavailable' | 'unauthenticated', runner: ProbeCommandRunner, timeoutMs: number): GitHubProbeResult {
  const remoteUrl = `https://github.com/${owner}/${repo}.git`;
  const gr = runner('git', ['ls-remote', '--', remoteUrl, 'HEAD'], timeoutMs);
  if (gr.status === 0) return { live: true, status: 200, via: 'git-ls-remote' };
  if (gr.errorCode === 'ETIMEDOUT' || gr.signal === 'SIGTERM' || gr.signal === 'SIGKILL') {
    return { live: false, status: 404, error: 'authenticated GitHub probe timed out' };
  }
  return {
    live: false,
    status: 404,
    error: ghKind === 'unavailable'
      ? 'authenticated GitHub probe unavailable (gh not installed; git ls-remote failed)'
      : 'authenticated GitHub probe unavailable (gh not authenticated; git ls-remote failed)',
  };
}

/** Verifies a private `https://github.com/...` target using authenticated `gh api` (with `git ls-remote` fallback for repo URLs). */
export function probePrivateGitHubLink(
  url: string,
  runner: ProbeCommandRunner = defaultProbeCommandRunner,
  timeoutMs = GITHUB_PROBE_TIMEOUT_MS,
): GitHubProbeResult {
  const parsed = parseGitHubUrl(url);
  if (!parsed.ok) return { live: false, status: 404, error: parsed.error };
  const target = parsed.target;

  if (target.kind === 'blob' || target.kind === 'tree') return probeContents(target, runner, timeoutMs);

  if (target.kind === 'release-download' || target.kind === 'release-latest-download') {
    const endpoint = target.kind === 'release-latest-download'
      ? `repos/${target.owner}/${target.repo}/releases/latest`
      : `repos/${target.owner}/${target.repo}/releases/tags/${encodePathSegments(target.tagSegments)}`;
    const r = runner('gh', ['api', '--method', 'GET', endpoint, '--jq', '[.assets[]? | {name, url: .browser_download_url}]'], timeoutMs);
    if (r.status === 0) return matchReleaseAsset(r.stdout, target.asset);
    return { live: false, status: 404, error: classifyGhFailure(r).error };
  }

  let endpoint: string;
  switch (target.kind) {
    case 'repo': endpoint = `repos/${target.owner}/${target.repo}`; break;
    case 'releases': endpoint = `repos/${target.owner}/${target.repo}/releases?per_page=1`; break;
    case 'release-latest': endpoint = `repos/${target.owner}/${target.repo}/releases/latest`; break;
    case 'release-tag': endpoint = `repos/${target.owner}/${target.repo}/releases/tags/${encodePathSegments(target.tagSegments)}`; break;
    case 'commit': endpoint = `repos/${target.owner}/${target.repo}/commits/${target.sha}`; break;
    case 'issue': endpoint = `repos/${target.owner}/${target.repo}/issues/${target.number}`; break;
    case 'pull': endpoint = `repos/${target.owner}/${target.repo}/pulls/${target.number}`; break;
  }

  const r = runner('gh', ['api', '--method', 'GET', endpoint, '--silent'], timeoutMs);
  if (r.status === 0) return { live: true, status: 200, via: 'gh-api' };
  const failure = classifyGhFailure(r);
  if (target.kind === 'repo' && (failure.kind === 'unavailable' || failure.kind === 'unauthenticated')) {
    return probeGitFallback(target.owner, target.repo, failure.kind, runner, timeoutMs);
  }
  return { live: false, status: 404, error: failure.error };
}
