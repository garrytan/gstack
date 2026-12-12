/**
 * Formatting, single content-filter pass, trace writing, and artifact
 * persistence helpers for headless `$B run-code`.
 *
 * Kept separate from run-code.ts so both modules stay compact and under the
 * module-size ratchet.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveStateRoot } from '../../lib/state-root';
import { wrapUntrustedContent } from './commands';
import { runContentFilters } from './content-security';
import { validateOutputPath } from './path-security';
import { TEMP_DIR } from './platform';
import {
  formatTargetRecoveryGuidance,
  runCodeDocAnchor,
  type RunCodeArtifactRecord,
  type RunCodeErrorCode,
  type RunCodeJsonEnvelope,
} from './run-code-constants';

export interface RunCodeCommandResult {
  status: number;
  result: string;
  headers?: Record<string, string>;
  json?: boolean;
  didNotReachPage?: boolean;
  /** Safe operational metadata attached for server.ts activity/audit redaction. */
  runCodeMeta?: {
    scriptBytes: number;
    timeoutMs: number;
    code: string;
    safe_to_retry: boolean;
    durationMs: number;
    status: 'ok' | 'error';
    tabId: number | null;
    artifactCount: number;
  };
}

export interface StagedArtifactInput {
  name: string;
  tempPath: string;
  bytes: number;
  kind: 'artifact' | 'download';
}

export interface PersistArtifactsOutcome {
  confirmed: RunCodeArtifactRecord[];
  failed?: { name: string; error: string };
}

function sanitizeDestName(rawName: string, used: Set<string>): string {
  const base = path.basename(rawName).replace(/[^A-Za-z0-9._-]/g, '_') || 'artifact';
  const safe = base.startsWith('.') ? `artifact${base}` : base;
  if (!used.has(safe)) {
    used.add(safe);
    return safe;
  }
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  for (let i = 2; i < 1000; i++) {
    const cand = `${stem}-${i}${ext}`;
    if (!used.has(cand)) {
      used.add(cand);
      return cand;
    }
  }
  const fallback = `${stem}-${Date.now()}${ext}`;
  used.add(fallback);
  return fallback;
}

/**
 * Copy staged worker artifacts & bridged downloads into the durable output
 * directory (`--out <dir>` or default `<TEMP_DIR>/browse-artifacts-<runId>`).
 * Retains every confirmed write and reports any partial failure explicitly.
 */
export function persistRunCodeArtifacts(
  staged: StagedArtifactInput[],
  outDir: string | null,
  runId: string,
): PersistArtifactsOutcome {
  if (staged.length === 0) return { confirmed: [] };
  const targetDir = outDir ? path.resolve(outDir) : path.join(TEMP_DIR, `browse-artifacts-${runId}`);
  try {
    validateOutputPath(targetDir);
    fs.mkdirSync(targetDir, { recursive: true });
  } catch (err: any) {
    return { confirmed: [], failed: { name: '(output-dir)', error: err?.message || String(err) } };
  }

  const confirmed: RunCodeArtifactRecord[] = [];
  const used = new Set<string>();
  for (const item of staged) {
    let writtenRecord: RunCodeArtifactRecord | null = null;
    let lastName = item.name;
    let lastErr: any = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      const candidate = sanitizeDestName(item.name, used);
      lastName = candidate;
      const destPath = path.join(targetDir, candidate);
      try {
        validateOutputPath(destPath);
        fs.copyFileSync(item.tempPath, destPath, fs.constants.COPYFILE_EXCL);
        const stat = fs.statSync(destPath);
        writtenRecord = { name: candidate, path: destPath, bytes: stat.size, kind: item.kind };
        break;
      } catch (err: any) {
        if (err?.code === 'EEXIST') continue;
        lastErr = err;
        break;
      }
    }
    if (!writtenRecord) {
      return {
        confirmed,
        failed: { name: lastName, error: lastErr?.message || 'Unable to allocate unique artifact filename in output directory' },
      };
    }
    confirmed.push(writtenRecord);
  }
  return { confirmed };
}

/** Write a sanitized worker failure trace to $GSTACK_STATE_ROOT/browse/run-code/<runId>.log (0o600). */
export function writeWorkerFailureTrace(
  runId: string,
  info: { phase: string; cause: string; bunVersion: string; playwrightVersion: string; tabId: number | null },
): string | null {
  try {
    const stateRoot = resolveStateRoot();
    const traceDir = path.join(stateRoot, 'browse', 'run-code');
    fs.mkdirSync(traceDir, { recursive: true, mode: 0o700 });
    const tracePath = path.join(traceDir, `${runId}.log`);
    const safeCause = info.cause.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ').slice(0, 1200);
    const body = [
      `run_id=${runId}`,
      `ts=${new Date().toISOString()}`,
      `phase=${info.phase}`,
      `tab_id=${info.tabId ?? 'none'}`,
      `bun=${info.bunVersion}`,
      `playwright_core=${info.playwrightVersion}`,
      `cause=${safeCause}`,
    ].join('\n') + '\n';
    fs.writeFileSync(tracePath, body, { mode: 0o600 });
    return tracePath;
  } catch {
    return null;
  }
}

export function buildErrorResult(opts: {
  status: number;
  code: RunCodeErrorCode;
  message: string;
  fix: string;
  jsonMode: boolean;
  safeToRetry: boolean;
  durationMs: number;
  dispatchedOps: number;
  tabId: number | null;
  scriptBytes: number;
  timeoutMs: number;
  artifacts?: RunCodeArtifactRecord[];
  logs?: string[];
  warnings?: string[];
  headers?: Record<string, string>;
  originUrl?: string;
  filterText?: boolean;
}): RunCodeCommandResult {
  const doc = runCodeDocAnchor(opts.code);
  const artifacts = opts.artifacts ?? [];
  const logs = opts.logs ?? [];
  let warnings = opts.warnings ? [...opts.warnings] : [];
  let message = opts.message;

  if (opts.filterText && opts.originUrl) {
    const combined = [message, ...logs].join('\n');
    const fr = runContentFilters(combined, opts.originUrl, 'run-code');
    if (fr.warnings.length > 0) warnings = [...warnings, ...fr.warnings];
    if (fr.blocked) {
      return buildContentBlockedResult({
        jsonMode: opts.jsonMode,
        safeToRetry: opts.safeToRetry,
        durationMs: opts.durationMs,
        dispatchedOps: opts.dispatchedOps,
        tabId: opts.tabId,
        scriptBytes: opts.scriptBytes,
        timeoutMs: opts.timeoutMs,
        artifacts,
        warnings,
        reason: fr.message ?? 'Content blocked by security policy',
      });
    }
  }

  const envelope: RunCodeJsonEnvelope = {
    ok: false,
    code: opts.code,
    untrusted: true,
    warnings,
    ...(logs.length > 0 ? { logs } : {}),
    artifacts,
    duration_ms: opts.durationMs,
    dispatched_ops: opts.dispatchedOps,
    safe_to_retry: opts.safeToRetry,
    error: { code: opts.code, message, fix: opts.fix, doc },
  };

  const meta = {
    scriptBytes: opts.scriptBytes,
    timeoutMs: opts.timeoutMs,
    code: opts.code,
    safe_to_retry: opts.safeToRetry,
    durationMs: opts.durationMs,
    status: 'error' as const,
    tabId: opts.tabId,
    artifactCount: artifacts.length,
  };

  if (opts.jsonMode) {
    return {
      status: opts.status,
      json: true,
      headers: opts.headers,
      didNotReachPage: opts.safeToRetry,
      result: JSON.stringify(envelope),
      runCodeMeta: meta,
    };
  }

  const lines = [
    `${opts.code}: ${message}`,
    `safe_to_retry: ${opts.safeToRetry} | dispatched_ops: ${opts.dispatchedOps} | duration_ms: ${opts.durationMs}`,
  ];
  if (artifacts.length > 0) {
    lines.push(`artifacts: ${artifacts.map((a) => `${a.name}=${a.path} (${a.bytes}B)`).join(', ')}`);
  }
  lines.push(`fix: ${opts.fix}`);
  lines.push(`doc: ${doc}`);

  return {
    status: opts.status,
    json: true,
    headers: opts.headers,
    didNotReachPage: opts.safeToRetry,
    result: JSON.stringify({ error: lines.join('\n'), code: opts.code, safe_to_retry: opts.safeToRetry }),
    runCodeMeta: meta,
  };
}

export function buildContentBlockedResult(opts: {
  jsonMode: boolean;
  safeToRetry: boolean;
  durationMs: number;
  dispatchedOps: number;
  tabId: number | null;
  scriptBytes: number;
  timeoutMs: number;
  artifacts: RunCodeArtifactRecord[];
  warnings: string[];
  reason: string;
}): RunCodeCommandResult {
  const code: RunCodeErrorCode = 'RUN_CODE_CONTENT_BLOCKED';
  const fix = formatTargetRecoveryGuidance(
    opts.tabId,
    'Output was withheld by content filters (script already ran).',
  );
  return buildErrorResult({
    status: 403,
    code,
    message: `Output withheld by content security filter: ${opts.reason}`,
    fix,
    jsonMode: opts.jsonMode,
    safeToRetry: opts.safeToRetry,
    durationMs: opts.durationMs,
    dispatchedOps: opts.dispatchedOps,
    tabId: opts.tabId,
    scriptBytes: opts.scriptBytes,
    timeoutMs: opts.timeoutMs,
    artifacts: opts.artifacts,
    warnings: opts.warnings,
    filterText: false,
  });
}

/**
 * Single content-filter owner for successful run-code outputs.
 * Runs runContentFilters ONCE over serialized result + logs, returning either:
 *   - HTTP 403 RUN_CODE_CONTENT_BLOCKED (withholding output, preserving safe_to_retry: false)
 *   - HTTP 200 strict JSON envelope (--json)
 *   - HTTP 200 untrusted-wrapped text output
 */
export function buildSuccessResult(opts: {
  resultValue: unknown;
  logs: string[];
  artifacts: RunCodeArtifactRecord[];
  jsonMode: boolean;
  durationMs: number;
  dispatchedOps: number;
  originUrl: string;
  tabId: number | null;
  scriptBytes: number;
  timeoutMs: number;
  executionStarted: boolean;
  warnings?: string[];
}): RunCodeCommandResult {
  const renderedResult = typeof opts.resultValue === 'string'
    ? opts.resultValue
    : JSON.stringify(opts.resultValue, null, 2);
  const filterPayload = [renderedResult ?? '', ...opts.logs].join('\n');
  const filterResult = runContentFilters(filterPayload, opts.originUrl, 'run-code');
  if (filterResult.blocked) {
    return buildContentBlockedResult({
      jsonMode: opts.jsonMode,
      safeToRetry: !opts.executionStarted,
      durationMs: opts.durationMs,
      dispatchedOps: opts.dispatchedOps,
      tabId: opts.tabId,
      scriptBytes: opts.scriptBytes,
      timeoutMs: opts.timeoutMs,
      artifacts: opts.artifacts,
      warnings: filterResult.warnings,
      reason: filterResult.message ?? 'Content blocked by security policy',
    });
  }

  const meta = {
    scriptBytes: opts.scriptBytes,
    timeoutMs: opts.timeoutMs,
    code: 'OK',
    safe_to_retry: false,
    durationMs: opts.durationMs,
    status: 'ok' as const,
    tabId: opts.tabId,
    artifactCount: opts.artifacts.length,
  };

  const allWarnings = [...(opts.warnings ?? []), ...filterResult.warnings];
  if (opts.jsonMode) {
    const envelope: RunCodeJsonEnvelope = {
      ok: true,
      untrusted: true,
      warnings: allWarnings,
      result: opts.resultValue,
      ...(opts.logs.length > 0 ? { logs: opts.logs } : {}),
      artifacts: opts.artifacts,
      duration_ms: opts.durationMs,
      dispatched_ops: opts.dispatchedOps,
      safe_to_retry: false,
    };
    return {
      status: 200,
      json: true,
      result: JSON.stringify(envelope),
      runCodeMeta: meta,
    };
  }

  const sections: string[] = [];
  if (allWarnings.length > 0) {
    sections.push(`CONTENT WARNINGS: ${allWarnings.join('; ')}`);
  }
  if (opts.logs.length > 0) {
    sections.push(opts.logs.join('\n'));
  }
  if (opts.resultValue !== null && opts.resultValue !== undefined) {
    sections.push(renderedResult);
  }
  const wrapped = sections.length > 0
    ? wrapUntrustedContent(sections.join('\n'), opts.originUrl || 'run-code')
    : '';
  const outLines: string[] = [];
  if (wrapped) outLines.push(wrapped);
  for (const a of opts.artifacts) {
    outLines.push(`SAVED=${a.path} bytes=${a.bytes} kind=${a.kind}`);
  }
  if (outLines.length === 0) outLines.push('OK');
  return {
    status: 200,
    json: false,
    result: outLines.join('\n'),
    runCodeMeta: meta,
  };
}
