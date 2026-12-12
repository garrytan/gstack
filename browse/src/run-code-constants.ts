/**
 * Shared constants, closed RUN_CODE_* error codes, CLI argument parsing,
 * and metadata redaction for headless `$B run-code`.
 *
 * All resource and timeout ceilings are fixed v1 constants (no env overrides).
 */

export const RUN_CODE_DEFAULT_TIMEOUT_MS = 30_000;
export const RUN_CODE_MIN_TIMEOUT_MS = 1_000;
export const RUN_CODE_MAX_TIMEOUT_MS = 120_000;
export const RUN_CODE_HTTP_HEADROOM_MS = 15_000;
export const RUN_CODE_MAX_CONCURRENT = 4;
export const RUN_CODE_MAX_RSS_BYTES = 512 * 1024 * 1024;
export const RUN_CODE_RSS_POLL_MS = 250;
export const RUN_CODE_MAX_RESULT_BYTES = 128 * 1024;
export const RUN_CODE_MAX_LOG_BYTES = 64 * 1024;
export const RUN_CODE_MAX_INBOUND_FRAME_BYTES = 16 * 1024 * 1024;
export const RUN_CODE_MAX_OUTBOUND_QUEUE_BYTES = 32 * 1024 * 1024;
export const RUN_CODE_MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
export const RUN_CODE_MAX_ARTIFACT_COUNT = 20;
export const RUN_CODE_DETACH_TIMEOUT_MS = 2_000;
export const RUN_CODE_DIAG_RESERVE_MS = 500;
export const RUN_CODE_HEALTH_PROBE_MS = 1_000;
export const RUN_CODE_RETRY_AFTER_SEC = 2;
export const RUN_CODE_SCOPED_SESSION_ID = 'scoped-tab-1';
export const RUN_CODE_SCOPED_CONTEXT_ID = 'scoped-context-1';

export const RUN_CODE_ERROR_CODES = [
  'RUN_CODE_NO_SCRIPT',
  'RUN_CODE_USAGE',
  'RUN_CODE_NESTED',
  'RUN_CODE_SYNTAX',
  'RUN_CODE_SCRIPT_ERROR',
  'RUN_CODE_TIMEOUT',
  'RUN_CODE_MEMORY',
  'RUN_CODE_BUSY',
  'RUN_CODE_TAB_BUSY',
  'RUN_CODE_TAB_NOT_FOUND',
  'RUN_CODE_TAB_CLOSED',
  'RUN_CODE_TAB_QUARANTINED',
  'RUN_CODE_DENIED',
  'RUN_CODE_HEADED_UNSUPPORTED',
  'RUN_CODE_WINDOWS_UNSUPPORTED',
  'RUN_CODE_CONTENT_BLOCKED',
  'RUN_CODE_ARTIFACT_LIMIT',
  'RUN_CODE_WORKER_FAILED',
  'RUN_CODE_IPC_BACKPRESSURE',
  'RUN_CODE_OUTCOME_UNKNOWN',
] as const;

export type RunCodeErrorCode = typeof RUN_CODE_ERROR_CODES[number];

export interface RunCodeArtifactRecord {
  name: string;
  path: string;
  bytes: number;
  kind: 'artifact' | 'download';
}

export interface RunCodeErrorPayload {
  code: RunCodeErrorCode;
  message: string;
  fix: string;
  doc: string;
}

export interface RunCodeJsonEnvelope {
  ok: boolean;
  code?: RunCodeErrorCode;
  untrusted: true;
  warnings: string[];
  result?: unknown;
  logs?: string[];
  artifacts: RunCodeArtifactRecord[];
  duration_ms: number;
  dispatched_ops: number;
  safe_to_retry: boolean;
  error?: RunCodeErrorPayload;
}

export interface ParsedRunCodeArgs {
  script: string | null;
  fromStdin: boolean;
  filePath: string | null;
  timeoutMs: number;
  outDir: string | null;
  json: boolean;
}

export type ParseRunCodeResult =
  | { ok: true; parsed: ParsedRunCodeArgs }
  | { ok: false; code: 'RUN_CODE_NO_SCRIPT' | 'RUN_CODE_USAGE'; message: string; fix: string };

/** Derive CLI AbortSignal timeout from one shared formula. */
export function computeRunCodeHttpTimeoutMs(workerTimeoutMs: number): number {
  const clamped = Math.min(RUN_CODE_MAX_TIMEOUT_MS, Math.max(RUN_CODE_MIN_TIMEOUT_MS, workerTimeoutMs));
  return clamped + RUN_CODE_HTTP_HEADROOM_MS;
}

/** Derive Bun server.timeout(req, seconds) from one shared formula (<= Bun 255s cap). */
export function computeRunCodeServerTimeoutSec(workerTimeoutMs: number): number {
  const totalMs = computeRunCodeHttpTimeoutMs(workerTimeoutMs);
  return Math.min(255, Math.ceil(totalMs / 1000));
}

const RUN_CODE_DOC_ANCHORS: Record<RunCodeErrorCode, string> = {
  RUN_CODE_NO_SCRIPT: 'docs/troubleshooting.md#browse-run-code-no-script',
  RUN_CODE_USAGE: 'docs/troubleshooting.md#browse-run-code-usage',
  RUN_CODE_NESTED: 'docs/troubleshooting.md#browse-run-code-nested',
  RUN_CODE_SYNTAX: 'docs/troubleshooting.md#browse-run-code-syntax',
  RUN_CODE_SCRIPT_ERROR: 'docs/troubleshooting.md#browse-run-code-script-error',
  RUN_CODE_TIMEOUT: 'docs/troubleshooting.md#browse-run-code-timeout',
  RUN_CODE_MEMORY: 'docs/troubleshooting.md#browse-run-code-memory',
  RUN_CODE_BUSY: 'docs/troubleshooting.md#browse-run-code-busy',
  RUN_CODE_TAB_BUSY: 'docs/troubleshooting.md#browse-run-code-tab-busy',
  RUN_CODE_TAB_NOT_FOUND: 'docs/troubleshooting.md#browse-run-code-tab-not-found',
  RUN_CODE_TAB_CLOSED: 'docs/troubleshooting.md#browse-run-code-tab-closed',
  RUN_CODE_TAB_QUARANTINED: 'docs/troubleshooting.md#browse-run-code-tab-quarantined',
  RUN_CODE_DENIED: 'docs/troubleshooting.md#browse-run-code-denied',
  RUN_CODE_HEADED_UNSUPPORTED: 'docs/troubleshooting.md#browse-run-code-headed-unsupported',
  RUN_CODE_WINDOWS_UNSUPPORTED: 'docs/troubleshooting.md#browse-run-code-windows-unsupported',
  RUN_CODE_CONTENT_BLOCKED: 'docs/troubleshooting.md#browse-run-code-content-blocked',
  RUN_CODE_ARTIFACT_LIMIT: 'docs/troubleshooting.md#browse-run-code-artifact-limit',
  RUN_CODE_WORKER_FAILED: 'docs/troubleshooting.md#browse-run-code-worker-failed',
  RUN_CODE_IPC_BACKPRESSURE: 'docs/troubleshooting.md#browse-run-code-ipc-backpressure',
  RUN_CODE_OUTCOME_UNKNOWN: 'docs/troubleshooting.md#browse-run-code-outcome-unknown',
};

export function runCodeDocAnchor(code: RunCodeErrorCode): string {
  return RUN_CODE_DOC_ANCHORS[code];
}

/**
 * Parse `$B run-code` arguments. Used by both CLI preflight and daemon
 * validation so flag semantics cannot diverge. Never echoes secret script
 * text in error messages.
 */
export function parseRunCodeArgs(args: string[]): ParseRunCodeResult {
  let timeoutMs = RUN_CODE_DEFAULT_TIMEOUT_MS;
  let outDir: string | null = null;
  let json = false;
  let filePath: string | null = null;
  let fromStdin = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const raw = arg === '--timeout' ? args[++i] : arg.slice('--timeout='.length);
      if (raw === undefined || !/^\d+$/.test(raw)) {
        return {
          ok: false,
          code: 'RUN_CODE_USAGE',
          message: `Invalid --timeout value ${JSON.stringify((raw ?? '').slice(0, 32))}: expected integer milliseconds (${RUN_CODE_MIN_TIMEOUT_MS}..${RUN_CODE_MAX_TIMEOUT_MS}).`,
          fix: 'Pass --timeout 30000 (between 1000 and 120000 ms).',
        };
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < RUN_CODE_MIN_TIMEOUT_MS || parsed > RUN_CODE_MAX_TIMEOUT_MS) {
        return {
          ok: false,
          code: 'RUN_CODE_USAGE',
          message: `--timeout ${raw} is out of range (${RUN_CODE_MIN_TIMEOUT_MS}..${RUN_CODE_MAX_TIMEOUT_MS} ms).`,
          fix: 'Pass --timeout 30000 (max 120000 ms).',
        };
      }
      timeoutMs = parsed;
      continue;
    }
    if (arg === '--out' || arg.startsWith('--out=')) {
      const raw = arg === '--out' ? args[++i] : arg.slice('--out='.length);
      if (!raw) {
        return {
          ok: false,
          code: 'RUN_CODE_USAGE',
          message: 'Missing directory path after --out.',
          fix: 'Pass --out /tmp/qa-artifacts.',
        };
      }
      outDir = raw;
      continue;
    }
    if (arg === '--file' || arg.startsWith('--file=')) {
      const raw = arg === '--file' ? args[++i] : arg.slice('--file='.length);
      if (!raw) {
        return {
          ok: false,
          code: 'RUN_CODE_USAGE',
          message: 'Missing script file path after --file.',
          fix: 'Pass --file ./flow.js or inline script text.',
        };
      }
      filePath = raw;
      continue;
    }
    if (arg === '-') {
      fromStdin = true;
      continue;
    }
    if (arg.startsWith('--')) {
      return {
        ok: false,
        code: 'RUN_CODE_USAGE',
        message: `Unknown run-code flag ${JSON.stringify(arg.slice(0, 40))}.`,
        fix: "Supported flags: --timeout <ms>, --out <dir>, --file <path>, --json. Example: $B run-code 'return page.title()'",
      };
    }
    positional.push(arg);
  }

  const inputSources = (filePath ? 1 : 0) + (fromStdin ? 1 : 0) + (positional.length > 0 ? 1 : 0);
  if (inputSources === 0) {
    return {
      ok: false,
      code: 'RUN_CODE_NO_SCRIPT',
      message: 'No script provided to run-code (bare invocation does not read stdin implicitly).',
      fix: "Run $B run-code 'return page.title()' or pass '-' to read from stdin or --file <path>.",
    };
  }
  if (inputSources > 1) {
    return {
      ok: false,
      code: 'RUN_CODE_USAGE',
      message: 'Specify exactly one script input: inline script, --file <path>, or - (stdin).',
      fix: "Use one source, e.g. $B run-code 'return page.title()'",
    };
  }
  if (positional.length > 1) {
    return {
      ok: false,
      code: 'RUN_CODE_USAGE',
      message: `Expected a single inline script argument, received ${positional.length}.`,
      fix: "Quote your script as one argument: $B run-code 'return page.title()'",
    };
  }

  return {
    ok: true,
    parsed: {
      script: positional[0] ?? null,
      fromStdin,
      filePath,
      timeoutMs,
      outDir,
      json,
    },
  };
}

export interface RunCodeAuditMeta {
  scriptBytes: number;
  timeoutMs: number;
  code: string;
  safe_to_retry: boolean;
  durationMs: number;
  status: 'ok' | 'error';
  tabId: number | null;
  artifactCount: number;
}

/**
 * Scrub run-code arguments/results/errors down to safe operational metadata
 * before emitting activity events or writing audit entries. Never retains
 * script source, return payload, or raw error text.
 */
export interface RunCodeArtifactBudget {
  readonly maxCount: number;
  readonly maxBytes: number;
  tryReserveFile(): { ok: true; count: number } | { ok: false; actual: number; limit: number };
  tryReserveBytes(delta: number): { ok: true; totalBytes: number } | { ok: false; actual: number; limit: number };
  releaseFile(bytesToRelease?: number): void;
  usedCount(): number;
  usedBytes(): number;
}

/** Shared daemon-owned per-run artifact & download budget (20 files / 50 MB combined). */
export function createArtifactBudget(
  maxCount = RUN_CODE_MAX_ARTIFACT_COUNT,
  maxBytes = RUN_CODE_MAX_ARTIFACT_BYTES,
): RunCodeArtifactBudget {
  let count = 0;
  let bytes = 0;
  return {
    maxCount,
    maxBytes,
    tryReserveFile() {
      if (count + 1 > maxCount) return { ok: false, actual: count + 1, limit: maxCount };
      count++;
      return { ok: true, count };
    },
    tryReserveBytes(delta: number) {
      const add = Math.max(0, delta);
      if (bytes + add > maxBytes) return { ok: false, actual: bytes + add, limit: maxBytes };
      bytes += add;
      return { ok: true, totalBytes: bytes };
    },
    releaseFile(bytesToRelease = 0) {
      count = Math.max(0, count - 1);
      bytes = Math.max(0, bytes - Math.max(0, bytesToRelease));
    },
    usedCount: () => count,
    usedBytes: () => bytes,
  };
}

const ALREADY_REDACTED_RC_TOKEN = /^(?:scriptBytes=\d+|timeoutMs=\d+|code=[A-Z0-9_]+)$/;

/** Recognize pre-redacted run-code operational metadata so activity/audit never double-redact it. */
export function isAlreadyRedactedRunCodeArgs(args: string[]): boolean {
  return args.length > 0 && args.every((a) => ALREADY_REDACTED_RC_TOKEN.test(a));
}

export function redactRunCodeArgsForLog(args: string[]): string[] {
  if (isAlreadyRedactedRunCodeArgs(args)) return [...args];
  const parsed = parseRunCodeArgs(args);
  if (parsed.ok) {
    const scriptBytes = parsed.parsed.script ? Buffer.byteLength(parsed.parsed.script, 'utf8') : 0;
    const parts = [`scriptBytes=${scriptBytes}`, `timeoutMs=${parsed.parsed.timeoutMs}`];
    if (parsed.parsed.json) parts.push('json=true');
    if (parsed.parsed.outDir) parts.push('out=[SET]');
    return parts;
  }
  const approxBytes = args.reduce((sum, a) => sum + Buffer.byteLength(String(a), 'utf8'), 0);
  return [`scriptBytes=${approxBytes}`, `code=${parsed.code}`];
}

export function formatRunCodeMetaSummary(meta: RunCodeAuditMeta): string {
  return JSON.stringify({
    scriptBytes: meta.scriptBytes,
    timeoutMs: meta.timeoutMs,
    code: meta.code,
    safe_to_retry: meta.safe_to_retry,
    durationMs: meta.durationMs,
    status: meta.status,
    tabId: meta.tabId,
    artifactCount: meta.artifactCount,
  });
}

export function formatTargetRecoveryGuidance(tabId: number | null, extraPrefix?: string): string {
  const tabFlag = tabId !== null ? ` --tab-id ${tabId}` : '';
  const prefix = extraPrefix ? `${extraPrefix} ` : '';
  return `${prefix}Verify actual state with $B snapshot -i${tabFlag} / $B url${tabFlag}; if target or outcome cannot be confirmed, stop and ask; retry at most once only after proving no effect.`;
}

/** Strictly parse a positive integer tab ID (rejects "typo", "3x", "0", "-1", floats). */
export function parseStrictPositiveTabId(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  }
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  return null;
}

function tokenizePipeChainSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < segment.length) { cur += segment[++i]!; continue; }
      if (ch === quote) { quote = null; continue; }
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/** Recursively detect nested run-code inside chain, tab-each, or /batch structures before step 0. */
export function containsNestedRunCode(
  command: string,
  args: string[] | undefined,
  canonicalize: (name: string) => string,
  depth = 0,
): boolean {
  if (depth > 8 || typeof command !== 'string') return false;
  const canonical = canonicalize(command);
  if (canonical === 'run-code') return true;
  if (!Array.isArray(args) || args.length === 0) return false;
  if (canonical === 'tab-each') {
    return containsNestedRunCode(args[0]!, args.slice(1), canonicalize, depth + 1);
  }
  if (canonical === 'chain') {
    const raw = args[0] ?? '';
    let subcommands: string[][] = [];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) subcommands = parsed.filter((c): c is string[] => Array.isArray(c) && c.length > 0);
    } catch {
      subcommands = raw.split(' | ').map((s) => tokenizePipeChainSegment(s.trim())).filter((c) => c.length > 0);
    }
    return subcommands.some((c) => containsNestedRunCode(String(c[0]), c.slice(1).map(String), canonicalize, depth + 1));
  }
  return false;
}
