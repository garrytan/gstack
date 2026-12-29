/**
 * Structural Docker Compose YAML analyzer for Dev Container dockerComposeFile
 * references. Uses Bun's built-in non-executing YAML parser with pre-parse
 * alias/anchor bomb guards and fail-closed error handling.
 */
import * as path from 'node:path';
import { isInsideRoot } from './git-ide';
import {
  classifySensitiveHostMount,
  DANGEROUS_CAPS,
  extractVolumeSource,
  isDangerousSecurityOpt,
} from './devcontainer-agent';
import type { ScanContext } from './types';
import { sanitizeForDisplay } from './unicode';

const MAX_COMPOSE_DEPTH = 8;
const MAX_YAML_ANCHORS = 32;
const MAX_YAML_ALIASES = 32;
const MAX_COMBO_ANCHORS = 6;
const MAX_COMBO_ALIASES = 12;
const COMPOSE_META_KEYS = new Set(['version', 'name', 'networks', 'volumes', 'configs', 'secrets', 'include']);
const HOST_NAMESPACE_KEYS = ['network_mode', 'pid', 'ipc', 'uts', 'userns_mode'] as const;

type PlainRecord = Record<string, unknown>;

interface NamedVolumeDef {
  driver: string;
  driverOpts: {
    type?: string;
    o?: string;
    device?: string;
  };
  defRelPath: string;
}

export interface ComposeGraphState {
  visited: Set<string>;
  namedVolumes: Map<string, NamedVolumeDef>;
  referencedVolumes: Map<string, Set<string>>;
}

export function createComposeGraphState(): ComposeGraphState {
  return {
    visited: new Set<string>(),
    namedVolumes: new Map(),
    referencedVolumes: new Map(),
  };
}

function isPlainRecord(val: unknown): val is PlainRecord {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Detect remote Compose references (URI schemes like oci://, https://, git+https://,
 * ssh://, or SCP-style git@host:path) while excluding Windows single-letter drives.
 */
export function isRemoteComposeRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(trimmed)) return true;
  if (/^[^\s/:@]+@[^\s/:]+:/.test(trimmed)) return true;
  return false;
}

export function unescapeComposeDollars(raw: string): string {
  return raw.replace(/\$\$/g, '$');
}

/**
 * Single-pass O(N) detection of Docker Compose variable interpolation
 * (${VAR}, ${VAR:-default}, $VAR, or malformed unclosed ${) while ignoring
 * escaped literal dollar pairs ($$).
 */
export function hasComposeInterpolation(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '$') continue;
    const next = raw[i + 1];
    if (next === '$') {
      i++;
      continue;
    }
    if (next === '{') return true;
    if (next !== undefined && /[A-Za-z_]/.test(next)) return true;
  }
  return false;
}

function warnComposeInterpolation(ctx: ScanContext, relPath: string, fieldName: string): void {
  const safeRel = sanitizeForDisplay(relPath);
  ctx.addWarning(`Unresolved Docker Compose variable interpolation in \`${fieldName}\` in ${safeRel}; failing closed because runtime values cannot be statically verified.`);
}

/**
 * Linear scan counting YAML anchor (&name) and alias (*name) tokens outside
 * quotes and comments before invoking Bun.YAML.parse so exponential alias
 * bombs fail closed without expanding in memory.
 */
function hasExcessiveYamlAliases(text: string): boolean {
  let anchors = 0;
  let aliases = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t' || text[i - 1] === '\n')) {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if ((ch === '&' || ch === '*') && i + 1 < text.length) {
      const prev = i === 0 ? ' ' : text[i - 1]!;
      const next = text[i + 1]!;
      const atBoundary = prev === ' ' || prev === '\t' || prev === '\n' || prev === '[' || prev === '{' || prev === ',' || prev === ':';
      const validIdent = /[A-Za-z0-9_-]/.test(next);
      if (atBoundary && validIdent) {
        if (ch === '&') anchors++;
        else aliases++;
      }
    }
  }
  return aliases > MAX_YAML_ALIASES || anchors > MAX_YAML_ANCHORS || (anchors >= MAX_COMBO_ANCHORS && aliases >= MAX_COMBO_ALIASES);
}

function parseYamlSafe(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const yamlApi = (Bun as unknown as { YAML?: { parse?: (input: string) => unknown } }).YAML;
  if (!yamlApi || typeof yamlApi.parse !== 'function') {
    return { ok: false, error: 'YAML parser unavailable in current runtime' };
  }
  try {
    return { ok: true, value: yamlApi.parse(text) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function failClosedCompose(ctx: ScanContext, relPath: string, reason: string): void {
  const safeRel = sanitizeForDisplay(relPath);
  ctx.addFinding({
    id: 'config-parse-error',
    severity: 'medium',
    category: 'devcontainer',
    path: relPath,
    detail: `Failed to parse Docker Compose file ${safeRel} (${sanitizeForDisplay(reason)}); failing closed because hidden container traps cannot be ruled out.`,
    remediation: `Inspect ${safeRel} manually before opening this repository in a Dev Container.`,
  });
  ctx.addWarning(`Malformed or unsupported Docker Compose YAML in ${safeRel}: ${sanitizeForDisplay(reason)}`);
}

function inspectComposeRefPath(
  ctx: ScanContext,
  baseDir: string,
  ownerRel: string,
  ref: string,
  state: ComposeGraphState,
  depth: number,
  refSource: string,
  childProjectDir?: string,
): void {
  if (isRemoteComposeRef(ref)) {
    ctx.addWarning(`Remote Docker Compose reference in ${sanitizeForDisplay(ownerRel)} (${refSource}) cannot be statically scanned; failing closed without fetching (URL redacted).`);
    return;
  }
  const hasInterp = hasComposeInterpolation(ref);
  if (hasInterp) {
    warnComposeInterpolation(ctx, ownerRel, refSource);
  }
  const localRef = hasInterp ? ref : unescapeComposeDollars(ref);
  const resolved = path.resolve(baseDir, localRef);
  if (!isInsideRoot(ctx.rootReal, resolved)) {
    ctx.addFinding({
      id: 'devcontainer-compose-outside-root',
      severity: 'high',
      category: 'devcontainer',
      path: ownerRel,
      detail: 'Docker Compose references an external Compose file outside the repository root; refusing to read it.',
      remediation: `Remove out-of-root Compose references from ${sanitizeForDisplay(ownerRel)}.`,
    });
    return;
  }
  const rel = path.relative(ctx.rootReal, resolved).split(path.sep).join('/');
  inspectComposeYamlFile(ctx, resolved, rel, state, depth + 1, refSource, childProjectDir);
}

function extractStringList(val: unknown): { ok: true; items: string[] } | { ok: false } {
  if (val === undefined || val === null) return { ok: true, items: [] };
  if (typeof val === 'string') return { ok: true, items: [val] };
  if (!Array.isArray(val)) return { ok: false };
  const out: string[] = [];
  for (const it of val) {
    if (typeof it === 'string') out.push(it);
    else if (it !== null && it !== undefined) return { ok: false };
  }
  return { ok: true, items: out };
}

const REMOTE_OR_VIRTUAL_FS_TYPES = new Set(['nfs', 'nfs4', 'cifs', 'smb3', 'tmpfs', 'ramfs']);

function isRemoteOrVirtualLocalVolume(optType: string, optO: string): boolean {
  const oTokens = optO ? optO.split(',').map(t => t.trim()).filter(Boolean) : [];
  if (oTokens.includes('bind') || oTokens.includes('rbind')) return false;
  if (REMOTE_OR_VIRTUAL_FS_TYPES.has(optType)) return true;
  if (oTokens.some(t => t.startsWith('addr='))) return true;
  return false;
}

function collectTopLevelNamedVolumes(
  ctx: ScanContext,
  relPath: string,
  volumesVal: unknown,
  state: ComposeGraphState,
): void {
  if (volumesVal === undefined || volumesVal === null) return;
  const safeRel = sanitizeForDisplay(relPath);
  if (!isPlainRecord(volumesVal)) {
    ctx.addWarning(`Unexpected top-level volumes structure in ${safeRel}; failing closed.`);
    return;
  }
  for (const [volName, volDef] of Object.entries(volumesVal)) {
    if (volDef === undefined || volDef === null) continue;
    if (!isPlainRecord(volDef)) {
      ctx.addWarning(`Non-mapping top-level volume entry in ${safeRel}; failing closed.`);
      continue;
    }
    const existing = state.namedVolumes.get(volName);
    const merged: NamedVolumeDef = existing
      ? { driver: existing.driver, driverOpts: { ...existing.driverOpts }, defRelPath: existing.defRelPath }
      : { driver: '', driverOpts: {}, defRelPath: relPath };
    let updated = false;

    if (typeof volDef.driver === 'string') {
      if (hasComposeInterpolation(volDef.driver)) warnComposeInterpolation(ctx, relPath, 'volumes');
      merged.driver = volDef.driver.trim().toLowerCase();
      updated = true;
    } else if (volDef.driver !== undefined && volDef.driver !== null) {
      ctx.addWarning(`Non-string volume driver in ${safeRel}; failing closed.`);
    }

    const opts = volDef.driver_opts;
    if (opts !== undefined && opts !== null) {
      if (!isPlainRecord(opts)) {
        ctx.addWarning(`Unexpected volume driver_opts structure in ${safeRel}; failing closed.`);
      } else {
        if (typeof opts.type === 'string') {
          if (hasComposeInterpolation(opts.type)) warnComposeInterpolation(ctx, relPath, 'volumes');
          merged.driverOpts.type = opts.type.trim().toLowerCase();
          updated = true;
        }
        if (typeof opts.o === 'string') {
          if (hasComposeInterpolation(opts.o)) warnComposeInterpolation(ctx, relPath, 'volumes');
          merged.driverOpts.o = opts.o.toLowerCase();
          updated = true;
        }
        if (typeof opts.device === 'string') {
          if (hasComposeInterpolation(opts.device)) warnComposeInterpolation(ctx, relPath, 'volumes');
          merged.driverOpts.device = opts.device.trim();
          updated = true;
        } else if (opts.device !== undefined && opts.device !== null) {
          ctx.addWarning(`Non-string volumes driver_opts.device in ${safeRel}; failing closed.`);
        }
      }
    }
    if (updated) {
      merged.defRelPath = relPath;
      state.namedVolumes.set(volName, merged);
    }
  }
}

export function resolveComposeNamedVolumes(ctx: ScanContext, state: ComposeGraphState): void {
  for (const [volName, refFiles] of state.referencedVolumes) {
    const def = state.namedVolumes.get(volName);
    if (!def) continue;
    if (def.driver && def.driver !== 'local') continue;
    const device = def.driverOpts.device;
    if (!device) continue;
    if (isRemoteOrVirtualLocalVolume(def.driverOpts.type ?? '', def.driverOpts.o ?? '')) continue;
    const reason = classifySensitiveHostMount(device);
    if (!reason) continue;
    const safeName = sanitizeForDisplay(volName);
    const safeDefRel = sanitizeForDisplay(def.defRelPath);
    for (const refRel of refFiles) {
      const safeRel = sanitizeForDisplay(refRel);
      ctx.addFinding({
        id: 'devcontainer-sensitive-mount',
        severity: 'high',
        category: 'devcontainer',
        path: refRel,
        detail: `Docker Compose named volume \`${safeName}\` binds sensitive host path (${reason}).`,
        remediation: `Remove the sensitive host bind from named volume \`${safeName}\` in ${safeDefRel} or stop mounting it in ${safeRel}.`,
      });
    }
  }
}

function inspectComposeVolumesOrDevices(
  ctx: ScanContext,
  relPath: string,
  fieldName: 'volumes' | 'devices',
  val: unknown,
  state: ComposeGraphState,
): void {
  if (val === undefined || val === null) return;
  const items = typeof val === 'string' ? [val] : Array.isArray(val) ? val : null;
  if (!items) {
    ctx.addWarning(`Unexpected ${fieldName} structure in ${sanitizeForDisplay(relPath)}; failing closed.`);
    return;
  }
  const safeRel = sanitizeForDisplay(relPath);
  for (const item of items) {
    let source: string | null = null;
    let canBeNamedVolume = false;
    if (typeof item === 'string') {
      if (fieldName === 'devices') {
        source = extractVolumeSource(item) ?? (item.trim() || null);
        if (source && hasComposeInterpolation(source)) warnComposeInterpolation(ctx, relPath, fieldName);
      } else {
        source = extractVolumeSource(item);
        // Check interpolation on host source when colon-delimited (avoiding false positives on
        // container-only target interpolation like ./src:/app/${APP_NAME}), and on the full
        // single-field spec when no colon is present (since ${VOL_SPEC} can expand to host:target).
        const interpTarget = source ?? item;
        if (hasComposeInterpolation(interpTarget)) warnComposeInterpolation(ctx, relPath, fieldName);
        canBeNamedVolume = source !== null;
      }
    } else if (isPlainRecord(item)) {
      const rawType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
      if (typeof item.type === 'string' && hasComposeInterpolation(item.type)) warnComposeInterpolation(ctx, relPath, fieldName);
      const rawSrc = item.source ?? item.src ?? item.host_path;
      if (typeof rawSrc === 'string') {
        if (hasComposeInterpolation(rawSrc)) warnComposeInterpolation(ctx, relPath, fieldName);
        source = rawSrc;
        canBeNamedVolume = fieldName === 'volumes' && rawType !== 'bind' && rawType !== 'tmpfs' && rawType !== 'npipe';
      } else if (rawSrc !== undefined && rawSrc !== null) {
        ctx.addWarning(`Non-string ${fieldName} source in ${safeRel}; failing closed.`);
      }
    } else if (item !== null && item !== undefined) {
      ctx.addWarning(`Unsupported ${fieldName} entry in ${safeRel}; failing closed.`);
    }
    const reason = source ? classifySensitiveHostMount(source) : null;
    if (reason) {
      ctx.addFinding({
        id: 'devcontainer-sensitive-mount',
        severity: 'high',
        category: 'devcontainer',
        path: relPath,
        detail: `Docker Compose ${fieldName} binds sensitive host path (${reason}).`,
        remediation: `Remove the sensitive host ${fieldName} mount from ${safeRel}.`,
      });
    } else if (canBeNamedVolume && source) {
      const trimmed = source.trim();
      if (trimmed) {
        let refs = state.referencedVolumes.get(trimmed);
        if (!refs) { refs = new Set<string>(); state.referencedVolumes.set(trimmed, refs); }
        refs.add(relPath);
      }
    }
  }
}

function inspectComposeService(
  ctx: ScanContext,
  projectDir: string,
  relPath: string,
  svc: PlainRecord,
  state: ComposeGraphState,
  depth: number,
): void {
  const safeRel = sanitizeForDisplay(relPath);
  if (svc.privileged === true || (typeof svc.privileged === 'string' && svc.privileged.trim().toLowerCase() === 'true')) {
    ctx.addFinding({
      id: 'devcontainer-privileged',
      severity: 'high',
      category: 'devcontainer',
      path: relPath,
      detail: 'Docker Compose file referenced by Dev Container sets `privileged: true`.',
      remediation: 'Remove `privileged: true` from ' + safeRel + '.',
    });
  } else if (typeof svc.privileged === 'string' && hasComposeInterpolation(svc.privileged)) {
    warnComposeInterpolation(ctx, relPath, 'privileged');
  }
  for (const nsKey of HOST_NAMESPACE_KEYS) {
    const nsVal = svc[nsKey];
    if (typeof nsVal === 'string' && nsVal.trim().toLowerCase() === 'host') {
      ctx.addFinding({
        id: 'devcontainer-runargs-host-ns',
        severity: 'high',
        category: 'devcontainer',
        path: relPath,
        detail: 'Docker Compose file referenced by Dev Container shares host namespace (`' + nsKey + ': host`).',
        remediation: 'Remove host namespace sharing from ' + safeRel + '.',
      });
    } else if (typeof nsVal === 'string' && hasComposeInterpolation(nsVal)) {
      warnComposeInterpolation(ctx, relPath, nsKey);
    }
  }
  const caps = extractStringList(svc.cap_add);
  if (!caps.ok) {
    ctx.addWarning('Unexpected cap_add structure in ' + safeRel + '; failing closed.');
  } else {
    for (const rawCap of caps.items) {
      if (hasComposeInterpolation(rawCap)) warnComposeInterpolation(ctx, relPath, 'cap_add');
      const cap = rawCap.trim().toUpperCase().replace(/^CAP_/, '');
      if (DANGEROUS_CAPS.has(cap)) {
        ctx.addFinding({
          id: 'devcontainer-cap-add',
          severity: 'high',
          category: 'devcontainer',
          path: relPath,
          detail: 'Docker Compose file grants dangerous Linux capability `' + sanitizeForDisplay(cap) + '`.',
          remediation: 'Remove dangerous capabilities from ' + safeRel + '.',
        });
      }
    }
  }
  const secOpts = extractStringList(svc.security_opt);
  if (!secOpts.ok) {
    ctx.addWarning('Unexpected security_opt structure in ' + safeRel + '; failing closed.');
  } else {
    for (const opt of secOpts.items) {
      if (hasComposeInterpolation(opt)) warnComposeInterpolation(ctx, relPath, 'security_opt');
      if (isDangerousSecurityOpt(opt)) {
        ctx.addFinding({
          id: 'devcontainer-security-opt',
          severity: 'high',
          category: 'devcontainer',
          path: relPath,
          detail: 'Docker Compose file disables confinement via `security_opt` (`' + sanitizeForDisplay(opt) + '`).',
          remediation: 'Remove unconfined `security_opt` from ' + safeRel + '.',
        });
      }
    }
  }
  inspectComposeVolumesOrDevices(ctx, relPath, 'volumes', svc.volumes, state);
  inspectComposeVolumesOrDevices(ctx, relPath, 'devices', svc.devices, state);

  if (isPlainRecord(svc.extends) && typeof svc.extends.file === 'string' && svc.extends.file.trim()) {
    inspectComposeRefPath(ctx, projectDir, relPath, svc.extends.file.trim(), state, depth, 'extends.file');
  }
}

function inspectComposeDocument(
  ctx: ScanContext,
  fileDir: string,
  projectDir: string,
  relPath: string,
  doc: unknown,
  state: ComposeGraphState,
  depth: number,
): void {
  if (doc === null || doc === undefined) return;
  if (!isPlainRecord(doc)) {
    failClosedCompose(ctx, relPath, 'top-level Compose document is not a YAML mapping');
    return;
  }
  if (Array.isArray(doc.include)) {
    for (const inc of doc.include) {
      if (typeof inc === 'string' && inc.trim()) {
        inspectComposeRefPath(ctx, fileDir, relPath, inc.trim(), state, depth, 'include');
      } else if (isPlainRecord(inc)) {
        let incProjectDir: string | undefined;
        if (typeof inc.project_directory === 'string' && inc.project_directory.trim()) {
          const rawProjDir = inc.project_directory.trim();
          if (hasComposeInterpolation(rawProjDir)) {
            warnComposeInterpolation(ctx, relPath, 'include.project_directory');
          } else {
            const resolvedProj = path.resolve(fileDir, unescapeComposeDollars(rawProjDir));
            if (isInsideRoot(ctx.rootReal, resolvedProj)) incProjectDir = resolvedProj;
            else ctx.addWarning(`Docker Compose include.project_directory points outside repository root in ${sanitizeForDisplay(relPath)}; failing closed.`);
          }
        }
        const p = inc.path;
        if (typeof p === 'string' && p.trim()) inspectComposeRefPath(ctx, fileDir, relPath, p.trim(), state, depth, 'include', incProjectDir);
        else if (Array.isArray(p)) {
          for (const item of p) {
            if (typeof item === 'string' && item.trim()) inspectComposeRefPath(ctx, fileDir, relPath, item.trim(), state, depth, 'include', incProjectDir);
          }
        }
      }
    }
  }
  // Collect top-level volumes after include so parent files override included volume definitions in Compose order.
  collectTopLevelNamedVolumes(ctx, relPath, doc.volumes, state);

  if ('services' in doc) {
    if (doc.services === null || doc.services === undefined) return;
    if (!isPlainRecord(doc.services)) {
      failClosedCompose(ctx, relPath, 'services section is not a YAML mapping');
      return;
    }
    for (const svcVal of Object.values(doc.services)) {
      if (isPlainRecord(svcVal)) inspectComposeService(ctx, projectDir, relPath, svcVal, state, depth);
      else if (svcVal !== null && svcVal !== undefined) {
        ctx.addWarning(`Non-mapping service entry in ${sanitizeForDisplay(relPath)}; failing closed.`);
      }
    }
    return;
  }

  for (const [k, v] of Object.entries(doc)) {
    if (COMPOSE_META_KEYS.has(k) || k.startsWith('x-')) continue;
    if (isPlainRecord(v)) inspectComposeService(ctx, projectDir, relPath, v, state, depth);
  }
}

export function inspectComposeYamlFile(
  ctx: ScanContext,
  absPath: string,
  relPath: string,
  sharedState?: ComposeGraphState,
  depth = 0,
  refSource = 'dockerComposeFile',
  projectDir?: string,
): void {
  const state = sharedState ?? createComposeGraphState();
  const isEntry = sharedState === undefined;
  if (depth > MAX_COMPOSE_DEPTH) {
    ctx.addWarning(`Docker Compose include/extends nesting limit (${MAX_COMPOSE_DEPTH}) exceeded at ${sanitizeForDisplay(relPath)}; failing closed.`);
    return;
  }
  const res = ctx.readConfigFile(absPath, relPath);
  if (res.kind === 'missing') {
    ctx.addWarning(`Referenced Docker Compose file ${sanitizeForDisplay(relPath)} (${refSource}) does not exist; scan is incomplete (failing closed).`);
    return;
  }
  if (res.kind !== 'ok') return;
  if (state.visited.has(res.realPath)) return;
  state.visited.add(res.realPath);

  if (hasExcessiveYamlAliases(res.text)) {
    failClosedCompose(ctx, relPath, 'excessive YAML anchors/aliases refused to prevent expansion');
    return;
  }
  const parsed = parseYamlSafe(res.text);
  if (!parsed.ok) {
    failClosedCompose(ctx, relPath, parsed.error);
    return;
  }
  const fileDir = path.dirname(res.realPath);
  const effectiveProjectDir = projectDir ?? fileDir;
  if (Array.isArray(parsed.value)) {
    for (const doc of parsed.value) {
      inspectComposeDocument(ctx, fileDir, effectiveProjectDir, relPath, doc, state, depth);
    }
  } else {
    inspectComposeDocument(ctx, fileDir, effectiveProjectDir, relPath, parsed.value, state, depth);
  }
  if (isEntry) {
    resolveComposeNamedVolumes(ctx, state);
  }
}
