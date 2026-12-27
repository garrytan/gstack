/**
 * ship-bin-common — what gstack-ship-release and its key scan share: running git
 * and sibling bins with timeouts, flag reading, the effective ship policy, and the compact
 * result every step prints (KEY: lines, STOP: where the agent must judge, NEXT: what it
 * does next). The bins chain existing commands and never make a decision the
 * skill leaves to the agent.
 */
import { spawn } from 'node:child_process';
import { spawnSync } from './spawn-sync';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fragmentSlug } from './changelog-fragments';
import { isConfigUnavailable, loadConfigFromBase, loadConfigFromUser } from './pregate/config';
import { defaultUserConfigPath, userConfigRejection } from './pregate/context';
import { groupAlive, killGroup, killPidTree, killTree, waitWhileAlive } from './pregate/supervise';
import { parseUnifiedDiff, versionAtRef } from './restamp';
import { branchSides, stampOnlyLine } from './stamp-only';
import { matchesAny } from './ship-policy';
import { ghSpawnSync } from './gh-poll';
import { extractVersion } from './version-source';
import { BIN_DIR, runBashSync, runScriptSync, scriptInvocation } from './script-invocation';

/** `timedOut`: the call's own time limit stopped the process (spawnSync's ETIMEDOUT), whatever exit status it then gave. */
export interface Run { status: number | null; stdout: string; stderr: string; timedOut?: boolean }
const done = (r: { status: number | null; stdout?: string | Buffer | null; stderr?: string | Buffer | null; error?: Error }): Run =>
  ({ status: r.status, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') + (r.error ? r.error.message : ''), ...((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? { timedOut: true } : {}) });

export function git(cwd: string, args: string[], timeout = 120_000): Run {
  return done(spawnSync('git', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }));
}
export function bin(cwd: string, name: string, args: string[], timeout = 600_000): Run {
  return done(runScriptSync(path.join(BIN_DIR, name), args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 }));
}
/** gh with argv, never a shell, so a branch name cannot change what runs. */
export function gh(cwd: string, args: string[], timeout = 60_000): Run {
  return done(ghSpawnSync(args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }));
}
/** glab with argv, never a shell, so a branch name cannot change what runs. */
export function glab(cwd: string, args: string[], timeout = 60_000, stripRepoEnv = false): Run {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (stripRepoEnv) delete env.GITLAB_REPO;
  return done(spawnSync('glab', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env }));
}
export function sh(cwd: string, command: string, timeout = 1_800_000): Run {
  return done(runBashSync(command, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 }));
}
/** Active async children: pid -> whether it runs in its own detached process group. */
const ACTIVE_SHIP_PIDS = new Map<number, boolean>();
const PENDING_SHIP_PIDS = new Set<number>();
const PENDING_SHIP_GROUPS = new Set<number>();
let SHIP_SHUTTING_DOWN = false;
let SHIP_HANDLERS_ATTACHED = false;
let SHIP_SIGNAL_SHUTTING = false;

interface KilledTargets { pids: Set<number>; groups: Set<number> }

function pidAlive(pid: number): boolean {
  if (process.platform === 'win32' || pid <= 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

function signalShipChild(pid: number, detached: boolean, signal: NodeJS.Signals, known?: KilledTargets): KilledTargets {
  if (process.platform === 'win32') {
    killTree(pid, signal);
    return { pids: new Set([pid]), groups: new Set() };
  }
  if (detached) return { pids: new Set(), groups: killTree(pid, signal, known?.groups) };
  return killPidTree(pid, signal, known?.pids, known?.groups);
}

function reapSurviving(detached: boolean, targets: KilledTargets, excludePid?: number): void {
  if (process.platform === 'win32') return;
  for (const g of targets.groups) if (g > 1 && groupAlive(g)) killGroup(g, 'SIGKILL');
  if (!detached) {
    for (const p of targets.pids) {
      if (p > 1 && p !== process.pid && p !== excludePid && pidAlive(p)) killPidTree(p, 'SIGKILL');
    }
  }
}

function targetsAlive(detached: boolean, targets: KilledTargets): boolean {
  if (process.platform === 'win32') return false;
  if ([...targets.groups].some(g => g > 1 && groupAlive(g))) return true;
  if (detached) return false;
  let any = false;
  for (const p of [...targets.pids]) {
    if (pidAlive(p)) any = true;
    else { targets.pids.delete(p); PENDING_SHIP_PIDS.delete(p); }
  }
  return any;
}

export function cancelActiveShipChildren(): number {
  const entries = [...ACTIVE_SHIP_PIDS.entries()];
  for (const [pid, detached] of entries) signalShipChild(pid, detached, 'SIGKILL');
  for (const g of PENDING_SHIP_GROUPS) if (g > 1 && groupAlive(g)) killGroup(g, 'SIGKILL');
  for (const p of PENDING_SHIP_PIDS) if (pidAlive(p)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  ACTIVE_SHIP_PIDS.clear();
  PENDING_SHIP_PIDS.clear();
  PENDING_SHIP_GROUPS.clear();
  return entries.length;
}

export async function cancelActiveShipChildrenGraceful(graceMs = 2500): Promise<number> {
  SHIP_SHUTTING_DOWN = true;
  const entries = [...ACTIVE_SHIP_PIDS.entries()];
  if (!entries.length) return 0;
  if (process.platform === 'win32') return cancelActiveShipChildren();
  const targets = entries.map(([pid, detached]) => {
    const killed = signalShipChild(pid, detached, 'SIGTERM');
    for (const g of killed.groups) if (g > 1) PENDING_SHIP_GROUPS.add(g);
    for (const p of killed.pids) if (p > 1 && p !== process.pid) PENDING_SHIP_PIDS.add(p);
    return { pid, detached, killed };
  });
  await waitWhileAlive(graceMs, () => targets.some(t => targetsAlive(t.detached, t.killed)));
  for (const t of targets) {
    if (ACTIVE_SHIP_PIDS.has(t.pid)) signalShipChild(t.pid, t.detached, 'SIGKILL', t.killed);
    else reapSurviving(t.detached, t.killed, t.pid);
    ACTIVE_SHIP_PIDS.delete(t.pid);
    for (const g of t.killed.groups) PENDING_SHIP_GROUPS.delete(g);
    for (const p of t.killed.pids) PENDING_SHIP_PIDS.delete(p);
  }
  return entries.length;
}

const onShipSignal = (code: number) => () => {
  if (SHIP_SIGNAL_SHUTTING) {
    cancelActiveShipChildren();
    process.exit(code);
  }
  SHIP_SIGNAL_SHUTTING = true;
  void cancelActiveShipChildrenGraceful(2500).then(() => process.exit(code));
};
const SHIP_SIG_HANDLERS: Array<['SIGINT' | 'SIGTERM' | 'SIGHUP', () => void]> = [
  ['SIGINT', onShipSignal(130)],
  ['SIGTERM', onShipSignal(143)],
  ['SIGHUP', onShipSignal(129)],
];
const onShipExit = () => { cancelActiveShipChildren(); };

/** Attach signal cleanup handlers ONLY while async children are live, so steps that run git synchronously keep default OS termination. */
function trackShipChild(pid: number, detached: boolean): void {
  ACTIVE_SHIP_PIDS.set(pid, detached);
  if (!SHIP_HANDLERS_ATTACHED) {
    SHIP_HANDLERS_ATTACHED = true;
    for (const [sig, fn] of SHIP_SIG_HANDLERS) process.on(sig, fn);
    process.on('exit', onShipExit);
  }
}

function untrackShipChild(pid: number): void {
  ACTIVE_SHIP_PIDS.delete(pid);
  PENDING_SHIP_PIDS.delete(pid);
  if (ACTIVE_SHIP_PIDS.size === 0 && SHIP_HANDLERS_ATTACHED && !SHIP_SHUTTING_DOWN) {
    SHIP_HANDLERS_ATTACHED = false;
    for (const [sig, fn] of SHIP_SIG_HANDLERS) process.off(sig, fn);
    process.off('exit', onShipExit);
  }
}

function tailBuffer(maxBytes: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  return {
    push(chunk: Buffer | string) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      bytes += buf.length;
      while (bytes > maxBytes && chunks.length > 1) {
        bytes -= chunks.shift()!.length;
      }
      if (bytes > maxBytes && chunks.length === 1) {
        chunks[0] = chunks[0]!.subarray(chunks[0]!.length - maxBytes);
        bytes = chunks[0]!.length;
      }
    },
    text() { return Buffer.concat(chunks).toString('utf8'); },
  };
}

export interface BinAsyncOptions {
  /** Hold stdin open and pass GSTACK_PARENT_GUARD=<pid> so the child reaps its tree even if this process is SIGKILLed. */
  parentGuard?: boolean;
  maxBytes?: number;
  graceMs?: number;
  /** Settle graceMs after the command itself exits, even while a process it left behind still holds its output pipes. */
  settleOnExit?: boolean;
}

/** A sibling bin run without blocking, detached under parentGuard and PID-tree reaped otherwise so timeouts and cancellation leave no orphans. */
export function binAsync(cwd: string, name: string, args: string[], timeout = 3_600_000, opts: BinAsyncOptions = {}): Promise<Run> {
  const inv = scriptInvocation(path.join(BIN_DIR, name), args);
  if (!inv.ok) return Promise.resolve({ status: null, stdout: '', stderr: inv.error });
  return runAsync(cwd, inv.cmd, inv.argv, process.env, timeout, opts);
}

/** git() for a call that runs repository hooks: at the limit the hook's process tree is stopped with git. */
export function gitAsync(cwd: string, args: string[], timeout: number): Promise<Run> {
  return runAsync(cwd, 'git', args, { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout, { maxBytes: 64 * 1024 * 1024, settleOnExit: true });
}

function runAsync(cwd: string, cmd: string, argv: string[], env: NodeJS.ProcessEnv, timeout: number, opts: BinAsyncOptions): Promise<Run> {
  if (SHIP_SHUTTING_DOWN) return new Promise(() => {});
  const maxBytes = opts.maxBytes ?? 200_000;
  const graceMs = opts.graceMs ?? 2500;
  const detached = !!opts.parentGuard && process.platform !== 'win32';
  return new Promise(resolve => {
    const child = spawn(cmd, argv, {
      cwd,
      env: opts.parentGuard ? { ...env, GSTACK_PARENT_GUARD: String(process.pid) } : env,
      stdio: [opts.parentGuard ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached,
      windowsHide: true,
    });
    child.stdin?.on('error', () => {});
    if (child.pid) trackShipChild(child.pid, detached);
    const out = tailBuffer(maxBytes);
    const err = tailBuffer(maxBytes);
    child.stdout?.on('data', d => out.push(d));
    child.stderr?.on('data', d => err.push(d));
    let settled = false;
    let timedOut = false;
    let killed: KilledTargets = { pids: new Set(), groups: new Set() };
    let escalate: ReturnType<typeof setTimeout> | null = null;
    let drain: ReturnType<typeof setTimeout> | null = null;
    const finish = (status: number | null, errorMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      if (drain) clearTimeout(drain);
      child.stdin?.destroy();
      if (child.pid) untrackShipChild(child.pid);
      if (SHIP_SHUTTING_DOWN) return;
      if (child.pid && timedOut) reapSurviving(detached, killed, child.pid);
      const stderrText = errorMsg ? [errorMsg, err.text()].filter(Boolean).join('\n') : err.text();
      resolve({ status, stdout: out.text(), stderr: stderrText, ...(timedOut ? { timedOut: true } : {}) });
    };
    const timer = setTimeout(() => {
      if (drain) return;
      timedOut = true;
      if (!child.pid) return;
      killed = signalShipChild(child.pid, detached, 'SIGTERM');
      escalate = setTimeout(() => {
        if (child.pid) killed = signalShipChild(child.pid, detached, 'SIGKILL', killed);
      }, graceMs);
    }, timeout);
    child.on('error', e => finish(null, e.message));
    if (opts.settleOnExit) child.on('exit', status => {
      drain = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(status); }, graceMs);
    });
    child.on('close', status => finish(status));
  });
}

export function flagReader(argv: readonly string[]) {
  const all = (n: string) => argv.flatMap((a, i) => (a === n && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));
  return { all, flag: (n: string) => all(n).at(-1), has: (n: string) => argv.includes(n) };
}

/** The base branch's effective ship policy (gstack-ship-policy show-effective --json), or null when unreadable. */
export function shipPolicy(cwd: string, base: string): Record<string, any> | null {
  const r = bin(cwd, 'gstack-ship-policy', ['show-effective', '--base', base, '--json'], 60_000);
  try { return JSON.parse(r.stdout).policy ?? null; } catch { return null; }
}

/**
 * `stamp_files` paths whose working-tree edit against `ref` is a version stamp alone: every changed line swaps the
 * old version for the new one under a built-in form or a `stamp_patterns` template (lib/tree-receipt.ts classifyFile).
 * A moved version is floored at `ref`'s VERSION, except on a line the branch added itself (gstack-restamp's own rule:
 * added since the merge base with origin/<base>, and not added by the base since): after a lost slot and a merge of the
 * base its stale stamp is older than `ref`'s VERSION, so it must be at or newer than the fork point's version instead,
 * the bound gstack-restamp's stamp_paths stage uses (GST-895; the fork version itself since GST-963). A branch line is
 * named by its position, and with a kept VERSION only such a line may move (GST-979, GST-980); on it a declared
 * `stamp_placeholders` value may also become the new version inside a `stamp_patterns` template (GST-1026).
 */
export function stampedFiles(policy: Record<string, any> | null, cwd: string, ref: string, base: string): string[] {
  const globs = Array.isArray(policy?.stamp_files) ? policy.stamp_files.filter((s: unknown): s is string => typeof s === 'string') : [];
  if (!globs.length) return [];
  const before = versionAtRef(cwd, ref);
  if (!('version' in before)) return [];
  let after = '';
  try { after = extractVersion(fs.readFileSync(path.join(cwd, before.rel), 'utf8'), before.rel); } catch { return []; }
  if (!after) return [];
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  const templates = strings(policy?.stamp_patterns);
  const placeholders = strings(policy?.stamp_placeholders);
  const diff = git(cwd, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', ref]);
  if (diff.status !== 0) return [];
  const side = branchSides(cwd, `origin/${base}`, 'HEAD', before.version, ref);
  const stamp = (rel: string, removed: string, added: string, at: number): boolean => stampOnlyLine(removed, added, before.version, after, templates, side(rel), at, placeholders);
  return parseUnifiedDiff(diff.stdout).filter(f => f.status === 'M' && !f.binary && !f.modeChanged && matchesAny(globs, f.path) && f.hunks.length > 0 &&
    f.hunks.every(h => h.removed.length === h.added.length && h.removed.every((line, i) => stamp(f.path, line, h.added[i]!, h.removedAt[i]!)))).map(f => f.path);
}

/** Under `changelog_fragments`, the branch's own changelog entry `<dir>/<branch-slug>.md` (docs/ship-policy.md#changelog-fragments); null without the key. */
export function fragmentPath(policy: Record<string, any> | null, cwd: string): string | null {
  const dir = policy?.changelog_fragments?.dir;
  if (typeof dir !== 'string') return null;
  return `${dir.replace(/\/+$/, '')}/${fragmentSlug(git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim())}.md`;
}

export const short = (list: readonly string[], n = 6) => list.slice(0, n).join(',') + (list.length > n ? `,+${list.length - n} more` : '');
export const firstLine = (s: string) => s.trim().split('\n').filter(Boolean).at(-1)?.slice(0, 240) ?? '';

/** The compact result: at most MAX_LINES lines; STOP and NEXT always survive the cap. */
export const MAX_LINES = 30;
export class Report {
  readonly lines: string[] = [];
  exit = 0;
  add(line: string): this { this.lines.push(line); return this; }
  next(what: string): this { return this.add(`NEXT: ${what}`); }
  stop(what: string): Report { this.exit = 3; return this.add(`STOP: ${what}`); }
  render(): string {
    const keep = this.lines.length <= MAX_LINES ? this.lines
      : [...this.lines.filter(l => !/^(STOP|NEXT):/.test(l)).slice(0, MAX_LINES - 1 - this.lines.filter(l => /^(STOP|NEXT):/.test(l)).length), `… ${this.lines.length - MAX_LINES + 1} line(s) cut`, ...this.lines.filter(l => /^(STOP|NEXT):/.test(l))];
    return keep.join('\n') + '\n';
  }
}

export const STEP_TIMEOUT_USAGE = '--step-timeout needs whole seconds from 1 to 86400';
export const stepTimeoutValid = (v: string | undefined): boolean => !!v && /^[1-9]\d*$/.test(v) && Number(v) <= 86_400;
export interface StepBudget { seconds: number; source: string }

/**
 * The whole pregate's budget under `gstack-ship-release push` (#4429, GST-4192): --step-timeout, else step_timeout_s from the base
 * branch's .gstack/pregate.json (a branch's own value counts once it lands), else 3600 s.
 */
export function stepBudget(cwd: string, base: string | undefined, flagValue: string | undefined): StepBudget {
  if (flagValue) return { seconds: Number(flagValue), source: '--step-timeout' };
  const loaded = base ? loadConfigFromBase(cwd, base) : null;
  if (loaded && (isConfigUnavailable(loaded) || loaded.errors.length)) return { seconds: 3600, source: `the default, because origin/${base!.replace(/^origin\//, '')}'s .gstack/pregate.json is unreadable or invalid` };
  if (loaded?.config.step_timeout_s) return { seconds: loaded.config.step_timeout_s, source: `step_timeout_s from ${loaded.label}` };
  return { seconds: 3600, source: 'the default; set --step-timeout or step_timeout_s' };
}

const PUSH_MINIMUM_S = 600;

/** The step budget for `git push` itself. A repo sizes step_timeout_s for its pregate, so a short one never cuts a push below 600 s; --step-timeout is exact. */
export function pushBudget(cwd: string, base: string | undefined, flagValue: string | undefined): StepBudget {
  const step = stepBudget(cwd, base, flagValue);
  return flagValue || step.seconds >= PUSH_MINIMUM_S ? step : { seconds: PUSH_MINIMUM_S, source: `the least a push gets; ${step.source} is ${step.seconds} s` };
}

/** Forward --timeout or a larger explicit --step-timeout to gstack-pregate so runners are not cut off by a shorter base or user-policy timeout. */
export function pregateStepTimeoutArgs(cwd: string, base: string | undefined, step: StepBudget, explicitStepTimeout: string | undefined, explicitTimeout?: string): string[] {
  if (explicitTimeout) return ['--timeout', explicitTimeout];
  if (explicitStepTimeout === undefined) return [];
  const loaded = base ? loadConfigFromBase(cwd, base) : null;
  let configuredRunnerS: number | null = loaded && !isConfigUnavailable(loaded) && !loaded.errors.length && loaded.present
    ? loaded.config.timeout_s
    : null;
  if (configuredRunnerS === null && (!loaded || (!isConfigUnavailable(loaded) && !loaded.present))) {
    const userPath = defaultUserConfigPath(cwd);
    const userLoaded = userPath && !userConfigRejection(cwd, userPath) ? loadConfigFromUser(userPath) : null;
    if (userLoaded && !isConfigUnavailable(userLoaded) && !userLoaded.errors.length && userLoaded.present) {
      configuredRunnerS = userLoaded.config.timeout_s;
    }
  }
  const effectiveRunnerS = configuredRunnerS ?? 600;
  return step.seconds > effectiveRunnerS ? ['--step-timeout', explicitStepTimeout] : [];
}

/** A pregate the step budget stopped: a verdict-free line and the way out, never `unreadable (exit 143)`. */
export function pregateTimeLimit(what: string, step: StepBudget, pg: Run, base: string, rerun: string, carry = true): { line: string; stop: string } {
  const way = carry ? `carry the long lanes from CI instead (map them in origin/${base}'s .gstack/pregate.json ship_lanes_from, push, gstack-ci-carry wait --base ${base}), or ` : '';
  return {
    line: `PREGATE: time limit hit (${what} ran past its ${step.seconds} s budget, ${step.source}, and was stopped with exit ${pg.status ?? 'none'}; no verdict)`,
    stop: `the pregate is longer than this step's ${step.seconds} s budget on this machine: ${way}${rerun} with --step-timeout <s> above ${step.seconds} (a repo sets its default with step_timeout_s; docs/pregate.md#step-timeout)`,
  };
}
