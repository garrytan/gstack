import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
} from '../safe-report-root';
import {
  isAncestor,
  revParse,
  revParseOptional,
  runGit,
  runGitBuffer,
} from './git';
import { parseRawDiffZBuffer } from './hard-git';
import {
  MAX_CONFIG_BYTES,
  PortError,
  type PortCommandName,
  type PortTrustMode,
  type ScopedLabelApproval,
  type TreeEntry,
} from './types';

const RAW_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const NON_BRANCH_EXPR_RE = /[~^:]|@\{/;
const DEFAULT_CONFIG_REL = '.gstack/port.json';

export interface ResolvedApprovedRange {
  label: string;
  fromSha: string;
  toSha: string;
  anchorSha?: string;
}

export function parseApprovedLabelFlag(raw: string): ScopedLabelApproval {
  const eq = raw.lastIndexOf('=');
  const label = eq > 0 ? raw.slice(0, eq).trim() : '';
  const range = eq > 0 ? raw.slice(eq + 1) : '';
  const dots = range.indexOf('..');
  const fromRef = dots > 0 ? range.slice(0, dots).trim() : '';
  const toRaw = dots > 0 ? range.slice(dots + 2).trim() : '';
  const atMatch = /^(.*?)@([^{][^@]*)$/.exec(toRaw);
  const toRef = (atMatch ? atMatch[1]! : toRaw).trim();
  const anchorRef = atMatch ? atMatch[2]!.trim() : undefined;
  if (!label || !fromRef || !toRef || toRef.includes('..') || (atMatch && !anchorRef)) {
    throw new PortError('PORT_USAGE', '--approved-label must be <label>=<from-ref>..<to-ref>[@<commit>]');
  }
  return { label, fromRef, toRef, ...(anchorRef ? { anchorRef } : {}) };
}

export function resolveApprovedLabelRanges(
  repoRoot: string,
  approvedLabels: readonly ScopedLabelApproval[],
): ResolvedApprovedRange[] {
  const seen = new Set<string>();
  const resolved: ResolvedApprovedRange[] = [];
  for (const item of approvedLabels) {
    const fromSha = revParse(repoRoot, item.fromRef);
    const toSha = revParse(repoRoot, item.toRef);
    const anchorSha = item.anchorRef ? revParse(repoRoot, item.anchorRef) : undefined;
    const key = [item.label, fromSha, toSha, anchorSha ?? ''].join('\0');
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push({ label: item.label, fromSha, toSha, anchorSha });
  }
  return resolved;
}

function diffTouchedStates(
  repoRoot: string,
  fromSha: string,
  toSha: string,
  targetPaths: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  const r = runGitBuffer(repoRoot, ['diff', '--raw', '--no-abbrev', '-z', '--no-renames', fromSha, toSha], {
    timeout: 30_000,
    env: { GIT_NO_LAZY_FETCH: '1' },
  });
  if (!r.ok || !r.stdoutBuf) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `failed to diff approval range ${fromSha.slice(0, 12)}..${toSha.slice(0, 12)}: ${r.stderr.trim() || 'exit ' + String(r.status)}`,
    );
  }
  for (const [filePath, rec] of parseRawDiffZBuffer(r.stdoutBuf)) {
    if (!targetPaths.has(filePath)) continue;
    out.set(filePath, rec.status === 'D' ? 'DELETED' : rec.newOid);
  }
  return out;
}

function pathStateAtCommit(repoRoot: string, commitSha: string, filePath: string): string {
  const ls = runGit(repoRoot, ['ls-tree', commitSha, '--', filePath], {
    timeout: 10_000,
    env: { GIT_NO_LAZY_FETCH: '1' },
  });
  if (!ls.ok) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `failed to read ${filePath} at ${commitSha.slice(0, 12)}: ${ls.stderr.trim() || 'exit ' + String(ls.status)}`,
    );
  }
  if (!ls.stdout.trim()) return 'DELETED';
  const meta = ls.stdout.trim().split('\t')[0]?.trim().split(/\s+/) ?? [];
  return meta[2] ?? 'DELETED';
}

/**
 * Resolves which paths in targetPaths carry a valid range-scoped revert approval matching
 * acceptLabel across baseSha..headSha (reusing gaps.ts's merge_group commit-chain semantics).
 */
export function resolveRangeScopedRevertApprovals(opts: {
  repoRoot: string;
  baseSha: string;
  headSha: string;
  acceptLabel: string;
  approvedLabels: readonly ScopedLabelApproval[];
  headTree: ReadonlyMap<string, TreeEntry>;
  targetPaths: ReadonlySet<string>;
}): Set<string> {
  const { repoRoot, baseSha, headSha, acceptLabel, approvedLabels, headTree, targetPaths } = opts;
  const approved = new Set<string>();
  if (targetPaths.size === 0 || approvedLabels.length === 0) return approved;
  const ranges = resolveApprovedLabelRanges(repoRoot, approvedLabels).filter((r) => r.label === acceptLabel);
  if (ranges.length === 0) return approved;

  const headStateOf = (p: string): string => headTree.get(p)?.oid ?? 'DELETED';
  const baseIsAnc = isAncestor(repoRoot, baseSha, headSha);
  const revList = baseIsAnc
    ? runGit(repoRoot, ['rev-list', '--reverse', '--first-parent', `${baseSha}..${headSha}`], {
        timeout: 15_000,
        env: { GIT_NO_LAZY_FETCH: '1' },
      })
    : null;
  if (revList && !revList.ok) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `failed to walk approval chain ${baseSha.slice(0, 12)}..${headSha.slice(0, 12)}: ${revList.stderr.trim() || 'exit ' + String(revList.status)}`,
    );
  }
  const chain = revList ? revList.stdout.trim().split('\n').filter(Boolean) : [];

  if (chain.length === 0) {
    for (const r of ranges) {
      const anchored = r.anchorSha ? isAncestor(repoRoot, r.anchorSha, headSha) : isAncestor(repoRoot, r.toSha, headSha);
      if (!anchored) continue;
      for (const [p, st] of diffTouchedStates(repoRoot, r.fromSha, r.toSha, targetPaths)) {
        if (st === headStateOf(p)) approved.add(p);
      }
    }
    return approved;
  }

  const chainSet = new Set(chain);
  const grantsByCommit = new Map<string, Array<{ path: string; state: string }>>();
  for (const r of ranges) {
    const targetSha =
      (r.anchorSha && chainSet.has(r.anchorSha) ? r.anchorSha : undefined) ??
      (chainSet.has(r.toSha) ? r.toSha : undefined) ??
      chain.find((c) => isAncestor(repoRoot, r.toSha, c));
    if (!targetSha) continue;
    const grants = grantsByCommit.get(targetSha) ?? [];
    for (const [p, st] of diffTouchedStates(repoRoot, r.fromSha, r.toSha, targetPaths)) {
      grants.push({ path: p, state: st });
    }
    if (grants.length > 0) grantsByCommit.set(targetSha, grants);
  }
  if (grantsByCommit.size === 0) return approved;

  const activeState = new Map<string, string>();
  let prevSha = baseSha;
  for (const sha of chain) {
    const stepDiff = diffTouchedStates(repoRoot, prevSha, sha, targetPaths);
    for (const [p, st] of stepDiff) {
      if (activeState.has(p) && activeState.get(p) !== st) activeState.delete(p);
    }
    for (const g of grantsByCommit.get(sha) ?? []) {
      const actual = stepDiff.get(g.path) ?? pathStateAtCommit(repoRoot, sha, g.path);
      if (actual === g.state) activeState.set(g.path, g.state);
    }
    prevSha = sha;
  }

  for (const [p, st] of activeState) {
    if (st === headStateOf(p)) approved.add(p);
  }
  return approved;
}

export function countBehindBase(repoRoot: string, baseSha: string, headSha: string): number {
  const r = runGit(repoRoot, ['rev-list', '--count', `${headSha}..${baseSha}`], { timeout: 15_000 });
  if (!r.ok) {
    throw new PortError(
      'PORT_BASE_REF_MISSING',
      `failed to count commits behind base (${headSha.slice(0, 12)}..${baseSha.slice(0, 12)}): ${r.stderr.trim()}`,
    );
  }
  const n = Number.parseInt(r.stdout.trim(), 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new PortError('PORT_BASE_REF_MISSING', `invalid rev-list count output: ${r.stdout.trim()}`);
  }
  return n;
}

function peekWorktreeBaseBranch(repoRoot: string, configPath?: string): string | undefined {
  try {
    const safeRoot = assertSafeReportRoot(repoRoot);
    const target = configPath
      ? assertOwnedPath(safeRoot, path.isAbsolute(configPath) ? configPath : path.join(safeRoot, configPath))
      : assertOwnedPath(safeRoot, DEFAULT_CONFIG_REL);
    if (!fs.existsSync(target)) return undefined;
    const bounded = readRegularFileBounded(target, MAX_CONFIG_BYTES);
    if (bounded.oversize) return undefined;
    const parsed = JSON.parse(bounded.data.toString('utf8')) as Record<string, unknown>;
    return typeof parsed?.base_branch === 'string' && parsed.base_branch.trim() ? parsed.base_branch.trim() : undefined;
  } catch {
    return undefined;
  }
}

function hasRemoteUrl(repoRoot: string, remote: string): boolean {
  const r = runGit(repoRoot, ['config', '--get', `remote.${remote}.url`], { timeout: 10_000 });
  return r.ok && r.stdout.trim().length > 0;
}

function parseRemoteAndBranch(
  repoRoot: string,
  rawRef: string,
  explicitRemote?: string,
): { remote: string; branch: string } {
  const remotesPrefix = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(rawRef);
  if (remotesPrefix) {
    return { remote: explicitRemote ?? remotesPrefix[1]!, branch: remotesPrefix[2]! };
  }
  if (rawRef.startsWith('refs/heads/')) {
    return { remote: explicitRemote ?? 'origin', branch: rawRef.slice('refs/heads/'.length) };
  }
  const slashIdx = rawRef.indexOf('/');
  if (slashIdx > 0) {
    const maybeRemote = rawRef.slice(0, slashIdx);
    const rest = rawRef.slice(slashIdx + 1);
    if (rest && (maybeRemote === explicitRemote || hasRemoteUrl(repoRoot, maybeRemote))) {
      return { remote: explicitRemote ?? maybeRemote, branch: rest };
    }
  }
  return { remote: explicitRemote ?? 'origin', branch: rawRef };
}

export interface PreConfigFetchOpts {
  repoRoot: string;
  command: PortCommandName;
  explicitBase?: string;
  overrideBase: boolean;
  ci: boolean;
  fetchFlag?: boolean;
  noFetchFlag?: boolean;
  remote?: string;
  trust?: PortTrustMode;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PreConfigFetchResult {
  fetched: boolean;
  fetchedBaseSha?: string;
  fetchedBaseRef?: string;
  effectiveBaseArg?: string;
}

/**
 * Runs fail-closed remote base fetch BEFORE loadPortConfig so both baseSha and
 * base-trusted .gstack/port.json bind to the freshly fetched remote tracking OID.
 */
export function maybeFetchBaseBeforeConfig(opts: PreConfigFetchOpts): PreConfigFetchResult {
  const env = opts.env ?? process.env;
  const effectiveCi = Boolean(opts.ci) || env.CI === 'true' || env.GITHUB_ACTIONS === 'true';
  if (opts.fetchFlag && opts.noFetchFlag) {
    throw new PortError('PORT_USAGE', '--fetch and --no-fetch are mutually exclusive');
  }
  if (opts.noFetchFlag && effectiveCi) {
    throw new PortError('PORT_USAGE', '--no-fetch is refused in CI mode');
  }

  const shouldFetch =
    (opts.command === 'cut' && !opts.noFetchFlag) ||
    (opts.command === 'check-slice' && Boolean(opts.fetchFlag));
  if (!shouldFetch) return { fetched: false };

  let candidateRef = opts.explicitBase?.trim() || env.GITHUB_BASE_REF?.trim();
  if (!candidateRef && !effectiveCi && opts.trust !== 'base') {
    candidateRef = peekWorktreeBaseBranch(opts.repoRoot, opts.configPath);
  }
  if (!candidateRef) {
    const originHead = runGit(opts.repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { timeout: 10_000 });
    if (originHead.ok && originHead.stdout.trim()) candidateRef = originHead.stdout.trim();
  }
  if (!candidateRef) return { fetched: false };

  // Raw commit SHAs (e.g. merge_group --base <QUEUE_BASE_SHA> --override-base) cannot be fetched as a branch refspec; cut requires --no-fetch locally for a pinned SHA.
  if (RAW_SHA_RE.test(candidateRef)) {
    if (opts.command === 'cut') {
      throw new PortError(
        'PORT_USAGE',
        'cut --base <sha> cannot fetch live base from a raw commit SHA (use a branch ref, or pass --no-fetch locally)',
      );
    }
    return { fetched: false };
  }
  if (candidateRef === 'HEAD' || candidateRef === '@' || NON_BRANCH_EXPR_RE.test(candidateRef)) return { fetched: false };

  const { remote, branch } = parseRemoteAndBranch(opts.repoRoot, candidateRef, opts.remote);
  if (!hasRemoteUrl(opts.repoRoot, remote)) {
    if (opts.remote) {
      throw new PortError('PORT_BASE_FETCH_FAILED', `configured remote "${remote}" has no URL`);
    }
    return { fetched: false };
  }

  const trackingRef = `refs/remotes/${remote}/${branch}`;
  const fetchRes = runGit(
    opts.repoRoot,
    ['fetch', '--no-tags', remote, `+refs/heads/${branch}:${trackingRef}`],
    { timeout: 60_000 },
  );
  if (!fetchRes.ok) {
    throw new PortError(
      'PORT_BASE_FETCH_FAILED',
      `git fetch ${remote} ${branch} failed: ${fetchRes.stderr.trim() || 'exit ' + String(fetchRes.status)}`,
    );
  }
  const fetchedSha = revParseOptional(opts.repoRoot, trackingRef);
  if (!fetchedSha) {
    throw new PortError('PORT_BASE_FETCH_FAILED', `fetched ref ${trackingRef} did not resolve to a commit`);
  }
  return {
    fetched: true,
    fetchedBaseSha: fetchedSha,
    fetchedBaseRef: `${remote}/${branch}`,
    effectiveBaseArg: trackingRef,
  };
}
