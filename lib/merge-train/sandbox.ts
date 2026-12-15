/**
 * Read-only bare-sandbox git merge-tree simulator, .gitattributes fail-closed
 * probe (-merge / binary / custom merge drivers via git check-attr --source=<rev>
 * merge binary -z --stdin), workflow/environment SHA-256 pinner,
 * .gstack/ship-policy.json HistoryPolicy reconciler, and consent-gated command runner.
 *
 * Guarantees zero mutations to the source repository refs or working tree.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../bun-isolation';
import { spawnSync } from '../spawn-sync';
import { computeSha256Hex } from './crypto';
import type { HistoryPolicy, MergeMethod } from './types';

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
  readonly noMergePaths: readonly string[];
  readonly binaryPaths: readonly string[];
  readonly customMergeDriverPaths: readonly CustomMergeDriverHit[];
  readonly checkedPaths: readonly string[];
  readonly failClosedPaths: readonly string[];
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

function runGit(
  cwd: string,
  args: readonly string[],
  opts: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly status: number } {
  const res = spawnSync('git', [...args], {
    cwd,
    env: opts.env ?? { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    input: opts.input,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
  });
  return {
    ok: res.status === 0 && !res.error,
    stdout: (res.stdout ?? '').toString(),
    stderr: (res.stderr ?? '').toString(),
    status: res.status ?? 1,
  };
}

function resolveGitObjectsDir(repoDir: string): string | null {
  const r = runGit(repoDir, ['rev-parse', '--git-path', 'objects']);
  if (!r.ok) return null;
  const p = r.stdout.trim();
  return path.isAbsolute(p) ? p : path.resolve(repoDir, p);
}

/** Parses NUL-delimited output from git check-attr -z (triplets: path, attr, value). */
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
 * Probes .gitattributes on a target revision for -merge (merge: unset),
 * binary (binary: set), and custom merge drivers (merge: <driver>) using
 * read-only git check-attr --source=<rev> merge binary -z --stdin.
 */
export function probeGitAttributes(
  repoDir: string,
  rev: string,
  paths: readonly string[],
): GitAttributesProbe {
  const uniquePaths = [...new Set(paths.filter(Boolean))];
  if (uniquePaths.length === 0) {
    return { noMergePaths: [], binaryPaths: [], customMergeDriverPaths: [], checkedPaths: [], failClosedPaths: [] };
  }
  const stdinPayload = `${uniquePaths.join('\0')}\0`;
  let r = runGit(repoDir, ['check-attr', `--source=${rev}`, 'merge', 'binary', '-z', '--stdin'], { input: stdinPayload });
  if (!r.ok) {
    r = runGit(repoDir, ['check-attr', 'merge', 'binary', '-z', '--stdin'], { input: stdinPayload });
  }
  if (!r.ok) {
    return {
      noMergePaths: [],
      binaryPaths: [],
      customMergeDriverPaths: [],
      checkedPaths: uniquePaths,
      failClosedPaths: uniquePaths.sort(),
    };
  }
  return parseCheckAttrZ(r.stdout, uniquePaths);
}

function diffChangedPaths(gitDir: string, fromSha: string, toSha: string): readonly string[] {
  const r = runGit(gitDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', fromSha, toSha]);
  if (!r.ok) return [];
  return r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/**
 * Computes a real git merge-tree --write-tree and sandbox-local commit-tree
 * inside a fresh bare temporary repository using read-only alternates.
 *
 * Enforces the 3-layer .gitattributes fail-closed guard BEFORE trusting
 * bare-sandbox merge-tree exit 0 (git 2.56.1 ignores worktree .gitattributes
 * inside bare repositories when core.attributesFile=/dev/null):
 * 1. Any nested or root .gitattributes edit fails closed to serial.
 * 2. Overlapping paths between prHead and (activePrefixPaths U diff(merge-base, base))
 *    are probed via git check-attr --source=<baseSha> merge binary -z --stdin.
 * 3. Any -merge (unset), binary (set), or custom merge driver fails closed immediately.
 */
export function simulateBareSandboxMerge(params: {
  readonly repoDir: string;
  readonly baseRef: string;
  readonly prHeadRef: string;
  readonly mergeMethod: MergeMethod;
  readonly activePrefixPaths?: readonly string[];
}): BareMergeResult {
  const objectsDir = resolveGitObjectsDir(params.repoDir);
  if (!objectsDir) {
    return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], detail: 'unable_to_resolve_git_objects' };
  }
  const baseRes = runGit(params.repoDir, ['rev-parse', '--verify', `${params.baseRef}^{commit}`]);
  const headRes = runGit(params.repoDir, ['rev-parse', '--verify', `${params.prHeadRef}^{commit}`]);
  if (!baseRes.ok || !headRes.ok) {
    return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], detail: `ref_not_found: base=${baseRes.ok} head=${headRes.ok}` };
  }
  const baseSha = baseRes.stdout.trim();
  const headSha = headRes.stdout.trim();

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-merge-train-bare-'));
  try {
    const init = runGit(sandboxDir, ['init', '--bare', '--quiet']);
    if (!init.ok) {
      return { ok: false, treeSha: null, commitSha: null, conflictFiles: [], detail: `bare_init_failed:${init.stderr.trim()}` };
    }
    fs.writeFileSync(path.join(sandboxDir, 'objects', 'info', 'alternates'), `${objectsDir}\n`, 'utf8');

    const mbRes = runGit(sandboxDir, ['merge-base', baseSha, headSha]);
    if (mbRes.ok) {
      const mbSha = mbRes.stdout.trim();
      const headTouched = diffChangedPaths(sandboxDir, mbSha, headSha);
      const attrEdit = headTouched.find((p) => p === '.gitattributes' || p.endsWith('/.gitattributes'));
      if (attrEdit) {
        return {
          ok: false,
          treeSha: null,
          commitSha: null,
          conflictFiles: [attrEdit],
          failClosedReason: `gitattributes_edit_serial:${attrEdit}`,
          detail: `fail_closed: candidate edits ${attrEdit}`,
        };
      }
      const baseTouched = new Set([...diffChangedPaths(sandboxDir, mbSha, baseSha), ...(params.activePrefixPaths ?? [])]);
      const overlapPaths = headTouched.filter((p) => baseTouched.has(p));
      if (overlapPaths.length > 0) {
        const probe = probeGitAttributes(sandboxDir, baseSha, overlapPaths);
        if (probe.failClosedPaths.length > 0) {
          const hit = probe.failClosedPaths[0];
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
    }

    const mt = runGit(sandboxDir, ['-c', 'core.attributesFile=/dev/null', 'merge-tree', '--write-tree', '--name-only', baseSha, headSha]);
    const lines = mt.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const treeSha = lines[0] && /^[0-9a-f]{40}$/i.test(lines[0]) ? lines[0].toLowerCase() : null;
    if (!mt.ok || !treeSha) {
      const conflicts = lines.slice(treeSha ? 1 : 0).filter((l) => !l.startsWith('CONFLICT'));
      return {
        ok: false,
        treeSha,
        commitSha: null,
        conflictFiles: conflicts,
        detail: `merge_conflict:${conflicts.join(',') || mt.stderr.trim() || 'merge-tree_nonzero'}`,
      };
    }

    const commitArgs =
      params.mergeMethod === 'merge'
        ? ['commit-tree', treeSha, '-p', baseSha, '-p', headSha, '-m', 'speculative shadow merge']
        : ['commit-tree', treeSha, '-p', baseSha, '-m', 'speculative shadow squash'];

    const commitEnv: NodeJS.ProcessEnv = {
      ...process.env,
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
      return { ok: false, treeSha, commitSha: null, conflictFiles: [], detail: `commit_tree_failed:${ct.stderr.trim()}` };
    }
    return {
      ok: true,
      treeSha,
      commitSha: ct.stdout.trim().toLowerCase(),
      conflictFiles: [],
      detail: 'clean_bare_merge_tree',
    };
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
}

/** Computes deterministic SHA-256 over the workflow & policy tree entries at <rev>. */
export function computeWorkflowTreeDigest(
  repoDir: string,
  rev: string,
  extraPaths: readonly string[] = [],
): { readonly digest: string; readonly matchedPaths: readonly string[] } {
  const targets = [
    '.github/workflows',
    '.gstack/ship-policy.json',
    '.gstack/pregate.json',
    '.gitattributes',
    ...extraPaths,
  ];
  const r = runGit(repoDir, ['ls-tree', '-r', rev, '--', ...targets]);
  const entries = r.ok ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort() : [];
  const matchedPaths = entries.map((line) => line.split('\t')[1] ?? '').filter(Boolean);
  return { digest: computeSha256Hex(`wf-tree::${rev}::${entries.join('\n')}`), matchedPaths };
}

/** Reads .gstack/ship-policy.json from <rev> (or disk) and extracts HistoryPolicy. */
export function readShipPolicyHistory(
  repoDir: string,
  rev?: string,
): { readonly found: boolean; readonly history: HistoryPolicy | null; readonly raw?: Record<string, unknown> } {
  let text: string | null = null;
  if (rev) {
    const r = runGit(repoDir, ['show', `${rev}:.gstack/ship-policy.json`]);
    if (r.ok) text = r.stdout;
  } else {
    const p = path.join(repoDir, '.gstack', 'ship-policy.json');
    if (fs.existsSync(p)) text = fs.readFileSync(p, 'utf8');
  }
  if (!text) return { found: false, history: null };
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const hist = parsed.history;
    if (hist === 'merge-only' || hist === 'squash-ok' || hist === 'no-rewrite' || hist === 'squash') {
      return { found: true, history: hist, raw: parsed };
    }
    return { found: true, history: null, raw: parsed };
  } catch {
    return { found: false, history: null };
  }
}

/**
 * Reconciles .gstack/ship-policy.json HistoryPolicy against requested merge method,
 * matching lib/squash-message.ts landMethod():
 * - 'merge-only' -> 'merge'
 * - 'no-rewrite' | 'squash-ok' | 'squash' -> 'squash'
 */
export function reconcileMergeMethodWithPolicy(params: {
  readonly requestedMethod: MergeMethod;
  readonly policyHistory: HistoryPolicy | null;
  readonly allowOverride: boolean;
}): ShipPolicyMethodCheck {
  if (!params.policyHistory) {
    return {
      ok: true,
      policyHistory: null,
      expectedMethod: null,
      requestedMethod: params.requestedMethod,
      reconciled: true,
      reason: 'no_ship_policy_history_found',
    };
  }
  const expectedMethod: MergeMethod = params.policyHistory === 'merge-only' ? 'merge' : 'squash';
  if (expectedMethod === params.requestedMethod) {
    return {
      ok: true,
      policyHistory: params.policyHistory,
      expectedMethod,
      requestedMethod: params.requestedMethod,
      reconciled: true,
      reason: `policy_${params.policyHistory}_matches_${expectedMethod}`,
    };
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

/** Runs an external repo command only when --allow-repo-commands was explicitly passed. */
export function executeGuardedRepoCommand(params: {
  readonly allowRepoCommands: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
}):
  | { readonly ok: true; readonly stdout: string; readonly stderr: string; readonly status: number }
  | { readonly ok: false; readonly code: 'REPO_COMMANDS_NOT_ALLOWED' | 'COMMAND_FAILED'; readonly detail: string } {
  if (!params.allowRepoCommands) {
    return {
      ok: false,
      code: 'REPO_COMMANDS_NOT_ALLOWED',
      detail: 'repo command execution requires explicit --allow-repo-commands opt-in',
    };
  }
  const finalArgs =
    path.basename(params.command) === 'bun'
      ? [...bunIsolationArgs(), ...params.args]
      : [...params.args];
  const res = spawnSync(params.command, finalArgs, {
    cwd: params.cwd,
    encoding: 'utf8',
    timeout: params.timeoutMs ?? 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      code: 'COMMAND_FAILED',
      detail: (res.stderr ?? res.error?.message ?? 'nonzero_exit').toString().trim(),
    };
  }
  return {
    ok: true,
    stdout: (res.stdout ?? '').toString(),
    stderr: (res.stderr ?? '').toString(),
    status: res.status ?? 0,
  };
}
