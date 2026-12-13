/**
 * ship-budget-diag — zero-LLM facts-first first-cap-hit diagnostics and passive
 * close summaries for observe-mode /gstack-ship runs.
 *
 * Runs strictly OUTSIDE withFileLock so git, journal, or stop.json I/O errors
 * can never cancel the durable exit-3 budget stop. Every subprocess uses
 * lib/spawn-sync.ts with a bounded 10 s timeout.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { createHash } from 'node:crypto';
import { spawnSync } from './spawn-sync';
import { callLogFile, countLoggedCalls, pendingRow, readCallLog } from './ship-call-log';
import { clockFrom, runClock, STOP_FILE } from './ship-clock';
import { claudeConfigDir, claudeCostSnapshot, loadMeterState, newMeterState, readClaudeUsage, saveMeterState, type ClaudeMeterState } from './claude-usage';
import { withFileLock } from './spend-ledger';
import {
  applyCredits, applyReading, labelScope, readLedger, tally, writeLedger, writePrivate,
  type BoundSnapshot, type CarriedCost, type CloseSummary, type CostSnapshot,
  type GitStart, type Ledger, type ScopeCost, type StopBoundary, type StopHistoryEntry, type TokenKinds,
} from './ship-budget';

const MAX_COST_JSON_BYTES = 2048;
const GIT_TIMEOUT_MS = 10_000;
const MAX_UNTRACKED_HASH_BYTES = 1024 * 1024;

export interface AttemptRecord {
  attempt: number;
  at: string;
  cmd_index: number;
  cmd_key: string;
  head: string | null;
  wtree: string | null;
  untracked_count: number | null;
  exit: number;
  fail_sig: string | null;
  epoch: number | null;
  log: string;
}

export type BudgetSignal =
  | 'repeat_failure'
  | 'untracked_subagent_majority'
  | 'non_cache_spend_majority'
  | 'verified_progress_warm_cache'
  | 'inspect_required';

const isNonNegNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isNonNegInt = (v: unknown): v is number => isNonNegNum(v) && Number.isInteger(v);

function parseTokenKinds(raw: unknown, totalTokens: number): TokenKinds | null | undefined {
  if (raw === undefined || raw === null) return raw === null ? null : undefined;
  if (typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isNonNegInt(o.uncached_input) || !isNonNegInt(o.cache_read) || !isNonNegInt(o.cache_write) || !isNonNegInt(o.output)) return null;
  if (o.uncached_input + o.cache_read + o.cache_write + o.output !== totalTokens) return null;
  if (o.reasoning !== undefined) {
    if (!isNonNegInt(o.reasoning) || o.reasoning > o.output) return null;
    return { uncached_input: o.uncached_input, cache_read: o.cache_read, cache_write: o.cache_write, output: o.output, reasoning: o.reasoning };
  }
  return { uncached_input: o.uncached_input, cache_read: o.cache_read, cache_write: o.cache_write, output: o.output };
}

function parseScopeCost(raw: unknown, maxTokens: number): ScopeCost | null | undefined {
  if (raw === undefined || raw === null) return raw === null ? null : undefined;
  if (typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isNonNegInt(o.tokens) || o.tokens > maxTokens) return null;
  const out: ScopeCost = { tokens: o.tokens };
  for (const k of ['list_usd', 'charged_usd'] as const) {
    if (o[k] !== undefined && o[k] !== null) { if (!isNonNegNum(o[k])) return null; out[k] = o[k]; }
  }
  if (o.turns !== undefined && o.turns !== null) { if (!isNonNegInt(o.turns)) return null; out.turns = o.turns; }
  if (o.token_kinds !== undefined && o.token_kinds !== null) {
    const tk = parseTokenKinds(o.token_kinds, o.tokens);
    if (!tk) return null;
    out.token_kinds = tk;
  }
  return out;
}

/** Soft-parse GSTACK_SHIP_COST_JSON: strictly numeric whitelist, <= 2 KB, consistent bucket sums, no free text. */
export function parseCostSnapshot(raw: string | undefined, expectedReading?: number): CostSnapshot | null {
  if (!raw || typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_COST_JSON_BYTES) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const o = parsed as Record<string, unknown>;
  if (o.v !== 1 || !isNonNegInt(o.tokens)) return null;
  if (expectedReading !== undefined && o.tokens !== expectedReading) return null;
  const snap: CostSnapshot = { v: 1, tokens: o.tokens, cost_kind: o.cost_kind === 'claude_est' ? 'claude_est' : 'host' };
  for (const k of ['list_usd', 'charged_usd'] as const) {
    if (o[k] !== undefined && o[k] !== null) { if (!isNonNegNum(o[k])) return null; snap[k] = o[k]; }
  }
  for (const k of ['turns', 'tasks_total'] as const) {
    if (o[k] !== undefined && o[k] !== null) { if (!isNonNegInt(o[k])) return null; snap[k] = o[k]; }
  }
  if (o.token_kinds !== undefined && o.token_kinds !== null) {
    const tk = parseTokenKinds(o.token_kinds, o.tokens);
    if (!tk) return null;
    snap.token_kinds = tk;
  }
  if (o.own !== undefined && o.own !== null) {
    const own = parseScopeCost(o.own, o.tokens);
    if (!own) return null;
    snap.own = own;
  }
  if (o.panel_matched !== undefined && o.panel_matched !== null) {
    if (typeof o.panel_matched !== 'object') return null;
    const pm = o.panel_matched as Record<string, unknown>;
    if (!isNonNegInt(pm.n) || !isNonNegInt(pm.tokens) || pm.tokens > o.tokens) return null;
    snap.panel_matched = { n: pm.n, tokens: pm.tokens };
  }
  if (o.panel_unmatched !== undefined && o.panel_unmatched !== null) {
    if (!isNonNegInt(o.panel_unmatched)) return null;
    snap.panel_unmatched = o.panel_unmatched;
  }
  return snap;
}

function bindSnapshot(l: Ledger, snap: CostSnapshot | null, reading: number | null): BoundSnapshot | undefined {
  if (!snap || reading === null || snap.tokens !== reading) return undefined;
  return { epoch: l.meter.epoch, ...(l.meter.source ? { source: l.meter.source } : {}), reading, snapshot: snap };
}

export function initCostBaseline(l: Ledger, snap: CostSnapshot | null): void {
  const b = bindSnapshot(l, snap, l.meter.baseline);
  l.cost_snapshot = {
    ...(l.cost_snapshot?.carried !== undefined ? { carried: l.cost_snapshot.carried } : {}),
    carried_ok: l.cost_snapshot?.carried_ok ?? true,
    ...(l.cost_snapshot?.last_closed_epoch !== undefined ? { last_closed_epoch: l.cost_snapshot.last_closed_epoch } : {}),
    ...(b ? { baseline: b, last: b } : {}),
  };
}

export function updateCostLast(l: Ledger, snap: CostSnapshot | null): void {
  const last = bindSnapshot(l, snap, l.meter.last);
  if (!last) return;
  l.cost_snapshot ??= { carried_ok: l.epochs.length === 0 };
  l.cost_snapshot.last = last;
}

const subDelta = (a: number | null | undefined, b: number | null | undefined): number | null =>
  typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && a >= b ? a - b : null;

const addNullable = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);

function kindsDelta(a: TokenKinds | null | undefined, b: TokenKinds | null | undefined, expectedTokens: number): TokenKinds | null {
  if (!a || !b) return null;
  const u = subDelta(a.uncached_input, b.uncached_input);
  const cr = subDelta(a.cache_read, b.cache_read);
  const cw = subDelta(a.cache_write, b.cache_write);
  const o = subDelta(a.output, b.output);
  if (u === null || cr === null || cw === null || o === null || u + cr + cw + o !== expectedTokens) return null;
  const r = subDelta(a.reasoning, b.reasoning);
  return r !== null && r <= o ? { uncached_input: u, cache_read: cr, cache_write: cw, output: o, reasoning: r } : { uncached_input: u, cache_read: cr, cache_write: cw, output: o };
}

function addKinds(a: TokenKinds | null, b: TokenKinds | null): TokenKinds | null {
  if (!a || !b) return null;
  const r = a.reasoning !== undefined && b.reasoning !== undefined ? a.reasoning + b.reasoning : undefined;
  return {
    uncached_input: a.uncached_input + b.uncached_input,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    output: a.output + b.output,
    ...(r !== undefined ? { reasoning: r } : {}),
  };
}

function epochDelta(l: Ledger): CarriedCost | null {
  const cs = l.cost_snapshot;
  const base = cs?.baseline;
  const reading = l.meter.last ?? l.meter.baseline;
  const last = cs?.last ?? (reading === l.meter.baseline ? base : undefined);
  if (!base || !last) return null;
  if (base.epoch !== l.meter.epoch || last.epoch !== l.meter.epoch) return null;
  if (base.source !== l.meter.source || last.source !== l.meter.source) return null;
  if (base.reading !== l.meter.baseline || last.reading !== reading) return null;
  const tokens = last.reading - base.reading;
  const bs = base.snapshot, ls = last.snapshot;
  const listUsd = subDelta(ls.list_usd, bs.list_usd);
  const chargedUsd = subDelta(ls.charged_usd, bs.charged_usd);
  return {
    list_usd: listUsd === null ? null : +listUsd.toFixed(6),
    charged_usd: chargedUsd === null ? null : +chargedUsd.toFixed(6),
    turns: subDelta(ls.turns, bs.turns),
    token_kinds: kindsDelta(ls.token_kinds, bs.token_kinds, tokens),
    own_tokens: subDelta(ls.own?.tokens, bs.own?.tokens),
    tasks_delta: subDelta(ls.tasks_total, bs.tasks_total),
    cost_kind: ls.cost_kind ?? bs.cost_kind ?? 'host',
  };
}

/** Close the current cost epoch right before newEpoch() so valid deltas carry across successor handoffs. */
export function closeCostEpoch(l: Ledger): void {
  const delta = epochDelta(l);
  const prev = l.cost_snapshot;
  const ok = (prev?.carried_ok ?? (l.epochs.length === 0)) && delta !== null;
  let carried: CarriedCost | undefined;
  if (ok && delta) {
    const c = prev?.carried;
    if (!c) {
      carried = delta;
    } else if (c.cost_kind && delta.cost_kind && c.cost_kind !== delta.cost_kind) {
      carried = { list_usd: null, charged_usd: null, turns: addNullable(c.turns, delta.turns), token_kinds: addKinds(c.token_kinds, delta.token_kinds), own_tokens: addNullable(c.own_tokens, delta.own_tokens), tasks_delta: addNullable(c.tasks_delta, delta.tasks_delta) };
    } else {
      const lu = addNullable(c.list_usd, delta.list_usd);
      const cu = addNullable(c.charged_usd, delta.charged_usd);
      carried = {
        list_usd: lu === null ? null : +lu.toFixed(6),
        charged_usd: cu === null ? null : +cu.toFixed(6),
        turns: addNullable(c.turns, delta.turns),
        token_kinds: addKinds(c.token_kinds, delta.token_kinds),
        own_tokens: addNullable(c.own_tokens, delta.own_tokens),
        tasks_delta: addNullable(c.tasks_delta, delta.tasks_delta),
        cost_kind: delta.cost_kind ?? c.cost_kind,
      };
    }
  }
  l.cost_snapshot = { carried_ok: ok, ...(carried ? { carried } : {}), last_closed_epoch: l.meter.epoch };
}

export interface RunCost {
  list_usd: number | null;
  thread_total_usd: number | null;
  charged_usd: number | null;
  cost_kind: 'host' | 'claude_est' | null;
  turns: number | null;
  token_kinds: TokenKinds | null;
  own_tokens: number | null;
  tasks_delta: number | null;
}

export function computeRunCost(l: Ledger): RunCost {
  const cs = l.cost_snapshot;
  const lastBound = cs?.last && cs.last.epoch === l.meter.epoch && cs.last.source === l.meter.source && cs.last.reading === l.meter.last ? cs.last : undefined;
  const threadTotal = typeof lastBound?.snapshot.list_usd === 'number' ? +lastBound.snapshot.list_usd.toFixed(6) : null;
  const empty: RunCost = { list_usd: null, thread_total_usd: threadTotal, charged_usd: null, cost_kind: null, turns: null, token_kinds: null, own_tokens: null, tasks_delta: null };
  if (l.epochs.length > 0 && cs?.carried_ok === false) return empty;
  const cur = epochDelta(l);
  if (!cur) return empty;
  const c = cs?.carried;
  if (!c) {
    return {
      list_usd: cur.list_usd, thread_total_usd: threadTotal, charged_usd: cur.charged_usd,
      cost_kind: cur.cost_kind ?? 'host', turns: cur.turns, token_kinds: cur.token_kinds,
      own_tokens: cur.own_tokens, tasks_delta: cur.tasks_delta,
    };
  }
  const sameKind = !c.cost_kind || !cur.cost_kind || c.cost_kind === cur.cost_kind;
  const lu = sameKind ? addNullable(c.list_usd, cur.list_usd) : null;
  const cu = sameKind ? addNullable(c.charged_usd, cur.charged_usd) : null;
  return {
    list_usd: lu === null ? null : +lu.toFixed(6),
    thread_total_usd: threadTotal,
    charged_usd: cu === null ? null : +cu.toFixed(6),
    cost_kind: sameKind ? (cur.cost_kind ?? c.cost_kind ?? 'host') : null,
    turns: addNullable(c.turns, cur.turns),
    token_kinds: addKinds(c.token_kinds, cur.token_kinds),
    own_tokens: addNullable(c.own_tokens, cur.own_tokens),
    tasks_delta: addNullable(c.tasks_delta, cur.tasks_delta),
  };
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  return { ok: r.status === 0 && !r.error, out: r.stdout ?? '' };
}

function readGitWtree(cwd: string): { wtree: string | null; dirty: boolean; untrackedCount: number } {
  const tree = git(cwd, ['rev-parse', 'HEAD^{tree}']);
  const st = git(cwd, ['status', '--porcelain=v1', '-uall']);
  const df = git(cwd, ['diff', 'HEAD']);
  const un = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  const files = un.ok ? un.out.split('\0').filter(Boolean).sort() : [];
  const dirty = st.ok ? st.out.trim().length > 0 : true;
  if (!tree.ok || !st.ok || !df.ok || !un.ok) return { wtree: null, dirty, untrackedCount: files.length };
  const h = createHash('sha256');
  h.update('TREE\0').update(tree.out.trim()).update('\0STATUS\0').update(st.out).update('\0DIFF\0').update(df.out).update('\0UNTRACKED\0');
  for (const rel of files) {
    h.update(rel).update('\0');
    try {
      const full = path.join(cwd, rel);
      const stat = fs.statSync(full);
      if (stat.isFile() && stat.size <= MAX_UNTRACKED_HASH_BYTES) h.update(fs.readFileSync(full));
      else h.update(`${stat.size}:${stat.mtimeMs}`);
    } catch { h.update('<unreadable>'); }
    h.update('\0');
  }
  return { wtree: h.digest('hex').slice(0, 16), dirty, untrackedCount: files.length };
}

export function wtreeFingerprint(cwd: string): string | null {
  return readGitWtree(cwd).wtree;
}

export function captureGitStart(cwd: string): GitStart {
  const head = git(cwd, ['rev-parse', 'HEAD']);
  if (!head.ok || !head.out.trim()) return { head: null, wtree: null, dirty: false, untracked_count: 0 };
  const wt = readGitWtree(cwd);
  return { head: head.out.trim(), wtree: wt.wtree, dirty: wt.dirty, untracked_count: wt.untrackedCount };
}

export interface GitDiffFacts {
  head: string | null;
  commits: number | null;
  substantive_lines: number | null;
  untracked: number | null;
  reason?: string;
}

export function computeGitDiff(cwd: string, start: GitStart | undefined): GitDiffFacts {
  const headR = git(cwd, ['rev-parse', 'HEAD']);
  const head = headR.ok && headR.out.trim() ? headR.out.trim() : null;
  const unR = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  const untrackedFiles = unR.ok ? unR.out.split('\0').filter(Boolean) : null;
  const untracked = untrackedFiles ? untrackedFiles.length : null;
  if (!start?.head || !head) return { head, commits: null, substantive_lines: null, untracked, reason: 'no_git_start' };
  const reach = git(cwd, ['cat-file', '-e', `${start.head}^{commit}`]);
  if (!reach.ok) return { head, commits: null, substantive_lines: null, untracked, reason: 'start_unreachable' };
  const countR = git(cwd, ['rev-list', '--count', `${start.head}..HEAD`]);
  const commits = countR.ok && /^\d+$/.test(countR.out.trim()) ? Number(countR.out.trim()) : null;
  const mergesR = git(cwd, ['rev-list', '--merges', `${start.head}..HEAD`]);
  if (!mergesR.ok || mergesR.out.trim().length > 0) return { head, commits, substantive_lines: null, untracked, reason: 'base_merge' };
  if (start.dirty) return { head, commits, substantive_lines: null, untracked, reason: 'dirty_start' };
  const numstat = git(cwd, ['diff', '-w', '--ignore-blank-lines', '--numstat', start.head]);
  if (!numstat.ok) return { head, commits, substantive_lines: null, untracked, reason: 'diff_failed' };
  let lines = 0;
  for (const row of numstat.out.split('\n')) {
    if (!row.trim()) continue;
    const [a, d] = row.split('\t');
    if (a === '-' || d === '-') return { head, commits, substantive_lines: null, untracked, reason: 'binary_diff' };
    const an = Number(a), dn = Number(d);
    if (!Number.isFinite(an) || !Number.isFinite(dn)) return { head, commits, substantive_lines: null, untracked, reason: 'numstat_parse' };
    lines += an + dn;
  }
  if (untrackedFiles) {
    for (const rel of untrackedFiles) {
      try {
        const full = path.join(cwd, rel);
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        if (stat.size > MAX_UNTRACKED_HASH_BYTES) return { head, commits, substantive_lines: null, untracked, reason: 'large_untracked' };
        const buf = fs.readFileSync(full);
        if (buf.subarray(0, 8192).includes(0)) return { head, commits, substantive_lines: null, untracked, reason: 'binary_untracked' };
        lines += buf.toString('utf8').split('\n').filter(x => x.trim().length > 0).length;
      } catch {
        return { head, commits, substantive_lines: null, untracked, reason: 'untracked_unreadable' };
      }
    }
  }
  return { head, commits, substantive_lines: lines, untracked };
}

export interface ScopeFacts {
  mode: 'self' | 'tree';
  own_tokens: number | null;
  panel_tokens: number | null;
  panel_readers: number;
  panel_kind: 'matched' | 'window_upper_bound' | 'none';
  other_subagents_tokens: number | null;
  other_subagents_count: number | null;
  other_subagents_pct: number | null;
  tasks_delta: number | null;
  scope_str: string;
}

export function computeScope(l: Ledger, runTokens: number, cost: RunCost, boundary?: StopBoundary): ScopeFacts {
  if (l.meter_scope === 'tree') {
    return {
      mode: 'tree', own_tokens: null, panel_tokens: null, panel_readers: 0, panel_kind: 'none',
      other_subagents_tokens: null, other_subagents_count: null, other_subagents_pct: null,
      tasks_delta: cost.tasks_delta, scope_str: 'tree_shared',
    };
  }
  const own = cost.own_tokens;
  const totalSub = own !== null && runTokens >= own ? runTokens - own : null;
  const rawReaderNotes = (l.notes ?? []).filter(n => n.readers);
  const keyIdx = new Map<string, number>();
  rawReaderNotes.forEach((n, idx) => { if (n.readers?.key) keyIdx.set(n.readers.key, idx); });
  const readerNotes = rawReaderNotes.filter((n, idx) => !n.readers?.key || keyIdx.get(n.readers.key) === idx);
  const lastSnap = boundary === 'pre_panel' && l.cost_snapshot?.last?.epoch === l.meter.epoch ? l.cost_snapshot.last.snapshot : null;
  const inFlightMatched = lastSnap?.panel_matched ?? null;
  const inFlightUnmatched = lastSnap?.panel_unmatched ?? 0;
  let panelKind: ScopeFacts['panel_kind'] = 'none';
  let panelTokens: number | null = 0;
  let panelReaders = 0;
  let otherTokens: number | null = totalSub;
  if (readerNotes.length > 0) {
    const allMatched = readerNotes.every(n => typeof n.readers!.matched_tokens === 'number' && typeof n.readers!.matched_n === 'number');
    if (allMatched) {
      panelKind = 'matched';
      panelTokens = readerNotes.reduce((s, n) => s + n.readers!.matched_tokens!, 0);
      panelReaders = readerNotes.reduce((s, n) => s + n.readers!.matched_n!, 0);
      otherTokens = totalSub !== null && totalSub >= panelTokens ? totalSub - panelTokens : null;
    } else {
      panelKind = 'window_upper_bound';
      panelTokens = readerNotes.reduce((s, n) => s + n.readers!.tokens, 0);
      panelReaders = readerNotes.reduce((s, n) => s + n.readers!.n, 0);
      otherTokens = null;
    }
  }
  if (inFlightUnmatched > 0) {
    panelKind = 'window_upper_bound';
    panelReaders += inFlightUnmatched;
    panelTokens = null;
    otherTokens = null;
  } else if (inFlightMatched && inFlightMatched.n > 0) {
    panelTokens = (panelTokens ?? 0) + inFlightMatched.tokens;
    panelReaders += inFlightMatched.n;
    if (panelKind !== 'window_upper_bound') {
      panelKind = 'matched';
      otherTokens = totalSub !== null && totalSub >= panelTokens ? totalSub - panelTokens : null;
    }
  }
  const otherCount = panelKind === 'window_upper_bound' || cost.tasks_delta === null ? null : Math.max(0, cost.tasks_delta - panelReaders);
  const otherPct = otherTokens !== null && runTokens > 0 ? Math.round((otherTokens * 1000) / runTokens) / 10 : null;
  const ownPart = `own:${own ?? 'unknown'}`;
  let scopeStr: string;
  if (panelKind === 'window_upper_bound') {
    scopeStr = `${ownPart},panel_window_upper_bound:${panelTokens ?? 'unknown'},other_subagents:unknown(window_overlap)`;
  } else {
    const otherPart = otherTokens !== null ? `${otherTokens}(${otherCount ?? '?'})` : 'unknown';
    scopeStr = `${ownPart},panel_readers:${panelTokens ?? 0}(${panelReaders}),other_subagents:${otherPart}`;
  }
  return {
    mode: 'self', own_tokens: own, panel_tokens: panelTokens, panel_readers: panelReaders, panel_kind: panelKind,
    other_subagents_tokens: otherTokens, other_subagents_count: otherCount, other_subagents_pct: otherPct,
    tasks_delta: cost.tasks_delta, scope_str: scopeStr,
  };
}

export interface StreakFacts {
  state: 'none' | 'pass' | 'fail';
  same_tree: number;
  same_sig: number;
  attempts: number;
  cmd_key: string | null;
  log: string | null;
  pass_after_fail: boolean;
  any_pass: boolean;
  last_pass_at: number;
}

export function inspectPhaseJournals(l: Ledger): StreakFacts {
  const empty: StreakFacts = { state: 'none', same_tree: 0, same_sig: 0, attempts: 0, cmd_key: null, log: null, pass_after_fail: false, any_pass: false, last_pass_at: 0 };
  if (!l.phase_dir) return empty;
  const phasesRoot = path.join(l.phase_dir, 'phases');
  let phaseDirs: string[];
  try { phaseDirs = fs.readdirSync(phasesRoot).sort(); } catch { return empty; }
  const all: AttemptRecord[] = [];
  for (const name of phaseDirs) {
    const jf = path.join(phasesRoot, name, 'journal.json');
    try {
      const j = JSON.parse(fs.readFileSync(jf, 'utf8'));
      if (j?.schema_version === 1 && Array.isArray(j.attempts)) {
        for (const a of j.attempts) if (a && typeof a.at === 'string' && !Number.isNaN(Date.parse(a.at))) all.push(a as AttemptRecord);
      }
    } catch { /* ignore unreadable journal */ }
  }
  const cutoff = Math.max(
    Date.parse(l.created_at) || 0,
    l.resumed_at ? Date.parse(l.resumed_at) || 0 : 0,
    l.cap_raises.length ? Date.parse(l.cap_raises.at(-1)!.at) || 0 : 0,
  );
  const recent = all.filter(a => Date.parse(a.at) >= cutoff).sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.attempt - b.attempt);
  if (!recent.length) return empty;
  const seenFail = new Set<string>();
  let passAfterFail = false, anyPass = false, lastPassAt = 0;
  for (const a of recent) {
    if (a.exit !== 0) seenFail.add(a.cmd_key);
    else {
      anyPass = true;
      lastPassAt = Math.max(lastPassAt, Date.parse(a.at) || 0);
      if (seenFail.has(a.cmd_key)) passAfterFail = true;
    }
  }
  const latest = recent.at(-1)!;
  if (latest.exit === 0) return { state: 'pass', same_tree: 0, same_sig: 0, attempts: 0, cmd_key: latest.cmd_key, log: latest.log, pass_after_fail: passAfterFail, any_pass: anyPass, last_pass_at: lastPassAt };
  const sameCmd = recent.filter(a => a.cmd_key === latest.cmd_key);
  const tail: AttemptRecord[] = [];
  for (let i = sameCmd.length - 1; i >= 0; i--) {
    if (sameCmd[i]!.exit === 0) break;
    tail.push(sameCmd[i]!);
  }
  const sameTree = latest.wtree !== null ? tail.filter(a => a.wtree !== null && a.wtree === latest.wtree).length : 0;
  const sameSig = latest.fail_sig !== null ? tail.filter(a => a.fail_sig !== null && a.fail_sig === latest.fail_sig).length : 0;
  return { state: 'fail', same_tree: sameTree, same_sig: sameSig, attempts: tail.length, cmd_key: latest.cmd_key, log: latest.log, pass_after_fail: passAfterFail, any_pass: anyPass, last_pass_at: lastPassAt };
}

function idleGapsFor(l: Ledger, env: NodeJS.ProcessEnv, nowMs: number): number | null {
  const self = pendingRow();
  const rows = [...readCallLog(callLogFile(env)), ...(self ? [self] : [])];
  if (!rows.length) return null;
  const c = countLoggedCalls(rows, { since: clockFrom(l), until: new Date(nowMs).toISOString() });
  return c.calls > 0 ? c.idleGaps : null;
}

export function classifySignal(args: {
  meterScope: Ledger['meter_scope'];
  runTokens: number;
  tokenKinds: TokenKinds | null;
  scope: ScopeFacts;
  streak: StreakFacts;
  hasVerifiedProgress: boolean;
}): BudgetSignal {
  const { meterScope, runTokens, tokenKinds, scope, streak, hasVerifiedProgress } = args;
  if (streak.state === 'fail' && (streak.same_tree >= 2 || streak.same_sig >= 3)) return 'repeat_failure';
  if (meterScope !== 'tree' && scope.other_subagents_tokens !== null && runTokens > 0 && scope.other_subagents_tokens * 2 >= runTokens) {
    return 'untracked_subagent_majority';
  }
  if (tokenKinds !== null && runTokens > 0 && (tokenKinds.uncached_input + tokenKinds.cache_write + tokenKinds.output) * 2 >= runTokens) {
    return 'non_cache_spend_majority';
  }
  if (
    meterScope !== 'tree'
    && scope.panel_kind !== 'window_upper_bound'
    && scope.other_subagents_tokens !== null
    && tokenKinds !== null && runTokens > 0 && tokenKinds.cache_read * 100 >= runTokens * 80
    && hasVerifiedProgress
    && streak.state !== 'fail'
  ) {
    return 'verified_progress_warm_cache';
  }
  return 'inspect_required';
}

function formatUsd(usd: number | null, kind: 'host' | 'claude_est' | null): string {
  if (usd === null) return 'unknown';
  return kind === 'claude_est' ? `est:$${usd.toFixed(2)}` : `$${usd.toFixed(2)}`;
}

function nextAdvice(signal: BudgetSignal, streak: StreakFacts, scope: ScopeFacts, cacheReadPct: number | null, nonCachePct: number | null, lastVerified: string, stateLabel: string): string {
  if (signal === 'repeat_failure') return `repeated unresolved failure on ${streak.cmd_key ?? 'command'} (same_tree=${streak.same_tree}, same_sig=${streak.same_sig}); inspect ${streak.log ?? 'the latest phase log'} and ${stateLabel} to fix the cause before retrying or raising the cap`;
  if (signal === 'untracked_subagent_majority') return `non-panel subagents accounted for ${scope.other_subagents_pct ?? 'unknown'}% of run tokens; inspect subagent spawns and ${stateLabel} before retrying or raising the cap`;
  if (signal === 'non_cache_spend_majority') return `non-cache tokens accounted for ${nonCachePct ?? 'unknown'}% of run tokens; inspect ${stateLabel} for cache misses or large outputs before retrying or raising the cap`;
  if (signal === 'verified_progress_warm_cache') return `warm prompt cache (${cacheReadPct ?? 'unknown'}% cache_read) with verified progress (${lastVerified}); inspect ${stateLabel} and ask the owner for an explicit cap if more work remains`;
  return `inspect ${streak.log ? `${streak.log} and ` : ''}${stateLabel} to see what the spend bought before retrying or raising the cap`;
}

export interface DiagResult { diagLine: string; nextLine: string; stateFile: string }

/** Post-lock diagnostics for observe-mode budget_exhausted stops; never throws or cancels the stop. */
export function diagnoseBudgetStop(
  ledgerFile: string,
  l: Ledger,
  stopId: string,
  boundary: StopBoundary,
  step: string,
  next: string,
  ctx: { cwd: string; env: NodeJS.ProcessEnv },
): DiagResult {
  const nowMs = Date.now();
  const at = l.stopped?.at ?? new Date(nowMs).toISOString();
  const t = tally(l);
  const runTokens = t.used;
  const cost = computeRunCost(l);
  const scope = computeScope(l, runTokens, cost, boundary);
  const streak = inspectPhaseJournals(l);
  const diff = computeGitDiff(ctx.cwd, l.git_start);
  const activeMin = Math.floor(runClock(l, ctx.env, nowMs).active);
  const idleGaps = idleGapsFor(l, ctx.env, nowMs);

  const cutoff = Math.max(Date.parse(l.created_at) || 0, l.resumed_at ? Date.parse(l.resumed_at) || 0 : 0, l.cap_raises.length ? Date.parse(l.cap_raises.at(-1)!.at) || 0 : 0);
  const postNotes = (l.notes ?? []).filter(n => Date.parse(n.at) >= cutoff);
  const latestNote = postNotes.at(-1);
  const lastVerified = latestNote && Date.parse(latestNote.at) >= streak.last_pass_at
    ? `Step ${latestNote.step}`
    : streak.any_pass ? 'cmd pass'
    : l.steps_done?.length ? `Step ${l.steps_done.at(-1)}` : 'none';
  const hasVerifiedProgress = streak.pass_after_fail || postNotes.length > 0 || (l.steps_done?.length ?? 0) > 0;

  const tk = cost.token_kinds;
  const cacheReadPct = tk && runTokens > 0 ? Math.round((tk.cache_read * 1000) / runTokens) / 10 : null;
  const nonCachePct = tk && runTokens > 0 ? Math.round(((tk.uncached_input + tk.cache_write + tk.output) * 1000) / runTokens) / 10 : null;
  const signal = classifySignal({ meterScope: l.meter_scope, runTokens, tokenKinds: tk, scope, streak, hasVerifiedProgress });

  const stopFile = path.join(l.dir, STOP_FILE);
  const payload = {
    schema_version: 1,
    kind: 'gstack-ship-stop',
    reason: 'budget_exhausted' as const,
    stop_id: stopId,
    run: l.run,
    record: l.record ?? null,
    at,
    boundary,
    step,
    next,
    meter: l.meter.contract.meter,
    meter_scope: l.meter_scope ?? 'self',
    used: runTokens,
    cap: l.cap,
    unknown: t.unknown,
    signal,
    cost: {
      run_list_usd: cost.list_usd,
      thread_total_usd: cost.thread_total_usd,
      charged_usd: cost.charged_usd,
      cost_kind: cost.cost_kind,
      token_kinds: tk,
      cache_read_pct: cacheReadPct,
      non_cache_pct: nonCachePct,
      turns: cost.turns,
      ...(l.meter.contract.meter === 'claude' ? { root_messages: cost.turns } : {}),
    },
    scope: {
      mode: scope.mode, own_tokens: scope.own_tokens, panel_tokens: scope.panel_tokens, panel_readers: scope.panel_readers,
      panel_kind: scope.panel_kind, other_subagents_tokens: scope.other_subagents_tokens, other_subagents_count: scope.other_subagents_count,
      other_subagents_pct: scope.other_subagents_pct, tasks_delta: scope.tasks_delta,
    },
    streak: { state: streak.state, same_tree_failures: streak.same_tree, same_sig_failures: streak.same_sig, attempts: streak.attempts, cmd_key: streak.cmd_key, log: streak.log },
    last_verified: lastVerified,
    diff,
    active_min: activeMin,
    idle_gaps: idleGaps,
    attribution: { kind: 'run_aggregate_only', per_test: 'unknown' },
  };

  const payloadJson = JSON.stringify(payload, null, 2) + '\n';
  let stateFile = stopFile;
  try {
    withFileLock(ledgerFile, () => {
      const cur = readLedger(ledgerFile);
      const list = (cur.stop_history ??= []);
      const latest = list.at(-1);
      const isCurrent = (!latest || latest.stop_id === stopId) && cur.stopped?.reason === 'budget_exhausted';
      if (isCurrent) {
        try { writePrivate(stopFile, payloadJson); } catch { stateFile = 'unavailable'; }
      }
      const row: StopHistoryEntry = {
        stop_id: stopId, at, reason: 'budget_exhausted', boundary, step, next, used: runTokens, cap: l.cap, signal,
        run_list_usd: cost.list_usd, cost_kind: cost.cost_kind, cache_read_pct: cacheReadPct,
        other_subagents_pct: scope.other_subagents_pct, non_cache_pct: nonCachePct,
        same_tree_failures: streak.same_tree, same_sig_failures: streak.same_sig, active_min: activeMin,
      };
      const idx = list.findIndex(x => x.stop_id === stopId);
      if (idx >= 0) list[idx] = row; else list.push(row);
      writeLedger(cur, ctx.env, { skipRecordBlock: true });
    });
  } catch { stateFile = 'unavailable'; }

  const runUsdStr = formatUsd(cost.list_usd, cost.cost_kind);
  const threadUsdStr = cost.thread_total_usd !== null ? `$${cost.thread_total_usd.toFixed(2)}` : 'unknown';
  const tokStr = tk
    ? `${runTokens}(fresh=${tk.uncached_input},cache_write=${tk.cache_write},cache_read=${tk.cache_read}[${cacheReadPct}%],output=${tk.output})`
    : `${runTokens}(fresh=unknown,cache_write=unknown,cache_read=unknown,output=unknown)`;
  const streakStr = streak.state === 'fail' ? `fail(same_tree:${streak.same_tree},same_sig:${streak.same_sig},attempts:${streak.attempts})` : streak.state;
  const diffStr = `substantive_lines:${diff.substantive_lines ?? 'unknown'},commits:${diff.commits === null ? 'unknown' : `+${diff.commits}`},untracked:${diff.untracked ?? 'unknown'}`;
  const diagLine = `BUDGET_DIAG: signal=${signal} run_usd=${runUsdStr}(thread_total=${threadUsdStr}) tokens=${tokStr} scope=${scope.scope_str} streak=${streakStr} last_verified=${lastVerified} diff=${diffStr} active_min=${activeMin} idle_gaps=${idleGaps ?? 'unknown'} attribution=run_aggregate_only(per_test=unknown) state=${stateFile}`;
  const nextLine = `BUDGET_NEXT: ${nextAdvice(signal, streak, scope, cacheReadPct, nonCachePct, lastVerified, stateFile === 'unavailable' ? 'the ledger' : stateFile)}`;
  return { diagLine, nextLine, stateFile };
}

export interface PendingDiag { file: string; snapshot: Ledger; stopId: string; boundary: StopBoundary; step: string; next: string }
export function recordBudgetStop(l: Ledger, boundary: StopBoundary, step: string, next: string): string {
  const stopId = `stop-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  (l.stop_history ??= []).push({ stop_id: stopId, at: l.stopped?.at ?? new Date().toISOString(), reason: 'budget_exhausted', boundary, step, next, used: tally(l).used, cap: l.cap });
  return stopId;
}

/** Splice post-lock BUDGET_DIAG and BUDGET_NEXT lines into a stop output block, preserving TREE_METER and GSTACK_RESULT placement. */
export function attachBudgetDiag(
  ledgerFile: string,
  l: Ledger,
  stopId: string,
  boundary: StopBoundary,
  step: string,
  next: string,
  stdout: string[],
  ctx: { cwd: string; env: NodeJS.ProcessEnv },
): string[] {
  let diag: DiagResult;
  try {
    diag = diagnoseBudgetStop(ledgerFile, l, stopId, boundary, step, next, ctx);
  } catch {
    diag = {
      diagLine: `BUDGET_DIAG: signal=inspect_required run_usd=unknown(thread_total=unknown) tokens=${tally(l).used}(fresh=unknown,cache_write=unknown,cache_read=unknown,output=unknown) scope=${l.meter_scope === 'tree' ? 'tree_shared' : 'own:unknown,panel_readers:0(0),other_subagents:unknown'} streak=none last_verified=none diff=substantive_lines:unknown,commits:unknown,untracked:unknown active_min=0 idle_gaps=unknown attribution=run_aggregate_only(per_test=unknown) state=unavailable`,
      nextLine: 'BUDGET_NEXT: diagnostic collection failed; inspect the ledger and phase logs before retrying or raising the cap',
      stateFile: 'unavailable',
    };
  }
  const out = [...stdout];
  const estIdx = out.findIndex(line => line.startsWith('ESTIMATE_REMAINING:'));
  const insertAt = estIdx >= 0 ? estIdx : Math.max(0, out.length - 1);
  out.splice(insertAt, 0, diag.diagLine, diag.nextLine);
  if (diag.stateFile === 'unavailable') {
    const recIdx = out.findIndex(line => line.startsWith('RECOVER:'));
    if (recIdx >= 0) out[recIdx] = out[recIdx]!.replace(path.join(l.dir, STOP_FILE), 'stop.json (unavailable)');
  }
  return labelScope(l, out);
}

export interface CapEval {
  over: boolean;
  warn?: string;
  apply?: (l: Ledger) => void;
}

/** Read-only candidate cap check on a cloned ledger; returns an apply() hook only when persisting a stop. */
export function evaluateCapCandidate(l: Ledger, opts: { reading?: number; credits?: number; allowEnvFallback?: boolean }, env: NodeJS.ProcessEnv): CapEval {
  if (l.mode !== 'observe') return { over: false };
  const curTally = tally(l);
  const trial = structuredClone(l);
  let warn: string | undefined;
  let candSnap: CostSnapshot | null = null;
  let candReading: number | undefined;
  let candCredits: number | undefined;
  let claudeState: ClaudeMeterState | undefined;
  const meterFile = path.join(l.dir, 'claude-meter.json');
  if (l.meter.contract.meter === 'capy') {
    const envR = opts.allowEnvFallback ? env.GSTACK_SHIP_READING?.trim() : undefined;
    const rawR = opts.reading ?? (envR && /^\d+$/.test(envR) ? Number(envR) : undefined);
    const envC = opts.allowEnvFallback ? env.GSTACK_SHIP_CREDITS?.trim() : undefined;
    const rawC = opts.credits ?? (envC && /^\d+(?:\.\d+)?$/.test(envC) ? Math.round(Number(envC) * 100) / 100 : undefined);
    if (rawR !== undefined) {
      const floor = trial.meter.last ?? trial.meter.baseline;
      if (rawR < floor) warn = `BUDGET_READING_IGNORED: reading ${rawR} is below last ${floor}; evaluated at stored reading`;
      else {
        applyReading(trial, rawR, 'flag');
        candReading = rawR;
        if (rawC !== undefined && (!trial.credits || rawC >= trial.credits.last)) { applyCredits(trial, rawC); candCredits = rawC; }
        candSnap = parseCostSnapshot(env.GSTACK_SHIP_COST_JSON, rawR);
      }
    }
  } else if (l.meter.contract.meter === 'claude') {
    claudeState = loadMeterState(meterFile) ?? newMeterState(trial.meter.config_dir ?? claudeConfigDir(env), trial.meter.sessions ?? []);
    const u = readClaudeUsage(claudeState);
    if (u.total >= (trial.meter.last ?? trial.meter.baseline)) { applyReading(trial, u.total, 'host'); candReading = u.total; candSnap = claudeCostSnapshot(claudeState); }
  }
  const candTally = tally(trial);
  const over = l.cap !== null && (curTally.used + curTally.unknown > l.cap || candTally.used + candTally.unknown > l.cap);
  const apply = candReading !== undefined ? (target: Ledger) => {
    if (target.meter.contract.meter === 'claude' && claudeState) saveMeterState(meterFile, claudeState);
    applyReading(target, candReading!, target.meter.contract.meter === 'capy' ? 'flag' : 'host');
    if (candCredits !== undefined) applyCredits(target, candCredits);
    updateCostLast(target, candSnap);
  } : undefined;
  return { over, ...(warn ? { warn } : {}), ...(apply ? { apply } : {}) };
}

/** Passive close summary stored in mirrored budget.json for both hit and non-hit runs. */
export function buildCloseSummary(l: Ledger, env: NodeJS.ProcessEnv): CloseSummary {
  const nowMs = Date.now();
  const t = tally(l);
  const cost = computeRunCost(l);
  const scope = computeScope(l, t.used, cost);
  const tk = cost.token_kinds;
  const cacheReadPct = tk && t.used > 0 ? Math.round((tk.cache_read * 1000) / t.used) / 10 : null;
  const nonCachePct = tk && t.used > 0 ? Math.round(((tk.uncached_input + tk.cache_write + tk.output) * 1000) / t.used) / 10 : null;
  return {
    at: new Date(nowMs).toISOString(),
    used: t.used,
    cap: l.cap,
    run_list_usd: cost.list_usd,
    cost_kind: cost.cost_kind,
    token_kinds: tk,
    cache_read_pct: cacheReadPct,
    non_cache_pct: nonCachePct,
    own_tokens: scope.own_tokens,
    panel_tokens: scope.panel_tokens,
    panel_kind: scope.panel_kind,
    other_subagents_tokens: scope.other_subagents_tokens,
    tasks_delta: scope.tasks_delta,
    active_min: Math.floor(runClock(l, env, nowMs).active),
    idle_gaps: idleGapsFor(l, env, nowMs),
    stops: l.stop_history?.length ?? 0,
  };
}
