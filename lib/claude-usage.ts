/**
 * claude-usage — the Claude Code meter for the /ship budget (GSTA-152 D1). A
 * live-session reader beside lib/claude-journal-records.ts (record identity and
 * ownership) and lib/claude-public-transcript.ts (question metadata): it only
 * sums `message.usage`. A session is bound explicitly, by `--session <id>` or by
 * a nonce the agent echoed once (zero or several matching journals refuse).
 * Its journal, its subagent journals (`<session>/subagents/*.jsonl`) and the
 * journals of headless children the handoff recorded all count. Each API call
 * is counted once per (message.id, requestId) at the maximum of each usage
 * field, which folds streaming duplicates and the copies a compaction or fork
 * writes into another journal; compaction summaries carry no charge. Reads are
 * incremental from a stored offset, guarded by a hash of the file's first
 * bytes: a rewritten journal is read again from the start.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { anthropicUsageCostUsd } from './pricing';
import type { CostSnapshot } from './ship-budget';

const FIELDS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'] as const;
const PREFIX_BYTES = 4096;
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ModelUsageTotals {
  input: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_write_unsplit: number;
  output: number;
}

export interface ClaudeMeterState {
  schema_version: 1;
  config_dir: string;
  sessions: string[];
  files: Record<string, { offset: number; prefix_len: number; prefix: string }>;
  keys: Record<string, number[]>;
  last_key: string | null;
  root_totals?: [number, number, number, number];
  root_turns?: number;
  subagent_files?: number;
  by_model?: Record<string, ModelUsageTotals>;
  attribution_incomplete?: boolean;
}

export const claudeConfigDir = (env: NodeJS.ProcessEnv = process.env) => env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');

function projectDirs(configDir: string): string[] {
  const projects = path.join(configDir, 'projects');
  try { return fs.readdirSync(projects, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(projects, d.name)); }
  catch { return []; }
}

/** Journals named for a session id, across project directories. */
export function sessionJournals(configDir: string, session: string): string[] {
  if (!SESSION.test(session)) return [];
  return projectDirs(configDir).map(d => path.join(d, `${session}.jsonl`)).filter(f => fs.existsSync(f));
}

/** Sessions whose journal contains the nonce; the caller refuses unless exactly one matches. */
export function nonceSessions(configDir: string, nonce: string): string[] {
  if (!/^[A-Za-z0-9_-]{8,}$/.test(nonce)) return [];
  const found = new Set<string>();
  for (const dir of projectDirs(configDir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl') || !SESSION.test(name.slice(0, -6))) continue;
      if (fs.readFileSync(path.join(dir, name), 'utf8').includes(nonce)) found.add(name.slice(0, -6));
    }
  }
  return [...found];
}

/** A session's own journal first, then its subagent journals. */
export function sessionFiles(configDir: string, session: string): string[] {
  return sessionJournals(configDir, session).flatMap(main => {
    const sub = path.join(path.dirname(main), session, 'subagents');
    let extra: string[] = [];
    try { extra = fs.readdirSync(sub).filter(n => n.endsWith('.jsonl')).sort().map(n => path.join(sub, n)); } catch {}
    return [main, ...extra];
  });
}

export function newMeterState(configDir: string, sessions: string[]): ClaudeMeterState {
  return {
    schema_version: 1, config_dir: configDir, sessions: [...sessions], files: {}, keys: {}, last_key: null,
    root_totals: [0, 0, 0, 0], root_turns: 0, subagent_files: 0, by_model: {},
  };
}

function prefixHash(fd: number, length: number): string {
  const buf = Buffer.alloc(length);
  fs.readSync(fd, buf, 0, buf.length, 0);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const finiteNonNeg = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

function absorb(state: ClaudeMeterState, line: string, isRoot: boolean): void {
  if (!line.includes('"usage"')) return;
  let rec: any;
  try { rec = JSON.parse(line); } catch { return; }
  if (rec?.type !== 'assistant' || rec.isCompactSummary || typeof rec.message?.usage !== 'object' || rec.message.usage === null) return;
  const key = `${rec.message.id ?? rec.uuid}|${rec.requestId ?? ''}`;
  const isNew = !(key in state.keys);
  const prev = state.keys[key] ?? [0, 0, 0, 0];
  const next = FIELDS.map((f, i) => Math.max(prev[i]!, Number.isFinite(rec.message.usage[f]) ? Number(rec.message.usage[f]) : 0));
  state.keys[key] = next;
  const d0 = next[0]! - prev[0]!, d1 = next[1]! - prev[1]!, d2 = next[2]! - prev[2]!, d3 = next[3]! - prev[3]!;
  if (isRoot && !rec.isSidechain) {
    state.last_key = key;
    if (isNew) state.root_turns = (state.root_turns ?? 0) + 1;
    const rt = (state.root_totals ??= [0, 0, 0, 0]);
    rt[0] += d0; rt[1] += d1; rt[2] += d2; rt[3] += d3;
  }
  if (d0 === 0 && d1 === 0 && d2 === 0 && d3 === 0) return;
  const rawModel = typeof rec.message.model === 'string' && rec.message.model.trim() && rec.message.model !== '<synthetic>' ? rec.message.model.trim() : 'unknown';
  const bm = (state.by_model ??= {});
  const row = (bm[rawModel] ??= { input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0, output: 0 });
  row.input += d0;
  row.cache_read += d2;
  row.output += d3;
  if (d1 > 0) {
    const cc = rec.message.usage.cache_creation;
    const e5 = finiteNonNeg(cc?.ephemeral_5m_input_tokens);
    const e1 = finiteNonNeg(cc?.ephemeral_1h_input_tokens);
    if (e5 !== null || e1 !== null) {
      const s5 = e5 ?? 0, s1 = e1 ?? 0;
      if (prev[1]! === 0 && s5 + s1 === next[1]!) {
        row.cache_write_5m += s5;
        row.cache_write_1h += s1;
      } else if (prev[1]! > 0 && s5 === next[1]! && s1 === 0) {
        row.cache_write_5m += d1;
      } else if (prev[1]! > 0 && s1 === next[1]! && s5 === 0) {
        row.cache_write_1h += d1;
      } else {
        row.cache_write_unsplit += d1;
      }
    } else {
      row.cache_write_unsplit += d1;
    }
  }
}

/** Read new complete lines of one file; false when the file was rewritten under us. */
function readIncrement(state: ClaudeMeterState, file: string, isRoot: boolean): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const seen = state.files[file];
    if (seen && (size < seen.offset || prefixHash(fd, seen.prefix_len) !== seen.prefix)) return false;
    const start = seen?.offset ?? 0;
    const buf = Buffer.alloc(size - start);
    if (buf.length) fs.readSync(fd, buf, 0, buf.length, start);
    const end = buf.lastIndexOf(0x0a) + 1;
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) if (line) absorb(state, line, isRoot);
    const prefixLen = Math.min(PREFIX_BYTES, size);
    state.files[file] = { offset: start + end, prefix_len: prefixLen, prefix: prefixHash(fd, prefixLen) };
    return true;
  } finally { fs.closeSync(fd); }
}

const total = (v: number[] | undefined) => (v ?? []).reduce((s, n) => s + n, 0);

function resetAggregates(state: ClaudeMeterState): void {
  state.files = {};
  state.keys = {};
  state.last_key = null;
  state.root_totals = [0, 0, 0, 0];
  state.root_turns = 0;
  state.by_model = {};
  state.attribution_incomplete = false;
}

/** The meter reading: every charge of the bound sessions, and the last root call's charge. */
export function readClaudeUsage(state: ClaudeMeterState): { total: number; lastCall: number | null; files: number } {
  const files = state.sessions.flatMap((s, i) => sessionFiles(state.config_dir, s).map((f, j) => ({ f, root: i === 0 && j === 0 })));
  const upgradedV1 = !Array.isArray(state.root_totals) || state.root_totals.length !== 4 || typeof state.root_turns !== 'number' || !state.by_model;
  if (upgradedV1) {
    const priorKeys: Record<string, number[]> = {};
    for (const [k, v] of Object.entries(state.keys ?? {})) priorKeys[k] = [...v];
    const priorLastKey = state.last_key;
    resetAggregates(state);
    for (const again of files) readIncrement(state, again.f, again.root);
    let lost = false;
    for (const [k, prev] of Object.entries(priorKeys)) {
      const cur = state.keys[k];
      if (!cur) {
        state.keys[k] = prev;
        lost = true;
      } else {
        for (let i = 0; i < 4; i++) {
          if ((prev[i] ?? 0) > (cur[i] ?? 0)) { cur[i] = prev[i]!; lost = true; }
        }
      }
    }
    if (!state.last_key && priorLastKey && state.keys[priorLastKey]) state.last_key = priorLastKey;
    if (lost) state.attribution_incomplete = true;
  } else {
    for (const { f, root } of files) {
      if (readIncrement(state, f, root)) continue;
      resetAggregates(state);
      for (const again of files) readIncrement(state, again.f, again.root);
      break;
    }
  }
  state.subagent_files = files.filter(x => !x.root).length;
  const sum = Object.values(state.keys).reduce((s, v) => s + total(v), 0);
  return { total: sum, lastCall: state.last_key ? total(state.keys[state.last_key]) : null, files: files.length };
}

/** TTL-honest cost snapshot from compact Claude aggregates; est_usd is null whenever cache_write_unsplit > 0 or any model lacks a pricing row. */
export function claudeCostSnapshot(state: ClaudeMeterState): CostSnapshot {
  let u = 0, cw = 0, cr = 0, o = 0;
  for (const v of Object.values(state.keys)) {
    u += v[0] ?? 0; cw += v[1] ?? 0; cr += v[2] ?? 0; o += v[3] ?? 0;
  }
  const tokens = u + cw + cr + o;
  const rt = state.root_totals ?? [0, 0, 0, 0];
  const ownTokens = rt[0] + rt[1] + rt[2] + rt[3];
  const entries = Object.entries(state.by_model ?? {});
  let estUsd: number | null = entries.length === 0 && tokens > 0 ? null : 0;
  for (const [model, m] of entries) {
    if (estUsd === null) break;
    if (m.cache_write_unsplit > 0) { estUsd = null; break; }
    const cost = anthropicUsageCostUsd({
      input_tokens: m.input,
      cache_read_input_tokens: m.cache_read,
      cache_creation_input_tokens: m.cache_write_5m + m.cache_write_1h,
      cache_creation: { ephemeral_5m_input_tokens: m.cache_write_5m, ephemeral_1h_input_tokens: m.cache_write_1h },
      output_tokens: m.output,
    }, model);
    if (cost === undefined) { estUsd = null; break; }
    estUsd += cost;
  }
  const incomplete = state.attribution_incomplete === true;
  return {
    v: 1,
    tokens,
    list_usd: incomplete || estUsd === null ? null : +estUsd.toFixed(6),
    turns: incomplete ? null : (state.root_turns ?? null),
    token_kinds: { uncached_input: u, cache_write: cw, cache_read: cr, output: o },
    own: !incomplete && ownTokens <= tokens ? {
      tokens: ownTokens,
      turns: state.root_turns ?? null,
      token_kinds: { uncached_input: rt[0], cache_write: rt[1], cache_read: rt[2], output: rt[3] },
    } : null,
    tasks_total: incomplete ? null : (state.subagent_files ?? 0),
    cost_kind: 'claude_est',
  };
}

export function loadMeterState(file: string): ClaudeMeterState | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as ClaudeMeterState; } catch { return undefined; }
}

export function saveMeterState(file: string, state: ClaudeMeterState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
