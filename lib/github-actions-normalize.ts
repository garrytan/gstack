import { CiAuditError } from './ci-audit/types';
import { redactFindingSpans } from './redact-engine';

export const MAX_NORMALIZED_NAME_LEN = 256;
export const MAX_NORMALIZED_LABEL_LEN = 128;
export const MAX_NORMALIZED_LABELS = 32;
export const MAX_NORMALIZED_STEPS = 500;

export interface HistoryJobStep {
  number: number;
  name: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface NormalizedRun {
  id: number;
  workflow_id: number;
  workflow_path: string;
  name: string;
  head_sha: string;
  head_branch: string;
  head_repository_full_name: string;
  event: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  created_at: string;
  updated_at: string;
  run_started_at: string;
  pull_requests: number[];
}

export interface NormalizedJob {
  id: number;
  run_id: number;
  run_attempt: number;
  workflow_name: string;
  name: string;
  status: string;
  conclusion: string | null;
  created_at?: string | null;
  started_at: string | null;
  completed_at: string | null;
  labels: string[];
  runner_name?: string;
  runner_group_name?: string;
  steps?: HistoryJobStep[];
}

/** Single shared v2 cache key builder for run-attempt job pages (gzip-compressed, step-bearing). */
export function jobAttemptCacheKey(runId: number, attempt: number): string {
  return `jobs:v2:${runId}:${attempt}`;
}

/** Strict ISO-8601 timestamp parser returning finite epoch ms or null (never NaN). */
export function parseEpochMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string') return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function boundString(raw: unknown, maxLen: number): string {
  const s = String(raw ?? '');
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function optionalIso(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  return s ? boundString(s, 64) : null;
}

/** Normalize a GitHub workflow_runs item with bounded untrusted fields. */
export function normalizeRun(raw: unknown, workflowPath: string): NormalizedRun {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const headRepo = obj.head_repository && typeof obj.head_repository === 'object'
    ? (obj.head_repository as Record<string, unknown>)
    : undefined;
  const repoObj = obj.repository && typeof obj.repository === 'object'
    ? (obj.repository as Record<string, unknown>)
    : undefined;
  const prs = Array.isArray(obj.pull_requests)
    ? obj.pull_requests
        .map((p: unknown) => Number((p as Record<string, unknown> | null)?.number))
        .filter((n: number) => Number.isFinite(n))
        .slice(0, 32)
    : [];
  const attemptRaw = Number(obj.run_attempt ?? 1);
  return {
    id: Number(obj.id),
    workflow_id: Number(obj.workflow_id ?? 0),
    workflow_path: boundString(obj.path ?? workflowPath, MAX_NORMALIZED_NAME_LEN),
    name: boundString(obj.name ?? workflowPath, MAX_NORMALIZED_NAME_LEN),
    head_sha: boundString(obj.head_sha ?? '', 64),
    head_branch: boundString(obj.head_branch ?? '', MAX_NORMALIZED_NAME_LEN),
    head_repository_full_name: boundString(headRepo?.full_name ?? repoObj?.full_name ?? '', MAX_NORMALIZED_NAME_LEN),
    event: boundString(obj.event ?? '', 64),
    status: boundString(obj.status ?? '', 64),
    conclusion: obj.conclusion === null || obj.conclusion === undefined ? null : boundString(obj.conclusion, 64),
    run_attempt: Number.isFinite(attemptRaw) ? Math.max(1, Math.floor(attemptRaw)) : 1,
    created_at: boundString(obj.created_at ?? '', 64),
    updated_at: boundString(obj.updated_at ?? '', 64),
    run_started_at: boundString(obj.run_started_at ?? obj.created_at ?? '', 64),
    pull_requests: prs,
  };
}

/** Normalize a GitHub Actions job with bounded fields and compacted executed steps. */
export function normalizeJob(
  raw: unknown,
  runId: number,
  runAttempt: number,
  workflowName: string,
): NormalizedJob {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const labels = Array.isArray(obj.labels)
    ? obj.labels.slice(0, MAX_NORMALIZED_LABELS).map((l: unknown) => boundString(l, MAX_NORMALIZED_LABEL_LEN))
    : [];

  let steps: HistoryJobStep[] | undefined;
  if (Array.isArray(obj.steps)) {
    steps = [];
    for (const rawStep of obj.steps) {
      if (steps.length >= MAX_NORMALIZED_STEPS) break;
      if (!rawStep || typeof rawStep !== 'object') continue;
      const st = rawStep as Record<string, unknown>;
      const startedAt = optionalIso(st.started_at);
      const completedAt = optionalIso(st.completed_at);
      // Drop unexecuted steps (both timestamps null) before caching to compact storage.
      if (startedAt === null && completedAt === null) continue;
      const numRaw = Number(st.number ?? steps.length + 1);
      steps.push({
        number: Number.isFinite(numRaw) ? Math.max(0, Math.floor(numRaw)) : steps.length + 1,
        name: boundString(st.name ?? '', MAX_NORMALIZED_NAME_LEN),
        conclusion: st.conclusion === null || st.conclusion === undefined ? null : boundString(st.conclusion, 64),
        started_at: startedAt,
        completed_at: completedAt,
      });
    }
  }

  return {
    id: Number(obj.id),
    run_id: runId,
    run_attempt: runAttempt,
    workflow_name: boundString(workflowName, MAX_NORMALIZED_NAME_LEN),
    name: boundString(obj.name ?? '', MAX_NORMALIZED_NAME_LEN),
    status: boundString(obj.status ?? '', 64),
    conclusion: obj.conclusion === null || obj.conclusion === undefined ? null : boundString(obj.conclusion, 64),
    created_at: optionalIso(obj.created_at),
    started_at: optionalIso(obj.started_at),
    completed_at: optionalIso(obj.completed_at),
    labels,
    runner_name: obj.runner_name ? boundString(obj.runner_name, MAX_NORMALIZED_NAME_LEN) : undefined,
    runner_group_name: obj.runner_group_name ? boundString(obj.runner_group_name, MAX_NORMALIZED_NAME_LEN) : undefined,
    ...(steps !== undefined ? { steps } : {}),
  };
}

/** Validate that a 2xx GitHub REST payload is an object carrying an array field (rejects malformed/proxy bodies). */
export function assertEnvelopeArrayField(
  data: unknown,
  field: string,
  endpoint: string,
): unknown[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CiAuditError(
      'CI_AUDIT_GH_API_ERROR',
      3,
      `GitHub API GET /${endpoint} returned a malformed non-object 2xx payload; refusing to treat response as empty.`,
    );
  }
  const val = (data as Record<string, unknown>)[field];
  if (!Array.isArray(val)) {
    throw new CiAuditError(
      'CI_AUDIT_GH_API_ERROR',
      3,
      `GitHub API GET /${endpoint} returned a 2xx payload missing array field "${field}"; refusing to cache or treat as empty.`,
    );
  }
  return val;
}

const URL_CREDENTIALS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/?#]+@|[^\s/?#:]+:(?!\d+[/?#])[^\s/]*@)/g;
const EXPLICIT_AUTH_HEADER_RE =
  /\b((?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)(?!\[REDACTED(?:[-:][A-Za-z0-9._-]+)?\](?:[\s,;'"`\)\]}]|$))['"]?[^\s,;'"`]+['"]?/gi;
const BARE_AUTH_TOKEN_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=%-]{8,}/gi;
const BARE_SHORT_BASIC_RE = /\b(Basic)(\s+)([A-Za-z0-9+/]{3,7}={0,2})(?![A-Za-z0-9+/=])/gi;

function isShortBasicCredential(token: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(token)) return false;
  const padded = token.padEnd(Math.ceil(token.length / 4) * 4, '=');
  const buf = Buffer.from(padded, 'base64');
  if (buf.length < 2) return false;
  const decoded = buf.toString('utf8');
  return decoded.includes(':') && /^[\x20-\x7e]+$/.test(decoded);
}

/** Scrub secret spans, URL userinfo, and Bearer/Basic auth credentials from diagnostic text. */
export function redactHttpCredentials(text: string): string {
  // Fail closed on marker-only secrets (e.g. PEM private keys) or oversize input before transforming the string.
  if (redactFindingSpans(text, { repoVisibility: 'public' }) === null) return '[REDACTED]';
  // Mask URL userinfo and auth headers on the original text before span redaction so pii.email cannot eat an '@'
  // inside a proxy password and leave the password prefix exposed.
  const preScrubbed = text
    .replace(URL_CREDENTIALS_RE, '$1[REDACTED]@')
    .replace(EXPLICIT_AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(BARE_AUTH_TOKEN_RE, '$1 [REDACTED]')
    .replace(BARE_SHORT_BASIC_RE, (full, scheme: string, ws: string, token: string) =>
      isShortBasicCredential(token) ? `${scheme}${ws}[REDACTED]` : full,
    );
  return redactFindingSpans(preScrubbed, { repoVisibility: 'public' }) ?? '[REDACTED]';
}

/** Extract a safe, redacted GitHub API error summary without echoing arbitrary raw response bodies or credentials. */
export function summarizeSafeHttpErrorBody(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown };
    if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string' && parsed.message.trim()) {
      const cleaned = parsed.message.trim().replace(/\s+/g, ' ');
      // Refuse to inspect a truncated message: slicing before redaction could discard a credential delimiter (e.g. '@').
      if (cleaned.length > 4096) {
        return `long JSON error message (${Buffer.byteLength(parsed.message, 'utf8')} bytes)`;
      }
      return redactHttpCredentials(cleaned).slice(0, 120);
    }
  } catch {
    // Non-JSON body (HTML proxy/CDN page or untrusted text): never echo raw body text.
  }
  return `non-JSON error body (${Buffer.byteLength(trimmed, 'utf8')} bytes)`;
}
