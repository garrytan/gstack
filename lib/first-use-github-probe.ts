/**
 * Authenticated GitHub probe fallback for `gstack-first-use links` (docs/first-use-check.md).
 *
 * GitHub intentionally returns HTTP 404 (rather than 401 or 403) to unauthenticated GET requests
 * on private repositories and their releases, commits, issues, pull requests, and files. When a
 * play link is explicitly marked `login_gated: true` and an unauthenticated GET gets 404 on an
 * `https://github.com/...` URL, this module verifies the specific target through authenticated
 * `gh api` pinned to `github.com` (falling back to the configured default `gh` host when
 * `--hostname github.com` returns 401, 404, or 403—such as unauthenticated requests against a
 * proxy-authenticated environment—while still requiring the returned `html_url` to belong to
 * `https://github.com`,
 * with `git ls-remote` fallback for repository roots and `.git` URLs when `gh` is unavailable or
 * unauthenticated). Missing targets, unfinished release assets, unknown subpaths, spoofed hosts,
 * non-HTTPS URLs, and unauthenticated environments all fail closed with static, non-secret error
 * messages: raw `gh`/`git` stdout and stderr are never copied into receipts or user-visible errors.
 */
import { spawnSync } from './spawn-sync';

export const GITHUB_PROBE_TIMEOUT_MS = 15_000;
const MAX_URL_LENGTH = 2048;
const MAX_PATH_SEGMENTS = 64;
const MAX_CANDIDATE_REFS = 4;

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
  const { GH_HOST: _ignoredGhHost, ...restEnv } = process.env;
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...restEnv,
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
    if (!decoded || decoded === '.' || decoded === '..' || CONTROL_OR_BACKSLASH.test(decoded) || decoded.includes('/')) {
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
type GhApiResponse = { ok: true; stdout: string } | { ok: false; kind: GhFailureKind; error: string };
interface GhHostState { preferProxy: boolean }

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

function runGhApi(argsAfterApi: string[], runner: ProbeCommandRunner, timeoutMs: number, hostState: GhHostState): GhApiResponse {
  if (!hostState.preferProxy) {
    const pinned = runner('gh', ['api', '--hostname', 'github.com', '--method', 'GET', ...argsAfterApi], timeoutMs);
    if (pinned.status === 0) return { ok: true, stdout: pinned.stdout };
    const failure = classifyGhFailure(pinned);
    if (failure.kind !== 'unauthenticated' && failure.kind !== 'not-found' && failure.kind !== 'forbidden') {
      return { ok: false, kind: failure.kind, error: failure.error };
    }
    const proxied = runner('gh', ['api', '--method', 'GET', ...argsAfterApi], timeoutMs);
    if (proxied.status === 0) {
      hostState.preferProxy = true;
      return { ok: true, stdout: proxied.stdout };
    }
    const proxyFailure = classifyGhFailure(proxied);
    if (failure.kind === 'unauthenticated') {
      hostState.preferProxy = true;
      return { ok: false, kind: proxyFailure.kind, error: proxyFailure.error };
    }
    if (proxyFailure.kind === 'unauthenticated') {
      return { ok: false, kind: 'unauthenticated', error: proxyFailure.error };
    }
    if (failure.kind === 'forbidden' && proxyFailure.kind === 'not-found') {
      return { ok: false, kind: 'not-found', error: proxyFailure.error };
    }
    return { ok: false, kind: failure.kind, error: failure.error };
  }
  const proxied = runner('gh', ['api', '--method', 'GET', ...argsAfterApi], timeoutMs);
  if (proxied.status === 0) return { ok: true, stdout: proxied.stdout };
  const failure = classifyGhFailure(proxied);
  return { ok: false, kind: failure.kind, error: failure.error };
}

const encodePathSegments = (segments: string[]) => segments.map(encodeURIComponent).join('/');

function verifyHtmlUrl(htmlUrl: unknown): { ok: true } | { ok: false; error: string } {
  if (typeof htmlUrl !== 'string' || !htmlUrl.trim()) {
    return { ok: false, error: 'authenticated GitHub probe returned unreadable response' };
  }
  if (!isGitHubHttpsUrl(htmlUrl.trim())) {
    return { ok: false, error: 'authenticated GitHub probe host mismatch' };
  }
  return { ok: true };
}

function matchReleaseAsset(stdout: string, expectedAsset: string): GitHubProbeResult {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout || '{}'); } catch {
    return { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' };
  }
  const release = parsed as { html_url?: unknown; assets?: unknown };
  const hostCheck = verifyHtmlUrl(release.html_url);
  if (!hostCheck.ok) return { live: false, status: 404, error: hostCheck.error };
  if (!Array.isArray(release.assets)) {
    return { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' };
  }
  const found = release.assets.some(item => {
    if (!item || typeof item !== 'object') return false;
    const rec = item as { name?: unknown; state?: unknown; url?: unknown };
    if (rec.state !== 'uploaded') return false;
    if (typeof rec.name === 'string' && rec.name === expectedAsset) return true;
    if (typeof rec.url === 'string' && isGitHubHttpsUrl(rec.url)) {
      try {
        const last = new URL(rec.url).pathname.split('/').pop();
        if (last && decodeURIComponent(last) === expectedAsset) return true;
      } catch { /* ignore malformed asset url */ }
    }
    return false;
  });
  return found ? { live: true, status: 200, via: 'gh-api' } : { live: false, status: 404, error: 'GitHub release asset not found' };
}

function checkContentsAtRef(
  target: Extract<ParsedGitHubTarget, { kind: 'blob' | 'tree' }>,
  ref: string,
  pathSegs: string[],
  runner: ProbeCommandRunner,
  timeoutMs: number,
  hostState: GhHostState,
): { outcome: 'not-found' } | { outcome: 'done'; result: GitHubProbeResult } {
  const base = `repos/${target.owner}/${target.repo}/contents`;
  const endpoint = pathSegs.length > 0
    ? `${base}/${encodePathSegments(pathSegs)}?ref=${encodeURIComponent(ref)}`
    : `${base}?ref=${encodeURIComponent(ref)}`;
  const res = runGhApi([
    '-H', 'Accept: application/vnd.github.object',
    endpoint,
    '--jq', '{type: (if type == "array" then "dir" else (.type // "") end), html_url: (if type == "array" then (.[0].html_url // "") else (.html_url // "") end)}',
  ], runner, timeoutMs, hostState);
  if (!res.ok) {
    if (res.kind === 'not-found') return { outcome: 'not-found' };
    return { outcome: 'done', result: { live: false, status: 404, error: res.error } };
  }
  let obj: unknown;
  try { obj = JSON.parse(res.stdout || '{}'); } catch {
    return { outcome: 'done', result: { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' } };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { outcome: 'done', result: { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' } };
  }
  const rec = obj as { type?: unknown; html_url?: unknown };
  const hostCheck = verifyHtmlUrl(rec.html_url);
  if (!hostCheck.ok) return { outcome: 'done', result: { live: false, status: 404, error: hostCheck.error } };
  const contentType = typeof rec.type === 'string' ? rec.type.trim() : '';
  if (target.kind === 'blob') {
    if (contentType === 'file' || contentType === 'symlink' || contentType === 'submodule') {
      return { outcome: 'done', result: { live: true, status: 200, via: 'gh-api' } };
    }
    if (contentType === 'dir') {
      return { outcome: 'done', result: { live: false, status: 404, error: 'private GitHub blob path is not a file' } };
    }
    return { outcome: 'done', result: { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' } };
  }
  if (contentType === 'dir' || contentType === 'submodule') {
    return { outcome: 'done', result: { live: true, status: 200, via: 'gh-api' } };
  }
  if (contentType === 'file' || contentType === 'symlink') {
    return { outcome: 'done', result: { live: false, status: 404, error: 'private GitHub tree path is not a directory' } };
  }
  return { outcome: 'done', result: { live: false, status: 404, error: 'authenticated GitHub probe returned unreadable response' } };
}

function matchingRefCandidates(
  target: Extract<ParsedGitHubTarget, { kind: 'blob' | 'tree' }>,
  namespace: 'heads' | 'tags',
  runner: ProbeCommandRunner,
  timeoutMs: number,
  hostState: GhHostState,
): { ok: true; refs: string[] } | { ok: false; error: string } {
  const prefix = `refs/${namespace}/`;
  const endpoint = `repos/${target.owner}/${target.repo}/git/matching-refs/${namespace}/${encodeURIComponent(target.rest[0]!)}/${encodeURIComponent(target.rest[1]!)}`;
  const res = runGhApi([endpoint, '--jq', `[.[]? | .ref | sub("^${prefix}"; "")]`], runner, timeoutMs, hostState);
  if (!res.ok) {
    if (res.kind === 'not-found') return { ok: true, refs: [] };
    return { ok: false, error: res.error };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(res.stdout || '[]'); } catch {
    return { ok: false, error: 'authenticated GitHub probe returned unreadable response' };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: 'authenticated GitHub probe returned unreadable response' };
  const maxRefSegs = target.kind === 'blob' ? target.rest.length - 1 : target.rest.length;
  const matched = parsed
    .filter((r): r is string => typeof r === 'string' && r.includes('/'))
    .map(r => ({ ref: r, segs: r.split('/') }))
    .filter(({ segs }) => segs.length >= 2 && segs.length <= maxRefSegs && segs.every((s, idx) => s === target.rest[idx]))
    .sort((a, b) => b.segs.length - a.segs.length)
    .map(({ ref }) => ref);
  return { ok: true, refs: [...new Set(matched)].slice(0, MAX_CANDIDATE_REFS) };
}

function probeContents(
  target: Extract<ParsedGitHubTarget, { kind: 'blob' | 'tree' }>,
  runner: ProbeCommandRunner,
  timeoutMs: number,
  hostState: GhHostState,
): GitHubProbeResult {
  const first = checkContentsAtRef(target, target.rest[0]!, target.rest.slice(1), runner, timeoutMs, hostState);
  if (first.outcome === 'done') return first.result;

  const canHaveSlashRef = target.kind === 'blob' ? target.rest.length >= 3 : target.rest.length >= 2;
  if (!canHaveSlashRef) return { live: false, status: 404, error: 'private GitHub target not found' };

  const tried = new Set<string>([target.rest[0]!]);
  for (const namespace of ['heads', 'tags'] as const) {
    const candidates = matchingRefCandidates(target, namespace, runner, timeoutMs, hostState);
    if (!candidates.ok) return { live: false, status: 404, error: candidates.error };
    for (const ref of candidates.refs) {
      if (tried.has(ref)) continue;
      tried.add(ref);
      const refSegCount = ref.split('/').length;
      const attempt = checkContentsAtRef(target, ref, target.rest.slice(refSegCount), runner, timeoutMs, hostState);
      if (attempt.outcome === 'done') return attempt.result;
    }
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
  const hostState: GhHostState = { preferProxy: false };

  if (target.kind === 'blob' || target.kind === 'tree') return probeContents(target, runner, timeoutMs, hostState);

  if (target.kind === 'release-download' || target.kind === 'release-latest-download') {
    const endpoint = target.kind === 'release-latest-download'
      ? `repos/${target.owner}/${target.repo}/releases/latest`
      : `repos/${target.owner}/${target.repo}/releases/tags/${encodePathSegments(target.tagSegments)}`;
    const res = runGhApi([endpoint, '--jq', '{html_url: (.html_url // ""), assets: [.assets[]? | {name, state, url: .browser_download_url}]}'], runner, timeoutMs, hostState);
    if (res.ok) return matchReleaseAsset(res.stdout, target.asset);
    return { live: false, status: 404, error: res.error };
  }

  let endpoint: string;
  switch (target.kind) {
    case 'repo':
    case 'releases':
      endpoint = `repos/${target.owner}/${target.repo}`;
      break;
    case 'release-latest': endpoint = `repos/${target.owner}/${target.repo}/releases/latest`; break;
    case 'release-tag': endpoint = `repos/${target.owner}/${target.repo}/releases/tags/${encodePathSegments(target.tagSegments)}`; break;
    case 'commit': endpoint = `repos/${target.owner}/${target.repo}/commits/${target.sha}`; break;
    case 'issue': endpoint = `repos/${target.owner}/${target.repo}/issues/${target.number}`; break;
    case 'pull': endpoint = `repos/${target.owner}/${target.repo}/pulls/${target.number}`; break;
  }

  const res = runGhApi([endpoint, '--jq', '.html_url // ""'], runner, timeoutMs, hostState);
  if (res.ok) {
    const hostCheck = verifyHtmlUrl(res.stdout);
    return hostCheck.ok ? { live: true, status: 200, via: 'gh-api' } : { live: false, status: 404, error: hostCheck.error };
  }
  if (target.kind === 'repo' && (res.kind === 'unavailable' || res.kind === 'unauthenticated')) {
    return probeGitFallback(target.owner, target.repo, res.kind, runner, timeoutMs);
  }
  return { live: false, status: 404, error: res.error };
}
