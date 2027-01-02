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
 *   - Transient Codex reconnect errors are cleared by subsequent turn.completed;
 *     Claude terminal errors are scoped strictly to type === 'result'.
 *   - `codex exec --json` tells what a turn cost only when it ends, so a running
 *     worker's answers are read from Codex's own session file (CodexAnswers).
 *   - Live ingestion disables gstack_crew_attempt markers so untrusted stdout
 *     cannot reset prior spend; log recovery clamps prior_spent_usd >= 0.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { newestModel } from '../../lib/model-families';
import { anthropicUsageCostUsd, openaiResponsesUsageCostUsd, pricingRow, type AnthropicUsage } from '../../lib/pricing';
import { readLedger } from '../../lib/spend-ledger';
import { spendFilePath, type LaneRecord, type LocalHarness } from './crew-local-types';

export const DEFAULT_CLAUDE_FALLBACK_MODEL = newestModel('opus');
export const DEFAULT_CODEX_FALLBACK_MODEL = newestModel('astra');

const CHUNK_BYTES = 64 * 1024;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export interface TerminalStreamError {
  kind: 'spend_cap' | 'failed';
  detail: string;
}

// Controller attempt headers in logs are informational only and never reset spend accounting.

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

export function priceCodexUsage(usage: Record<string, unknown>, model: string | undefined): number | undefined {
  const details = asObj(usage.input_tokens_details);
  const rawInput = numField(usage, ['input_tokens']);
  const cached = numField(usage, ['cached_input_tokens', 'cache_read_input_tokens'])
    ?? numField(details, ['cached_tokens']) ?? 0;
  const cacheWrite = numField(usage, ['cache_write_input_tokens', 'cache_write_tokens'])
    ?? numField(details, ['cache_write_tokens']) ?? 0;
  const output = numField(usage, ['output_tokens']) ?? 0;
  if ((rawInput ?? 0) === 0 && output === 0 && cached === 0 && cacheWrite === 0) return undefined;
  const usd = openaiResponsesUsageCostUsd({
    input_tokens: rawInput,
    cached_input_tokens: cached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
  }, effectiveModelFor(model, 'codex'));
  return usd === undefined ? undefined : round6(usd);
}

export function priceClaudeUsage(usage: Record<string, unknown>, model: string | undefined): number | undefined {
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

function updateTerminalError(
  harness: LocalHarness,
  obj: Record<string, unknown>,
  current: TerminalStreamError | null,
): TerminalStreamError | null {
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (harness === 'claude') {
    if (type !== 'result') return current;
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
    return null;
  }
  if (type === 'turn.completed') return null;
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
  return current;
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
  private codexAnswered = false;

  constructor(
    private readonly harness: LocalHarness,
    defaultModel?: string | null,
    priorUsd = 0,
  ) {
    this.observedModel = defaultModel ?? undefined;
    this.priorUsd = round6(Math.max(0, Number.isFinite(priorUsd) ? priorUsd : 0));
  }

  ingestLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let raw: unknown;
    try { raw = JSON.parse(trimmed); } catch { return; }
    const obj = asObj(raw);
    if (!obj) return;

    // Never allow log lines (which include child stdout) to reset or modify priorUsd.
    if (obj.type === 'gstack_crew_attempt') return;

    if (typeof obj.session_id === 'string' && obj.session_id) this.sessionId = obj.session_id;
    else if (typeof obj.thread_id === 'string' && obj.thread_id) this.sessionId = obj.thread_id;

    const msg = asObj(obj.message);
    const evModel = typeof obj.model === 'string' && obj.model && obj.model !== '<synthetic>'
      ? obj.model
      : typeof msg?.model === 'string' && msg.model && msg.model !== '<synthetic>'
        ? msg.model
        : undefined;
    if (evModel) this.observedModel = evModel;

    this.terminalError = updateTerminalError(this.harness, obj, this.terminalError);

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
      const item = asObj(obj.item);
      if (item && item.type !== 'error') this.codexAnswered = true;
      // Turned away before its first answer (an unknown model, say): that cost nothing, and is known.
      if (obj.type === 'turn.failed' && !this.codexAnswered) this.hasUsage = true;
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
    if (this.authoritativeTotalUsd !== null) return Math.max(0, this.authoritativeTotalUsd);
    if (this.harness === 'codex') return round6(Math.max(0, this.codexCumulativeUsd, this.directDeltaUsd));
    let byIdSum = 0;
    for (const { model, usage } of this.claudeByMsgId.values()) {
      byIdSum += priceClaudeUsage(usage as Record<string, unknown>, model ?? this.observedModel) ?? 0;
    }
    return round6(Math.max(0, byIdSum + this.claudeAnonymousUsd + this.directDeltaUsd));
  }

  totalUsd(): number {
    return round6(Math.max(this.priorUsd, this.priorUsd + this.attemptUsd()));
  }
}

/** Stream-scan a structured stdout JSONL log file from a byte offset without buffering the whole file in RAM. */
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

const under = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => path.join(dir, name)) : []);

/** The folders Codex keeps session files in, one per day, oldest first. */
export const codexDayDirs = (env: NodeJS.ProcessEnv): string[] =>
  under(path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'sessions')).flatMap(under).flatMap(under).sort();

/** What a Codex worker's answers cost, each as soon as Codex has written it down; its helpers' threads count too. */
export class CodexAnswers {
  private files = new Map<string, { pos: number; carry: string; mine: boolean | null; model?: string; before: Record<string, number> }>();

  constructor(private readonly env: NodeJS.ProcessEnv, private readonly since: number, private readonly model?: string | null) {}

  /** Dollars since the last look. */
  next(thread: string): number {
    let usd = 0;
    for (const file of codexDayDirs(this.env).slice(-2).flatMap(under)) {
      if (!file.endsWith('.jsonl')) continue;
      let at = this.files.get(file);
      const { size, mtimeMs } = fs.statSync(file);
      if (!at) {
        if (mtimeMs < this.since) continue;
        this.files.set(file, at = { pos: 0, carry: '', mine: null, before: {} });
      }
      if (at.mine === false || size <= at.pos) continue;
      const buf = Buffer.alloc(size - at.pos);
      const fd = fs.openSync(file, 'r');
      try { at.pos += fs.readSync(fd, buf, 0, buf.length, at.pos); } finally { fs.closeSync(fd); }
      const lines = (at.carry + buf.toString('latin1')).split('\n');
      at.carry = lines.pop()!;
      for (const line of lines) {
        if (at.mine !== null && !line.includes('"token_count"') && !line.includes('"turn_context"')) continue;
        let row: any;
        try { row = JSON.parse(line); } catch { continue; }
        if (at.mine === null) at.mine = row.type === 'session_meta' && (row.payload?.session_id ?? row.payload?.id) === thread;
        if (!at.mine) break;
        if (row.type === 'turn_context') at.model = row.payload?.model;
        const total = row.payload?.type === 'token_count' ? row.payload.info?.total_token_usage : undefined;
        if (!total) continue;
        const before = at.before;
        usd += priceCodexUsage(Object.fromEntries(Object.keys(total).map((k) => [k, total[k] - (before[k] ?? 0)])), at.model ?? this.model ?? undefined) ?? 0;
        at.before = total;
      }
    }
    return usd;
  }
}

export function laneLedgerLabel(laneId: string, runId?: string | null): string {
  return runId ? `${laneId}:${runId}` : laneId;
}

/**
 * Sum both unknown-settled reservations AND any open unsettled reservations for
 * one lane run in spend.json; fails closed on corrupt ledger.
 */
export function laneUnknownSpendUsd(stateDir: string, laneId: string, runId?: string | null): number {
  const file = spendFilePath(stateDir);
  if (!fs.existsSync(file)) return 0;
  const ledger = readLedger(file, null);
  const expectedLabel = laneLedgerLabel(laneId, runId);
  const prefix = `${expectedLabel}#`;
  let sum = 0;
  for (const row of ledger.settled) {
    if (row.usd === 'unknown' && (row.label === expectedLabel || row.attempt.startsWith(prefix))) {
      sum += row.reserved_usd;
    }
  }
  for (const row of ledger.reserved) {
    if (row.label === expectedLabel || row.attempt.startsWith(prefix)) {
      sum += row.estimate_usd;
    }
  }
  return round6(sum);
}

/** Worst-case lane spend: known spent_usd plus any unknown-settled reservations for this run_id. */
export function laneWorstCaseSpendUsd(stateDir: string, lane: Pick<LaneRecord, 'id' | 'run_id' | 'spent_usd'>): number {
  return round6(lane.spent_usd + laneUnknownSpendUsd(stateDir, lane.id, lane.run_id));
}
