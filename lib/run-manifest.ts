/**
 * Immutable run-manifest and deterministic prompt hashing for ship receipts
 * and local telemetry events. Links session -> base/head -> PR -> issue ->
 * prompt_sha -> cost_usd with tamper-evident SHA-256 framing.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const PROMPT_SHA_RE = /^[0-9a-f]{64}$/;
export const GIT_SHA_RE = /^[0-9a-f]{40}$/;
export const ISSUE_ID_RE = /^[A-Za-z0-9#][A-Za-z0-9._/#-]{0,127}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

export const MANIFEST_FIELD_KEYS = [
  'base_sha',
  'cost_usd',
  'head',
  'issue_id',
  'pr',
  'prompt_sha',
  'resolved_model',
  'session_id',
] as const;

export type ManifestFieldKey = (typeof MANIFEST_FIELD_KEYS)[number];
const ALLOWED_KEYS = new Set<string>([...MANIFEST_FIELD_KEYS, 'manifest_sha']);

export interface ComputePromptShaOptions {
  skillPath: string;
  overlayPaths?: readonly string[];
  rootDir?: string;
}

export interface PromptInputHash {
  path: string;
  sha256: string;
  bytes: number;
}

export interface PromptShaResult {
  prompt_sha: string;
  inputs: PromptInputHash[];
}

export interface RunManifestInput {
  prompt_sha?: string;
  resolved_model?: string;
  base_sha?: string;
  cost_usd?: number;
  issue_id?: string;
  session_id?: string;
  pr?: number;
  head?: string;
}

export interface RunManifest extends RunManifestInput {
  manifest_sha: string;
}

export interface RunManifestValidation {
  ok: boolean;
  errors: string[];
}

export interface RunManifestMismatch {
  field: string;
  expected: unknown;
  actual: unknown;
  reason: string;
}

export interface VerifyRunManifestOptions {
  skillPath?: string;
  overlayPaths?: readonly string[];
  rootDir?: string;
  expected?: Partial<RunManifestInput>;
}

export interface VerifyRunManifestResult {
  ok: boolean;
  mismatches: RunManifestMismatch[];
  computed_manifest_sha?: string;
  computed_prompt_sha?: string;
}

export interface RunManifestCliFlags {
  promptSha?: string;
  skillFile?: string;
  overlays?: readonly string[];
  rootDir?: string;
  resolvedModel?: string;
  baseSha?: string;
  costUsdRaw?: string;
  fallbackSpendUsd?: number | string;
  issueId?: string;
  sessionId?: string;
  pr?: number;
  head?: string;
}

function cmpCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isSafeIssueId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 128 || v !== v.trim()) return false;
  if (!ISSUE_ID_RE.test(v) || !/[A-Za-z0-9]/.test(v)) return false;
  return !v.includes('..') && !v.includes('//') && !v.startsWith('/') && !v.endsWith('/');
}

export function isSafeSessionId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 128 || v !== v.trim()) return false;
  return SESSION_ID_RE.test(v) && !v.includes('..');
}

export function isValidResolvedModel(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && v === v.trim() && !/[\x00-\x1f\x7f]/.test(v);
}

function canonicalRelPath(absFile: string, relRoot: string): string {
  const rel = path.relative(relRoot, absFile);
  const chosen = path.isAbsolute(rel) ? path.basename(absFile) : rel;
  return chosen.split(path.sep).join('/').replace(/^\.\//, '');
}

function readPromptFile(rawPath: string, baseDir: string | undefined, label: string): { abs: string; real: string; buf: Buffer; sha256: string } {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error(`${label} must be a non-empty file path`);
  }
  const abs = baseDir ? path.resolve(baseDir, rawPath) : path.resolve(rawPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch (err: any) {
    throw new Error(`${label} is unreadable (${rawPath}): ${err?.message ?? String(err)}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} must be a regular file (${rawPath})`);
  }
  const real = fs.realpathSync(abs);
  const buf = fs.readFileSync(abs);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { abs, real, buf, sha256 };
}

/**
 * Deterministic SHA-256 over the exact bytes of SKILL.md and any sorted active
 * overlay files using null- and length-prefixed framing so boundaries can never
 * collide across files or OS path separators.
 */
export function computePromptSha(opts: ComputePromptShaOptions): PromptShaResult {
  const baseDir = opts.rootDir ? path.resolve(opts.rootDir) : undefined;
  const skill = readPromptFile(opts.skillPath, baseDir, 'skillPath');
  const relRoot = baseDir ?? path.dirname(skill.abs);
  const skillRel = canonicalRelPath(skill.abs, relRoot);

  const rawOverlays = (opts.overlayPaths ?? []).map(rawOverlay => {
    const ov = readPromptFile(rawOverlay, baseDir, 'overlayPath');
    return { role: 'overlay' as const, path: canonicalRelPath(ov.abs, relRoot), real: ov.real, buf: ov.buf, sha256: ov.sha256 };
  });
  rawOverlays.sort((a, b) => cmpCodePoint(a.path, b.path) || cmpCodePoint(a.real, b.real));
  const seenReal = new Set<string>([skill.real]);
  const overlays: Array<{ role: 'overlay'; path: string; buf: Buffer; sha256: string }> = [];
  for (const ov of rawOverlays) {
    if (seenReal.has(ov.real)) continue;
    seenReal.add(ov.real);
    overlays.push({ role: 'overlay', path: ov.path, buf: ov.buf, sha256: ov.sha256 });
  }

  const entries: Array<{ role: 'skill' | 'overlay'; path: string; buf: Buffer; sha256: string }> = [
    { role: 'skill', path: skillRel, buf: skill.buf, sha256: skill.sha256 },
    ...overlays,
  ];

  const hasher = crypto.createHash('sha256');
  hasher.update(`gstack-prompt-sha\x00v1\x00${entries.length}\x00`, 'utf8');
  for (const entry of entries) {
    hasher.update(`v1\x00${entry.role}\x00${entry.path}\x00${entry.buf.byteLength}\x00`, 'utf8');
    hasher.update(entry.buf);
    hasher.update('\x00', 'utf8');
  }

  return {
    prompt_sha: hasher.digest('hex'),
    inputs: entries.map(e => ({ path: e.path, sha256: e.sha256, bytes: e.buf.byteLength })),
  };
}

function canonicalizeValue(value: unknown): unknown {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(cmpCodePoint)) {
      if (value[key] !== undefined) out[key] = canonicalizeValue(value[key]);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function computeManifestSha(manifest: Record<string, unknown>): string {
  const payload: Record<string, unknown> = {};
  for (const key of Object.keys(manifest).sort(cmpCodePoint)) {
    if (key === 'manifest_sha' || manifest[key] === undefined) continue;
    payload[key] = manifest[key];
  }
  return crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

function collectFieldErrors(obj: Record<string, unknown>, checkUnknown: boolean): Array<{ field: string; message: string }> {
  const errs: Array<{ field: string; message: string }> = [];
  if (checkUnknown) {
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_KEYS.has(key)) errs.push({ field: key, message: `unknown field ${key}` });
    }
  }
  let presentCount = 0;
  for (const key of MANIFEST_FIELD_KEYS) if (obj[key] !== undefined) presentCount += 1;
  if (presentCount === 0) {
    errs.push({ field: 'run_manifest', message: 'at least one manifest field is required' });
  }
  if (obj.prompt_sha !== undefined && (typeof obj.prompt_sha !== 'string' || !PROMPT_SHA_RE.test(obj.prompt_sha))) {
    errs.push({ field: 'prompt_sha', message: 'prompt_sha must be a 64-character lowercase hex SHA-256' });
  }
  if (obj.base_sha !== undefined && (typeof obj.base_sha !== 'string' || !GIT_SHA_RE.test(obj.base_sha))) {
    errs.push({ field: 'base_sha', message: 'base_sha must be a 40-character lowercase hex git SHA' });
  }
  if (obj.head !== undefined && (typeof obj.head !== 'string' || !GIT_SHA_RE.test(obj.head))) {
    errs.push({ field: 'head', message: 'head must be a 40-character lowercase hex git SHA' });
  }
  if (obj.cost_usd !== undefined && (typeof obj.cost_usd !== 'number' || !Number.isFinite(obj.cost_usd) || obj.cost_usd < 0)) {
    errs.push({ field: 'cost_usd', message: 'cost_usd must be a finite non-negative number' });
  }
  if (obj.resolved_model !== undefined && !isValidResolvedModel(obj.resolved_model)) {
    errs.push({ field: 'resolved_model', message: 'resolved_model must be a non-empty trimmed string' });
  }
  if (obj.issue_id !== undefined && !isSafeIssueId(obj.issue_id)) {
    errs.push({ field: 'issue_id', message: 'issue_id must be a safe non-empty identifier' });
  }
  if (obj.session_id !== undefined && !isSafeSessionId(obj.session_id)) {
    errs.push({ field: 'session_id', message: 'session_id must be a safe non-empty identifier' });
  }
  if (obj.pr !== undefined && (typeof obj.pr !== 'number' || !Number.isInteger(obj.pr) || obj.pr < 1)) {
    errs.push({ field: 'pr', message: 'pr must be a positive integer' });
  }
  return errs;
}

/**
 * Build a frozen, tamper-evident run manifest with canonical sorted keys and
 * a SHA-256 manifest_sha digest over all non-digest fields.
 */
export function buildRunManifest(input: RunManifestInput): Readonly<RunManifest> {
  if (!isPlainObject(input)) throw new Error('invalid run manifest: input must be an object');
  const unknown = Object.keys(input).filter(k => !(MANIFEST_FIELD_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    throw new Error(`invalid run manifest: unknown field(s) ${unknown.join(', ')}`);
  }
  const normalized: Record<string, unknown> = {};
  for (const key of MANIFEST_FIELD_KEYS) {
    const val = (input as Record<string, unknown>)[key];
    if (val === undefined) continue;
    if (key === 'resolved_model' && typeof val === 'string') {
      normalized[key] = val.trim();
    } else if (key === 'cost_usd' && typeof val === 'number') {
      normalized[key] = Object.is(val, -0) ? 0 : val;
    } else {
      normalized[key] = val;
    }
  }
  const errs = collectFieldErrors(normalized, false);
  if (errs.length > 0) {
    throw new Error(`invalid run manifest: ${errs.map(e => e.message).join('; ')}`);
  }
  const manifest_sha = computeManifestSha(normalized);
  return Object.freeze({ ...normalized, manifest_sha } as RunManifest);
}

/**
 * Strictly validate an immutable run manifest object, including field formats
 * and canonical manifest_sha integrity.
 */
export function validateRunManifest(manifest: unknown): RunManifestValidation {
  if (!isPlainObject(manifest)) {
    return { ok: false, errors: ['run_manifest must be an object'] };
  }
  const errors = collectFieldErrors(manifest, true).map(e => e.message);
  if (typeof manifest.manifest_sha !== 'string' || !PROMPT_SHA_RE.test(manifest.manifest_sha)) {
    errors.push('manifest_sha must be a 64-character lowercase hex SHA-256');
  } else {
    try {
      const expected = computeManifestSha(manifest);
      if (manifest.manifest_sha !== expected) {
        errors.push(`manifest_sha mismatch: expected ${expected}, got ${manifest.manifest_sha}`);
      }
    } catch (err: any) {
      errors.push(`manifest_sha cannot be computed: ${err?.message ?? String(err)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Recompute manifest_sha and (when skillPath is supplied) prompt_sha against
 * disk, returning structured mismatches for any tamper or drift.
 */
export function verifyRunManifest(manifest: unknown, opts: VerifyRunManifestOptions = {}): VerifyRunManifestResult {
  if (!isPlainObject(manifest)) {
    return {
      ok: false,
      mismatches: [{ field: 'run_manifest', expected: 'object', actual: typeof manifest, reason: 'run_manifest must be an object' }],
    };
  }
  const mismatches: RunManifestMismatch[] = [];
  let computed_manifest_sha: string | undefined;
  let hashError: string | undefined;
  try {
    computed_manifest_sha = computeManifestSha(manifest);
  } catch (err: any) {
    hashError = err?.message ?? String(err);
  }
  for (const err of collectFieldErrors(manifest, true)) {
    mismatches.push({ field: err.field, expected: 'valid', actual: manifest[err.field], reason: err.message });
  }
  if (hashError !== undefined) {
    mismatches.push({
      field: 'manifest_sha',
      expected: 'serializable manifest fields',
      actual: manifest.manifest_sha,
      reason: `manifest_sha cannot be computed: ${hashError}`,
    });
  } else if (typeof manifest.manifest_sha !== 'string' || !PROMPT_SHA_RE.test(manifest.manifest_sha)) {
    mismatches.push({
      field: 'manifest_sha',
      expected: computed_manifest_sha,
      actual: manifest.manifest_sha,
      reason: 'manifest_sha must be a 64-character lowercase hex SHA-256',
    });
  } else if (manifest.manifest_sha !== computed_manifest_sha) {
    mismatches.push({
      field: 'manifest_sha',
      expected: computed_manifest_sha,
      actual: manifest.manifest_sha,
      reason: 'manifest_sha does not match canonical manifest fields',
    });
  }

  let computed_prompt_sha: string | undefined;
  if (opts.skillPath !== undefined) {
    try {
      computed_prompt_sha = computePromptSha({
        skillPath: opts.skillPath,
        overlayPaths: opts.overlayPaths,
        rootDir: opts.rootDir,
      }).prompt_sha;
      if (manifest.prompt_sha !== computed_prompt_sha) {
        mismatches.push({
          field: 'prompt_sha',
          expected: computed_prompt_sha,
          actual: manifest.prompt_sha,
          reason: manifest.prompt_sha === undefined
            ? 'manifest is missing prompt_sha'
            : 'prompt_sha does not match SKILL.md and active overlays on disk',
        });
      }
    } catch (err: any) {
      mismatches.push({
        field: 'prompt_sha',
        expected: 'readable prompt files',
        actual: manifest.prompt_sha,
        reason: err?.message ?? String(err),
      });
    }
  }

  if (opts.expected) {
    for (const key of MANIFEST_FIELD_KEYS) {
      const want = opts.expected[key];
      if (want === undefined) continue;
      if (manifest[key] !== want) {
        mismatches.push({ field: key, expected: want, actual: manifest[key], reason: `${key} mismatch` });
      }
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    computed_manifest_sha,
    ...(computed_prompt_sha !== undefined ? { computed_prompt_sha } : {}),
  };
}

/**
 * Parse CLI manifest flags into a built RunManifest, or return undefined when
 * no manifest-specific flags were passed (preserving legacy receipt output).
 */
export function runManifestFromCli(cli: RunManifestCliFlags): Readonly<RunManifest> | undefined {
  const overlays = cli.overlays ?? [];
  const hasAny =
    cli.promptSha !== undefined ||
    cli.skillFile !== undefined ||
    overlays.length > 0 ||
    cli.resolvedModel !== undefined ||
    cli.baseSha !== undefined ||
    cli.costUsdRaw !== undefined ||
    cli.issueId !== undefined ||
    cli.sessionId !== undefined;
  if (!hasAny) return undefined;

  if (overlays.length > 0 && cli.skillFile === undefined) {
    throw new Error('--overlay requires --skill-file');
  }

  let prompt_sha = cli.promptSha;
  if (cli.skillFile !== undefined) {
    const computed = computePromptSha({ skillPath: cli.skillFile, overlayPaths: overlays, rootDir: cli.rootDir });
    if (prompt_sha !== undefined && prompt_sha !== computed.prompt_sha) {
      throw new Error(`--prompt-sha (${prompt_sha}) does not match computed prompt_sha (${computed.prompt_sha})`);
    }
    prompt_sha = computed.prompt_sha;
  }

  let cost_usd: number | undefined;
  if (cli.costUsdRaw !== undefined) {
    const trimmed = cli.costUsdRaw.trim();
    const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`--cost-usd must be a finite non-negative number, got ${JSON.stringify(cli.costUsdRaw)}`);
    }
    cost_usd = parsed;
  } else if (typeof cli.fallbackSpendUsd === 'number' && Number.isFinite(cli.fallbackSpendUsd) && cli.fallbackSpendUsd >= 0) {
    cost_usd = cli.fallbackSpendUsd;
  }

  const head = typeof cli.head === 'string' && GIT_SHA_RE.test(cli.head.toLowerCase()) ? cli.head.toLowerCase() : undefined;
  const pr = typeof cli.pr === 'number' && Number.isInteger(cli.pr) && cli.pr >= 1 ? cli.pr : undefined;

  return buildRunManifest({
    ...(prompt_sha !== undefined ? { prompt_sha } : {}),
    ...(cli.resolvedModel !== undefined ? { resolved_model: cli.resolvedModel } : {}),
    ...(cli.baseSha !== undefined ? { base_sha: cli.baseSha } : {}),
    ...(cost_usd !== undefined ? { cost_usd } : {}),
    ...(cli.issueId !== undefined ? { issue_id: cli.issueId } : {}),
    ...(cli.sessionId !== undefined ? { session_id: cli.sessionId } : {}),
    ...(pr !== undefined ? { pr } : {}),
    ...(head !== undefined ? { head } : {}),
  });
}
