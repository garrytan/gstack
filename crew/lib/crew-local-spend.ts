/**
 * crew-local-spend — streaming JSONL spend accounting, terminal error
 * classification, chunked log recovery and worst-case lane spend queries.
 *
 * Shared by live supervision (crew-local-supervise.ts) and crash recovery
 * (crew-local-state.ts) so live cap checks and post-crash reconciliation
 * always compute identical totals:
 *   - Claude assistant events deduplicate by message.id (max output_tokens)
 *     and price cache writes via lib/pricing.ts anthropicUsageCostUsd;
 *     authoritative result.total_cost_usd supersedes token estimates.
 *   - Codex usage treats input_tokens as inclusive of cached_input_tokens and
 *     output_tokens as inclusive of reasoning_output_tokens (never double-counted).
 *   - Observed ev.model is retained across events.
 */
import * as fs from 'node:fs';
import { anthropicUsageCostUsd, estimateCostUsd, pricingRow, type AnthropicUsage } from '../../lib/pricing';
import { readLedger } from '../../lib/spend-ledger';
import { spendFilePath, type LaneRecord, type LocalHarness } from './crew-local-types';

export const DEFAULT_CLAUDE_FALLBACK_MODEL = 'claude-opus-5-5';
export const DEFAULT_CODEX_FALLBACK_MODEL = 'gpt-6.2-sol';

const CHUNK_BYTES = 64 * 1024;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export interface TerminalStreamError {
  kind: 'spend_cap' | 'failed';
  detail: string;
}

export interface ParsedEventSpend {
  sessionId?: string;
  model?: string;
  cumulativeUsd?: number;
  deltaUsd?: number;
  hasUsage: boolean;
  terminalError?: TerminalStreamError;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numField(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return undefined;
}

function effectiveModelFor(model: string | undefined, harness: LocalHarness): string {
  if (model && pricingRow(model)) return model;
  return harness === 'claude' ? DEFAULT_CLAUDE_FALLBACK_MODEL : DEFAULT_CODEX_FALLBACK_MODEL;
}

function priceCodexUsage(usage: Record<string, unknown>, model: string | undefined): number | undefined {
  const rawInput = numField(usage, ['input_tokens']) ?? 0;
  const cached = numField(usage, ['cached_input_tokens', 'cache_read_input_tokens']) ?? 0;
  // OpenAI/Codex input_tokens includes cached_input_tokens, and output_tokens includes reasoning_output_tokens.
  const uncachedInput = Math.max(0, rawInput - cached);
  const output = numField(usage, ['output_tokens']) ?? 0;
  if (rawInput === 0 && output === 0 && cached === 0) return undefined;
  return round6(estimateCostUsd({ input: uncachedInput, output, cached }, effectiveModelFor(model, 'codex')));
}

function priceClaudeUsage(usage: Record<string, unknown>, model: string | undefined): number | undefined {
  const u = usage as AnthropicUsage;
  const hasAny =
    (u.input_tokens ?? 0) > 0 ||
    (u.output_tokens ?? 0) > 0 ||
    (u.cache_read_input_tokens ?? 0) > 0 ||
    (u.cache_creation_input_tokens ?? 0) > 0 ||
    (u.cache_creation?.ephemeral_5m_input_tokens ?? 0) > 0 ||
    (u.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0;
  if (!hasAny) return undefined;
  const usd = anthropicUsageCostUsd(u, effectiveModelFor(model, 'claude'));
  return usd === undefined ? undefined : round6(usd);
}

function extractTerminalError(harness: LocalHarness, obj: Record<string, unknown>): TerminalStreamError | undefined {
  if (harness === 'claude') {
    const subtype = typeof obj.subtype === 'string' ? obj.subtype : '';
    const detail = typeof obj.result === 'string' && obj.result.trim()
      ? obj.result.trim().slice(0, 240)
      : typeof obj.error === 'string' && obj.error.trim()
        ? obj.error.trim().slice(0, 240)
        : subtype || 'claude reported an error';
    if (subtype === 'error_max_budget_usd') {
      return { kind: 'spend_cap', detail: `claude stopped on --max-budget-usd (${detail})` };
    }
    if (obj.is_error === true || subtype.startsWith('error')) {
      return { kind: 'failed', detail };
    }
    return undefined;
  }
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (type === 'turn.failed' || type === 'error') {
    const errObj = asObj(obj.error);
    const msg = typeof errObj?.message === 'string'
      ? errObj.message
      : typeof obj.message === 'string'
        ? obj.message
        : typeof obj.error === 'string'
          ? obj.error
          : `codex reported ${type}`;
    return { kind: 'failed', detail: msg.slice(0, 240) };
  }
  return undefined;
}

/** Stateful streaming spend and error tracker for one lane attempt (or multi-attempt log). */
export class SpendTracker {
  priorUsd: number;
  observedModel: string | undefined;
  sessionId: string | null = null;
  hasUsage = false;
  terminalError: TerminalStreamError | null = null;

  private authoritativeTotalUsd: number | null = null;
  private directDeltaUsd = 0;
  private claudeByMsgId = new Map<string, { model?: string; usage: AnthropicUsage }>();
  private claudeAnonymousUsd = 0;
  private codexCumulativeUsd = 0;

  constructor(
    private readonly harness: LocalHarness,
    defaultModel?: string | null,
    priorUsd = 0,
  ) {
    this.observedModel = defaultModel ?? undefined;
    this.priorUsd = round6(priorUsd);
  }

  resetAttempt(priorUsd: number): void {
    this.priorUsd = round6(priorUsd);
    this.hasUsage = false;
    this.terminalError = null;
    this.authoritativeTotalUsd = null;
    this.directDeltaUsd = 0;
    this.claudeByMsgId.clear();
    this.claudeAnonymousUsd = 0;
    this.codexCumulativeUsd = 0;
  }

  ingestLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let raw: unknown;
    try { raw = JSON.parse(trimmed); } catch { return; }
    const obj = asObj(raw);
    if (!obj) return;

    if (obj.type === 'gstack_crew_attempt') {
      const prior = typeof obj.prior_spent_usd === 'number' && Number.isFinite(obj.prior_spent_usd)
        ? obj.prior_spent_usd
        : this.priorUsd;
      this.resetAttempt(prior);
      return;
    }

    if (typeof obj.session_id === 'string' && obj.session_id) this.sessionId = obj.session_id;
    else if (typeof obj.thread_id === 'string' && obj.thread_id) this.sessionId = obj.thread_id;

    const msg = asObj(obj.message);
    const evModel = typeof obj.model === 'string' && obj.model && obj.model !== '<synthetic>'
      ? obj.model
      : typeof msg?.model === 'string' && msg.model && msg.model !== '<synthetic>'
        ? msg.model
        : undefined;
    if (evModel) this.observedModel = evModel;

    const termErr = extractTerminalError(this.harness, obj);
    if (termErr) this.terminalError = termErr;

    const totalCost = numField(obj, ['total_cost_usd']);
    if (totalCost !== undefined) {
      this.hasUsage = true;
      this.authoritativeTotalUsd = round6(totalCost);
      return;
    }
    const stepCost = numField(obj, ['cost_usd']);
    if (stepCost !== undefined) {
      this.hasUsage = true;
      this.directDeltaUsd = round6(this.directDeltaUsd + stepCost);
      return;
    }

    if (this.harness === 'codex') {
      const info = asObj(obj.info) ?? asObj(asObj(obj.payload)?.info) ?? asObj(asObj(obj.msg)?.info);
      const snap = asObj(info?.total_token_usage) ?? asObj(obj.usage);
      if (snap) {
        const usd = priceCodexUsage(snap, evModel ?? this.observedModel);
        if (usd !== undefined) {
          this.hasUsage = true;
          this.codexCumulativeUsd = Math.max(this.codexCumulativeUsd, usd);
        }
      }
      return;
    }

    const msgUsage = asObj(msg?.usage);
    if (msgUsage) {
      const msgId = typeof msg?.id === 'string' && msg.id ? msg.id : null;
      const usd = priceClaudeUsage(msgUsage, evModel ?? this.observedModel);
      if (usd !== undefined) {
        this.hasUsage = true;
        if (msgId) {
          const prev = this.claudeByMsgId.get(msgId);
          const outTok = numField(msgUsage, ['output_tokens']) ?? 0;
          const prevOut = prev ? (prev.usage.output_tokens ?? 0) : -1;
          if (!prev || outTok >= prevOut) {
            this.claudeByMsgId.set(msgId, { model: evModel ?? this.observedModel, usage: msgUsage as AnthropicUsage });
          }
        } else {
          this.claudeAnonymousUsd = round6(this.claudeAnonymousUsd + usd);
        }
      }
      return;
    }

    const directUsage = asObj(obj.usage);
    if (directUsage) {
      const usd = priceClaudeUsage(directUsage, evModel ?? this.observedModel);
      if (usd !== undefined) {
        this.hasUsage = true;
        if (obj.type === 'result') this.authoritativeTotalUsd = usd;
        else this.claudeAnonymousUsd = round6(this.claudeAnonymousUsd + usd);
      }
    }
  }

  attemptUsd(): number {
    if (this.authoritativeTotalUsd !== null) return this.authoritativeTotalUsd;
    if (this.harness === 'codex') return round6(Math.max(this.codexCumulativeUsd, this.directDeltaUsd));
    let byIdSum = 0;
    for (const { model, usage } of this.claudeByMsgId.values()) {
      byIdSum += priceClaudeUsage(usage as Record<string, unknown>, model ?? this.observedModel) ?? 0;
    }
    return round6(byIdSum + this.claudeAnonymousUsd + this.directDeltaUsd);
  }

  totalUsd(): number {
    return round6(this.priorUsd + this.attemptUsd());
  }
}

/** Single-line helper for unit tests and inspection. */
export function parseEventSpend(
  harness: LocalHarness,
  line: string,
  defaultModel?: string | null,
): ParsedEventSpend {
  const tracker = new SpendTracker(harness, defaultModel, 0);
  tracker.ingestLine(line);
  const usd = tracker.attemptUsd();
  const isDelta = line.includes('"cost_usd"') && !line.includes('"total_cost_usd"');
  return {
    sessionId: tracker.sessionId ?? undefined,
    model: tracker.observedModel,
    ...(tracker.hasUsage ? (isDelta ? { deltaUsd: usd } : { cumulativeUsd: usd }) : {}),
    hasUsage: tracker.hasUsage,
    ...(tracker.terminalError ? { terminalError: tracker.terminalError } : {}),
  };
}

/** Fold an in-memory JSONL string into total and latest-attempt spend. */
export function summarizeLogSpend(
  harness: LocalHarness,
  text: string,
  defaultModel?: string | null,
  priorUsd = 0,
): { totalUsd: number; attemptUsd: number; hasUsage: boolean; sessionId: string | null; model: string | undefined; terminalError: TerminalStreamError | null } {
  const tracker = new SpendTracker(harness, defaultModel, priorUsd);
  for (const line of text.split('\n')) tracker.ingestLine(line);
  return {
    totalUsd: tracker.totalUsd(),
    attemptUsd: tracker.attemptUsd(),
    hasUsage: tracker.hasUsage,
    sessionId: tracker.sessionId,
    model: tracker.observedModel,
    terminalError: tracker.terminalError,
  };
}

/** Stream-scan a log file from a byte offset without buffering the whole file in RAM. */
export function scanLogFileFromOffset(
  harness: LocalHarness,
  logFile: string,
  offset = 0,
  priorUsd = 0,
  defaultModel?: string | null,
): { totalUsd: number; attemptUsd: number; hasUsage: boolean; sessionId: string | null; model: string | undefined; terminalError: TerminalStreamError | null } {
  const tracker = new SpendTracker(harness, defaultModel, priorUsd);
  if (!fs.existsSync(logFile)) {
    return { totalUsd: tracker.totalUsd(), attemptUsd: 0, hasUsage: false, sessionId: null, model: tracker.observedModel, terminalError: null };
  }
  const stat = fs.statSync(logFile);
  const start = offset > 0 && offset <= stat.size ? offset : 0;
  const fd = fs.openSync(logFile, 'r');
  try {
    const buf = Buffer.alloc(CHUNK_BYTES);
    let pos = start;
    let carry = '';
    while (pos < stat.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK_BYTES, stat.size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const chunk = carry + buf.subarray(0, n).toString('utf8');
      const lines = chunk.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) if (line.length > 0) tracker.ingestLine(line);
    }
    if (carry.trim().length > 0) tracker.ingestLine(carry);
  } finally {
    fs.closeSync(fd);
  }
  return {
    totalUsd: tracker.totalUsd(),
    attemptUsd: tracker.attemptUsd(),
    hasUsage: tracker.hasUsage,
    sessionId: tracker.sessionId,
    model: tracker.observedModel,
    terminalError: tracker.terminalError,
  };
}

/** Sum unknown-settled reservations for one lane in spend.json so unknown spend counts against --spend-cap. */
export function laneUnknownSpendUsd(stateDir: string, laneId: string): number {
  const file = spendFilePath(stateDir);
  if (!fs.existsSync(file)) return 0;
  try {
    const ledger = readLedger(file, null);
    let sum = 0;
    for (const row of ledger.settled) {
      if (row.usd === 'unknown' && (row.label === laneId || row.attempt.startsWith(`${laneId}#`))) {
        sum += row.reserved_usd;
      }
    }
    return round6(sum);
  } catch {
    return 0;
  }
}

/** Worst-case lane spend: known spent_usd plus any unknown-settled reservations. */
export function laneWorstCaseSpendUsd(stateDir: string, lane: Pick<LaneRecord, 'id' | 'spent_usd'>): number {
  return round6(lane.spent_usd + laneUnknownSpendUsd(stateDir, lane.id));
}
