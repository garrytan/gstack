/**
 * Read-only bare-sandbox git merge-tree simulator, strict .gitattributes probe
 * (git check-attr --source=<rev> merge binary -z --stdin with zero fail-open fallback),
 * deterministic workflow/control-plane tree SHA-256 pinner, fail-closed ship-policy
 * HistoryPolicy + merge_commit_paths reconciler, and env-scrubbed command runner.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../bun-isolation';
import { spawnSync } from '../spawn-sync';
import { computeSha256Hex } from './crypto';
import { DEFAULT_PROTECTED_CONTROL_PREFIXES, type HistoryPolicy, type MergeMethod } from './types';

export interface BareMergeResult {
  readonly ok: boolean;
  readonly treeSha: string | null;
  readonly commitSha: string | null;
  readonly conflictFiles: readonly string[];
  readonly failClosedReason?: string;
  readonly detail: string;
}

export interface CustomMergeDriverHit {
  readonly path: string;
  readonly driver: string;
}

export interface GitAttributesProbe {
  readonly ok: boolean;
  readonly noMergePaths: readonly string[];
  readonly binaryPaths: readonly string[];
  readonly customMergeDriverPaths: readonly CustomMergeDriverHit[];
  readonly checkedPaths: readonly string[];
  readonly failClosedPaths: readonly string[];
}

export interface ShipPolicyReadResult {
  readonly ok: boolean;
  readonly found: boolean;
  readonly history: HistoryPolicy | null;
  readonly mergeCommitPaths: readonly string[];
  readonly error?: string;
}

export interface ShipPolicyMethodCheck {
  readonly ok: boolean;
  readonly policyHistory: HistoryPolicy | null;
  readonly expectedMethod: MergeMethod | null;
  readonly requestedMethod: MergeMethod;
  readonly reconciled: boolean;
  readonly reason: string;
}

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const SAFE_GIT_FLAGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;

function isSafeRef(ref: string): boolean {
  return ref.length > 0 && !ref.startsWith('-') && !/[\0\r\n]/.test(ref);
}

function runGit(
  cwd: string,
  args: readonly string[],
  opts: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly status: number } {
  if (!fs.existsSync(cwd)) {
    return { ok: false, stdout: '', stderr: `repo_dir_missing:${cwd}`, status: 1 };
  }
  const res = spawnSync('git', [...SAFE_GIT_FLAGS, ...args], {
    cwd,
    env: opts.env ?? { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    input: opts.input,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    ok: res.status === 0 && !res.error,
    stdout: (res.stdout ?? '').toString(),
    stderr: (res.stderr ?? res.error?.message ?? '').toString(),
    status: res.status ?? 1,
  };
}

function resolveGitObjectsDir(repoDir: string): string | null {
  const r = runGit(repoDir, ['rev-parse', '--git-path', 'objects']);
  if (!r.ok) return null;
  const p = r.stdout.trim();
  return path.isAbsolute(p) ? p : path.resolve(repoDir, p);
}

/** Verifies that a commit SHA exists on the target ref (or HEAD) in repoDir. */
export function verifyCommitOnBranch(
  repoDir: string,
  commitSha: string,
  targetRef = 'HEAD',
): { readonly ok: boolean; readonly detail: string } {
  if (!isSafeRef(commitSha) || !isSafeRef(targetRef)) {
    return { ok: false, detail: 'invalid_ref_syntax' };
  }
  const exists = runGit(repoDir, ['rev-parse', '--verify', `${commitSha}^{commit}`]);
  if (!exists.ok) return { ok: false, detail: `commit_not_found:${commitSha}` };
  const anc = runGit(repoDir, ['merge-base', '--is-ancestor', commitSha, targetRef]);
  if (!anc.ok) return { ok: false, detail: `commit_not_ancestor_of_${targetRef}` };
  return { ok: true, detail: 'verified_ancestor' };
}

function parseCheckAttrZ(stdout: string, checkedPaths: readonly string[]): GitAttributesProbe {
  const tokens = stdout.split('\0');
  const noMerge = new Set<string>();
  const binary = new Set<string>();
  const customDrivers = new Map<string, string>();
  const failClosed = new Set<string>();

  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const filePath = tokens[i];
    const attr = tokens[i + 1];
    const val = tokens[i + 2];
    if (!filePath) continue;
    if (attr === 'merge') {
      if (val === 'unset' || val === 'false') {
        noMerge.add(filePath);
        failClosed.add(filePath);
      } else if (val !== 'unspecified' && val !== 'set') {
        customDrivers.set(filePath, val);
        failClosed.add(filePath);
      }
    } else if (attr === 'binary' && (val === 'set' || val === 'true')) {
      binary.add(filePath);
      failClosed.add(filePath);
    }
  }

  return {
    ok: true,
    noMergePaths: [...noMerge].sort(),
    binaryPaths: [...binary].sort(),
    customMergeDriverPaths: [...customDrivers.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([filePath, driver]) => ({ path: filePath, driver })),
    checkedPaths: [...checkedPaths],
    failClosedPaths: [...failClosed].sort(),
  };
}

/**
 * Strict fail-closed .gitattributes probe using git check-attr --source=<rev> merge binary -z --stdin.
 * Never falls back to worktree check-attr: if --source=<rev> fails, ALL queried paths fail closed.
 */
export function probeGitAttributes(
  repoDir: string,
  rev: string,
  paths: readonly string[],
): GitAttributesProbe {
  const uniquePaths = [...new Set(paths.filter(Boolean))];
  if (uniquePaths.length === 0) {
    return { ok: true, noMergePaths: [], binaryPaths: [], customMergeDriverPaths: [], checkedPaths: [], failClosedPaths: [] };
  }
  if (!isSafeRef(rev)) {
    return { ok: false, noMergePaths: [], binaryPaths: [], customMergeDriverPaths: [], checkedPaths: uniquePaths, failClosedPaths: uniquePaths.sort() };
  }
  const stdinPayload = `${uniquePaths.join('\0')}\0`;
  const r = runGit(repoDir, ['check-attr', `--source=${rev}`, 'merge', 'binary', '-z', '--stdin'], { input: stdinPayload });
  if (!r.ok) {
    return {
      ok: false,
      noMergePaths: [],
      binaryPaths: [],
      customMergeDriverPaths: [],
      checkedPaths: uniquePaths,
      failClosedPaths: uniquePaths.sort(),
    };
  }
  return parseCheckAttrZ(r.stdout, uniquePaths);
}

/** NUL-delimited diff-tree changed paths; returns null on git failure so callers fail closed. */
function diffChangedPaths(gitDir: string, fromSha: string, toSha: string): readonly string[] | null {
  const r = runGit(gitDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', fromSha, toSha]);
  if (!r.ok) return null;
  return r.stdout.split('\0').filter(Boolean);
}

/**
 * Computes a real git merge-tree --write-tree and sandbox-local commit-tree
 * inside a fresh bare temporary repository using read-only alternates.
 * Fails closed on invalid refs, merge-base failures, diff-tree failures, any
 * .gitattributes edit, or any overlapping -merge / binary / custom merge driver.
 */
export function simulateBareSandboxMerge(params: {
  readonly repoDir: string;
  readonly baseRef: string;
  readonly prHeadRef: string;
  readonly mergeMethod: MergeMethod;
  readonly activePrefixPaths?: readonly string[];
}): BareMergeResult {
  if (!isSafeRef(params.baseRef) || !isSafeRef(params.prHeadRef)) {
    return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], failClosedReason: 'invalid_ref_syntax', detail: 'ref cannot start with - or contain control characters' };
  }
  const objectsDir = resolveGitObjectsDir(params.repoDir);
  if (!objectsDir) {
    return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], failClosedReason: 'repo_unreadable', detail: 'unable_to_resolve_git_objects' };
  }
  const baseRes = runGit(params.repoDir, ['rev-parse', '--verify', `${params.baseRef}^{commit}`]);
  const headRes = runGit(params.repoDir, ['rev-parse', '--verify', `${params.prHeadRef}^{commit}`]);
  if (!baseRes.ok || !headRes.ok) {
    return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], failClosedReason: 'ref_not_found', detail: `ref_not_found: base=${baseRes.ok} head=${headRes.ok}` };
  }
  const baseSha = baseRes.stdout.trim();
  const headSha = headRes.stdout.trim();

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-merge-train-bare-'));
  try {
    const init = runGit(sandboxDir, ['init', '--bare', '--quiet']);
    if (!init.ok) {
      return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], failClosedReason: 'bare_init_failed', detail: `bare_init_failed:${init.stderr.trim()}` };
    }
    fs.writeFileSync(path.join(sandboxDir, 'objects', 'info', 'alternates'), `${objectsDir}\n`, 'utf8');

    const mbRes = runGit(sandboxDir, ['merge-base', baseSha, headSha]);
    if (!mbRes.ok) {
      return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], failClosedReason: 'merge_base_failed', detail: `fail_closed: merge-base failed (${mbRes.stderr.trim() || 'no_common_ancestor'})` };
    }
    const mbSha = mbRes.stdout.trim();
    const headTouched = diffChangedPaths(sandboxDir, mbSha, headSha);
    const baseDiffPaths = diffChangedPaths(sandboxDir, mbSha, baseSha);
    if (headTouched === null || baseDiffPaths === null) {
      return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], failClosedReason: 'diff_tree_failed', detail: 'fail_closed: unable to enumerate changed paths for attribute guard' };
    }
    const attrEdit = headTouched.find((p) => p === '.gitattributes' || p.endsWith('/.gitattributes'));
    if (attrEdit) {
      return { ok: false, treeSha: null, commitSha: null, conflictFiles: [attrEdit], failClosedReason: `gitattributes_edit_serial:${attrEdit}`, detail: `fail_closed: candidate edits ${attrEdit}` };
    }
    const baseTouched = new Set([...baseDiffPaths, ...(params.activePrefixPaths ?? [])]);
    const overlapPaths = headTouched.filter((p) => baseTouched.has(p));
    if (overlapPaths.length > 0) {
      const probe = probeGitAttributes(sandboxDir, baseSha, overlapPaths);
      if (!probe.ok || probe.failClosedPaths.length > 0) {
        const hit = probe.failClosedPaths[0] ?? overlapPaths[0];
        return {
          ok: false,
          treeSha: null,
          commitSha: null,
          conflictFiles: probe.failClosedPaths,
          failClosedReason: `gitattributes_nomerge_overlap:${hit}`,
          detail: `fail_closed: bare-sandbox check-attr matched non-auto-mergeable attribute on ${probe.failClosedPaths.join(',')}`,
        };
      }
    }

    const mt = runGit(sandboxDir, ['-c', 'core.attributesFile=/dev/null', 'merge-tree', '--write-tree', '--name-only', baseSha, headSha]);
    const lines = mt.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const treeSha = lines[0] && /^[0-9a-f]{40}$/i.test(lines[0]) ? lines[0].toLowerCase() : null;
    if (!mt.ok || !treeSha) {
      const conflicts = lines.slice(treeSha ? 1 : 0).filter((l) => !l.startsWith('CONFLICT'));
      return { ok: false, treeSha, commitSha: null, conflictFiles: conflicts, failClosedReason: 'merge_conflict', detail: `merge_conflict:${conflicts.join(',') || mt.stderr.trim() || 'merge-tree_nonzero'}` };
    }

    const commitArgs =
      params.mergeMethod === 'merge'
        ? ['commit-tree', treeSha, '-p', baseSha, '-p', headSha, '-m', 'speculative shadow merge']
        : ['commit-tree', treeSha, '-p', baseSha, '-m', 'speculative shadow squash'];
    const commitEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'gstack-shadow-sandbox',
      GIT_AUTHOR_EMAIL: 'shadow-sandbox@localhost',
      GIT_COMMITTER_NAME: 'gstack-shadow-sandbox',
      GIT_COMMITTER_EMAIL: 'shadow-sandbox@localhost',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    };
    const ct = runGit(sandboxDir, commitArgs, { env: commitEnv });
    if (!ct.ok) {
      return { ok: false, treeSha, commitSha: null, conflictFiles: [], failClosedReason: 'commit_tree_failed', detail: `commit_tree_failed:${ct.stderr.trim()}` };
    }
    return { ok: true, treeSha, commitSha: ct.stdout.trim().toLowerCase(), conflictFiles: [], detail: 'clean_bare_merge_tree' };
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
}

/**
 * Computes deterministic content-only SHA-256 over workflow, policy, and
 * control-plane tree entries at <rev> (independent of ref alias / commit SHA).
 * Fails closed when repoDir or <rev> cannot be resolved.
 */
export function computeWorkflowTreeDigest(
  repoDir: string,
  rev: string,
  extraPaths: readonly string[] = [],
): { readonly ok: boolean; readonly digest: string | null; readonly matchedPaths: readonly string[]; readonly error?: string } {
  if (!isSafeRef(rev)) {
    return { ok: false, digest: null, matchedPaths: [], error: `invalid_rev:${rev}` };
  }
  const verify = runGit(repoDir, ['rev-parse', '--verify', `${rev}^{commit}`]);
  if (!verify.ok) {
    return { ok: false, digest: null, matchedPaths: [], error: `rev_unreadable:${verify.stderr.trim() || rev}` };
  }
  const r = runGit(repoDir, ['ls-tree', '-r', '-z', verify.stdout.trim()]);
  if (!r.ok) {
    return { ok: false, digest: null, matchedPaths: [], error: `ls_tree_failed:${r.stderr.trim()}` };
  }
  const prefixes = [...DEFAULT_PROTECTED_CONTROL_PREFIXES, ...extraPaths];
  const isWatched = (p: string): boolean => {
    if (p === '.gitattributes' || p.endsWith('/.gitattributes')) return true;
    for (const pref of prefixes) {
      if (p === pref || (pref.endsWith('/') ? p.startsWith(pref) : p.startsWith(`${pref}/`))) {
        return true;
      }
    }
    return false;
  };
  const entries = r.stdout
    .split('\0')
    .filter(Boolean)
    .filter((line) => {
      const tab = line.indexOf('\t');
      return tab !== -1 && isWatched(line.slice(tab + 1));
    })
    .sort();
  const matchedPaths = entries.map((line) => line.slice(line.indexOf('\t') + 1));
  return { ok: true, digest: computeSha256Hex(`wf-tree-v2::${entries.join('\0')}`), matchedPaths };
}

/**
 * Reads .gstack/ship-policy.json from <rev> (or disk), failing closed on missing
 * repoDir, invalid rev, or corrupt JSON. Defaults omitted history to 'squash-ok'.
 */
export function readShipPolicyHistory(repoDir: string, rev?: string): ShipPolicyReadResult {
  if (!fs.existsSync(repoDir)) {
    return { ok: false, found: false, history: null, mergeCommitPaths: [], error: `repo_dir_not_found:${repoDir}` };
  }
  let text: string | null = null;
  if (rev) {
    if (!isSafeRef(rev)) {
      return { ok: false, found: false, history: null, mergeCommitPaths: [], error: `invalid_rev:${rev}` };
    }
    const verify = runGit(repoDir, ['rev-parse', '--verify', `${rev}^{commit}`]);
    if (!verify.ok) {
      return { ok: false, found: false, history: null, mergeCommitPaths: [], error: `rev_not_found:${rev}` };
    }
    const check = runGit(repoDir, ['cat-file', '-e', `${verify.stdout.trim()}:.gstack/ship-policy.json`]);
    if (!check.ok) {
      return { ok: true, found: false, history: 'squash-ok', mergeCommitPaths: [] };
    }
    const r = runGit(repoDir, ['show', `${verify.stdout.trim()}:.gstack/ship-policy.json`]);
    if (!r.ok) {
      return { ok: false, found: true, history: null, mergeCommitPaths: [], error: `ship_policy_show_failed:${r.stderr.trim()}` };
    }
    text = r.stdout;
  } else {
    const p = path.join(repoDir, '.gstack', 'ship-policy.json');
    if (!fs.existsSync(p)) return { ok: true, found: false, history: 'squash-ok', mergeCommitPaths: [] };
    text = fs.readFileSync(p, 'utf8');
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, found: true, history: null, mergeCommitPaths: [], error: 'ship_policy_not_object' };
    }
    const hist = parsed.history;
    const resolvedHistory: HistoryPolicy =
      hist === undefined
        ? 'squash-ok'
        : hist === 'merge-only' || hist === 'squash-ok' || hist === 'no-rewrite' || hist === 'squash'
          ? hist
          : ('invalid' as HistoryPolicy);
    if ((resolvedHistory as string) === 'invalid') {
      return { ok: false, found: true, history: null, mergeCommitPaths: [], error: `invalid_ship_policy_history:${String(hist)}` };
    }
    const landObj = parsed.land && typeof parsed.land === 'object' ? (parsed.land as Record<string, unknown>) : {};
    const mcp = Array.isArray(landObj.merge_commit_paths)
      ? landObj.merge_commit_paths.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : [];
    return { ok: true, found: true, history: resolvedHistory, mergeCommitPaths: mcp };
  } catch (err) {
    return {
      ok: false,
      found: true,
      history: null,
      mergeCommitPaths: [],
      error: `corrupt_ship_policy_json:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Reconciles HistoryPolicy (+ optional merge_commit_paths) against requested merge method. */
export function reconcileMergeMethodWithPolicy(params: {
  readonly requestedMethod: MergeMethod;
  readonly policyHistory: HistoryPolicy | null;
  readonly allowOverride: boolean;
  readonly matchedMergeCommitPath?: string | null;
}): ShipPolicyMethodCheck {
  if (!params.policyHistory) {
    return { ok: true, policyHistory: null, expectedMethod: null, requestedMethod: params.requestedMethod, reconciled: true, reason: 'no_ship_policy_history_found' };
  }
  const expectedMethod: MergeMethod =
    params.policyHistory === 'merge-only' || params.matchedMergeCommitPath ? 'merge' : 'squash';
  if (expectedMethod === params.requestedMethod) {
    return { ok: true, policyHistory: params.policyHistory, expectedMethod, requestedMethod: params.requestedMethod, reconciled: true, reason: `policy_${params.policyHistory}_matches_${expectedMethod}` };
  }
  if (params.allowOverride) {
    return {
      ok: true,
      policyHistory: params.policyHistory,
      expectedMethod,
      requestedMethod: params.requestedMethod,
      reconciled: false,
      reason: `explicit_shadow_override:policy=${params.policyHistory},expected=${expectedMethod},requested=${params.requestedMethod}`,
    };
  }
  return {
    ok: false,
    policyHistory: params.policyHistory,
    expectedMethod,
    requestedMethod: params.requestedMethod,
    reconciled: false,
    reason: `policy_history=${params.policyHistory} expects --merge-method ${expectedMethod}, got ${params.requestedMethod}`,
  };
}

/**
 * Runs an opt-in repo command with a minimal scrubbed environment (preventing
 * host API key leakage) and Bun isolation flags on both POSIX and Windows (bun.exe).
 */
export function executeGuardedRepoCommand(params: {
  readonly allowRepoCommands: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
}):
  | { readonly ok: true; readonly stdout: string; readonly stderr: string; readonly status: number }
  | { readonly ok: false; readonly code: 'REPO_COMMANDS_NOT_ALLOWED' | 'COMMAND_FAILED'; readonly detail: string } {
  if (!params.allowRepoCommands) {
    return { ok: false, code: 'REPO_COMMANDS_NOT_ALLOWED', detail: 'repo command execution requires explicit --allow-repo-commands opt-in' };
  }
  const srcEnv = params.baseEnv ?? process.env;
  const throwawayHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-cmd-home-'));
  try {
    const scrubbedEnv: NodeJS.ProcessEnv = {
      PATH: srcEnv.PATH ?? '',
      LANG: srcEnv.LANG ?? 'C.UTF-8',
      LC_ALL: srcEnv.LC_ALL ?? 'C.UTF-8',
      TERM: srcEnv.TERM ?? 'dumb',
      TMPDIR: throwawayHome,
      TEMP: throwawayHome,
      TMP: throwawayHome,
      HOME: throwawayHome,
      GIT_TERMINAL_PROMPT: '0',
    };
    const isBun = /^bun(?:\.exe)?$/i.test(path.basename(params.command));
    const finalArgs = isBun ? [...bunIsolationArgs(), ...params.args] : [...params.args];
    const res = spawnSync(params.command, finalArgs, {
      cwd: params.cwd,
      encoding: 'utf8',
      timeout: params.timeoutMs ?? 60_000,
      maxBuffer: GIT_MAX_BUFFER,
      env: scrubbedEnv,
    });
    if (res.error || res.status !== 0) {
      return { ok: false, code: 'COMMAND_FAILED', detail: (res.stderr ?? res.error?.message ?? 'nonzero_exit').toString().trim() };
    }
    return { ok: true, stdout: (res.stdout ?? '').toString(), stderr: (res.stderr ?? '').toString(), status: res.status ?? 0 };
  } finally {
    fs.rmSync(throwawayHome, { recursive: true, force: true });
  }
}
