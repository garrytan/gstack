/**
 * ship-phase — one ship/DRIVER.md phase as one command (G2, handoffs/ship-conductor-cost-2026-11-16): measured
 * conductors made 121-308 calls where the driver plans 9 to 12, so a phase's bins now run from one command.
 * `run` executes the phase's commands in order, each in the background with its output in <dir>/phases/<phase>/,
 * and prints only their result lines. A command still running when --wait-s ends (200 s) keeps running and the run
 * prints `NEXT: rerun`: the same command resumes the wait. The journal keeps each finished command by the sha256 of
 * its text, so a rerun after a failure or a restart starts at the first command that has not passed, and a command
 * a restart killed runs again. Journal-level attempts[] (max 50) persist across retries and command-list edits for
 * first-cap-hit diagnostics. With --record, a stopped run, one past 100 minutes (lib/ship-clock.ts), or an
 * observe-mode run past its token cap stops before spawning a new/retrying command (never interrupting an alive poll
 * or an unexecuted gstack-ship-budget start).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ledgerFileFor, mutateLedger, parseRecordBlock, readLedger, TREE_METER } from './ship-budget';
import { checkCapGuard } from './ship-budget-cli';
import { captureGitStart, type AttemptRecord } from './ship-budget-diag';
import { bashCommandInvocation } from './script-invocation';

export type { AttemptRecord };
export interface PhaseEntry { sha: string; cmd: string; state: 'running' | 'done' | 'failed'; pid?: number; started: string; ended?: string; exit?: number; log: string; lines?: string[] }
export interface Journal { schema_version: 1; phase: string; entries: PhaseEntry[]; attempts?: AttemptRecord[] }
export interface PhaseOut { stdout: string[]; exit: number }

export const WAIT_S_DEFAULT = 200;
const MAX_LINES = 60;
const MAX_ATTEMPTS = 50;
const RESULT_RE = /^(?:[A-Z][A-Z0-9_]*(?:\([^)]*\))?|gstack-[a-z0-9-]+(?: [a-z0-9-]+)?): /;
const BUDGET_START_RE = /\bgstack-ship-budget\s+start\b/;
const RETRY_FLAGS = new Set(['--tests-only', '--rerun', '--retry', '--bail', '--verbose', '--quiet', '-v', '-q']);
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const STRUCTURED_FAIL_RE = /^(?:\(fail\)\s+.+|FAIL\s+.+|FAILED\s+.+|STOP:\s*.+|gstack-[a-z0-9-]+:\s*.+)$|\b(?:AssertionError|TypeError|ReferenceError|RangeError|SyntaxError|Error):\s*.+|\berror\s+TS\d+[:\s].+/i;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Tokenize a single shell command string respecting single and double quotes. */
function shellTokens(cmd: string): string[] {
  const out: string[] = [];
  let cur = '', quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) { cur += cmd[++i]!; continue; }
      if (ch === quote) { quote = null; continue; }
      cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Stable flag-insensitive command key that survives --tests-only / retry flag tweaks while separating unrelated commands. */
export function cmdKey(cmd: string): string {
  const segments = cmd.split(/\s*&&\s*/).map(s => s.trim()).filter(Boolean);
  const main = segments.find(s => !/^(?:\.|source|cd|export|unset)\s/.test(s)) ?? segments[0] ?? cmd.trim();
  let tokens = shellTokens(main);
  while (tokens.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) tokens = tokens.slice(1);
  if (!tokens.length) return 'empty';
  const exe = path.basename(tokens[0]!);
  if ((exe === 'sh' || exe === 'bash') && tokens[1] === '-c' && tokens[2]) return cmdKey(tokens[2]);
  const parts = [exe];
  let afterDoubleDash = false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!afterDoubleDash && tok === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && tok.startsWith('-')) {
      if (RETRY_FLAGS.has(tok) || tok.includes('=')) continue;
      if (tok.startsWith('--') && i + 1 < tokens.length && !tokens[i + 1]!.startsWith('-')) i++;
      continue;
    }
    parts.push(tok);
    if (parts.length >= 4) break;
  }
  return parts.join(' ');
}

function normalizeFailLine(line: string): string {
  return line
    .replace(ANSI_RE, '')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>')
    .replace(/\bship-\d{8}T\d{6}-[0-9a-f]{6}\b/g, '<run>')
    .replace(/(?:\/tmp|\/var\/folders|\/private\/var\/folders|\/home\/[^\s/]+\/\.capy\/work)\/[^\s:'")\]]+/g, '<tmp>')
    .replace(/\bpid[=:\s]+\d+\b/gi, 'pid=<n>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{12,64}\b/gi, '<hash>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|min)\b/gi, '<dur>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Order-independent failure signature (16-char sha256) from structured error lines, falling back to normalized tail lines or null when empty. */
export function failSig(text: string): string | null {
  const cleaned = text.replace(ANSI_RE, '').split('\n').map(l => l.trim()).filter(Boolean);
  if (!cleaned.length) return null;
  const structured = new Set<string>();
  for (const line of cleaned) {
    if (STRUCTURED_FAIL_RE.test(line)) {
      const norm = normalizeFailLine(line);
      if (norm) structured.add(norm);
    }
  }
  if (structured.size > 0) return sha256([...structured].sort().join('\n')).slice(0, 16);
  const tail = cleaned.slice(-20).map(normalizeFailLine).filter(Boolean);
  return tail.length ? sha256(tail.join('\n')).slice(0, 16) : null;
}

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
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j?.schema_version === 1 && Array.isArray(j.entries)) return j;
  } catch { /* a new or unreadable journal starts over */ }
  return { schema_version: 1, phase, entries: [] };
}
function writeJournal(file: string, j: Journal): void {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** Start one command detached: its output goes to the log and its exit status to <log>.exit when it ends, even after this process returns. */
function start(cmd: string, log: string, cwd: string, env: NodeJS.ProcessEnv): number | undefined {
  try { fs.rmSync(`${log}.exit`, { force: true }); } catch { /* absent */ }
  const inv = bashCommandInvocation('( eval "$GSTACK_SHIP_PHASE_CMD" ) >"$GSTACK_SHIP_PHASE_LOG" 2>&1 </dev/null; echo $? >"$GSTACK_SHIP_PHASE_LOG.exit.tmp"; mv "$GSTACK_SHIP_PHASE_LOG.exit.tmp" "$GSTACK_SHIP_PHASE_LOG.exit"');
  if (!inv.ok) { fs.writeFileSync(log, `gstack-ship-phase: ${inv.error}\n`); fs.writeFileSync(`${log}.exit`, '127\n'); return undefined; }
  const childEnv: NodeJS.ProcessEnv = { ...env, GSTACK_SHIP_PHASE_CMD: cmd, GSTACK_SHIP_PHASE_LOG: log };
  if (!/\bgstack-ship-budget\b/.test(cmd)) {
    delete childEnv.GSTACK_SHIP_READING;
    delete childEnv.GSTACK_SHIP_CREDITS;
    delete childEnv.GSTACK_SHIP_COST_JSON;
  }
  const child = spawn(inv.cmd, inv.argv, { cwd, env: childEnv, detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

function ledgerForRecord(record: string | undefined, env: NodeJS.ProcessEnv): string | null {
  if (!record || !parseRecordBlock(record)?.ledger) return null;
  try { return ledgerFileFor({ record }, env); } catch { return null; }
}

function readEpoch(record: string | undefined, env: NodeJS.ProcessEnv): number | null {
  const file = ledgerForRecord(record, env);
  if (!file) return null;
  try { return readLedger(file).meter.epoch; } catch { return null; }
}

export interface RunOpts { dir: string; phase: string; commands: string[]; record?: string; waitS?: number; cwd: string; env: NodeJS.ProcessEnv; pollMs?: number }

/** run: the phase's commands in order, resumable from the journal; see the header. */
export async function runPhase(o: RunOpts): Promise<PhaseOut> {
  const t0 = Date.now();
  const deadline = t0 + (o.waitS ?? WAIT_S_DEFAULT) * 1000;
  const phaseRoot = path.resolve(o.dir);
  const dir = path.join(phaseRoot, 'phases', o.phase);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'journal.json');
  const j = readJournal(file, o.phase);
  const out: string[] = [];
  const n = o.commands.length;
  const firstChanged = j.entries.findIndex((e, i) => i >= n || e.sha !== sha256(o.commands[i]!));
  if (firstChanged >= 0) {
    const live = j.entries.slice(firstChanged).filter(e => e.state === 'running' && alive(e.pid));
    for (const e of live) {
      out.push(`REPLACED: ${j.entries.indexOf(e) + 1}/${n} pid=${e.pid} ran a command this list no longer names; stopping it (log=${e.log})`);
      try { process.kill(-e.pid!, 'SIGTERM'); } catch { /* already gone */ }
    }
    for (let t = 0; t < 50 && live.some(e => alive(e.pid)); t++) await Bun.sleep(100);
    const stuck = live.filter(e => alive(e.pid));
    if (stuck.length) return { stdout: [...out, `STOP: phase ${o.phase}: replaced command pid ${stuck.map(e => e.pid).join(',')} is still running and shares its log and exit file with the new list; stop it (kill -- -<pid>), then rerun the same command`], exit: 3 };
    j.entries.length = firstChanged;
  }

  const hasPendingStart = o.commands.some((c, i) => BUDGET_START_RE.test(c) && j.entries[i]?.state !== 'done');
  const firstPending = o.commands.findIndex((_, i) => j.entries[i]?.state !== 'done');
  const firstEntry = firstPending >= 0 ? j.entries[firstPending] : undefined;
  const activePoll = firstEntry?.state === 'running' && (alive(firstEntry.pid) || fs.existsSync(`${firstEntry.log}.exit`));
  let capChecked = false;
  const runCapCheck = (idx: number): PhaseOut | null => {
    const ledgerFile = ledgerForRecord(o.record, o.env);
    if (!ledgerFile) return null;
    capChecked = true;
    const prev = idx >= 0 ? j.entries[idx] : undefined;
    const key = idx >= 0 && o.commands[idx] ? cmdKey(o.commands[idx]!) : '';
    const isRetry = prev?.state === 'failed' || (!!key && (j.attempts ?? []).some(a => a.cmd_key === key && a.exit !== 0));
    const guard = checkCapGuard(
      ledgerFile,
      { boundary: isRetry ? 'phase_retry' : 'phase_start', allowEnvFallback: true, phaseDir: phaseRoot, checkTime: { phase: o.phase, cwd: o.cwd } },
      { cwd: o.cwd, env: o.env },
    );
    return guard.exit === 3 ? { stdout: [...out, ...guard.stdout], exit: 3 } : null;
  };
  if (!hasPendingStart && !activePoll) {
    const blocked = runCapCheck(firstPending);
    if (blocked) return blocked;
  }

  for (let i = 0; i < n; i++) {
    const cmd = o.commands[i]!;
    const k = `${i + 1}/${n}`;
    let e = j.entries[i];
    if (e?.state === 'done') { out.push(`RAN: ${k} exit=0 (done earlier)`, ...replayLines(e.lines ?? [])); continue; }
    if (!e || e.state === 'failed' || (e.state === 'running' && !alive(e.pid) && !fs.existsSync(`${e.log}.exit`))) {
      if (!capChecked && !BUDGET_START_RE.test(cmd)) {
        const blocked = runCapCheck(i);
        if (blocked) return blocked;
      }
      const log = path.join(dir, `${i + 1}.log`);
      e = j.entries[i] = { sha: sha256(cmd), cmd, state: 'running', started: new Date().toISOString(), log };
      e.pid = start(cmd, log, o.cwd, o.env);
      writeJournal(file, j);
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
    const raw = fs.existsSync(`${e.log}.exit`) ? fs.readFileSync(`${e.log}.exit`, 'utf8').trim() : '';
    const code = /^\d+$/.test(raw) ? Number(raw) : -1;
    const text = fs.existsSync(e.log) ? fs.readFileSync(e.log, 'utf8') : '';
    e.exit = code; e.ended = new Date().toISOString(); e.lines = resultLines(text); e.state = code === 0 ? 'done' : 'failed';
    if (BUDGET_START_RE.test(cmd)) {
      if (code === 0) {
        const lf = ledgerForRecord(o.record, o.env);
        if (lf) try { mutateLedger(lf, o.env, l => { l.phase_dir = phaseRoot; }); } catch { /* best effort */ }
      }
    } else if (o.record) {
      const gitNow = captureGitStart(o.cwd);
      const list = (j.attempts ??= []);
      list.push({
        attempt: (list.at(-1)?.attempt ?? 0) + 1,
        at: e.ended,
        cmd_index: i,
        cmd_key: cmdKey(cmd),
        head: gitNow.head,
        wtree: gitNow.wtree,
        untracked_count: gitNow.head ? gitNow.untracked_count : null,
        exit: code,
        fail_sig: code === 0 ? null : failSig(text),
        epoch: readEpoch(o.record, o.env),
        log: e.log,
      });
      if (list.length > MAX_ATTEMPTS) j.attempts = list.slice(-MAX_ATTEMPTS);
    }
    writeJournal(file, j);
    out.push(`RAN: ${k} exit=${code < 0 ? 'lost' : code}${code === 0 ? '' : ` log=${e.log}`}`, ...e.lines);
    if (code === 0) continue;
    if (!e.lines.length) out.push(...text.trimEnd().split('\n').slice(-5).map(l => `  | ${l.slice(0, 500)}`));
    out.push(`STOP: phase ${o.phase} command ${k} exited ${code < 0 ? 'without a status (killed?)' : code}; fix the cause, then rerun the same command (commands before ${i + 1} stay done)`);
    return { stdout: out, exit: 3 };
  }
  out.push(`PHASE: ${o.phase} done commands=${n} elapsed_s=${Math.round((Date.now() - t0) / 1000)} journal=${file}`);
  return { stdout: out, exit: 0 };
}
