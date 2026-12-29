/**
 * Optional repository-supplied `edges_cmd` hook: executes the repo's own dependency
 * extractor in isolated worktrees and parses its directed JSONL edge stream without
 * embedding any language, compiler, or repository knowledge in gstack.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expandSpecEnv } from './cmd-vars';
import {
  assertAdapterSucceeded,
  assertRepoCommandsAllowed,
  assertSafeCandidateCiEvent,
  registerCleanupHook,
  runAdapterCommand,
} from './exec';
import { createPrivateWorktree, runGit } from './git';
import {
  PortError,
  type CommandSpec,
  type GitDiffEntry,
  type LineCountMode,
  type LoadedPortConfig,
  type PlanResult,
  type PortEdgeEndpoint,
  type PortEdgeKind,
  type PortEdgeRecord,
  type SliceSpec,
} from './types';

const EDGE_KINDS = new Set<PortEdgeKind>(['type', 'value', 'implements', 'import', 'removes', 'co_land', 'order']);
const CMD_SPEC_KEYS = new Set(['argv', 'cwd', 'timeout_ms', 'env', 'bun_config']);
const ENDPOINT_KEYS = new Set(['path', 'line', 'end_line', 'member', 'side']);
const EDGE_KEYS = new Set(['from', 'to', 'kind', 'side', 'bidirectional']);

function normalizeRepoPath(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new PortError('PORT_ADAPTER_FAILED', label + ' must be a non-empty string path');
  }
  const clean = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean || clean.includes('\0') || clean.startsWith('/') || clean.split('/').includes('..')) {
    throw new PortError('PORT_ADAPTER_FAILED', label + ' must be a safe repo-relative path (got ' + JSON.stringify(raw.slice(0, 120)) + ')');
  }
  return clean;
}

function parseEndpoint(raw: unknown, label: string): PortEdgeEndpoint {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PortError('PORT_ADAPTER_FAILED', label + ' must be an object with at least "path"');
  }
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (!ENDPOINT_KEYS.has(k)) throw new PortError('PORT_ADAPTER_FAILED', label + ' has unknown field "' + k + '"');
  }
  const out: PortEdgeEndpoint = { path: normalizeRepoPath(rec.path, label + '.path') };
  if (rec.line !== undefined) {
    if (typeof rec.line !== 'number' || !Number.isSafeInteger(rec.line) || rec.line < 1) {
      throw new PortError('PORT_ADAPTER_FAILED', label + '.line must be a positive integer');
    }
    out.line = rec.line;
  }
  if (rec.end_line !== undefined) {
    if (typeof rec.end_line !== 'number' || !Number.isSafeInteger(rec.end_line) || rec.end_line < 1) {
      throw new PortError('PORT_ADAPTER_FAILED', label + '.end_line must be a positive integer');
    }
    if (out.line !== undefined && rec.end_line < out.line) {
      throw new PortError('PORT_ADAPTER_FAILED', label + '.end_line must be >= line');
    }
    out.end_line = rec.end_line;
  }
  if (rec.member !== undefined) {
    if (typeof rec.member !== 'string' || rec.member.trim() === '') {
      throw new PortError('PORT_ADAPTER_FAILED', label + '.member must be a non-empty string');
    }
    out.member = rec.member;
  }
  if (rec.side !== undefined) {
    if (rec.side !== 'trunk' && rec.side !== 'base') {
      throw new PortError('PORT_ADAPTER_FAILED', label + '.side must be "trunk" or "base"');
    }
    out.side = rec.side;
  }
  return out;
}

/** Parses strict JSONL edge output from `edges_cmd`. Direction: `from` depends on `to` (`to` lands before or with `from`). */
export function parseEdgesJsonl(raw: string, source = 'commands.edges_cmd'): PortEdgeRecord[] {
  const out: PortEdgeRecord[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new PortError('PORT_ADAPTER_FAILED', source + ' line ' + (i + 1) + ' is not valid JSON: ' + (err as Error).message);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PortError('PORT_ADAPTER_FAILED', source + ' line ' + (i + 1) + ' must be a JSON object');
    }
    const rec = parsed as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (!EDGE_KEYS.has(k)) throw new PortError('PORT_ADAPTER_FAILED', source + ' line ' + (i + 1) + ' has unknown field "' + k + '"');
    }
    const from = parseEndpoint(rec.from, source + ' line ' + (i + 1) + '.from');
    const to = parseEndpoint(rec.to, source + ' line ' + (i + 1) + '.to');
    let kind: PortEdgeKind = 'value';
    if (rec.kind !== undefined) {
      if (typeof rec.kind !== 'string' || !EDGE_KINDS.has(rec.kind as PortEdgeKind)) {
        throw new PortError('PORT_ADAPTER_FAILED', source + ' line ' + (i + 1) + '.kind must be one of ' + [...EDGE_KINDS].join(', '));
      }
      kind = rec.kind as PortEdgeKind;
    }
    let side: 'trunk' | 'base' | undefined;
    if (rec.side !== undefined) {
      if (rec.side !== 'trunk' && rec.side !== 'base') {
        throw new PortError('PORT_ADAPTER_FAILED', source + ' line ' + (i + 1) + '.side must be "trunk" or "base"');
      }
      side = rec.side;
    }
    if (rec.bidirectional !== undefined && typeof rec.bidirectional !== 'boolean') {
      throw new PortError('PORT_ADAPTER_FAILED', source + ' line ' + (i + 1) + '.bidirectional must be a boolean');
    }
    out.push({
      from,
      to,
      kind,
      ...(side ? { side } : {}),
      ...(rec.bidirectional === true || kind === 'co_land' ? { bidirectional: true } : {}),
    });
  }
  return out;
}

/** Parses `--edges-cmd` CLI input into a shell-free CommandSpec. Accepts a JSON argv array, a JSON CommandSpec object, or a single executable path. */
export function parseEdgesCmdFlag(raw: string): CommandSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw new PortError('PORT_USAGE', '--edges-cmd requires a command specification');
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new PortError('PORT_USAGE', '--edges-cmd JSON array is invalid: ' + (err as Error).message);
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new PortError('PORT_USAGE', '--edges-cmd JSON array must contain one or more non-empty strings');
    }
    return { argv: parsed as string[] };
  }
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new PortError('PORT_USAGE', '--edges-cmd JSON object is invalid: ' + (err as Error).message);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PortError('PORT_USAGE', '--edges-cmd must be a JSON CommandSpec object');
    }
    const obj = parsed as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (!CMD_SPEC_KEYS.has(k)) throw new PortError('PORT_USAGE', '--edges-cmd unknown key "' + k + '"');
    }
    if (!Array.isArray(obj.argv) || obj.argv.length === 0 || obj.argv.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new PortError('PORT_USAGE', '--edges-cmd.argv must be a non-empty string array');
    }
    const spec: CommandSpec = { argv: obj.argv as string[] };
    if (obj.cwd !== undefined) {
      if (typeof obj.cwd !== 'string' || !obj.cwd.trim() || path.isAbsolute(obj.cwd) || obj.cwd.split('/').includes('..')) {
        throw new PortError('PORT_USAGE', '--edges-cmd.cwd must be a safe repo-relative path');
      }
      spec.cwd = obj.cwd;
    }
    if (obj.timeout_ms !== undefined) {
      if (typeof obj.timeout_ms !== 'number' || !Number.isInteger(obj.timeout_ms) || obj.timeout_ms < 1 || obj.timeout_ms > 86_400_000) {
        throw new PortError('PORT_USAGE', '--edges-cmd.timeout_ms must be a positive integer <= 86400000');
      }
      spec.timeout_ms = obj.timeout_ms;
    }
    if (obj.env !== undefined) {
      if (!obj.env || typeof obj.env !== 'object' || Array.isArray(obj.env)) {
        throw new PortError('PORT_USAGE', '--edges-cmd.env must be a string map');
      }
      const envOut: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
        if (typeof v !== 'string') throw new PortError('PORT_USAGE', '--edges-cmd.env.' + k + ' must be a string');
        envOut[k] = v;
      }
      spec.env = envOut;
    }
    if (obj.bun_config !== undefined) {
      if (typeof obj.bun_config !== 'string' || !obj.bun_config.trim()) {
        throw new PortError('PORT_USAGE', '--edges-cmd.bun_config must be a non-empty string');
      }
      spec.bun_config = obj.bun_config;
    }
    return spec;
  }
  if (/\s/.test(trimmed)) {
    throw new PortError(
      'PORT_USAGE',
      '--edges-cmd does not split shell strings; pass a single executable path or a JSON argv array like \'["./scripts/edges.sh","--strict"]\'',
    );
  }
  return { argv: [trimmed] };
}

export interface RunEdgesCmdOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  spec: CommandSpec;
  specFromCli?: boolean;
  mergeBase: string;
  trunkSha: string;
  fromTree: string;
  diffEntries: readonly GitDiffEntry[];
  /** Optional already-prepared base worktree checked out at `fromTree` (reused during plan --verify). */
  baseWorktreeDir?: string;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
  log?: (line: string) => void;
}

export interface RunEdgesCmdResult {
  edges: PortEdgeRecord[];
  durationMs: number;
}

async function runSetupIfConfigured(
  spec: CommandSpec | undefined,
  cwd: string,
  label: string,
  tmp: string,
  opts: RunEdgesCmdOpts,
): Promise<void> {
  if (!spec) return;
  const vars = { worktree: cwd, slice: label, tmp };
  const res = await runAdapterCommand({
    name: 'commands.setup_cmd',
    spec,
    cwd,
    allowRepoCommands: opts.allowRepoCommands,
    configProvenance: opts.loaded.trust === 'base' ? 'base' : 'candidate',
    vars,
    extraEnv: expandSpecEnv(spec, vars),
    envPassthrough: opts.loaded.config.commands?.env_passthrough,
    timeoutMs: opts.loaded.config.commands?.timeout_ms,
    maxOutputBytes: opts.maxOutputBytes,
  });
  assertAdapterSucceeded('commands.setup_cmd', res, opts.maxOutputBytes);
}

/**
 * Runs the repository's `edges_cmd` with clean isolated base and trunk worktrees, returning
 * the validated exact directed edges. Never runs without explicit `--allow-repo-commands`.
 */
export async function runEdgesCmd(opts: RunEdgesCmdOpts): Promise<RunEdgesCmdResult> {
  const provenance = opts.specFromCli || opts.loaded.trust !== 'base' ? 'candidate' : 'base';
  assertRepoCommandsAllowed('commands.edges_cmd', opts.spec, opts.allowRepoCommands, provenance);
  assertSafeCandidateCiEvent();
  const wtParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-edges-wt-')));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-edges-tmp-')));
  const trunkHandle = createPrivateWorktree(opts.repoRoot, wtParent, opts.trunkSha, 'plan-edges');
  const unhookTrunk = registerCleanupHook(trunkHandle.cleanup);
  let baseHandle: ReturnType<typeof createPrivateWorktree> | null = null;
  let unhookBase: (() => void) | null = null;
  try {
    let baseDir = opts.baseWorktreeDir;
    if (!baseDir) {
      baseHandle = createPrivateWorktree(opts.repoRoot, wtParent, opts.mergeBase, 'plan-edges');
      unhookBase = registerCleanupHook(baseHandle.cleanup);
      baseDir = baseHandle.worktreeDir;
      const baseTree = runGit(baseDir, ['rev-parse', opts.mergeBase + '^{tree}'], { timeout: 60_000 }).stdout.trim();
      if (opts.fromTree && opts.fromTree !== baseTree) {
        const reset = runGit(baseDir, ['-c', 'core.hooksPath=' + path.join(path.dirname(baseDir), 'no-hooks'), 'read-tree', '--reset', '-u', opts.fromTree], { timeout: 300_000 });
        if (!reset.ok) throw new PortError('PORT_ADAPTER_FAILED', 'could not prepare base worktree for edges_cmd: ' + reset.stderr.trim().slice(0, 300));
      }
      await runSetupIfConfigured(opts.loaded.config.commands?.setup_cmd, baseDir, 'edges-base', tmp, opts);
    }
    await runSetupIfConfigured(opts.loaded.config.commands?.setup_cmd, trunkHandle.worktreeDir, 'edges-trunk', tmp, opts);

    const changedPaths = [...new Set(opts.diffEntries.flatMap((e) => (e.oldPath && e.oldPath !== e.path ? [e.path, e.oldPath] : [e.path])))].sort();
    const changedFilesTxt = path.join(tmp, 'changed-files.txt');
    const changedFilesJson = path.join(tmp, 'changed-files.json');
    fs.writeFileSync(changedFilesTxt, changedPaths.join('\n') + (changedPaths.length > 0 ? '\n' : ''), { mode: 0o600 });
    fs.writeFileSync(
      changedFilesJson,
      JSON.stringify({
        merge_base: opts.mergeBase,
        trunk_sha: opts.trunkSha,
        from_tree: opts.fromTree,
        files: opts.diffEntries.map((e) => ({ path: e.path, status: e.status, ...(e.oldPath ? { old_path: e.oldPath } : {}) })),
      }) + '\n',
      { mode: 0o600 },
    );

    const mergeBaseTree = runGit(opts.repoRoot, ['rev-parse', opts.mergeBase + '^{tree}'], { timeout: 60_000 }).stdout.trim();
    const effectiveBase = opts.fromTree && opts.fromTree !== mergeBaseTree ? opts.fromTree : opts.mergeBase;
    const vars: Record<string, string> = {
      worktree: trunkHandle.worktreeDir,
      trunk_worktree: trunkHandle.worktreeDir,
      base_worktree: baseDir,
      base: effectiveBase,
      merge_base: opts.mergeBase,
      from_tree: opts.fromTree,
      trunk: opts.trunkSha,
      changed_files: changedFilesTxt,
      changed_files_json: changedFilesJson,
      tmp,
    };
    const extraEnv: Record<string, string> = {
      ...expandSpecEnv(opts.spec, vars),
      GSTACK_PORT_WORKTREE: trunkHandle.worktreeDir,
      GSTACK_PORT_BASE_WORKTREE: baseDir,
      GSTACK_PORT_TRUNK_WORKTREE: trunkHandle.worktreeDir,
      GSTACK_PORT_BASE: effectiveBase,
      GSTACK_PORT_MERGE_BASE: opts.mergeBase,
      GSTACK_PORT_FROM_TREE: opts.fromTree,
      GSTACK_PORT_TRUNK: opts.trunkSha,
      GSTACK_PORT_CHANGED_FILES: changedFilesTxt,
      GSTACK_PORT_CHANGED_FILES_JSON: changedFilesJson,
      GSTACK_PORT_TMP: tmp,
    };

    const res = await runAdapterCommand({
      name: 'commands.edges_cmd',
      spec: opts.spec,
      cwd: trunkHandle.worktreeDir,
      allowRepoCommands: true,
      configProvenance: opts.specFromCli || opts.loaded.trust !== 'base' ? 'candidate' : 'base',
      vars,
      extraEnv,
      envPassthrough: opts.loaded.config.commands?.env_passthrough,
      timeoutMs: opts.loaded.config.commands?.timeout_ms,
      maxOutputBytes: opts.maxOutputBytes,
    });
    assertAdapterSucceeded('commands.edges_cmd', res, opts.maxOutputBytes);
    const edges = parseEdgesJsonl(res.stdoutRaw.toString('utf8'), 'commands.edges_cmd');
    opts.log?.('edges: commands.edges_cmd returned ' + edges.length + ' exact edge(s) in ' + res.durationMs + 'ms');
    return { edges, durationMs: res.durationMs };
  } finally {
    unhookBase?.();
    baseHandle?.cleanup();
    unhookTrunk();
    trunkHandle.cleanup();
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Builds the minimal inventory seed plan passed to `planWithEdgesCmd`, skipping static heuristic splitting. */
export function buildEdgesSeedPlan(
  diffEntries: readonly GitDiffEntry[],
  meta: {
    mergeBase: string;
    trunkSha: string;
    baseIsAnc: boolean;
    lineMode: LineCountMode;
    cap: number;
    totalSourceLines: number;
    totalExcludedLines: number;
    uncountableSources: string[];
    cutMode: SliceSpec['cut_mode'];
  },
): PlanResult {
  const inventorySlice: SliceSpec = {
    index: 1,
    id: 'slice-01',
    members: ['edges'],
    files: diffEntries.filter((e) => e.status !== 'D').map((e) => e.path).sort(),
    deleted_files: diffEntries
      .flatMap((e) => (e.status === 'D' ? [e.path] : e.status.startsWith('R') && e.oldPath && e.oldPath !== e.path ? [e.oldPath] : []))
      .sort(),
    source_lines: meta.totalSourceLines,
    excluded_lines: meta.totalExcludedLines,
    strict: false,
    strict_reasons: [],
    depends_on_slices: [],
    parity_files: [],
    cut_mode: meta.cutMode,
    cut_commands: [],
    verification: 'unverified',
    ready_to_cut: false,
  };
  return {
    plan_status: 'draft',
    merge_base: meta.mergeBase,
    trunk_sha: meta.trunkSha,
    base_is_ancestor_of_trunk: meta.baseIsAnc,
    line_count_mode: meta.lineMode,
    cap_source_lines: meta.cap,
    dep_order: 'full',
    total_source_lines: meta.totalSourceLines,
    total_excluded_lines: meta.totalExcludedLines,
    slices: diffEntries.length > 0 ? [inventorySlice] : [],
    oversized_units: [],
    oversized_sccs: [],
    missing_parity_slices: [],
    uncountable_sources: [...meta.uncountableSources].sort(),
  };
}
