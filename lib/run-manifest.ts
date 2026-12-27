/**
 * Immutable run-manifest and deterministic prompt hashing for ship receipts
 * and local telemetry sidecar records. Links session -> base/head -> PR ->
 * issue -> prompt_sha -> cost_usd with canonical SHA-256 integrity digests.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { stampToolProvenance, type ProvenanceEnv, type ToolChannel } from './lab-provenance';

export const PROMPT_SHA_RE = /^[0-9a-f]{64}$/;
export const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const ISSUE_ID_RE = /^[A-Za-z0-9#][A-Za-z0-9._/#-]{0,127}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const COST_USD_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const POS_INT_RE = /^[1-9]\d{0,11}$/;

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

export interface TelemetryManifestInput {
  ts: string;
  skill: string;
  session_id?: string;
  prompt_sha?: string;
  resolved_model?: string;
  base_sha?: string;
  cost_usd?: string;
  issue_id?: string;
  pr?: string;
  head?: string;
}

export interface TelemetryManifestRecord extends RunManifest {
  v: 1;
  ts: string;
  skill: string;
  tool_channel?: ToolChannel;
  lab_name?: string;
  tool_sha?: string;
}

function cmpCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isSafeIssueId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 128 || v !== v.trim()) return false;
  if (/[\x00-\x1f\x7f]/.test(v)) return false;
  if (!ISSUE_ID_RE.test(v) || !/[A-Za-z0-9]/.test(v)) return false;
  return !v.includes('..') && !v.includes('//') && !v.startsWith('/') && !v.endsWith('/');
}

export function isSafeSessionId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 128 || v !== v.trim()) return false;
  if (/[\x00-\x1f\x7f]/.test(v)) return false;
  return SESSION_ID_RE.test(v) && !v.includes('..');
}

export function isValidResolvedModel(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && v === v.trim() && !/[\x00-\x1f\x7f]/.test(v);
}

/** Strict shared parser for --cost-usd across ship-receipt and telemetry-log. */
export function parseCostUsd(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  if (/[\x00-\x1f\x7f]/.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!COST_USD_RE.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Object.is(parsed, -0) ? 0 : parsed;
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
    errs.push({ field: 'base_sha', message: 'base_sha must be a full lowercase hex git SHA (40 or 64 hex)' });
  }
  if (obj.head !== undefined && (typeof obj.head !== 'string' || !GIT_SHA_RE.test(obj.head))) {
    errs.push({ field: 'head', message: 'head must be a full lowercase hex git SHA (40 or 64 hex)' });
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
 * Build a frozen run manifest with canonical sorted keys and an unkeyed
 * SHA-256 manifest_sha integrity checksum over all non-digest fields.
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
 * Build a local-only run-manifests.jsonl sidecar record from telemetry CLI
 * flags with the run manifest's own validation.
 * Malformed optional values are omitted safely; returns null if no manifest
 * field is valid so callers never emit an empty or corrupted line.
 */
export function buildTelemetryRunManifestRecord(raw: TelemetryManifestInput, env: ProvenanceEnv = process.env): TelemetryManifestRecord | null {
  const fields: RunManifestInput = {};
  let hasManifestValue = false;

  if (typeof raw.prompt_sha === 'string' && PROMPT_SHA_RE.test(raw.prompt_sha)) {
    fields.prompt_sha = raw.prompt_sha;
    hasManifestValue = true;
  }
  if (typeof raw.resolved_model === 'string') {
    const trimmed = raw.resolved_model.trim();
    if (isValidResolvedModel(trimmed)) {
      fields.resolved_model = trimmed;
      hasManifestValue = true;
    }
  }
  if (typeof raw.base_sha === 'string' && GIT_SHA_RE.test(raw.base_sha)) {
    fields.base_sha = raw.base_sha;
    hasManifestValue = true;
  }
  const cost = parseCostUsd(raw.cost_usd);
  if (cost !== undefined) {
    fields.cost_usd = cost;
    hasManifestValue = true;
  }
  if (typeof raw.issue_id === 'string' && isSafeIssueId(raw.issue_id)) {
    fields.issue_id = raw.issue_id;
    hasManifestValue = true;
  }
  if (typeof raw.pr === 'string' && POS_INT_RE.test(raw.pr)) {
    fields.pr = Number(raw.pr);
    hasManifestValue = true;
  }
  if (typeof raw.head === 'string' && GIT_SHA_RE.test(raw.head.toLowerCase())) {
    fields.head = raw.head.toLowerCase();
    hasManifestValue = true;
  }

  if (!hasManifestValue) return null;
  if (typeof raw.session_id === 'string' && isSafeSessionId(raw.session_id)) {
    fields.session_id = raw.session_id;
  }

  const manifest = buildRunManifest(fields);
  const ts = typeof raw.ts === 'string' ? raw.ts.replace(/[\x00-\x1f\x7f]/g, '') : '';
  const skill = typeof raw.skill === 'string' ? raw.skill.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) : '';
  return { v: 1, ts, skill, ...manifest, ...stampToolProvenance(env) };
}

/**
 * Append a local-only run-manifests.jsonl sidecar entry to a regular file with
 * strict 0600 permissions enforced on the open descriptor before writing.
 * Refuses symlinks and never throws; returns true only when a record is appended.
 */
export function appendTelemetryRunManifest(filePath: string, raw: TelemetryManifestInput, env: ProvenanceEnv = process.env): boolean {
  try {
    const record = buildTelemetryRunManifestRecord(raw, env);
    if (!record) return false;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(filePath, flags, 0o600);
    try {
      if (!fs.fstatSync(fd).isFile()) return false;
      if (process.platform !== 'win32') {
        fs.fchmodSync(fd, 0o600);
      }
      fs.writeSync(fd, JSON.stringify(record) + '\n', undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}
