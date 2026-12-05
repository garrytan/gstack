import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import {
  SafeReportRootError,
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
} from '../safe-report-root';
import {
  diffNumstatAndRaw,
  isAncestor,
  isShallowRepo,
  listMergeBases,
  readBaseBlob,
  revParse,
  revParseOptional,
  runGit,
  symbolicRefShort,
  validateGlobPattern,
} from './git';
import {
  DEFAULT_LIMITS,
  HARD_MAX_OUTPUT_BYTES,
  KNOWN_FUTURE_KEYS,
  MAX_CONFIG_BYTES,
  PORT_SCHEMA_VERSION,
  PortError,
  type CiParityConfig,
  type CommandSpec,
  type LoadedPortConfig,
  type MemberMapEntry,
  type PortAuditConfig,
  type PortCommandsConfig,
  type PortConfig,
  type PortGapsConfig,
  type PortLimitsConfig,
  type PortParityConfig,
  type PortPathsConfig,
  type PortTrustMode,
  type ResolvedLimits,
} from './types';

export { getPortJsonSchema } from './schema';
export const DEFAULT_CONFIG_REL_PATH = '.gstack/port.json';

const TOP_KEYS = new Set([
  'schema_version', 'base_branch', 'trunk_branch', 'paths', 'limits', 'arms',
  'ci_parity', 'member_map', 'member_map_file', 'commands', 'audit', 'parity', 'gaps',
]);
const PATHS_KEYS = new Set([
  'port_paths', 'port_named_globs', 'shared_paths', 'test_globs',
  'fixture_globs', 'lockfile_globs', 'strict_globs', 'binary_source_allow_globs',
]);
const LIMITS_KEYS = new Set([
  'cap_source_lines', 'line_count_mode', 'max_open_slices', 'gap_warn_slices', 'sync_hours', 'ref_stale_hours',
]);
const ARMS_KEYS = new Set(['reference_arm', 'port_arms']);
const CI_PARITY_KEYS = new Set(['globs', 'require_per_slice', 'workflow_globs']);
const MEMBER_KEYS = new Set(['id', 'paths', 'depends_on', 'parity_files', 'strict', 'description']);
const COMMANDS_KEYS = new Set([
  'setup_cmd', 'build_cmd', 'deps_cmd', 'parity_test_cmd', 'gap_cmd',
  'mutants_cmd', 'env_passthrough', 'max_output_bytes', 'timeout_ms', 'build_cache_env',
]);
const CMD_SPEC_KEYS = new Set(['argv', 'cwd', 'timeout_ms', 'env', 'bun_config']);
const AUDIT_KEYS = new Set(['mutants_file', 'timeout_ms', 'build_cache_env', 'arm_env_var']);
const PARITY_KEYS = new Set(['arm_cmd', 'cases_file', 'line_endings', 'expiry_warn_days', 'refusal_pattern', 'tolerances']);
const GAPS_KEYS = new Set(['baseline_file', 'accept_new_rows', 'accept_known_gap_rows', 'accept_label']);

export function getGstackVersion(): string {
  try {
    const vPath = path.resolve(import.meta.dir, '../../VERSION');
    if (fs.existsSync(vPath)) return fs.readFileSync(vPath, 'utf8').trim() || 'unknown';
  } catch {
    // Fallback below.
  }
  return 'unknown';
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function cfgInvalid(pointer: string, message: string, source: string): never {
  const version = getGstackVersion();
  throw new PortError(
    'PORT_CONFIG_INVALID',
    `${pointer}: ${message} (source=${source}, gstack=${version})`,
  );
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  basePointer: string,
  source: string,
): void {
  const version = getGstackVersion();
  for (const key of Object.keys(obj)) {
    if (allowed.has(key)) continue;
    const pointer = basePointer ? `${basePointer}/${key}` : `/${key}`;
    const future = KNOWN_FUTURE_KEYS[key];
    if (future) {
      throw new PortError(
        'PORT_CONFIG_INVALID',
        `${pointer}: unknown key "${key}" requires gstack >= ${future.minVersion}; run /gstack-upgrade (${future.note}; source=${source}, gstack=${version})`,
      );
    }
    throw new PortError(
      'PORT_CONFIG_INVALID',
      `${pointer}: unknown key "${key}" (source=${source}, gstack=${version})`,
    );
  }
}

function asObject(val: unknown, pointer: string, source: string): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    cfgInvalid(pointer, 'must be an object', source);
  }
  return val as Record<string, unknown>;
}

function asNonEmptyString(val: unknown, pointer: string, source: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    cfgInvalid(pointer, 'must be a non-empty string', source);
  }
  return val.trim();
}

function asStringArray(val: unknown, pointer: string, source: string, requireNonEmpty = false): string[] {
  if (!Array.isArray(val) || !val.every((v) => typeof v === 'string' && v.trim().length > 0)) {
    cfgInvalid(pointer, 'must be an array of non-empty strings', source);
  }
  if (requireNonEmpty && val.length === 0) {
    cfgInvalid(pointer, 'must contain at least one entry', source);
  }
  return val.map((v) => v.trim());
}

function asPosInt(val: unknown, pointer: string, source: string, max?: number): number {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    cfgInvalid(pointer, 'must be a positive integer', source);
  }
  if (max !== undefined && val > max) {
    cfgInvalid(pointer, `must be <= ${max}`, source);
  }
  return val;
}

function asStringRecord(val: unknown, pointer: string, source: string): Record<string, string> {
  const obj = asObject(val, pointer, source);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') cfgInvalid(`${pointer}/${k}`, 'must be a string', source);
    out[k] = v;
  }
  return out;
}

function validateCommandSpec(val: unknown, pointer: string, source: string): CommandSpec {
  const obj = asObject(val, pointer, source);
  assertAllowedKeys(obj, CMD_SPEC_KEYS, pointer, source);
  const spec: CommandSpec = {
    argv: asStringArray(obj.argv, `${pointer}/argv`, source, true),
  };
  if (obj.cwd !== undefined) spec.cwd = asNonEmptyString(obj.cwd, `${pointer}/cwd`, source);
  if (obj.timeout_ms !== undefined) spec.timeout_ms = asPosInt(obj.timeout_ms, `${pointer}/timeout_ms`, source, 86_400_000);
  if (obj.env !== undefined) spec.env = asStringRecord(obj.env, `${pointer}/env`, source);
  if (obj.bun_config !== undefined) spec.bun_config = asNonEmptyString(obj.bun_config, `${pointer}/bun_config`, source);
  return spec;
}

export function validateMemberMap(raw: unknown, pointer: string, source: string): MemberMapEntry[] {
  if (!Array.isArray(raw)) cfgInvalid(pointer, 'must be an array of member objects', source);
  const seen = new Set<string>();
  const out: MemberMapEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const p = `${pointer}/${i}`;
    const obj = asObject(raw[i], p, source);
    assertAllowedKeys(obj, MEMBER_KEYS, p, source);
    const id = asNonEmptyString(obj.id, `${p}/id`, source);
    if (seen.has(id)) cfgInvalid(`${p}/id`, `duplicate member id "${id}"`, source);
    seen.add(id);
    const entry: MemberMapEntry = {
      id,
      paths: asGlobArray(obj.paths, `${p}/paths`, source, true),
    };
    if (obj.depends_on !== undefined) entry.depends_on = asStringArray(obj.depends_on, `${p}/depends_on`, source);
    if (obj.parity_files !== undefined) entry.parity_files = asStringArray(obj.parity_files, `${p}/parity_files`, source);
    if (obj.strict !== undefined) {
      if (typeof obj.strict !== 'boolean') cfgInvalid(`${p}/strict`, 'must be a boolean', source);
      entry.strict = obj.strict;
    }
    if (obj.description !== undefined) entry.description = asNonEmptyString(obj.description, `${p}/description`, source);
    out.push(entry);
  }
  return out;
}

function asGlobArray(v: unknown, fieldPath: string, source: string, nonEmpty = false): string[] {
  const arr = asStringArray(v, fieldPath, source, nonEmpty);
  for (let i = 0; i < arr.length; i++) {
    const err = validateGlobPattern(arr[i]!);
    if (err) cfgInvalid(`${fieldPath}/${i}`, `invalid glob "${arr[i]}": ${err}`, source);
  }
  return arr;
}

function validatePaths(raw: unknown, source: string): PortPathsConfig {
  const obj = asObject(raw, '/paths', source);
  assertAllowedKeys(obj, PATHS_KEYS, '/paths', source);
  const out: PortPathsConfig = {
    port_paths: asGlobArray(obj.port_paths, '/paths/port_paths', source, true),
  };
  if (obj.port_named_globs !== undefined) out.port_named_globs = asGlobArray(obj.port_named_globs, '/paths/port_named_globs', source);
  if (obj.shared_paths !== undefined) out.shared_paths = asGlobArray(obj.shared_paths, '/paths/shared_paths', source);
  if (obj.test_globs !== undefined) out.test_globs = asGlobArray(obj.test_globs, '/paths/test_globs', source);
  if (obj.fixture_globs !== undefined) out.fixture_globs = asGlobArray(obj.fixture_globs, '/paths/fixture_globs', source);
  if (obj.lockfile_globs !== undefined) out.lockfile_globs = asGlobArray(obj.lockfile_globs, '/paths/lockfile_globs', source);
  if (obj.strict_globs !== undefined) out.strict_globs = asGlobArray(obj.strict_globs, '/paths/strict_globs', source);
  if (obj.binary_source_allow_globs !== undefined) {
    out.binary_source_allow_globs = asGlobArray(obj.binary_source_allow_globs, '/paths/binary_source_allow_globs', source);
  }
  return out;
}

function validateLimits(raw: unknown, source: string): PortLimitsConfig {
  const obj = asObject(raw, '/limits', source);
  assertAllowedKeys(obj, LIMITS_KEYS, '/limits', source);
  const out: PortLimitsConfig = {};
  if (obj.cap_source_lines !== undefined) out.cap_source_lines = asPosInt(obj.cap_source_lines, '/limits/cap_source_lines', source);
  if (obj.line_count_mode !== undefined) {
    if (obj.line_count_mode !== 'changed' && obj.line_count_mode !== 'added') {
      cfgInvalid('/limits/line_count_mode', 'must be "changed" or "added"', source);
    }
    out.line_count_mode = obj.line_count_mode;
  }
  if (obj.max_open_slices !== undefined) out.max_open_slices = asPosInt(obj.max_open_slices, '/limits/max_open_slices', source);
  if (obj.gap_warn_slices !== undefined) out.gap_warn_slices = asPosInt(obj.gap_warn_slices, '/limits/gap_warn_slices', source);
  if (obj.sync_hours !== undefined) {
    if (typeof obj.sync_hours !== 'number' || !Number.isFinite(obj.sync_hours) || obj.sync_hours <= 0) {
      cfgInvalid('/limits/sync_hours', 'must be a positive number', source);
    }
    out.sync_hours = obj.sync_hours;
  }
  if (obj.ref_stale_hours !== undefined) {
    if (typeof obj.ref_stale_hours !== 'number' || !Number.isFinite(obj.ref_stale_hours) || obj.ref_stale_hours <= 0) {
      cfgInvalid('/limits/ref_stale_hours', 'must be a positive number', source);
    }
    out.ref_stale_hours = obj.ref_stale_hours;
  }
  return out;
}

function validateCommands(raw: unknown, source: string): PortCommandsConfig {
  const obj = asObject(raw, '/commands', source);
  assertAllowedKeys(obj, COMMANDS_KEYS, '/commands', source);
  const out: PortCommandsConfig = {};
  if (obj.setup_cmd !== undefined) out.setup_cmd = validateCommandSpec(obj.setup_cmd, '/commands/setup_cmd', source);
  if (obj.build_cmd !== undefined) out.build_cmd = validateCommandSpec(obj.build_cmd, '/commands/build_cmd', source);
  if (obj.deps_cmd !== undefined) out.deps_cmd = validateCommandSpec(obj.deps_cmd, '/commands/deps_cmd', source);
  if (obj.parity_test_cmd !== undefined) out.parity_test_cmd = validateCommandSpec(obj.parity_test_cmd, '/commands/parity_test_cmd', source);
  if (obj.gap_cmd !== undefined) out.gap_cmd = validateCommandSpec(obj.gap_cmd, '/commands/gap_cmd', source);
  if (obj.mutants_cmd !== undefined) out.mutants_cmd = validateCommandSpec(obj.mutants_cmd, '/commands/mutants_cmd', source);
  if (obj.env_passthrough !== undefined) out.env_passthrough = asStringArray(obj.env_passthrough, '/commands/env_passthrough', source);
  if (obj.max_output_bytes !== undefined) out.max_output_bytes = asPosInt(obj.max_output_bytes, '/commands/max_output_bytes', source, HARD_MAX_OUTPUT_BYTES);
  if (obj.timeout_ms !== undefined) out.timeout_ms = asPosInt(obj.timeout_ms, '/commands/timeout_ms', source, 86_400_000);
  if (obj.build_cache_env !== undefined) out.build_cache_env = asStringRecord(obj.build_cache_env, '/commands/build_cache_env', source);
  return out;
}

function validateOptionalSections(obj: Record<string, unknown>, out: PortConfig, source: string): void {
  if (obj.arms !== undefined) {
    const a = asObject(obj.arms, '/arms', source);
    assertAllowedKeys(a, ARMS_KEYS, '/arms', source);
    out.arms = {
      reference_arm: asNonEmptyString(a.reference_arm, '/arms/reference_arm', source),
      port_arms: asStringArray(a.port_arms, '/arms/port_arms', source, true),
    };
  }
  if (obj.ci_parity !== undefined) {
    const cp = asObject(obj.ci_parity, '/ci_parity', source);
    assertAllowedKeys(cp, CI_PARITY_KEYS, '/ci_parity', source);
    const parsed: CiParityConfig = { globs: asGlobArray(cp.globs, '/ci_parity/globs', source, true) };
    if (cp.require_per_slice !== undefined) {
      if (typeof cp.require_per_slice !== 'boolean') cfgInvalid('/ci_parity/require_per_slice', 'must be a boolean', source);
      parsed.require_per_slice = cp.require_per_slice;
    }
    if (cp.workflow_globs !== undefined) parsed.workflow_globs = asGlobArray(cp.workflow_globs, '/ci_parity/workflow_globs', source);
    out.ci_parity = parsed;
  }
  if (obj.audit !== undefined) {
    const au = asObject(obj.audit, '/audit', source);
    assertAllowedKeys(au, AUDIT_KEYS, '/audit', source);
    const parsed: PortAuditConfig = {};
    if (au.mutants_file !== undefined) parsed.mutants_file = asNonEmptyString(au.mutants_file, '/audit/mutants_file', source);
    if (au.timeout_ms !== undefined) parsed.timeout_ms = asPosInt(au.timeout_ms, '/audit/timeout_ms', source, 86_400_000);
    if (au.build_cache_env !== undefined) parsed.build_cache_env = asStringRecord(au.build_cache_env, '/audit/build_cache_env', source);
    if (au.arm_env_var !== undefined) parsed.arm_env_var = asNonEmptyString(au.arm_env_var, '/audit/arm_env_var', source);
    out.audit = parsed;
  }
  if (obj.parity !== undefined) {
    const pa = asObject(obj.parity, '/parity', source);
    assertAllowedKeys(pa, PARITY_KEYS, '/parity', source);
    const parsed: PortParityConfig = {};
    if (pa.arm_cmd !== undefined) parsed.arm_cmd = validateCommandSpec(pa.arm_cmd, '/parity/arm_cmd', source);
    if (pa.cases_file !== undefined) parsed.cases_file = asNonEmptyString(pa.cases_file, '/parity/cases_file', source);
    if (pa.line_endings !== undefined) {
      if (pa.line_endings !== 'exact' && pa.line_endings !== 'lf') cfgInvalid('/parity/line_endings', 'must be "exact" or "lf"', source);
      parsed.line_endings = pa.line_endings;
    }
    if (pa.expiry_warn_days !== undefined) parsed.expiry_warn_days = asPosInt(pa.expiry_warn_days, '/parity/expiry_warn_days', source);
    if (pa.refusal_pattern !== undefined) parsed.refusal_pattern = asNonEmptyString(pa.refusal_pattern, '/parity/refusal_pattern', source);
    if (pa.tolerances !== undefined) {
      if (!Array.isArray(pa.tolerances)) cfgInvalid('/parity/tolerances', 'must be an array', source);
      parsed.tolerances = pa.tolerances;
    }
    out.parity = parsed;
  }
  if (obj.gaps !== undefined) {
    const ga = asObject(obj.gaps, '/gaps', source);
    assertAllowedKeys(ga, GAPS_KEYS, '/gaps', source);
    const parsed: PortGapsConfig = {};
    if (ga.baseline_file !== undefined) parsed.baseline_file = asNonEmptyString(ga.baseline_file, '/gaps/baseline_file', source);
    const policies = new Set(['never', 'label', 'codeowners']);
    if (ga.accept_new_rows !== undefined) {
      if (typeof ga.accept_new_rows !== 'string' || !policies.has(ga.accept_new_rows)) {
        cfgInvalid('/gaps/accept_new_rows', 'must be "never", "label", or "codeowners"', source);
      }
      parsed.accept_new_rows = ga.accept_new_rows as PortGapsConfig['accept_new_rows'];
    }
    if (ga.accept_known_gap_rows !== undefined) {
      if (typeof ga.accept_known_gap_rows !== 'string' || !policies.has(ga.accept_known_gap_rows)) {
        cfgInvalid('/gaps/accept_known_gap_rows', 'must be "never", "label", or "codeowners"', source);
      }
      parsed.accept_known_gap_rows = ga.accept_known_gap_rows as PortGapsConfig['accept_known_gap_rows'];
    }
    if (ga.accept_label !== undefined) parsed.accept_label = asNonEmptyString(ga.accept_label, '/gaps/accept_label', source);
    out.gaps = parsed;
  }
}

export function parseAndValidateConfig(rawText: string, source: string): PortConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    cfgInvalid('/', `invalid JSON: ${(err as Error).message}`, source);
  }
  const obj = asObject(parsed, '/', source);
  assertAllowedKeys(obj, TOP_KEYS, '', source);
  if (obj.schema_version !== PORT_SCHEMA_VERSION) {
    cfgInvalid('/schema_version', `must equal ${PORT_SCHEMA_VERSION}`, source);
  }
  if (obj.member_map !== undefined && obj.member_map_file !== undefined) {
    cfgInvalid('/member_map', 'member_map and member_map_file are mutually exclusive', source);
  }
  const out: PortConfig = {
    schema_version: PORT_SCHEMA_VERSION,
    base_branch: asNonEmptyString(obj.base_branch, '/base_branch', source),
    trunk_branch: asNonEmptyString(obj.trunk_branch, '/trunk_branch', source),
    paths: validatePaths(obj.paths, source),
  };
  if (obj.limits !== undefined) out.limits = validateLimits(obj.limits, source);
  if (obj.member_map !== undefined) out.member_map = validateMemberMap(obj.member_map, '/member_map', source);
  if (obj.member_map_file !== undefined) out.member_map_file = asNonEmptyString(obj.member_map_file, '/member_map_file', source);
  if (obj.commands !== undefined) out.commands = validateCommands(obj.commands, source);
  validateOptionalSections(obj, out, source);
  return out;
}

export function resolveLimits(limits?: PortLimitsConfig): ResolvedLimits {
  return {
    cap_source_lines: limits?.cap_source_lines ?? DEFAULT_LIMITS.cap_source_lines,
    line_count_mode: limits?.line_count_mode ?? DEFAULT_LIMITS.line_count_mode,
    max_open_slices: limits?.max_open_slices ?? DEFAULT_LIMITS.max_open_slices,
    gap_warn_slices: limits?.gap_warn_slices ?? DEFAULT_LIMITS.gap_warn_slices,
    sync_hours: limits?.sync_hours ?? DEFAULT_LIMITS.sync_hours,
    ref_stale_hours: limits?.ref_stale_hours ?? DEFAULT_LIMITS.ref_stale_hours,
  };
}

function readWorktreeConfig(repoRoot: string, configPath?: string): { path: string; text: string } | null {
  let target: string;
  try {
    const safeRoot = assertSafeReportRoot(repoRoot);
    target = configPath
      ? assertOwnedPath(safeRoot, path.isAbsolute(configPath) ? configPath : path.join(safeRoot, configPath))
      : assertOwnedPath(safeRoot, DEFAULT_CONFIG_REL_PATH);
  } catch (err) {
    if (err instanceof SafeReportRootError) {
      throw new PortError('PORT_UNSAFE_PATH', err.message);
    }
    throw new PortError('PORT_UNSAFE_PATH', (err as Error).message);
  }
  if (!fs.existsSync(target)) return null;
  const bounded = readRegularFileBounded(target, MAX_CONFIG_BYTES);
  if (bounded.oversize) {
    throw new PortError('PORT_CONFIG_INVALID', `config file ${target} exceeds ${MAX_CONFIG_BYTES} bytes`);
  }
  return { path: target, text: bounded.data.toString('utf8') };
}

function stripRemotePrefix(ref: string): string {
  return ref
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '');
}

function verifyBaseConsistency(
  repoRoot: string,
  explicitBase: string,
  configBase: string,
  overrideBase: boolean,
): void {
  if (overrideBase) return;
  if (stripRemotePrefix(explicitBase) === stripRemotePrefix(configBase)) return;
  const explicitSha = revParseOptional(repoRoot, explicitBase);
  const cfgSha = revParseOptional(repoRoot, configBase) ?? revParseOptional(repoRoot, `origin/${configBase}`);
  if (explicitSha && cfgSha) {
    if (explicitSha === cfgSha) return;
    if (/^[0-9a-f]{40}$/i.test(explicitBase) && isAncestor(repoRoot, explicitSha, cfgSha)) return;
  }
  throw new PortError(
    'PORT_USAGE',
    `explicit --base "${explicitBase}" conflicts with config.base_branch "${configBase}" (pass --override-base to override)`,
  );
}

function resolveBaseRefPrecedence(
  repoRoot: string,
  opts: { explicitBase?: string; worktreeBaseBranch?: string; allowWorktreeBase: boolean; env: NodeJS.ProcessEnv },
): string {
  if (opts.explicitBase) return opts.explicitBase;
  const ghBase = opts.env.GITHUB_BASE_REF?.trim();
  if (ghBase) {
    const originRef = `origin/${ghBase}`;
    if (revParseOptional(repoRoot, originRef)) return originRef;
    if (revParseOptional(repoRoot, ghBase)) return ghBase;
    return originRef;
  }
  if (opts.allowWorktreeBase && opts.worktreeBaseBranch) {
    return opts.worktreeBaseBranch;
  }
  const originHead = runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { timeout: 10_000 });
  if (originHead.ok && originHead.stdout.trim()) {
    return originHead.stdout.trim();
  }
  throw new PortError(
    'PORT_BASE_REF_MISSING',
    'could not determine base ref from --base, GITHUB_BASE_REF, config.base_branch, or origin/HEAD',
  );
}

function loadMemberMapExternal(
  repoRoot: string,
  relPath: string,
  trust: PortTrustMode,
  baseRef: string,
  sourcePrefix: string,
): MemberMapEntry[] {
  if (path.isAbsolute(relPath) || relPath.split(/[\\/]/).includes('..')) {
    throw new PortError('PORT_UNSAFE_PATH', `member_map_file "${relPath}" must be a safe repo-relative path`);
  }
  let rawText: string;
  const src = `${sourcePrefix}:${relPath}`;
  if (trust === 'base') {
    const blob = readBaseBlob(repoRoot, baseRef, relPath, MAX_CONFIG_BYTES);
    if (!blob.found) {
      throw new PortError('PORT_CONFIG_INVALID', `member_map_file "${relPath}" not found at ${baseRef}`);
    }
    rawText = blob.content;
  } else {
    let target: string;
    try {
      const safeRoot = assertSafeReportRoot(repoRoot);
      target = assertOwnedPath(safeRoot, relPath);
    } catch (err) {
      throw new PortError('PORT_UNSAFE_PATH', (err as Error).message);
    }
    if (!fs.existsSync(target)) {
      throw new PortError('PORT_CONFIG_INVALID', `member_map_file "${relPath}" not found in worktree`);
    }
    const bounded = readRegularFileBounded(target, MAX_CONFIG_BYTES);
    if (bounded.oversize) {
      throw new PortError('PORT_CONFIG_INVALID', `member_map_file "${relPath}" exceeds ${MAX_CONFIG_BYTES} bytes`);
    }
    rawText = bounded.data.toString('utf8');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    cfgInvalid('/member_map_file', `invalid JSON: ${(err as Error).message}`, src);
  }
  const arr = Array.isArray(parsed) ? parsed : (parsed as Record<string, unknown>)?.members;
  return validateMemberMap(arr, '/member_map_file', src);
}

function resolveTrunkRef(
  repoRoot: string,
  explicitTrunk: string | undefined,
  configTrunk: string,
): { trunkRef: string; trunkSha: string | null } {
  const raw = explicitTrunk ?? configTrunk;
  const direct = revParseOptional(repoRoot, raw);
  if (direct) return { trunkRef: raw, trunkSha: direct };
  if (!explicitTrunk && !raw.startsWith('refs/') && !raw.startsWith('origin/')) {
    const remoteRef = `origin/${raw}`;
    const remoteSha = revParseOptional(repoRoot, remoteRef);
    if (remoteSha) return { trunkRef: remoteRef, trunkSha: remoteSha };
  }
  return { trunkRef: raw, trunkSha: null };
}

export interface LoadPortConfigOpts {
  repoRoot: string;
  base?: string;
  head?: string;
  trunk?: string;
  overrideBase?: boolean;
  ci?: boolean;
  trust?: PortTrustMode;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

export function loadPortConfig(opts: LoadPortConfigOpts): LoadedPortConfig {
  const env = opts.env ?? process.env;
  const effectiveCi = Boolean(opts.ci) || env.CI === 'true' || env.GITHUB_ACTIONS === 'true';
  if (effectiveCi && opts.trust === 'worktree') {
    throw new PortError('PORT_USAGE', '--trust worktree is refused in CI mode (config must load from --base)');
  }
  if (effectiveCi && opts.configPath) {
    throw new PortError('PORT_USAGE', '--config <path> is refused in CI mode (config must load from --base)');
  }

  const worktreeCfg = readWorktreeConfig(opts.repoRoot, opts.configPath);
  let wtPeekBase: string | undefined;
  if (worktreeCfg && !effectiveCi && opts.trust !== 'base') {
    try {
      const parsed = JSON.parse(worktreeCfg.text) as Record<string, unknown>;
      if (typeof parsed?.base_branch === 'string' && parsed.base_branch.trim()) {
        wtPeekBase = parsed.base_branch.trim();
      }
    } catch {
      // Full validation runs below.
    }
  }

  const baseRef = resolveBaseRefPrecedence(opts.repoRoot, {
    explicitBase: opts.base,
    worktreeBaseBranch: wtPeekBase,
    allowWorktreeBase: !effectiveCi && opts.trust !== 'base',
    env,
  });
  const baseSha = revParse(opts.repoRoot, baseRef);
  const shallow = isShallowRepo(opts.repoRoot);
  const baseBlob = readBaseBlob(opts.repoRoot, baseSha, DEFAULT_CONFIG_REL_PATH, MAX_CONFIG_BYTES);

  const effectiveTrust: PortTrustMode =
    opts.trust ?? (effectiveCi || baseBlob.found ? 'base' : 'worktree');
  const warnings: string[] = [];

  if (effectiveTrust === 'base' && !baseBlob.found) {
    let bootText = worktreeCfg?.text ?? null;
    let bootSource = 'worktree-bootstrap';
    if (!bootText && opts.head) {
      const headSha = revParseOptional(opts.repoRoot, opts.head);
      const headBlob = headSha ? readBaseBlob(opts.repoRoot, headSha, DEFAULT_CONFIG_REL_PATH, MAX_CONFIG_BYTES) : { found: false as const };
      if (headBlob.found) {
        bootText = headBlob.content;
        bootSource = `head-bootstrap@${headSha!.slice(0, 12)}`;
      }
    }
    if (!bootText) {
      throw new PortError('PORT_CONFIG_INVALID', `no ${DEFAULT_CONFIG_REL_PATH} found at ${baseRef} or in worktree; run gstack-port init-config --detect`);
    }
    const config = parseAndValidateConfig(bootText, bootSource);
    if (opts.base) verifyBaseConsistency(opts.repoRoot, opts.base, config.base_branch, Boolean(opts.overrideBase));
    const { trunkRef, trunkSha } = resolveTrunkRef(opts.repoRoot, opts.trunk, config.trunk_branch);
    return {
      mode: 'bootstrap', config, limits: resolveLimits(config.limits), memberMap: config.member_map ?? [],
      configSource: bootSource, configSha: sha256Hex(bootText), trust: 'base', effectiveCi,
      baseRef, baseSha, trunkRef, trunkSha, shallow, warnings,
    };
  }

  let rawText: string;
  let configSource: string;
  if (effectiveTrust === 'base' && baseBlob.found) {
    rawText = baseBlob.content;
    configSource = `base@${baseSha.slice(0, 12)}`;
    if (worktreeCfg && worktreeCfg.text !== baseBlob.content) {
      warnings.push(
        `worktree ${DEFAULT_CONFIG_REL_PATH} differs from ${configSource}; using base config (pass --trust worktree locally to test unmerged config changes)`,
      );
    }
  } else {
    if (!worktreeCfg) {
      throw new PortError(
        'PORT_CONFIG_INVALID',
        `${opts.configPath ?? DEFAULT_CONFIG_REL_PATH} not found in worktree; run gstack-port init-config --detect`,
      );
    }
    rawText = worktreeCfg.text;
    configSource = `worktree:${path.relative(opts.repoRoot, worktreeCfg.path) || DEFAULT_CONFIG_REL_PATH}`;
  }

  const config = parseAndValidateConfig(rawText, configSource);
  if (opts.base) verifyBaseConsistency(opts.repoRoot, opts.base, config.base_branch, Boolean(opts.overrideBase));
  const memberMap = config.member_map
    ? config.member_map
    : config.member_map_file
      ? loadMemberMapExternal(opts.repoRoot, config.member_map_file, effectiveTrust, baseSha, configSource)
      : [];

  const { trunkRef, trunkSha } = resolveTrunkRef(opts.repoRoot, opts.trunk, config.trunk_branch);
  return {
    mode: 'normal',
    config,
    limits: resolveLimits(config.limits),
    memberMap,
    configSource,
    configSha: sha256Hex(rawText),
    trust: effectiveTrust,
    effectiveCi,
    baseRef,
    baseSha,
    trunkRef,
    trunkSha,
    shallow,
    warnings,
  };
}

export interface InitConfigResult {
  config_path: string;
  config: PortConfig;
  evidence: Array<{ field: string; value: unknown; evidence: string }>;
}

export function initPortConfig(
  repoRoot: string,
  opts: {
    detect?: boolean;
    base?: string;
    trunk?: string;
    portPaths?: string[];
    force?: boolean;
  } = {},
): InitConfigResult {
  const safeRoot = (() => {
    try {
      return assertSafeReportRoot(repoRoot);
    } catch (err) {
      throw new PortError('PORT_UNSAFE_PATH', (err as Error).message);
    }
  })();
  const dir = path.join(safeRoot, '.gstack');
  const dest = path.join(dir, 'port.json');
  try {
    if (fs.existsSync(dir)) assertOwnedPath(safeRoot, dir);
    else fs.mkdirSync(dir, { recursive: true });
    assertOwnedPath(safeRoot, dest);
  } catch (err) {
    throw new PortError('PORT_UNSAFE_PATH', (err as Error).message);
  }
  if (fs.existsSync(dest) && !opts.force) {
    throw new PortError('PORT_CONFIG_INVALID', '.gstack/port.json already exists (pass --force to overwrite)');
  }

  const evidence: Array<{ field: string; value: unknown; evidence: string }> = [];
  let baseBranch = opts.base;
  if (baseBranch) {
    evidence.push({ field: 'base_branch', value: baseBranch, evidence: 'explicit --base flag' });
  } else {
    const originHead = runGit(safeRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { timeout: 10_000 });
    if (originHead.ok && originHead.stdout.trim()) {
      baseBranch = stripRemotePrefix(originHead.stdout.trim());
      evidence.push({ field: 'base_branch', value: baseBranch, evidence: `origin/HEAD -> ${originHead.stdout.trim()}` });
    } else if (revParseOptional(safeRoot, 'main')) {
      baseBranch = 'main';
      evidence.push({ field: 'base_branch', value: 'main', evidence: 'local branch refs/heads/main exists' });
    } else if (revParseOptional(safeRoot, 'master')) {
      baseBranch = 'master';
      evidence.push({ field: 'base_branch', value: 'master', evidence: 'local branch refs/heads/master exists' });
    } else {
      throw new PortError('PORT_BASE_REF_MISSING', 'pass --base <branch> to initialize .gstack/port.json');
    }
  }

  const trunkBranch = opts.trunk ?? symbolicRefShort(safeRoot, 'HEAD') ?? 'port/main';
  evidence.push({
    field: 'trunk_branch',
    value: trunkBranch,
    evidence: opts.trunk ? 'explicit --trunk flag' : 'current checked-out branch HEAD',
  });

  let portPaths = opts.portPaths && opts.portPaths.length > 0 ? [...opts.portPaths] : [];
  let ciParityGlobs: string[] | undefined;

  if (portPaths.length > 0) {
    evidence.push({ field: 'paths.port_paths', value: portPaths, evidence: 'explicit --port-path flag(s)' });
  } else if (opts.detect) {
    const baseOid = revParseOptional(safeRoot, baseBranch) ?? revParseOptional(safeRoot, `origin/${baseBranch}`);
    const trunkOid = revParseOptional(safeRoot, trunkBranch);
    if (!baseOid || !trunkOid) {
      throw new PortError('PORT_USAGE', '--detect requires resolvable base/trunk refs or explicit --port-path');
    }
    const mb = listMergeBases(safeRoot, baseOid, trunkOid)[0] ?? baseOid;
    const diff = diffNumstatAndRaw(safeRoot, mb, trunkOid);
    const dirTotals = new Map<string, number>();
    let totalAdded = 0;
    const testHits = new Set<string>();
    for (const d of diff) {
      if (d.binary || d.added <= 0) continue;
      const segs = d.path.split('/');
      if (segs.length < 2) continue;
      const inTestRoot = /^(?:tests?|__tests__|spec)$/i.test(segs[0]!);
      if (inTestRoot || /\.test\.|_test\.|\.spec\./i.test(d.path)) {
        const isData = /(?:^|\/)fixtures?\//i.test(d.path) || /\.(?:json|txt|md|ya?ml|toml|lock|snap|bin)$/i.test(d.path);
        if (!isData) {
          const pat = /\.test\./i.test(d.path) ? '**/*.test.*' : /\.spec\./i.test(d.path) ? '**/*.spec.*' : /_test\./i.test(d.path) ? '**/*_test.*' : /(?:^|\/)test_[^/]+\./i.test(d.path) ? '**/test_*.*' : `**/${path.extname(d.path) ? `*${path.extname(d.path)}` : '*'}`;
          testHits.add(`${segs[0]}/${pat}`);
        }
        continue;
      }
      const key = `${segs[0]}/**`;
      dirTotals.set(key, (dirTotals.get(key) ?? 0) + d.added);
      totalAdded += d.added;
    }
    if (totalAdded === 0 || dirTotals.size === 0) {
      throw new PortError(
        'PORT_USAGE',
        `--detect found no dominant added directory in ${baseBranch}...${trunkBranch}; pass --port-path <glob>`,
      );
    }
    const ranked = [...dirTotals.entries()].sort((a, b) => b[1] - a[1]);
    const top = ranked.filter(([, lines], idx) => idx === 0 || lines / totalAdded >= 0.2).slice(0, 3);
    portPaths = top.map(([glob]) => glob);
    evidence.push({
      field: 'paths.port_paths',
      value: portPaths,
      evidence: `git diff ${mb.slice(0, 8)}..${trunkOid.slice(0, 8)} additions: ${top.map(([g, n]) => `${g} (+${n})`).join(', ')}`,
    });
    const wfDir = path.join(safeRoot, '.github', 'workflows');
    if (testHits.size > 0 && fs.existsSync(wfDir)) {
      ciParityGlobs = [...testHits].sort();
      evidence.push({
        field: 'ci_parity.globs',
        value: ciParityGlobs,
        evidence: `.github/workflows present and added test paths matched ${ciParityGlobs.join(', ')}`,
      });
    }
  } else {
    throw new PortError('PORT_USAGE', 'pass --detect or at least one --port-path <glob> to generate .gstack/port.json');
  }

  const starter: PortConfig = {
    schema_version: PORT_SCHEMA_VERSION,
    base_branch: baseBranch,
    trunk_branch: trunkBranch,
    paths: { port_paths: portPaths },
    ...(ciParityGlobs ? { ci_parity: { globs: ciParityGlobs, require_per_slice: true } } : {}),
  };

  try {
    atomicWriteSync(dest, JSON.stringify(starter, null, 2) + '\n', { noReplace: !opts.force });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new PortError('PORT_CONFIG_INVALID', '.gstack/port.json already exists (pass --force to overwrite)');
    }
    throw err;
  }
  return { config_path: dest, config: starter, evidence };
}
