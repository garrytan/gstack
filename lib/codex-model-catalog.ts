/**
 * codex-model-catalog — runtime catalog compatibility for Codex CLI invocations
 * targeting `gpt-6.3-astra`.
 *
 * Older Codex CLI releases (such as @openai/codex 0.172.0) ship a built-in
 * catalog containing `gpt-6.2-astra` but not `gpt-6.3-astra`. Without a
 * catalog entry, Codex falls back to a generic model profile that strips
 * Code Mode (`tool_mode: "code_mode_only"`), `apply_patch`,
 * `request_user_input_async`, and the GPT-6 developer prompt.
 *
 * When a launcher targets `gpt-6.3-astra`, this helper inspects the binary's
 * true built-in catalog via `codex debug models` (under an empty CODEX_HOME),
 * caches the verdict per binary fingerprint under `resolveStateRoot(env)`, and:
 *   - auto-skips whenever `gpt-6.3-astra` is natively present in the binary;
 *   - auto-skips whenever the caller or active `config.toml` already passes
 *     `model_catalog_json`;
 *   - otherwise synthesizes a catalog JSON cloning `gpt-6.2-astra` as
 *     `gpt-6.3-astra` (`display_name: "GPT-6.3-Astra"`, `context_window: 272000`,
 *     `upgrade: null`) alongside all existing models, returning unquoted
 *     `['-c', 'model_catalog_json=<path>']` (safe across POSIX and Windows .cmd).
 *   - fails open (`[]`) whenever `codex debug models` is unsupported, fails,
 *     or lacks a `gpt-6.2-astra` template entry.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

export const SYNTHESIZED_CATALOG_TARGET_MODEL = 'gpt-6.3-astra';
export const SYNTHESIZED_CATALOG_TEMPLATE_MODEL = 'gpt-6.2-astra';
export const SYNTHESIZED_CATALOG_DISPLAY_NAME = 'GPT-6.3-Astra';
export const SYNTHESIZED_CATALOG_CONTEXT_WINDOW = 272_000;

const CACHE_SCHEMA_VERSION = 1;
const SMALL_BINARY_HASH_LIMIT = 64 * 1024;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_BUFFER = 16 * 1024 * 1024;

export interface CodexCatalogOverrideOptions {
  model: string | undefined;
  fallbackConfigModel?: boolean;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  codexBin?: string;
  codexArgsPrefix?: readonly string[];
}

export type CodexCatalogOverrideResult =
  | { status: 'skip'; reason: 'different_model' | 'explicit_arg' | 'config_toml' | 'native' }
  | { status: 'synthesized'; catalogPath: string; args: [string, string]; cached: boolean }
  | { status: 'unavailable'; reason: string };

export type SynthesizeCatalogResult =
  | { status: 'native' }
  | { status: 'synthesized'; catalog: { models: Record<string, unknown>[] } }
  | { status: 'unsupported' };

interface ProbeCacheRecord {
  version: number;
  status: 'native' | 'synthesized';
  catalogPath?: string;
}

export function normalizeCodexModelSlug(model: string | undefined): string {
  if (!model) return '';
  return model.trim().replace(/^openai[/:]/i, '');
}

function isModelCatalogConfigValue(raw: string): boolean {
  return /^model_catalog_json\s*=/i.test(raw.trim());
}

/** True when CLI args already pass `-c model_catalog_json=...` or `--config model_catalog_json=...`. */
export function hasExplicitCatalogArg(args?: readonly string[]): boolean {
  if (!args || args.length === 0) return false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if ((arg === '-c' || arg === '--config') && i + 1 < args.length) {
      if (isModelCatalogConfigValue(args[i + 1]!)) return true;
      i++;
      continue;
    }
    if (arg.startsWith('--config=')) {
      if (isModelCatalogConfigValue(arg.slice('--config='.length))) return true;
      continue;
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      if (isModelCatalogConfigValue(arg.slice(2))) return true;
    }
  }
  return false;
}

/** True when CLI args include `--ignore-user-config`. */
export function hasIgnoreUserConfigArg(args?: readonly string[]): boolean {
  if (!args || args.length === 0) return false;
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--ignore-user-config') return true;
  }
  return false;
}

function readCodexConfigToml(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | null {
  const codexHome = env.CODEX_HOME?.trim()
    || (env.HOME?.trim() ? path.join(env.HOME.trim(), '.codex') : path.join(os.homedir(), '.codex'));
  const configPath = path.join(codexHome, 'config.toml');
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = Bun.TOML.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const out: Record<string, unknown> = {};
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) break;
      const m = /^(?:(model_catalog_json|model)|"(model_catalog_json|model)"|'(model_catalog_json|model)')\s*=\s*(.+)$/.exec(line);
      if (m) {
        const key = (m[1] ?? m[2] ?? m[3])!;
        const val = m[4]!.replace(/\s+#.*$/, '').trim().replace(/^["'](.*)["']$/, '$1');
        if (val) out[key] = val;
      }
    }
    if (Object.keys(out).length > 0) return out;
  }
  return null;
}

/** True when the active `config.toml` defines a non-empty top-level `model_catalog_json`. */
export function configTomlHasModelCatalog(env: NodeJS.ProcessEnv = process.env): boolean {
  const parsed = readCodexConfigToml(env);
  if (!parsed) return false;
  const val = parsed.model_catalog_json;
  return typeof val === 'string' && val.trim().length > 0;
}

/** Top-level `model` string configured in `config.toml`, if any. */
export function configTomlModel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const parsed = readCodexConfigToml(env);
  if (!parsed) return undefined;
  return typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : undefined;
}

/**
 * Pure catalog transformer: inspects parsed `codex debug models` output and either
 * confirms native `gpt-6.3-astra` support or clones `gpt-6.2-astra` into a full
 * catalog payload preserving every existing model and Code Mode field.
 */
export function synthesizeCodexCatalog(parsed: unknown): SynthesizeCatalogResult {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'unsupported' };
  const rawModels = (parsed as { models?: unknown }).models;
  if (!Array.isArray(rawModels)) return { status: 'unsupported' };

  const models = rawModels.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
  );
  if (models.some((m) => m.slug === SYNTHESIZED_CATALOG_TARGET_MODEL)) {
    return { status: 'native' };
  }
  const template = models.find((m) => m.slug === SYNTHESIZED_CATALOG_TEMPLATE_MODEL);
  if (!template) return { status: 'unsupported' };

  const cloned: Record<string, unknown> = {
    ...structuredClone(template),
    slug: SYNTHESIZED_CATALOG_TARGET_MODEL,
    display_name: SYNTHESIZED_CATALOG_DISPLAY_NAME,
    context_window: SYNTHESIZED_CATALOG_CONTEXT_WINDOW,
    upgrade: null,
  };
  return {
    status: 'synthesized',
    catalog: { models: [...models, cloned] },
  };
}

function resolveCodexBinary(codexBin: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const PATH = env.PATH ?? env.Path ?? '';
  const candidate = (codexBin ?? 'codex').trim();
  if (!candidate) return null;
  if (candidate.includes('/') || candidate.includes('\\')) {
    const resolved = path.resolve(candidate);
    try {
      return fs.statSync(resolved).isFile() ? resolved : null;
    } catch {
      return null;
    }
  }
  return Bun.which(candidate, { PATH });
}

function fileIdentityParts(filePath: string): string[] | null {
  let realPath = filePath;
  try {
    realPath = fs.realpathSync(filePath);
  } catch {
    // Keep original path if symlink dereference fails.
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  const parts = [realPath, String(stat.size), String(Math.trunc(stat.mtimeMs)), String(stat.ino ?? 0)];
  if (stat.size <= SMALL_BINARY_HASH_LIMIT) {
    try {
      parts.push(crypto.createHash('sha256').update(fs.readFileSync(realPath)).digest('hex'));
    } catch {
      // Ignore read errors on execute-only binaries.
    }
  }
  try {
    const pkgPath = path.join(path.dirname(realPath), '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: unknown; version?: unknown };
    if (typeof pkg.version === 'string') parts.push(`${String(pkg.name ?? '')}@${pkg.version}`);
  } catch {
    // Not inside a package layout.
  }
  return parts;
}

function binaryFingerprint(resolvedBin: string, argsPrefix: readonly string[]): string | null {
  const binParts = fileIdentityParts(resolvedBin);
  if (!binParts) return null;
  const parts = [
    String(CACHE_SCHEMA_VERSION),
    SYNTHESIZED_CATALOG_TARGET_MODEL,
    ...binParts,
    argsPrefix.join('\0'),
  ];
  for (const arg of argsPrefix) {
    const argParts = fileIdentityParts(arg);
    if (argParts) parts.push('argfile:', ...argParts);
  }
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

function formatCatalogConfigValue(catalogPath: string): string | null {
  const normalized = process.platform === 'win32' ? catalogPath.replace(/\\/g, '/') : catalogPath;
  // Unquoted TOML string fallback avoids double quotes that Windows .cmd shims split/strip.
  if (!normalized || /[\r\n"]/.test(normalized)) return null;
  return `model_catalog_json=${normalized}`;
}

function writeFileAtomic(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function readProbeCache(cacheFile: string): ProbeCacheRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as Partial<ProbeCacheRecord>;
    if (parsed.version !== CACHE_SCHEMA_VERSION) return null;
    if (parsed.status === 'native') return { version: CACHE_SCHEMA_VERSION, status: 'native' };
    if (parsed.status === 'synthesized' && typeof parsed.catalogPath === 'string' && fs.existsSync(parsed.catalogPath)) {
      return { version: CACHE_SCHEMA_VERSION, status: 'synthesized', catalogPath: parsed.catalogPath };
    }
  } catch {
    // Corrupted or absent cache entry — re-probe cleanly.
  }
  return null;
}

function probeNativeModels(
  resolvedBin: string,
  argsPrefix: readonly string[],
  env: NodeJS.ProcessEnv,
): unknown | null {
  // Keep transient probe homes in os.tmpdir() so failed/unsupported probes never touch ~/.gstack.
  const probeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-probe-'));
  try {
    const probeEnv: NodeJS.ProcessEnv = { ...env, CODEX_HOME: probeHome };
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedBin);
    const cmd = useShell && resolvedBin.includes(' ') ? `"${resolvedBin}"` : resolvedBin;
    const res = spawnSync(cmd, [...argsPrefix, 'debug', 'models'], {
      cwd: probeHome,
      env: probeEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: PROBE_MAX_BUFFER,
      windowsHide: true,
      ...(useShell ? { shell: true } : {}),
    });
    if (res.error || res.status !== 0 || !res.stdout) return null;
    try {
      return JSON.parse(res.stdout);
    } catch {
      return null;
    }
  } finally {
    try { fs.rmSync(probeHome, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * Inspect whether `model` needs a synthesized `model_catalog_json` override for
 * the resolved Codex binary, reusing a binary-fingerprint cache under gstack's
 * state root. Never throws; fails open when probing or writing fails.
 */
export function resolveCodexCatalogOverride(opts: CodexCatalogOverrideOptions): CodexCatalogOverrideResult {
  const env = opts.env ?? process.env;
  const ignoreUserConfig = hasIgnoreUserConfigArg(opts.args);
  const effectiveModel = opts.model
    ?? (opts.fallbackConfigModel && !ignoreUserConfig ? configTomlModel(env) : undefined);
  if (normalizeCodexModelSlug(effectiveModel) !== SYNTHESIZED_CATALOG_TARGET_MODEL) {
    return { status: 'skip', reason: 'different_model' };
  }
  if (hasExplicitCatalogArg(opts.args)) {
    return { status: 'skip', reason: 'explicit_arg' };
  }
  if (!ignoreUserConfig && configTomlHasModelCatalog(env)) {
    return { status: 'skip', reason: 'config_toml' };
  }

  const resolvedBin = resolveCodexBinary(opts.codexBin, env);
  if (!resolvedBin) return { status: 'unavailable', reason: 'codex_not_found' };
  const argsPrefix = opts.codexArgsPrefix ?? [];
  const key = binaryFingerprint(resolvedBin, argsPrefix);
  if (!key) return { status: 'unavailable', reason: 'stat_failed' };

  let catalogDir: string;
  try {
    catalogDir = path.join(path.resolve(resolveStateRoot(env)), 'codex-catalogs');
  } catch {
    return { status: 'unavailable', reason: 'state_root_unavailable' };
  }

  const cacheFile = path.join(catalogDir, `probe-${key}.json`);
  const cached = readProbeCache(cacheFile);
  if (cached) {
    if (cached.status === 'native') return { status: 'skip', reason: 'native' };
    const cfgVal = formatCatalogConfigValue(cached.catalogPath!);
    if (!cfgVal) return { status: 'unavailable', reason: 'unsafe_catalog_path' };
    return {
      status: 'synthesized',
      catalogPath: cached.catalogPath!,
      args: ['-c', cfgVal],
      cached: true,
    };
  }

  let parsed: unknown | null;
  try {
    parsed = probeNativeModels(resolvedBin, argsPrefix, env);
  } catch {
    return { status: 'unavailable', reason: 'probe_failed' };
  }
  if (!parsed) return { status: 'unavailable', reason: 'debug_models_failed' };

  const synth = synthesizeCodexCatalog(parsed);
  if (synth.status === 'native') {
    try {
      writeFileAtomic(cacheFile, JSON.stringify({ version: CACHE_SCHEMA_VERSION, status: 'native' }));
    } catch {
      // Cache write failure is non-fatal.
    }
    return { status: 'skip', reason: 'native' };
  }
  if (synth.status !== 'synthesized') {
    return { status: 'unavailable', reason: 'template_missing' };
  }

  const catalogPath = path.join(catalogDir, `gpt-6.3-astra-${key}.json`);
  const cfgVal = formatCatalogConfigValue(catalogPath);
  if (!cfgVal) return { status: 'unavailable', reason: 'unsafe_catalog_path' };
  try {
    writeFileAtomic(catalogPath, JSON.stringify(synth.catalog, null, 2) + '\n');
    writeFileAtomic(cacheFile, JSON.stringify({ version: CACHE_SCHEMA_VERSION, status: 'synthesized', catalogPath }));
  } catch {
    return { status: 'unavailable', reason: 'write_failed' };
  }
  return {
    status: 'synthesized',
    catalogPath,
    args: ['-c', cfgVal],
    cached: false,
  };
}

/** Return `['-c', 'model_catalog_json=<path>']` when needed, else `[]`. */
export function codexCatalogOverrideArgs(opts: CodexCatalogOverrideOptions): string[] {
  const res = resolveCodexCatalogOverride(opts);
  return res.status === 'synthesized' ? [...res.args] : [];
}

function runCli(argv: string[]): void {
  let model: string | undefined;
  let codexBin: string | undefined;
  const passthrough: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      passthrough.push(...argv.slice(i + 1));
      break;
    }
    if (a === '--model' && i + 1 < argv.length) {
      model = argv[++i];
    } else if (a === '--codex-bin' && i + 1 < argv.length) {
      codexBin = argv[++i];
    }
  }
  const res = resolveCodexCatalogOverride({ model, args: passthrough, codexBin });
  if (res.status === 'synthesized') {
    const normalized = process.platform === 'win32' ? res.catalogPath.replace(/\\/g, '/') : res.catalogPath;
    process.stdout.write(`${normalized}\n`);
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2));
}
