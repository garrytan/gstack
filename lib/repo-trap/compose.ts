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

function isPlainRecord(val: unknown): val is PlainRecord {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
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
  visited: Set<string>,
  depth: number,
): void {
  const resolved = path.resolve(baseDir, ref);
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
  inspectComposeYamlFile(ctx, resolved, rel, visited, depth + 1);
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

function inspectComposeVolumesOrDevices(
  ctx: ScanContext,
  relPath: string,
  fieldName: 'volumes' | 'devices',
  val: unknown,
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
    if (typeof item === 'string') {
      source = extractVolumeSource(item);
    } else if (isPlainRecord(item)) {
      const rawSrc = item.source ?? item.src ?? item.host_path;
      if (typeof rawSrc === 'string') source = rawSrc;
      else if (rawSrc !== undefined && rawSrc !== null) {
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
    }
  }
}

function inspectComposeService(
  ctx: ScanContext,
  baseDir: string,
  relPath: string,
  svc: PlainRecord,
  visited: Set<string>,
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
    }
  }
  const caps = extractStringList(svc.cap_add);
  if (!caps.ok) {
    ctx.addWarning('Unexpected cap_add structure in ' + safeRel + '; failing closed.');
  } else {
    for (const rawCap of caps.items) {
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
  inspectComposeVolumesOrDevices(ctx, relPath, 'volumes', svc.volumes);
  inspectComposeVolumesOrDevices(ctx, relPath, 'devices', svc.devices);

  if (isPlainRecord(svc.extends) && typeof svc.extends.file === 'string' && svc.extends.file.trim()) {
    inspectComposeRefPath(ctx, baseDir, relPath, svc.extends.file.trim(), visited, depth);
  }
}

function inspectComposeDocument(
  ctx: ScanContext,
  baseDir: string,
  relPath: string,
  doc: unknown,
  visited: Set<string>,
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
        inspectComposeRefPath(ctx, baseDir, relPath, inc.trim(), visited, depth);
      } else if (isPlainRecord(inc)) {
        const p = inc.path;
        if (typeof p === 'string' && p.trim()) inspectComposeRefPath(ctx, baseDir, relPath, p.trim(), visited, depth);
        else if (Array.isArray(p)) {
          for (const item of p) {
            if (typeof item === 'string' && item.trim()) inspectComposeRefPath(ctx, baseDir, relPath, item.trim(), visited, depth);
          }
        }
      }
    }
  }

  if ('services' in doc) {
    if (doc.services === null || doc.services === undefined) return;
    if (!isPlainRecord(doc.services)) {
      failClosedCompose(ctx, relPath, 'services section is not a YAML mapping');
      return;
    }
    for (const svcVal of Object.values(doc.services)) {
      if (isPlainRecord(svcVal)) inspectComposeService(ctx, baseDir, relPath, svcVal, visited, depth);
      else if (svcVal !== null && svcVal !== undefined) {
        ctx.addWarning(`Non-mapping service entry in ${sanitizeForDisplay(relPath)}; failing closed.`);
      }
    }
    return;
  }

  for (const [k, v] of Object.entries(doc)) {
    if (COMPOSE_META_KEYS.has(k) || k.startsWith('x-')) continue;
    if (isPlainRecord(v)) inspectComposeService(ctx, baseDir, relPath, v, visited, depth);
  }
}

export function inspectComposeYamlFile(
  ctx: ScanContext,
  absPath: string,
  relPath: string,
  visited = new Set<string>(),
  depth = 0,
): void {
  if (depth > MAX_COMPOSE_DEPTH) {
    ctx.addWarning(`Docker Compose include/extends nesting limit (${MAX_COMPOSE_DEPTH}) exceeded at ${sanitizeForDisplay(relPath)}; failing closed.`);
    return;
  }
  const res = ctx.readConfigFile(absPath, relPath);
  if (res.kind !== 'ok') return;
  if (visited.has(res.realPath)) return;
  visited.add(res.realPath);

  if (hasExcessiveYamlAliases(res.text)) {
    failClosedCompose(ctx, relPath, 'excessive YAML anchors/aliases refused to prevent expansion');
    return;
  }
  const parsed = parseYamlSafe(res.text);
  if (!parsed.ok) {
    failClosedCompose(ctx, relPath, parsed.error);
    return;
  }
  const baseDir = path.dirname(res.realPath);
  if (Array.isArray(parsed.value)) {
    for (const doc of parsed.value) {
      inspectComposeDocument(ctx, baseDir, relPath, doc, visited, depth);
    }
  } else {
    inspectComposeDocument(ctx, baseDir, relPath, parsed.value, visited, depth);
  }
}
