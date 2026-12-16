/**
 * ship-phase — one ship/DRIVER.md phase as one command (G2, handoffs/ship-conductor-cost-2026-11-16): measured
 * conductors made 121-308 calls where the driver plans 9 to 12, so a phase's bins now run from one command.
 * `run` executes the phase's commands in order, each in the background with its output in <dir>/phases/<phase>/,
 * and prints only their result lines. A command still running when --wait-s ends (200 s) keeps running and the run
 * prints `NEXT: rerun`: the same command resumes the wait. The journal keeps each finished command by the sha256 of
 * its text, so a rerun after a failure or a restart starts at the first command that has not passed, and a command
 * a restart killed runs again. With --record, a stopped run, or one past 100 minutes (lib/ship-clock.ts), refuses to
 * start the phase and prints the STOP block.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ledgerFileFor, mutateLedger, parseRecordBlock, TREE_METER } from './ship-budget';
import { bashCommandInvocation } from './script-invocation';
import { gitToplevel, timeStop } from './ship-clock';
import { withFileLock } from './spend-ledger';
import { git } from './ship-bin-common';
import { parsePregateJson, PREGATE_OUT_REL, verifyPregate } from './pregate';
import { ISOLATION_ENV_VAR, resolveIsolationMode } from './pregate/isolation';

export interface PhaseEntry { sha: string; cmd: string; state: 'running' | 'done' | 'failed'; pid?: number; started: string; ended?: string; exit?: number; log: string; lines?: string[]; pregate?: string }
export interface Journal { schema_version: 1; phase: string; entries: PhaseEntry[]; failures?: PhaseEntry[] }
export interface PhaseOut { stdout: string[]; exit: number }

export const WAIT_S_DEFAULT = 200;
const MAX_LINES = 60;
const RESULT_RE = /^(?:[A-Z][A-Z0-9_]*(?:\([^)]*\))?|gstack-[a-z0-9-]+(?: [a-z0-9-]+)?): /;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** The lines of a command's output that a parent acts on: `CODE: …` result lines and `gstack-<bin>: …` refusals. */
export function resultLines(text: string): string[] {
  const hits = text.split('\n').map(l => l.trimEnd()).filter(l => RESULT_RE.test(l)).map(l => (l.length > 2000 ? l.slice(0, 2000) + ' …' : l));
  return hits.length > MAX_LINES ? [...hits.slice(0, MAX_LINES - 1), `(${hits.length - MAX_LINES + 1} more result lines in the log)`, hits[hits.length - 1]!] : hits;
}

/** Drop stale BUDGET: readings (and an immediately following tree-meter label) when replaying a command done in an earlier call. */
export function replayLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let droppedBudget = false;
  for (const l of lines) {
    if (l.startsWith('BUDGET: ')) { droppedBudget = true; continue; }
    if (droppedBudget && l === TREE_METER) { droppedBudget = false; continue; }
    droppedBudget = false;
    out.push(l);
  }
  return out;
}

const alive = (pid: number | undefined) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

function readJournal(file: string, phase: string): Journal {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j?.schema_version === 1 && Array.isArray(j.entries)) return j; } catch { /* a new or unreadable journal starts over */ }
  return { schema_version: 1, phase, entries: [] };
}
function writeJournal(file: string, j: Journal): void {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

interface ShellToken { value: string; quoted: boolean; assignKey?: string; assignVal?: string; redir?: boolean; redirNeedsArg?: boolean }

const COMPOUND_PREFIXES = new Set(['{', '}', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'time', 'command', 'builtin', 'exec']);
const ENV_ARG_FLAGS = new Set(['-C', '--chdir', '-S', '--split-string']);

function splitSimpleShellCommands(cmd: string): ShellToken[][] {
  const commands: ShellToken[][] = [];
  let current: ShellToken[] = [];
  let buf = '';
  let hasTok = false;
  let quoted = false;
  let quote: 'none' | 'single' | 'double' = 'none';
  let assignKey: string | undefined;
  const flushTok = () => {
    if (!hasTok) return;
    const tok: ShellToken = { value: buf, quoted };
    if (assignKey !== undefined) { tok.assignKey = assignKey; tok.assignVal = buf.slice(assignKey.length + 1); }
    current.push(tok);
    buf = ''; hasTok = false; quoted = false; assignKey = undefined;
  };
  const flushCmd = () => { flushTok(); if (current.length) { commands.push(current); current = []; } };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === 'single') {
      if (ch === "'") quote = 'none'; else buf += ch;
      continue;
    }
    if (quote === 'double') {
      if (ch === '"') { quote = 'none'; continue; }
      if (ch === '\\' && i + 1 < cmd.length && '"\\$`\n'.includes(cmd[i + 1]!)) { if (cmd[i + 1] !== '\n') buf += cmd[i + 1]; i++; continue; }
      buf += ch; continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      if (cmd[i + 1] === '\n') { i++; continue; }
      hasTok = true; quoted = true; buf += cmd[i + 1]; i++; continue;
    }
    if (ch === "'") { hasTok = true; quoted = true; quote = 'single'; continue; }
    if (ch === '"') { hasTok = true; quoted = true; quote = 'double'; continue; }
    if (ch === '#' && !hasTok) { while (i < cmd.length && cmd[i] !== '\n') i++; flushCmd(); continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { flushTok(); continue; }
    if (ch === '>' || ch === '<' || (ch === '&' && cmd[i + 1] === '>')) {
      const fdPrefix = hasTok && !quoted && /^\d+$/.test(buf) ? buf : '';
      if (fdPrefix) { buf = ''; hasTok = false; assignKey = undefined; } else flushTok();
      let op = ch;
      const next = cmd[i + 1];
      if (ch === '&' && next === '>') { op = '&>'; i++; if (cmd[i + 1] === '>') { op = '&>>'; i++; } }
      else if ((ch === '>' && (next === '>' || next === '&' || next === '|')) || (ch === '<' && (next === '<' || next === '&' || next === '>'))) {
        op += next; i++;
        if (op === '<<' && cmd[i + 1] === '-') { op = '<<-'; i++; }
      }
      current.push({ value: fdPrefix + op, quoted: false, redir: true, redirNeedsArg: true });
      continue;
    }
    if (';&|()\n'.includes(ch)) {
      flushCmd();
      if ((ch === '&' || ch === '|') && cmd[i + 1] === ch) i++;
      continue;
    }
    if (!hasTok) hasTok = true;
    if (ch === '=' && assignKey === undefined && !quoted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(buf)) assignKey = buf;
    buf += ch;
  }
  flushCmd();
  return commands;
}

function resolveCommandIsolation(cmd: string, env: NodeJS.ProcessEnv): { ok: true; enabled: boolean } | { ok: false } {
  const commands = splitSimpleShellCommands(cmd);
  let exportedVal: string | undefined = env[ISOLATION_ENV_VAR];
  let anyIsolated = false;
  let sawExec = false;
  const checkVal = (v: string | undefined): { valid: boolean; on: boolean } => {
    if (v === undefined || v === '' || v === '0') return { valid: true, on: false };
    if (v === '1') return { valid: true, on: true };
    return { valid: false, on: false };
  };
  for (const rawTokens of commands) {
    const tokens: ShellToken[] = [];
    for (let k = 0; k < rawTokens.length; k++) {
      const t = rawTokens[k]!;
      if (t.redir) { if (t.redirNeedsArg && k + 1 < rawTokens.length) k++; continue; }
      tokens.push(t);
    }
    if (!tokens.length) continue;
    let idx = 0;
    while (idx < tokens.length && !tokens[idx]!.quoted && COMPOUND_PREFIXES.has(tokens[idx]!.value)) idx++;
    if (idx >= tokens.length) continue;
    let perCmdVal: string | undefined;
    let hasPerCmd = false;
    if (!tokens[idx]!.quoted && tokens[idx]!.value === 'export') {
      for (let j = idx + 1; j < tokens.length; j++) {
        if (tokens[j]!.assignKey === ISOLATION_ENV_VAR) {
          const c = checkVal(tokens[j]!.assignVal);
          if (!c.valid) return { ok: false };
          exportedVal = tokens[j]!.assignVal;
        }
      }
      continue;
    }
    if (!tokens[idx]!.quoted && tokens[idx]!.value === 'unset') {
      if (tokens.slice(idx + 1).some(t => t.value === ISOLATION_ENV_VAR)) exportedVal = undefined;
      continue;
    }
    while (idx < tokens.length && tokens[idx]!.assignKey) {
      if (tokens[idx]!.assignKey === ISOLATION_ENV_VAR) { hasPerCmd = true; perCmdVal = tokens[idx]!.assignVal; }
      idx++;
    }
    if (idx < tokens.length && !tokens[idx]!.quoted && (tokens[idx]!.value === 'env' || tokens[idx]!.value === '/usr/bin/env')) {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t.assignKey) { if (t.assignKey === ISOLATION_ENV_VAR) { hasPerCmd = true; perCmdVal = t.assignVal; } idx++; continue; }
        if (!t.quoted && (t.value === '-u' || t.value === '--unset')) { if (tokens[idx + 1]?.value === ISOLATION_ENV_VAR) { hasPerCmd = true; perCmdVal = undefined; } idx += 2; continue; }
        if (!t.quoted && t.value.startsWith('--unset=')) { if (t.value.slice('--unset='.length) === ISOLATION_ENV_VAR) { hasPerCmd = true; perCmdVal = undefined; } idx++; continue; }
        if (!t.quoted && t.value.startsWith('-u') && t.value.length > 2) { if (t.value.slice(2) === ISOLATION_ENV_VAR) { hasPerCmd = true; perCmdVal = undefined; } idx++; continue; }
        if (!t.quoted && ENV_ARG_FLAGS.has(t.value)) { idx += 2; continue; }
        if (!t.quoted && (t.value === '-i' || t.value === '-' || t.value === '--ignore-environment')) { hasPerCmd = true; perCmdVal = undefined; idx++; continue; }
        if (!t.quoted && t.value.startsWith('-') && t.value !== '--') { idx++; continue; }
        if (!t.quoted && t.value === '--') { idx++; break; }
        break;
      }
    }
    sawExec = true;
    const eff = hasPerCmd ? perCmdVal : exportedVal;
    const c = checkVal(eff);
    if (!c.valid) return { ok: false };
    const cliFlag = tokens.slice(idx).some(t => t.value === '--isolate-tests');
    if (cliFlag || c.on) anyIsolated = true;
  }
  if (!sawExec) {
    const c = checkVal(exportedVal);
    if (!c.valid) return { ok: false };
    if (c.on) anyIsolated = true;
  }
  const mode = resolveIsolationMode(anyIsolated, anyIsolated ? { ...env, [ISOLATION_ENV_VAR]: '1' } : { ...env, [ISOLATION_ENV_VAR]: '0' });
  return mode.ok ? { ok: true, enabled: mode.enabled } : { ok: false };
}

function stepFivePin(cwd: string, env: NodeJS.ProcessEnv = process.env, cmd = ''): string | undefined {
  const isoMode = resolveCommandIsolation(cmd, env);
  if (!isoMode.ok) return;
  const root = gitToplevel(cwd);
  if (!root) return;
  const source = path.join(root, PREGATE_OUT_REL);
  let raw: string;
  try { raw = fs.readFileSync(source, 'utf8'); } catch { return; }
  const { file } = parsePregateJson(raw, source);
  const match = file?.base?.match(/^origin\/(.+)@([0-9a-f]{12})$/);
  if (!file || !match) return;
  const refs = git(root, ['rev-parse', 'HEAD', `refs/remotes/origin/${match[1]}`]);
  const [head, base] = refs.stdout.trim().split('\n');
  if (refs.status !== 0 || head !== file.head || !base?.startsWith(match[2]!)) return;
  const verified = verifyPregate(root, file, undefined, undefined, { requireIsolated: isoMode.enabled });
  if (!verified.ok && verified.code !== 'PREGATE_REMOTE_UNCLEARED') return;
  return sha256(`${head}\n${base}\n${file.tree}\n${file.generated_at}${isoMode.enabled ? '\nisolated' : ''}`);
}

function settle(e: PhaseEntry) {
  const raw = fs.existsSync(`${e.log}.exit`) ? fs.readFileSync(`${e.log}.exit`, 'utf8').trim() : '';
  const code = /^\d+$/.test(raw) ? Number(raw) : -1;
  const text = fs.existsSync(e.log) ? fs.readFileSync(e.log, 'utf8') : '';
  const lines = resultLines(text);
  e.exit = code; e.ended = new Date().toISOString(); e.lines = lines; e.state = code === 0 ? 'done' : 'failed';
  return { text, lines, code };
}

const hasStepFive = (lines: string[] | undefined) => lines?.some(l => l.startsWith('PREGATE: ')) && lines.some(l => l.startsWith('LANES: '));

/** Start one command detached: its output goes to the log and its exit status to <log>.exit when it ends, even after this process returns. */
function start(cmd: string, log: string, cwd: string, env: NodeJS.ProcessEnv): number | undefined {
  try { fs.rmSync(`${log}.exit`, { force: true }); } catch { /* absent */ }
  const inv = bashCommandInvocation('( eval "$GSTACK_SHIP_PHASE_CMD" ) >"$GSTACK_SHIP_PHASE_LOG" 2>&1 </dev/null; echo $? >"$GSTACK_SHIP_PHASE_LOG.exit.tmp"; mv "$GSTACK_SHIP_PHASE_LOG.exit.tmp" "$GSTACK_SHIP_PHASE_LOG.exit"');
  if (!inv.ok) { fs.writeFileSync(log, `gstack-ship-phase: ${inv.error}\n`); fs.writeFileSync(`${log}.exit`, '127\n'); return undefined; }
  const child = spawn(inv.cmd, inv.argv, { cwd, env: { ...env, GSTACK_SHIP_PHASE_CMD: cmd, GSTACK_SHIP_PHASE_LOG: log }, detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

/** The run's stop check before a phase starts: a stopped run, or one past 100 minutes; null to go on (no record, or no ledger yet). */
function preflight(record: string | undefined, phase: string, cwd: string, env: NodeJS.ProcessEnv): string[] | null {
  if (!record || !parseRecordBlock(record)?.ledger) return null;
  return mutateLedger(ledgerFileFor({ record }, env), env, l => {
    if (l.stopped) return [`STOP: run ${l.run} stopped (${l.stopped.reason}) at Step ${l.stopped.step}; nothing ran; resume first: gstack-ship-budget resume --record ${l.record}`, `GSTACK_RESULT: skill=ship status=incomplete run=${l.dir}`];
    return timeStop(l, cwd, `Phase ${phase}`, env, Date.now(), `resume, then rerun Phase ${phase}`);
  });
}

export interface RunOpts { dir: string; phase: string; commands: string[]; record?: string; waitS?: number; cwd: string; env: NodeJS.ProcessEnv; pollMs?: number }

/** run: the phase's commands in order, resumable from the journal; see the header. */
export async function runPhase(o: RunOpts): Promise<PhaseOut> {
  const t0 = Date.now();
  const deadline = t0 + (o.waitS ?? WAIT_S_DEFAULT) * 1000;
  const stopped = preflight(o.record, o.phase, o.cwd, o.env);
  if (stopped) return { stdout: stopped, exit: 3 };
  const dir = path.join(path.resolve(o.dir), 'phases', o.phase);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'journal.json');
  const j = readJournal(file, o.phase);
  const phaseTwo = o.phase === '2';
  let previous = JSON.stringify(j);
  const write = (launch?: PhaseEntry) => {
    if (launch) launch.pid = start(launch.cmd, launch.log, o.cwd, o.env);
    writeJournal(file, j);
  };
  const save = (launch?: PhaseEntry) => !phaseTwo ? write(launch) : withFileLock(file, () => {
    if (JSON.stringify(readJournal(file, o.phase)) !== previous) {
      throw Object.assign(new Error(`phase ${o.phase} journal changed in another call; rerun with one owner`), { exit: 3 });
    }
    write(launch);
    previous = JSON.stringify(j);
  });
  const stale = (): PhaseOut => ({ exit: 3, stdout: ['STOP: Phase 2 Step 5 proof is missing or stale; confirm the current head, tree and fetched base, then replace the test command with a freshly pinned --tests-only invocation'] });
  const out: string[] = [];
  const n = o.commands.length;
  const firstChanged = j.entries.findIndex((e, i) => i >= n || e.sha !== sha256(o.commands[i]!));
  if (firstChanged >= 0) {
    if (phaseTwo) {
      for (const e of j.entries.slice(firstChanged)) {
        if (e.state !== 'running') continue;
        if (!fs.existsSync(`${e.log}.exit`)) return { exit: 3, stdout: [`STOP: Phase 2 still has a pending command (log=${e.log}); wait for its exit and reconcile the original list before replacing it`] };
        if (settle(e).code !== 0) {
          save();
          return { exit: 3, stdout: [`STOP: Phase 2 prior command exit=${e.exit} log=${e.log}; nothing replaced; review the failure before retrying`] };
        }
      }
    }
    const live = phaseTwo ? [] : j.entries.slice(firstChanged).filter(e => e.state === 'running' && alive(e.pid));
    for (const e of live) {
      out.push(`REPLACED: ${j.entries.indexOf(e) + 1}/${n} pid=${e.pid} ran a command this list no longer names; stopping it (log=${e.log})`);
      try { process.kill(-e.pid!, 'SIGTERM'); } catch { /* already gone */ }
    }
    for (let t = 0; t < 50 && live.some(e => alive(e.pid)); t++) await Bun.sleep(100);
    const stuck = live.filter(e => alive(e.pid));
    if (stuck.length) return { stdout: [...out, `STOP: phase ${o.phase}: replaced command pid ${stuck.map(e => e.pid).join(',')} is still running and shares its log and exit file with the new list; stop it (kill -- -<pid>), then rerun the same command`], exit: 3 };
    if (phaseTwo) for (const e of j.entries.slice(firstChanged)) if (e.state === 'failed') (j.failures ??= []).push(e);
    j.entries.length = firstChanged;
    if (phaseTwo) save();
  }
  for (let i = 0; i < n; i++) {
    const cmd = o.commands[i]!;
    const k = `${i + 1}/${n}`;
    let e = j.entries[i];
    if (e?.state === 'done') {
      if (phaseTwo && hasStepFive(e.lines) && (!e.pregate || e.pregate !== stepFivePin(o.cwd, o.env, cmd))) return stale();
      out.push(`RAN: ${k} exit=0 (done earlier)`, ...replayLines(e.lines ?? [])); continue;
    }
    if (!e || e.state === 'failed' || (e.state === 'running' && !alive(e.pid) && !fs.existsSync(`${e.log}.exit`))) {
      if (phaseTwo && e?.state === 'failed') (j.failures ??= []).push(e);
      let log = path.join(dir, `${i + 1}.log`);
      if (phaseTwo && (fs.existsSync(log) || fs.existsSync(`${log}.exit`))) log = path.join(dir, `${i + 1}.${crypto.randomUUID()}.log`);
      e = j.entries[i] = { sha: sha256(cmd), cmd, state: 'running', started: new Date().toISOString(), log };
      save(e);
    }
    while (!fs.existsSync(`${e.log}.exit`)) {
      if (Date.now() >= deadline) {
        const ran = Math.round((Date.now() - Date.parse(e.started)) / 1000);
        out.push(`WAITING: ${k} pid=${e.pid ?? 'unknown'} running=${ran}s log=${e.log}`, `NEXT: rerun (the same gstack-ship-phase command resumes the wait; commands before ${i + 1} stay done)`);
        return { stdout: out, exit: 0 };
      }
      if (!alive(e.pid) && !fs.existsSync(`${e.log}.exit`)) { await Bun.sleep(200); if (!fs.existsSync(`${e.log}.exit`)) break; }
      await Bun.sleep(o.pollMs ?? 500);
    }
    const { text, lines, code } = settle(e);
    const tested = phaseTwo && code === 0 && hasStepFive(lines);
    if (tested) e.pregate = stepFivePin(o.cwd, o.env, cmd);
    save();
    if (tested && !e.pregate) return stale();
    out.push(`RAN: ${k} exit=${code < 0 ? 'lost' : code}${code === 0 ? '' : ` log=${e.log}`}`, ...lines);
    if (code === 0) continue;
    if (!lines.length) out.push(...text.trimEnd().split('\n').slice(-5).map(l => `  | ${l.slice(0, 500)}`));
    out.push(`STOP: phase ${o.phase} command ${k} exited ${code < 0 ? 'without a status (killed?)' : code}; fix the cause, then rerun the same command (commands before ${i + 1} stay done)`);
    return { stdout: out, exit: 3 };
  }
  out.push(`PHASE: ${o.phase} done commands=${n} elapsed_s=${Math.round((Date.now() - t0) / 1000)} journal=${file}`);
  return { stdout: out, exit: 0 };
}
