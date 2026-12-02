/**
 * e2e-receipt — core contract, schema, loopback confinement, contract hashing,
 * chunked secret scanning, deterministic digest, verdict evaluation and safe
 * PR summarization for observed headless E2E digital-twin receipts.
 *
 * Single schema source of truth: lib/headless-artifacts.ts imports
 * E2E_RECEIPT_SCHEMA from here. CLI runner lives in lib/e2e-receipt-cli.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { scan } from './redact-engine';
import { E2E_RESULT_CODES, type E2eResultCode } from './result-codes-e2e';

export type ContractKind = 'openapi' | 'json-schema' | 'synthetic-cassette' | 'pact' | 'unverified';
export type TwinEngine = 'stripe-mock' | 'prism' | 'wiremock' | 'pact' | 'cassette' | 'custom-http';
export type ExecutionMode = 'observed' | 'ci' | 'self-reported';
export type ParityStatus = 'verified' | 'stale' | 'local-only';
export type ParitySource = 'sandbox-refresh' | 'pact-broker' | 'spec-diff';
export type VerdictStatus = 'pass' | 'fail' | 'inconclusive';

export interface ContractManifestEntry { kind: ContractKind; path: string; sha256: string }
export interface ContractParity {
  status: ParityStatus; operations_verified: string[]; upstream_api_version?: string;
  checked_at?: string; source?: ParitySource; evidence_sha256?: string;
}
export interface ViolationDetail { route: string; method: string; pointer?: string; detail: string; status?: number }
export interface TwinRecord {
  service: string; engine: TwinEngine; base_url_env: string; base_url?: string;
  expected_requests: '>=1' | number; requests_observed: number; contract_manifest: ContractManifestEntry[];
  strict_contract_validation: boolean; contract_violations: number; unmatched_routes: number;
  violation_details?: ViolationDetail[]; contract_parity: ContractParity;
}
export interface ScenarioRecord {
  id: string; status: 'pass' | 'fail' | 'error' | 'skip';
  assertions_passed?: number; assertions_failed?: number; duration_ms?: number; detail?: string;
}
export interface E2eVerdict {
  status: VerdictStatus; reason: E2eResultCode | 'none'; exit_code: 0 | 1 | 2 | 3 | 4;
  parity_state?: ParityStatus | 'none'; detail?: string; advisory_warnings?: E2eResultCode[];
}
export interface E2eReceipt {
  schema_version: 1; kind: 'e2e-receipt'; run_id: string; suite: string;
  execution_mode: ExecutionMode; recorded_at: string;
  repo: { tree_sha: string; head_sha?: string; tree_dirty: boolean };
  command: {
    argv: string[]; cwd: string; exit_code: number; signal: string | null; timed_out: boolean;
    duration_ms: number; stdout_bytes: number; stderr_bytes: number; log_oversize?: boolean; obs_malformed?: boolean;
  };
  expected_scenarios: string[]; required_twins: string[];
  scenarios: ScenarioRecord[]; twins: TwinRecord[];
  live_smoke: { source: 'gstack-first-use' | 'canary' | 'none'; ref?: string };
  no_claim: string; verdict: E2eVerdict; artifact_sha256: string;
}
export interface E2eSuiteConfig {
  argv: string[]; cwd?: string; timeout_ms?: number; expected_scenarios?: string[]; required_twins?: string[];
}
export interface E2eConfig {
  schema_version: 1; enforce: 'off' | 'advisory' | 'fail-closed';
  max_parity_age_days?: number; require_live_parity?: boolean; suites: Record<string, E2eSuiteConfig>;
}

const str = { type: 'string' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const strList = { type: 'array', items: str };

/** Canonical JSON Schema v1 for e2e-receipt (also registered in lib/headless-artifacts.ts). */
export const E2E_RECEIPT_SCHEMA = {
  type: 'object',
  description: 'Observed-execution headless E2E digital-twin receipt (bin/gstack-e2e-receipt)',
  required: ['schema_version', 'kind', 'run_id', 'suite', 'execution_mode', 'recorded_at', 'repo', 'command', 'scenarios', 'twins', 'live_smoke', 'no_claim', 'verdict', 'artifact_sha256'],
  properties: {
    schema_version: { const: 1 }, kind: { const: 'e2e-receipt' }, run_id: str, suite: str,
    execution_mode: { enum: ['observed', 'ci', 'self-reported'] }, recorded_at: str,
    repo: { type: 'object', required: ['tree_sha', 'tree_dirty'], properties: { tree_sha: str, head_sha: str, tree_dirty: bool } },
    command: {
      type: 'object',
      required: ['argv', 'cwd', 'exit_code', 'signal', 'timed_out', 'duration_ms', 'stdout_bytes', 'stderr_bytes'],
      properties: { argv: strList, cwd: str, exit_code: { type: 'integer' }, signal: { type: ['string', 'null'] }, timed_out: bool, duration_ms: num, stdout_bytes: { type: 'integer', minimum: 0 }, stderr_bytes: { type: 'integer', minimum: 0 }, log_oversize: bool, obs_malformed: bool },
    },
    expected_scenarios: strList, required_twins: strList,
    scenarios: { type: 'array', items: { type: 'object', required: ['id', 'status'], properties: { id: str, status: { enum: ['pass', 'fail', 'error', 'skip'] }, assertions_passed: { type: 'integer', minimum: 0 }, assertions_failed: { type: 'integer', minimum: 0 }, duration_ms: num, detail: str } } },
    twins: {
      type: 'array',
      items: {
        type: 'object',
        required: ['service', 'engine', 'base_url_env', 'expected_requests', 'requests_observed', 'contract_manifest', 'strict_contract_validation', 'contract_violations', 'unmatched_routes', 'contract_parity'],
        properties: {
          service: str, engine: { enum: ['stripe-mock', 'prism', 'wiremock', 'pact', 'cassette', 'custom-http'] },
          base_url_env: str, base_url: str, expected_requests: { type: ['string', 'integer'] },
          requests_observed: { type: 'integer', minimum: 0 },
          contract_manifest: { type: 'array', items: { type: 'object', required: ['kind', 'path', 'sha256'], properties: { kind: { enum: ['openapi', 'json-schema', 'synthetic-cassette', 'pact', 'unverified'] }, path: str, sha256: str } } },
          strict_contract_validation: bool, contract_violations: { type: 'integer', minimum: 0 }, unmatched_routes: { type: 'integer', minimum: 0 },
          violation_details: { type: 'array', items: { type: 'object', required: ['route', 'method', 'detail'], properties: { route: str, method: str, pointer: str, detail: str, status: { type: 'integer' } } } },
          contract_parity: { type: 'object', required: ['status', 'operations_verified'], properties: { status: { enum: ['verified', 'stale', 'local-only'] }, operations_verified: strList, upstream_api_version: str, checked_at: str, source: { enum: ['sandbox-refresh', 'pact-broker', 'spec-diff'] }, evidence_sha256: str } },
        },
      },
    },
    live_smoke: { type: 'object', required: ['source'], properties: { source: { enum: ['gstack-first-use', 'canary', 'none'] }, ref: str } },
    no_claim: str,
    verdict: { type: 'object', required: ['status', 'reason', 'exit_code'], properties: { status: { enum: ['pass', 'fail', 'inconclusive'] }, reason: str, exit_code: { type: 'integer' }, parity_state: str, detail: str, advisory_warnings: strList } },
    artifact_sha256: str,
  },
};

export const DEFAULT_MAX_PARITY_AGE_DAYS = 14;
export const DEFAULT_SCAN_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const SCAN_CHUNK_CHARS = 200_000;
const SCAN_OVERLAP_CHARS = 4_096;
const REDACT_MAX_BYTES = 1_048_576;

/** Fail-closed loopback confinement: only http://127.0.0.1, http://localhost, or http://[::1] without userinfo. */
export function validateLoopbackTwinUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'string') return { ok: false, reason: 'empty twin URL' };
  let parsed: URL;
  try { parsed = new URL(raw.trim()); } catch { return { ok: false, reason: `malformed twin URL: ${raw.slice(0, 64)}` }; }
  if (parsed.protocol !== 'http:') return { ok: false, reason: `twin URL must use http:// loopback origin (got ${parsed.protocol})` };
  if (parsed.username || parsed.password) return { ok: false, reason: 'twin URL must not embed credentials' };
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return { ok: false, reason: `twin URL host "${host}" is not a loopback address (expected 127.0.0.1, localhost, or [::1])` };
  }
  return { ok: true, url: parsed.origin };
}

/** Normalize CRLF line endings to LF at the byte level so contract hashes match across Linux, macOS and Windows. */
export function stripCrlf(buf: Buffer): Buffer {
  const out = Buffer.allocUnsafe(buf.length);
  let w = 0;
  for (let r = 0; r < buf.length; r++) {
    if (buf[r] === 0x0d && r + 1 < buf.length && buf[r + 1] === 0x0a) continue;
    out[w++] = buf[r]!;
  }
  return out.subarray(0, w);
}

/** Validate a repo-relative POSIX contract path (no .., no backslashes, no symlinks) and hash its LF-normalized bytes. */
export function hashRepoConfinedContract(
  repoRoot: string,
  relPath: string,
): { ok: true; sha256: string } | { ok: false; reason: string } {
  if (!relPath || typeof relPath !== 'string' || relPath.includes('\0')) return { ok: false, reason: 'empty or null-bearing contract path' };
  if (relPath.startsWith('/') || relPath.includes('\\') || /^[A-Za-z]:/.test(relPath)) return { ok: false, reason: `contract path must be repo-relative POSIX: ${relPath}` };
  const parts = relPath.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) return { ok: false, reason: `contract path escapes repo or has invalid segment: ${relPath}` };
  let realRoot: string;
  try { realRoot = fs.realpathSync(repoRoot); } catch { return { ok: false, reason: 'repository root is unreadable' }; }
  const abs = path.resolve(realRoot, relPath);
  if (!abs.startsWith(realRoot + path.sep)) return { ok: false, reason: `contract path escapes repository root: ${relPath}` };
  let cur = realRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    const stat = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!stat) return { ok: false, reason: `contract file missing: ${relPath}` };
    if (stat.isSymbolicLink()) return { ok: false, reason: `contract path traverses symlink: ${relPath}` };
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try { fd = fs.openSync(abs, flags); } catch { return { ok: false, reason: `cannot open contract file: ${relPath}` }; }
  try {
    const stat = fs.fstatSync(fd);
    const lstat = fs.lstatSync(abs);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== lstat.ino || stat.dev !== lstat.dev) {
      return { ok: false, reason: `contract path must be a regular single-link file: ${relPath}` };
    }
    return { ok: true, sha256: createHash('sha256').update(stripCrlf(fs.readFileSync(fd))).digest('hex') };
  } finally { fs.closeSync(fd); }
}

export type ChunkScanResult =
  | { status: 'clean' }
  | { status: 'secret'; rule: string; location: string }
  | { status: 'oversize'; bytes: number };

/** Scan text in bounded overlapping <1 MiB chunks using redact-engine without printing secret values. */
export function scanTextChunked(
  text: string,
  label: string,
  opts: { maxTotalBytes?: number; chunkChars?: number; overlapChars?: number; processEnv?: Record<string, string | undefined> } = {},
): ChunkScanResult {
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_SCAN_MAX_TOTAL_BYTES;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const isOversize = totalBytes > maxTotalBytes;
  const sample = isOversize ? Buffer.from(text, 'utf8').subarray(0, maxTotalBytes).toString('utf8') : text;
  if (!sample) return isOversize ? { status: 'oversize', bytes: totalBytes } : { status: 'clean' };

  const chunkChars = Math.max(1024, opts.chunkChars ?? SCAN_CHUNK_CHARS);
  const overlapChars = Math.min(Math.floor(chunkChars / 4), opts.overlapChars ?? SCAN_OVERLAP_CHARS);
  const step = Math.max(1, chunkChars - overlapChars);
  let offset = 0;
  let lineBeforeOffset = 0;
  while (offset < sample.length) {
    const end = Math.min(sample.length, offset + chunkChars);
    const res = scan(sample.slice(offset, end), {
      maxBytes: REDACT_MAX_BYTES,
      ...(opts.processEnv !== undefined ? { processEnv: opts.processEnv } : {}),
    });
    if (res.oversize) return { status: 'oversize', bytes: totalBytes };
    const high = res.findings.find(f => f.tier === 'HIGH');
    if (high) return { status: 'secret', rule: high.id, location: `${label}:${lineBeforeOffset + high.line}` };
    if (end >= sample.length) break;
    const nextOffset = offset + step;
    for (let i = offset; i < nextOffset && i < sample.length; i++) if (sample.charCodeAt(i) === 10) lineBeforeOffset++;
    offset = nextOffset;
  }
  return isOversize ? { status: 'oversize', bytes: totalBytes } : { status: 'clean' };
}

/** Deterministic JCS-style canonical JSON serialization with sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(v => canonicalJson(v === undefined ? null : v)).join(',') + ']';
  const pairs: string[] = [];
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) pairs.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return '{' + pairs.join(',') + '}';
}

/** Canonical SHA-256 over the deterministic receipt subset (excluding volatile twin ports and timestamps). */
export function computeArtifactSha256(receipt: Omit<E2eReceipt, 'artifact_sha256' | 'verdict'>): string {
  const deterministic = {
    schema_version: receipt.schema_version, kind: receipt.kind, suite: receipt.suite, execution_mode: receipt.execution_mode,
    repo: { tree_sha: receipt.repo.tree_sha, tree_dirty: receipt.repo.tree_dirty },
    command: {
      argv: [...(receipt.command.argv ?? [])], cwd: receipt.command.cwd,
      exit_code: receipt.command.exit_code, signal: receipt.command.signal, timed_out: receipt.command.timed_out,
      log_oversize: Boolean(receipt.command.log_oversize), obs_malformed: Boolean(receipt.command.obs_malformed),
    },
    expected_scenarios: [...(receipt.expected_scenarios ?? [])].sort(),
    required_twins: [...(receipt.required_twins ?? [])].sort(),
    scenarios: [...receipt.scenarios]
      .map(s => ({ id: s.id, status: s.status, assertions_passed: s.assertions_passed ?? 0, assertions_failed: s.assertions_failed ?? 0 }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    twins: [...receipt.twins]
      .map(t => ({
        service: t.service, engine: t.engine, base_url_env: t.base_url_env,
        base_url_check: t.base_url === undefined ? 'unset' : (validateLoopbackTwinUrl(t.base_url).ok ? 'loopback' : 'invalid:' + t.base_url),
        expected_requests: t.expected_requests, requests_observed: t.requests_observed,
        contract_manifest: [...t.contract_manifest].sort((a, b) => a.path.localeCompare(b.path)),
        strict_contract_validation: t.strict_contract_validation,
        contract_violations: t.contract_violations, unmatched_routes: t.unmatched_routes, contract_parity: t.contract_parity,
      }))
      .sort((a, b) => a.service.localeCompare(b.service)),
    live_smoke: receipt.live_smoke, no_claim: receipt.no_claim,
  };
  return createHash('sha256').update(canonicalJson(deterministic)).digest('hex');
}

const VALID_PARITY_SOURCES = new Set<string>(['sandbox-refresh', 'pact-broker', 'spec-diff']);

/** Recompute per-twin contract parity freshness against policy rather than trusting self-claimed status. */
export function evaluateContractParity(
  parity: ContractParity | undefined,
  nowMs: number,
  maxAgeDays: number = DEFAULT_MAX_PARITY_AGE_DAYS,
): ParityStatus {
  if (!parity || typeof parity !== 'object') return 'local-only';
  const hasEvidence = parity.status === 'verified'
    && Array.isArray(parity.operations_verified) && parity.operations_verified.length > 0
    && typeof parity.source === 'string' && VALID_PARITY_SOURCES.has(parity.source)
    && typeof parity.evidence_sha256 === 'string' && /^[a-f0-9]{16,64}$/i.test(parity.evidence_sha256)
    && typeof parity.checked_at === 'string';
  if (!hasEvidence) return parity.status === 'stale' ? 'stale' : 'local-only';
  const checkedMs = Date.parse(parity.checked_at!);
  if (!Number.isFinite(checkedMs)) return 'local-only';
  if (checkedMs > nowMs + 60_000 || nowMs - checkedMs > maxAgeDays * 86_400_000) return 'stale';
  return 'verified';
}

export const VALID_SCENARIO_STATUSES = new Set<string>(['pass', 'fail', 'error', 'skip']);
export const VALID_CONTRACT_KINDS = new Set<string>(['openapi', 'json-schema', 'synthetic-cassette', 'pact']);

export interface EvaluateOptions {
  expectedTreeSha?: string; repoRoot?: string; maxParityAgeDays?: number;
  requireLiveParity?: boolean; checkArtifactHash?: boolean; requireRepoForPins?: boolean;
  configExpectedScenarios?: string[]; configRequiredTwins?: string[]; nowMs?: number;
}

function aggregateParityState(twins: TwinRecord[], nowMs: number, maxAgeDays: number): ParityStatus | 'none' {
  if (twins.length === 0) return 'none';
  const states = twins.map(t => evaluateContractParity(t.contract_parity, nowMs, maxAgeDays));
  if (states.every(s => s === 'verified')) return 'verified';
  if (states.some(s => s === 'stale')) return 'stale';
  return 'local-only';
}

function checkRuntimeFailures(
  receipt: E2eReceipt,
  parityState: ParityStatus | 'none',
  extraRequiredTwins?: string[],
): { verdict?: E2eVerdict; seenIds: Set<string> } {
  const fail = (reason: E2eResultCode, detail: string): E2eVerdict => ({ status: 'fail', reason, exit_code: 1, parity_state: parityState, detail });
  const seenIds = new Set<string>();
  for (const t of receipt.twins) {
    if (t.base_url !== undefined) {
      const check = validateLoopbackTwinUrl(t.base_url);
      if (!check.ok) return { verdict: fail('E2E_NON_LOOPBACK_TWIN', `twin ${t.service}: ${check.reason}`), seenIds };
    }
  }
  if (receipt.command.timed_out) return { verdict: fail('E2E_TIMEOUT', `suite ${receipt.suite} timed out after ${receipt.command.duration_ms}ms`), seenIds };
  const violated = receipt.twins.find(t => t.contract_violations > 0);
  if (violated) {
    const first = violated.violation_details?.[0];
    const ptr = first?.pointer ? ` at ${first.pointer}` : '';
    return { verdict: fail('E2E_CONTRACT_VIOLATION', `twin ${violated.service} recorded ${violated.contract_violations} violation(s)${ptr}${first?.detail ? `: ${first.detail}` : ''}`), seenIds };
  }
  const unmatched = receipt.twins.find(t => t.unmatched_routes > 0);
  if (unmatched) return { verdict: fail('E2E_UNMATCHED_ROUTE', `twin ${unmatched.service} observed ${unmatched.unmatched_routes} unmatched route(s)`), seenIds };
  const twinByService = new Map(receipt.twins.map(t => [t.service, t]));
  const reqTwins = new Set([...(receipt.required_twins ?? []), ...(extraRequiredTwins ?? [])]);
  for (const req of reqTwins) {
    if (!twinByService.has(req)) return { verdict: fail('E2E_TWIN_UNUSED', `required twin "${req}" was not recorded`), seenIds };
  }
  const unused = receipt.twins.find(t => t.requests_observed < (typeof t.expected_requests === 'number' && Number.isFinite(t.expected_requests) ? Math.max(1, t.expected_requests) : 1));
  if (unused) return { verdict: fail('E2E_TWIN_UNUSED', `twin ${unused.service} observed ${unused.requests_observed} request(s) (expected ${unused.expected_requests})`), seenIds };
  for (const s of receipt.scenarios) {
    if (seenIds.has(s.id)) return { verdict: fail('E2E_SCENARIO_FAILED', `duplicate scenario id "${s.id}"`), seenIds };
    seenIds.add(s.id);
    if (!VALID_SCENARIO_STATUSES.has(s.status)) {
      return { verdict: fail('E2E_SCENARIO_FAILED', `scenario "${s.id}" has unsupported status "${String(s.status)}"`), seenIds };
    }
    if (s.status === 'fail' || s.status === 'error') return { verdict: fail('E2E_SCENARIO_FAILED', `scenario "${s.id}" ${s.status}${s.detail ? `: ${s.detail}` : ''}`), seenIds };
    if (s.status === 'pass' && (s.assertions_failed ?? 0) > 0) return { verdict: fail('E2E_SCENARIO_FAILED', `contradictory scenario "${s.id}": pass with assertions_failed=${s.assertions_failed}`), seenIds };
  }
  if (receipt.command.exit_code !== 0 || receipt.command.signal !== null) {
    return { verdict: fail('E2E_SCENARIO_FAILED', `driver exited with code ${receipt.command.exit_code}${receipt.command.signal ? ` (signal ${receipt.command.signal})` : ''}`), seenIds };
  }
  if (receipt.scenarios.length === 0) return { verdict: fail('E2E_ZERO_RUN', 'suite completed with 0 executed scenarios'), seenIds };
  return { seenIds };
}

/** Total ordered fail-closed verdict & exit code evaluation (precedence 1..6). */
export function evaluateE2eVerdict(receipt: E2eReceipt, opts: EvaluateOptions = {}): E2eVerdict {
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeDays = opts.maxParityAgeDays ?? DEFAULT_MAX_PARITY_AGE_DAYS;
  if ((receipt as unknown as Record<string, unknown>).schema_version !== 1 || receipt.kind !== 'e2e-receipt') {
    return { status: 'fail', reason: 'E2E_INPUT_VERSION', exit_code: 2, detail: 'unsupported schema_version or kind' };
  }
  const parityState = aggregateParityState(receipt.twins, nowMs, maxAgeDays);
  const inc = (reason: E2eResultCode, detail: string, exit: 3 | 4 = 4): E2eVerdict => ({ status: 'inconclusive', reason, exit_code: exit, parity_state: parityState, detail });

  // Fail closed ahead of runtime details when output exceeded bounded secret-scan capacity.
  if (receipt.command.log_oversize) return inc('E2E_LOG_OVERSIZE', 'captured suite output exceeded bounded secret-scan limit');

  // Precedence 3: runtime / twin / scenario failures (exit 1)
  const runtime = checkRuntimeFailures(receipt, parityState, opts.configRequiredTwins);
  if (runtime.verdict) return runtime.verdict;

  // Precedence 4: required live parity unmet (exit 3)
  if (opts.requireLiveParity) {
    if (receipt.twins.length === 0) return inc('E2E_LIVE_PARITY_UNVERIFIED', 'require_live_parity is active but no twins were recorded', 3);
    const states = receipt.twins.map(t => ({ service: t.service, state: evaluateContractParity(t.contract_parity, nowMs, maxAgeDays) }));
    const stale = states.find(s => s.state === 'stale');
    if (stale) return inc('E2E_LIVE_PARITY_STALE', `twin ${stale.service} contract_parity is stale (> ${maxAgeDays}d or future)`, 3);
    const unverified = states.find(s => s.state !== 'verified');
    if (unverified) return inc('E2E_LIVE_PARITY_UNVERIFIED', `twin ${unverified.service} contract_parity is ${unverified.state}`, 3);
  }

  // Precedence 5: inconclusive / integrity / freshness / completeness (exit 4)
  if (receipt.execution_mode === 'self-reported') return inc('E2E_SELF_REPORTED', 'imported self-reported receipts cannot pass as verified execution');
  if (receipt.command.obs_malformed) return inc('E2E_CONTRACT_UNVERIFIED', 'observation log contained malformed NDJSON record(s)');
  if (receipt.repo.tree_dirty) return inc('E2E_TREE_DIRTY', 'working tree had uncommitted tracked changes during run');
  if (opts.checkArtifactHash && computeArtifactSha256(receipt) !== receipt.artifact_sha256) return inc('E2E_STALE_RECEIPT', 'artifact_sha256 does not match receipt contents');
  if (opts.expectedTreeSha && receipt.repo.tree_sha !== opts.expectedTreeSha) {
    return inc('E2E_STALE_RECEIPT', `receipt tree ${receipt.repo.tree_sha.slice(0, 12)} differs from target ${opts.expectedTreeSha.slice(0, 12)}`);
  }
  const hasManifests = receipt.twins.some(t => t.contract_manifest.length > 0);
  if (opts.repoRoot) {
    for (const t of receipt.twins) {
      for (const entry of t.contract_manifest) {
        const hashed = hashRepoConfinedContract(opts.repoRoot, entry.path);
        if (!hashed.ok) return inc('E2E_CONTRACT_PIN_CHANGED', `twin ${t.service}: ${hashed.reason}`);
        if (hashed.sha256 !== entry.sha256) return inc('E2E_CONTRACT_PIN_CHANGED', `twin ${t.service}: pinned contract ${entry.path} changed on disk`);
      }
    }
  } else if (opts.requireRepoForPins && hasManifests) {
    return inc('E2E_CONTRACT_PIN_CHANGED', 'cannot verify pinned contract_manifest without a git repository or --repo');
  }
  if (!receipt.no_claim || !receipt.no_claim.trim()) return inc('E2E_CONTRACT_UNVERIFIED', 'no_claim scope statement must be non-empty');
  for (const t of receipt.twins) {
    if (!t.base_url) return inc('E2E_CONTRACT_UNVERIFIED', `twin ${t.service} omitted loopback base_url`);
    if (!t.strict_contract_validation) return inc('E2E_CONTRACT_UNVERIFIED', `twin ${t.service} has strict_contract_validation=false`);
    if (t.contract_manifest.length === 0 || t.contract_manifest.some(m => !m || typeof m.path !== 'string' || !VALID_CONTRACT_KINDS.has(m.kind))) {
      return inc('E2E_CONTRACT_UNVERIFIED', `twin ${t.service} lacks verified contract_manifest entries`);
    }
  }
  if (receipt.scenarios.some(s => s.status === 'skip')) return inc('E2E_PARTIAL_SKIP', 'suite contains skipped scenarios');
  const expectedIds = new Set([...(receipt.expected_scenarios ?? []), ...(opts.configExpectedScenarios ?? [])]);
  for (const exp of expectedIds) {
    if (!runtime.seenIds.has(exp)) return inc('E2E_PARTIAL_SKIP', `expected scenario "${exp}" did not run`);
  }
  if (!receipt.scenarios.some(s => s.status === 'pass')) {
    return { status: 'fail', reason: 'E2E_ZERO_RUN', exit_code: 1, parity_state: parityState, detail: 'suite completed with no passing scenarios' };
  }

  // Precedence 6: verified pass (exit 0)
  const advisory: E2eResultCode[] = parityState === 'stale' ? ['E2E_LIVE_PARITY_STALE'] : [];
  return { status: 'pass', reason: 'none', exit_code: 0, parity_state: parityState, ...(advisory.length ? { advisory_warnings: advisory } : {}) };
}

/** Format the single machine-readable verifier sentinel line. */
export function formatE2eReceiptLine(receipt: E2eReceipt, verdict: E2eVerdict = receipt.verdict): string {
  const passed = receipt.scenarios.filter(s => s.status === 'pass').length;
  const violations = receipt.twins.reduce((sum, t) => sum + (t.contract_violations ?? 0), 0);
  const tree12 = (receipt.repo.tree_sha || 'none').slice(0, 12);
  const sha12 = (receipt.artifact_sha256 || 'none').slice(0, 12);
  const parity = verdict.parity_state ?? (receipt.twins.length ? 'local-only' : 'none');
  return `E2E_RECEIPT: ${verdict.status} mode=${receipt.execution_mode} tree=${tree12} scenarios=${passed}/${receipt.scenarios.length} twins=${receipt.twins.length} violations=${violations} parity=${parity} reason=${verdict.reason} sha=${sha12}`;
}

/** Format a stderr diagnostic line with digital-twin anchor and fix clause. */
export function formatE2eError(code: E2eResultCode, detail?: string): string {
  const row = E2E_RESULT_CODES[code];
  return `${code} [digital-twin#${row.anchor}]: ${detail || row.summary}\nfix: ${row.fix}`;
}

export function sanitizeInline(text: string, maxLen = 200): string {
  return text.replace(/[\r\n`<>|\[\]()]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/** Render a safe, inert 2-3 line plain-English Markdown summary (never echoes raw shell commands). */
export function summarizeE2eReceipt(receipt: E2eReceipt, verdict: E2eVerdict, opts: { nowMs?: number; maxParityAgeDays?: number } = {}): string {
  const nowMs = opts.nowMs ?? Date.now();
  const maxAge = opts.maxParityAgeDays ?? DEFAULT_MAX_PARITY_AGE_DAYS;
  const passed = receipt.scenarios.filter(s => s.status === 'pass').length;
  const violations = receipt.twins.reduce((n, t) => n + t.contract_violations, 0);
  const suite = sanitizeInline(receipt.suite, 64);
  const sha12 = receipt.artifact_sha256.slice(0, 12);
  const parityParts = receipt.twins.length
    ? receipt.twins.map(t => {
      const state = evaluateContractParity(t.contract_parity, nowMs, maxAge);
      return `${sanitizeInline(t.service, 32)}: ${state}${t.contract_parity.source ? ` via ${sanitizeInline(String(t.contract_parity.source), 32)}` : ''}`;
    }).join('; ')
    : 'none';
  const reasonNote = verdict.reason === 'none' ? '' : `, reason ${verdict.reason}`;
  return [
    `- **Headless E2E (${suite}):** ${verdict.status} (${receipt.execution_mode}, ${passed}/${receipt.scenarios.length} scenarios, ${receipt.twins.length} twin(s), ${violations} violation(s)${reasonNote}, digest ${sha12})`,
    `- **Contract parity:** ${parityParts}`,
    `- **Not covered:** ${sanitizeInline(receipt.no_claim || 'none declared', 240)}`,
  ].join('\n');
}
