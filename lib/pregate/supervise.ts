/**
 * pregate/supervise — how a test-tier command runs (Lane C, GBRA-95): its
 * own process group, stdout and stderr appended to a log file (no pipes, so
 * a backgrounded grandchild holding the output can never keep the check
 * waiting), supervised asynchronously. A stall is `stallMs` with no log growth
 * and no CPU activity in the process tree: the runner's process group plus
 * every descendant by parent links, whatever session it moved to (GST-1095: a
 * quiet parallel suite that is busy working is alive, #4477: so is a worker
 * `pnpm exec` starts in its own session; a hang that keeps burning CPU is left
 * to the deadline); the deadline is the check's `--timeout`. Either kills the
 * group of every tree member (SIGTERM, then SIGKILL after a grace period) and
 * the run is incomplete. After a normal exit only the runner's group's leftover
 * members are killed: a worker in its own session is no longer linked to it.
 *
 * Progress: a runner with a progress adapter (`bun test`: its `<file>:`
 * headers) reports `PREGATE_TEST: <n>/<total> <file> start|pass|fail <s>`
 * per file; a run of one file reports it from the launch itself for any
 * runner. Without either, only heartbeats: a line after each `heartbeatMs`
 * with no progress line; with `lastLine` it names the last line the command printed.
 *
 * Platforms: POSIX signals the negative pid (the group `detached` creates
 * with setsid) and each tree member's own group. Windows has no process groups here: the kill is
 * `taskkill /T /F` on the shell's tree, which misses a descendant that was
 * reparented or started detached.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { bashCommandInvocation } from '../script-invocation';
import { BUN_TEST } from '../test-paths';
import { buildIsolatedArgv, cleanupActiveSandboxes, createIsolatedChildHandle, createSandbox, type IsolatedChildHandle, type IsolationConfig, type IsolationSandbox } from './isolation';
import { hasCountedFailure, parseSummary } from './summary';

export type ProgressAdapter = 'bun';
export const PROGRESS_ADAPTERS: Record<ProgressAdapter, RegExp> = { bun: BUN_TEST };
/** Prefixed to every supervised command, so it counts against the argument limits too. */
export const PIPEFAIL = 'set -o pipefail; ';

export interface Counter { done: number; total: number }

export interface SuperviseOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  log: string;
  /** Absolute epoch ms when the run is killed as timed out. */
  deadline: number;
  /** No log growth and no CPU activity in the group for this long kills it; 0 disables. */
  stallMs: number;
  heartbeatMs?: number;
  graceMs?: number;
  pollMs?: number;
  label: string;
  files?: readonly string[];
  adapter?: ProgressAdapter | null;
  counter?: Counter;
  /** Heartbeats name the command's last output line (the remote gate, which has no per-file progress). */
  lastLine?: boolean;
  progress: (line: string) => void;
  /** Opt-in Linux unshare/setpriv isolation config; undefined runs directly as before. */
  isolation?: IsolationConfig;
}

export interface Supervised {
  outcome: 'exited' | 'timeout' | 'stalled' | 'spawn-failed';
  exit: number | null;
  signal: string | null;
  /** Byte range of this run's output in the log. */
  start: number;
  end: number;
  lastFile: string | null;
  /** Whether the progress adapter saw a test file start in the runner's own output (a single file is marked started by the supervisor, which proves nothing). */
  observedStart: boolean;
  error?: string;
  ms: number;
}

const ACTIVE = new Set<number>();
const PENDING_GROUPS = new Set<number>();
const ISOLATED_HANDLES = new Map<number, IsolatedChildHandle>();
let SHUTTING_DOWN = false;
const USER_HZ = 100;
const CPU_SAMPLE_MS = 1_000;
const CPU_BUSY_SHARE = 0.1;
/** What a stall means beyond silence, for the PREGATE_STALLED detail and the guard line; Windows reads no CPU time. */
export const STALL_IDLE = process.platform === 'win32' ? '' : ' and its process tree used under a tenth of one CPU';

export function groupAlive(pgid: number): boolean {
  if (process.platform === 'win32' || pgid <= 1) return false;
  try { process.kill(-pgid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** Poll local process liveness every 50 ms up to `graceMs` during SIGTERM -> SIGKILL shutdown. */
export async function waitWhileAlive(graceMs: number, stillAlive: () => boolean): Promise<void> {
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && stillAlive()) {
    await new Promise(res => setTimeout(res, 50));
  }
}

/** SIGKILL every supervised process tree and any saved shutdown groups (synchronous exit safety net and second-signal escalation). */
export function cancelActive(): number {
  const pids = [...ACTIVE];
  for (const pid of pids) {
    const iso = ISOLATED_HANDLES.get(pid);
    if (iso) { iso.signal('SIGKILL'); iso.closePipe(); ISOLATED_HANDLES.delete(pid); }
    else killTree(pid, 'SIGKILL');
  }
  for (const g of PENDING_GROUPS) if (g > 1 && groupAlive(g)) killGroup(g, 'SIGKILL');
  ACTIVE.clear();
  PENDING_GROUPS.clear();
  ISOLATED_HANDLES.clear();
  cleanupActiveSandboxes();
  return pids.length;
}

/**
 * Reap every active supervised process tree cleanly: send SIGTERM to each group
 * in the tree, wait up to `graceMs` (returning early once every group exits),
 * then escalate surviving groups to SIGKILL. Retains discovered groups in
 * PENDING_GROUPS so a second signal or `exit` fallback never loses a detached
 * descendant whose immediate parent already exited.
 */
export async function cancelActiveGraceful(graceMs = 1000, opts: { keepShutdown?: boolean } = {}): Promise<number> {
  if (opts.keepShutdown) SHUTTING_DOWN = true;
  const pids = [...ACTIVE];
  if (!pids.length) return 0;
  if (process.platform === 'win32') return cancelActive();
  const targets = pids.map(pid => {
    const iso = ISOLATED_HANDLES.get(pid);
    if (iso) {
      iso.signal('SIGTERM');
      return { pid, iso, groups: new Set<number>() };
    }
    const groups = killTree(pid, 'SIGTERM');
    for (const g of groups) if (g > 1) PENDING_GROUPS.add(g);
    return { pid, iso: undefined, groups };
  });
  await waitWhileAlive(graceMs, () => targets.some(t => t.iso ? t.iso.alive() : [...t.groups].some(g => g > 1 && groupAlive(g))));
  for (const t of targets) {
    if (t.iso) {
      if (t.iso.alive()) t.iso.signal('SIGKILL');
      t.iso.closePipe();
      ISOLATED_HANDLES.delete(t.pid);
    } else {
      for (const g of t.groups) if (g > 1 && groupAlive(g)) killGroup(g, 'SIGKILL');
      if (ACTIVE.has(t.pid)) killTree(t.pid, 'SIGKILL', t.groups);
      for (const g of t.groups) PENDING_GROUPS.delete(g);
    }
    ACTIVE.delete(t.pid);
  }
  if (targets.some(t => t.iso?.alive())) await waitWhileAlive(500, () => targets.some(t => t.iso?.alive() ?? false));
  cleanupActiveSandboxes();
  return pids.length;
}

export function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 15_000, windowsHide: true });
    return;
  }
  try { process.kill(-pid, signal); } catch { /* group already gone */ }
}

export interface Proc { pid: number; ppid: number; pgid: number; cpuMs: number }

/** Every process with its parent, group and CPU time in ms (reaped children included where the platform reports them); null where it cannot be read (Windows, a failed `ps`). */
export function processTable(): Proc[] | null {
  if (process.platform === 'win32') return null;
  const out: Proc[] = [];
  if (fs.existsSync('/proc/self/stat')) {
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      let stat: string;
      try { stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      out.push({ pid: Number(name), ppid: Number(f[1]), pgid: Number(f[2]), cpuMs: (Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])) * 1000 / USER_HZ });
    }
    return out;
  }
  const ps = spawnSync('ps', ['-A', '-S', '-o', 'pid=,ppid=,pgid=,time='], { encoding: 'utf8', timeout: 15_000 });
  if (ps.status !== 0) return null;
  for (const line of ps.stdout.split('\n')) {
    const [pid, ppid, pgid, time] = line.trim().split(/\s+/);
    const t = time && /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(time);
    if (t) out.push({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), cpuMs: (((Number(t[1] ?? 0) * 24 + Number(t[2] ?? 0)) * 60 + Number(t[3])) * 60 + Number(t[4])) * 1000 });
  }
  return out;
}

/** The runner `root`'s process tree: the members of its process group plus every descendant by parent links, whatever session or group it moved to. */
export function processTree(root: number, procs: readonly Proc[]): Proc[] {
  const children = new Map<number, Proc[]>();
  for (const p of procs) { const c = children.get(p.ppid); if (c) c.push(p); else children.set(p.ppid, [p]); }
  const tree = new Map<number, Proc>();
  const queue = procs.filter(p => p.pgid === root);
  while (queue.length) {
    const p = queue.pop()!;
    if (tree.has(p.pid)) continue;
    tree.set(p.pid, p);
    queue.push(...(children.get(p.pid) ?? []));
  }
  return [...tree.values()];
}

/** CPU time in ms used by the runner `root`'s process tree; null where it cannot be read (Windows). */
export function treeCpuMs(root: number): number | null {
  const procs = processTable();
  return procs && processTree(root, procs).reduce((ms, p) => ms + p.cpuMs, 0);
}

/**
 * Signal the runner `root`'s process group and the group of each tree member
 * outside it, so a stall or timeout kill leaves no worker that moved to its own
 * session running. `known` carries groups an earlier call found, for a runner
 * that has since exited. Never signals pid 1's group or this process's own
 * group. Returns every group signalled. Windows: `taskkill /T` on the shell.
 */
export function killTree(root: number, signal: NodeJS.Signals, known: Iterable<number> = []): Set<number> {
  const groups = new Set<number>([root, ...known]);
  const procs = processTable();
  const own = procs?.find(p => p.pid === process.pid)?.pgid;
  if (procs) for (const p of processTree(root, procs)) groups.add(p.pgid);
  for (const g of groups) if (g > 1 && g !== own && g !== process.pid) killGroup(g, signal);
  return groups;
}

/**
 * Signal a non-detached child `rootPid` (which shares this process's process group)
 * and every descendant in its parent-PID subtree, plus any detached descendant group
 * outside our own group. Never signals pid 1, this process, or this process's own group.
 */
export function killPidTree(
  rootPid: number,
  signal: NodeJS.Signals,
  knownPids: Iterable<number> = [],
  knownGroups: Iterable<number> = [],
): { pids: Set<number>; groups: Set<number> } {
  if (process.platform === 'win32') {
    killTree(rootPid, signal);
    return { pids: new Set([rootPid]), groups: new Set() };
  }
  const pids = new Set<number>([rootPid, ...knownPids]);
  const groups = new Set<number>(knownGroups);
  const procs = processTable();
  const own = procs?.find(p => p.pid === process.pid)?.pgid;
  if (procs) {
    const byPid = new Map<number, Proc>();
    const children = new Map<number, Proc[]>();
    for (const p of procs) {
      byPid.set(p.pid, p);
      const list = children.get(p.ppid);
      if (list) list.push(p);
      else children.set(p.ppid, [p]);
    }
    const visited = new Set<number>();
    const queue = [...pids];
    while (queue.length) {
      const cur = queue.pop()!;
      if (visited.has(cur) || cur <= 1 || cur === process.pid) continue;
      visited.add(cur);
      const proc = byPid.get(cur);
      if (proc && proc.pgid > 1 && proc.pgid !== own && proc.pgid !== process.pid) groups.add(proc.pgid);
      for (const ch of children.get(cur) ?? []) {
        pids.add(ch.pid);
        queue.push(ch.pid);
      }
    }
  }
  for (const g of groups) if (g > 1 && g !== own && g !== process.pid) killGroup(g, signal);
  for (const p of pids) if (p > 1 && p !== process.pid) { try { process.kill(p, signal); } catch { /* gone */ } }
  return { pids, groups };
}

/** The adapter that reads per-file progress from this runner's output, or null when it has none. */
export function adapterFor(command: string): ProgressAdapter | null {
  for (const [name, re] of Object.entries(PROGRESS_ADAPTERS)) if (re.test(command)) return name as ProgressAdapter;
  return null;
}

/** The last `bytes` of the log range as text. */
export function readRange(log: string, start: number, end: number, bytes = 4 * 1024 * 1024): string {
  const from = Math.max(start, end - bytes);
  if (end <= from) return '';
  const fd = fs.openSync(log, 'r');
  try { const buf = Buffer.alloc(end - from); fs.readSync(fd, buf, 0, buf.length, from); return buf.toString('utf8'); }
  finally { fs.closeSync(fd); }
}

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const CTRL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/g;
const PASS_LINE = /^\s*(?:\(pass\)\s|(?:✓|✔)\s|PASS\b|ok\s+\d+\b|0\s+(?:fail(?:ed|ures?)?|errors?)\b|(?:#|ℹ)\s*(?:pass|tests|suites|skipped|cancelled|todo)\b|(?:#|ℹ)\s*fail\s+0\b|#\s*Subtest:)/;
const FIRST_FAILURE = new RegExp([
  '^\\s*\\(fail\\)\\s',
  '^\\s*(?:✗|✖|×)\\s',
  '^\\s*FAIL(?:ED)?\\s+\\S',
  '^\\s*---\\s+FAIL:\\s',
  '^FAIL\\t\\S',
  '^\\s*●\\s+\\S',
  '^\\s*not ok\\s+\\d+\\b',
  '^\\s*(?:#|ℹ)\\s*fail\\s+[1-9]\\d*\\b',
  '^\\s*#\\s*Unhandled error\\b',
  '^\\s*test\\s+\\S+\\s+\\.\\.\\.\\s+FAILED\\s*$',
  "^\\s*thread\\s+'.*'\\s+panicked\\s+at\\b",
  '^\\s*panic:\\s',
  '^\\s*Traceback \\(most recent call last\\):',
  '^\\s*E\\s{3,}\\S',
  '^\\s*\\d{2}:\\d{2}\\s+\\+\\d+\\s+-\\d+:.*\\[E\\]',
  '\\berror TS\\d+:',
  '^\\s*error(?:\\[E\\d+\\])?:\\s+\\S',
  '^\\s*ERROR:\\s+\\S',
  '^\\s*(?:Uncaught\\s+)?(?:Assertion|Type|Reference|Syntax|Range|URI|Eval|Aggregate|Name|Value|Attribute|Import|ModuleNotFound|Key|Index|Runtime|ZeroDivision|FileNotFound)?Error:\\s',
  '^\\s*[^\\s:]+(?::\\d+(?::\\d+)?|\\(\\d+,\\d+\\)):\\s*(?:error|fatal|FAIL)\\b',
  '^\\s*[^\\s:]+\\.go:\\d+(?::\\d+)?:\\s+\\S',
  '^\\s*[^\\s:]+:\\d+:\\d+:\\s+[A-Z]{1,4}\\d{3,4}\\b',
  '^\\s*\\d+:\\d+\\s+error\\s+\\S',
  '^\\s*FATAL(?::|\\s+\\S)',
  'command not found|is not recognized as an internal or external command|\\b(?:ENOSPC|EDQUOT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|E2BIG)\\b',
].join('|'));

const EXCERPT_CHUNK_BYTES = 64 * 1024;
const EXCERPT_MAX_RAW_LINE = 4096;
const EXCERPT_MAX_SCAN_BYTES = 64 * 1024 * 1024;
const EXCERPT_TAIL_SEEK_BYTES = 256 * 1024;
const DEFAULT_MAX_LINE_CHARS = 400;

const ALREADY_TRUNCATED = /^(.*)… \(\+(\d+) chars\)$/;

function formatExcerptLine(raw: string, maxChars: number, extraDropped = 0): string {
  const clean = raw.replace(ANSI_ESCAPE, '').replace(CTRL_CHARS, '').trimEnd();
  const prev = ALREADY_TRUNCATED.exec(clean);
  const body = prev ? prev[1]! : clean;
  const priorDropped = prev ? Number(prev[2]) : 0;
  const dropped = Math.max(0, body.length - maxChars) + priorDropped + extraDropped;
  if (dropped === 0) return body;
  return `${body.slice(0, maxChars)}… (+${dropped} chars)`;
}

/** Whether a raw log line marks the start of a real failure (never a passing-test, zero-fail, or TAP subtest header line). */
export function isFirstFailureLine(raw: string): boolean {
  const clean = raw.replace(ANSI_ESCAPE, '');
  return !PASS_LINE.test(clean) && FIRST_FAILURE.test(clean);
}

interface ExcerptState {
  total: number;
  firstFailIdx: number | null;
  firstStart: number;
  firstAfterJump: boolean;
  firstWindow: string[];
  headWindow: string[];
  tailRing: Array<{ idx: number; text: string }>;
  jumpedBytes: number;
}

function assembleExcerpt(s: ExcerptState, maxLines: number, tailBudget: number, headFallbackBudget: number): string[] {
  if (s.total === 0 || maxLines <= 0) return [];
  if (s.total <= maxLines && s.jumpedBytes === 0) return s.tailRing.map(x => x.text);
  if (maxLines === 1) return [s.firstFailIdx !== null && s.firstWindow.length ? s.firstWindow[s.firstFailIdx - s.firstStart] ?? s.firstWindow[0]! : s.tailRing.at(-1)?.text ?? s.headWindow[0]!];
  if (maxLines === 2) {
    const end = s.tailRing.at(-1);
    if (!end) {
      const lead = s.firstFailIdx !== null && s.firstWindow.length ? s.firstWindow[s.firstFailIdx - s.firstStart] ?? s.firstWindow[0]! : s.headWindow[0]!;
      return s.jumpedBytes > 0 ? [lead, `... (middle truncated; ~${(s.jumpedBytes / (1024 * 1024)).toFixed(1)} MiB skipped) ...`] : [lead];
    }
    if (s.firstFailIdx !== null && s.firstFailIdx < end.idx) return [s.firstWindow[s.firstFailIdx - s.firstStart] ?? s.firstWindow[0]!, end.text];
    if (s.firstFailIdx === end.idx && s.jumpedBytes === 0) return [`... ${s.total - 1} earlier lines skipped ...`, end.text];
    return [s.headWindow[0] ?? (s.jumpedBytes > 0 ? `... (earlier output truncated; ~${(s.jumpedBytes / (1024 * 1024)).toFixed(1)} MiB skipped) ...` : end.text), end.text];
  }
  const tailSlice = s.tailRing.slice(-tailBudget);
  const jumpNote = `... (middle truncated; ~${(s.jumpedBytes / (1024 * 1024)).toFixed(1)} MiB skipped) ...`;
  const midSkip = (n: number) => (s.jumpedBytes > 0 && !s.firstAfterJump ? jumpNote : `... ${n} lines skipped ...`);

  if (s.firstFailIdx !== null) {
    const contiguous = s.jumpedBytes === 0 || s.firstAfterJump;
    const leadSkipLine = s.firstAfterJump
      ? `... (earlier output truncated; ~${(s.jumpedBytes / (1024 * 1024)).toFixed(1)} MiB skipped) ...`
      : `... ${s.firstStart} earlier lines skipped ...`;
    const tailOnlyStart = Math.max(0, s.total - (maxLines - 1));
    if (contiguous && s.firstStart >= tailOnlyStart) {
      const kept = s.tailRing.slice(-(maxLines - 1));
      const note = s.firstAfterJump ? leadSkipLine : `... ${s.total - kept.length} earlier lines skipped ...`;
      return [note, ...kept.map(x => x.text)];
    }
    const showLeading = s.firstAfterJump || (s.firstStart > 0 && maxLines > 12);
    const availFirst = Math.max(1, maxLines - tailBudget - 1 - (showLeading ? 1 : 0));
    const firstSlice = s.firstWindow.slice(0, availFirst);
    const effectiveTail = Math.max(tailBudget, maxLines - firstSlice.length - 1 - (showLeading ? 1 : 0));
    const expandedTail = s.tailRing.slice(-effectiveTail);
    const expandedFirstIdx = expandedTail[0]?.idx ?? s.total;
    const firstEndIdx = s.firstStart + firstSlice.length - 1;
    if (contiguous && expandedFirstIdx <= firstEndIdx + 1) {
      const overlap = firstEndIdx + 1 - expandedFirstIdx;
      return [...(showLeading ? [leadSkipLine] : []), ...firstSlice, ...expandedTail.slice(overlap).map(x => x.text)].slice(0, maxLines);
    }
    const gap = Math.max(0, expandedFirstIdx - firstEndIdx - 1);
    return [...(showLeading ? [leadSkipLine] : []), ...firstSlice, midSkip(gap), ...expandedTail.map(x => x.text)];
  }

  const headSlice = s.headWindow.slice(0, headFallbackBudget);
  if (headSlice.length === 0 && s.jumpedBytes > 0) {
    return [`... (earlier output truncated; ~${(s.jumpedBytes / (1024 * 1024)).toFixed(1)} MiB skipped) ...`, ...s.tailRing.slice(-(maxLines - 1)).map(x => x.text)];
  }
  const gap = Math.max(0, s.total - headSlice.length - tailSlice.length);
  return [...headSlice, s.jumpedBytes > 0 ? jumpNote : `... ${gap} lines skipped ...`, ...tailSlice.map(x => x.text)];
}

/**
 * Stream a bounded first-failure + skipped-lines + ending excerpt directly from
 * a raw log range `[start, end)` in fixed 64 KiB chunks. Preserves early errors
 * even past 4 MiB, handles CRLF/ANSI/huge single lines, and keeps output <= `maxLines`.
 */
function createExcerptCollector(maxLines: number, maxLineChars: number) {
  const tailBudget = maxLines >= 3 ? Math.max(1, Math.min(Math.floor((maxLines - 1) * 0.4), maxLines - 2)) : 1;
  const headFallbackBudget = Math.max(1, maxLines - 1 - tailBudget);
  const maxFirstBudget = Math.max(1, maxLines - 1 - tailBudget);
  const preContext = maxLines >= 15 ? 2 : maxLines >= 6 ? 1 : 0;
  const state: ExcerptState = { total: 0, firstFailIdx: null, firstStart: 0, firstAfterJump: false, firstWindow: [], headWindow: [], tailRing: [], jumpedBytes: 0 };
  const preRing: Array<{ idx: number; text: string }> = [];
  let firstClosed = false;

  const push = (raw: string, extraDropped = 0) => {
    if (!raw.trim() && extraDropped === 0) return;
    const text = formatExcerptLine(raw, maxLineChars, extraDropped);
    const idx = state.total++;
    if (state.jumpedBytes === 0 && state.headWindow.length < headFallbackBudget) state.headWindow.push(text);
    state.tailRing.push({ idx, text });
    if (state.tailRing.length > maxLines) state.tailRing.shift();

    if (state.firstFailIdx === null) {
      if (isFirstFailureLine(raw)) {
        state.firstFailIdx = idx;
        state.firstAfterJump = state.jumpedBytes > 0;
        state.firstStart = preRing.length ? preRing[0]!.idx : idx;
        for (const p of preRing) state.firstWindow.push(p.text);
        state.firstWindow.push(text);
      } else if (PASS_LINE.test(raw.replace(ANSI_ESCAPE, ''))) {
        preRing.length = 0;
      } else if (preContext > 0) {
        preRing.push({ idx, text });
        if (preRing.length > preContext) preRing.shift();
      }
    } else if (!firstClosed && state.firstWindow.length < maxFirstBudget) {
      if (PASS_LINE.test(raw.replace(ANSI_ESCAPE, ''))) firstClosed = true;
      else state.firstWindow.push(text);
    }
  };

  return {
    state,
    push,
    onJump: (bytes: number) => {
      state.jumpedBytes = bytes;
      if (state.firstFailIdx !== null) firstClosed = true;
      state.tailRing.length = 0;
      preRing.length = 0;
    },
    firstDone: () => state.firstFailIdx !== null ? (firstClosed || state.firstWindow.length >= maxFirstBudget) : state.headWindow.length >= headFallbackBudget,
    finish: () => assembleExcerpt(state, maxLines, tailBudget, headFallbackBudget),
  };
}

export function readFailureExcerpt(
  log: string,
  start: number,
  end: number,
  maxLines: number,
  maxLineChars = DEFAULT_MAX_LINE_CHARS,
  limits?: { scanCapBytes?: number; tailSeekBytes?: number },
): string[] {
  if (end <= start || maxLines <= 0) return [];
  const scanCapBytes = limits?.scanCapBytes ?? EXCERPT_MAX_SCAN_BYTES;
  const tailSeekBytes = limits?.tailSeekBytes ?? EXCERPT_TAIL_SEEK_BYTES;
  const col = createExcerptCollector(maxLines, maxLineChars);
  let fd: number;
  try { fd = fs.openSync(log, 'r'); } catch { return []; }
  try {
    let decoder = new StringDecoder('utf8');
    const buf = Buffer.allocUnsafe(EXCERPT_CHUNK_BYTES);
    let pos = start;
    let scanned = 0;
    let lineBuf = '';
    let dropped = 0;
    let pendingCR = false;
    let discardUntilBreak = false;

    const feed = (chunk: string) => {
      let i = 0;
      const len = chunk.length;
      if (discardUntilBreak) {
        const nl = chunk.indexOf('\n');
        const cr = chunk.indexOf('\r');
        const brk = nl < 0 ? cr : cr < 0 ? nl : Math.min(nl, cr);
        if (brk < 0) return;
        discardUntilBreak = false;
        if (chunk[brk] === '\r') {
          if (brk + 1 < len) {
            i = chunk[brk + 1] === '\n' ? brk + 2 : brk + 1;
          } else {
            pendingCR = true;
            return;
          }
        } else {
          i = brk + 1;
        }
      } else if (pendingCR && len > 0) {
        pendingCR = false;
        if (chunk[0] === '\n') i = 1;
      }
      if (i >= len) return;
      let nl = chunk.indexOf('\n', i);
      let cr = chunk.indexOf('\r', i);
      while (i < len) {
        if (nl >= 0 && nl < i) nl = chunk.indexOf('\n', i);
        if (cr >= 0 && cr < i) cr = chunk.indexOf('\r', i);
        const endIdx = nl < 0 ? cr : cr < 0 ? nl : Math.min(nl, cr);
        const segEnd = endIdx < 0 ? len : endIdx;
        const segLen = segEnd - i;
        if (segLen > 0) {
          const room = EXCERPT_MAX_RAW_LINE - lineBuf.length;
          if (room > 0) {
            const take = Math.min(room, segLen);
            lineBuf += chunk.slice(i, i + take);
            dropped += segLen - take;
          } else {
            dropped += segLen;
          }
        }
        if (endIdx < 0) break;
        col.push(lineBuf, dropped);
        lineBuf = '';
        dropped = 0;
        if (chunk[endIdx] === '\r') {
          if (endIdx + 1 < len) {
            i = chunk[endIdx + 1] === '\n' ? endIdx + 2 : endIdx + 1;
          } else {
            pendingCR = true;
            break;
          }
        } else {
          i = endIdx + 1;
        }
      }
    };

    let jumped = false;
    while (pos < end) {
      if (!jumped && scanned >= scanCapBytes && end - pos > tailSeekBytes) {
        jumped = true;
        feed(decoder.end());
        if ((lineBuf.length > 0 || dropped > 0) && (!col.firstDone() || (col.state.firstFailIdx === null && isFirstFailureLine(lineBuf)))) {
          col.push(lineBuf, dropped);
        }
        const jumpTo = end - tailSeekBytes;
        col.onJump(jumpTo - pos);
        pos = jumpTo;
        decoder = new StringDecoder('utf8');
        lineBuf = ''; dropped = 0; pendingCR = false; discardUntilBreak = false;
        if (jumpTo > start) {
          const prev = fs.readSync(fd, buf, 0, 1, jumpTo - 1);
          const prevByte = prev === 1 ? buf[0] : -1;
          if (prevByte === 0x0d) pendingCR = true;
          else if (prevByte !== 0x0a) discardUntilBreak = true;
        }
        continue;
      }
      const toRead = !jumped && scanned < scanCapBytes && end - pos > tailSeekBytes
        ? Math.min(EXCERPT_CHUNK_BYTES, scanCapBytes - scanned, end - pos)
        : Math.min(EXCERPT_CHUNK_BYTES, end - pos);
      const n = fs.readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n; scanned += n;
      feed(decoder.write(buf.subarray(0, n)));
    }
    feed(decoder.end());
    if (lineBuf.length > 0 || dropped > 0) col.push(lineBuf, dropped);
  } finally { fs.closeSync(fd); }

  return col.finish();
}

/** Bound an already-in-memory line list to `maxLines` while preserving the first failure (or head) and ending instead of tail-slicing it away. */
export function boundFailureLines(lines: readonly string[], maxLines: number, maxLineChars = DEFAULT_MAX_LINE_CHARS): string[] {
  if (maxLines <= 0) return [];
  const col = createExcerptCollector(maxLines, maxLineChars);
  for (const line of lines) col.push(line);
  return col.finish();
}

export function supervise(o: SuperviseOptions): Promise<Supervised> {
  const heartbeatMs = o.heartbeatMs ?? 60_000;
  const graceMs = o.graceMs ?? 5_000;
  const pollMs = o.pollMs ?? 250;
  const counter = o.counter ?? { done: 0, total: o.files?.length ?? 0 };
  const files = new Set(o.files ?? []);
  const single = o.files?.length === 1 ? o.files[0]! : null;
  const adapter = single ? null : (o.adapter ?? null);
  const started = Date.now();
  fs.appendFileSync(o.log, `$ ${o.command}\n`);
  const start = fs.statSync(o.log).size;
  let size = start;
  let readAt = start;
  let partial = '';
  let lastGrowth = started;
  let lastBusy = started;
  let cpu = { at: started, ms: 0 };
  let lastProgress = started;
  let current: { file: string; at: number; failed: boolean } | null = null;
  let lastFile: string | null = null;
  let observedStart = false;
  const emit = (line: string) => { lastProgress = Date.now(); o.progress(line); };
  const startFile = (file: string) => { current = { file, at: Date.now(), failed: false }; lastFile = file; emit(`PREGATE_TEST: ${counter.done + 1}/${counter.total} ${file} start`); };
  const finishFile = (failed?: boolean) => {
    if (!current) return;
    counter.done += 1;
    emit(`PREGATE_TEST: ${counter.done}/${counter.total} ${current.file} ${(failed ?? current.failed) ? 'fail' : 'pass'} ${((Date.now() - current.at) / 1000).toFixed(1)}`);
    current = null;
  };
  const readNew = () => {
    if (!adapter || size <= readAt) return;
    const text = partial + readRange(o.log, readAt, size, size - readAt);
    readAt = size;
    const lines = text.split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) {
      const clean = line.replace(ANSI_ESCAPE, '');
      const header = /^(?:::group::)?(\S.*):$/.exec(clean);
      if (header && files.has(header[1]!)) { observedStart = true; finishFile(); startFile(header[1]!); continue; }
      if (/^\s*\d+\s+pass$/.test(clean) || /^Ran \d+ tests? across/.test(clean) || /^\s*\d+\s+tests? failed:?$/.test(clean)) { finishFile(); continue; }
      if (current && /^\(fail\)\s/.test(clean)) current.failed = true;
    }
  };

  if (SHUTTING_DOWN) return new Promise(() => {});
  return new Promise(resolve => {
    let fd: number;
    try { fd = fs.openSync(o.log, 'a'); }
    catch (e: any) { resolve({ outcome: 'spawn-failed', exit: null, signal: null, start, end: start, lastFile: null, observedStart: false, error: e.message, ms: 0 }); return; }
    const inv = bashCommandInvocation(`${PIPEFAIL}${o.command}`);
    if (!inv.ok) {
      fs.closeSync(fd);
      resolve({ outcome: 'spawn-failed', exit: null, signal: null, start, end: start, lastFile: null, observedStart: false, error: inv.error, ms: Date.now() - started });
      return;
    }
    let sandbox: IsolationSandbox | null = null;
    let spawnCmd = inv.cmd;
    let spawnArgv = inv.argv;
    let spawnEnv = o.env;
    const isIsolated = !!o.isolation?.enabled;
    if (isIsolated && o.isolation) {
      try {
        const explicitBun = path.isAbsolute(inv.cmd) && path.basename(inv.cmd) === 'bun' ? inv.cmd : undefined;
        sandbox = createSandbox(o.isolation, o.env, o.cwd, explicitBun);
        const tmpRepoRoot = o.cwd.startsWith('/tmp/') ? (() => {
          const myUid = process.getuid ? process.getuid() : 0;
          let cur = path.posix.normalize(o.cwd);
          while (cur.startsWith('/tmp/') && cur !== '/tmp') {
            try {
              const st = fs.lstatSync(path.join(cur, '.git'));
              if (st.isDirectory() && !st.isSymbolicLink() && st.uid === myUid && fs.realpathSync(cur) === cur) return cur;
            } catch { /* keep walking */ }
            cur = path.posix.dirname(cur);
          }
          return undefined;
        })() : undefined;
        const built = buildIsolatedArgv(inv.cmd, inv.argv, sandbox, o.env, o.isolation, { controlPipe: true, cwd: o.cwd, repoRoot: tmpRepoRoot });
        spawnCmd = built.cmd;
        spawnArgv = built.argv;
        spawnEnv = built.outerEnv;
      } catch (e: any) {
        fs.closeSync(fd);
        resolve({ outcome: 'spawn-failed', exit: null, signal: null, start, end: start, lastFile: null, observedStart: false, error: e?.message ?? String(e), ms: Date.now() - started });
        return;
      }
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spawnCmd, spawnArgv, { cwd: o.cwd, env: spawnEnv, stdio: [isIsolated ? 'pipe' : 'ignore', fd, fd], detached: process.platform !== 'win32', windowsHide: true });
    } catch (e: any) {
      fs.closeSync(fd);
      sandbox?.cleanup();
      resolve({ outcome: 'spawn-failed', exit: null, signal: null, start, end: start, lastFile: null, observedStart: false, error: e.message, ms: Date.now() - started });
      return;
    }
    fs.closeSync(fd);
    const isoHandle = isIsolated && sandbox ? createIsolatedChildHandle(child, sandbox) : null;
    if (single) startFile(single);
    let outcome: Supervised['outcome'] | null = null;
    let settled = false;
    let escalate: ReturnType<typeof setTimeout> | null = null;
    let killed = new Set<number>();
    const stop = (why: Supervised['outcome']) => {
      if (outcome || !child.pid) return;
      outcome = why;
      if (isoHandle) {
        isoHandle.signal('SIGTERM');
        escalate = setTimeout(() => { isoHandle.signal('SIGKILL'); }, graceMs);
        return;
      }
      killed = killTree(child.pid, 'SIGTERM');
      escalate = setTimeout(() => { killed = killTree(child.pid!, 'SIGKILL', killed); }, graceMs);
    };
    const finish = (exit: number | null, signal: string | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (escalate) clearTimeout(escalate);
      if (child.pid) {
        ACTIVE.delete(child.pid);
        ISOLATED_HANDLES.delete(child.pid);
      }
      if (isoHandle) { isoHandle.markExited(); isoHandle.closePipe(); }
      if (SHUTTING_DOWN) { sandbox?.cleanup(); return; }
      if (!isoHandle && child.pid && process.platform !== 'win32') { if (outcome) killTree(child.pid, 'SIGKILL', killed); else killGroup(child.pid, 'SIGKILL'); }
      sandbox?.cleanup();
      try { size = fs.statSync(o.log).size; } catch { /* log removed */ }
      readNew();
      const done: Supervised['outcome'] = error ? 'spawn-failed' : (outcome ?? 'exited');
      if (current) {
        const countedFail = !current.failed && done === 'exited' && exit === 0 && single
          ? hasCountedFailure(parseSummary(readRange(o.log, start, size), o.command))
          : false;
        finishFile(done !== 'exited' || exit !== 0 || countedFail ? true : undefined);
      }
      resolve({ outcome: done, exit: done === 'exited' ? exit : null, signal, start, end: size, lastFile, observedStart, error, ms: Date.now() - started });
    };
    const timer = setInterval(() => {
      const now = Date.now();
      let grown = size;
      try { grown = fs.statSync(o.log).size; } catch { /* log removed */ }
      if (grown > size) { size = grown; lastGrowth = now; readNew(); }
      if (outcome) return;
      if (now >= o.deadline) { stop('timeout'); return; }
      if (o.stallMs > 0 && process.platform !== 'win32' && now - cpu.at >= CPU_SAMPLE_MS) {
        const used = treeCpuMs(child.pid!);
        if (used !== null && used - cpu.ms >= CPU_BUSY_SHARE * (now - cpu.at)) lastBusy = now;
        cpu = { at: now, ms: used ?? cpu.ms };
      }
      if (o.stallMs > 0 && now - Math.max(lastGrowth, lastBusy) >= o.stallMs) { stop('stalled'); return; }
      if (now - lastProgress < heartbeatMs) return;
      let last: string | undefined;
      if (o.lastLine) {
        try { last = readRange(o.log, start, size, 4096).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r\n?|\n/).map(l => l.replace(/[\x00-\x1f\x7f]/g, '').trim()).filter(Boolean).at(-1); }
        catch { /* log removed */ }
      }
      emit(`PREGATE_HEARTBEAT: ${o.label} running ${Math.round((now - started) / 1000)}s; last file ${lastFile ?? 'none reported'}; log ${size - start} bytes, last growth ${Math.round((now - lastGrowth) / 1000)}s ago (${o.log})${last ? `; last output: ${last.slice(0, 160)}` : ''}`);
    }, pollMs);
    if (child.pid) {
      ACTIVE.add(child.pid);
      if (isoHandle) ISOLATED_HANDLES.set(child.pid, isoHandle);
    }
    child.on('error', e => finish(null, null, e.message));
    child.on('exit', (code, signal) => finish(code, signal));
  });
}
