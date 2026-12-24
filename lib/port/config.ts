import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SafeReportRootError,
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
} from '../safe-report-root';
import { resolveRefWithOriginFallback } from './detect';
import { validateTolerances } from './parity-json';
import {
  isAncestor,
  hasPromisorRemote,
  isShallowRepo,
  listMergeBases,
  readBaseBlob,
  revParse,
  revParseOptional,
  runGit,
  validateGlobPattern,
} from './git';
import {
  DEFAULT_LIMITS,
  HARD_MAX_OUTPUT_BYTES,
  KNOWN_FUTURE_KEYS,
  MAX_CONFIG_BYTES,
  MAX_MEMBER_MAP_BYTES,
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
  type PortGuardsConfig,
  type PortPlanHints,
  type PortLimitsConfig,
  type PortParityConfig,
  type PortPathsConfig,
  type PortTrustMode,
  type ResolvedLimits,
} from './types';

export { initPortConfig, type InitConfigResult } from './detect';
export { getPortJsonSchema } from './schema';
export const DEFAULT_CONFIG_REL_PATH = '.gstack/port.json';

const TOP_KEYS = new Set([
  'schema_version', 'base_branch', 'trunk_branch', 'paths', 'limits', 'arms',
  'ci_parity', 'member_map', 'member_map_file', 'commands', 'audit', 'parity', 'gaps', 'guards', 'plan_hints',
]);
const PATHS_KEYS = new Set([
  'port_paths', 'port_named_globs', 'shared_paths', 'test_globs',
  'fixture_globs', 'lockfile_globs', 'strict_globs', 'guard_globs', 'binary_source_allow_globs',
]);
const LIMITS_KEYS = new Set([
  'cap_source_lines', 'line_count_mode', 'max_open_slices', 'gap_warn_slices', 'sync_hours', 'ref_stale_hours', 'max_base_behind',
]);
const ARMS_KEYS = new Set(['reference_arm', 'port_arms']);
const CI_PARITY_KEYS = new Set(['globs', 'require_per_slice', 'workflow_globs']);
const MEMBER_KEYS = new Set(['id', 'paths', 'depends_on', 'parity_files', 'strict', 'description']);
const COMMANDS_KEYS = new Set([
  'setup_cmd', 'build_cmd', 'deps_cmd', 'edges_cmd', 'parity_test_cmd', 'gap_cmd',
  'mutants_cmd', 'env_passthrough', 'max_output_bytes', 'timeout_ms', 'build_cache_env',
  'verify_cmd', 'smoke_cmd', 'verify_scope', 'verify_skips_tests',
]);
const CMD_SPEC_KEYS = new Set(['argv', 'cwd', 'timeout_ms', 'env', 'bun_config']);
const AUDIT_KEYS = new Set(['mutants_file', 'timeout_ms', 'build_cache_env', 'arm_env_var']);
const PARITY_KEYS = new Set(['arm_cmd', 'cases_file', 'line_endings', 'expiry_warn_days', 'refusal_pattern', 'tolerances']);
const GAPS_KEYS = new Set(['baseline_file', 'accept_new_rows', 'accept_known_gap_rows', 'accept_label']);
const GUARDS_KEYS = new Set(['accept_revert_label']);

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
  if (obj.guard_globs !== undefined) out.guard_globs = asGlobArray(obj.guard_globs, '/paths/guard_globs', source);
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
  if (obj.max_base_behind !== undefined) {
    if (obj.max_base_behind !== null && (typeof obj.max_base_behind !== 'number' || !Number.isInteger(obj.max_base_behind) || obj.max_base_behind < 0)) {
      cfgInvalid('/limits/max_base_behind', 'must be a non-negative integer or null', source);
    }
    out.max_base_behind = obj.max_base_behind;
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
  if (obj.edges_cmd !== undefined) out.edges_cmd = validateCommandSpec(obj.edges_cmd, '/commands/edges_cmd', source);
  if (obj.parity_test_cmd !== undefined) out.parity_test_cmd = validateCommandSpec(obj.parity_test_cmd, '/commands/parity_test_cmd', source);
  if (obj.gap_cmd !== undefined) out.gap_cmd = validateCommandSpec(obj.gap_cmd, '/commands/gap_cmd', source);
  if (obj.mutants_cmd !== undefined) out.mutants_cmd = validateCommandSpec(obj.mutants_cmd, '/commands/mutants_cmd', source);
  if (obj.verify_cmd !== undefined) out.verify_cmd = validateCommandSpec(obj.verify_cmd, '/commands/verify_cmd', source);
  if (obj.smoke_cmd !== undefined) out.smoke_cmd = validateCommandSpec(obj.smoke_cmd, '/commands/smoke_cmd', source);
  if (obj.verify_scope !== undefined) {
    if (obj.verify_scope !== 'all' && obj.verify_scope !== 'port_paths') cfgInvalid('/commands/verify_scope', 'must be "all" or "port_paths"', source);
    out.verify_scope = obj.verify_scope;
  }
  if (obj.verify_skips_tests !== undefined) {
    if (typeof obj.verify_skips_tests !== 'boolean') cfgInvalid('/commands/verify_skips_tests', 'must be a boolean', source);
    out.verify_skips_tests = obj.verify_skips_tests;
  }
  if (obj.env_passthrough !== undefined) out.env_passthrough = asStringArray(obj.env_passthrough, '/commands/env_passthrough', source);
  if (obj.max_output_bytes !== undefined) out.max_output_bytes = asPosInt(obj.max_output_bytes, '/commands/max_output_bytes', source, HARD_MAX_OUTPUT_BYTES);
  if (obj.timeout_ms !== undefined) out.timeout_ms = asPosInt(obj.timeout_ms, '/commands/timeout_ms', source, 86_400_000);
  if (obj.build_cache_env !== undefined) out.build_cache_env = asStringRecord(obj.build_cache_env, '/commands/build_cache_env', source);
  return out;
}

function validatePlanHints(raw: unknown, source: string): PortPlanHints {
  const obj = asObject(raw, '/plan_hints', source);
  assertAllowedKeys(obj, new Set(['co_land', 'land_after']), '/plan_hints', source);
  const out: PortPlanHints = {};
  if (obj.co_land !== undefined) {
    if (!Array.isArray(obj.co_land)) cfgInvalid('/plan_hints/co_land', 'must be an array of path groups', source);
    out.co_land = (obj.co_land as unknown[]).map((group, i) => {
      const paths = asGlobArray(group, '/plan_hints/co_land/' + i, source, true);
      if (paths.length < 2) cfgInvalid('/plan_hints/co_land/' + i, 'needs at least two paths or globs that must land together', source);
      return paths;
    });
  }
  if (obj.land_after !== undefined) {
    if (!Array.isArray(obj.land_after)) cfgInvalid('/plan_hints/land_after', 'must be an array of { path, after }', source);
    out.land_after = (obj.land_after as unknown[]).map((rule, i) => {
      const at = '/plan_hints/land_after/' + i;
      const r = asObject(rule, at, source);
      assertAllowedKeys(r, new Set(['path', 'after']), at, source);
      return { path: asGlobArray([r.path], at + '/path', source, true)[0]!, after: asGlobArray([r.after], at + '/after', source, true)[0]! };
    });
  }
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
    if (out.arms.port_arms.includes(out.arms.reference_arm)) cfgInvalid('/arms/port_arms', 'must not repeat reference_arm; an arm compared with itself proves nothing', source);
    if (new Set(out.arms.port_arms).size !== out.arms.port_arms.length) cfgInvalid('/arms/port_arms', 'must not list an arm twice', source);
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
    if (pa.refusal_pattern !== undefined) {
      const pattern = asNonEmptyString(pa.refusal_pattern, '/parity/refusal_pattern', source);
      try {
        new RegExp(pattern);
      } catch (err) {
        cfgInvalid('/parity/refusal_pattern', `is not a valid regular expression: ${(err as Error).message}`, source);
      }
      parsed.refusal_pattern = pattern;
    }
    if (pa.tolerances !== undefined) {
      if (!Array.isArray(pa.tolerances)) cfgInvalid('/parity/tolerances', 'must be an array', source);
      validateTolerances(pa.tolerances, source);
      parsed.tolerances = pa.tolerances;
    }
    out.parity = parsed;
  }
  if (obj.plan_hints !== undefined) out.plan_hints = validatePlanHints(obj.plan_hints, source);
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
  if (obj.guards !== undefined) {
    const gu = asObject(obj.guards, '/guards', source);
    assertAllowedKeys(gu, GUARDS_KEYS, '/guards', source);
    const parsed: PortGuardsConfig = {};
    if (gu.accept_revert_label !== undefined) {
      parsed.accept_revert_label = gu.accept_revert_label === null ? null : asNonEmptyString(gu.accept_revert_label, '/guards/accept_revert_label', source);
    }
    out.guards = parsed;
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
    max_base_behind: limits?.max_base_behind !== undefined ? limits.max_base_behind : DEFAULT_LIMITS.max_base_behind,
  };
}

function readWorktreeConfig(repoRoot: string, configPath?: string): { path: string; text: string } | null {
  let target: string;
  let bounded: ReturnType<typeof readRegularFileBounded>;
  try {
    const safeRoot = assertSafeReportRoot(repoRoot);
    target = configPath
      ? assertOwnedPath(safeRoot, path.isAbsolute(configPath) ? configPath : path.join(safeRoot, configPath))
      : assertOwnedPath(safeRoot, DEFAULT_CONFIG_REL_PATH);
    if (!fs.existsSync(target)) return null;
    bounded = readRegularFileBounded(target, MAX_CONFIG_BYTES);
  } catch (err) {
    if (err instanceof PortError) throw err;
    if (err instanceof SafeReportRootError) {
      throw new PortError('PORT_UNSAFE_PATH', err.message);
    }
    throw new PortError('PORT_UNSAFE_PATH', (err as Error).message);
  }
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
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(explicitBase) && isAncestor(repoRoot, explicitSha, cfgSha)) return;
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
): { members: MemberMapEntry[]; rawText: string } {
  if (path.isAbsolute(relPath) || relPath.split(/[\\/]/).includes('..')) {
    throw new PortError('PORT_UNSAFE_PATH', `member_map_file "${relPath}" must be a safe repo-relative path`);
  }
  let rawText: string;
  const src = `${sourcePrefix}:${relPath}`;
  if (trust === 'base') {
    const blob = readBaseBlob(repoRoot, baseRef, relPath, MAX_MEMBER_MAP_BYTES);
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
    const bounded = readRegularFileBounded(target, MAX_MEMBER_MAP_BYTES);
    if (bounded.oversize) {
      throw new PortError('PORT_CONFIG_INVALID', `member_map_file "${relPath}" exceeds ${MAX_MEMBER_MAP_BYTES} bytes`);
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
  return { members: validateMemberMap(arr, '/member_map_file', src), rawText };
}

function resolveTrunkRef(
  repoRoot: string,
  explicitTrunk: string | undefined,
  configTrunk: string,
): { trunkRef: string; trunkSha: string | null } {
  const raw = explicitTrunk ?? configTrunk;
  const resolved = resolveRefWithOriginFallback(repoRoot, raw);
  if (resolved) return { trunkRef: resolved.resolvedRef, trunkSha: resolved.oid };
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

function checkBootstrapMemberMap(opts: LoadPortConfigOpts, config: PortConfig, bootSource: string, baseSha: string): void {
  if (!config.member_map_file) return;
  const fromHead = bootSource.startsWith('head-bootstrap@');
  loadMemberMapExternal(opts.repoRoot, config.member_map_file, fromHead ? 'base' : 'worktree', fromHead ? revParse(opts.repoRoot, opts.head!) : baseSha, bootSource);
}

/** A pull request that edits or deletes the config (or member_map_file) is judged by base; its own copy is still validated as data so a broken or deleted one cannot land. */
function validateHeadConfigAsData(
  opts: LoadPortConfigOpts,
  baseConfig: PortConfig,
  baseText: string,
  baseSha: string,
  effectiveCi: boolean,
  warnings: string[],
): void {
  const headRef = opts.head ?? (effectiveCi ? 'HEAD' : undefined);
  if (!headRef) return;
  const headSha = revParseOptional(opts.repoRoot, headRef);
  if (!headSha) return;
  const headSource = `head@${headSha.slice(0, 12)}`;
  const headBlob = readBaseBlob(opts.repoRoot, headSha, DEFAULT_CONFIG_REL_PATH, MAX_CONFIG_BYTES);
  if (!headBlob.found) {
    const mergeBases = listMergeBases(opts.repoRoot, baseSha, headSha);
    if (
      mergeBases.length > 0 &&
      readBaseBlob(opts.repoRoot, mergeBases[0]!, DEFAULT_CONFIG_REL_PATH, MAX_CONFIG_BYTES).found
    ) {
      throw new PortError(
        'PORT_CONFIG_INVALID',
        `candidate commit ${headSource} deletes ${DEFAULT_CONFIG_REL_PATH}; cannot drop base port configuration`,
      );
    }
    return;
  }
  if (headBlob.content !== baseText) {
    const headConfig = parseAndValidateConfig(headBlob.content, headSource);
    if (headConfig.member_map_file) {
      loadMemberMapExternal(opts.repoRoot, headConfig.member_map_file, 'base', headSha, headSource);
    }
    warnings.push(`the candidate commit changes ${DEFAULT_CONFIG_REL_PATH}; it was validated as data only and takes effect after it lands on the base branch`);
    return;
  }
  if (baseConfig.member_map_file) {
    const baseMap = readBaseBlob(opts.repoRoot, baseSha, baseConfig.member_map_file, MAX_MEMBER_MAP_BYTES);
    const headMap = readBaseBlob(opts.repoRoot, headSha, baseConfig.member_map_file, MAX_MEMBER_MAP_BYTES);
    if (!headMap.found || !baseMap.found || headMap.content !== baseMap.content) {
      loadMemberMapExternal(opts.repoRoot, baseConfig.member_map_file, 'base', headSha, headSource);
      warnings.push(`the candidate commit changes ${baseConfig.member_map_file}; it was validated as data only and takes effect after it lands on the base branch`);
    }
  }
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

  const allowWorktreePeek = !effectiveCi && opts.trust !== 'base';
  let worktreeCfg: { path: string; text: string } | null = null;
  let worktreeReadErr: unknown = null;
  let wtPeekBase: string | undefined;
  if (allowWorktreePeek) {
    try {
      worktreeCfg = readWorktreeConfig(opts.repoRoot, opts.configPath);
      if (worktreeCfg) {
        const parsed = JSON.parse(worktreeCfg.text) as Record<string, unknown>;
        if (typeof parsed?.base_branch === 'string' && parsed.base_branch.trim()) {
          wtPeekBase = parsed.base_branch.trim();
        }
      }
    } catch (err) {
      worktreeReadErr = err;
    }
  }

  const rawBaseRef = resolveBaseRefPrecedence(opts.repoRoot, {
    explicitBase: opts.base,
    worktreeBaseBranch: wtPeekBase,
    allowWorktreeBase: allowWorktreePeek,
    env,
  });
  const baseResolved = resolveRefWithOriginFallback(opts.repoRoot, rawBaseRef);
  const baseRef = baseResolved?.resolvedRef ?? rawBaseRef;
  const baseSha = baseResolved?.oid ?? revParse(opts.repoRoot, rawBaseRef);
  const shallow = isShallowRepo(opts.repoRoot);
  if (hasPromisorRemote(opts.repoRoot)) process.env.GIT_NO_LAZY_FETCH = '1';
  const baseBlob = readBaseBlob(opts.repoRoot, baseSha, DEFAULT_CONFIG_REL_PATH, MAX_CONFIG_BYTES);

  const effectiveTrust: PortTrustMode =
    opts.trust ?? (effectiveCi ? 'base' : opts.configPath ? 'worktree' : baseBlob.found ? 'base' : 'worktree');
  const warnings: string[] = [];

  if (effectiveTrust === 'base' && !baseBlob.found) {
    let bootText: string | null = null;
    let bootSource = 'worktree-bootstrap';
    if (!effectiveCi && !worktreeCfg && !worktreeReadErr) {
      try { worktreeCfg = readWorktreeConfig(opts.repoRoot, opts.configPath); } catch (err) { worktreeReadErr = err; }
    }
    if (!effectiveCi && worktreeCfg) {
      bootText = worktreeCfg.text;
    }
    if (!bootText && opts.head) {
      const headSha = revParseOptional(opts.repoRoot, opts.head);
      const headBlob = headSha ? readBaseBlob(opts.repoRoot, headSha, DEFAULT_CONFIG_REL_PATH, MAX_CONFIG_BYTES) : { found: false as const };
      if (headBlob.found) {
        bootText = headBlob.content;
        bootSource = `head-bootstrap@${headSha!.slice(0, 12)}`;
      }
    }
    if (!bootText && effectiveCi) {
      try {
        const wtBoot = readWorktreeConfig(opts.repoRoot, opts.configPath);
        if (wtBoot) bootText = wtBoot.text;
      } catch {
        // Ignore untrusted worktree errors during CI bootstrap fallback.
      }
    }
    if (!bootText) {
      if (worktreeReadErr) throw worktreeReadErr;
      throw new PortError('PORT_CONFIG_INVALID', `no ${DEFAULT_CONFIG_REL_PATH} found at ${baseRef} or in worktree; run gstack-port init-config --detect`);
    }
    const config = parseAndValidateConfig(bootText, bootSource);
    checkBootstrapMemberMap(opts, config, bootSource, baseSha);
    if (opts.base) verifyBaseConsistency(opts.repoRoot, opts.base, config.base_branch, Boolean(opts.overrideBase));
    const { trunkRef, trunkSha } = resolveTrunkRef(opts.repoRoot, opts.trunk, config.trunk_branch);
    return {
      mode: 'bootstrap', config, limits: resolveLimits(config.limits), memberMap: config.member_map ?? [],
      configSource: bootSource, configSha: sha256Hex(bootText), trust: 'base', effectiveCi,
      baseRef, baseSha, trunkRef, trunkSha, shallow, warnings, structuredWarnings: [],
    };
  }

  let rawText: string;
  let configSource: string;
  if (effectiveTrust === 'base' && baseBlob.found) {
    rawText = baseBlob.content;
    configSource = `base@${baseSha.slice(0, 12)}`;
    if (!effectiveCi) {
      if (!worktreeCfg && !worktreeReadErr) {
        try { worktreeCfg = readWorktreeConfig(opts.repoRoot, opts.configPath); } catch { /* ignore untrusted worktree in base mode */ }
      }
      if (worktreeCfg && worktreeCfg.text !== baseBlob.content) {
        warnings.push(
          `worktree ${DEFAULT_CONFIG_REL_PATH} differs from ${configSource}; using base config (pass --trust worktree locally to test unmerged config changes)`,
        );
      }
    }
  } else {
    if (worktreeReadErr) throw worktreeReadErr;
    if (!worktreeCfg) worktreeCfg = readWorktreeConfig(opts.repoRoot, opts.configPath);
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
  if (effectiveTrust === 'base') validateHeadConfigAsData(opts, config, rawText, baseSha, effectiveCi, warnings);
  if (opts.base) verifyBaseConsistency(opts.repoRoot, opts.base, config.base_branch, Boolean(opts.overrideBase));
  let memberMap: MemberMapEntry[] = [];
  let memberMapRaw: string | null = null;
  if (config.member_map) {
    memberMap = config.member_map;
  } else if (config.member_map_file) {
    const ext = loadMemberMapExternal(opts.repoRoot, config.member_map_file, effectiveTrust, baseSha, configSource);
    memberMap = ext.members;
    memberMapRaw = ext.rawText;
  }

  const { trunkRef, trunkSha } = resolveTrunkRef(opts.repoRoot, opts.trunk, config.trunk_branch);
  const configSha = memberMapRaw !== null ? sha256Hex(`${rawText}\0member_map_file\0${memberMapRaw}`) : sha256Hex(rawText);
  return {
    mode: 'normal',
    config,
    limits: resolveLimits(config.limits),
    memberMap,
    configSource,
    configSha,
    trust: effectiveTrust,
    effectiveCi,
    baseRef,
    baseSha,
    trunkRef,
    trunkSha,
    shallow,
    warnings,
    structuredWarnings: [],
  };
}

